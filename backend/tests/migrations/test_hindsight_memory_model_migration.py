"""0157 平台唯一记忆模型迁移：单例表、存量继承、旧来源停放与可逆性。

冻结定义不 import 应用模型。存量库用手工建出的 0144 形态旧表 + stamp 到
0156 来模拟；全新链单独验证 0003 create_all 预建与 `upgrade head` 往返。

双方言：默认 SQLite；设置 ``AUTOLOOP_TEST_POSTGRES_URL``（已预留的隔离
loopback 库，见 docs/development/testing.md）时追加真实 PostgreSQL。PG 用例
每个独占一个随机 schema，退出时只删除该 schema。
"""
from __future__ import annotations

import ast
import importlib.util
import json
import os
import threading
from datetime import datetime
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.engine import Engine, make_url

from app.model_registry import import_all_models
from app.shared.database import Base
from app.super_assistant.memory_models import SuperAssistantMemoryModelSetting
from tests.migrations.latest_head import LATEST_HEAD

BACKEND = Path(__file__).resolve().parents[2]
REVISION = "0157_memory_model_setting"
PARENT = "0156_autoloop_routing_policy"
PATH = BACKEND / "alembic" / "versions" / "2026_11_30_0157_memory_model_setting.py"

MODEL_SETTINGS = "super_assistant_memory_model_settings"
USER_SETTINGS = "super_assistant_memory_settings"
SOURCES = "super_assistant_memory_sources"
DEFAULT_ID = "default"
PARKED_MARKER = "旧来源从未同步，可查看后重试"
STAMPED_AT = datetime(2026, 11, 1)


# ---------------------------------------------------------------------------
# 数据库夹具：SQLite 默认，PostgreSQL opt-in（预留的隔离 loopback 库）
# ---------------------------------------------------------------------------

def _record_resource(schema: str, operation: str) -> None:
    target = os.getenv("AUTOLOOP_TEST_RESOURCE_LEDGER")
    if target:
        path = Path(target)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps({"schema": schema, "operation": operation}) + "\n")


@pytest.fixture
def reserved_postgresql():
    """已预留的隔离 loopback PostgreSQL；每个用例独占一个随机 schema。

    与 tests/super_assistant/autoloop/conftest.py 同一安全口径：只接受
    loopback 主机上的专用数据库，不带 search_path 选项；退出时只删本用例
    创建的 schema。
    """
    raw = os.getenv("AUTOLOOP_TEST_POSTGRES_URL")
    if not raw:
        pytest.skip("reserved loopback PostgreSQL not configured")
    url = make_url(raw)
    if (url.get_backend_name() != "postgresql"
            or url.host not in ("127.0.0.1", "localhost", "::1")
            or not url.database or url.database in ("postgres", "template0", "template1")
            or "options" in url.query):
        pytest.fail(
            "memory model migration PostgreSQL requires an isolated loopback "
            "database without search_path options")
    schema = "mm_it_" + uuid4().hex
    admin = create_engine(url, pool_pre_ping=True)
    engine = None
    created = False
    try:
        with admin.begin() as connection:
            connection.execute(text(f'CREATE SCHEMA "{schema}"'))
        created = True
        _record_resource(schema, "created")
        scoped_url = url.update_query_dict({"options": f"-csearch_path={schema}"})
        engine = create_engine(
            scoped_url, pool_pre_ping=True, connect_args={"connect_timeout": 10})
        with engine.begin() as connection:
            connection.execute(text("SET statement_timeout = '60s'"))
        yield engine
    finally:
        if engine is not None:
            engine.dispose()
        if created:
            with admin.begin() as connection:
                connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
            _record_resource(schema, "dropped")
        admin.dispose()


def _enforce_sqlite_foreign_keys(dbapi_connection, _record) -> None:
    """SQLite 默认不校验外键：打开后 ON DELETE SET NULL/CASCADE 与生产同语义。"""
    dbapi_connection.execute("PRAGMA foreign_keys=ON")


@pytest.fixture(params=["sqlite", "postgresql"])
def migration_db(request, tmp_path):
    if request.param == "postgresql":
        yield request.getfixturevalue("reserved_postgresql"), request.param
        return
    engine = create_engine(f"sqlite:///{tmp_path / 'memory-model-migration.db'}")
    event.listen(engine, "connect", _enforce_sqlite_foreign_keys)
    try:
        yield engine, request.param
    finally:
        engine.dispose()


def _config(engine: Engine) -> Config:
    cfg = Config(str(BACKEND / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND / "alembic"))
    url = engine.url.render_as_string(hide_password=False).replace("%", "%%")
    cfg.set_main_option("sqlalchemy.url", url)
    return cfg


# ---------------------------------------------------------------------------
# 0144 形态的旧表（冻结定义，不随应用模型漂移）
# ---------------------------------------------------------------------------

_BASE = sa.MetaData()
_users = sa.Table(
    "users", _BASE,
    sa.Column("id", sa.String, primary_key=True),
    sa.Column("username", sa.String, nullable=False),
    sa.Column("role", sa.String(20), nullable=False),
)
_models = sa.Table(
    "model_configs", _BASE,
    sa.Column("id", sa.String, primary_key=True),
    sa.Column("name", sa.String(200), nullable=False),
    sa.Column("config_type", sa.String(30), nullable=False),
    sa.Column("provider", sa.String(50), nullable=False),
    sa.Column("models", sa.JSON),
    sa.Column("enabled", sa.Boolean, nullable=False),
    sa.Column("created_by", sa.String, nullable=False),
)
_user_settings = sa.Table(
    USER_SETTINGS, _BASE,
    sa.Column("owner_id", sa.String, sa.ForeignKey("users.id", ondelete="CASCADE"),
              primary_key=True),
    sa.Column("enabled", sa.Boolean, nullable=False),
    sa.Column("model_config_id", sa.String,
              sa.ForeignKey("model_configs.id", ondelete="SET NULL")),
    sa.Column("created_at", sa.DateTime, nullable=False),
    sa.Column("updated_at", sa.DateTime, nullable=False),
)
_sources = sa.Table(
    SOURCES, _BASE,
    sa.Column("id", sa.String, primary_key=True),
    sa.Column("owner_id", sa.String, sa.ForeignKey("users.id", ondelete="CASCADE"),
              nullable=False),
    sa.Column("source_message_id", sa.String(64), nullable=False),
    sa.Column("version", sa.Integer, nullable=False),
    sa.Column("role", sa.String(20), nullable=False),
    sa.Column("content", sa.Text, nullable=False),
    sa.Column("context", sa.Text, nullable=False),
    sa.Column("occurred_at", sa.DateTime, nullable=False),
    sa.Column("explicit", sa.Boolean, nullable=False),
    sa.Column("correction_of", sa.String),
    sa.Column("conversation_id", sa.String),
    sa.Column("message_id", sa.String),
    sa.Column("status", sa.String(20), nullable=False),
    sa.Column("error", sa.Text),
    sa.Column("attempt", sa.Integer, nullable=False),
    sa.Column("next_attempt_at", sa.DateTime),
    sa.Column("lease_expires_at", sa.DateTime),
    sa.Column("lease_token", sa.String(64)),
    sa.Column("operation_id", sa.String(64)),
    sa.Column("operation_explicit", sa.Boolean),
    sa.Column("document_id", sa.String(200)),
    sa.Column("dispatch_id", sa.String(64), nullable=False),
    sa.Column("last_synced_at", sa.DateTime),
    sa.Column("created_at", sa.DateTime, nullable=False),
    sa.Column("updated_at", sa.DateTime, nullable=False),
)


def _tables(engine: Engine) -> set[str]:
    return set(inspect(engine).get_table_names())


def _columns(engine: Engine, table: str) -> set[str]:
    return {item["name"] for item in inspect(engine).get_columns(table)}


def _rows(engine: Engine, statement) -> list:
    with engine.connect() as connection:
        return connection.execute(statement).all()


def _version(engine: Engine) -> str:
    return _rows(engine, text("SELECT version_num FROM alembic_version"))[0][0]


def _platform_row(engine: Engine) -> list:
    return [tuple(row) for row in _rows(engine, sa.select(
        _singleton.c.id, _singleton.c.model_config_id).order_by(_singleton.c.id))]


def _legacy_settings(engine: Engine) -> list:
    return [(row.owner_id, bool(row.enabled), row.model_config_id) for row in _rows(
        engine, sa.select(
            _user_settings.c.owner_id, _user_settings.c.enabled,
            _user_settings.c.model_config_id,
        ).order_by(_user_settings.c.owner_id))]


_singleton = sa.table(
    MODEL_SETTINGS,
    sa.column("id", sa.String),
    sa.column("model_config_id", sa.String),
)


def _create_base_tables(engine: Engine) -> None:
    _BASE.create_all(engine)


def _seed_user(engine: Engine, user_id: str, role: str = "admin") -> None:
    with engine.begin() as connection:
        connection.execute(_users.insert().values(id=user_id, username=user_id, role=role))


def _seed_model(
    engine: Engine, model_id: str, *, enabled: bool = True, config_type: str = "llm",
    provider: str = "openai",
) -> None:
    with engine.begin() as connection:
        connection.execute(_models.insert().values(
            id=model_id, name=model_id, config_type=config_type, provider=provider,
            models=["m"], enabled=enabled, created_by="admin-1"))


def _seed_user_setting(
    engine: Engine, owner_id: str, *, enabled: bool = True, model_id: str | None = None,
) -> None:
    with engine.begin() as connection:
        connection.execute(_user_settings.insert().values(
            owner_id=owner_id, enabled=enabled, model_config_id=model_id,
            created_at=STAMPED_AT, updated_at=STAMPED_AT))


def _seed_source(
    engine: Engine, source_id: str, owner_id: str, *, status: str = "pending",
    explicit: bool = False, operation_id: str | None = None,
    document_id: str | None = None, content: str = "过去的会话正文",
    error: str | None = None, attempt: int = 0,
    next_attempt_at: datetime | None = None, lease_token: str | None = None,
) -> None:
    with engine.begin() as connection:
        connection.execute(_sources.insert().values(
            id=source_id, owner_id=owner_id, source_message_id=source_id, version=1,
            role="user", content=content, context="", occurred_at=STAMPED_AT,
            explicit=explicit, status=status, error=error, attempt=attempt,
            next_attempt_at=next_attempt_at,
            lease_expires_at=datetime(2099, 1, 1) if lease_token else None,
            lease_token=lease_token, operation_id=operation_id, document_id=document_id,
            dispatch_id="dispatch-token", created_at=STAMPED_AT, updated_at=STAMPED_AT))


def _source(engine: Engine, source_id: str) -> dict:
    row = _rows(engine, sa.select(
        _sources.c.status, _sources.c.error, _sources.c.content, _sources.c.attempt,
        _sources.c.next_attempt_at, _sources.c.lease_token, _sources.c.lease_expires_at,
        _sources.c.dispatch_id,
    ).where(_sources.c.id == source_id))[0]
    return {
        "status": row[0], "error": row[1], "content": row[2], "attempt": row[3],
        "next_attempt_at": row[4], "lease_token": row[5],
        "lease_expires_at": row[6], "dispatch_id": row[7],
    }


def _legacy_upgraded(engine: Engine) -> Config:
    """0144 形态旧表 + stamp 0156 的存量库；返回 alembic 配置。"""
    _create_base_tables(engine)
    cfg = _config(engine)
    command.stamp(cfg, PARENT)
    return cfg


def _revision_module():
    spec = importlib.util.spec_from_file_location("memory_model_frozen_revision", PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------------------
# 链与冻结定义
# ---------------------------------------------------------------------------

def test_0157_is_in_the_single_head_chain_and_the_revision_is_self_contained():
    cfg = Config(str(BACKEND / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND / "alembic"))
    scripts = ScriptDirectory.from_config(cfg)
    assert scripts.get_heads() == [LATEST_HEAD]
    assert REVISION in {item.revision for item in scripts.walk_revisions()}
    assert scripts.get_revision(REVISION).down_revision == PARENT
    # The frozen definition never imports application models.
    assert "app." not in PATH.read_text(encoding="utf-8")
    revision = _revision_module()
    assert revision.revision == REVISION and revision.down_revision == PARENT
    # 停放标记在冻结定义里只有一处（常量），upgrade 与 downgrade 引用同一常量
    assert revision._PARKED_MARKER == PARKED_MARKER
    assignments = [
        node for node in ast.walk(ast.parse(PATH.read_text(encoding="utf-8")))
        if isinstance(node, ast.Assign)
        and any(isinstance(target, ast.Name) and target.id == "_PARKED_MARKER"
                for target in node.targets)
    ]
    assert len(assignments) == 1
    assert ast.literal_eval(assignments[0].value) == PARKED_MARKER


def test_singleton_table_matches_the_registered_model():
    """全新链上 0003 按当前 metadata 预建本表：迁移定义必须与 ORM 完全一致。"""
    import_all_models()
    table = SuperAssistantMemoryModelSetting.__table__
    assert table.name == MODEL_SETTINGS
    assert Base.metadata.tables[MODEL_SETTINGS] is table
    frozen = _revision_module().super_assistant_memory_model_settings
    assert [c.name for c in frozen.c] == [c.name for c in table.c]
    assert set(frozen.primary_key.c.keys()) == {"id"} == set(table.primary_key.c.keys())
    assert [(fk.target_fullname, fk.ondelete) for fk in frozen.foreign_keys] == [
        ("model_configs.id", "SET NULL")]
    assert [(fk.target_fullname, fk.ondelete) for fk in table.foreign_keys] == [
        ("model_configs.id", "SET NULL")]


# ---------------------------------------------------------------------------
# 建表与继承
# ---------------------------------------------------------------------------

def test_upgrade_creates_singleton_table_without_inheritable_selection(migration_db):
    engine, dialect = migration_db
    cfg = _legacy_upgraded(engine)
    _seed_model(engine, "m-1")
    command.upgrade(cfg, REVISION)

    assert _version(engine) == REVISION
    assert _columns(engine, MODEL_SETTINGS) == {
        "id", "model_config_id", "created_at", "updated_at"}
    inspector = inspect(engine)
    assert inspector.get_pk_constraint(MODEL_SETTINGS)["constrained_columns"] == ["id"]
    foreign_keys = inspector.get_foreign_keys(MODEL_SETTINGS)
    assert [(fk["referred_table"], fk["referred_columns"]) for fk in foreign_keys] == [
        ("model_configs", ["id"])]
    assert foreign_keys[0]["options"]["ondelete"] == "SET NULL"
    # 没有可继承的选择时不猜任何模型，但单例行照样建好：此后管理员保存恒为
    # UPDATE，并发提交由行锁串行化，不存在双首写撞主键的窗口
    assert _platform_row(engine) == [(DEFAULT_ID, None)]


def test_upgrade_inherits_when_enabled_valid_selections_agree_and_include_an_admin(
    migration_db,
):
    engine, _ = migration_db
    cfg = _legacy_upgraded(engine)
    _seed_user(engine, "admin-1", "admin")
    _seed_user(engine, "editor-1", "editor")
    _seed_model(engine, "m-1", provider="OpenAI")
    _seed_user_setting(engine, "admin-1", model_id="m-1")
    # 非管理员选了同一个模型：不构成冲突
    _seed_user_setting(engine, "editor-1", model_id="m-1")
    # 已关闭开关的用户即使选过别的模型也不算候选
    _seed_user(engine, "admin-2", "admin")
    _seed_model(engine, "m-2")
    _seed_user_setting(engine, "admin-2", enabled=False, model_id="m-2")
    command.upgrade(cfg, REVISION)

    assert _platform_row(engine) == [(DEFAULT_ID, "m-1")]
    # 旧设置行原样保留（回滚时旧代码仍读它）
    assert _legacy_settings(engine) == [
        ("admin-1", True, "m-1"), ("admin-2", False, "m-2"), ("editor-1", True, "m-1")]


@pytest.mark.parametrize("scenario", [
    "admin-switch-off",
    "admin-unselected",
    "non-admin-only",
    "non-admin-only-valid",
    "conflicting-models",
    "admin-model-disabled",
    "admin-model-not-llm",
    "admin-model-unsupported-provider",
    "admin-model-missing",
])
def test_upgrade_leaves_model_unconfigured_when_not_provable(migration_db, scenario):
    engine, _ = migration_db
    cfg = _legacy_upgraded(engine)
    _seed_user(engine, "admin-1", "admin")
    _seed_user(engine, "admin-2", "admin")
    _seed_user(engine, "editor-1", "editor")
    _seed_model(engine, "m-1")
    _seed_model(engine, "m-2")
    if scenario == "admin-switch-off":
        _seed_user_setting(engine, "admin-1", enabled=False, model_id="m-1")
    elif scenario == "admin-unselected":
        _seed_user_setting(engine, "admin-1", model_id=None)
    elif scenario == "non-admin-only":
        # 非管理员的旧选择不会被提升为平台模型（不扩大信任）
        _seed_user_setting(engine, "editor-1", model_id="m-1")
    elif scenario == "non-admin-only-valid":
        # 管理员选的模型已失效时，也不能改用非管理员的有效选择
        _seed_model(engine, "m-off", enabled=False)
        _seed_user_setting(engine, "admin-1", model_id="m-off")
        _seed_user_setting(engine, "editor-1", model_id="m-1")
    elif scenario == "conflicting-models":
        # 多候选冲突：留空由管理员指定，不任意挑选
        _seed_user_setting(engine, "admin-1", model_id="m-1")
        _seed_user_setting(engine, "admin-2", model_id="m-2")
    elif scenario == "admin-model-disabled":
        _seed_model(engine, "m-off", enabled=False)
        _seed_user_setting(engine, "admin-1", model_id="m-off")
    elif scenario == "admin-model-not-llm":
        _seed_model(engine, "m-ocr", config_type="ocr")
        _seed_user_setting(engine, "admin-1", model_id="m-ocr")
    elif scenario == "admin-model-unsupported-provider":
        _seed_model(engine, "m-claude", provider="anthropic")
        _seed_user_setting(engine, "admin-1", model_id="m-claude")
    else:
        # 模型配置已被删除：外键 SET NULL（PostgreSQL）或悬空 id（SQLite）
        _seed_model(engine, "m-deleted")
        _seed_user_setting(engine, "admin-1", model_id="m-deleted")
        with engine.begin() as connection:
            connection.execute(_models.delete().where(_models.c.id == "m-deleted"))
    before = _legacy_settings(engine)
    command.upgrade(cfg, REVISION)

    assert _version(engine) == REVISION
    assert MODEL_SETTINGS in _tables(engine)
    assert _platform_row(engine) == [(DEFAULT_ID, None)]
    assert _legacy_settings(engine) == before


def test_rerun_never_overwrites_the_platform_model(migration_db):
    engine, _ = migration_db
    cfg = _legacy_upgraded(engine)
    _seed_user(engine, "admin-1", "admin")
    _seed_model(engine, "m-1")
    _seed_user_setting(engine, "admin-1", model_id="m-1")
    command.upgrade(cfg, REVISION)
    assert _platform_row(engine) == [(DEFAULT_ID, "m-1")]

    # 升级后管理员改选 m-2。重跑不得覆盖管理员的现值。
    _seed_model(engine, "m-2")
    with engine.begin() as connection:
        connection.execute(_singleton.update().values(model_config_id="m-2"))
    command.stamp(cfg, PARENT)
    command.upgrade(cfg, REVISION)
    assert _platform_row(engine) == [(DEFAULT_ID, "m-2")]

    # 管理员清空选择后重跑：同样保持未配置，不从旧选择里「找回」模型
    with engine.begin() as connection:
        connection.execute(_singleton.update().values(model_config_id=None))
    command.stamp(cfg, PARENT)
    command.upgrade(cfg, REVISION)
    assert _platform_row(engine) == [(DEFAULT_ID, None)]


def test_registry_precreated_table_is_validated_and_used(migration_db):
    """全新链：0003 已按 metadata 预建本表，0157 只校验并写入继承结果。"""
    engine, _ = migration_db
    import_all_models()
    _create_base_tables(engine)
    # 与 0003 create_all 相同的来源：模型注册表里的这张表
    SuperAssistantMemoryModelSetting.__table__.create(engine)
    _seed_user(engine, "admin-1", "admin")
    _seed_model(engine, "m-1")
    _seed_user_setting(engine, "admin-1", model_id="m-1")
    cfg = _config(engine)
    command.stamp(cfg, PARENT)
    command.upgrade(cfg, REVISION)
    assert _version(engine) == REVISION
    assert _platform_row(engine) == [(DEFAULT_ID, "m-1")]


def test_existing_incompatible_table_is_rejected(migration_db):
    engine, _ = migration_db
    _create_base_tables(engine)
    with engine.begin() as connection:
        connection.execute(text(
            f"CREATE TABLE {MODEL_SETTINGS} (id VARCHAR NOT NULL PRIMARY KEY,"
            " unreviewed_column TEXT)"))
    cfg = _config(engine)
    command.stamp(cfg, PARENT)
    with pytest.raises(RuntimeError, match="incompatible columns"):
        command.upgrade(cfg, REVISION)
    assert _version(engine) == PARENT


def test_upgrade_without_users_table_skips_everything(migration_db):
    """合成测试库没有 users 表：跳过全部 DDL 与回填，迁移本身仍成功。"""
    engine, _ = migration_db
    cfg = _config(engine)
    command.stamp(cfg, PARENT)
    command.upgrade(cfg, REVISION)
    assert _version(engine) == REVISION
    assert MODEL_SETTINGS not in _tables(engine)


# ---------------------------------------------------------------------------
# 旧来源停放：无设置行 owner 的、从未提交的非显式 pending/failed/processing
# ---------------------------------------------------------------------------

def test_upgrade_parks_only_never_submitted_sources_of_owners_without_settings(
    migration_db,
):
    engine, _ = migration_db
    cfg = _legacy_upgraded(engine)
    _seed_user(engine, "never-set", "admin")     # 从未持久化设置
    _seed_user(engine, "has-set", "admin")       # 有设置行（开关关闭）
    _seed_model(engine, "m-1")
    _seed_user_setting(engine, "has-set", enabled=False, model_id="m-1")

    # --- 命中：无设置行、非显式、从未提交、pending / failed / processing ---
    _seed_source(engine, "s-pending", "never-set")
    _seed_source(
        engine, "s-failed", "never-set", status="failed", error="hindsight 不可达",
        attempt=3, next_attempt_at=datetime(2026, 12, 1))
    # processing 只是已认领、尚未落 operation_id：租约过期后会被重新派发
    _seed_source(
        engine, "s-processing", "never-set", status="processing",
        lease_token="worker-token", attempt=2)
    # --- 不命中：各有一样不满足 ---
    _seed_source(engine, "s-explicit", "never-set", explicit=True)
    _seed_source(engine, "s-processing-explicit", "never-set", status="processing",
                 explicit=True, lease_token="worker-token")
    _seed_source(engine, "s-submitted", "never-set", operation_id="op-1")
    _seed_source(engine, "s-processing-submitted", "never-set", status="processing",
                 operation_id="op-2", lease_token="worker-token")
    _seed_source(engine, "s-has-document", "never-set", document_id="s-has-document")
    _seed_source(engine, "s-processing-document", "never-set", status="processing",
                 document_id="s-processing-document", lease_token="worker-token")
    _seed_source(engine, "s-synced", "never-set", status="synced")
    _seed_source(engine, "s-forgetting", "never-set", status="forgetting")
    _seed_source(engine, "s-dead", "never-set", status="dead", error="真实错误")
    _seed_source(engine, "s-owned-pending", "has-set")
    _seed_source(engine, "s-owned-failed", "has-set", status="failed", error="x")
    _seed_source(engine, "s-owned-processing", "has-set", status="processing",
                 lease_token="worker-token")
    before = {name: _source(engine, name) for name in (
        "s-explicit", "s-processing-explicit", "s-submitted", "s-processing-submitted",
        "s-has-document", "s-processing-document", "s-synced", "s-forgetting",
        "s-dead", "s-owned-pending", "s-owned-failed", "s-owned-processing")}
    command.upgrade(cfg, REVISION)

    assert _source(engine, "s-pending") == {
        "status": "dead", "error": PARKED_MARKER, "content": "过去的会话正文",
        "attempt": 0, "next_attempt_at": None, "lease_token": None,
        "lease_expires_at": None, "dispatch_id": "dispatch-token",
    }
    failed = _source(engine, "s-failed")
    assert (failed["status"], failed["error"]) == ("dead", PARKED_MARKER)
    # 正文与失败计数保留，退避时间被清掉；行不删除
    assert failed["content"] == "过去的会话正文" and failed["attempt"] == 3
    assert failed["next_attempt_at"] is None
    processing = _source(engine, "s-processing")
    assert (processing["status"], processing["error"]) == ("dead", PARKED_MARKER)
    assert processing["content"] == "过去的会话正文"
    assert processing["lease_token"] is None and processing["lease_expires_at"] is None
    for name, snapshot in before.items():
        assert _source(engine, name) == snapshot, name

    # CAS 栅栏：停放后，仍持旧租约的在途 worker 的条件转移落空（0 行），
    # 不会把行改回 processing 并继续提交。
    with engine.begin() as connection:
        result = connection.execute(text(
            "UPDATE super_assistant_memory_sources SET operation_id = 'late-op' "
            "WHERE id = 's-processing' AND status = 'processing'"
            " AND lease_token = 'worker-token'"))
    assert result.rowcount == 0
    assert _source(engine, "s-processing")["status"] == "dead"


def test_downgrade_restores_only_still_parked_sources(migration_db):
    engine, _ = migration_db
    cfg = _legacy_upgraded(engine)
    _seed_user(engine, "never-set", "admin")
    _seed_user(engine, "has-set", "admin")
    _seed_model(engine, "m-1")
    _seed_user_setting(engine, "has-set", model_id="m-1")
    for name in ("s-still-parked", "s-retried-ok", "s-retried-exhausted"):
        _seed_source(engine, name, "never-set")
    _seed_source(engine, "s-real-dead", "has-set", status="dead", error="真实错误")
    command.upgrade(cfg, REVISION)
    assert all(_source(engine, name)["error"] == PARKED_MARKER for name in (
        "s-still-parked", "s-retried-ok", "s-retried-exhausted"))

    # 升级后用户逐条处理：一条重试成功、一条重试耗尽（error 已是真实文案）、
    # 一条原样未动。
    with engine.begin() as connection:
        connection.execute(_sources.update().where(
            _sources.c.id == "s-retried-ok",
        ).values(status="synced", error=None))
        connection.execute(_sources.update().where(
            _sources.c.id == "s-retried-exhausted",
        ).values(error="retain operation 终态失败"))
    command.downgrade(cfg, PARENT)

    assert _version(engine) == PARENT
    assert MODEL_SETTINGS not in _tables(engine)
    still_parked = _source(engine, "s-still-parked")
    assert still_parked["status"] == "pending" and still_parked["error"] is None
    assert _source(engine, "s-retried-ok")["status"] == "synced"
    exhausted = _source(engine, "s-retried-exhausted")
    assert (exhausted["status"], exhausted["error"]) == (
        "dead", "retain operation 终态失败")
    real_dead = _source(engine, "s-real-dead")
    assert (real_dead["status"], real_dead["error"]) == ("dead", "真实错误")
    # 旧设置行未被迁移改动
    assert _legacy_settings(engine) == [("has-set", True, "m-1")]


def test_downgrade_drops_the_platform_model_but_keeps_legacy_settings(migration_db):
    """回滚策略：旧代码读的每用户设置原样保留；平台模型的新选择随表丢弃。"""
    engine, _ = migration_db
    cfg = _legacy_upgraded(engine)
    _seed_user(engine, "admin-1", "admin")
    _seed_model(engine, "m-1")
    _seed_model(engine, "m-2")
    _seed_user_setting(engine, "admin-1", model_id="m-1")
    command.upgrade(cfg, REVISION)
    with engine.begin() as connection:
        connection.execute(_singleton.update().values(model_config_id="m-2"))
    command.downgrade(cfg, PARENT)

    assert _version(engine) == PARENT
    assert MODEL_SETTINGS not in _tables(engine)
    assert _legacy_settings(engine) == [("admin-1", True, "m-1")]
    command.upgrade(cfg, REVISION)
    assert _platform_row(engine) == [(DEFAULT_ID, "m-1")]


def test_deleting_the_selected_model_clears_the_platform_model(migration_db):
    """外键 ON DELETE SET NULL：所选模型配置被删除后回到未配置，不留下悬空引用。

    旧设置行的 ``model_config_id`` 由 0144 的同款外键置空；0157 不改变它。
    """
    engine, _ = migration_db
    cfg = _legacy_upgraded(engine)
    _seed_user(engine, "admin-1", "admin")
    _seed_model(engine, "m-1")
    _seed_user_setting(engine, "admin-1", model_id="m-1")
    command.upgrade(cfg, REVISION)
    assert _platform_row(engine) == [(DEFAULT_ID, "m-1")]

    with engine.begin() as connection:
        connection.execute(_models.delete().where(_models.c.id == "m-1"))

    assert _platform_row(engine) == [(DEFAULT_ID, None)]
    assert _legacy_settings(engine) == [("admin-1", True, None)]


def test_full_chain_head_round_trip(migration_db):
    """全新库 upgrade head → 降到 0156 → 再升回 head，单例表随迁移出现与消失。"""
    engine, _ = migration_db
    cfg = _config(engine)
    command.upgrade(cfg, "head")
    assert _version(engine) == LATEST_HEAD
    assert _columns(engine, MODEL_SETTINGS) == {
        "id", "model_config_id", "created_at", "updated_at"}
    assert _platform_row(engine) == [(DEFAULT_ID, None)]
    command.downgrade(cfg, PARENT)
    assert MODEL_SETTINGS not in _tables(engine)
    command.upgrade(cfg, "head")
    assert _version(engine) == LATEST_HEAD
    assert _columns(engine, MODEL_SETTINGS) == {
        "id", "model_config_id", "created_at", "updated_at"}
    assert _platform_row(engine) == [(DEFAULT_ID, None)]


def test_concurrent_first_writers_converge_when_the_singleton_row_is_missing(migration_db):
    """行缺失时的并发首写：由主键约束仲裁，败者改读胜者的行继续更新，双方
    都成功，表中始终只有一行。

    SQLite 是单写者：并发写表现为 ``database is locked`` 而非主键冲突，生产
    与本用例的目标方言是 PostgreSQL，故 SQLite 参数跳过。
    """
    engine, dialect = migration_db
    if dialect != "postgresql":
        pytest.skip("concurrent first write needs PostgreSQL's row-level locking")
    from sqlalchemy.orm import Session

    from app.super_assistant import memory_router

    _create_base_tables(engine)
    SuperAssistantMemoryModelSetting.__table__.create(engine)
    for name in ("m-a", "m-b"):
        _seed_model(engine, name)
    barrier = threading.Barrier(2)
    outcomes: dict[str, object] = {}

    def writer(name: str) -> None:
        try:
            with Session(engine) as session:
                barrier.wait(timeout=30)
                setting = memory_router._get_or_create(
                    session, SuperAssistantMemoryModelSetting, DEFAULT_ID)
                setting.model_config_id = name
                session.commit()
            outcomes[name] = "ok"
        except Exception as exc:  # noqa: BLE001 — 断言在主线程汇总
            outcomes[name] = exc

    threads = [threading.Thread(target=writer, args=(name,)) for name in ("m-a", "m-b")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)

    assert outcomes == {"m-a": "ok", "m-b": "ok"}
    assert [row[0] for row in _platform_row(engine)] == [DEFAULT_ID]
    assert _platform_row(engine)[0][1] in {"m-a", "m-b"}


def test_blocked_first_writer_converges_after_the_winner_commits(migration_db):
    """确定性复现冲突分支：胜者已插入未提交时，败者的 INSERT 被唯一索引挡住；
    胜者提交后败者收到主键冲突，在 SAVEPOINT 回滚后改读胜者的行，会话仍可用。
    """
    engine, dialect = migration_db
    if dialect != "postgresql":
        pytest.skip("blocked first write needs PostgreSQL's row-level locking")
    from sqlalchemy.orm import Session

    from app.super_assistant import memory_router

    _create_base_tables(engine)
    SuperAssistantMemoryModelSetting.__table__.create(engine)
    violations: list[str] = []
    event.listen(engine, "handle_error", lambda context: violations.append(
        type(context.original_exception).__name__))

    winner = Session(engine)
    loser = Session(engine)
    try:
        assert winner.get(SuperAssistantMemoryModelSetting, DEFAULT_ID) is None
        winner.add(SuperAssistantMemoryModelSetting(id=DEFAULT_ID))
        with winner.begin_nested():
            winner.flush()  # 行已插入但未提交：唯一索引已被占用

        # READ COMMITTED 下败者读不到未提交的行，于是走 INSERT 并被行锁挡住
        assert loser.get(SuperAssistantMemoryModelSetting, DEFAULT_ID) is None
        converged: dict[str, object] = {}

        def attempt() -> None:
            try:
                converged["setting"] = memory_router._get_or_create(
                    loser, SuperAssistantMemoryModelSetting, DEFAULT_ID)
            except Exception as exc:  # noqa: BLE001 — 断言在主线程汇总
                converged["error"] = exc

        thread = threading.Thread(target=attempt, daemon=True)
        thread.start()
        thread.join(timeout=1.5)
        assert thread.is_alive(), "败者的首写应被胜者的未提交行挡住"
        assert violations == []

        winner.commit()  # 胜者落定
        thread.join(timeout=60)
        assert not thread.is_alive() and "error" not in converged
        assert violations == ["UniqueViolation"]
        setting = converged["setting"]
        assert sa.inspect(setting).persistent and setting.id == DEFAULT_ID
        # 败者的会话在收敛后照常可用：在胜者的行上继续更新
        setting.model_config_id = None
        loser.commit()
    finally:
        loser.close()
        winner.close()
    assert _platform_row(engine) == [(DEFAULT_ID, None)]
