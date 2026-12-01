"""multica 外部集成端点（独立子路由：router.py 已贴近架构测试行数上限）。

配置读写与连接测试；路径与主路由同前缀，鉴权由 main.py 挂载时的
menu_guard("super_assistant") 统一声明。多 profile 端点与旧四端点并存：
旧 /multica/config|test|workspaces 契约不变（统一读写生效 profile），
/multica/profiles* 为显式多 profile 管理面。路由层只做错误
码翻译，全部业务/事务归 multica_service；/multica/tasks* 任务中心只读
端点同样只做错误码翻译，业务归 multica_tasks。
"""
from __future__ import annotations

from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy.orm import Session

from app.auth.models import User
from app.deps import get_current_user, get_db
from app.super_assistant import multica_service, multica_tasks
from app.super_assistant.multica_client import MulticaClientError, valid_cursor
from app.super_assistant.schemas import (
    MulticaConfigOut,
    MulticaConfigUpdate,
    MulticaProfileCreate,
    MulticaProfileOut,
    MulticaProfileTestRequest,
    MulticaProfileUpdate,
    MulticaProfilesOut,
    MulticaTaskCommentsOut,
    MulticaTaskDetailOut,
    MulticaTaskErrorOut,
    MulticaTaskPageOut,
    MulticaTestOut,
    MulticaTestRequest,
    MulticaWorkspacesOut,
)

router = APIRouter()


def _profile_http_error(exc: Exception) -> HTTPException:
    """服务层错误 → HTTP 状态码：缺失 404、冲突 409、其余请求错误 400。"""
    if isinstance(exc, multica_service.MulticaProfileNotFoundError):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, multica_service.MulticaProfileConflictError):
        return HTTPException(status_code=409, detail=str(exc))
    return HTTPException(status_code=400, detail=str(exc))


@router.get("/multica/config", response_model=MulticaConfigOut)
def get_multica_config(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaConfigOut:
    return multica_service.read_config(db, current_user.id)


@router.put("/multica/config", response_model=MulticaConfigOut)
def update_multica_config(
    body: MulticaConfigUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaConfigOut:
    try:
        config = multica_service.save_config(db, current_user.id, body)
    except (MulticaClientError, multica_service.MulticaServiceError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return multica_service.config_view(config)


@router.get("/multica/workspaces", response_model=MulticaWorkspacesOut)
def list_multica_workspaces(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaWorkspacesOut:
    try:
        return multica_service.list_config_workspaces(db, current_user.id)
    except multica_service.MulticaServiceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except MulticaClientError as exc:
        # 上游 multica 实例不可达：网关侧失败，前端回落已保存工作区兜底
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.post("/multica/test", response_model=MulticaTestOut)
def test_multica_connection(
    body: MulticaTestRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaTestOut:
    try:
        return multica_service.test_connection(
            db,
            current_user.id,
            base_url=body.base_url,
            token=body.token,
        )
    except MulticaClientError as exc:
        # 地址/SSRF 校验失败是请求错误；连通性失败由 service 内部转 ok=False
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/multica/profiles", response_model=MulticaProfilesOut)
def list_multica_profiles(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaProfilesOut:
    try:
        return multica_service.list_profiles(db, current_user.id)
    except multica_service.MulticaServiceError as exc:
        raise _profile_http_error(exc) from exc


@router.post("/multica/profiles", response_model=MulticaProfileOut, status_code=201)
def create_multica_profile(
    body: MulticaProfileCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaProfileOut:
    try:
        return multica_service.create_profile(db, current_user.id, body)
    except multica_service.MulticaServiceError as exc:
        raise _profile_http_error(exc) from exc
    except MulticaClientError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.patch("/multica/profiles/{profile_id}", response_model=MulticaProfileOut)
def update_multica_profile(
    profile_id: str,
    body: MulticaProfileUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaProfileOut:
    try:
        return multica_service.update_profile(db, current_user.id, profile_id, body)
    except multica_service.MulticaServiceError as exc:
        raise _profile_http_error(exc) from exc
    except MulticaClientError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/multica/profiles/{profile_id}/activate", response_model=MulticaProfileOut)
def activate_multica_profile(
    profile_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaProfileOut:
    try:
        return multica_service.activate_profile(db, current_user.id, profile_id)
    except multica_service.MulticaServiceError as exc:
        raise _profile_http_error(exc) from exc


@router.delete("/multica/profiles/{profile_id}", status_code=204)
def delete_multica_profile(
    profile_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> Response:
    try:
        multica_service.delete_profile(db, current_user.id, profile_id)
    except multica_service.MulticaServiceError as exc:
        raise _profile_http_error(exc) from exc
    return Response(status_code=204)


@router.post("/multica/profiles/{profile_id}/test", response_model=MulticaTestOut)
def test_multica_profile(
    profile_id: str,
    body: MulticaProfileTestRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaTestOut:
    try:
        return multica_service.test_profile(
            db, current_user.id, profile_id,
            base_url=body.base_url, token=body.token,
        )
    except multica_service.MulticaServiceError as exc:
        raise _profile_http_error(exc) from exc
    except MulticaClientError as exc:
        # 地址/SSRF 校验失败是请求错误；连通性失败由 service 内部转 ok=False
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/multica/profiles/{profile_id}/workspaces", response_model=MulticaWorkspacesOut)
def list_multica_profile_workspaces(
    profile_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaWorkspacesOut:
    try:
        return multica_service.list_profile_workspaces(db, current_user.id, profile_id)
    except multica_service.MulticaServiceError as exc:
        raise _profile_http_error(exc) from exc
    except MulticaClientError as exc:
        # 与 GET /multica/workspaces 同口径：上游不可达按网关失败 502
        raise HTTPException(status_code=502, detail=str(exc)) from exc


# ---------------------------------------------------------------------------
# 任务中心只读端点：profile_id / revision 在全部三个端点必填，且只做等值
# 校验（不参与选择来源）。成功与错误响应都带 Cache-Control: no-store。
# ---------------------------------------------------------------------------

_MULTICA_TASK_HEADERS = {"Cache-Control": "no-store"}
_TASK_ERROR_RESPONSES = {
    400: {"model": MulticaTaskErrorOut,
          "description": "MULTICA_TASK_CURSOR_INVALID：before 与 before_id 必须成对，且为上一页返回的原始游标（RFC3339Nano + UUID）"},
    403: {"model": MulticaTaskErrorOut, "description": "MULTICA_TASKS_FORBIDDEN：平台默认共享来源仅管理员可读"},
    404: {"model": MulticaTaskErrorOut, "description": "MULTICA_TASK_NOT_FOUND：任务不存在或不属于当前工作区"},
    409: {"model": MulticaTaskErrorOut,
          "description": "MULTICA_TASK_SOURCE_CHANGED：来源已变更；MULTICA_TASKS_UNCONFIGURED：未启用配置"},
    429: {"model": MulticaTaskErrorOut, "description": "MULTICA_TASK_RATE_LIMIT：限流或已达每日限额"},
    502: {"model": MulticaTaskErrorOut, "description": "MULTICA_TASK_UPSTREAM_ERROR：multica 上游失败"},
}


def _task_http_error(exc: multica_tasks.MulticaTaskError) -> HTTPException:
    """任务中心服务错误 → HTTP：状态码由服务给出，响应体固定为 {code, message}。"""
    return HTTPException(
        status_code=exc.status_code,
        detail={"code": exc.code, "message": exc.message},
        headers=dict(_MULTICA_TASK_HEADERS),
    )


def _task_cursor(before: str | None, before_id: str | None) -> tuple[str | None, str | None]:
    """只放行成对、且为真实 RFC3339Nano 时间与规范 UUID 的游标，原样转发。"""
    valid = valid_cursor(before, before_id)
    if valid == (None, None) and (before is not None or before_id is not None):
        raise HTTPException(
            status_code=400,
            detail={"code": "MULTICA_TASK_CURSOR_INVALID",
                    "message": "before 与 before_id 必须成对提供，且为上一页返回的原始游标"},
            headers=dict(_MULTICA_TASK_HEADERS),
        )
    return valid


@router.get(
    "/multica/tasks",
    response_model=MulticaTaskPageOut,
    responses={code: _TASK_ERROR_RESPONSES[code] for code in (403, 409, 429, 502)},
)
def list_multica_tasks(
    response: Response,
    profile_id: str = Query(min_length=1, max_length=64),
    revision: int = Query(ge=1),
    status: Literal["backlog", "todo", "in_progress", "in_review", "blocked", "done"] | None = Query(None),
    offset: int = Query(0, ge=0),
    limit: int = Query(multica_tasks.DEFAULT_PAGE_LIMIT, ge=1, le=multica_tasks.MAX_PAGE_LIMIT),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaTaskPageOut:
    """任务中心：按状态分页列出当前生效来源的任务卡片（最新优先）。"""
    response.headers["Cache-Control"] = "no-store"
    try:
        return multica_tasks.list_tasks(
            db, current_user.id,
            profile_id=profile_id, revision=revision, status=status,
            offset=offset, limit=limit, is_admin=current_user.role == "admin",
        )
    except multica_tasks.MulticaTaskError as exc:
        raise _task_http_error(exc) from exc


@router.get(
    "/multica/tasks/{issue_id}",
    response_model=MulticaTaskDetailOut,
    responses={code: _TASK_ERROR_RESPONSES[code] for code in (403, 404, 409, 429, 502)},
)
def get_multica_task(
    response: Response,
    issue_id: UUID,
    profile_id: str = Query(min_length=1, max_length=64),
    revision: int = Query(ge=1),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaTaskDetailOut:
    """任务中心：单个任务详情（含直接子任务）。"""
    response.headers["Cache-Control"] = "no-store"
    try:
        return multica_tasks.get_task(
            db, current_user.id, issue_id,
            profile_id=profile_id, revision=revision, is_admin=current_user.role == "admin",
        )
    except multica_tasks.MulticaTaskError as exc:
        raise _task_http_error(exc) from exc


@router.get(
    "/multica/tasks/{issue_id}/comments",
    response_model=MulticaTaskCommentsOut,
    responses={code: _TASK_ERROR_RESPONSES[code] for code in (400, 403, 404, 409, 429, 502)},
)
def list_multica_task_comments(
    response: Response,
    issue_id: UUID,
    profile_id: str = Query(min_length=1, max_length=64),
    revision: int = Query(ge=1),
    before: str | None = Query(None, description="上一页返回的 next_before（RFC3339Nano），原样回传"),
    before_id: str | None = Query(None, description="上一页返回的 next_before_id（UUID），原样回传"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> MulticaTaskCommentsOut:
    """任务中心：任务的原生评论，首页为最近一页，之后用成对游标向前翻。"""
    response.headers["Cache-Control"] = "no-store"
    before, before_id = _task_cursor(before, before_id)
    try:
        return multica_tasks.list_task_comments(
            db, current_user.id, issue_id,
            profile_id=profile_id, revision=revision,
            before=before, before_id=before_id, is_admin=current_user.role == "admin",
        )
    except multica_tasks.MulticaTaskError as exc:
        raise _task_http_error(exc) from exc
