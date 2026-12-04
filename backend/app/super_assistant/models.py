from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, ForeignKey, Index, Integer, JSON, String, Text, UniqueConstraint, text
from sqlalchemy.orm import Mapped, mapped_column

from app.shared.database import Base


def _uuid() -> str:
    return str(uuid.uuid4())


def _now() -> datetime:
    return datetime.now(timezone.utc)


class SuperAssistantConversation(Base):
    __tablename__ = "super_assistant_conversations"
    __table_args__ = (
        Index("ix_sa_conversations_owner_updated", "owner_id", "updated_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False, default="新会话")
    execution_engine: Mapped[str] = mapped_column(String(32), nullable=False, default="builtin", server_default="builtin")
    execution_ontology_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    model_config_id: Mapped[str | None] = mapped_column(String, ForeignKey("model_configs.id", ondelete="SET NULL"), nullable=True)
    browser_source_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("v2_steward_browser_sources.id", ondelete="SET NULL",
                           name="fk_sa_conversation_browser_source"),
        nullable=True, index=True)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="active")
    # 上下文压缩：summary 覆盖最旧的 summary_message_count 条 complete 消息
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    summary_message_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantMessage(Base):
    __tablename__ = "super_assistant_messages"
    __table_args__ = (
        Index("ix_sa_messages_conversation_created", "conversation_id", "created_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    conversation_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_conversations.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    role: Mapped[str] = mapped_column(String(20), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False, default="")
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="complete")
    steps: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    token_usage: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    # 回复落定时间：assistant 消息 status 置为 complete 时写入（会话纪要的
    # 「回复时间」以此为准）；user 消息发送即完成，与 created_at 同义保持 NULL
    completed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class SuperAssistantToolRun(Base):
    __tablename__ = "super_assistant_tool_runs"
    __table_args__ = (
        Index("ix_sa_tool_runs_conversation_created", "conversation_id", "created_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    conversation_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_conversations.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    assistant_message_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("super_assistant_messages.id", ondelete="SET NULL"), nullable=True,
    )
    call_id: Mapped[str] = mapped_column(String(200), nullable=False)
    tool_name: Mapped[str] = mapped_column(String(300), nullable=False)
    server_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("super_assistant_mcp_servers.id", ondelete="SET NULL"), nullable=True,
    )
    arguments: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    result: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[str] = mapped_column(String(30), nullable=False, default="pending")
    requires_confirmation: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    decision: Mapped[str | None] = mapped_column(String(20), nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class SuperAssistantSkill(Base):
    __tablename__ = "super_assistant_skills"
    __table_args__ = (
        UniqueConstraint("owner_id", "name", name="uq_sa_skill_owner_name"),
        Index("ix_sa_skills_owner_updated", "owner_id", "updated_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    display_name: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    triggers: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    folder_path: Mapped[str] = mapped_column(String(1000), nullable=False)
    manifest: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    # 常驻技能：SKILL.md 全文直接内联系统提示，跳过 use_skill 渐进披露
    always_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    # 行内使用统计（同记忆 match/reference 计数思路）：use_skill 成功 +1，
    # 作为 Skill 目录降权排序的信号源，零使用的老技能沉底
    use_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantMemory(Base):
    """跨会话记忆：对标 hermes 的 memory 模型（zone + pinned + supersedes）。

    效果统计不用独立事件表，直接在行内计数：
    match_count（被检索命中次数）与 reference_count（被实际引用/访问次数）
    共同映射出 [0.5, 1.0] 的效果因子；配合 30 天半衰期时间衰减降权。
    """

    __tablename__ = "super_assistant_memories"
    __table_args__ = (
        Index("ix_sa_memories_owner_zone", "owner_id", "zone"),
        Index("ix_sa_memories_owner_updated", "owner_id", "updated_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    # 内置约定 zone：core=身份偏好 / work=当前焦点 / episode=会话摘要 /
    # general 默认；project:<name> 预留给项目级记忆
    zone: Mapped[str] = mapped_column(String(50), nullable=False, default="general")
    pinned: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    confidence: Mapped[str] = mapped_column(String(10), nullable=False, default="medium")
    source: Mapped[str] = mapped_column(String(20), nullable=False, default="reflection")
    tags: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    # 本条记忆取代的旧记忆 id 列表；被取代行置 superseded=True（留档审计）
    supersedes: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    superseded: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    match_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    reference_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_accessed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantReflectionRun(Base):
    """一次反思执行记录：micro（每轮后）/ full（手动）/ focused（propose_skill）。

    NATS 消费侧的幂等锚点：同一 (kind, message_id) 已有成功记录时跳过。
    """

    __tablename__ = "super_assistant_reflection_runs"
    __table_args__ = (
        Index("ix_sa_reflect_runs_conversation_created", "conversation_id", "created_at"),
        Index("ix_sa_reflect_runs_owner_created", "owner_id", "created_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    conversation_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_conversations.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    message_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("super_assistant_messages.id", ondelete="SET NULL"), nullable=True, index=True,
    )
    kind: Mapped[str] = mapped_column(String(10), nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="running")
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    candidate_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class SuperAssistantReflectionCandidate(Base):
    """反思产出的待审批候选：memory / skill / conflict。

    payload 结构按 kind 约定：
    - memory: {content, zone, tags, pinned, confidence, supersedes: [memory_id]}
    - skill: {name, display_name, description, triggers, skill_md, files: [{path, content}]}
    - conflict: {memory_id, conflict_kind, explain, options: [...], candidate_id?}
    """

    __tablename__ = "super_assistant_reflection_candidates"
    __table_args__ = (
        Index("ix_sa_reflect_candidates_owner_status", "owner_id", "status"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    run_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_reflection_runs.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    conversation_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_conversations.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    kind: Mapped[str] = mapped_column(String(10), nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="pending")
    confidence: Mapped[str] = mapped_column(String(10), nullable=False, default="medium")
    payload: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    # 审批动作：accept/reject；冲突候选细化：new_supersedes/keep_old/skip
    decision: Mapped[str | None] = mapped_column(String(30), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    decided_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class SuperAssistantMemoryProfile(Base):
    """每用户记忆设置与编译产物：palace 索引、LLM 画像、auto-accept 开关。

    注入优先级（对标 hermes）：palace_index > profile > 经典模式
    （pinned 全文 + 索引 + 每轮相关记忆）。
    """

    __tablename__ = "super_assistant_memory_profiles"

    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    palace_index: Mapped[str | None] = mapped_column(Text, nullable=True)
    profile: Mapped[str | None] = mapped_column(Text, nullable=True)
    auto_accept_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    compiled_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantMcpServer(Base):
    __tablename__ = "super_assistant_mcp_servers"
    __table_args__ = (
        UniqueConstraint("owner_id", "name", name="uq_sa_mcp_owner_name"),
        # WeKnora 原生 MCP 镜像行：同 owner 同 endpoint 至多一条（endpoint_id
        # 为 NULL 的普通 MCP 行不受约束，多 NULL 共存——SQLite/PG 语义一致）
        UniqueConstraint(
            "owner_id", "weknora_endpoint_id",
            name="uq_sa_mcp_owner_weknora_endpoint"),
        Index("ix_sa_mcp_owner_updated", "owner_id", "updated_at"),
        Index("ix_sa_mcp_servers_dev_project_id", "dev_project_id"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    display_name: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    description: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    builtin_key: Mapped[str | None] = mapped_column(String(50), nullable=True)
    # YIYA-36 P2-5：受约束 descriptor 登记（服务端可验证的凭据隔离/出网
    # 策略）。False=未证明 → 超级助手调用中 fail-closed 拒绝。
    constrained: Mapped[bool] = mapped_column(Boolean, nullable=False,
                                              default=False)
    transport: Mapped[str] = mapped_column(String(30), nullable=False, default="streamable_http")
    url: Mapped[str] = mapped_column(String(1000), nullable=False)
    headers_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    header_names: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    command: Mapped[str | None] = mapped_column(String(1000), nullable=True)
    args: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    env_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    env_names: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    require_confirmation: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    tool_manifest: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    # Capability revisions are frozen snapshots of the tested tool manifest.
    manifest_revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default="1")
    manifest_hash: Mapped[str | None] = mapped_column(String(128), nullable=True)
    last_test_status: Mapped[str | None] = mapped_column(String(20), nullable=True)
    last_test_message: Mapped[str | None] = mapped_column(String(500), nullable=True)
    last_tested_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # 自研 MCP（插件社区「开发 MCP」发布产物）：指向开发项目行；
    # transport='developed'、url='developed://<project_id>' 伪传输，
    # 执行走进程内 mcp_dev_executor（对标 builtin minio 的进程内先例）
    dev_project_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # WeKnora 原生 MCP 镜像：镜像行指向 weknora 域内 endpoint 标识（非本表
    # 外键，WeKnora endpoint 生命周期归 super_assistant_weknora_integrations
    # 状态与 WeKnora 服务侧管理）；非镜像行为 NULL
    weknora_endpoint_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # WeKnora 作用域快照（默认知识库等，随镜像行冻结；结构归 weknora 域约定）
    weknora_scope: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantMcpDevProject(Base):
    """自研 MCP 开发项目：以 Python 代码承载若干工具函数的最小开发单元。

    script 是当前草稿；每次「保存」经服务端复核后冻结一个版本
    （SuperAssistantMcpDevVersion）；「发布」把冻结版本固化为
    SuperAssistantMcpServer 行（transport='developed'）。已发布的 MCP
    始终执行 published_version_id 绑定的冻结脚本，草稿编辑不影响线上，
    直到重新发布（与推演服务的版本纪律一致）。
    """

    __tablename__ = "super_assistant_mcp_dev_projects"
    __table_args__ = (
        UniqueConstraint("owner_id", "name", name="uq_sa_mcp_dev_owner_name"),
        Index("ix_sa_mcp_dev_owner_updated", "owner_id", "updated_at"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    display_name: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    description: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    script: Mapped[str] = mapped_column(Text, nullable=False, default="")
    # 每个工具最近一次成功试跑使用的入参（发布闸门的样例参数来源）
    tool_samples: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="draft")
    # 发布绑定的冻结版本 id（无 FK：versions.project_id 已反向引用本项目，
    # 双向 FK 需 use_alter；修剪版本时由服务层保证不删除绑定版本）
    published_version_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)




class SuperAssistantProcessPlugin(Base):
    """Persisted user process-plugin manifest and lifecycle state.

    The executable is never treated as an implicit capability.  A plugin must
    be explicitly enabled before its immutable ``CapabilityRevision`` is
    enabled; disabling or draining revokes that live authorization bit while
    retaining this row for audit and safe restart recovery.
    """

    __tablename__ = "super_assistant_process_plugins"
    __table_args__ = (
        UniqueConstraint("owner_id", "key", "revision", name="uq_sa_process_plugin_owner_revision"),
        Index("ix_sa_process_plugins_owner_state", "owner_id", "state"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    key: Mapped[str] = mapped_column(String(255), nullable=False)
    display_name: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    description: Mapped[str] = mapped_column(String(1000), nullable=False, default="")
    revision: Mapped[int] = mapped_column(Integer, nullable=False)
    entrypoint: Mapped[str] = mapped_column(String(2000), nullable=False)
    trust_level: Mapped[str] = mapped_column(String(24), nullable=False, default="user_untrusted")
    capabilities: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    permissions: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    network_scope: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    workspace_scope: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    secret_refs: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    manifest_hash: Mapped[str] = mapped_column(String(128), nullable=False)
    state: Mapped[str] = mapped_column(String(24), nullable=False, default="installed")
    active_calls: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_health_status: Mapped[str | None] = mapped_column(String(24), nullable=True)
    last_health_message: Mapped[str | None] = mapped_column(String(500), nullable=True)
    drain_started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    uninstalled_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantMcpDevVersion(Base):
    """保存时冻结的自研 MCP 脚本版本（含当时的工具清单与样例参数快照）。"""

    __tablename__ = "super_assistant_mcp_dev_versions"
    __table_args__ = (
        UniqueConstraint("project_id", "version_no", name="uq_sa_mcp_dev_version_no"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    project_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("super_assistant_mcp_dev_projects.id", ondelete="CASCADE"),
        nullable=False, index=True,
    )
    version_no: Mapped[int] = mapped_column(Integer, nullable=False)
    script: Mapped[str] = mapped_column(Text, nullable=False)
    # 保存时从代码内省出的工具清单 [{name, description, input_schema}]
    tool_manifest: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    # 冻结时的样例参数快照（{tool_name: arguments}），发布闸门按此执行
    tool_samples: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    # 最近一次发布校验/重验的逐工具结果 [{name, ok, error, duration_ms}]
    tool_gates: Mapped[list | None] = mapped_column(JSON, nullable=True)
    duration_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)




class SuperAssistantProcessPluginInvocation(Base):
    """Durable lease for one process-plugin invocation.

    ``active_calls`` on the plugin row is a projection for UI/drain checks;
    this row is the recovery source of truth so a worker crash cannot leave an
    invocation permanently active.
    """

    __tablename__ = "super_assistant_process_plugin_invocations"
    __table_args__ = (
        UniqueConstraint("call_id", name="uq_sa_process_plugin_invocation_call"),
        Index("ix_sa_process_plugin_invocations_plugin_state", "plugin_id", "state", "lease_expires_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    plugin_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_process_plugins.id", ondelete="CASCADE"), nullable=False,
    )
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    call_id: Mapped[str] = mapped_column(String(255), nullable=False)
    state: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    lease_expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    released_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)


class SuperAssistantPluginRunnerJournal(Base):
    """Crash-recovery journal for the external plugin-runner service.

    ``request_id`` is the idempotency anchor carried by
    :class:`PluginInvocationEnvelope`.  The runner commits every state before
    performing the next irreversible action; a redelivered NATS message can
    therefore never spawn a second process.  Only bounded identity and outcome
    metadata are retained here; input/secret bytes stay behind their opaque
    references.
    """

    __tablename__ = "super_assistant_plugin_runner_journal"
    __table_args__ = (
        Index("ix_sa_plugin_runner_journal_owner_state", "owner_id", "state", "updated_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    request_id: Mapped[str] = mapped_column(String(255), nullable=False, unique=True)
    owner_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    run_id: Mapped[str] = mapped_column(String(255), nullable=False)
    call_id: Mapped[str] = mapped_column(String(255), nullable=False)
    plugin_id: Mapped[str] = mapped_column(String(255), nullable=False)
    revision: Mapped[int] = mapped_column(Integer, nullable=False)
    manifest_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    capability_revision: Mapped[int] = mapped_column(Integer, nullable=False)
    state: Mapped[str] = mapped_column(String(16), nullable=False, default="accepted")
    event_seq: Mapped[int] = mapped_column(Integer, nullable=False, default=-1)
    outcome: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    # Complete contract event needed to replay a publish that failed after the
    # journal commit.  It contains only opaque artifact references and bounded
    # payload, never plugin input or secret values.
    last_event: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    error: Mapped[str | None] = mapped_column(String(500), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantMulticaConfig(Base):
    """每用户一条的 multica 外部集成配置（多 profile 化后的生效投影）。

    凭据与 SuperAssistantMcpServer 同约定：PAT 加密存储、永不回显
    （token_set 由 token_encrypted 是否存在推导）。未配置（无行）或
    enabled=False 时，multica 工具不进入超级助手工具目录，/multica:
    命令得到确定性引导而非执行。

    自迁移 0154 起，profile_id/profile_revision_id/source_kind 指向当前配置。
    配置变更与生效投影同事务更新，历史任务通过各自的 revision 读取来源。
    """

    __tablename__ = "super_assistant_multica_configs"

    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    base_url: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    workspace_id: Mapped[str] = mapped_column(String(100), nullable=False, default="")
    # 工作区显示名：保存/测试连接时从 multica 回填，配置弹窗下拉兜底显示
    # 名称而非裸 UUID；工作区改名后下次测试连接会自动刷新
    workspace_name: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    token_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    last_test_status: Mapped[str | None] = mapped_column(String(20), nullable=True)
    last_test_message: Mapped[str | None] = mapped_column(String(500), nullable=True)
    last_tested_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)
    # 当前配置的 profile、revision 与来源类型
    profile_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    profile_revision_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    source_kind: Mapped[str | None] = mapped_column(String(20), nullable=True)


class SuperAssistantMulticaProfile(Base):
    """multica 多 profile：每用户多套命名的服务绑定。

    kind=platform_default 由部署侧 multica_default_* 设置派生
    （builtin_key='default'），只读不可编辑/删除，设置变更时由服务层
    追加新 revision；kind=custom 为用户自建。每 owner 至多一行
    is_active=true（部分唯一索引兜底并发激活竞态）。删除为软删除
    （deleted_at），revision 不可变，历史任务可凭 revision id 解析。
    """

    __tablename__ = "super_assistant_multica_profiles"
    __table_args__ = (
        Index(
            "uq_sa_multica_profile_owner_active",
            "owner_id",
            unique=True,
            sqlite_where=text("is_active = 1"),
            postgresql_where=text("is_active IS TRUE"),
        ),
        Index("ix_sa_multica_profiles_owner_id", "owner_id"),
        Index("ix_sa_multica_profiles_owner_kind", "owner_id", "kind"),
        Index(
            "uq_sa_multica_profile_owner_default", "owner_id", unique=True,
            sqlite_where=text("kind = 'platform_default'"),
            postgresql_where=text("kind = 'platform_default'"),
        ),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    # custom | platform_default
    kind: Mapped[str] = mapped_column(String(20), nullable=False, default="custom")
    builtin_key: Mapped[str | None] = mapped_column(String(50), nullable=True)
    # Browser-reachable Multica Web origin. Display-only: it is deliberately
    # outside immutable revisions and execution source digests.
    web_url: Mapped[str | None] = mapped_column(String(500), nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantMulticaProfileRevision(Base):
    """multica profile 的不可变配置版本（凭据与绑定字段的时点快照）。

    修改 profile 内容总是追加新 revision（revision_no 递增）并把旧
    revision 置 retired_at。旧 revision 的 endpoint、workspace 与加密凭据
    保持可解析，直到显式安全撤销；切换 active 不 retire/revoke 旧
    revision，历史任务可继续凭 revision id 解析创建时的凭据。
    """

    __tablename__ = "super_assistant_multica_profile_revisions"
    __table_args__ = (
        UniqueConstraint("profile_id", "revision_no", name="uq_sa_multica_profile_revision_no"),
        Index("ix_sa_multica_profile_revisions_profile_no", "profile_id", "revision_no"),
        Index(
            "uq_sa_multica_profile_current_revision", "profile_id", unique=True,
            sqlite_where=text("retired_at IS NULL"),
            postgresql_where=text("retired_at IS NULL"),
        ),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    profile_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_multica_profiles.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    revision_no: Mapped[int] = mapped_column(Integer, nullable=False)
    base_url: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    workspace_id: Mapped[str] = mapped_column(String(100), nullable=False, default="")
    workspace_name: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    token_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    last_test_status: Mapped[str | None] = mapped_column(String(20), nullable=True)
    last_test_message: Mapped[str | None] = mapped_column(String(500), nullable=True)
    last_tested_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    retired_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class SuperAssistantWeKnoraIntegration(Base):
    """每用户一条的 WeKnora 原生 MCP 集成状态（外部集成同 multica 先例）。

    不存 token：WeKnora 访问凭据由 MCP 连接行加密保存，本表只持久化
    集成协调状态。origin 是经 weknora 域服务校验后落库
    的来源标识（URL 标记），模型层不重复校验。initialized_at 是「首次外部
    创建意图 / 已有目录被确认」的持久闩：置位后不再重复触发初始化引导；
    NULL 表示尚未发生任何一次确认。last_error 为 varchar(500)——按字符计
    （PG varchar 语义），可存 500 个汉字。无 status 枚举：集成是否可用由
    服务层按 WeKnora 实际连通性与本表 last_error 推导。
    """

    __tablename__ = "super_assistant_weknora_integrations"

    owner_id: Mapped[str] = mapped_column(
        String, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    origin: Mapped[str] = mapped_column(String(1000), nullable=False)
    initialized_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    default_knowledge_base_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    default_endpoint_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    last_error: Mapped[str | None] = mapped_column(String(500), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantToolSetting(Base):
    """每用户一行的内置工具启停设置：只存"禁用名单"。

    disabled_tools 列出被用户禁用的内置工具名（条件性工具如 web_search
    平台未启用时也可预先禁用，配置生效后即被过滤）。未配置（无行）或
    名单为空表示全部启用，与功能上线前行为一致。stream_chat 组装工具
    目录时按名单过滤；执行级对模型幻觉调用已禁用工具再防御性拒绝。
    MCP 工具不在此名单（继续由 server.enabled 管理，避免双控制点）。
    """

    __tablename__ = "super_assistant_tool_settings"

    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    disabled_tools: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantWidgetConfig(Base):
    """悬浮 AI 助手（迷你超级助手）的页面可见范围配置（平台级单例）。

    只存"隐藏名单"：hidden_menu_keys 列出左导航叶子菜单键，命中这些键的
    页面不渲染右下角悬浮入口；未配置（无行）或名单为空表示全部页面可见，
    与功能上线前的行为保持一致。新增导航页面默认可见，无需回填。
    """

    __tablename__ = "super_assistant_widget_config"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: "default")
    hidden_menu_keys: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    updated_by: Mapped[str | None] = mapped_column(String, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantQuickInput(Base):
    """输入框快捷内容（用户自管常用文本片段）。

    sort_order 是相对展示优先级（越小越靠前）：新建追加到末尾（max+1），
    弹窗内拖拽/上移下移经 PUT /quick-inputs/reorder 按全量顺序归一化为
    0..n-1。并发下可能出现同值，列表排序以 (sort_order, created_at) 兜底
    保持稳定，下一次重排即收敛。
    """

    __tablename__ = "super_assistant_quick_inputs"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(100), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantConversationSummary(Base):
    """会话纪要（每会话仅保留最新一份，每次生成整体覆盖）。

    structured 存五维微卡片字段（title/status/tags/goal/actions/pitfalls/
    outcome/todos），markdown 存 LLM 原文——解析失败或字段缺失时前端回退
    展示原文。model_config_id 记录本次生成实际使用的模型配置（含选择器
    回落后的结果）；message_count 是本次纳入纪要的 complete 消息条数。
    """

    __tablename__ = "super_assistant_conversation_summaries"

    conversation_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_conversations.id", ondelete="CASCADE"), primary_key=True,
    )
    structured: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    markdown: Mapped[str | None] = mapped_column(Text, nullable=True)
    model_config_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("model_configs.id", ondelete="SET NULL"), nullable=True,
    )
    message_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    generated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantSummarySetting(Base):
    """用户级会话纪要生成模型配置（每用户一行，对所有会话生效）。

    model_config_id 为空表示未配置：每次生成跟随该会话当前使用的模型；
    指向的模型配置被删除时 FK 置空，行为回退到跟随会话模型。
    """

    __tablename__ = "super_assistant_summary_settings"

    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    model_config_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("model_configs.id", ondelete="SET NULL"), nullable=True,
    )
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantDelegation(Base):
    """超级会话 → 平台助手子会话的委派映射（追加式历史，latest=active）。

    同一 (super_conversation_id, assistant_key) 允许多行：session=new 轮转
    新线，resume 永远取最近一条。仅对 status='running' 建部分唯一索引，
    防残留 running 行的并发竞态；子会话本体归各助手域（assistant_hub），
    本表只存不透明引用 conversation_ref。
    """

    __tablename__ = "super_assistant_delegations"
    __table_args__ = (
        Index(
            "uq_sa_delegation_running",
            "super_conversation_id", "assistant_key",
            unique=True,
            sqlite_where=text("status = 'running'"),
            postgresql_where=text("status = 'running'"),
        ),
        Index(
            "ix_sa_delegations_conv_key_last",
            "super_conversation_id", "assistant_key", "last_turn_at",
        ),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    super_conversation_id: Mapped[str] = mapped_column(
        String,
        ForeignKey("super_assistant_conversations.id", ondelete="CASCADE"),
        nullable=False,
    )
    assistant_key: Mapped[str] = mapped_column(String(50), nullable=False)
    # assistant_hub 的不透明会话引用（首回合前为空，start 后回填）
    conversation_ref: Mapped[str | None] = mapped_column(String(1000), nullable=True)
    # running / answered / failed / cancelled / timeout
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="running")
    summary: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)
    last_turn_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)

class SuperAssistantRemoteAgent(Base):
    """用户自配的远程助手（邀请自助注册或手动声明式注册，均入委派目录）。

    远程助手走 OpenOntology 远程助手 HTTP 契约（见 remote_agent_service）：
    单端点回合制，session_ref 由远端签发、经委派表 conversation_ref 透传
    续用。token 加密存储永不回显；menu_keys 为空（不映射平台菜单，归属
    即权限）。key 命名空间 remote.* 与平台内置助手隔离。

    双传输模式（mode）：direct = 平台主动 POST 远端回合端点（远端需平台
    可达）；pull = 回连，远端凭 agent_key（sha256 哈希落库，一次性发放）
    长轮询领任务、回传结果，平台不发起外呼——服务 NAT/防火墙后的远端。
    """

    __tablename__ = "super_assistant_remote_agents"
    __table_args__ = (
        UniqueConstraint("owner_id", "key", name="uq_sa_remote_agent_owner_key"),
        Index("ix_sa_remote_agents_owner_enabled", "owner_id", "enabled"),
        Index("ix_sa_remote_agents_key_hash", "agent_key_hash", unique=True),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    key: Mapped[str] = mapped_column(String(50), nullable=False)
    label: Mapped[str] = mapped_column(String(100), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    endpoint: Mapped[str] = mapped_column(String(1000), nullable=False, default="")
    token_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    timeout_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=120)
    mode: Mapped[str] = mapped_column(
        String(10), nullable=False, default="direct", server_default="direct",
    )
    agent_key_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # RAP 协议版本（兑换时协商冻结；平台永远兼容 v1，见 remote_agent_service）
    rap_version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default="1",
    )
    # 最近一次被委派执行回合的时间（直连模式的活动信号；回连看 last_seen_at）
    last_turn_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantRemoteAgentInvite(Base):
    """远程助手接入邀请：平台生成一次性令牌，远端 agent 凭令牌自助注册。

    令牌 sha256 哈希存储供公开兑换端点查表（未知/过期/撤销同响应防枚举，
    同 manual-dataset 分享先例）；Fernet 加密备份用于「待使用」期间重新
    展示邀请函。一次性消费（乐观并发）+ TTL + 属主可撤销；兑换成功的
    落地行记 redeemed_agent_id（不做外键：助手删除后保留接入痕迹展示）。
    """

    __tablename__ = "super_assistant_remote_agent_invites"
    __table_args__ = (
        Index("ix_sa_remote_agent_invites_owner", "owner_id", "created_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    token_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    redeemed_agent_id: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)


class SuperAssistantRemoteAgentTask(Base):
    """回连模式任务队列：委派侧入队等待，远端长轮询认领并回传结果。

    生命周期 pending → claimed → done（或 expired：超时未领/未回传）。
    认领走条件 UPDATE 的乐观并发（rowcount 判定），多实例/多轮询并发安全。
    """

    __tablename__ = "super_assistant_remote_agent_tasks"
    __table_args__ = (
        Index("ix_sa_remote_agent_tasks_queue", "agent_id", "status", "created_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    agent_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_remote_agents.id", ondelete="CASCADE"), nullable=False,
    )
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    message: Mapped[str] = mapped_column(Text, nullable=False)
    session_ref: Mapped[str | None] = mapped_column(String(255), nullable=True)
    result_status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    result_content: Mapped[str | None] = mapped_column(Text, nullable=True)
    result_session_ref: Mapped[str | None] = mapped_column(String(255), nullable=True)
    result_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Bounded structured artifacts returned by a pull-mode RAP task.  The
    # kernel validates checksums/content when the result is reconciled; this
    # column only preserves the transport payload across polling.
    result_artifacts: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    claimed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class SuperAssistantScheduledTask(Base):
    """用户设定的后台指令计划：到点由 nats_executor 无人值守执行。

    schedule_kind: once | daily | weekly。时刻按 Asia/Shanghai 解释，
    next_run_at 存 UTC naive。一次性任务触发后 enabled=False。
    """

    __tablename__ = "super_assistant_scheduled_tasks"
    __table_args__ = (
        Index("ix_sa_scheduled_tasks_due", "enabled", "next_run_at"),
        Index("ix_sa_scheduled_tasks_owner_updated", "owner_id", "updated_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    instruction: Mapped[str] = mapped_column(Text, nullable=False)
    # 触发对象：super_assistant=超级助手会话（存量行同义归一）；task_template=任务实例流程模板
    target_kind: Mapped[str] = mapped_column(
        String(16), nullable=False, default="super_assistant", server_default="super_assistant")
    # task_template 目标指向 task_templates.id；模板为软删模型，不设外键，触发时校验存亡
    target_template_id: Mapped[str | None] = mapped_column(String, nullable=True)
    schedule_kind: Mapped[str] = mapped_column(String(16), nullable=False)
    timezone: Mapped[str] = mapped_column(String(64), nullable=False, default="Asia/Shanghai")
    run_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    hour: Mapped[int | None] = mapped_column(Integer, nullable=True)
    minute: Mapped[int | None] = mapped_column(Integer, nullable=True)
    weekday: Mapped[int | None] = mapped_column(Integer, nullable=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    next_run_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_dispatched_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now, onupdate=_now)


class SuperAssistantScheduledRun(Base):
    """一次计划槽位的投递记录；历史会话/实例关联继续可查。"""

    __tablename__ = "super_assistant_scheduled_runs"
    __table_args__ = (
        UniqueConstraint("task_id", "scheduled_for", name="uq_sa_scheduled_run_slot"),
        Index("ix_sa_scheduled_runs_task_scheduled", "task_id", "scheduled_for"),
        Index("ix_sa_scheduled_runs_owner_created", "owner_id", "created_at"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    task_id: Mapped[str] = mapped_column(
        String, ForeignKey("super_assistant_scheduled_tasks.id", ondelete="CASCADE"), nullable=False,
    )
    owner_id: Mapped[str] = mapped_column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    conversation_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("super_assistant_conversations.id", ondelete="SET NULL"), nullable=True, index=True,
    )
    # 历史 task_template 执行的实例 id，保留「查看实例」关联。
    instance_id: Mapped[str | None] = mapped_column(String, nullable=True)
    scheduled_for: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="queued")
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    result_summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=_now)


# ---------------------------------------------------------------------------
# 跨会话持久记忆（Hindsight 集成）——新链路模型注册。
# 定义在 memory_models.py（快照+同步任务一体行与每用户设置）；此处仅
# import 以进入共享 Base metadata（model_registry / Alembic / create_all）。
# ---------------------------------------------------------------------------
from app.super_assistant.memory_models import (  # noqa: E402,F401
    SuperAssistantMemorySetting,
    SuperAssistantMemorySource,
)
