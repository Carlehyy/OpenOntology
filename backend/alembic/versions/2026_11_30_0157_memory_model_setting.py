"""platform-wide memory distillation model (singleton) and legacy source parking

Hindsight 记忆的 LLM 模型从「每用户各选一个」收敛为「平台唯一」：

- 新表 ``super_assistant_memory_model_settings`` 是单例行（``id='default'``），
  ``model_config_id`` 指向平台模型配置，由管理员选定、对全部用户生效；
- ``super_assistant_memory_settings`` 保持原样：``enabled`` 继续作为每用户
  的跨会话记忆开关（默认关闭），旧 ``model_config_id`` 只读不写，保留供回滚。

存量模型继承只在能无歧义地证明「升级前实际生效的模型」时执行。把全部
「启用的有效旧选择」（用户开关已打开，且所指模型配置存在、启用、类型为
llm、provider 为 openai/compatible）作为候选：候选指向同一个模型，且其中
至少一条属于管理员（``users.role='admin'``）时，才把该模型写入单例行。
其余情形（无候选、多个模型冲突、只有非管理员选择过）一律留空，由管理员
在记忆面板指定；非管理员的旧选择不会被提升为平台模型，冲突候选也不会被
任意挑选。重跑不覆盖已有单例行。

单例行总会被建好（未继承时 ``model_config_id`` 为空）：此后管理员保存都是
对已存在行的 UPDATE，并发提交由行锁串行化，不存在「两个请求同时首写、
其一撞主键」的窗口。

旧来源停放（上线隐私边界）：旧版本里没有设置行的用户默认被视为「已启用」，
其会话消息可能已经作为自动来源排队但从未发出。新版本默认关闭，这类用户
首次打开开关时不应把过去的正文自动发出去。因此把同时满足下列条件的来源
停在 ``dead``：所属 owner 没有设置行、非显式（``explicit`` 为假）、从未提交
（``operation_id`` 与 ``document_id`` 均为空）、状态为 ``pending``、``failed``
或 ``processing``。``error`` 置为固定标记 ``旧来源从未同步，可查看后重试``，
正文原样保留供用户查看后自行决定是否重试；不删除任何行。

``processing`` 也算从未提交：worker 先落 operation_id（CAS）再发起 retain，
``operation_id`` 为空的行一定没有提交过；``processing`` 只是被认领而尚未
走到那一步（其租约过期后会被对账重新派发，所以必须一并停放）。worker 的
一切状态转移都以 (status, lease_token) 做栅栏，行被置为 ``dead`` 后在途
worker 的转移全部落空，不会把它发出；worker 与对账也都不处理 ``dead``。

历史 0003 在全新链上按当前 metadata ``create_all``，本表通常先于本版本
存在；已存在时校验列集合而不重复创建。

回滚策略：
- downgrade 只删除新表，不触碰任何旧表的结构。旧版本代码读取的正是未被
  改动的每用户设置行，因此回滚后恢复「各用户使用各自选择的模型」。升级后
  管理员对平台模型做出的新选择会随表删除而丢失，且新代码不再写每用户
  ``model_config_id``——回滚前先记下单例行的 ``model_config_id``，回滚后在
  旧界面按用户重新选择。
- 仍带固定标记的停放来源（``status='dead'`` 且 ``error`` 等于标记）还原为
  ``pending`` 并清空 ``error``，恢复旧版本的排队状态。用户已经重试、删除或
  重试耗尽（``error`` 已是真实错误文案）的来源不匹配标记，不会被还原。

Revision ID: 0157_memory_model_setting
Revises: 0156_autoloop_routing_policy
Create Date: 2026-11-30
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone

from alembic import op
import sqlalchemy as sa
from sqlalchemy import inspect as sa_inspect

revision = "0157_memory_model_setting"
down_revision = "0156_autoloop_routing_policy"
branch_labels = None
depends_on = None

logger = logging.getLogger("alembic.runtime.migration")

_MODEL_SETTINGS_TABLE = "super_assistant_memory_model_settings"
_USER_SETTINGS_TABLE = "super_assistant_memory_settings"
_SOURCES_TABLE = "super_assistant_memory_sources"
_DEFAULT_ID = "default"
# 停放标记：既是用户可见文案，也是 downgrade 还原的唯一匹配键。两端都只用
# 本常量；改动它等于让已停放的行无法再被还原。
_PARKED_MARKER = "旧来源从未同步，可查看后重试"
# 与 memory_llm.ALLOWED_PROVIDERS 同值；冻结定义不 import 应用模型。
_ALLOWED_PROVIDERS = ("openai", "compatible")

# Frozen definitions intentionally do not import application models.
metadata = sa.MetaData()
users = sa.Table("users", metadata, sa.Column("id", sa.String, primary_key=True))
model_configs = sa.Table(
    "model_configs", metadata, sa.Column("id", sa.String, primary_key=True),
)

super_assistant_memory_model_settings = sa.Table(
    _MODEL_SETTINGS_TABLE, metadata,
    sa.Column("id", sa.String(length=16), nullable=False),
    sa.Column("model_config_id", sa.String(), nullable=True),
    sa.Column("created_at", sa.DateTime(), nullable=False),
    sa.Column("updated_at", sa.DateTime(), nullable=False),
    sa.ForeignKeyConstraint(
        ["model_config_id"], ["model_configs.id"], ondelete="SET NULL",
    ),
    sa.PrimaryKeyConstraint("id"),
)

user_settings = sa.table(
    _USER_SETTINGS_TABLE,
    sa.column("owner_id", sa.String),
    sa.column("enabled", sa.Boolean),
    sa.column("model_config_id", sa.String),
)
user_roles = sa.table(
    "users",
    sa.column("id", sa.String),
    sa.column("role", sa.String),
)
model_rows = sa.table(
    "model_configs",
    sa.column("id", sa.String),
    sa.column("enabled", sa.Boolean),
    sa.column("config_type", sa.String),
    sa.column("provider", sa.String),
)
sources = sa.table(
    _SOURCES_TABLE,
    sa.column("owner_id", sa.String),
    sa.column("explicit", sa.Boolean),
    sa.column("status", sa.String),
    sa.column("error", sa.Text),
    sa.column("next_attempt_at", sa.DateTime),
    sa.column("lease_expires_at", sa.DateTime),
    sa.column("lease_token", sa.String),
    sa.column("operation_id", sa.String),
    sa.column("document_id", sa.String),
    sa.column("updated_at", sa.DateTime),
)


def _inheritable_model_id(bind) -> tuple[str | None, str]:
    """返回 (可继承的 model_config_id, 结论说明)；无法唯一证明时为 (None, 原因)。"""
    rows = bind.execute(
        sa.select(user_settings.c.model_config_id, user_roles.c.role)
        .select_from(
            user_settings
            .join(user_roles, user_roles.c.id == user_settings.c.owner_id)
            .join(model_rows, model_rows.c.id == user_settings.c.model_config_id)
        )
        .where(
            user_settings.c.enabled.is_(True),
            user_settings.c.model_config_id.isnot(None),
            model_rows.c.enabled.is_(True),
            sa.func.coalesce(model_rows.c.config_type, "llm") == "llm",
            sa.func.lower(sa.func.coalesce(model_rows.c.provider, "")).in_(
                _ALLOWED_PROVIDERS),
        )
    ).all()
    model_ids = {str(row.model_config_id) for row in rows}
    if not model_ids:
        return None, "no enabled valid legacy memory model selection"
    if len(model_ids) > 1:
        return None, (
            f"{len(model_ids)} distinct models among enabled valid legacy "
            "memory model selections"
        )
    if not any(row.role == "admin" for row in rows):
        return None, "no enabled valid legacy memory model selection by an admin"
    return model_ids.pop(), f"inherited from {len(rows)} enabled legacy selection(s)"


def _park_unsubmitted_legacy_sources(bind) -> int:
    """把无设置行 owner 的、从未提交的非显式 pending/failed/processing 来源停在 dead。

    只动「从未发出过」的行：已提交（有 operation_id/document_id）、显式、
    已同步、已在途遗忘或已 dead 的来源一律不碰。``processing`` 行的租约
    一并清除。返回停放行数。
    """
    owner_has_settings = sa.exists().where(
        user_settings.c.owner_id == sources.c.owner_id)
    result = bind.execute(
        sources.update()
        .where(
            sources.c.status.in_(("pending", "failed", "processing")),
            sources.c.explicit.is_(False),
            sources.c.operation_id.is_(None),
            sources.c.document_id.is_(None),
            ~owner_has_settings,
        )
        .values(
            status="dead",
            error=_PARKED_MARKER,
            next_attempt_at=None,
            lease_expires_at=None,
            lease_token=None,
            updated_at=datetime.now(timezone.utc),
        )
    )
    return int(result.rowcount or 0)


def upgrade() -> None:
    bind = op.get_bind()
    tables = set(sa_inspect(bind).get_table_names())

    # 与 0154 同一防御口径：合成测试库可能没有 users 表，跳过全部 DDL 与回填。
    if "users" not in tables:
        return

    if super_assistant_memory_model_settings.name in tables:
        columns = {item["name"] for item in
                   sa_inspect(bind).get_columns(_MODEL_SETTINGS_TABLE)}
        if columns != set(super_assistant_memory_model_settings.c.keys()):
            raise RuntimeError(f"Existing {_MODEL_SETTINGS_TABLE} has incompatible columns")
    else:
        super_assistant_memory_model_settings.create(bind)

    if _SOURCES_TABLE in tables and _USER_SETTINGS_TABLE in tables:
        parked = _park_unsubmitted_legacy_sources(bind)
        if parked:
            logger.warning(
                "0157: parked %d never-submitted legacy memory source(s) of "
                "owners without memory settings as dead; they stay unsent until "
                "the owner reviews and retries them", parked)

    if _USER_SETTINGS_TABLE not in tables or "model_configs" not in tables:
        model_id, detail = None, "no legacy tables to inherit from"
    else:
        model_id, detail = _inheritable_model_id(bind)
    existing = bind.execute(
        sa.select(super_assistant_memory_model_settings.c.model_config_id)
        .where(super_assistant_memory_model_settings.c.id == _DEFAULT_ID)
    ).first()
    if existing is not None:
        return  # 重跑：不覆盖管理员此后做出的选择
    now = datetime.now(timezone.utc)
    bind.execute(super_assistant_memory_model_settings.insert().values(
        id=_DEFAULT_ID, model_config_id=model_id, created_at=now, updated_at=now,
    ))
    if model_id is None:
        logger.warning(
            "0157: platform memory model left unconfigured (%s); an admin must "
            "select one in the memory settings", detail)
    else:
        logger.info("0157: platform memory model set to %s (%s)", model_id, detail)


def downgrade() -> None:
    bind = op.get_bind()
    tables = set(sa_inspect(bind).get_table_names())

    # 仅还原仍带固定标记的停放来源；其余 dead 行是真实的重试耗尽，不动。
    if _SOURCES_TABLE in tables:
        bind.execute(
            sources.update()
            .where(sources.c.status == "dead", sources.c.error == _PARKED_MARKER)
            .values(
                status="pending",
                error=None,
                updated_at=datetime.now(timezone.utc),
            )
        )
    super_assistant_memory_model_settings.drop(bind, checkfirst=True)
