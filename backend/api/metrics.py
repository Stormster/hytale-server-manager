"""
Metrics history API (charts). Mounted at /api/metrics.

GET /api/metrics/series/{instance}?points=N&window=SECONDS
    One instance's history (raw 5 s samples, or N time buckets).
GET /api/metrics/sparklines?points=60&window=1800
    Every running instance, downsampled to the same buckets, in one call.

Series are columns: t (epoch seconds), cpu_percent, ram_mb, players, gap;
null values mark missing data, gap: true a restart. points is capped at the
number of 5 s samples in the window. Unknown instances get an empty series
(the name is only a lookup key, never a path). See services/metrics.py.
"""

from typing import Optional

from fastapi import APIRouter, Query

from services import metrics

router = APIRouter()


@router.get("/series/{instance}")
def series(
    instance: str,
    points: Optional[int] = Query(default=None, ge=1, le=metrics.MAX_POINTS),
    window: float = Query(
        default=metrics.HISTORY_SECONDS,
        ge=metrics.SAMPLE_INTERVAL_SECONDS,
        le=metrics.HISTORY_SECONDS,
    ),
):
    return metrics.get_series(instance, points=points, window_seconds=window)


@router.get("/sparklines")
def sparklines(
    points: int = Query(default=metrics.SPARKLINE_POINTS, ge=1, le=metrics.MAX_POINTS),
    window: float = Query(
        default=metrics.HISTORY_SECONDS,
        ge=metrics.SAMPLE_INTERVAL_SECONDS,
        le=metrics.HISTORY_SECONDS,
    ),
):
    return metrics.get_sparklines(points=points, window_seconds=window)
