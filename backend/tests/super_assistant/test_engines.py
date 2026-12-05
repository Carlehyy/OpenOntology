"""Model binding of the DSH execution engine (``app.super_assistant.engines``).

Deployment readiness, which Model Management entries a conversation may bind,
the revision a Run freezes, and the single step that decrypts a credential.
No subprocess and no network: every address is a reserved TLD and every key is
a throwaway. The kernel-owned lifecycle around these rules is covered by
``kernel/test_external_engine.py``.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import uuid
from datetime import datetime, timezone
from importlib.metadata import PackageNotFoundError
from types import SimpleNamespace

import pytest

from app.model_configs.models import ModelConfig
from app.services import encryption_service
from app.shared.encryption import encrypt
from app.super_assistant import dsh_worker, engines
from app.super_assistant.dsh_adapter import _DshProcess
from app.super_assistant.engines import (
    EngineEvent,
    DSH_SDK_PROFILE,
    DshRuntime,
    activate_dsh_model,
    bound_dsh_model,
    compatible_dsh_model,
    dsh_model_revision,
    dsh_runtime,
)
from app.super_assistant.kernel.contracts import ContractError
from app.super_assistant.kernel.models import ExecutionRun
from tests.conftest import TestSession
from tests.super_assistant.dsh_models import RUNTIME, UNIT_KEY, UNIT_PROFILE, model_config, overwritten

PREFIX = "/api/v2/super-assistant"


@pytest.fixture
def deployment(monkeypatch):
    """Replace the two inputs of ``dsh_runtime()``: settings and installed packages."""
    stub = SimpleNamespace(
        settings=SimpleNamespace(super_assistant_dsh_mcp_origin="https://platform.invalid/", environment="test"),
        versions={"deepseek-harness-sdk": "0.2.3a3", "deepseek-harness-runtime-bin": "0.2.3a3"},
    )

    def version(name):
        if name not in stub.versions:
            raise PackageNotFoundError(name)
        return stub.versions[name]

    monkeypatch.setattr(engines, "settings", stub.settings)
    monkeypatch.setattr(engines, "version", version)
    return stub


# ------------------------------------------------- deployment readiness


def test_runtime_readiness_needs_the_pinned_sdk_and_a_valid_mcp_origin(deployment):
    assert dsh_runtime() == RUNTIME
    for origin in (
        "", "platform.invalid", "https://platform.invalid/api", "http://platform.invalid",
        "https://user:pw@platform.invalid", "https://platform.invalid?x=1", "https://platform.invalid/#top",
        "https://platform.invalid:0", "https://平台.invalid",
        "http://backend", "http://backend:8001", "http://backend:8000/api",
        "http://user@backend:8000", "http://backend:8000/?x=1",
    ):
        deployment.settings.super_assistant_dsh_mcp_origin = origin
        assert dsh_runtime() is None, origin
    deployment.settings.environment = "production"
    for origin in ("http://127.0.0.1:8000/", "http://backend:8000", "http://backend:8000/"):
        deployment.settings.super_assistant_dsh_mcp_origin = origin
        assert dsh_runtime() == DshRuntime(DSH_SDK_PROFILE, origin.rstrip("/"))


def test_runtime_readiness_needs_both_sdk_packages_at_the_pinned_version(deployment):
    for package in ("deepseek-harness-sdk", "deepseek-harness-runtime-bin"):
        pinned = deployment.versions.pop(package)
        assert dsh_runtime() is None, f"{package} is not installed"
        deployment.versions[package] = "0.0.0"
        assert dsh_runtime() is None, f"{package} is not the pinned build"
        deployment.versions[package] = pinned
    assert dsh_runtime() is not None


def test_runtime_readiness_needs_a_posix_host(deployment, monkeypatch):
    monkeypatch.setattr(engines, "os", SimpleNamespace(name="nt"))
    assert dsh_runtime() is None


# ------------------------------------------------- which entries are eligible


@pytest.mark.parametrize("changes", [
    pytest.param({"config_type": "ocr"}, id="not-an-llm"),
    pytest.param({"enabled": False}, id="disabled"),
    pytest.param({"provider": "anthropic"}, id="other-protocol"),
    pytest.param({"provider": "deepseek"}, id="unlisted-provider"),
    pytest.param({"api_base": ""}, id="no-address"),
    pytest.param({"api_base": None}, id="null-address"),
    pytest.param({"api_base": "model.invalid/v1"}, id="relative-address"),
    pytest.param({"api_base": "http://model.invalid/v1"}, id="plain-http-off-loopback"),
    pytest.param({"api_base": "https://user:pw@model.invalid/v1"}, id="address-carries-credentials"),
    pytest.param({"api_base": "https://model.invalid/v1?api_key=x"}, id="address-carries-query"),
    pytest.param({"api_base": "https://model.invalid/v1 "}, id="address-carries-whitespace"),
    pytest.param({"models": []}, id="no-model"),
    pytest.param({"models": None}, id="null-model"),
    pytest.param({"models": ["has space"]}, id="unroutable-model-id"),
    pytest.param({"models": ["m" * 129]}, id="overlong-model-id"),
    pytest.param({"api_key_encrypted": ""}, id="no-saved-key"),
    pytest.param({"api_key_encrypted": None}, id="null-saved-key"),
])
def test_only_explicit_compatible_entries_are_eligible(db, admin_user, changes):
    assert compatible_dsh_model(db, model_config(db, admin_user.id, **changes).id) is None


@pytest.mark.parametrize("provider", ["openai", "compatible"])
def test_both_openai_protocol_providers_are_eligible(db, admin_user, provider):
    model = model_config(db, admin_user.id, provider=provider)
    assert compatible_dsh_model(db, model.id).id == model.id


def test_loopback_http_to_a_model_is_a_development_convenience_only(db, admin_user, deployment):
    local = model_config(db, admin_user.id, api_base="http://127.0.0.1:8000/v1")
    assert compatible_dsh_model(db, local.id) is not None
    deployment.settings.environment = "production"
    assert compatible_dsh_model(db, local.id) is None


def test_lookup_is_exact_and_never_falls_back_to_another_entry(db, admin_user):
    default = model_config(db, admin_user.id, is_default=True)
    retired = model_config(db, admin_user.id, enabled=False)
    assert compatible_dsh_model(db, default.id).id == default.id
    # Neither the default nor the newest entry stands in for any other id.
    for missing in (retired.id, str(uuid.uuid4()), None, ""):
        assert compatible_dsh_model(db, missing) is None


def test_lookup_reads_the_stored_row_not_a_stale_session_copy(db, admin_user):
    model = model_config(db, admin_user.id)
    assert db.get(ModelConfig, model.id).enabled is True
    with TestSession() as other:
        other.get(ModelConfig, model.id).enabled = False
        other.commit()
    # The first session still holds the enabled copy it loaded a moment ago.
    assert compatible_dsh_model(db, model.id) is None


def test_catalog_advertises_dsh_once_deployed_with_eligible_models_or_none(
    client, db, admin_user, auth_headers, monkeypatch,
):
    url = f"{PREFIX}/execution-engines"
    builtin = {"key": "builtin", "label": "内置引擎", "requires_ontology": False}
    monkeypatch.setattr(engines, "dsh_runtime", lambda: None)
    assert client.get(url, headers=auth_headers).json() == [builtin]

    monkeypatch.setattr(engines, "dsh_runtime", lambda: RUNTIME)
    # Deployed without any usable model: still advertised, with an empty list.
    empty = {"key": "dsh", "label": "DeepSeek Harness (DSH)", "requires_ontology": True,
             "compatible_model_config_ids": []}
    assert client.get(url, headers=auth_headers).json() == [builtin, empty]

    older = model_config(db, admin_user.id, updated_at=datetime(2026, 1, 1, tzinfo=timezone.utc))
    newer = model_config(db, admin_user.id, provider="compatible",
                         updated_at=datetime(2026, 2, 1, tzinfo=timezone.utc))
    for changes in ({"enabled": False}, {"provider": "anthropic"}, {"api_base": ""}, {"api_key_encrypted": ""}):
        model_config(db, admin_user.id, updated_at=datetime(2026, 3, 1, tzinfo=timezone.utc), **changes)
    # Most recently edited first, and nothing the engine could not drive.
    assert client.get(url, headers=auth_headers).json() == [
        builtin, {**empty, "compatible_model_config_ids": [newer.id, older.id]},
    ]


# ------------------------------------------------- parity with the worker


def test_every_address_eligible_here_is_one_the_worker_accepts(deployment):
    limit = "https://model.invalid/" + "a" * (2048 - len("https://model.invalid/"))
    for address in (
        "https://model.invalid/v1", "https://model.invalid", "https://model.invalid:8443/v1/",
        "http://127.0.0.1:8000/v1", "http://[::1]:8000/v1", "https://192.168.0.5:8443/v1", limit,
        "", "http://model.invalid/v1", "http://localhost:8000/v1", "ftp://model.invalid/v1",
        "https://user:pw@model.invalid/v1", "https://model.invalid/v1?x=1", "https://model.invalid/v1#top",
        "https://model.invalid:0/v1", "https://model.invalid:port/v1", "https://model.invalid/v1 x",
        "https://model.invalid/v1\\x", "https://model.invalid/v1\x7f", "https://mödelf.invalid/v1",
        "https://[::1/v1", limit + "a",
    ):
        try:
            dsh_worker._validated_url(address)
        except (dsh_worker._Failed, ValueError):
            # ValueError: an address the worker does not even guard against.
            accepted_by_worker = False
        else:
            accepted_by_worker = True
        # An address admitted here must not become a Run that cannot start.
        assert accepted_by_worker or not engines._valid_url(address, origin_only=False), address

    mcp_path = "/api/v2/formal/ontologies/synthetic-ontology/mcp"
    mcp_url = f"http://backend:8000{mcp_path}"
    request = {
        "goal": "query", "history": [], "model": "synthetic-model", "run_id": "test-run",
        "run_token": "synthetic-token", "base_url": "https://model.invalid/v1", "mcp_url": mcp_url,
    }
    assert dsh_worker._parse_request(json.dumps(request).encode())["mcp_url"] == mcp_url
    assert not engines._valid_url(mcp_url, origin_only=False)
    with pytest.raises(dsh_worker._Failed):
        dsh_worker._parse_request(json.dumps({**request, "base_url": mcp_url}).encode())

    for invalid_mcp in (
        "http://backend:8000/api/health", f"http://backend:8001{mcp_path}",
        f"http://backend.invalid:8000{mcp_path}", f"{mcp_url}?other=1",
        "http://backend:8000/api/v2/formal/ontologies/%2E%2E/mcp",
    ):
        with pytest.raises(dsh_worker._Failed):
            dsh_worker._parse_request(json.dumps({**request, "mcp_url": invalid_mcp}).encode())


def test_model_id_rule_is_the_worker_s_rule():
    assert engines._MODEL_ID.pattern == dsh_worker._MODEL_ID.pattern
    for model_id in ("deepseek-chat", "qwen3:32b", "openai/gpt-4.1", "m" * 128):
        assert engines._MODEL_ID.fullmatch(model_id) is not None, model_id
        assert dsh_worker._MODEL_ID.fullmatch(model_id) is not None, model_id
    for model_id in ("", "has space", "m" * 129, "model@v1", "模型"):
        assert engines._MODEL_ID.fullmatch(model_id) is None, model_id
        assert dsh_worker._MODEL_ID.fullmatch(model_id) is None, model_id


# ------------------------------------------------- the frozen revision


def test_revision_freezes_identity_target_and_deployment_but_not_the_key(db, admin_user):
    model = model_config(db, admin_user.id)
    baseline = dsh_model_revision(RUNTIME, model)
    assert re.fullmatch(r"[0-9a-f]{64}", baseline)

    def revised(**changes):
        saved = {name: getattr(model, name) for name in changes}
        for name, value in changes.items():
            setattr(model, name, value)
        try:
            return dsh_model_revision(RUNTIME, model)
        finally:
            for name, value in saved.items():
                setattr(model, name, value)

    # The address as the engine is given it, not as it happens to be stored.
    assert revised(api_base="https://model.invalid/v1/") == baseline
    # Facts that never reach the engine, the credential included.
    for unchanged in (
        {"name": "renamed"}, {"is_default": True}, {"last_test_status": "error"},
        {"options": {"max_output_tokens": 4096}}, {"api_key_encrypted": encrypt("rotated-secret")},
    ):
        assert revised(**unchanged) == baseline, unchanged
    for changed in (
        {"provider": "compatible"}, {"api_base": "https://retargeted.invalid/v1"},
        {"api_base": "http://127.0.0.1:8000/v1"}, {"models": ["unit-model-v2"]},
    ):
        assert revised(**changed) != baseline, changed
    other = model_config(db, admin_user.id)
    assert dsh_model_revision(RUNTIME, other) != baseline
    for runtime in (
        DshRuntime(sdk=DSH_SDK_PROFILE, mcp_origin="https://moved.invalid"),
        DshRuntime(sdk="dsh-0.0.0-readonly-v1", mcp_origin=RUNTIME.mcp_origin),
    ):
        assert dsh_model_revision(runtime, model) != baseline


def test_a_run_stays_bound_only_while_its_entry_is_eligible_and_unchanged(db, admin_user):
    model = model_config(db, admin_user.id)
    revision = dsh_model_revision(RUNTIME, model)

    def run(**changes):
        return ExecutionRun(**{"engine_model_config_id": model.id, "engine_config_revision": revision, **changes})

    assert bound_dsh_model(db, run(), RUNTIME).id == model.id
    # A Run that never froze a model, or froze one without its revision.
    for unbound in (run(engine_model_config_id=None), run(engine_config_revision=None)):
        assert bound_dsh_model(db, unbound, RUNTIME) is None
    # The entry is still eligible, but it is no longer the one the Run admitted.
    for retargeted in ({"api_base": "https://retargeted.invalid/v1"}, {"models": ["unit-model-v2"]},
                       {"provider": "compatible"}):
        with overwritten(db, ModelConfig, model.id, **retargeted):
            assert bound_dsh_model(db, run(), RUNTIME) is None
            readmitted = run(engine_config_revision=dsh_model_revision(RUNTIME, db.get(ModelConfig, model.id)))
            assert bound_dsh_model(db, readmitted, RUNTIME) is not None
    # The entry is the same, but it can no longer be driven.
    for retired in ({"enabled": False}, {"api_key_encrypted": ""}):
        with overwritten(db, ModelConfig, model.id, **retired):
            assert bound_dsh_model(db, run(), RUNTIME) is None
    # ...or it is gone.
    db.delete(model)
    db.commit()
    assert bound_dsh_model(db, run(), RUNTIME) is None


# ------------------------------------------------- activation


def test_activation_is_the_only_step_that_decrypts_the_key(db, admin_user, monkeypatch):
    model = model_config(db, admin_user.id)
    decrypts = []
    decrypt = encryption_service.decrypt
    monkeypatch.setattr(encryption_service, "decrypt", lambda ciphertext: (decrypts.append(ciphertext), decrypt(ciphertext))[1])
    run = ExecutionRun(engine_model_config_id=model.id, engine_config_revision=dsh_model_revision(RUNTIME, model))

    assert compatible_dsh_model(db, model.id) is not None
    assert engines.compatible_dsh_model_ids(db) == [model.id]
    assert bound_dsh_model(db, run, RUNTIME) is not None
    assert decrypts == []

    config = activate_dsh_model(RUNTIME, model)
    assert config == UNIT_PROFILE
    assert decrypts == [model.api_key_encrypted]
    assert UNIT_KEY not in repr(config)


def test_an_undecryptable_key_fails_closed_without_echoing_the_entry(db, admin_user, caplog):
    model = model_config(db, admin_user.id, name="named-entry", api_key_encrypted="not-a-fernet-token")
    with caplog.at_level(logging.WARNING, logger="app.super_assistant.engines"):
        with pytest.raises(ContractError, match="^dsh_model_unavailable$") as refused:
            activate_dsh_model(RUNTIME, model)
    assert "named-entry" not in str(refused.value)
    assert "not-a-fernet-token" not in str(refused.value)
    assert refused.value.__cause__ is None and refused.value.__suppress_context__ is True
    # An operator can tell an unreadable credential from a disabled entry, by class name only.
    assert "ValueError" in caplog.text and model.id in caplog.text
    assert "named-entry" not in caplog.text and "not-a-fernet-token" not in caplog.text


@pytest.mark.parametrize("key", ["", "live\x00key", "line\nbreak", "k" * 4097], ids=["empty", "nul", "newline", "overlong"])
def test_a_key_the_worker_would_refuse_never_reaches_an_adapter(db, admin_user, monkeypatch, key):
    model = model_config(db, admin_user.id)
    monkeypatch.setattr(engines, "llm_call_kwargs", lambda config: {"api_key": key})
    with pytest.raises(ContractError, match="^dsh_model_unavailable$"):
        activate_dsh_model(RUNTIME, model)


def test_adapter_projects_only_the_committed_visible_answer():
    async def read_frame(text: str, kind: str = "result"):
        stdout = asyncio.StreamReader()
        stdout.feed_data(json.dumps({"type": kind, "text": text}).encode() + b"\n")
        return await _DshProcess(SimpleNamespace(stdout=stdout), None, ("unit-credential",)).next_event()

    for raw, visible in (
        ("<think>internal reasoning\nacross lines</think> Final answer", "Final answer"),
        ("answer<think>another thought</think> continues", "answer continues"),
        ("answer\n<think>unfinished thought", "answer"),
        ("<think>reasoning only", ""),
        ("ordinary answer", "ordinary answer"),
    ):
        assert asyncio.run(read_frame(raw)) == EngineEvent("result", visible)

    for text, kind in (
        ("private thought", "delta"),
        ("answer with unit-credential", "result"),
        ("unit-<think>private thought</think>credential", "result"),
    ):
        with pytest.raises(RuntimeError, match="^invalid engine output$"):
            asyncio.run(read_frame(text, kind))
