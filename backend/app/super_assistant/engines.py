"""Server-owned execution engine selection and run-scoped ontology access.

An external engine is split in two. The deployment contributes the runtime
(the pinned SDK and the MCP origin); every conversation contributes its model
through an ordinary Model Management entry. Nothing about the model is read
from the environment, a default or another row, and its credential is
decrypted only in the moment a Run is activated.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from importlib.metadata import PackageNotFoundError, version
from typing import Literal, Protocol
from urllib.parse import urlsplit

from fastapi import HTTPException
from pydantic import SecretStr
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.auth.models import User
from app.auth.permissions import user_has_menu_access
from app.model_configs.models import ModelConfig
from app.model_configs.selector import llm_call_kwargs
from app.shared.config import settings
from app.super_assistant.kernel.contracts import TERMINAL_RUN_STATUSES, ContractError
from app.super_assistant.kernel.models import ExecutionRun
from app.super_assistant.models import SuperAssistantConversation
from app.super_assistant.ontology_tools import FacadeError, authorize_external_read

logger = logging.getLogger(__name__)

BUILTIN = "builtin"
DSH = "dsh"
# Fixed origin of the ontology API on the production Compose network.
DSH_COMPOSE_MCP_HOST = "backend:8000"
DSH_COMPOSE_MCP_ORIGIN = f"http://{DSH_COMPOSE_MCP_HOST}"
_DSH_SDK_VERSION = "0.2.3a3"
# Identifies the composed read-only profile of every DSH Run: the pinned SDK
# version together with the worker's composition (see dsh_worker.py).
DSH_SDK_PROFILE = f"dsh-{_DSH_SDK_VERSION}-readonly-v1"
# Model Management providers that speak the OpenAI Chat Completions protocol.
DSH_COMPATIBLE_PROVIDERS = ("openai", "compatible")
# Keep in sync with the request limits of dsh_worker.py (_MODEL_ID, _validated_url).
_MODEL_ID = re.compile(r"[A-Za-z0-9._:/-]{1,128}\Z")
_MAX_URL_CHARS = 2048
_MAX_KEY_CHARS = 4096
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1"})


@dataclass(frozen=True, slots=True)
class EngineRequest:
    run_id: str
    goal: str
    history: tuple[dict[str, str], ...]
    ontology_id: str
    run_token: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class EngineEvent:
    kind: Literal["delta", "result"]
    text: str


class EngineHandle(Protocol):
    async def next_event(self) -> EngineEvent | None: ...
    async def stop(self) -> bool: ...


class EngineAdapter(Protocol):
    async def start(self, request: EngineRequest) -> EngineHandle: ...


@dataclass(frozen=True, slots=True)
class DshRuntime:
    """The deployment's model-free half of the engine."""

    sdk: str
    mcp_origin: str


@dataclass(frozen=True, slots=True)
class DshConfig:
    """The live profile of one Run: its model's address and the decrypted key."""

    base_url: str
    model: str
    mcp_origin: str
    api_key: SecretStr


def _valid_url(value: str, *, origin_only: bool) -> bool:
    """Apply the worker's URL rules, including the fixed Compose MCP origin."""
    if origin_only and value in {DSH_COMPOSE_MCP_ORIGIN, f"{DSH_COMPOSE_MCP_ORIGIN}/"}:
        return True
    if (not value or len(value) > _MAX_URL_CHARS or not value.isascii()
            or any(char.isspace() or ord(char) < 32 or ord(char) == 0x7F or char == "\\" for char in value)):
        return False
    try:
        parts = urlsplit(value)
        if not parts.hostname or parts.username is not None or parts.query or parts.fragment or parts.port == 0:
            return False
    except ValueError:
        return False
    if origin_only and parts.path not in {"", "/"}:
        return False
    if parts.scheme == "https":
        return True
    # Loopback HTTP to a model provider is a development convenience only.
    return (
        parts.scheme == "http"
        and parts.hostname in _LOOPBACK_HOSTS
        and (origin_only or settings.environment != "production")
    )


def dsh_runtime() -> DshRuntime | None:
    """The deployed engine runtime, or ``None`` while it is unavailable.

    Readiness is a deployment fact (the pinned SDK packages and a valid MCP
    origin) and never depends on whether any model is configured.
    """
    origin = settings.super_assistant_dsh_mcp_origin.strip()
    if os.name != "posix" or not _valid_url(origin, origin_only=True):
        return None
    try:
        if any(version(package) != _DSH_SDK_VERSION for package in (
            "deepseek-harness-sdk", "deepseek-harness-runtime-bin",
        )):
            return None
    except PackageNotFoundError:
        return None
    return DshRuntime(DSH_SDK_PROFILE, origin.rstrip("/"))


def _address(config: ModelConfig) -> str:
    """The base URL exactly as the engine is given it."""
    return (config.api_base or "").rstrip("/")


def _dsh_compatible(config: ModelConfig) -> bool:
    """Whether the engine can drive this entry exactly as it is saved.

    Every fact has to be explicit on the row: the engine never borrows an
    address, a model name or a credential from a default or the environment.
    """
    models = config.models if isinstance(config.models, list) else []
    return (
        config.config_type == "llm"
        and bool(config.enabled)
        and config.provider in DSH_COMPATIBLE_PROVIDERS
        and bool(config.api_key_encrypted)
        and _valid_url(config.api_base or "", origin_only=False)
        and bool(models) and isinstance(models[0], str) and _MODEL_ID.fullmatch(models[0]) is not None
    )


def compatible_dsh_model(db: Session, model_config_id: str | None) -> ModelConfig | None:
    """The exactly named entry when the engine can drive it, else ``None``.

    An exact primary-key lookup: a missing, disabled or incompatible id never
    resolves to another row. Metadata only; the credential stays encrypted.
    """
    if not model_config_id:
        return None
    config = db.scalar(
        select(ModelConfig).where(ModelConfig.id == model_config_id).execution_options(populate_existing=True)
    )
    return config if config is not None and _dsh_compatible(config) else None


def compatible_dsh_model_ids(db: Session) -> list[str]:
    """Every entry a DSH conversation may bind, most recently edited first."""
    rows = db.scalars(select(ModelConfig).where(
        ModelConfig.config_type == "llm", ModelConfig.enabled.is_(True),
        ModelConfig.provider.in_(DSH_COMPATIBLE_PROVIDERS),
    ).order_by(ModelConfig.updated_at.desc(), ModelConfig.id)).all()
    return [row.id for row in rows if _dsh_compatible(row)]


def dsh_model_revision(runtime: DshRuntime, config: ModelConfig) -> str:
    """The revision a Run freezes for one eligible entry.

    The digest covers everything that decides where the engine talks and as
    what: the entry, its protocol, address and model, and the deployment's SDK
    profile and MCP origin. The credential is left out on purpose, so rotating
    it does not retarget a queued Run.
    """
    digest = {
        "model_config_id": config.id,
        "provider": config.provider,
        "api_base": _address(config),
        "model": config.models[0],
        "sdk": runtime.sdk,
        "mcp_origin": runtime.mcp_origin,
    }
    return hashlib.sha256(json.dumps(digest, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def bound_dsh_model(db: Session, run: ExecutionRun, runtime: DshRuntime) -> ModelConfig | None:
    """The entry a Run was admitted with, while that Run may still use it.

    ``None`` once the entry is missing, disabled, retargeted or otherwise no
    longer the eligible configuration whose revision the Run froze. Metadata
    only: this runs on every poll and MCP request and never decrypts.
    """
    config = compatible_dsh_model(db, run.engine_model_config_id)
    if config is None or dsh_model_revision(runtime, config) != run.engine_config_revision:
        return None
    return config


def activate_dsh_model(runtime: DshRuntime, config: ModelConfig) -> DshConfig:
    """Resolve the live profile of an eligible entry for the Run being claimed.

    The only place a DSH credential is decrypted, through the canonical Model
    Management helper. A key rotated while the Run was queued is therefore the
    one this Run uses, as long as the entry still has the frozen revision.
    """
    try:
        api_key = (llm_call_kwargs(config) or {}).get("api_key") or ""
    except Exception as exc:
        # The helper's error text names the entry; only the class may travel on.
        logger.warning("DSH model %s has no readable credential (%s)", config.id, type(exc).__name__)
        raise ContractError("dsh_model_unavailable") from None
    if (not api_key or len(api_key) > _MAX_KEY_CHARS
            or any(ord(char) < 0x20 or ord(char) == 0x7F for char in api_key)):
        raise ContractError("dsh_model_unavailable")
    return DshConfig(_address(config), config.models[0], runtime.mcp_origin, SecretStr(api_key))


def list_engines(db: Session) -> list[dict]:
    engines = [{"key": BUILTIN, "label": "内置引擎", "requires_ontology": False}]
    runtime = dsh_runtime()
    if runtime is not None:
        # Advertised as soon as the deployment can run it, with or without models.
        engines.append({
            "key": DSH, "label": "DeepSeek Harness (DSH)", "requires_ontology": True,
            "compatible_model_config_ids": compatible_dsh_model_ids(db),
        })
    return engines


def validate_conversation_engine(
    db: Session, user: User, engine: str, ontology_id: str | None, model_config_id: str | None,
) -> None:
    if engine == BUILTIN:
        if ontology_id is not None:
            raise HTTPException(422, detail="execution_ontology_requires_external_engine")
        return
    if engine != DSH:
        raise HTTPException(422, detail="unknown_execution_engine")
    if not ontology_id or not model_config_id:
        raise HTTPException(422, detail="dsh_requires_ontology_and_model")
    if dsh_runtime() is None:
        raise HTTPException(503, detail="engine_unavailable")
    if compatible_dsh_model(db, model_config_id) is None:
        raise HTTPException(422, detail="dsh_model_unavailable")
    try:
        authorize_external_read(db, user, ontology_id)
    except FacadeError as exc:
        detail = exc.detail() if exc.status < 500 else {"code": "ontology_unavailable"}
        raise HTTPException(exc.status, detail=detail) from exc


def rebind_engine_model(db: Session, conversation: SuperAssistantConversation, model_config_id: str | None) -> None:
    """Point an external conversation at another Model Management entry.

    Serialized with Run admission on the same row lock: while an unfinished Run
    exists, the conversation keeps the model that Run was admitted with.
    """
    if not model_config_id:
        raise HTTPException(422, detail="dsh_requires_model")
    db.scalar(select(SuperAssistantConversation.id).where(
        SuperAssistantConversation.id == conversation.id,
    ).with_for_update(key_share=True))
    if has_unfinished_run(db, conversation.id):
        raise HTTPException(409, detail="engine_run_in_progress")
    if compatible_dsh_model(db, model_config_id) is None:
        raise HTTPException(422, detail="dsh_model_unavailable")


def has_unfinished_run(db: Session, conversation_id: str) -> bool:
    """Whether a non-terminal Run still holds the conversation's single Run slot."""
    return db.scalar(select(ExecutionRun.id).where(
        ExecutionRun.conversation_id == conversation_id,
        ExecutionRun.status.not_in(TERMINAL_RUN_STATUSES),
    ).limit(1)) is not None


def require_builtin_chat(conversation: SuperAssistantConversation) -> None:
    if conversation.execution_engine != BUILTIN:
        raise HTTPException(409, detail="conversation_requires_runs")


def lock_deletable_conversation(db: Session, conversation: SuperAssistantConversation) -> None:
    if conversation.execution_engine != DSH:
        return
    # Serialize deletion with admitting a new Run.
    db.scalar(select(SuperAssistantConversation.id).where(
        SuperAssistantConversation.id == conversation.id,
    ).with_for_update())
    if has_unfinished_run(db, conversation.id):
        raise HTTPException(409, detail="engine_run_in_progress")


def read_scope(db: Session, user: User | None, ontology_id: str) -> str | None:
    if user is None or not user.is_active or not user_has_menu_access(db, user, "super_assistant"):
        return None
    try:
        release_id, fingerprint = authorize_external_read(db, user, ontology_id)
    except FacadeError:
        return None
    return json.dumps([release_id, fingerprint, user.role], separators=(",", ":"))


def token_hash(run_id: str, epoch: int, token: str) -> str:
    return hashlib.sha256(f"{run_id}:{epoch}:{token}".encode()).hexdigest()


def authorize_run_query(db: Session, run_id: str, token: str, ontology_id: str) -> User | None:
    """The transport rechecks the canonical ontology guards after authenticating the Run."""
    runtime = dsh_runtime()
    if runtime is None:
        return None
    now = datetime.now(timezone.utc)
    run = db.scalar(select(ExecutionRun).join(SuperAssistantConversation).where(
        ExecutionRun.id == run_id,
        ExecutionRun.execution_engine == DSH,
        ExecutionRun.engine_started_at.is_not(None),
        ExecutionRun.ontology_id == ontology_id,
        ExecutionRun.status == "active",
        ExecutionRun.lease_owner.is_not(None),
        ExecutionRun.lease_expires_at > now,
        ExecutionRun.deadline > now,
        SuperAssistantConversation.owner_id == ExecutionRun.owner_id,
        SuperAssistantConversation.execution_engine == DSH,
        SuperAssistantConversation.execution_ontology_id == ontology_id,
    ))
    if run is None or not run.engine_access_hash or not hmac.compare_digest(
        run.engine_access_hash, token_hash(run.id, run.lease_epoch, token),
    ):
        return None
    # The model binding is frozen per Run: it is rechecked after the credential.
    if bound_dsh_model(db, run, runtime) is None:
        return None
    user = db.get(User, run.owner_id)
    scope = read_scope(db, user, ontology_id)
    return user if scope is not None and scope == run.permission_snapshot_ref else None
