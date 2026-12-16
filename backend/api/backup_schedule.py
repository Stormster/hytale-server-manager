"""
Scheduled backups API – per-instance schedule, retention and backup-before-update
settings, plus the schedule's status. Mounted at /api/backup-schedule.

GET  /api/backup-schedule                  every instance's status
GET  /api/backup-schedule/{instance}       one instance's status
PUT  /api/backup-schedule/{instance}       change settings (partial), returns status
POST /api/backup-schedule/{instance}/run   take a scheduled backup now (queued)

Status fields: see services/backup_schedule.get_status. Times are ISO 8601 UTC.
"""

import os
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict

from services import backup_schedule as schedule
from services import instances as inst_svc
from services import settings

router = APIRouter()


class BackupScheduleUpdate(BaseModel):
    """Any subset of the settings. Ranges are checked by the service (400 on error)."""

    model_config = ConfigDict(extra="forbid")

    mode: Optional[str] = None  # "off" | "interval" | "daily"
    interval_hours: Optional[int] = None  # 1..168
    daily_time: Optional[str] = None  # "HH:MM", local time
    keep_last: Optional[int] = None  # 1..1000
    keep_days: Optional[int] = None  # 0..3650, 0 = count only
    backup_before_update: Optional[bool] = None


def _existing_instance(name: str) -> str:
    root = settings.get_root_dir()
    if not root:
        raise HTTPException(status_code=400, detail="No servers folder configured.")
    try:
        path = inst_svc._resolve_instance_path(root, name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if not os.path.isdir(path):
        raise HTTPException(status_code=404, detail=f"Instance '{name}' not found")
    return name


def _instance_names() -> list[str]:
    """Instance folders shown in the manager, in display order. (Not
    inst_svc.list_instances: that also assigns ports and scans backups.)"""
    root = settings.get_root_dir()
    if not root or not os.path.isdir(root):
        return []
    ignored = set(settings.get_ignored_instances())
    names = [
        name
        for name in os.listdir(root)
        if not name.startswith(".")
        and name not in ignored
        and os.path.isdir(os.path.join(root, name))
    ]
    order = settings.get_instance_order()
    return sorted(names, key=lambda n: (order.index(n) if n in order else len(order), n))


@router.get("")
def list_status():
    return {
        "scheduler_running": schedule.is_scheduler_running(),
        "instances": {name: schedule.get_status(name) for name in _instance_names()},
    }


@router.get("/{instance}")
def get_status(instance: str):
    return schedule.get_status(_existing_instance(instance))


@router.put("/{instance}")
def update_settings(instance: str, body: BackupScheduleUpdate):
    name = _existing_instance(instance)
    update = body.model_dump(exclude_unset=True)
    # An explicit null means "leave unchanged", like an omitted field.
    update = {k: v for k, v in update.items() if v is not None}
    try:
        schedule.set_settings(name, update)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return schedule.get_status(name)


@router.post("/{instance}/run", status_code=202)
def run_now(instance: str):
    name = _existing_instance(instance)
    try:
        schedule.request_run_now(name)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return {"ok": True, "queued": True}
