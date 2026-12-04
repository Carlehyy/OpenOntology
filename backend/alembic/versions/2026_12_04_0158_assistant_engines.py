"""Pin assistant execution engines to conversations and runs."""

import sqlalchemy as sa
from alembic import op

revision = "0158_assistant_engines"
down_revision = "0157_memory_model_setting"
branch_labels = None
depends_on = None

_CONVERSATIONS = "super_assistant_conversations"
_RUNS = "super_assistant_execution_runs"


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    # Historical revisions 0003 and 0111 create tables from app metadata on fresh installs.
    for table, columns in (
        (_CONVERSATIONS, (
            sa.Column("execution_engine", sa.String(32), nullable=False, server_default="builtin"),
            sa.Column("execution_ontology_id", sa.String(64), nullable=True),
        )),
        (_RUNS, (
            sa.Column("execution_engine", sa.String(32), nullable=False, server_default="builtin"),
            sa.Column("engine_config_revision", sa.String(64), nullable=True),
            # No foreign key on purpose: a Run's audit outlives its model entry.
            sa.Column("engine_model_config_id", sa.String(), nullable=True),
            sa.Column("engine_started_at", sa.DateTime(), nullable=True),
            sa.Column("engine_access_hash", sa.String(64), nullable=True),
            sa.Column("engine_text", sa.Text(), nullable=True),
            sa.Column("engine_text_seq", sa.Integer(), nullable=True),
        )),
    ):
        existing = {item["name"] for item in inspector.get_columns(table)}
        for column in columns:
            if column.name not in existing:
                op.add_column(table, column)


def downgrade() -> None:
    for column in ("engine_text_seq", "engine_text", "engine_access_hash", "engine_started_at", "engine_model_config_id", "engine_config_revision", "execution_engine"):
        op.drop_column(_RUNS, column)
    op.drop_column(_CONVERSATIONS, "execution_ontology_id")
    op.drop_column(_CONVERSATIONS, "execution_engine")
