from __future__ import annotations

import json
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from pydantic.alias_generators import to_camel


class ORMModel(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class CamelModel(BaseModel):
    """对外 camelCase JSON 的基座（与 formal_modeling 的 CamelModel 同约定）。

    super_assistant 包不依赖 ontologies 域，这里直接用 pydantic 内置的
    to_camel alias 生成器，不做跨域 import。
    """

    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
    )


class ConversationCreate(BaseModel):
    title: str = Field(default="新会话", max_length=200)
    execution_engine: str = Field(default="builtin", min_length=1, max_length=32)
    execution_ontology_id: str | None = Field(default=None, min_length=1, max_length=64)
    model_config_id: str | None = None


class ConversationUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    model_config_id: str | None = None
    # 归档/恢复：deleted 不走此通道（删除是硬删除端点）
    status: Literal["active", "archived"] | None = None


class ConversationOut(ORMModel):
    id: str
    title: str
    model_config_id: str | None
    browser_source_id: str | None
    execution_engine: str = "builtin"
    execution_ontology_id: str | None = None
    status: str
    created_at: datetime
    updated_at: datetime


class SearchMessageHit(CamelModel):
    message_id: str
    role: str
    snippet: str
    created_at: datetime


class SearchConversationHit(CamelModel):
    id: str
    title: str
    status: str
    updated_at: datetime
    title_matched: bool
    message_hits: list[SearchMessageHit]


class SearchResultOut(CamelModel):
    query: str
    conversations: list[SearchConversationHit]


class MessageOut(ORMModel):
    id: str
    conversation_id: str
    role: str
    content: str
    status: str
    steps: list[Any]
    token_usage: dict[str, Any]
    created_at: datetime


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=100_000)
    model_config_id: str | None = None
    agent_mode: bool = False


class ApprovalRequest(BaseModel):
    decision: Literal["approve", "deny"]


class SkillCreate(BaseModel):
    name: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    description: str = Field(min_length=1, max_length=4000)
    content: str = Field(min_length=1, max_length=500_000)
    enabled: bool = True
    always_active: bool = False


class SkillUpdate(BaseModel):
    enabled: bool | None = None
    always_active: bool | None = None


class SkillOut(ORMModel):
    id: str
    name: str
    description: str
    manifest: list[dict[str, Any]]
    enabled: bool
    always_active: bool
    use_count: int
    last_used_at: datetime | None
    revision: int
    created_at: datetime
    updated_at: datetime


class SkillFileOut(BaseModel):
    path: str
    size: int
    editable: bool


class SkillFileContent(BaseModel):
    content: str = Field(max_length=5_000_000)


class McpServerCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$")
    display_name: str = Field(default="", max_length=200)
    description: str = Field(default="", max_length=500)
    transport: Literal["stdio", "sse", "streamable_http"] = "streamable_http"
    url: str = Field(default="", max_length=1000)
    headers: dict[str, str] = Field(default_factory=dict)
    command: str | None = Field(default=None, max_length=1000)
    args: list[str] = Field(default_factory=list, max_length=100)
    env: dict[str, str] = Field(default_factory=dict)
    enabled: bool = True
    require_confirmation: bool = True

    @field_validator("display_name", "description", mode="before")
    @classmethod
    def strip_display_fields(cls, value: str) -> str:
        return str(value).strip()

    @field_validator("transport", mode="before")
    @classmethod
    def normalize_transport(cls, value: str) -> str:
        return str(value).strip().lower().replace("-", "_").replace(" ", "_")

    @field_validator("headers", "env")
    @classmethod
    def validate_string_map(cls, value: dict[str, str]) -> dict[str, str]:
        if len(value) > 30:
            raise ValueError("配置项不能超过 30 个")
        for key, item in value.items():
            if not key or len(key) > 200 or "\n" in key or "\r" in key:
                raise ValueError("配置项名称无效")
            if len(item) > 8000 or "\n" in item or "\r" in item:
                raise ValueError(f"配置项 {key} 的值无效")
        return value

    @field_validator("args")
    @classmethod
    def validate_args(cls, value: list[str]) -> list[str]:
        if any(len(item) > 8000 or "\x00" in item for item in value):
            raise ValueError("MCP args 包含无效参数")
        return value


class McpServerUpdate(BaseModel):
    display_name: str | None = Field(default=None, max_length=200)
    description: str | None = Field(default=None, max_length=500)
    transport: Literal["stdio", "sse", "streamable_http"] | None = None
    url: str | None = Field(default=None, max_length=1000)
    headers: dict[str, str] | None = None
    command: str | None = Field(default=None, max_length=1000)
    args: list[str] | None = Field(default=None, max_length=100)
    env: dict[str, str] | None = None
    enabled: bool | None = None
    require_confirmation: bool | None = None
    # YIYA-36 P2-5：受约束 descriptor 登记（服务端验证的凭据隔离/出网
    # 策略）。这是信任声明，仅 admin 审核后设置。
    constrained: bool | None = None

    @field_validator("display_name", "description", mode="before")
    @classmethod
    def strip_display_fields(cls, value: str | None) -> str | None:
        return str(value).strip() if value is not None else None

    @field_validator("transport", mode="before")
    @classmethod
    def normalize_transport(cls, value: str | None) -> str | None:
        return McpServerCreate.normalize_transport(value) if value is not None else None

    @field_validator("headers", "env")
    @classmethod
    def validate_string_map(cls, value: dict[str, str] | None) -> dict[str, str] | None:
        if value is None:
            return None
        return McpServerCreate.validate_string_map(value)

    @field_validator("args")
    @classmethod
    def validate_args(cls, value: list[str] | None) -> list[str] | None:
        return McpServerCreate.validate_args(value) if value is not None else None


class McpServerOut(ORMModel):
    id: str
    name: str
    display_name: str
    description: str
    builtin_key: str | None
    weknora_endpoint_id: str | None = None
    weknora_scope: dict[str, Any] | None = None
    # 自研 MCP 指向的开发项目（前端据此进入开发页；导入行为 None）
    dev_project_id: str | None
    transport: str
    url: str
    header_names: list[str]
    command: str | None
    args: list[str]
    env_names: list[str]
    enabled: bool
    require_confirmation: bool
    # admin 受约束登记位（内置进程内通道恒 True，见 mcp_server_service）
    constrained: bool
    tool_manifest: list[dict[str, Any]]
    last_test_status: str | None
    last_test_message: str | None
    last_tested_at: datetime | None
    created_at: datetime
    updated_at: datetime


class McpTestOut(BaseModel):
    ok: bool
    message: str
    tools: list[dict[str, Any]] = Field(default_factory=list)


# ──────────────────────────── 自研 MCP（开发 MCP） ────────────────────────────


class McpDevProjectCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$")
    display_name: str = Field(default="", max_length=200)
    description: str = Field(default="", max_length=500)

    @field_validator("display_name", "description", mode="before")
    @classmethod
    def strip_display_fields(cls, value: str) -> str:
        return str(value).strip()


class McpDevProjectUpdate(BaseModel):
    display_name: str | None = Field(default=None, max_length=200)
    description: str | None = Field(default=None, max_length=500)

    @field_validator("display_name", "description", mode="before")
    @classmethod
    def strip_display_fields(cls, value: str | None) -> str | None:
        return str(value).strip() if value is not None else None


class McpDevProjectOut(ORMModel):
    id: str
    name: str
    display_name: str
    description: str
    status: str
    tool_count: int
    version_count: int
    published_version_no: int | None
    created_at: datetime
    updated_at: datetime



class ProcessPluginCreate(CamelModel):
    # The owner namespace is prepended to CapabilityRevision.key (a 255-byte
    # column), so reserve room for that prefix while keeping the public key
    # comfortably expressive.
    key: str = Field(min_length=1, max_length=200, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$")
    revision: int = Field(ge=1, le=1_000_000)
    entrypoint: str = Field(min_length=1, max_length=2000)
    display_name: str = Field(default="", max_length=200)
    description: str = Field(default="", max_length=1000)
    trust_level: Literal["verified", "user_untrusted"] = "user_untrusted"
    capabilities: list[str] = Field(default_factory=list, max_length=64)
    permissions: list[str] = Field(default_factory=list, max_length=64)
    network_scope: list[str] = Field(default_factory=list, max_length=64)
    workspace_scope: list[str] = Field(default_factory=list, max_length=16)
    secret_refs: list[str] = Field(default_factory=list, max_length=32)

    @field_validator("entrypoint", "display_name", "description", mode="before")
    @classmethod
    def strip_text(cls, value: str) -> str:
        return str(value).strip()

    @field_validator("capabilities", "permissions", "network_scope", "workspace_scope", "secret_refs")
    @classmethod
    def validate_items(cls, value: list[str]) -> list[str]:
        if any(not str(item).strip() or len(str(item)) > 500 for item in value):
            raise ValueError("插件 manifest 列表项无效")
        return [str(item).strip() for item in value]


class ProcessPluginOut(ORMModel):
    id: str
    key: str
    display_name: str
    description: str
    revision: int
    entrypoint: str
    trust_level: str
    capabilities: list[str]
    permissions: list[str]
    network_scope: list[str]
    workspace_scope: list[str]
    secret_refs: list[str]
    manifest_hash: str
    state: str
    active_calls: int
    last_health_status: str | None
    last_health_message: str | None
    drain_started_at: datetime | None
    uninstalled_at: datetime | None
    created_at: datetime
    updated_at: datetime


    created_at: datetime
    updated_at: datetime


class McpDevProjectDetailOut(McpDevProjectOut):
    script: str
    tool_samples: dict[str, Any]


class McpDevExecuteIn(BaseModel):
    script: str = Field(min_length=1, max_length=200_000)
    # 为空 = 仅解析工具清单（保存前复核 / 工具列表面板）
    tool_name: str | None = Field(
        default=None, max_length=64, pattern=r"^[A-Za-z_][A-Za-z0-9_]*$")
    arguments: dict[str, Any] = Field(default_factory=dict)


class McpDevExecuteOut(BaseModel):
    ok: bool
    # 解析运行：工具清单；调用运行：单工具执行结果
    tools: list[dict[str, Any]] | None = None
    payload: Any | None = None
    stdout: str
    error: str | None
    traceback: str
    duration_ms: int


class McpDevSaveIn(BaseModel):
    script: str = Field(min_length=1, max_length=200_000)


class McpDevSaveOut(BaseModel):
    ok: bool
    version_no: int | None = None
    tools: list[dict[str, Any]] = Field(default_factory=list)
    error: str | None = None
    traceback: str = ""
    duration_ms: int = 0


class McpDevVersionOut(ORMModel):
    id: str
    version_no: int
    tool_count: int
    duration_ms: int
    created_at: datetime


class McpDevVersionDetailOut(McpDevVersionOut):
    script: str
    tool_manifest: list[dict[str, Any]]
    tool_samples: dict[str, Any]
    tool_gates: list[dict[str, Any]] | None = None


class McpDevPublishIn(BaseModel):
    version_no: int | None = Field(default=None, ge=1)
    display_name: str | None = Field(default=None, max_length=200)
    description: str | None = Field(default=None, max_length=500)

    @field_validator("display_name", "description", mode="before")
    @classmethod
    def strip_display_fields(cls, value: str | None) -> str | None:
        return str(value).strip() if value is not None else None


class McpDevPublishOut(BaseModel):
    server_id: str
    version_no: int
    tools: list[dict[str, Any]] = Field(default_factory=list)
    gates: list[dict[str, Any]] = Field(default_factory=list)
class MulticaCommandOut(BaseModel):
    command: str
    title: str
    description: str
    usage: str
    write: bool


class MulticaConfigOut(BaseModel):
    configured: bool
    enabled: bool
    base_url: str
    workspace_id: str
    # 工作区显示名（保存/测试连接时回填）：配置弹窗下拉兜底显示名称而非裸 UUID
    workspace_name: str = ""
    token_set: bool
    # 命令目录由后端统一下发：未配置/未启用时为空，前端据此决定
    # 输入框是否展示 /multica: 命令提示（未配置不可用）
    commands: list[MulticaCommandOut] = Field(default_factory=list)
    last_test_status: str | None
    last_test_message: str | None
    last_tested_at: datetime | None


class MulticaProfileOut(BaseModel):
    id: str
    name: str
    # custom | platform_default（平台默认只读，编辑/删除返回 409）
    kind: str
    builtin_key: str | None = None
    web_url: str | None = None
    # 平台默认 profile 是否提供一键直达（POST /multica/entry）：部署配置了
    # 中继账号与固定验证码时为 true；custom 恒为 false。
    sso_entry: bool = False
    is_active: bool
    enabled: bool
    base_url: str
    workspace_id: str
    workspace_name: str = ""
    # 凭据加密存储、永不回显（token_set 由 token_encrypted 是否存在推导）
    token_set: bool
    revision: int
    last_test_status: str | None = None
    last_test_message: str | None = None
    last_tested_at: datetime | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None


class RemoteAgentOut(BaseModel):
    id: str
    key: str
    label: str
    description: str
    endpoint: str
    token_set: bool
    enabled: bool
    timeout_seconds: int
    # direct = 平台主动外呼远端端点；pull = 远端长轮询回连（NAT 友好）
    mode: str = "direct"
    last_seen_at: datetime | None = None
    # 最近一次被委派执行回合的时间（直连模式的活动信号）
    last_turn_at: datetime | None = None


class RemoteAgentCreate(BaseModel):
    # key 命名空间 remote.* 与平台内置助手隔离（校验见 remote_agent_service）；
    # 可缺省/留空：由服务层按名称自动生成
    key: str | None = Field(default=None, max_length=50)
    label: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=2000)
    # direct 模式必填回合端点（服务层校验）；pull 模式不需要
    endpoint: str | None = Field(default=None, max_length=1000)
    # token 加密存储、永不回显
    token: str | None = Field(default=None, max_length=2000)
    enabled: bool = True
    timeout_seconds: int = 120
    mode: str = "direct"


class RemoteAgentUpdate(BaseModel):
    # 全部可选：缺省/None 表示不修改；token 留空表示保留已存凭据；
    # mode 创建后不可改（传输身份），endpoint 仅 direct 行使用
    label: str | None = Field(default=None, min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=2000)
    endpoint: str | None = Field(default=None, min_length=1, max_length=1000)
    token: str | None = Field(default=None, max_length=2000)
    enabled: bool | None = None
    timeout_seconds: int | None = Field(default=None, ge=10, le=600)


class RemoteAgentTestOut(BaseModel):
    ok: bool
    message: str


# ------------------------------------------------------- 邀请自助接入（v2）


class RemoteAgentInviteOut(BaseModel):
    """邀请状态行（不含令牌本体；待使用期间可经 token_encrypted 重发邀请函）。"""

    id: str
    status: str  # pending | used | expired | revoked
    created_at: datetime
    expires_at: datetime
    redeemed_agent_key: str | None = None
    redeemed_agent_label: str | None = None


class RemoteAgentInviteCreatedOut(BaseModel):
    """创建邀请的响应：邀请函全文由后端单源生成（含一次性令牌）。"""

    id: str
    status: str
    expires_at: datetime
    prompt_text: str


class RemoteAgentRedeemIn(BaseModel):
    """远端 agent 凭邀请令牌自助注册的请求体（公开端点，无会话鉴权）。"""

    invite_token: str = Field(min_length=10, max_length=200)
    mode: str = "direct"  # direct | pull
    # RAP 协议版本（注册时声明；平台不认识的版本拒绝，见 remote_agent_service）
    rap_version: int = Field(default=1, ge=1, le=99)
    key: str | None = Field(default=None, max_length=50)
    label: str = Field(min_length=1, max_length=100)
    # 远端自述将拼入委派目录（LLM 上下文），比受信的手动路径更紧
    description: str = Field(default="", max_length=1000)
    endpoint: str | None = Field(default=None, max_length=1000)
    token: str | None = Field(default=None, max_length=2000)
    timeout_seconds: int = Field(default=120, ge=10, le=600)


class RemoteAgentRedeemOut(BaseModel):
    mode: str
    key: str
    label: str
    # 平台确认采用的 RAP 协议版本（后续任务载荷同值携带）
    rap_version: int = 1
    # 回连模式一次性发放的 agent key（sha256 哈希落库，此后不再回显）
    agent_key: str | None = None


class RemoteAgentTaskNextOut(BaseModel):
    """回连模式长轮询领取的任务体。"""

    task_id: str
    message: str
    session_ref: str | None
    timeout_seconds: int
    # 本任务遵循的 RAP 协议版本（与注册时协商值一致）
    rap_version: int = 1


class RemoteAgentTaskResultIn(BaseModel):
    """回连模式任务结果回传体（契约与直连回合响应一致；体积封顶防滥用）。"""

    status: Literal["answered", "failed"]
    content: str = Field(default="", max_length=20000)
    session_ref: str | None = Field(default=None, max_length=255)
    note: str = Field(default="", max_length=2000)
    artifacts: list[dict[str, Any]] = Field(default_factory=list, max_length=32)

    @model_validator(mode="after")
    def bounded_artifacts(self):
        size = len(json.dumps(self.artifacts, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if size > 64 * 1024:
            raise ValueError("artifacts payload exceeds 64 KiB; use an external artifact reference")
        return self


class MulticaConfigUpdate(BaseModel):
    base_url: str = Field(min_length=1, max_length=500)
    # token 留空/缺省表示保留已保存凭据（不回显、不覆盖）
    token: str | None = Field(default=None, max_length=500)
    workspace_id: str = Field(min_length=1, max_length=100)
    # 工作区显示名：前端从测试连接返回的工作区列表带回（可选，纯展示用途）
    workspace_name: str | None = Field(default=None, max_length=200)
    enabled: bool = True

    @field_validator("base_url", "workspace_id", mode="before")
    @classmethod
    def strip_required_fields(cls, value: str) -> str:
        return str(value).strip()

    @field_validator("token", mode="before")
    @classmethod
    def strip_token(cls, value: str | None) -> str | None:
        return None if value is None else str(value).strip() or None

    @field_validator("workspace_name", mode="before")
    @classmethod
    def strip_workspace_name(cls, value: str | None) -> str | None:
        return None if value is None else str(value).strip() or None


class MulticaProfileCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    base_url: str = Field(min_length=1, max_length=500)
    # 浏览器可达的原生 Multica Web origin；可以与 API 地址不同
    web_url: str | None = Field(default=None, max_length=500)
    workspace_id: str = Field(min_length=1, max_length=100)
    # 工作区显示名（纯展示用途，测试连接时自动回填）
    workspace_name: str | None = Field(default=None, max_length=200)
    # token 可选留空：创建时留空表示先不落凭据；enabled=True 时必须提供
    token: str | None = Field(default=None, max_length=500)
    enabled: bool = True

    @field_validator("name", "base_url", "workspace_id", mode="before")
    @classmethod
    def strip_required_fields(cls, value: str) -> str:
        return str(value).strip()

    @field_validator("token", "workspace_name", mode="before")
    @classmethod
    def strip_optional_fields(cls, value: str | None) -> str | None:
        return None if value is None else str(value).strip() or None


class MulticaProfileUpdate(BaseModel):
    # 缺省表示不修改；token 留空表示保留已存凭据（永不回显）。
    # API 地址、工作区、凭据或启用状态变化时追加不可变 revision。
    name: str | None = Field(default=None, min_length=1, max_length=100)
    base_url: str | None = Field(default=None, min_length=1, max_length=500)
    # None 只在请求显式提供时清除已保存的 Web origin
    web_url: str | None = Field(default=None, max_length=500)
    workspace_id: str | None = Field(default=None, min_length=1, max_length=100)
    workspace_name: str | None = Field(default=None, max_length=200)
    token: str | None = Field(default=None, max_length=500)
    enabled: bool | None = None

    @field_validator("base_url", "workspace_id", mode="before")
    @classmethod
    def strip_required_fields(cls, value: str | None) -> str | None:
        return None if value is None else str(value).strip()

    @field_validator("name", "token", "workspace_name", "web_url", mode="before")
    @classmethod
    def strip_optional_fields(cls, value: str | None) -> str | None:
        return None if value is None else str(value).strip() or None


class MulticaProfileTestRequest(BaseModel):
    # 草稿测试（保存前）传入表单值；缺省回落到该 profile 当前 revision
    base_url: str | None = Field(default=None, max_length=500)
    token: str | None = Field(default=None, max_length=500)

    @field_validator("base_url", "token", mode="before")
    @classmethod
    def strip_optional_fields(cls, value: str | None) -> str | None:
        return None if value is None else str(value).strip() or None


class MulticaTestRequest(BaseModel):
    # 草稿测试（保存前）传入表单值；缺省回落到已保存配置
    base_url: str | None = Field(default=None, max_length=500)
    token: str | None = Field(default=None, max_length=500)

    @field_validator("base_url", "token", mode="before")
    @classmethod
    def strip_optional_fields(cls, value: str | None) -> str | None:
        return None if value is None else str(value).strip() or None


class MulticaWorkspaceOut(BaseModel):
    id: str
    name: str
    slug: str


class MulticaTestOut(BaseModel):
    ok: bool
    message: str
    account_name: str | None = None
    workspaces: list[MulticaWorkspaceOut] = Field(default_factory=list)


class MulticaWorkspacesOut(BaseModel):
    # 已保存配置的实时工作区列表（GET /multica/workspaces）：
    # 配置弹窗打开即拉取，替代"只显示已保存单条"的兜底
    workspaces: list[MulticaWorkspaceOut] = Field(default_factory=list)


class MulticaProfilesOut(BaseModel):
    # GET /multica/profiles：全部可见 profile（含平台默认）与生效状态。
    # active_profile_id 为当前激活绑定；default_profile_id 为部署侧
    # multica_default_* 派生的平台默认（未配置时为 None）；
    # effective 为旧 /multica/config 同构的生效视图（供旧前端直迁）。
    profiles: list[MulticaProfileOut] = Field(default_factory=list)
    active_profile_id: str | None = None
    default_profile_id: str | None = None
    effective: MulticaConfigOut | None = None


class MulticaTaskCardOut(BaseModel):
    # 任务卡片（列表项 / 详情 / 子任务 / 跨列移动的响应共用）：只放行上游
    # IssueResponse 的安全展示字段，不透出原始 JSON。id 为上游不可变 UUID。
    id: str
    identifier: str
    title: str
    # 上游状态 key（内建 backlog/todo/in_progress/in_review/blocked/done/
    # cancelled，或工作区自定义 key）
    status: str
    priority: str | None = None
    # 自定义状态的显示名；内建状态上游留空，前端按 key 本地化
    status_name: str | None = None
    # 指派对象与项目：id 非空即"已指派 / 已归属"；名称解析失败时 *_name 为
    # null，前端不得据此显示"未指派"
    assignee_id: str | None = None
    # member | agent | squad
    assignee_type: str | None = None
    assignee_name: str | None = None
    project_id: str | None = None
    project_name: str | None = None
    due_date: str | None = None
    updated_at: str | None = None
    # 任务自身在上游的版本（与查询参数里配置来源的 revision 无关）。跨列移动
    # 原样回传为 expected_revision，避免覆盖他人在 multica 的更新。上游缺失或
    # 给出无法识别的值时为 null：此时前端不提供移动，绝不猜测一个数字。
    issue_revision: int | None = Field(default=None, ge=1)


class MulticaTaskDetailOut(MulticaTaskCardOut):
    description: str | None = None
    children: list[MulticaTaskCardOut] = Field(default_factory=list)
    # 仅当上游显式给出、且与已保存的 Web origin 同源并通过既有 URL 安全
    # 校验时非空；不按 identifier 猜测拼装任务深链。
    web_url: str | None = None
    start_date: str | None = None
    created_at: str | None = None
    labels: list[str] = Field(default_factory=list)
    # 来源已知的安全核心属性
    number: int | None = None
    status_category: str | None = None
    parent_issue_id: str | None = None
    last_activity_at: str | None = None


class MulticaTaskPageOut(BaseModel):
    # GET /multica/tasks：偏移分页一页；next_offset 为 null 表示已到末页
    items: list[MulticaTaskCardOut] = Field(default_factory=list)
    total: int
    next_offset: int | None


class MulticaTaskCommentOut(BaseModel):
    id: str
    author_name: str | None = None
    # member | agent | ...
    author_type: str | None = None
    content: str
    created_at: str | None = None
    parent_id: str | None = None


class MulticaTaskCommentsOut(BaseModel):
    # GET /multica/tasks/{id}/comments：原生评论一页。next_before /
    # next_before_id 是上游 RFC3339Nano 复合游标，对前端不透明、原样回传；
    # truncated=true 表示上游防御性截断，没有更早的页。
    items: list[MulticaTaskCommentOut] = Field(default_factory=list)
    next_before: str | None
    next_before_id: str | None
    truncated: bool


# 任务卡片的执行状态：上游活跃任务状态的原名（钉扎 v0.11.0），不是按指派对象
# 或所在列推断出来的显示态。deferred 仅指带 wakeup_id 的唤醒重试；快照中
# 的 completed / failed 历史不透出，cancelled 也不属于活跃状态。
MulticaTaskExecutionStatus = Literal[
    "running", "dispatched", "waiting_local_directory", "queued", "deferred",
]


class MulticaTaskExecutionItemOut(BaseModel):
    # GET /multica/tasks/execution-status 的一项：上游不可变 Issue UUID，以及该
    # Issue 上进度最靠前的活跃运行状态。不含任务或智能体 ID、时间与结果。
    issue_id: str
    status: MulticaTaskExecutionStatus


class MulticaTaskExecutionStatusOut(BaseModel):
    # GET /multica/tasks/execution-status：整个生效来源一次读取，不按卡片请求。
    items: list[MulticaTaskExecutionItemOut] = Field(default_factory=list)
    # true 仅当上游快照被证明完整、每个活跃运行都已关联到本工作区内可见的任务，
    # 且当前凭据是工作区 owner/admin：此时未出现在 items 里的任务可视为无活跃
    # 运行。false 表示未出现的任务只能当作未知，不得当作无运行。
    complete: bool


class MulticaTaskErrorOut(BaseModel):
    # 任务中心读路径的错误体：{code, message}，不含上游原文与凭据
    code: str
    message: str


# 任务中心的六个原生列。列表按列筛选与跨列移动的目标共用这一处定义：
# cancelled 与工作区自定义状态可以显示，但不是本契约支持的移动目标。
MulticaTaskLane = Literal[
    "backlog", "todo", "in_progress", "in_review", "blocked", "done",
]


class MulticaTaskStatusUpdate(BaseModel):
    # PATCH /multica/tasks/{id}/status：只提交目标列与任务版本。位置、相邻
    # 卡片、指派、运行/交接开关一律不存在，额外字段直接 422。
    model_config = ConfigDict(extra="forbid")

    status: MulticaTaskLane
    # 卡片上的 issue_revision。严格整数且 >= 1：钉扎的原生任务版本自 1 起，
    # 0、字符串、浮点与布尔都不是版本。
    expected_revision: int = Field(ge=1, strict=True)


class MulticaTaskCommentCreate(BaseModel):
    # POST /multica/tasks/{id}/comments：只提交评论文本。作者由 multica 按
    # 实际凭据署名，附件、类型、父评论、运行指令等字段一律不存在。
    model_config = ConfigDict(extra="forbid")

    # 钉扎的 v0.11.0 对成员评论没有原生长度上限；4000 是平台自定上限，按
    # 去除首尾空白后的文本计数。
    content: str = Field(min_length=1, max_length=4000)

    @field_validator("content", mode="before")
    @classmethod
    def trim(cls, value: Any) -> Any:
        # 先去空白再计长度：上限按真正发出去的文本计数，纯空白即为空。
        return value.strip() if isinstance(value, str) else value

    @field_validator("content")
    @classmethod
    def postable_as_is(cls, value: str) -> str:
        # 发出的内容必须与草稿逐字一致，而上游会静默丢弃 NUL 字节：在发出前拒绝。
        if "\x00" in value:
            raise ValueError("评论内容不能包含 NUL 字符")
        return value


class MemoryCreate(BaseModel):
    content: str = Field(min_length=1, max_length=50_000)
    zone: str = Field(default="general", min_length=1, max_length=50)
    pinned: bool = False
    tags: list[str] = Field(default_factory=list, max_length=20)


class MemoryUpdate(BaseModel):
    content: str | None = Field(default=None, min_length=1, max_length=50_000)
    zone: str | None = Field(default=None, min_length=1, max_length=50)
    pinned: bool | None = None
    tags: list[str] | None = Field(default=None, max_length=20)


class MemoryOut(ORMModel):
    id: str
    content: str
    zone: str
    pinned: bool
    confidence: str
    source: str
    tags: list[str]
    supersedes: list[str]
    superseded: bool
    match_count: int
    reference_count: int
    last_accessed_at: datetime | None
    created_at: datetime
    updated_at: datetime


class MemoryDistillMember(BaseModel):
    id: str
    content: str
    zone: str
    pinned: bool
    match_count: int
    reference_count: int
    created_at: datetime


class MemoryDistillCluster(BaseModel):
    cluster_key: str
    members: list[MemoryDistillMember]
    survivor_id: str
    protected: bool


class MemoryDistillReport(BaseModel):
    clusters: list[MemoryDistillCluster]


class MemoryDistillRequest(BaseModel):
    member_ids: list[str] = Field(max_length=50)
    merged_content: str | None = Field(default=None, max_length=50_000)
    use_llm: bool = False


class ReflectionCandidateOut(ORMModel):
    id: str
    run_id: str
    conversation_id: str
    kind: str
    status: str
    confidence: str
    payload: dict[str, Any]
    decision: str | None
    created_at: datetime
    decided_at: datetime | None


class ReflectionDecisionRequest(BaseModel):
    decision: str = Field(min_length=1, max_length=30)
    payload: dict[str, Any] | None = None


class ReflectionFullRequest(BaseModel):
    conversation_id: str = Field(min_length=1, max_length=100)


class ReflectionFullAccepted(BaseModel):
    dispatched: bool
    runId: str | None = None


class ReflectionSettingsOut(BaseModel):
    auto_accept_enabled: bool
    palace_index: str | None
    profile: str | None
    memory_count: int
    pending_count: int


class ReflectionSettingsUpdate(BaseModel):
    auto_accept_enabled: bool


class WidgetConfigOut(ORMModel):
    hidden_menu_keys: list[str]
    # 未配置过（无配置行）时为 None，语义等同于空名单
    updated_at: datetime | None


class WidgetConfigUpdate(BaseModel):
    # 隐藏名单语义见 models.SuperAssistantWidgetConfig；菜单键是前端 navigation.ts
    # 的叶子菜单键（如 ontologies、data.pipelines、settings.domains）
    hidden_menu_keys: list[str] = Field(max_length=200)

    @field_validator("hidden_menu_keys")
    @classmethod
    def _normalize_keys(cls, value: list[str]) -> list[str]:
        normalized: list[str] = []
        for raw in value:
            key = raw.strip()
            if not key or len(key) > 100:
                raise ValueError("菜单键不能为空且长度不能超过 100")
            if key not in normalized:
                normalized.append(key)
        return normalized


class AssistantToolOut(BaseModel):
    """内置工具目录项：声明（描述/参数）+ 分类 + 条件可用性 + 用户启停。

    available=False 表示平台/配置条件不满足（如 web_search 平台未配置
    搜索后端），与用户主动禁用（enabled=False）是两回事，前端须分别呈现。
    """

    name: str
    description: str
    parameters: dict[str, Any]
    category: Literal["read_only", "confirmation_required", "standard"]
    available: bool
    unavailable_reason: str | None = None
    enabled: bool


class AssistantToolEnabledUpdate(BaseModel):
    enabled: bool


class QuickInputCreate(BaseModel):
    """新建快捷内容：标题+内容详情；sort_order 由服务端追加到末尾。"""

    title: str = Field(min_length=1, max_length=100)
    content: str = Field(min_length=1, max_length=2000)

    @field_validator("title", "content", mode="before")
    @classmethod
    def strip_text(cls, value: str) -> str:
        if not isinstance(value, str):
            return value
        return value.strip()


class QuickInputUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=100)
    content: str | None = Field(default=None, min_length=1, max_length=2000)

    @field_validator("title", "content", mode="before")
    @classmethod
    def strip_text(cls, value: str | None) -> str | None:
        if not isinstance(value, str):
            return value
        return value.strip()


class QuickInputReorder(BaseModel):
    """全量顺序重排：ids 为该用户快捷内容的目标顺序（越靠前优先级越高）。

    宽松口径：不属于该用户的 id 静默忽略（并发删除/越权不打挂重排），
    未列出的条目保持原 sort_order，列表排序兜底 (sort_order, created_at)。
    不设长度上限：前端恒发全量 ids，上限会让多条用户永久无法排序。
    """

    ids: list[str] = Field(min_length=1)


class QuickInputOut(ORMModel):
    id: str
    title: str
    content: str
    sort_order: int
    created_at: datetime
    updated_at: datetime


ScheduleKind = Literal["once", "daily", "weekly"]
ScheduledTargetKind = Literal["super_assistant", "task_template"]
ScheduledRunStatus = Literal["queued", "running", "completed", "failed", "skipped"]


class ScheduledTaskCreate(BaseModel):
    title: str = Field(default="", max_length=200)
    instruction: str = Field(min_length=1, max_length=100_000)
    target_kind: ScheduledTargetKind = "super_assistant"
    target_template_id: str | None = Field(default=None, max_length=64)
    schedule_kind: ScheduleKind
    run_at: datetime | None = None
    hour: int | None = Field(default=None, ge=0, le=23)
    minute: int | None = Field(default=None, ge=0, le=59)
    weekday: int | None = Field(default=None, ge=0, le=6)
    enabled: bool = True

    @field_validator("title", "instruction", mode="before")
    @classmethod
    def strip_text(cls, value: str) -> str:
        return str(value).strip()


class ScheduledTaskUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    instruction: str | None = Field(default=None, min_length=1, max_length=100_000)
    target_kind: ScheduledTargetKind | None = None
    target_template_id: str | None = Field(default=None, max_length=64)
    schedule_kind: ScheduleKind | None = None
    run_at: datetime | None = None
    hour: int | None = Field(default=None, ge=0, le=23)
    minute: int | None = Field(default=None, ge=0, le=59)
    weekday: int | None = Field(default=None, ge=0, le=6)
    enabled: bool | None = None

    @field_validator("title", "instruction", mode="before")
    @classmethod
    def strip_optional_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return str(value).strip()


class ScheduledTaskOut(ORMModel):
    id: str
    title: str
    instruction: str
    target_kind: str
    target_template_id: str | None
    # 服务层读取侧回填的当前模板名；模板已删/不存在为 None，前端显示「已删除」
    target_template_name: str | None = None
    schedule_kind: str
    timezone: str
    run_at: datetime | None
    hour: int | None
    minute: int | None
    weekday: int | None
    enabled: bool
    next_run_at: datetime | None
    last_dispatched_at: datetime | None
    last_run_id: str | None = None
    last_run_status: str | None = None
    last_run_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class ScheduledRunOut(ORMModel):
    id: str
    task_id: str
    conversation_id: str | None
    # 历史模板执行保留的实例关联；新日程只生成 AutoLoop 事件。
    instance_id: str | None
    autoloopEventIds: list[str] = Field(default_factory=list)
    scheduled_for: datetime
    status: str
    error: str | None
    result_summary: str | None
    started_at: datetime | None
    finished_at: datetime | None
    created_at: datetime


class VoiceTranscriptionOut(BaseModel):
    """语音听写转写结果（本地 SenseVoice 离线识别）。"""

    text: str
    duration_ms: int
    language: str


class VoiceModelDownloadOut(BaseModel):
    """在线模型下载进度快照（cc-haha 式显式下载）。"""

    state: str
    received_bytes: int
    total_bytes: int
    current_file: str | None = None
    error: str | None = None


class VoiceStatusOut(BaseModel):
    """语音听写后端就绪状态（模型是否已下载、限额、下载进度等）。
    不暴露服务器文件系统路径。"""

    ready: bool
    model_present: bool
    model_file: str
    languages: list[str]
    sample_rate: int
    max_duration_seconds: int
    max_body_bytes: int
    download: VoiceModelDownloadOut


class ConversationSummaryOut(ORMModel):
    """会话纪要（每会话最新一份）：structured 为五维卡片字段，markdown 为
    LLM 原文（字段缺失时的展示兜底）。generated_at 是最近一次生成时间。"""

    conversation_id: str
    structured: dict
    markdown: str | None
    model_config_id: str | None
    message_count: int
    generated_at: datetime


class SummarySettingsOut(ORMModel):
    """用户级纪要生成模型配置：model_config_id 为 None 表示未配置，
    生成时跟随各会话当前使用的模型。"""

    model_config_id: str | None
    updated_at: datetime | None


class SummarySettingsUpdate(BaseModel):
    model_config_id: str | None = Field(default=None, max_length=100)
