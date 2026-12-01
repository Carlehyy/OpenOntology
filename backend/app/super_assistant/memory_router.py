"""跨会话记忆管理路由（挂载于 /api/v2/super-assistant 主前缀下）。

全部端点按当前用户 owner 鉴权（bank 跨会话共享，但来源/设置/状态查询
一律过滤 owner）。记忆提炼模型是平台唯一的，由管理员选定、对全部用户
生效；每用户只保留自己的 ``enabled`` 开关（跨会话记忆默认关闭，需自行
打开）。写路径 commit 后按行内 dispatch_id 代次派发 NATS 加速推进；派发
失败由 memory_tasks.drain_once 补发兜底。
"""
from __future__ import annotations

from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import RedirectResponse
import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.auth.models import User
from app.deps import get_current_user, get_db
from app.model_configs.models import ModelConfig
from app.shared.config import settings as platform_settings
from app.super_assistant import hindsight_memory, hindsight_sso, memory_llm
from app.super_assistant.memory_models import (
    SuperAssistantMemoryModelSetting,
    SuperAssistantMemorySetting,
    SuperAssistantMemorySource,
)
from app.super_assistant.memory_schemas import (
    MemoryConsoleEntryOut,
    MemorySearchOut,
    MemorySearchRequest,
    MemorySettingsOut,
    MemorySettingsUpdate,
    MemoryStatusOut,
    RecallItemOut,
    SourceCreate,
    SourceListOut,
    SourceOut,
)

router = APIRouter()
# 控制面一键免密中继（/memory/console/sso）：浏览器以顶层导航抵达，带不上
# 平台 Bearer 头——有意不挂 assistant_guard，凭证是 entry 签发的一次性票据
# （HMAC + 90s TTL + Redis 单次消费），管理员边界在签发时已校验。
console_router = APIRouter()

# 中继路径相对本路由的挂载前缀（main.py 固定 /api/v2/super-assistant）；
# entry 需要返回可直接导航的绝对路径，故在此展开一次。
_CONSOLE_RELAY_PATH = "/memory/console/sso"
_API_PREFIX = "/api/v2/super-assistant"

# 初期仅允许 openai / openai 兼容线
_ALLOWED_PROVIDERS = {"openai", "compatible"}


def _validate_model_config(db: Session, model_config_id: str) -> ModelConfig:
    """管理员显式指定的平台记忆模型必须合法、启用且通过能力探测。

    调用方必须先确认是管理员再调用：探测是一次真实的模型调用。失效直接
    400，不回退、不猜测其他模型。
    """
    config = db.get(ModelConfig, model_config_id)
    if config is None or config.config_type != "llm":
        raise HTTPException(status_code=400, detail="模型配置不存在或不是 LLM")
    if not config.enabled:
        raise HTTPException(status_code=400, detail="模型配置未启用")
    if str(config.provider or "").lower() not in _ALLOWED_PROVIDERS:
        raise HTTPException(
            status_code=400,
            detail="记忆模型初期仅支持 openai / openai 兼容线",
        )
    result = memory_llm.validate_memory_model(db, config.id)
    if not isinstance(result, dict) or not result.get("ok"):
        message = (
            str(result.get("message") or "记忆模型能力测试未通过")
            if isinstance(result, dict) else "记忆模型能力测试未通过"
        )
        raise HTTPException(status_code=400, detail=message[:300])
    return config


def _strict_web_origin(configured: str) -> str | None:
    """归一化部署级 Web 入口；任何非 origin 形态返回 None（不静默纠正）。

    控制面地址由部署推导/运维填写，须是 scheme://host[:port]：带路径、查询、
    凭据、空白、控制字符或反斜杠一律拒绝，避免把非入口形态下发给浏览器。
    """
    try:
        parsed = urlsplit(configured)
        port = parsed.port
        if (
            parsed.scheme in {"http", "https"} and parsed.hostname
            and parsed.username is None and parsed.password is None
            and parsed.path in {"", "/"} and "?" not in configured and "#" not in configured
            and not any(
                char.isspace() or ord(char) < 32 or ord(char) == 127 or char == "\\"
                for char in configured
            )
        ):
            host = parsed.hostname.lower()
            if ":" in host:
                host = f"[{host}]"
            suffix = f":{port}" if port is not None else ""
            return f"{parsed.scheme}://{host}{suffix}"
    except ValueError:
        pass
    return None


def _platform_model(db: Session) -> tuple[str | None, bool]:
    """平台记忆模型快照：(单例行里存储的模型配置 id, 当前是否可用)。

    可用性与自动沉淀的写入闸门、记忆网关同源（memory_llm.get_memory_model_config）。
    所选配置失效时 id 仍原样返回，由 ``automatic_ready=False`` 表达失效。
    """
    setting = db.get(
        SuperAssistantMemoryModelSetting, SuperAssistantMemoryModelSetting.DEFAULT_ID,
    )
    return (
        setting.model_config_id if setting is not None else None,
        memory_llm.get_memory_model_config(db) is not None,
    )


def _get_or_create(db: Session, model: type, ident: str):
    """按单列主键取设置行；不存在则创建。

    迁移 0157 已建好平台单例行，常规请求走到的是直接命中。行缺失时（只有
    create_all 的库、手工删行）并发首写由主键约束仲裁：败者在 SAVEPOINT
    回滚后改读胜者提交的行并照常更新，而不是以 500 失败。调用方应先完成
    校验/探测再调用本函数，使冲突窗口只剩这一次 INSERT。
    """
    existing = db.get(model, ident)
    if existing is not None:
        return existing
    (primary_key,) = sa.inspect(model).primary_key
    candidate = model(**{primary_key.name: ident})
    try:
        with db.begin_nested():
            db.add(candidate)
            db.flush()
    except IntegrityError:
        existing = db.get(model, ident)
        if existing is None:
            raise
        return existing
    return candidate


def _memory_settings_out(db: Session, current_user: User) -> MemorySettingsOut:
    web_url = None
    # 原生控制台是部署级管理入口，不沿用用户级 bank 的隔离边界。
    # 只向管理员返回独立配置的地址，不推导内网端口，也不附带服务凭据。
    configured = platform_settings.hindsight_web_url
    if current_user.role == "admin" and configured:
        web_url = _strict_web_origin(configured)
    model_config_id, automatic_ready = _platform_model(db)
    return MemorySettingsOut(
        enabled=hindsight_memory.get_settings(db, current_user.id).enabled,
        model_config_id=model_config_id,
        automatic_ready=automatic_ready,
        web_url=web_url,
    )


@router.get("/memory/settings", response_model=MemorySettingsOut)
def get_memory_settings(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """读取记忆设置：本人的 ``enabled`` 开关与平台记忆模型（对所有用户可见）。"""
    return _memory_settings_out(db, current_user)


@router.patch("/memory/settings", response_model=MemorySettingsOut)
def update_memory_settings(
    body: MemorySettingsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """更新记忆设置。

    - ``enabled``：当前用户自己的跨会话记忆开关，任何用户可改；
    - ``model_config_id``：平台唯一的记忆模型，**仅管理员可写**。非管理员只要
      携带该字段（含显式 null）一律 403，且在任何模型校验之前拒绝——因此非
      管理员无法借本端点触发记忆模型能力探测（真实的模型调用）。

    校验先于任何落库：探测失败返回 400 时，同请求里的 ``enabled`` 也不会
    被顺带写入。并发提交由主键约束与行锁仲裁，后写者覆盖先写者，不返回 500。
    """
    wants_model = "model_config_id" in body.model_fields_set
    if wants_model and current_user.role != "admin":
        raise HTTPException(
            status_code=403, detail="记忆模型为平台级配置，仅管理员可修改")

    model_config_id: str | None = None  # 显式 null 表示清空选择
    if wants_model and body.model_config_id:
        model_config_id = _validate_model_config(db, body.model_config_id).id

    if wants_model:
        _get_or_create(
            db, SuperAssistantMemoryModelSetting,
            SuperAssistantMemoryModelSetting.DEFAULT_ID,
        ).model_config_id = model_config_id
    if body.enabled is not None:
        _get_or_create(db, SuperAssistantMemorySetting, current_user.id).enabled = body.enabled

    db.commit()
    return _memory_settings_out(db, current_user)


@router.post("/memory/console/entry", response_model=MemoryConsoleEntryOut)
def create_memory_console_entry(
    request: Request,
    current_user: User = Depends(get_current_user),
) -> MemoryConsoleEntryOut:
    """签发一次性票据，返回平台 origin 下的控制面免密中继地址。

    管理员边界在这里校验；中继本身无平台守卫（浏览器顶层导航带不上 Bearer
    头），票据即凭证。任一前置条件不满足都 fail-closed，前端保留"原生地址
    直开 + 控制台密钥登录"的手动兜底。
    """
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="仅管理员可访问记忆控制台")
    web_url = _strict_web_origin(platform_settings.hindsight_web_url)
    if web_url is None:
        raise HTTPException(status_code=503, detail="记忆控制台入口未配置")
    if not hindsight_sso.relay_ready():
        raise HTTPException(status_code=503, detail="记忆控制台单点登录未配置")
    # 会话 cookie 按主机存储（忽略端口）：只有平台与控制面同主机时，中继
    # 下发的 cookie 才会被控制面接收。平台改用域名访问时退回手动密钥登录。
    console_host = urlsplit(web_url).hostname or ""
    if (request.url.hostname or "").lower() != console_host:
        raise HTTPException(
            status_code=503,
            detail="记忆控制台与当前访问地址不同源，请改用访问密钥登录",
        )
    ticket = hindsight_sso.issue_ticket(str(current_user.id))
    return MemoryConsoleEntryOut(
        redirect_url=f"{_API_PREFIX}{_CONSOLE_RELAY_PATH}?ticket={ticket}",
    )


@console_router.get(_CONSOLE_RELAY_PATH)
def consume_memory_console_entry(ticket: str = "") -> RedirectResponse:
    """校验票据并在服务端登录控制面，把会话 cookie 透传给浏览器。

    任何失败都 302 回控制面根地址且不种 cookie，落到其自带密钥登录页；
    响应钉 no-store，密钥与票据都不进响应体与日志。
    """
    web_url = _strict_web_origin(platform_settings.hindsight_web_url)
    redirect = RedirectResponse(url=web_url or "/", status_code=302)
    redirect.headers["cache-control"] = "no-store"
    if web_url is None or hindsight_sso.consume_ticket(ticket) is None:
        return redirect
    cookies = hindsight_sso.sign_in_session_cookies()
    if cookies is None:
        return redirect
    for cookie in cookies:
        redirect.headers.append("set-cookie", cookie)
    return redirect


@router.get("/memory/status", response_model=MemoryStatusOut)
def get_memory_status(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return MemoryStatusOut(**hindsight_memory.memory_status(db, current_user.id))


@router.get("/memory/sources", response_model=SourceListOut)
def list_memory_sources(
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    query: str | None = Query(default=None, max_length=200),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    items, total = hindsight_memory.list_sources(
        db, current_user.id, limit=limit, offset=offset, query=query,
    )
    return SourceListOut(
        items=[SourceOut.model_validate(item) for item in items], total=total,
    )


@router.get("/memory/sources/{source_id}", response_model=SourceOut)
def get_memory_source(
    source_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """单条记忆来源（同 owner）：供前端轮请新增/删除/重试后的同步进度。

    与列表不同，这里照常返回 ``forgetting``/``forgotten`` 终态行（forgotten
    是已在上游删除并核实的 tombstone）。来源不存在与属于其他用户统一 404，
    响应与耗时都不区分，不泄露归属。
    """
    source = (
        db.query(SuperAssistantMemorySource)
        .filter(
            SuperAssistantMemorySource.id == source_id,
            SuperAssistantMemorySource.owner_id == current_user.id,
        )
        .first()
    )
    if source is None:
        raise HTTPException(status_code=404, detail="记忆来源不存在")
    return SourceOut.model_validate(source)


@router.post("/memory/search", response_model=MemorySearchOut)
def search_memories(
    body: MemorySearchRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = hindsight_memory.search_memories(db, current_user.id, body.query)
    return MemorySearchOut(
        state=result["state"],
        message=result.get("message"),
        items=[RecallItemOut(**item) for item in result.get("items") or []],
    )


@router.post("/memory/sources", response_model=SourceOut, status_code=201)
def create_memory_source(
    body: SourceCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    try:
        source = hindsight_memory.create_manual_source(
            db,
            owner_id=current_user.id,
            content=body.content,
            correction_of=body.correction_of,
        )
    except hindsight_memory.MemorySourceNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    db.commit()
    db.refresh(source)
    # commit 后按行内代次令牌尽力唤醒；失败由对账补发，不回滚已保存的请求。
    hindsight_memory.dispatch_source(source.id, source.dispatch_id)
    return SourceOut.model_validate(source)


@router.delete("/memory/sources/{source_id}", response_model=SourceOut)
def delete_memory_source(
    source_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    source = hindsight_memory.forget_source(db, current_user.id, source_id)
    if source is None:
        raise HTTPException(status_code=404, detail="记忆来源不存在")
    db.commit()
    db.refresh(source)
    # commit 后按行内代次令牌尽力唤醒；失败由对账补发，不回滚已保存的请求。
    hindsight_memory.dispatch_source(source.id, source.dispatch_id)
    return SourceOut.model_validate(source)


@router.post("/memory/sources/{source_id}/retry", response_model=SourceOut)
def retry_memory_source(
    source_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    try:
        source = hindsight_memory.retry_source(db, current_user.id, source_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if source is None:
        raise HTTPException(status_code=404, detail="记忆来源不存在")
    db.commit()
    db.refresh(source)
    # commit 后按行内代次令牌尽力唤醒；失败由对账补发，不回滚已保存的请求。
    hindsight_memory.dispatch_source(source.id, source.dispatch_id)
    return SourceOut.model_validate(source)
