"""Model Management entries and row surgery shared by the DSH engine tests.

Reserved TLDs and throwaway secrets only: nothing here can reach a real
engine, and no credential of any deployment is read.
"""
from __future__ import annotations

import uuid
from contextlib import contextmanager

from pydantic import SecretStr

from app.model_configs.models import ModelConfig
from app.shared.encryption import encrypt
from app.super_assistant.engines import DSH_SDK_PROFILE, DshConfig, DshRuntime

# The deployment half of the engine, as a ready POSIX host with the pinned SDK reads it.
RUNTIME = DshRuntime(sdk=DSH_SDK_PROFILE, mcp_origin="https://platform.invalid")
UNIT_KEY = "unit-test-secret"
# The live profile a Run activates from an unmodified entry below.
UNIT_PROFILE = DshConfig(
    base_url="https://model.invalid/v1", model="unit-model",
    mcp_origin=RUNTIME.mcp_origin, api_key=SecretStr(UNIT_KEY),
)


def model_config(db, owner_id: str, **overrides) -> ModelConfig:
    """An eligible Model Management entry: an explicit address, model and key."""
    values = {
        "id": str(uuid.uuid4()), "name": f"dsh-{uuid.uuid4().hex[:8]}", "config_type": "llm",
        "provider": "openai", "api_base": "https://model.invalid/v1", "models": ["unit-model"],
        "api_key_encrypted": encrypt(UNIT_KEY), "enabled": True, "created_by": owner_id,
    }
    config = ModelConfig(**{**values, **overrides})
    db.add(config)
    db.commit()
    return config


@contextmanager
def overwritten(db, model, identity, **changes):
    """Temporarily overwrite columns of one row; restore them afterwards."""

    def write(values):
        db.expire_all()
        row = db.get(model, identity)
        for name, value in values.items():
            setattr(row, name, value)
        db.commit()

    db.expire_all()
    saved = {name: getattr(db.get(model, identity), name) for name in changes}
    write(changes)
    try:
        yield
    finally:
        write(saved)
