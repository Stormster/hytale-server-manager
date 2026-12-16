"""Metrics history: the ring buffer keeps 30 minutes, downsampling buckets by
time with nulls for gaps, sampling does nothing when no server runs, /status
reuses the sampler's values instead of measuring again, a stopped server's
history is dropped (a crashed or restarting one's is kept) and a restart leaves
a gap."""

import threading
import time

import pytest

import services.metrics as metrics
import services.server as server_svc

T0 = 1_800_000_000.0


@pytest.fixture
def fake(monkeypatch):
    """Fake running servers: {name: (pid, start_time)}; counts psutil sampling."""
    procs: dict[str, tuple[int, float]] = {}
    starting: set[str] = set()  # reserved, no process yet (start, exit-8 relaunch)
    exits: dict[str, tuple[float, int]] = {}  # name -> (epoch, exit code)
    calls: list[str] = []
    usage = {"ram": 1024, "cpu": 12}  # the real get_resource_usage returns ints

    monkeypatch.setattr(metrics, "_buffers", {})
    monkeypatch.setattr(metrics, "_identity", {})
    monkeypatch.setattr(metrics, "_latest", {})
    monkeypatch.setattr(metrics, "_stop", threading.Event())
    monkeypatch.setattr(server_svc, "get_running_instances", lambda: sorted(procs))
    monkeypatch.setattr(server_svc, "get_process_identity", lambda n: procs.get(n))
    monkeypatch.setattr(server_svc, "is_instance_running", lambda n: n in procs or n in starting)
    monkeypatch.setattr(server_svc, "get_per_instance_exit_info", lambda: dict(exits))
    import services.autorestart as ar

    monkeypatch.setattr(ar, "_states", {})  # no crash restart pending unless a test sets one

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
    f.starting, f.exits = starting, exits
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


def test_gap_is_stamped_between_its_neighbours():
    buf = metrics.RingBuffer()
    buf.append(metrics.Sample(T0, 1.0, 1.0, 1))
    buf.mark_gap(T0 + 5)  # the next sample comes at T0 + 5
    buf.append(metrics.Sample(T0 + 5, 1.0, 1.0, 1))
    ts = [s.t for s in buf.since(0)]
    assert ts[0] < ts[1] < ts[2] and ts[1] == T0 + 2.5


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
    assert rows[0] == {
        "t": T0 + 10,
        "cpu_percent": 15.0,
        "ram_mb": 150.0,
        "players": 3,
        "gap": False,
    }
    assert rows[1] == {
        "t": T0 + 20,
        "cpu_percent": 40.0,
        "ram_mb": 400.0,
        "players": 2,
        "gap": False,
    }


def test_downsample_empty_and_gap_buckets_are_null():
    data = samples(
        (0, 10.0, 100.0, 1, False),
        (12, None, None, None, True),  # restart gap alone in its bucket
        (25, 30.0, 300.0, 2, False),
    )
    rows = metrics.downsample(data, T0, T0 + 30, 3)
    assert rows[1] == {
        "t": T0 + 20,
        "cpu_percent": None,
        "ram_mb": None,
        "players": None,
        "gap": True,  # a chart can mark the restart
    }
    assert rows[0]["cpu_percent"] == 10.0 and rows[2]["players"] == 2
    assert [r["gap"] for r in rows] == [False, True, False]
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
    assert row == {"t": T0 + 30, "cpu_percent": 40.0, "ram_mb": 100.0, "players": 4, "gap": False}


@pytest.mark.parametrize(
    "points,window,expected",
    [(360, 600, 120), (360, 1800, 360), (60, 1800, 60), (10, 5, 1), (1, 60, 1)],
)
def test_points_are_capped_by_the_samples_in_the_window(fake, points, window, expected):
    fake.procs["A"] = (1, T0)
    for i in range(0, 1800, 5):
        metrics.tick(T0 + i)
    series = metrics.get_series("A", points=points, window_seconds=window, now=T0 + 1800)
    assert series["points"] == expected
    # Every bucket holds a sample: no all-null rows between real ones.
    assert all(v is not None for v in series["ram_mb"])
    spark = metrics.get_sparklines(points=points, window_seconds=window, now=T0 + 1800)
    assert spark["points"] == expected == spark["instances"]["A"]["points"]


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
    fake.exits["A"] = (T0 + 8, 0)  # stopped cleanly
    assert metrics.tick(T0 + 10) == []
    assert fake.calls == ["A"]  # nothing sampled with no server running
    assert metrics._buffers == {} and metrics.get_cached_usage("A") is None


def test_stop_clears_history_of_that_server_only(fake):
    fake.procs.update(A=(100, T0), B=(200, T0))
    for i in range(3):
        metrics.tick(T0 + i * 5)
    del fake.procs["A"]
    fake.exits["A"] = (T0 + 12, 0)
    metrics.tick(T0 + 15)
    assert metrics.get_series("A", now=T0 + 16)["t"] == []
    assert len(metrics.get_series("B", now=T0 + 16)["t"]) == 4


def test_restart_marks_a_gap(fake):
    fake.procs["A"] = (100, T0)
    metrics.tick(T0)
    metrics.tick(T0 + 5)
    fake.procs["A"] = (101, T0 + 7)  # restarted between two samples (exit code 8)
    metrics.tick(T0 + 10)
    metrics.tick(T0 + 15)
    series = metrics.get_series("A", now=T0 + 16)
    # First sample of each process: no CPU figure (psutil's first reading is 0).
    assert series["cpu_percent"] == [None, 12.0, None, None, 12.0]
    assert series["ram_mb"] == [1024.0, 1024.0, None, 1024.0, 1024.0]
    assert series["gap"] == [False, False, True, False, False]
    assert series["t"][1] < series["t"][2] < series["t"][3] == T0 + 10


@pytest.mark.parametrize("how", ["exit8_relaunch", "crash_restart", "exit_not_recorded"])
def test_restart_slower_than_a_sample_keeps_history(fake, how):
    """The relaunch (exit code 8) or crash restart takes longer than one sample
    interval, so a tick sees A not running: its history stays, with a gap."""
    fake.procs["A"] = (100, T0)
    for i in range(3):
        metrics.tick(T0 + i * 5)
    del fake.procs["A"]
    if how == "exit8_relaunch":
        fake.starting.add("A")
    elif how == "crash_restart":
        fake.exits["A"] = (T0 + 12, 1)  # crashed; its restart is pending (backoff)
        pending_restart("A")
    else:
        # Gone, not yet starting, its exit not recorded (the worker is
        # finishing or about to relaunch after exit code 8); an older clean
        # exit of an earlier run must not count.
        fake.exits["A"] = (T0 - 100, 0)
        assert metrics.tick(T0 + 12) == []
        fake.starting.add("A")
    for i in range(3, 6):
        assert metrics.tick(T0 + i * 5) == []
    fake.starting.discard("A")
    fake.procs["A"] = (101, T0 + 28)
    metrics.tick(T0 + 30)
    series = metrics.get_series("A", now=T0 + 31)
    assert len(series["t"]) == 5  # 3 old samples, a gap, the new one
    assert series["gap"] == [False, False, False, True, False]


def pending_restart(name, pending=True):
    """Put services/autorestart's state for *name* in (or out of) "restart pending"."""
    import services.autorestart as ar

    st = ar._states.setdefault(name, ar._State())
    st.restart_at = time.time() + 30 if pending else None


def test_history_stays_while_a_crash_restart_is_pending(fake):
    fake.procs["A"] = (100, T0)
    metrics.tick(T0)
    del fake.procs["A"]
    fake.exits["A"] = (T0 + 2, 1)
    pending_restart("A")  # e.g. a 300 s backoff, or postponed during an update
    metrics.tick(T0 + 5)
    metrics.tick(T0 + 600)
    assert len(metrics.get_series("A", now=T0 + 6)["t"]) == 1
    assert metrics.get_cached_usage("A") is None  # never the gone process's figures
    pending_restart("A", False)  # gave up, cancelled, or the user stopped it
    metrics.tick(T0 + 605)
    assert metrics.get_series("A", now=T0 + 606)["t"] == []


def test_history_survives_a_restart_firing_during_the_check(fake, monkeypatch):
    """The backoff ends while a tick checks the stopped server: the restart
    clears "pending" and reserves the instance (under autorestart's lock, which
    the pending check waits on) before that check answers False."""
    import services.autorestart as ar

    fake.procs["A"] = (100, T0)
    metrics.tick(T0)
    del fake.procs["A"]
    fake.exits["A"] = (T0 + 2, 1)
    pending_restart("A")
    real = ar.is_restart_pending

    def restart_fires_meanwhile(name):
        if name == "A" and "A" not in fake.starting:
            pending_restart("A", False)
            fake.starting.add("A")
        return real(name)

    monkeypatch.setattr(ar, "is_restart_pending", restart_fires_meanwhile)
    metrics.tick(T0 + 300)  # long past the exit's short grace
    fake.starting.discard("A")
    fake.procs["A"] = (200, T0 + 301)
    metrics.tick(T0 + 305)
    series = metrics.get_series("A", now=T0 + 306)
    assert series["gap"] == [False, True, False]  # pre-crash sample kept


def test_crash_without_a_restart_drops_history_after_the_short_grace(fake):
    """Auto-restart off, a give-up, or a force-killed user stop: no restart
    is pending, so the history goes once the exit has had time to be reported."""
    fake.procs["A"] = (100, T0)
    metrics.tick(T0)
    del fake.procs["A"]
    fake.exits["A"] = (T0 + 2, 1)
    metrics.tick(T0 + 5)  # just exited: its crash report may still be coming
    assert len(metrics.get_series("A", now=T0 + 6)["t"]) == 1
    metrics.tick(T0 + 2 + metrics.EXIT_PENDING_SECONDS + 1)
    assert metrics.get_series("A", now=T0 + 30)["t"] == []


def test_cached_values_of_a_replaced_process_are_not_served(fake):
    fake.procs["A"] = (100, T0)
    metrics.tick()
    assert metrics.get_cached_usage("A") == (1024, 12)
    fake.procs["A"] = (101, T0 + 3)  # restarted before the next sample
    assert metrics.get_cached_usage("A") is None
    assert metrics.get_cached_players("A") == (False, None)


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
    assert body["running_instances"][0]["cpu_percent"] == 12
    assert body["ram_mb"] == 1024 and body["players"] == 3
    assert live_players == [1]  # the players query was not repeated either

    # A sample without a player count (plugin not answering): ask live.
    fake.players.pop("A")
    metrics.tick()
    assert server_api.status()["players"] == 7 and live_players == [1, 1]

    # Active instance B isn't the one running: B's players are asked live.
    monkeypatch.setattr(settings, "get_active_instance", lambda: "B")
    fake.players["A"] = 3
    metrics.tick()
    assert server_api.status()["players"] == 7 and live_players == [1, 1, 1]


def test_stale_cache_falls_back_to_live(fake, monkeypatch):
    fake.procs["A"] = (100, T0)
    metrics.tick()
    assert metrics.get_cached_usage("A") == (1024, 12)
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


def test_sampler_thread_samples_and_stops(fake, monkeypatch):
    monkeypatch.setattr(metrics, "SAMPLE_INTERVAL_SECONDS", 0.02)
    monkeypatch.setattr(metrics, "_thread", None)
    monkeypatch.setattr(metrics, "_executor", None)
    fake.procs["A"] = (1, T0)
    fake.players["A"] = 2
    metrics.start_sampler()
    try:
        deadline = time.monotonic() + 10
        while len(metrics._buffers.get("A", [])) < 3:
            assert time.monotonic() < deadline, "sampler did not sample"
            time.sleep(0.01)
        thread = metrics._thread
        metrics.start_sampler()  # already running: no second thread
        assert metrics._thread is thread
    finally:
        metrics.stop_sampler(timeout=5)
    assert metrics._thread is None and metrics._executor is None
    assert not thread.is_alive()
    # A tick still running at stop time doesn't recreate the executor.
    assert metrics.tick() == ["A"]
    assert metrics._executor is None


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
        "/api/metrics/series/A?points=x",
        "/api/metrics/series/A?window=1",
        "/api/metrics/sparklines?window=99999",
        "/api/metrics/sparklines?points=0",
    ],
)
def test_api_rejects_bad_params(fake, client, url):
    assert client.get(url).status_code == 422


def test_api_instance_name_is_only_a_lookup_key(fake, client):
    """Names are never paths here, so any name (a..b included) just finds no
    history."""
    body = client.get("/api/metrics/series/a..b").json()
    assert body["instance"] == "a..b" and body["points"] == 0


# ---------------------------------------------------------------------------
# Per-instance players query
# ---------------------------------------------------------------------------


def test_webserver_config_port_from_config_else_fallback(tmp_path):
    import json

    from services import nitrado_query as nq

    assert nq._get_webserver_config(str(tmp_path), fallback_port=5620)[1] == 5620
    cfg = tmp_path / "mods" / "Nitrado_WebServer"
    cfg.mkdir(parents=True)
    (cfg / "config.json").write_text(
        json.dumps({"BindHost": "0.0.0.0", "BindPort": 7001, "Tls": {"Insecure": True}})
    )
    assert nq._get_webserver_config(str(tmp_path), fallback_port=5620) == (
        nq.DEFAULT_HOST,
        7001,
        False,
    )


def test_query_players_for_uses_that_instances_port(tmp_path, monkeypatch):
    from services import nitrado_query as nq
    from utils import paths

    asked = []
    monkeypatch.setattr(nq, "_query_players_at", lambda h, p, s: asked.append((h, p, s)) or 4)
    monkeypatch.setattr(paths, "resolve_instance_by_name", lambda n, *parts: str(tmp_path / n))
    ports = {"A": 5520}
    monkeypatch.setattr(server_svc, "get_running_game_port", lambda n: ports.get(n))
    assert nq.query_players_for("B") is None and asked == []  # not running
    assert nq.query_players_for("A") == 4
    assert asked == [(nq.DEFAULT_HOST, 5520 + nq.NITRADO_OFFSET, True)]


def test_unrecorded_exit_keeps_history_only_briefly(fake):
    fake.procs["A"] = (100, T0)
    metrics.tick(T0)
    del fake.procs["A"]  # gone; no exit recorded and nothing starting
    metrics.tick(T0 + 5)
    assert len(metrics.get_series("A", now=T0 + 6)["t"]) == 1
    metrics.tick(T0 + metrics.EXIT_PENDING_SECONDS + 1)
    assert metrics.get_series("A", now=T0 + 20)["t"] == []


def test_clean_stop_drops_history_at_once(fake):
    fake.procs["A"] = (100, T0)
    metrics.tick(T0)
    del fake.procs["A"]
    fake.exits["A"] = (T0 + 2, 0)
    metrics.tick(T0 + 5)
    assert metrics.get_series("A", now=T0 + 6)["t"] == []
