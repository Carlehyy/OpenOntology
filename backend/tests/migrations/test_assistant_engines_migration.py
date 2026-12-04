"""0158 keeps existing assistant conversations and runs on the built-in engine."""
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect, text

from tests.migrations.latest_head import LATEST_HEAD

BACKEND = Path(__file__).resolve().parents[2]
PARENT = "0157_memory_model_setting"
REVISION = "0158_assistant_engines"
CONVERSATIONS = "super_assistant_conversations"
RUNS = "super_assistant_execution_runs"


def _config(url: str) -> Config:
    cfg = Config(str(BACKEND / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND / "alembic"))
    cfg.set_main_option("sqlalchemy.url", url)
    return cfg


def _shape(engine, table: str) -> list[tuple]:
    return [(column["name"], str(column["type"]), column["nullable"]) for column in inspect(engine).get_columns(table)]


def test_upgrade_preserves_existing_conversations_and_runs(tmp_path):
    url = f"sqlite:///{tmp_path / 'assistant-engines.db'}"
    cfg = _config(url)
    scripts = ScriptDirectory.from_config(cfg)
    assert scripts.get_heads() == [LATEST_HEAD]
    assert scripts.get_revision(REVISION).down_revision == PARENT
    assert REVISION in {item.revision for item in scripts.walk_revisions()}

    engine = create_engine(url)
    try:
        # Freeze the old shape: current ORM metadata already includes the new columns.
        with engine.begin() as conn:
            conn.execute(text(f"CREATE TABLE {CONVERSATIONS} (id VARCHAR PRIMARY KEY, title VARCHAR NOT NULL)"))
            conn.execute(text(f"CREATE TABLE {RUNS} (id VARCHAR PRIMARY KEY, conversation_id VARCHAR NOT NULL,"
                              f" goal TEXT NOT NULL, FOREIGN KEY (conversation_id) REFERENCES {CONVERSATIONS}(id))"))
            conn.execute(text(f"INSERT INTO {CONVERSATIONS} VALUES ('c1', 'legacy conversation')"))
            conn.execute(text(f"INSERT INTO {RUNS} VALUES ('r1', 'c1', 'legacy request')"))

        command.stamp(cfg, PARENT)
        command.upgrade(cfg, REVISION)
        with engine.begin() as conn:
            assert conn.execute(text(f"SELECT title, execution_engine, execution_ontology_id FROM {CONVERSATIONS}"))\
                .one() == ("legacy conversation", "builtin", None)
            assert conn.execute(text(f"SELECT conversation_id, goal, execution_engine, engine_config_revision,"
                                     f" engine_model_config_id, engine_started_at, engine_access_hash, engine_text,"
                                     f" engine_text_seq FROM {RUNS}"))\
                .one() == ("c1", "legacy request", "builtin", None, None, None, None, None, None)
            conn.execute(text(f"UPDATE {CONVERSATIONS} SET execution_engine='dsh', execution_ontology_id='ontology-1'"))
            conn.execute(text(f"UPDATE {RUNS} SET execution_engine='dsh', engine_config_revision='{'a' * 64}',"
                              f" engine_model_config_id='model-1', engine_text='answer'"))

        # Historical fresh installs may already have the columns; reapplying must not rewrite them.
        command.stamp(cfg, PARENT)
        command.upgrade(cfg, REVISION)
        with engine.connect() as conn:
            assert conn.execute(text(f"SELECT execution_engine, execution_ontology_id FROM {CONVERSATIONS}"))\
                .one() == ("dsh", "ontology-1")
            assert conn.execute(text(f"SELECT execution_engine, engine_config_revision, engine_model_config_id,"
                                     f" engine_text FROM {RUNS}")).one() == ("dsh", "a" * 64, "model-1", "answer")

        command.downgrade(cfg, PARENT)
        inspector = inspect(engine)
        assert {column["name"] for column in inspector.get_columns(CONVERSATIONS)} == {"id", "title"}
        assert {column["name"] for column in inspector.get_columns(RUNS)} == {"id", "conversation_id", "goal"}
        with engine.connect() as conn:
            assert conn.execute(text(f"SELECT id, title FROM {CONVERSATIONS}")).one() == ("c1", "legacy conversation")
            assert conn.execute(text(f"SELECT id, conversation_id, goal FROM {RUNS}"))\
                .one() == ("r1", "c1", "legacy request")
    finally:
        engine.dispose()


def test_upgrade_is_a_no_op_when_earlier_revisions_built_the_tables_from_current_metadata(tmp_path):
    """Revisions 0003 and 0111 create these tables from app metadata, so a fresh
    install reaches 0158 with every column already present."""
    from app.model_registry import import_all_models
    from app.shared.database import Base

    import_all_models()
    url = f"sqlite:///{tmp_path / 'fresh-install.db'}"
    cfg = _config(url)
    engine = create_engine(url)
    try:
        for table in (CONVERSATIONS, RUNS):
            Base.metadata.tables[table].create(bind=engine)
        before = {table: _shape(engine, table) for table in (CONVERSATIONS, RUNS)}
        assert "engine_model_config_id" in {name for name, _, _ in before[RUNS]}

        command.stamp(cfg, PARENT)
        command.upgrade(cfg, REVISION)
        assert {table: _shape(engine, table) for table in (CONVERSATIONS, RUNS)} == before
    finally:
        engine.dispose()
