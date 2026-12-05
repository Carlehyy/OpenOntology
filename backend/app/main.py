"""
OntoPrompt API v2

架构：FastAPI + PostgreSQL + Neo4j + MinIO + Redis + NATS executor + n8n + Chromium CDP
v2 新增：Pipelines 全链路（Connection→Dataset→Transform→Curated→Mapping）
v1 兼容：仅保留仍在支持范围内的 /api/v1/* 路由

启动：uvicorn app.main:app --host 0.0.0.0 --port 8000
"""
from fastapi import FastAPI, Depends, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from contextlib import asynccontextmanager

import logging

from sqlalchemy.orm import Session
from app.database import SessionLocal
from app.config import settings
from app.bootstrap import health as bootstrap_health
from app.bootstrap.lifecycle import application_lifespan
from app.bootstrap.seeding import seed_database
from app.routers import auth, ontologies, entities, logic, actions, graph, settings as settings_router, export, domains
from app.model_configs.router import router as model_configs_router
from app.platform.router import router as overview_router
from app.routers import formal as formal_router
from app.routers import sentinel as sentinel_router
from app.routers import collectors as collectors_router
from app.data_channel.connections import router as connections_v2
from app.data_channel.datasets import router as datasets_v2
from app.data_channel.integrated import router as integrated_datasets_v2
from app.data_channel.query import router as unified_query_v2
from app.data_channel.pipelines import router as pipelines_v2
from app.ontologies.graph import v2_router as graph_v2
from app.data_channel.datasets import search_router as search_v2
from app.data_channel.curated import router as curated_v2
from app.ontologies.mappings import router as mappings_v2
from app.data_channel.sync_tasks import incremental_router as incremental_v2
from app.ontologies.logic import v2_router as logic_actions_v2
from app.ontologies.versions import router as versions_v2
from app.ontologies.attribute_schemas import router as attr_schemas_v2
from app.ontologies.inference import router as inference_v2
from app.data_channel.sync_tasks import router as sync_tasks_v2
from app.data_channel.pipeline_tasks import router as pipeline_tasks_v2
from app.data_channel.steward import router as steward_v2
from app.data_channel.steward import browser_ws as steward_browser_ws
from app.data_channel.file_assets import router as pipeline_file_assets
from app.data_channel.transforms import test_data_router as test_data_v2
from app.data_channel.access import asset_lake_access_guard
from app.data_channel.datasets.sharing_router import (
    management_router as manual_sharing_router,
    public_router as public_manual_sharing_router,
)
# 用户变量公开只读查询（n8n 等外部流水线持 per-user 查询密钥调用）。
from app.auth.public_query import public_router as auth_public_query_router
from app.ontologies.access import legacy_ontology_write_guard

_seed_db = seed_database

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Compatibility wrapper: callers may still monkeypatch app.main._seed_db.
    async with application_lifespan(app, seed_database=_seed_db):
        yield

# Production 下关闭交互文档：外网仅经 Nginx 暴露 /api 等业务路径，
# /docs 不代理本就不可达，此处再关一层防止 backend 端口被误发布；
# 非 production 环境保留便于调试。契约指纹测试走进程内 app.openapi()，不受影响。
_disable_docs = settings.environment == "production"

# 应用日志兜底：uvicorn 只配置 uvicorn.* 三个 logger，app.*/root 无 handler 时
# 有效级别为 WARNING，INFO 级审计日志（如世界模型发布/调用）会被整条丢弃。
# 为 app.* 挂 stderr handler（幂等）；级别经 APP_LOG_LEVEL 调节；测试环境不装
# （避免 pytest -s 刷屏与 --log-cli 双写，caplog 自带级别控制不受影响）。
if settings.environment != "test":
    _app_logger = logging.getLogger("app")
    if not _app_logger.handlers:
        _handler = logging.StreamHandler()
        try:
            from app.platform.observability.middleware import _RequestIdLogFilter
            _handler.addFilter(_RequestIdLogFilter())
            _log_fmt = "%(asctime)s %(levelname)s %(name)s [%(request_id)s] %(message)s"
        except Exception:  # 可观测性模块不可用时退回无 request_id 的裸格式
            _log_fmt = "%(asctime)s %(levelname)s %(name)s %(message)s"
        _handler.setFormatter(logging.Formatter(_log_fmt))
        _app_logger.setLevel(settings.app_log_level)
        _app_logger.addHandler(_handler)

app = FastAPI(
    title="OntoPrompt API",
    version="0.1.0",
    lifespan=lifespan,
    docs_url=None if _disable_docs else "/docs",
    redoc_url=None if _disable_docs else "/redoc",
    openapi_url=None if _disable_docs else "/openapi.json",
)


# Pydantic/FastAPI validation errors echo the offending input verbatim.  For
# credential-bearing integrated source payloads and native MCP authorization,
# that echo would leak secrets into responses and logs. These two request
# families redact inputs; other routes keep the stock validation response.
from fastapi import Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.responses import JSONResponse

_REDACTED_INPUT_KEYS = frozenset({"password", "_encrypted", "connection_string"})
# Credential-bearing containers: their echoed input is redacted wholesale,
# including malformed values (e.g. a connection URI passed where an object is
# expected), because any spelling of these fields may embed secrets.
_REDACTED_CONTAINER_KEYS = frozenset({"source_connection", "config"})
_REDACTION_PATH_PREFIX = "/api/v2/integrated-datasets"


def _redact_validation_value(value):
    if isinstance(value, dict):
        return {key: ("[redacted]" if key in _REDACTED_INPUT_KEYS | _REDACTED_CONTAINER_KEYS
                      else _redact_validation_value(item))
                for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_redact_validation_value(item) for item in value]
    return value


@app.exception_handler(RequestValidationError)
async def _redact_validation_input(request: Request, exc: RequestValidationError):
    if (request.url.path.startswith("/api/v2/super-assistant/weknora/mcp-endpoints/")
            and request.url.path.endswith("/connect")):
        errors = jsonable_encoder(exc.errors())
        for error in errors:
            error.pop("input", None)
        return JSONResponse(status_code=422, content={"detail": errors})
    if not request.url.path.startswith(_REDACTION_PATH_PREFIX):
        return await request_validation_exception_handler(request, exc)
    # jsonable_encoder first (same encoder as the stock handler): ctx may hold
    # ValueError objects that a plain json.dumps could never serialize.
    errors = jsonable_encoder(exc.errors())
    for error in errors:
        loc = tuple(str(part) for part in error.get("loc", ()))
        if "input" in error:
            if any(part in _REDACTED_INPUT_KEYS | _REDACTED_CONTAINER_KEYS for part in loc):
                error["input"] = "[redacted]"
            else:
                error["input"] = _redact_validation_value(error["input"])
    return JSONResponse(status_code=422, content={"detail": errors})


@app.get("/health/live", tags=["health"])
def liveness():
    """Process liveness only; dependency readiness is exposed separately."""
    return bootstrap_health.liveness_payload()


# Compatibility aliases: old imports keep object identity, and patching
# ``app.main.urllib.request.urlopen`` still mutates the module used by the
# canonical probe implementation.
urllib = bootstrap_health.urllib
_probe_http_service = bootstrap_health.probe_http_service

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        origin.strip()
        for origin in settings.cors_allowed_origins.split(",")
        if origin.strip()
    ],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


# 运行健康度观测：为所有 HTTP 路由记录耗时聚合与慢请求证据。
# 纯 ASGI 中间件，不缓冲 SSE；健康检查/MCP/监控自身按路径豁免。
from app.platform.observability.middleware import PerfMonitoringMiddleware

app.add_middleware(PerfMonitoringMiddleware)

from app.deps import require_admin, require_menu_permission


def menu_guard(menu_key: str, *, read_menu_keys: tuple[str, ...] = ()):
    return [Depends(require_menu_permission(menu_key, read_menu_keys=read_menu_keys))]


overview_guard = menu_guard("overview")
ontology_guard = menu_guard(
    "ontologies",
    read_menu_keys=("agent", "explore", "events", "world_model"),
)
models_guard = menu_guard(
    "models",
    read_menu_keys=(
        "super_assistant",
        "explore",
        "ontologies",
        "agent",
        "data.pipelines",
    ),
)
data_guard = menu_guard("data")
pipeline_guard = menu_guard(
    "data.pipelines",
    read_menu_keys=("data.structured", "data.sync_tasks"),
)
agent_guard = menu_guard("agent")
explore_guard = menu_guard("explore")
assistant_guard = menu_guard("super_assistant")
community_plugins_guard = menu_guard("community.plugins")
events_guard = menu_guard("events")
admin_guard = [Depends(require_admin)]

app.include_router(auth.router, prefix="/api/v1/auth", tags=["auth"])
app.include_router(
    overview_router,
    prefix="/api/v1/overview",
    tags=["overview"],
    dependencies=overview_guard,
)
app.include_router(ontologies.router, prefix="/api/v1/ontologies", tags=["ontologies"], dependencies=ontology_guard)
legacy_write_guard = [Depends(legacy_ontology_write_guard)]
legacy_ontology_guard = [*legacy_write_guard, *ontology_guard]
app.include_router(entities.router, prefix="/api/v1/ontologies/{ontology_id}/entities", tags=["entities"], dependencies=legacy_ontology_guard)
app.include_router(logic.router, prefix="/api/v1/ontologies/{ontology_id}/logic", tags=["logic"], dependencies=legacy_ontology_guard)
app.include_router(actions.router, prefix="/api/v1/ontologies/{ontology_id}/actions", tags=["actions"], dependencies=legacy_ontology_guard)
app.include_router(graph.router, prefix="/api/v1/ontologies/{ontology_id}/graph", tags=["graph"], dependencies=ontology_guard)
app.include_router(export.router, prefix="/api/v1/ontologies/{ontology_id}/export", tags=["export"], dependencies=ontology_guard)
app.include_router(domains.router, prefix="/api/v1/domains", tags=["domains"])
app.include_router(model_configs_router, prefix="/api/v1/models", tags=["models"], dependencies=models_guard)
app.include_router(settings_router.router, prefix="/api/v1/settings", tags=["settings"], dependencies=admin_guard)

# 接口代理（API-Hub）管理面统一沿用平台 JWT；机器调用走两条链路：
# n8n 内部代理（Bearer 服务令牌 + revision 钉定）与公开 HTTP 代理
# （per-caller proxy key + /proxy/<slug>）。
from app.api_hub.routers import backup as api_hub_backup
from app.api_hub.routers import interfaces as api_hub_interfaces
from app.api_hub.routers import proxy as api_hub_proxy
from app.api_hub.routers import http_proxy as api_hub_http_proxy
api_hub_interfaces_guard = menu_guard("api_hub.interfaces")
api_hub_history_guard = menu_guard("api_hub.history")
app.include_router(api_hub_interfaces.router, prefix="/api/api-hub", dependencies=api_hub_interfaces_guard)
app.include_router(api_hub_interfaces.runs_router, prefix="/api/api-hub", dependencies=api_hub_history_guard)
app.include_router(api_hub_backup.router, prefix="/api/api-hub", dependencies=api_hub_interfaces_guard)
app.include_router(
    api_hub_http_proxy.admin_router,
    prefix="/api/api-hub",
    dependencies=api_hub_interfaces_guard,
)
# n8n invocation uses API_HUB_INTERNAL_PROXY_TOKEN (falls back to the
# historical API_HUB_SYSTEM_MCP_TOKEN); the endpoint pins interface revisions
# and validates dynamic parameters against the interface contract.
app.include_router(api_hub_proxy.internal_router)
# Ordinary HTTP consumers use per-caller proxy keys and stable /proxy/<slug> URLs.
app.include_router(api_hub_http_proxy.public_router)
asset_lake_guard = [Depends(asset_lake_access_guard), *data_guard]
app.include_router(connections_v2.router, prefix="/api/v2/connections", tags=["v2-connections"], dependencies=asset_lake_guard)
app.include_router(datasets_v2.router, prefix="/api/v2/datasets", tags=["v2-datasets"], dependencies=asset_lake_guard)
app.include_router(integrated_datasets_v2.router, prefix="/api/v2/integrated-datasets", tags=["v2-integrated-datasets"], dependencies=asset_lake_guard)
# POST is a read transport here: viewer/custom read access must not pass through
# the asset mutation guard. Every binding additionally reauthorizes its resource.
app.include_router(unified_query_v2.router, prefix="/api/v2", tags=["v2-query"], dependencies=data_guard)

# Assemble the ontology-owned read port without a reverse domain dependency.
# The same composition is installed by the NATS executor bootstrap so worker
# execution sees identical query/read/action ports.
from app.bootstrap.runtime_composition import install_runtime_ports

install_runtime_ports()
app.include_router(manual_sharing_router, prefix="/api/v2/manual-dataset-sharing", tags=["manual-dataset-sharing"], dependencies=asset_lake_guard)
app.include_router(public_manual_sharing_router, prefix="/api/public/manual-datasets", tags=["public-manual-datasets"])
app.include_router(auth_public_query_router, prefix="/api/public", tags=["public-var-query"])
app.include_router(pipelines_v2.router, prefix="/api/v2/pipelines", tags=["v2-pipelines"], dependencies=pipeline_guard)
app.include_router(
    pipeline_file_assets.upload_router,
    prefix="/api/v2/file-transfer",
    tags=["v2-pipeline-file-transfer"],
)
app.include_router(
    pipeline_file_assets.asset_router,
    prefix="/api/v2/file-assets",
    tags=["v2-pipeline-file-assets"],
    dependencies=[*asset_lake_guard, *pipeline_guard],
)
app.include_router(
    pipeline_file_assets.public_router,
    prefix="/api/public/file-assets",
    tags=["public-pipeline-file-assets"],
)
app.include_router(graph_v2.router, prefix="/api/v2/ontologies", tags=["v2-graph"], dependencies=ontology_guard)
app.include_router(search_v2.router, prefix="/api/v2/ontologies", tags=["v2-search"], dependencies=ontology_guard)
app.include_router(curated_v2.router, prefix="/api/v2/curated", tags=["v2-curated"], dependencies=asset_lake_guard)
app.include_router(mappings_v2.router, prefix="/api/v2/ontologies", tags=["v2-mappings"], dependencies=ontology_guard)
# 草稿映射智能建议（知识库+规则+LLM 概念化裁决，全部进人工确认队列）
from app.ontologies.mappings import suggestion_router as mapping_suggestion_router
app.include_router(mapping_suggestion_router.router, prefix="/api/v2/ontologies", tags=["v2-mappings"], dependencies=ontology_guard)
# 映射自动化订阅（未订阅一览 + 一键订阅）：数据更新默认流入本体的发布契约
from app.ontologies.mappings import automation_subscription as mapping_automation
app.include_router(mapping_automation.automation_router, prefix="/api/v2/ontologies", tags=["v2-mappings"], dependencies=ontology_guard)
app.include_router(incremental_v2.router, prefix="/api/v2/incremental", tags=["v2-incremental"], dependencies=asset_lake_guard)
app.include_router(logic_actions_v2.router, prefix="/api/v2/ontologies", tags=["v2-logic-actions"], dependencies=legacy_ontology_guard)
app.include_router(versions_v2.router, prefix="/api/v2/ontologies", tags=["v2-versions"], dependencies=ontology_guard)
app.include_router(attr_schemas_v2.router, prefix="/api/v2/ontologies", tags=["v2-attributes"], dependencies=ontology_guard)
app.include_router(inference_v2.router, prefix="/api/v2/ontologies", tags=["v2-inference"], dependencies=ontology_guard)
app.include_router(sync_tasks_v2.router, prefix="/api/v2/sync-tasks", tags=["v2-sync-tasks"], dependencies=asset_lake_guard)
app.include_router(pipeline_tasks_v2.router, prefix="/api/v2/pipeline-tasks", tags=["v2-pipeline-tasks"], dependencies=asset_lake_guard)
from app.inbox import router as inbox_router
app.include_router(inbox_router.router, prefix="/api/v2/inbox", tags=["inbox"])
app.include_router(steward_v2.router, prefix="/api/v2/steward", tags=["v2-steward"], dependencies=[*asset_lake_guard, *pipeline_guard])
# WebSocket uses a one-time, user-bound ticket issued by the authenticated
# steward router.  It intentionally sits outside HTTPBearer dependencies because
# browsers cannot attach that header to a native WebSocket handshake.
app.include_router(steward_browser_ws.router, prefix="/api/v2/steward", tags=["v2-steward-browser"])
# /api/v2/test-data 是 Docker 内 REST Connector 演示用的固定认证 fixture，
# 不是业务数据源。与 /docs 共用同一环境开关：production 直接不注册，避免
# 已登录租户（含只读角色，读接口不拦）拉取演示数据或把它配置成数据源；
# 非生产环境保留供连接器试拉。
if settings.environment != "production":
    app.include_router(test_data_v2.router, prefix="/api/v2/test-data", tags=["v2-test-data"], dependencies=asset_lake_guard)

# 正规本体模型 (Palantir 风格) — 平台核心建模 API
app.include_router(formal_router.router, prefix="/api/v2/formal/ontologies", tags=["formal-ontology"], dependencies=ontology_guard)
# 本体智能体 — 授权边界内的 LLM agent（对象/链接/事实/动作是它的全部世界）
from app.ontologies.agent_runtime import router as agent_runtime_router
app.include_router(agent_runtime_router.router, prefix="/api/v2/formal/ontologies", tags=["ontology-agent"], dependencies=agent_guard)
from app.ontologies.agent_runtime import proposals_router as agent_proposals_router
app.include_router(agent_proposals_router.router, prefix="/api/v2/formal/ontologies", tags=["ontology-agent"], dependencies=agent_guard)
# 持久化后台回合账本（提交/事件流/取消/重试）— 与 legacy chat 路由同前缀同权限
from app.ontologies.agent_runtime import run_router as agent_run_router
app.include_router(agent_run_router.router, prefix="/api/v2/formal/ontologies", tags=["ontology-agent"], dependencies=agent_guard)
# 查询页交互 API（Web-owned 查询句柄；worker 执行结果转可重放 querySpec）
from app.ontologies.agent_runtime import query_view_router as agent_query_view_router
app.include_router(agent_query_view_router.router, prefix="/api/v2/formal/ontologies", tags=["ontology-agent"], dependencies=agent_guard)
# 统一关联查询 — 同本体多对象与跨本体同一执行核（受认证读保护）
from app.ontologies.agent_query import router as agent_query_router
app.include_router(agent_query_router.router, prefix="/api/v2/formal", tags=["ontology-agent-query"], dependencies=agent_guard)
# 本体 MCP 对外端点 — StreamableHTTP 无状态 JSON（纯 ASGI 精确路由，凭据走
# X-OpenOntology-* 请求头，不进 OpenAPI/JWT 守卫体系）。运行凭据
# （X-OpenOntology-Run + X-OpenOntology-Run-Token）的真伪由超级助手判定：
# 回调在组合根注入，本体域不 import 超级助手；未注入时运行凭据恒拒绝。
from app.ontologies.mcp.server import register_routes as register_ontology_mcp_routes
from app.super_assistant.engines import (
    DSH_COMPOSE_MCP_HOST, DSH_COMPOSE_MCP_ORIGIN, authorize_run_query, dsh_runtime,
)
dsh_deployment = dsh_runtime()
register_ontology_mcp_routes(
    app,
    run_authorizer=authorize_run_query,
    internal_run_host=(
        DSH_COMPOSE_MCP_HOST
        if dsh_deployment is not None and dsh_deployment.mcp_origin == DSH_COMPOSE_MCP_ORIGIN
        else None
    ),
)
# 本体网络 — 跨本体全局图视图（只读，PG fo_*/发布快照，不依赖 Neo4j 投影就绪）
from app.ontologies.network import router as ontology_network_router_module
app.include_router(
    ontology_network_router_module.router,
    prefix="/api/v2/ontology-network",
    tags=["ontology-network"],
    dependencies=menu_guard("ontology_model.network"),
)
from app.ontologies.decision_simulation import router as decision_simulation_router
app.include_router(
    decision_simulation_router.router,
    prefix="/api/v2/formal/ontologies",
    tags=["ontology-decision-simulation"],
    dependencies=agent_guard,
)
# 业务探索 — 对话式业务建模：六类模型画布 → 需求文档 → 本体草稿（人审落地）
from app.exploration import router as exploration_router
app.include_router(exploration_router.router, prefix="/api/v2/exploration", tags=["exploration"], dependencies=explore_guard)
# 超级助手 — 与本体、业务探索完全解耦的通用 Agent 运行时
from app.super_assistant import router as super_assistant_router
app.include_router(
    super_assistant_router.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
from app.super_assistant.autoloop import router as autoloop_router
app.include_router(
    autoloop_router.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant-autoloop"],
    dependencies=assistant_guard,
)
from app.super_assistant import memory_router, memory_llm
app.include_router(
    memory_router.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant-memory"],
    dependencies=assistant_guard,
)
# 记忆控制台一键免密中继（/memory/console/sso）：浏览器以顶层导航抵达，
# 带不上平台 Bearer 头——有意不挂 assistant_guard，凭证是 entry 签发的
# 一次性票据（HMAC + 90s TTL + Redis 单次消费），管理员边界在签发时校验。
app.include_router(
    memory_router.console_router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant-memory"],
)
app.include_router(
    memory_llm.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant-memory-internal"],
)
# kernel.v1 执行 API 与 legacy Super Assistant 路由并行挂载，旧协议保持不变。
from app.super_assistant.kernel import router as super_assistant_kernel_router
app.include_router(
    super_assistant_kernel_router.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant-kernel"],
    dependencies=assistant_guard,
)
# Remote Agent callbacks authenticate with the per-agent HMAC token and do not
# require a browser session; all state changes still pass the kernel fence.
from app.super_assistant.kernel import callbacks as super_assistant_kernel_callbacks
app.include_router(
    super_assistant_kernel_callbacks.callback_router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant-kernel"],
)
# 会话内容全局搜索：独立子路由（super_assistant/router.py 已贴近架构行数上限），
# 与主路由同前缀同菜单守卫。
from app.super_assistant import search as super_assistant_search
app.include_router(
    super_assistant_search.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# multica 外部集成（配置/测试连接）：同前缀同守卫的独立子路由
from app.super_assistant import multica as super_assistant_multica
app.include_router(
    super_assistant_multica.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# Multica 一键直达票据签发（/multica/entry）：同前缀同守卫子路由；中继以
# 平台默认 profile 的入口账号服务端登录 Multica。
from app.super_assistant import multica_entry as super_assistant_multica_entry
app.include_router(
    super_assistant_multica_entry.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# Multica 一键直达中继（/multica/sso/consume）：浏览器经 multica-gateway 在
# Multica origin 访问，带不上平台 Bearer 头——有意不挂 assistant_guard，凭证
# 是 entry 签发的一次性票据（HMAC + 90s TTL + Redis 单次消费）。
app.include_router(
    super_assistant_multica_entry.sso_router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
)
# 内置工具目录与用户级启停：同前缀同守卫的独立子路由
from app.super_assistant import tools as super_assistant_tools
app.include_router(
    super_assistant_tools.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# 输入框快捷内容（常用文本片段 CRUD + 优先级重排）：同前缀同守卫的独立子路由
from app.super_assistant import quick_inputs as super_assistant_quick_inputs
app.include_router(
    super_assistant_quick_inputs.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# 语音听写（录音 WAV 上传 → 本地 SenseVoice 离线转写）：同前缀同守卫的独立子路由
from app.super_assistant import voice as super_assistant_voice
app.include_router(
    super_assistant_voice.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# 远程助手（声明式注册目录：CRUD/连接测试）：同前缀同守卫的独立子路由
from app.super_assistant import remote_agents as super_assistant_remote_agents
app.include_router(
    super_assistant_remote_agents.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# WeKnora 原生 Web 跳转（web_url）与一键免登录票据签发（/weknora/entry）：
# 同前缀同守卫子路由
from app.super_assistant.weknora import router as super_assistant_weknora
app.include_router(
    super_assistant_weknora.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# Kaneo（项目/任务服务，上游固定 2.49.0）原生 Web 跳转（web_url）与一键
# 免登录票据签发（/kaneo/entry）：同前缀同守卫子路由；管理员账号由部署
# bootstrap 服务初始化。
from app.super_assistant.kaneo import router as super_assistant_kaneo
app.include_router(
    super_assistant_kaneo.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# Kaneo 一键免登录中继（/kaneo/sso/consume）：浏览器经 kaneo-gateway 在
# Kaneo origin 访问，带不上平台 Bearer 头——有意不挂 assistant_guard，凭证
# 是 entry 签发的一次性票据（HMAC + 90s TTL + Redis 单次消费）。
app.include_router(
    super_assistant_kaneo.sso_router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
)
# WeKnora 一键免登录中继（/weknora/sso/consume）：同上，经 weknora-gateway
# 在 WeKnora origin 访问；登录响应经其原生 #oidc_result= 管道落盘。
app.include_router(
    super_assistant_weknora.sso_router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
)
# 远程助手邀请（属主侧：创建/列出/撤销一次性接入邀请，邀请函重发）：同前缀同守卫
from app.super_assistant import remote_agent_invites as super_assistant_remote_agent_invites
app.include_router(
    super_assistant_remote_agent_invites.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# 定时任务（计划 CRUD + 执行记录）：同前缀同守卫的独立子路由
from app.super_assistant import scheduled as super_assistant_scheduled
app.include_router(
    super_assistant_scheduled.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# 实时浏览器协作（来源管理 + 会话级浏览器操作）：同前缀同守卫的独立子路由
from app.super_assistant import browser as super_assistant_browser
app.include_router(
    super_assistant_browser.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# 会话纪要（每会话结构化纪要 + 用户级生成模型配置）：同前缀同守卫的独立子路由
from app.super_assistant import conversation_summary as super_assistant_conversation_summary
app.include_router(
    super_assistant_conversation_summary.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
    dependencies=assistant_guard,
)
# 浏览器实时画面 WebSocket 复用 steward 的 ticket 鉴权处理器（理由同上方
# steward WS 挂载处注释）：live 处理器与会话模型完全无关，二次挂载仅新增
# 超助前缀；companion/connect 顺带双前缀可用，脚本仍回连 steward 路径。
app.include_router(
    steward_browser_ws.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant-browser"],
)
# 远程助手公开面（先例：/api/public/manual-datasets）：远端 agent 凭一次性邀请
# 令牌自助注册；回连模式凭 agent key 长轮询领任务/回传结果。无会话鉴权，
# 门禁分别是邀请令牌与 agent key（sha256 哈希查表）。
from app.super_assistant import remote_agent_public as super_assistant_remote_agent_public
app.include_router(
    super_assistant_remote_agent_public.router,
    prefix="/api/public/super-assistant/remote-agents",
    tags=["super-assistant-public"],
)
# 悬浮助手页面可见范围配置：GET 面向全体登录用户（不受 super_assistant 菜单权限约束），
# PUT 仅管理员，鉴权在路由级声明，故此处不挂 menu_guard。
from app.super_assistant import widget_config as super_assistant_widget_config
app.include_router(
    super_assistant_widget_config.router,
    prefix="/api/v2/super-assistant",
    tags=["super-assistant"],
)
# 开放社区复用超级助手的用户级 MCP 清单，但拥有独立菜单权限边界。
from app.community import router as community_router
app.include_router(
    community_router.router,
    prefix="/api/v2/community",
    tags=["community"],
    dependencies=community_plugins_guard,
)
# 开放社区 · 自研 MCP（开发 MCP）：项目/版本/发布端点，同一菜单边界。
from app.community import mcp_dev_router as community_mcp_dev_router
app.include_router(
    community_mcp_dev_router.router,
    prefix="/api/v2/community",
    tags=["community"],
    dependencies=community_plugins_guard,
)
app.include_router(sentinel_router.router, prefix="/api/v1/ontologies/{ontology_id}/sentinels", tags=["sentinel"], dependencies=ontology_guard)
# 助手评估（系统设置子项，仅 admin）— 基于 OpenJudge 的助手会话质量旁路评估
from app.assistant_evaluation import router as assistant_evaluation_router
app.include_router(
    assistant_evaluation_router.router,
    prefix="/api/v1",
    tags=["assistant-evaluation"],
    dependencies=admin_guard,
)
# 数据采集器 — AI HOT 等真实数据源接入
app.include_router(collectors_router.router, prefix="/api/v2/collectors", tags=["collectors"])
# 事件登记 — 智能助手↔数据通道之间的事件采集入口（平台录入 + 第三方 API Key 上传）
from app.events import router as events_router
app.include_router(events_router.router, prefix="/api/v2/events", tags=["events"], dependencies=events_guard)
app.include_router(events_router.ingest_router, prefix="/api/v2/ingest", tags=["events-ingest"])
# 工单 — 全角色可用的平台使用反馈通道（提交 + 管理员处理）；仅要求登录，不挂菜单权限
from app.tickets import router as tickets_router
app.include_router(tickets_router.router, prefix="/api/v2/tickets", tags=["tickets"])

# 消息通知 — 管理员消息总线（站内弹窗 + 对外投递接口 + 多渠道转发）；
# 整个域仅管理员，鉴权在各端点 require_admin 声明
from app.notifications import router as notifications_router
app.include_router(notifications_router.router, prefix="/api/v2/notifications", tags=["notifications"])
# 对外投递入口：X-API-Key 鉴权（与 events ingest 同构），不挂 JWT
from app.notifications.ingest_router import ingest_router as notifications_ingest_router
app.include_router(
    notifications_ingest_router,
    prefix="/api/v2/notifications/ingest",
    tags=["notifications-ingest"],
)

# 世界模型（演化层）— 一级导航域：推演模型项目开发调试 + 调用记录（发布为推演服务属二期）
world_model_guard = menu_guard("world_model")
from app.world_model import router as world_model_router
app.include_router(
    world_model_router.router,
    prefix="/api/v2/world-model",
    tags=["world-model"],
    dependencies=world_model_guard,
)

# 任务实例 — 独立运行时功能域：声明式 DAG 模板 + 契约验收 + 双形态人工介入
task_instances_guard = menu_guard("task_instances")
from app.task_instances import router as task_instances_router
app.include_router(
    task_instances_router.router,
    prefix="/api/v2/task-instances",
    tags=["task-instances"],
    dependencies=task_instances_guard,
)

# 三维场景 — 白模场景管理与建模：卡片列表 / 详情三标签 / 运行日志（场景助手属阶段二）
scenes_guard = menu_guard("scenes")
from app.scenes import router as scenes_router
app.include_router(
    scenes_router.router,
    prefix="/api/v2/scenes",
    tags=["scenes"],
    dependencies=scenes_guard,
)

# 智能运营 — 平台级运营报告册：Markdown、受控单数据集 SQL 与交互图表
operations_reports_guard = menu_guard("operations.reports")
from app.operations import router as operations_reports_router
app.include_router(
    operations_reports_router.router,
    prefix="/api/v2/operations/reports",
    tags=["operations-reports"],
    dependencies=operations_reports_guard,
)

# 智能运营 — 监控看板：卡片元数据 CRUD/全量排序 + 独立看板会话签发。
# 固定路径（/reorder、/grafana-session）先于 /{dashboard_id} 注册。
# grafana-auth 是 nginx auth_request / Vite dev 代理的 cookie 校验端点，
# 只依赖签名看板 cookie（不挂 Bearer/菜单/DB 依赖），故单独挂载在
# 无守卫的 auth_router 上。
operations_dashboards_guard = menu_guard("operations.dashboard")
from app.operations.dashboards import router as operations_dashboards_router
app.include_router(
    operations_dashboards_router.router,
    prefix="/api/v2/operations/dashboards",
    tags=["operations-dashboards"],
    dependencies=operations_dashboards_guard,
)
app.include_router(
    operations_dashboards_router.auth_router,
    prefix="/api/v2/operations/dashboards",
    tags=["operations-dashboards"],
)

def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


@app.get("/api/health", tags=["health"])
@app.get("/health", tags=["health"])
@app.get("/health/ready", tags=["health"])
def health(db: Session = Depends(get_db)):
    # Resolve the compatibility alias at call time so legacy monkeypatch targets
    # continue to control the readiness endpoint.
    return bootstrap_health.readiness_response(
        db,
        probe=_probe_http_service,
    )
