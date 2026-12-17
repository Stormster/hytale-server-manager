"""
Instance management API routes – list, create, import, delete, set active.
"""

import os

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from services import instances as inst_svc
from services import settings

router = APIRouter()


class CreateInstanceRequest(BaseModel):
    name: str


class ImportInstanceRequest(BaseModel):
    name: str
    source_path: str


class SetActiveRequest(BaseModel):
    name: str


class RenameInstanceRequest(BaseModel):
    new_name: str


class ReorderInstancesRequest(BaseModel):
    names: list[str]


class ForgetMissingRequest(BaseModel):
    names: list[str]


@router.get("")
def list_instances():
    return inst_svc.list_instances()


@router.get("/missing")
def missing_instances():
    """Servers in the saved list whose folder can't be found. Read-only."""
    return inst_svc.missing_instances()


@router.post("/missing/forget")
def forget_missing_instances(body: ForgetMissingRequest):
    """Clear saved settings for missing servers. Never touches files."""
    return inst_svc.forget_missing_instances(body.names)


@router.post("")
def create_instance(body: CreateInstanceRequest):
    try:
        result = inst_svc.create_instance(body.name)
        # Auto-activate the new instance (sanitized folder name, not the raw input)
        settings.set_active_instance(result["name"])
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/import")
def import_instance(body: ImportInstanceRequest):
    try:
        result = inst_svc.import_instance(body.name, body.source_path)
        settings.set_active_instance(result["name"])
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.delete("/{name}")
def delete_instance(name: str, delete_files: bool = True):
    try:
        inst_svc.delete_instance(name, delete_files=delete_files)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.put("/{name}/rename")
def rename_instance(name: str, body: RenameInstanceRequest):
    try:
        return inst_svc.rename_instance(name, body.new_name.strip())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.put("/reorder")
def reorder_instances(body: ReorderInstancesRequest):
    """Set the display order of instances."""
    try:
        inst_svc.reorder_instances(body.names)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.put("/active")
def set_active_instance(body: SetActiveRequest):
    root = settings.get_root_dir()
    if not root:
        raise HTTPException(status_code=400, detail="Root directory not configured")

    try:
        inst_dir = inst_svc._resolve_instance_path(root, body.name)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if not os.path.isdir(inst_dir):
        raise HTTPException(status_code=404, detail=f"Instance '{body.name}' not found")

    settings.set_active_instance(body.name)
    return {"ok": True, "active_instance": body.name}
