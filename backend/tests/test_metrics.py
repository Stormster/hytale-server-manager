"""Metrics history: the ring buffer keeps 30 minutes, downsampling buckets by
time with nulls for gaps, sampling does nothing when no server runs, /status
reuses the sampler's values instead of measuring again, a stopped server's
history is dropped and a restart leaves a gap."""

import pytest

import services.metrics as metrics
import services.server as server_svc

T0 = 1_800_000_000.0


@pytest.fixture
def fake(monkeypatch):
    """Fake running servers: {name: (pid, start_time)}; counts psutil sampling."""
    procs: dict[str, tuple[int, float]] = {}
    calls: list[str] = []
    usage = {"ram": 1024.0, "cpu": 12.0}

    monkeypatch.setattr(metrics, "_buffers", {})
    monkeypatch.setattr(metrics, "_identity", {})
    monkeypatch.setattr(metrics, "_latest", {})
    monkeypatch.setattr(server_svc, "get_running_instances", lambda: sorted(procs))
    monkeypatch.setattr(server_svc, "get_process_identity", lambda n: procs.get(n))
    monkeypatch.setattr(server_svc, "is_instance_running", lambda n: n in procs)

    def resource_usage(name=None):
        calls.append(name)
        return (usage["ram"], usage["cpu"])

    monkeypatch.setattr(server_svc, "get_resource_usage", resource_usage)
    players: dict[str, int] = {}
    monkeypatch.setattr(metrics, "_players_source", lambda n: players.get(n))

    class Fake:
        pass

    f = Fake()
    f.procs, f.calls, f.usage, f.players = procs, calls, usage, players
    return f


# ---------------------------------------------------------------------------
# Ring buffer
# ---------------------------------------------------------------------------


def test_ring_buffer_keeps_the_last_30_minutes():
    assert metrics.MAX_SAMPLES == 360
    buf = metrics.RingBuffer()
    for i in range(400):
        buf.append(metrics.Sample(T0 + i * 5, 1.0, 2.0, 0))
    assert len(buf) == 360
    kept = buf.since(0)
    assert kept[0].t == T0 + 40 * 5 and kept[-1].t == T0 + 399 * 5
    assert [s.t for s in buf.since(T0 + 395 * 5)] == [T0 + i * 5 for i in range(395, 400)]


def test_gap_marker_is_not_doubled_or_leading():
    buf = metrics.RingBuffer()
    buf.mark_gap(T0)  # nothing before it: no gap
    assert len(buf) == 0
    buf.append(metrics.Sample(T0, 1.0, 1.0, 1))
    buf.mark_gap(T0 + 5)
    buf.mark_gap(T0 + 6)
    assert [s.gap for s in buf.since(0)] == [False, True]


# ---------------------------------------------------------------------------
# Downsampling
# ---------------------------------------------------------------------------


def samples(*rows):
    return [metrics.Sample(T0 + t, cpu, ram, p, gap) for t, cpu, ram, p, gap in rows]


def test_downsample_buckets_by_time():
    data = samples(
        (0, 10.0, 100.0, 1, False),
        (5, 20.0, 200.0, 3, False),
        (10, 30.0, 300.0, 2, False),
        (15, 50.0, 500.0, 0, False),
    )
    rows = metrics.downsample(data, T0, T0 + 20, 2)
    assert [r["t"] for r in rows] == [T0 + 10, T0 + 20]
    assert rows[0] == {"t": T0 + 10, "cpu_percent": 15.0, "ram_mb": 150.0, "players": 3}
    assert rows[1] == {"t": T0 + 20, "cpu_percent": 40.0, "ram_mb": 400.0, "players": 2}


def test_downsample_empty_and_gap_buckets_are_null():
    data = samples(
        (0, 10.0, 100.0, 1, False),
        (12, None, None, None, True),  # restart gap alone in its bucket
        (25, 30.0, 300.0, 2, False),
    )
    rows = metrics.downsample(data, T0, T0 + 30, 3)
    assert rows[1] == {"t": T0 + 20, "cpu_percent": None, "ram_mb": None, "players": None}
    assert rows[0]["cpu_percent"] == 10.0 and rows[2]["players"] == 2
    empty = metrics.downsample([], T0, T0 + 60, 4)
    assert len(empty) == 4 and all(r["cpu_percent"] is None for r in empty)


def test_downsample_ignores_samples_outside_the_window_and_missing_values():
    data = samples(
        (-1, 99.0, 99.0, 9, False),
        (0, None, 100.0, None, False),  # psutil gave nothing this time
        (1, 40.0, None, 4, False),
        (30, 99.0, 99.0, 9, False),
    )
    (row,) = metrics.downsample(data, T0, T0 + 30, 1)
    assert row == {"t": T0 + 30, "cpu_percent": 40.0, "ram_mb": 100.0, "players": 4}


# ---------------------------------------------------------------------------
# Sampling
# ---------------------------------------------------------------------------


def test_sampling_stops_when_no_server_runs(fake):
    assert metrics.tick(T0) == []
    assert fake.calls == [] and metrics._buffers == {}
    fake.procs["A"] = (100, T0)
    assert metrics.tick(T0 + 5) == ["A"]
    assert fake.calls == ["A"]
    fake.procs.clear()
    assert metrics.tick(T0 + 10) == []
    assert fake.calls == ["A"]  # nothing sampled with no server running
    assert metrics._buffers == {} and metrics.get_cached_usage("A") is None


def test_stop_clears_history_of_that_server_only(fake):
    fake.procs.update(A=(100, T0), B=(200, T0))
    for i in range(3):
        metrics.tick(T0 + i * 5)
    del fake.procs["A"]
    metrics.tick(T0 + 15)
    assert metrics.get_series("A", now=T0 + 16)["t"] == []
    assert len(metrics.get_series("B", now=T0 + 16)["t"]) == 4


def test_restart_marks_a_gap(fake):
    fake.procs["A"] = (100, T0)
    metrics.tick(T0)
    metrics.tick(T0 + 5)
    fake.procs["A"] = (101, T0 + 7)  # restarted between two samples (exit code 8)
    metrics.tick(T0 + 10)
    series = metrics.get_series("A", now=T0 + 11)
    assert series["cpu_percent"] == [12.0, 12.0, None, 12.0]
    assert series["t"][2] == T0 + 10


def test_status_reuses_the_sample_instead_of_measuring_again(fake, monkeypatch):
    from api import server as server_api

    monkeypatch.setattr(server_svc, "get_running_instance", lambda: "A")
    monkeypatch.setattr(server_svc, "get_uptime_seconds", lambda n=None: 60.0)
    monkeypatch.setattr(server_svc, "get_running_game_port", lambda n=None: 5520)
    monkeypatch.setattr(server_svc, "get_stop_progress", lambda n: None)
    monkeypatch.setattr(server_svc, "get_stop_timeout", lambda n: 90.0)
    monkeypatch.setattr(server_svc, "get_servers_stopping_elsewhere", lambda: {})
    monkeypatch.setattr(server_svc, "is_installed", lambda: True)
    monkeypatch.setattr(server_svc, "is_running", lambda: True)
    live_players = []
    monkeypatch.setattr(server_svc, "get_players", lambda: live_players.append(1) or 7)
    import services.settings as settings

    monkeypatch.setattr(settings, "get_active_instance", lambda: "A")

    fake.procs["A"] = (100, T0)
    # No sample yet: /status measures live (one call).
    body = server_api.status()
    assert fake.calls == ["A"] and body["players"] == 7

    fake.players["A"] = 3
    metrics.tick()
    assert fake.calls == ["A", "A"]
    fake.usage.update(ram=1.0, cpu=99.0)  # a live call now would show these
    body = server_api.status()
    assert fake.calls == ["A", "A"]  # no second psutil call
    assert body["running_instances"][0]["cpu_percent"] == 12.0
    assert body["ram_mb"] == 1024.0 and body["players"] == 3
    assert live_players == [1]  # the players query was not repeated either


def test_stale_cache_falls_back_to_live(fake, monkeypatch):
    fake.procs["A"] = (100, T0)
    metrics.tick()
    assert metrics.get_cached_usage("A") == (1024.0, 12.0)
    monkeypatch.setattr(metrics, "CACHE_MAX_AGE_SECONDS", -1.0)
    assert metrics.get_cached_usage("A") is None
    assert metrics.get_cached_players("A") == (False, None)


def test_slow_players_query_does_not_hold_up_samples(fake, monkeypatch):
    import threading

    release = threading.Event()

    def slow(name):
        if name == "Slow":
            release.wait(5)
            return 9
        return 2

    monkeypatch.setattr(metrics, "_players_source", slow)
    monkeypatch.setattr(metrics, "PLAYERS_BUDGET_SECONDS", 0.2)
    fake.procs.update(Fast=(1, T0), Slow=(2, T0))
    try:
        assert sorted(metrics.tick(T0)) == ["Fast", "Slow"]
        assert metrics.get_series("Fast", now=T0 + 1)["players"] == [2]
        assert metrics.get_series("Slow", now=T0 + 1)["players"] == [None]
    finally:
        release.set()


def test_sparklines_share_x_positions(fake):
    fake.procs["A"] = (1, T0)
    for i in range(0, 600, 5):
        metrics.tick(T0 + i)
    fake.procs["B"] = (2, T0 + 600)  # B only started 10 minutes in
    for i in range(600, 1800, 5):
        metrics.tick(T0 + i)
    out = metrics.get_sparklines(points=60, now=T0 + 1800)
    a, b = out["instances"]["A"], out["instances"]["B"]
    assert a["points"] == b["points"] == 60
    assert a["t"] == b["t"]
    assert b["cpu_percent"][:20] == [None] * 20 and b["cpu_percent"][20] == 12.0
    assert all(v == 12.0 for v in a["cpu_percent"])
    assert a["latest"] == {"ram_mb": 1024.0, "cpu_percent": 12.0, "players": None}


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------


@pytest.fixture
def client():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.metrics import router

    app = FastAPI()
    app.include_router(router, prefix="/api/metrics")
    return TestClient(app)


def test_api_series_and_sparklines(fake, client):
    fake.procs["A"] = (1, T0)
    import time

    now = time.time()
    for i in range(12):
        metrics.tick(now - 60 + i * 5)
    raw = client.get("/api/metrics/series/A").json()
    assert raw["points"] == 12 and raw["running"] is True and raw["interval_seconds"] == 5
    assert set(raw) >= {"t", "cpu_percent", "ram_mb", "players"}
    down = client.get("/api/metrics/series/A", params={"points": 6, "window": 60}).json()
    assert down["points"] == 6
    spark = client.get("/api/metrics/sparklines").json()
    assert spark["points"] == 60 and list(spark["instances"]) == ["A"]
    assert client.get("/api/metrics/series/Nope").json()["points"] == 0


@pytest.mark.parametrize(
    "url",
    [
        "/api/metrics/series/A?points=0",
        "/api/metrics/series/A?points=361",
        "/api/metrics/series/A?window=1",
        "/api/metrics/sparklines?window=99999",
        "/api/metrics/series/..",
    ],
)
def test_api_rejects_bad_params(client, url):
    assert client.get(url).status_code in (400, 404, 422)
