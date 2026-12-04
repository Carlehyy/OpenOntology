"""kernel.v1 lifecycle for Runs executed by an external engine.

The engine under test is an in-memory toy adapter: no subprocess, no network,
and deliberately unlike DSH. The tests pin the kernel-owned contract around
any single-shot engine: enrolment onto an ontology and a Model Management
entry, one active Run per conversation, the DSH executor lane, streamed-text
projection, the model binding frozen at admission, run-scoped ontology tokens,
cancel evidence and crash recovery. DSH transport profiling and the real stack
are covered elsewhere.
"""
from __future__ import annotations

import asyncio
import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from fnmatch import fnmatch

import pytest
from pydantic import SecretStr
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import Session, sessionmaker

from app.auth.models import RoleMenuPermission
from app.auth.permissions import ALL_MENU_KEYS
from app.auth.service import create_access_token
from app.data_channel.pipeline_tasks.dispatch import EXECUTION_DSH_SUBJECT
from app.data_channel.pipeline_tasks.nats_executor import _execution_handler_registry
from app.deps import get_db
from app.model_configs import config_service
from app.model_configs.models import ModelConfig
from app.model_configs.schemas import ModelConfigUpdate
from app.models.user import User
from app.ontologies.agent_runtime.models import AgentProfile
from app.ontologies.projects.models import OntologyProject
from app.services import encryption_service
from app.super_assistant import engines
from app.super_assistant.engines import (
    DshConfig, EngineEvent, EngineRequest, authorize_run_query, dsh_model_revision, read_scope, token_hash,
)
from app.super_assistant.kernel import external_engine, recovery, router as kernel_router, runtime, store
from app.super_assistant.kernel.models import (
    ExecutionAttempt,
    ExecutionCall,
    ExecutionCommand,
    ExecutionDispatchOutbox,
    ExecutionEvent,
    ExecutionRun,
)
from app.super_assistant.kernel.policies import ExecutionPolicy
from app.super_assistant.kernel.recovery import expire_due_runs_once, recover_stuck_runs_once
from app.super_assistant.models import SuperAssistantConversation, SuperAssistantMessage
from tests.conftest import TestSession
from tests.super_assistant.dsh_models import RUNTIME, UNIT_KEY, UNIT_PROFILE, model_config, overwritten

PREFIX = "/api/v2/super-assistant"
ENGINE_LOGGER = "app.super_assistant.kernel.external_engine"


class _Hold:
    """Script step: park the handle until the test releases it."""

    def __init__(self) -> None:
        self.reached = asyncio.Event()
        self.released = asyncio.Event()


class _Result(str):
    """Script step: the engine's final cumulative text."""


class ToyHandle:
    """EngineHandle double: replays the adapter's script, then ends the stream."""

    def __init__(self, adapter: "ToyEngineAdapter", request: EngineRequest) -> None:
        self._adapter = adapter
        self._request = request

    async def next_event(self) -> EngineEvent | None:
        while self._adapter.script:
            step = self._adapter.script.pop(0)
            if isinstance(step, _Hold):
                step.reached.set()
                await step.released.wait()
            elif isinstance(step, Exception):
                raise step
            elif isinstance(step, _Result):
                return EngineEvent("result", str(step))
            else:
                return EngineEvent("delta", step)
        return None

    async def stop(self) -> bool:
        self._adapter.stops.append(self._request.run_id)
        return self._adapter.stop_confirmed


class ToyEngineAdapter:
    """EngineAdapter double: records requests and profiles, never launches anything."""

    def __init__(self) -> None:
        self.script: list = []
        self.stop_confirmed = True
        self.requests: list[EngineRequest] = []
        self.configs: list[DshConfig] = []
        self.stops: list[str] = []

    async def start(self, request: EngineRequest) -> ToyHandle:
        self.requests.append(request)
        return ToyHandle(self, request)


@pytest.fixture
def dsh(monkeypatch):
    """The deployment reads as SDK and MCP ready at every import site."""
    for module in (engines, store, external_engine):
        monkeypatch.setattr(module, "dsh_runtime", lambda: RUNTIME)


@pytest.fixture
def toy(monkeypatch):
    adapter = ToyEngineAdapter()

    def build(config: DshConfig):
        adapter.configs.append(config)
        return adapter

    monkeypatch.setattr(external_engine, "DshAdapter", build)
    return adapter


@pytest.fixture
def kernel_sessions(monkeypatch):
    """Kernel worker transactions run against the test database."""
    monkeypatch.setattr(runtime, "SessionLocal", TestSession)
    monkeypatch.setattr(external_engine, "SessionLocal", TestSession)


def _token(user: User) -> dict:
    return {"Authorization": "Bearer " + create_access_token({"sub": user.id})}


def _matching(key: str, version: int) -> dict:
    """Headers the kernel write endpoints require for a compare-and-write."""
    return {"If-Match": f'"{version}"', "Idempotency-Key": key}


def _past() -> datetime:
    return datetime.now(timezone.utc) - timedelta(seconds=1)


def _enrol(client, headers, ontology_id: str, model: ModelConfig) -> dict:
    response = client.post(
        f"{PREFIX}/conversations",
        json={"execution_engine": "dsh", "execution_ontology_id": ontology_id, "model_config_id": model.id},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()


def _create_run(client, headers, conversation_id: str, goal: str, key: str, **extra):
    return client.post(
        f"{PREFIX}/conversations/{conversation_id}/runs",
        json={"goal": goal, "idempotency_key": key, **extra},
        headers={**headers, "Idempotency-Key": key},
    )


def _external_conversation(db, owner: User, ontology_id: str, model: ModelConfig) -> SuperAssistantConversation:
    conversation = SuperAssistantConversation(
        owner_id=owner.id, title="external", execution_engine="dsh", execution_ontology_id=ontology_id,
        model_config_id=model.id,
    )
    db.add(conversation)
    db.commit()
    return conversation


def _queued_turn(db, owner: User, conversation: SuperAssistantConversation, goal: str, key: str) -> ExecutionRun:
    """Create a queued external Run through the kernel's write boundary."""
    run, _ = store.create_run(
        db, owner_id=owner.id, conversation_id=conversation.id, goal=goal, idempotency_key=key,
    )
    db.commit()
    return run


def _lane():
    """(durable, handler) the executor registers for the DSH subscription."""
    return {subject: (durable, handle) for subject, durable, handle in _execution_handler_registry()}[
        EXECUTION_DSH_SUBJECT
    ]


async def _deliver(message: dict) -> None:
    """Hand one published outbox message to the handler of the DSH lane."""
    await _lane()[1](message)


def _dispatch(run_id: str) -> None:
    asyncio.run(_deliver({"run_id": run_id, "command_id": "unit-dispatch", "message_ref": f"run://{run_id}"}))


def _publish(row: ExecutionDispatchOutbox) -> None:
    """Deliver one outbox row with the payload the publisher derives from it."""
    asyncio.run(_deliver({"run_id": row.run_id, "command_id": row.command_id, "message_ref": row.message_ref}))


def _events(db, run_id: str, event_type: str) -> list[ExecutionEvent]:
    return db.query(ExecutionEvent).filter_by(run_id=run_id, event_type=event_type).order_by(ExecutionEvent.seq).all()


def _outbox(db, run_id: str) -> list[ExecutionDispatchOutbox]:
    return db.query(ExecutionDispatchOutbox).filter_by(run_id=run_id).order_by(
        ExecutionDispatchOutbox.next_attempt_at,
    ).all()


def _assistant_message(db, conversation_id: str) -> SuperAssistantMessage:
    return db.query(SuperAssistantMessage).filter_by(conversation_id=conversation_id, role="assistant").one()


def _sse_frames(text: str) -> list[dict]:
    frames = []
    for block in text.split("\n\n"):
        lines = [line for line in block.splitlines() if line and not line.startswith(":")]
        if not lines:
            continue
        fields = dict(line.split(": ", 1) for line in lines)
        if "event" in fields:
            fields["data"] = json.loads(fields["data"])
            frames.append(fields)
    return frames


# ------------------------------------------------- discovery and enrolment


def test_engine_discovery_requires_authentication_and_menu_access(client, db, auth_headers, monkeypatch):
    url = f"{PREFIX}/execution-engines"
    assert (client.get(url).status_code, client.get(url).json()) == (403, {"detail": "Not authenticated"})
    assert client.get(url, headers={"Authorization": "Bearer not-a-token"}).status_code == 401

    monkeypatch.setattr(engines, "dsh_runtime", lambda: None)
    assert client.get(url, headers=auth_headers).json() == [
        {"key": "builtin", "label": "内置引擎", "requires_ontology": False},
    ]

    # The external engine is advertised only while its deployment is ready.
    monkeypatch.setattr(engines, "dsh_runtime", lambda: RUNTIME)
    listed = client.get(url, headers=auth_headers)
    assert listed.status_code == 200
    assert [(item["key"], item["requires_ontology"]) for item in listed.json()] == [
        ("builtin", False), ("dsh", True),
    ]
    assert all(item["label"] for item in listed.json())

    custom = User(id=str(uuid.uuid4()), username=f"custom-{uuid.uuid4().hex[:8]}",
                  email=f"{uuid.uuid4().hex}@test.local", password_hash="x", role="custom")
    db.add(custom)
    db.commit()
    assert client.get(url, headers=_token(custom)).status_code == 403


def test_enrolling_an_external_conversation_needs_ontology_model_and_live_read_access(
    client, db, editor_user, ontology, dsh,
):
    ontology_id = ontology["id"]
    editor = _token(editor_user)
    model = model_config(db, editor_user.id)
    disabled = model_config(db, editor_user.id, enabled=False)
    # A regular role holding the default menus may enrol against a released ontology.
    enrolled = client.post(f"{PREFIX}/conversations", headers=editor, json={
        "execution_engine": "dsh", "execution_ontology_id": ontology_id, "model_config_id": model.id,
    })
    assert enrolled.status_code == 201, enrolled.text
    assert (enrolled.json()["execution_engine"], enrolled.json()["execution_ontology_id"]) == ("dsh", ontology_id)
    assert enrolled.json()["model_config_id"] == model.id

    rejected = [
        ({"execution_engine": "dsh"}, "dsh_requires_ontology_and_model"),
        ({"execution_engine": "dsh", "execution_ontology_id": ontology_id}, "dsh_requires_ontology_and_model"),
        ({"execution_engine": "dsh", "model_config_id": model.id}, "dsh_requires_ontology_and_model"),
        ({"execution_engine": "dsh", "execution_ontology_id": ontology_id, "model_config_id": disabled.id},
         "dsh_model_unavailable"),
        ({"execution_engine": "dsh", "execution_ontology_id": ontology_id, "model_config_id": str(uuid.uuid4())},
         "dsh_model_unavailable"),
        ({"execution_engine": "builtin", "execution_ontology_id": ontology_id},
         "execution_ontology_requires_external_engine"),
        ({"execution_engine": "acme", "execution_ontology_id": ontology_id}, "unknown_execution_engine"),
    ]
    for body, detail in rejected:
        response = client.post(f"{PREFIX}/conversations", headers=editor, json=body)
        assert (response.status_code, response.json()) == (422, {"detail": detail}), body

    unknown = client.post(f"{PREFIX}/conversations", headers=editor, json={
        "execution_engine": "dsh", "execution_ontology_id": str(uuid.uuid4()), "model_config_id": model.id,
    })
    assert unknown.status_code == 404

    # The decision is the canonical ontology read guard: losing the
    # ontology-assistant menu refuses enrolment while builtin conversations
    # remain available to the same user.
    db.add(RoleMenuPermission(role="editor", menu_keys=[key for key in ALL_MENU_KEYS if key != "agent"]))
    db.commit()
    denied = client.post(f"{PREFIX}/conversations", headers=editor, json={
        "execution_engine": "dsh", "execution_ontology_id": ontology_id, "model_config_id": model.id,
    })
    assert denied.status_code == 403
    assert denied.json()["detail"]["code"] == "MENU_ACCESS_DENIED"
    assert client.post(f"{PREFIX}/conversations", headers=editor, json={"execution_engine": "builtin"}).status_code == 201


def test_enrolment_fails_closed_without_the_engine_runtime(client, db, admin_user, auth_headers, ontology, monkeypatch):
    for module in (engines, store, external_engine):
        monkeypatch.setattr(module, "dsh_runtime", lambda: None)
    response = client.post(f"{PREFIX}/conversations", headers=auth_headers, json={
        "execution_engine": "dsh", "execution_ontology_id": ontology["id"],
        "model_config_id": model_config(db, admin_user.id).id,
    })
    assert (response.status_code, response.json()) == (503, {"detail": "engine_unavailable"})


def test_external_conversation_rejects_legacy_chat_and_interactive_run_controls(
    client, db, admin_user, auth_headers, ontology, dsh,
):
    conversation_id = _enrol(client, auth_headers, ontology["id"], model_config(db, admin_user.id))["id"]
    chat = client.post(f"{PREFIX}/conversations/{conversation_id}/chat", headers=auth_headers,
                       json={"message": "hello"})
    assert (chat.status_code, chat.json()) == (409, {"detail": "conversation_requires_runs"})
    cancel = client.post(f"{PREFIX}/conversations/{conversation_id}/cancel", headers=auth_headers)
    assert (cancel.status_code, cancel.json()) == (409, {"detail": "conversation_requires_runs"})
    # The refused legacy stream never wrote its user/assistant message pair.
    assert db.query(SuperAssistantMessage).filter_by(conversation_id=conversation_id).count() == 0

    # External Runs are single-shot: no parent fan-out and no interactive control.
    run_id = _create_run(client, auth_headers, conversation_id, "only turn", "turn-1").json()["run_id"]
    for index, (extra, detail) in enumerate([
        ({"parent_run_id": run_id}, "engine_requires_active_read_only_conversation"),
        ({"join_policy": "any"}, "engine_requires_active_read_only_conversation"),
        ({"binding": {"binding_mode": "delegated"}}, "engine_requires_active_read_only_conversation"),
    ]):
        response = _create_run(client, auth_headers, conversation_id, "child", f"shape-{index}", **extra)
        assert (response.status_code, response.json()) == (422, {"detail": detail}), extra
    for action, detail, status in (
        ("pause", "engine_control_unsupported", 409),
        ("resume", "engine_control_unsupported", 409),
        ("inputs", "engine_inputs_unsupported", 422),
    ):
        key = f"{action}-1"
        response = client.post(
            f"{PREFIX}/runs/{run_id}/{action}",
            headers={**auth_headers, **_matching(key, 1)},
            json={"idempotency_key": key, **({"content": "more"} if action == "inputs" else {})},
        )
        assert (response.status_code, response.json()) == (status, {"detail": detail}), action
    retry = client.post(f"{PREFIX}/runs/{run_id}/retry", headers={**auth_headers, **_matching("retry-1", 1)},
                        json={"idempotency_key": "retry-1"})
    assert (retry.status_code, retry.json()) == (409, {"detail": "engine_retry_unsupported"})

    db.expire_all()
    run = db.get(ExecutionRun, run_id)
    assert (run.status, run.version) == ("queued", 1)
    assert db.query(ExecutionCommand).filter_by(run_id=run_id).count() == 0
    assert db.query(ExecutionRun).filter_by(conversation_id=conversation_id).count() == 1

    # Builtin conversations keep the legacy protocol.
    legacy = client.post(f"{PREFIX}/conversations", headers=auth_headers,
                         json={"execution_engine": "builtin"}).json()
    response = client.post(f"{PREFIX}/conversations/{legacy['id']}/cancel", headers=auth_headers)
    assert (response.status_code, response.json()) == (202, {"cancelled": False})


def test_external_conversation_admits_one_active_run_and_replays_idempotently(
    client, db, admin_user, auth_headers, ontology, dsh,
):
    ontology_id = ontology["id"]
    model = model_config(db, admin_user.id)
    conversation_id = _enrol(client, auth_headers, ontology_id, model)["id"]

    first = _create_run(client, auth_headers, conversation_id, "首个问题\n换行", "turn-1")
    assert first.status_code == 202, first.text
    run_id = first.json()["run_id"]

    replay = _create_run(client, auth_headers, conversation_id, "首个问题\n换行", "turn-1")
    assert (replay.status_code, replay.json()["run_id"]) == (202, run_id)
    conflict = _create_run(client, auth_headers, conversation_id, "换个问题", "turn-1")
    assert (conflict.status_code, conflict.json()) == (409, {"detail": "idempotency_conflict"})
    second = _create_run(client, auth_headers, conversation_id, "第二个问题", "turn-2")
    assert (second.status_code, second.json()) == (409, {"detail": "engine_run_in_progress"})

    # An unfinished Run also pins its conversation against deletion.
    blocked = client.delete(f"{PREFIX}/conversations/{conversation_id}", headers=auth_headers)
    assert (blocked.status_code, blocked.json()) == (409, {"detail": "engine_run_in_progress"})

    db.expire_all()
    run = db.get(ExecutionRun, run_id)
    # The Run carries the model the conversation was bound to at admission.
    assert (run.execution_engine, run.engine_model_config_id, run.engine_config_revision, run.ontology_id, run.status) == (
        "dsh", model.id, dsh_model_revision(RUNTIME, model), ontology_id, "queued",
    )
    # An external Run is short-lived: its deadline never exceeds five minutes.
    assert timedelta(0) < run.deadline - run.created_at <= timedelta(minutes=5)
    assert json.loads(run.binding_snapshot_ref) == {"binding_mode": "direct_ui", "ontology_id": ontology_id}
    assert _events(db, run_id, "run.created")[0].payload == {
        "execution_version": "kernel.v1", "conversation_id": conversation_id,
        "execution_engine": "dsh", "ontology_id": ontology_id,
    }
    # Exactly one dispatch message, addressed to the owner's DSH lane.
    assert [(row.subject, row.message_ref) for row in _outbox(db, run_id)] == [
        (f"sa.execution.dsh.{admin_user.id}", f"run://{run_id}"),
    ]
    # The replay did not duplicate the projected user turn, and the first
    # turn named the conversation.
    assert [(row.id, row.role, row.content) for row in db.query(SuperAssistantMessage).filter_by(
        conversation_id=conversation_id,
    ).all()] == [(f"dsh-input-{run_id}", "user", "首个问题\n换行")]
    assert db.get(SuperAssistantConversation, conversation_id).title == "首个问题 换行"

    # A terminal Run frees the slot; the consumed key keeps pointing at its Run.
    run.status = "completed"
    db.commit()
    hour_out = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    third = _create_run(client, auth_headers, conversation_id, "第三个问题", "turn-3", deadline=hour_out)
    assert (third.status_code, third.json()["run_id"] != run_id) == (202, True)
    # A caller cannot buy a longer deadline than the engine allows.
    third_run = db.get(ExecutionRun, third.json()["run_id"])
    assert timedelta(0) < third_run.deadline - third_run.created_at <= timedelta(minutes=5)
    again = _create_run(client, auth_headers, conversation_id, "首个问题\n换行", "turn-1")
    assert (again.status_code, again.json()["run_id"]) == (202, run_id)

    third_run.status = "cancelled"
    db.commit()
    assert client.delete(f"{PREFIX}/conversations/{conversation_id}", headers=auth_headers).status_code == 204


def test_run_admission_binds_the_model_and_replays_before_rechecking_it(
    client, db, admin_user, auth_headers, ontology, dsh, monkeypatch,
):
    model = model_config(db, admin_user.id)
    conversation_id = _enrol(client, auth_headers, ontology["id"], model)["id"]

    first = _create_run(client, auth_headers, conversation_id, "turn", "turn-1")
    assert first.status_code == 202, first.text
    run_id = first.json()["run_id"]
    db.expire_all()
    assert db.get(ExecutionRun, run_id).engine_config_revision == dsh_model_revision(RUNTIME, model)

    # The model is disabled after admission. A replay still returns the admitted
    # Run: idempotency is decided before anything looks at the model again.
    db.get(ModelConfig, model.id).enabled = False
    db.commit()
    replay = _create_run(client, auth_headers, conversation_id, "turn", "turn-1")
    assert (replay.status_code, replay.json()["run_id"]) == (202, run_id)

    # A new Run is refused while no usable model is bound, and nothing is written.
    db.get(ExecutionRun, run_id).status = "completed"
    db.commit()
    refused = _create_run(client, auth_headers, conversation_id, "next turn", "turn-2")
    assert (refused.status_code, refused.json()) == (503, {"detail": "dsh_model_unavailable"})
    assert [(row.id, row.status) for row in db.query(ExecutionRun).filter_by(conversation_id=conversation_id)] == [
        (run_id, "completed"),
    ]
    assert db.query(SuperAssistantMessage).filter_by(conversation_id=conversation_id).count() == 1
    assert db.query(ExecutionEvent).filter(ExecutionEvent.run_id != run_id).count() == 0
    assert db.query(ExecutionDispatchOutbox).filter(ExecutionDispatchOutbox.run_id != run_id).count() == 0

    # The entry behind a saved conversation is deleted, or the binding is lost.
    db.get(ModelConfig, model.id).enabled = True
    db.commit()
    orphaned, unbound = _enrol(client, auth_headers, ontology["id"], model)["id"], _enrol(
        client, auth_headers, ontology["id"], model)["id"]
    db.delete(db.get(ModelConfig, model.id))
    db.get(SuperAssistantConversation, unbound).model_config_id = None
    db.commit()
    db.expire_all()
    for target in (orphaned, unbound):
        response = _create_run(client, auth_headers, target, "turn", "turn-1")
        assert (response.status_code, response.json()) == (503, {"detail": "dsh_model_unavailable"}), target
        assert db.query(ExecutionRun).filter_by(conversation_id=target).count() == 0
        assert db.query(SuperAssistantMessage).filter_by(conversation_id=target).count() == 0


def test_admission_fails_closed_with_a_bound_model_but_no_engine_runtime(
    client, db, admin_user, auth_headers, ontology, dsh, monkeypatch,
):
    monkeypatch.setattr(store, "dsh_runtime", lambda: None)
    conversation_id = _enrol(client, auth_headers, ontology["id"], model_config(db, admin_user.id))["id"]
    response = _create_run(client, auth_headers, conversation_id, "turn", "turn-1")
    assert (response.status_code, response.json()) == (503, {"detail": "engine_unavailable"})
    assert db.query(ExecutionRun).filter_by(conversation_id=conversation_id).count() == 0
    assert db.query(SuperAssistantMessage).filter_by(conversation_id=conversation_id).count() == 0


def test_saved_conversation_rebinds_its_model_only_between_runs(
    client, db, admin_user, auth_headers, ontology, dsh,
):
    model, replacement = model_config(db, admin_user.id), model_config(db, admin_user.id)
    disabled = model_config(db, admin_user.id, enabled=False)
    conversation_id = _enrol(client, auth_headers, ontology["id"], model)["id"]
    base = f"{PREFIX}/conversations/{conversation_id}"

    # A DSH conversation is never left without a model and only takes a usable one.
    for body, detail in (
        ({"model_config_id": None}, "dsh_requires_model"),
        ({"model_config_id": ""}, "dsh_requires_model"),
        ({"model_config_id": disabled.id}, "dsh_model_unavailable"),
        ({"model_config_id": str(uuid.uuid4())}, "dsh_model_unavailable"),
    ):
        response = client.patch(base, headers=auth_headers, json=body)
        assert (response.status_code, response.json()) == (422, {"detail": detail}), body
    db.expire_all()
    assert db.get(SuperAssistantConversation, conversation_id).model_config_id == model.id
    rebound = client.patch(base, headers=auth_headers, json={"model_config_id": replacement.id})
    assert (rebound.status_code, rebound.json()["model_config_id"]) == (200, replacement.id)

    # An unfinished Run keeps the model it was admitted with.
    run_id = _create_run(client, auth_headers, conversation_id, "turn", "turn-1").json()["run_id"]
    db.expire_all()
    assert db.get(ExecutionRun, run_id).engine_model_config_id == replacement.id
    pinned = client.patch(base, headers=auth_headers, json={"model_config_id": model.id})
    assert (pinned.status_code, pinned.json()) == (409, {"detail": "engine_run_in_progress"})
    db.expire_all()
    assert db.get(SuperAssistantConversation, conversation_id).model_config_id == replacement.id

    # A model that goes away blocks new Runs and nothing else.
    db.get(ModelConfig, replacement.id).enabled = False
    db.commit()
    renamed = client.patch(base, headers=auth_headers, json={"title": "still editable"})
    assert (renamed.status_code, renamed.json()["title"]) == (200, "still editable")
    for status in ("archived", "active"):
        response = client.patch(base, headers=auth_headers, json={"status": status})
        assert (response.status_code, response.json()["status"]) == (200, status)
    assert client.get(f"{base}/messages", headers=auth_headers).status_code == 200
    view = client.get(f"{PREFIX}/runs/{run_id}", headers=auth_headers)
    assert (view.status_code, view.json()["status"]) == (200, "queued")
    cancelled = client.post(f"{PREFIX}/runs/{run_id}/cancel", headers={**auth_headers, **_matching("cancel-1", 1)},
                            json={"idempotency_key": "cancel-1"})
    assert (cancelled.status_code, cancelled.json()["status"]) == (202, "cancel_requested")
    refused = _create_run(client, auth_headers, conversation_id, "blocked", "turn-2")
    assert refused.status_code == 409  # the unfinished Run holds the slot

    # With no Run in flight the conversation moves to a usable model again.
    db.expire_all()
    db.get(ExecutionRun, run_id).status = "cancelled"
    db.commit()
    blocked = _create_run(client, auth_headers, conversation_id, "still no model", "turn-3")
    assert (blocked.status_code, blocked.json()) == (503, {"detail": "dsh_model_unavailable"})
    restored = client.patch(base, headers=auth_headers, json={"model_config_id": model.id})
    assert (restored.status_code, restored.json()["model_config_id"]) == (200, model.id)
    admitted = _create_run(client, auth_headers, conversation_id, "again", "turn-4")
    assert admitted.status_code == 202
    db.expire_all()
    assert db.get(ExecutionRun, admitted.json()["run_id"]).engine_model_config_id == model.id

    # A builtin conversation keeps the historical contract of the same field.
    legacy = client.post(f"{PREFIX}/conversations", headers=auth_headers,
                         json={"execution_engine": "builtin"}).json()
    cleared = client.patch(f"{PREFIX}/conversations/{legacy['id']}", headers=auth_headers,
                           json={"model_config_id": None})
    assert (cleared.status_code, cleared.json()["model_config_id"]) == (200, None)
    unusable = client.patch(f"{PREFIX}/conversations/{legacy['id']}", headers=auth_headers,
                            json={"model_config_id": disabled.id})
    assert unusable.status_code == 400


def test_rebinding_and_admission_serialize_on_the_same_conversation_row_lock(
    db, admin_user, ontology, dsh, monkeypatch,
):
    model = model_config(db, admin_user.id)
    conversation = _external_conversation(db, admin_user, ontology["id"], model)
    statements, scalar = [], db.scalar

    def recording(statement, *args, **kwargs):
        statements.append(statement)
        return scalar(statement, *args, **kwargs)

    monkeypatch.setattr(db, "scalar", recording)
    engines.rebind_engine_model(db, conversation, model.id)
    store.create_run(db, owner_id=admin_user.id, conversation_id=conversation.id, goal="turn", idempotency_key="turn-1")
    db.commit()

    locks = [statement for statement in statements if getattr(statement, "_for_update_arg", None) is not None
             and statement.get_final_froms()[0].name == "super_assistant_conversations"]
    # One lock per operation, and the same one: FOR NO KEY UPDATE excludes another
    # rebind or admission, but not the KEY SHARE the terminal projection takes
    # when it inserts the conversation's message.
    compiled = [str(lock.compile(dialect=postgresql.dialect())) for lock in locks]
    assert len(compiled) == 2
    assert all(sql.endswith("FOR NO KEY UPDATE") for sql in compiled)


# ------------------------------------------------- dispatch and projection


def test_dsh_lane_dispatch_streams_unicode_text_and_projects_the_terminal_turn_once(
    client, db, admin_user, auth_headers, ontology, dsh, toy, kernel_sessions, monkeypatch,
):
    conversation_id = _enrol(client, auth_headers, ontology["id"], model_config(db, admin_user.id))["id"]
    goal = "介绍一下订单模型"
    run_id = _create_run(client, auth_headers, conversation_id, goal, "turn-1").json()["run_id"]
    subject = _outbox(db, run_id)[0].subject
    durable, _handler = _lane()
    # The message address falls under the subscription of its own lane.
    assert EXECUTION_DSH_SUBJECT == "sa.execution.dsh.*"
    assert fnmatch(subject, EXECUTION_DSH_SUBJECT)
    assert durable == "sa-dsh-v1"
    # The final result is cumulative and carries a suffix that never streamed.
    toy.script = ["你好", "，世界 🌍", _Result("你好，世界 🌍！")]
    db.commit()

    _dispatch(run_id)

    db.expire_all()
    run = db.get(ExecutionRun, run_id)
    assert run.status == "completed"
    assert run.engine_text == "你好，世界 🌍！"
    deltas = _events(db, run_id, "assistant.delta")
    # Offsets count code points: neither UTF-8 bytes nor grapheme clusters.
    assert [(event.payload["delta"], event.payload["text_offset"]) for event in deltas] == [
        ("你好", 0), ("，世界 🌍", 2), ("！", 7),
    ]
    assert [event.seq for event in deltas] == [event.payload["delta_seq"] for event in deltas]
    assert (run.engine_text_seq, run.engine_access_hash, run.lease_owner) == (deltas[-1].seq, None, None)
    assert len(_events(db, run_id, "assistant.message")) == 1
    call = db.query(ExecutionCall).filter_by(run_id=run_id).one()
    assert (call.capability_key, call.side_effect_class, call.status, call.outcome) == (
        "execution_engine.dsh", "read_only", "closed", "completed",
    )
    attempt = db.query(ExecutionAttempt).filter_by(call_id=call.id).one()
    assert (attempt.provider_status, attempt.result_ref) == ("completed", f"message:dsh-run-{run_id}")
    projected = _assistant_message(db, conversation_id)
    assert (projected.id, projected.content, projected.status, projected.completed_at is not None) == (
        f"dsh-run-{run_id}", "你好，世界 🌍！", "complete", True,
    )
    assert [(request.run_id, request.goal, request.ontology_id, request.history) for request in toy.requests] == [
        (run_id, goal, ontology["id"], ()),
    ]
    # The engine was handed exactly the conversation's entry, key included.
    assert toy.configs == [UNIT_PROFILE]
    assert toy.stops == [run_id]

    view = client.get(f"{PREFIX}/runs/{run_id}", headers=auth_headers).json()
    assert (view["status"], view["assistant_text"], view["assistant_text_seq"]) == (
        "completed", "你好，世界 🌍！", deltas[-1].seq,
    )

    # The SSE stream hands out the same cumulative text and replays each delta
    # exactly once, ending on the terminal transition. It must also survive the
    # production dependency lifecycle: the authenticated User is a real ORM row
    # bound to the per-request session, which the route rolls back and the
    # dependency exit closes before the body is generated. The fixture's shared
    # session override is never closed, so it is taken out of the way here.
    closed, body_reads = [], []

    class PerRequestSession(Session):
        def close(self):
            closed.append(True)
            super().close()

    def body_session():
        body_reads.append(len(closed))
        return TestSession()

    monkeypatch.setattr("app.deps.SessionLocal", sessionmaker(bind=db.get_bind(), class_=PerRequestSession))
    monkeypatch.setattr(kernel_router, "SessionLocal", body_session)
    monkeypatch.delitem(client.app.dependency_overrides, get_db)
    stream = client.get(f"{PREFIX}/runs/{run_id}/events", headers=auth_headers)
    assert stream.status_code == 200
    # Every body read happens after the per-request session has been closed.
    assert closed and body_reads == [1] * len(body_reads)
    assert stream.text.startswith("event: run.snapshot\ndata: "), stream.text
    frames = _sse_frames(stream.text)
    assert frames[0]["event"] == "run.snapshot"
    assert (frames[0]["data"]["run"]["status"], frames[0]["data"]["run"]["assistant_text"]) == (
        "completed", "你好，世界 🌍！",
    )
    assert [(frame["id"], frame["data"]["delta"], frame["data"]["text_offset"]) for frame in frames
            if frame["event"] == "assistant.delta"] == [
        (f"{run_id}:{event.seq}", event.payload["delta"], event.payload["text_offset"]) for event in deltas
    ]
    assert [frame["event"] for frame in frames].count("assistant.message") == 1
    assert frames[-1]["event"] == "run.status_changed"
    assert frames[-1]["data"]["to"] == "completed"

    # At-least-once delivery: a redelivered message neither relaunches the
    # engine nor projects the turn a second time.
    event_count = db.query(ExecutionEvent).filter_by(run_id=run_id).count()
    version = run.version
    _dispatch(run_id)
    assert len(toy.requests) == 1
    db.expire_all()
    assert db.get(ExecutionRun, run_id).version == version
    assert db.query(ExecutionEvent).filter_by(run_id=run_id).count() == event_count
    assert db.query(SuperAssistantMessage).filter_by(conversation_id=conversation_id).count() == 2


def test_engine_failures_never_rewrite_streamed_text_or_leak_error_text(
    db, admin_user, ontology, dsh, toy, kernel_sessions, caplog,
):
    conversation = _external_conversation(db, admin_user, ontology["id"], model_config(db, admin_user.id))
    diverged = _queued_turn(db, admin_user, conversation, "第一问", "turn-1")
    # The final text must extend what the user already saw.
    toy.script = [" streamed", _Result("rewritten answer")]
    _dispatch(diverged.id)
    db.expire_all()
    run = db.get(ExecutionRun, diverged.id)
    assert (run.status, run.wait_reason, run.engine_text) == ("failed", "engine_failed", " streamed")
    assert _events(db, diverged.id, "assistant.message") == []
    projected = _assistant_message(db, conversation.id)
    assert (projected.content, projected.status, projected.completed_at) == (" streamed", "error", None)

    caplog.set_level(logging.WARNING, logger=ENGINE_LOGGER)
    broken = _queued_turn(db, admin_user, conversation, "第二问", "turn-2")
    toy.script = ["partial", RuntimeError("provider leaked sk-live-credential")]
    _dispatch(broken.id)
    db.expire_all()
    run = db.get(ExecutionRun, broken.id)
    assert (run.status, run.wait_reason, run.engine_text) == ("failed", "engine_failed", "partial")
    assert toy.stops == [diverged.id, broken.id]
    # Engine error text can carry credentials: only the exception class is logged.
    assert "RuntimeError" in caplog.text
    assert "sk-live-credential" not in caplog.text
    assert UNIT_KEY not in caplog.text
    persisted = json.dumps(
        [event.payload for event in db.query(ExecutionEvent).filter_by(run_id=broken.id)],
        ensure_ascii=False,
    ) + "".join(message.content for message in db.query(SuperAssistantMessage).filter_by(conversation_id=conversation.id))
    for row in db.query(ExecutionAttempt).join(ExecutionCall).filter(ExecutionCall.run_id == broken.id):
        persisted += f"{row.error_ref}{row.result_ref}"
    assert "sk-live-credential" not in persisted
    assert UNIT_KEY not in persisted


# ------------------------------------------------- completed-turn history


def test_history_carries_only_completed_turns_of_the_same_owner_engine_model_revision_and_scope(
    db, admin_user, editor_user, ontology, dsh, toy, kernel_sessions,
):
    model = model_config(db, admin_user.id)
    conversation = _external_conversation(db, admin_user, ontology["id"], model)
    first = _queued_turn(db, admin_user, conversation, "第一问", "turn-1")
    toy.script = [_Result("第一答")]
    _dispatch(first.id)

    # A failed turn keeps its partial text, but never becomes history.
    second = _queued_turn(db, admin_user, conversation, "第二问", "turn-2")
    toy.script = ["半截", RuntimeError("engine exploded")]
    _dispatch(second.id)
    db.expire_all()
    failed = db.get(ExecutionRun, second.id)
    assert (failed.status, failed.engine_text) == ("failed", "半截")
    scope = db.get(ExecutionRun, first.id).permission_snapshot_ref
    release_id, fingerprint, role = json.loads(scope)

    def completed(identity, **values):
        db.add(ExecutionRun(**{
            "id": identity, "conversation_id": conversation.id, "owner_id": admin_user.id,
            "execution_engine": "dsh", "engine_config_revision": dsh_model_revision(RUNTIME, model),
            "engine_model_config_id": model.id,
            "permission_snapshot_ref": scope, "goal": f"{identity} goal",
            "engine_text": f"{identity} answer", "status": "completed",
            "idempotency_key": identity, "payload_hash": identity, **values,
        }))

    # Everything below is terminal and looks like a turn, yet must stay out.
    completed("other-owner", owner_id=editor_user.id)
    completed("builtin-engine", execution_engine="builtin", engine_config_revision=None)
    completed("retired-profile", engine_config_revision="retired-profile-revision")
    completed("other-model", engine_model_config_id=str(uuid.uuid4()))
    completed("unbound-model", engine_model_config_id=None)
    completed("other-release", permission_snapshot_ref=json.dumps([str(uuid.uuid4()), fingerprint, role]))
    completed("other-role", permission_snapshot_ref=json.dumps([release_id, fingerprint, "viewer"]))
    completed("silent-turn", engine_text="")
    completed("elsewhere", conversation_id=_external_conversation(db, admin_user, ontology["id"], model).id)
    # A genuine earlier turn of the same conversation, owner, profile and scope.
    completed("earlier", goal="更早的一问", engine_text="更早的答案",
              created_at=db.get(ExecutionRun, first.id).created_at - timedelta(seconds=10))
    db.commit()

    fourth = _queued_turn(db, admin_user, conversation, "第四问", "turn-4")
    toy.script = [_Result("第四答")]
    _dispatch(fourth.id)

    # Only turns completed under the still-current authorization, oldest first.
    assert toy.requests[-1].history == (
        {"role": "user", "content": "更早的一问"}, {"role": "assistant", "content": "更早的答案"},
        {"role": "user", "content": "第一问"}, {"role": "assistant", "content": "第一答"},
    )


# ------------------------------------------------- run-scoped ontology token


def test_run_token_is_bound_to_a_live_lease_epoch_scope_and_ontology(
    db, editor_user, ontology, dsh, toy, kernel_sessions,
):
    ontology_id = ontology["id"]
    model = model_config(db, editor_user.id)
    conversation = _external_conversation(db, editor_user, ontology_id, model)
    run = _queued_turn(db, editor_user, conversation, "第一问", "turn-1")
    activation = external_engine._claim(run.id)
    assert activation is not None
    token = activation.request.run_token

    def authorize(*, run_id=run.id, secret=token, target=ontology_id):
        with TestSession() as session:
            return authorize_run_query(session, run_id, secret, target)

    db.expire_all()
    persisted = db.get(ExecutionRun, run.id)
    # Only a hash bound to the fencing epoch is stored.
    assert persisted.engine_access_hash == token_hash(run.id, persisted.lease_epoch, token)
    assert persisted.permission_snapshot_ref == read_scope(db, editor_user, ontology_id)
    assert authorize().id == editor_user.id
    # A forged secret, an unknown Run and another ontology's endpoint are refused alike.
    assert authorize(secret=token + "x") is None
    assert authorize(run_id=str(uuid.uuid4())) is None
    assert authorize(target=str(uuid.uuid4())) is None

    # The credential dies with the fencing epoch, the lease and the deadline.
    with overwritten(db, ExecutionRun, run.id, lease_epoch=persisted.lease_epoch + 1):
        assert authorize() is None
    for column in ("lease_expires_at", "deadline"):
        with overwritten(db, ExecutionRun, run.id, **{column: _past()}):
            assert authorize() is None

    # ... and with the owner's standing or the ontology's reachability.
    with overwritten(db, User, editor_user.id, is_active=False):
        assert authorize() is None
    menus = RoleMenuPermission(role="editor", menu_keys=[key for key in ALL_MENU_KEYS if key != "super_assistant"])
    db.add(menus)
    db.commit()
    assert authorize() is None
    db.delete(menus)
    db.commit()
    with overwritten(db, OntologyProject, ontology_id, current_release_id=None):
        assert authorize() is None

    # Still authorized, but no longer the frozen scope: a changed read
    # allowlist or a changed role re-issues nothing.
    profile = AgentProfile(ontology_id=ontology_id, allowed_object_type_ids=["ot-order"])
    db.add(profile)
    db.commit()
    assert authorize() is None
    db.delete(profile)
    db.commit()
    with overwritten(db, User, editor_user.id, role="viewer"):
        assert authorize() is None
    assert authorize().id == editor_user.id

    # The credential follows the Run's frozen model binding. An entry that was
    # disabled, or retargeted after admission, re-issues nothing.
    for withdrawn in ({"enabled": False}, {"api_base": "https://retargeted.invalid/v1"}):
        with overwritten(db, ModelConfig, model.id, **withdrawn):
            assert authorize() is None
    assert authorize().id == editor_user.id


# ------------------------------------------------- cancel evidence


def test_cancelling_before_the_engine_starts_closes_the_run_without_a_launch(
    client, db, admin_user, auth_headers, ontology, dsh, toy, kernel_sessions,
):
    lane = f"sa.execution.dsh.{admin_user.id}"
    conversation_id = _enrol(client, auth_headers, ontology["id"], model_config(db, admin_user.id))["id"]
    run_id = _create_run(client, auth_headers, conversation_id, "turn", "turn-1").json()["run_id"]
    cancelled = client.post(f"{PREFIX}/runs/{run_id}/cancel", headers={**auth_headers, **_matching("cancel-1", 1)},
                            json={"idempotency_key": "cancel-1"})
    assert cancelled.status_code == 202, cancelled.text
    assert (cancelled.json()["status"], cancelled.json()["version"]) == ("cancel_requested", 2)
    replay = client.post(f"{PREFIX}/runs/{run_id}/cancel", headers={**auth_headers, **_matching("cancel-1", 1)},
                         json={"idempotency_key": "cancel-1"})
    assert (replay.status_code, replay.json()["version"]) == (202, 2)

    # The cancel wake-up travels on the owner's DSH lane and closes the Run.
    db.commit()
    creation, wake = _outbox(db, run_id)
    assert (creation.subject, wake.subject) == (lane, lane)
    _publish(wake)
    db.expire_all()
    run = db.get(ExecutionRun, run_id)
    assert (run.status, run.cancel_reason, run.engine_started_at) == ("cancelled", "user", None)
    closing = _events(db, run_id, "run.status_changed")[-1].payload
    assert (closing["from"], closing["to"], closing["reason"]) == ("cancel_requested", "cancelled", "engine_never_started")
    assert len(_events(db, run_id, "run.cancel_requested")) == 1
    assert toy.requests == []
    assert db.query(ExecutionCall).filter_by(run_id=run_id).count() == 0
    projected = _assistant_message(db, conversation_id)
    assert (projected.id, projected.content, projected.status) == (f"dsh-run-{run_id}", "", "cancelled")

    # The scheduler reaches the same closed state when the wake-up never arrived.
    second_id = _create_run(client, auth_headers, conversation_id, "again", "turn-2").json()["run_id"]
    client.post(f"{PREFIX}/runs/{second_id}/cancel", headers={**auth_headers, **_matching("cancel-2", 1)},
                json={"idempotency_key": "cancel-2"})
    assert expire_due_runs_once(db) == 1
    db.expire_all()
    second = db.get(ExecutionRun, second_id)
    assert (second.status, second.cancel_reason) == ("cancelled", "user")
    assert toy.requests == []


@pytest.mark.parametrize("stop_confirmed", [True, False], ids=["stop-observed", "stop-unconfirmed"])
def test_cancelling_a_started_engine_records_only_the_observed_stop(
    client, db, admin_user, auth_headers, ontology, dsh, toy, kernel_sessions, stop_confirmed,
):
    hold = _Hold()
    # The engine keeps streaming after the cancel arrives.
    toy.script = ["已生成的片段", hold, "取消之后仍然到达的片段"]
    toy.stop_confirmed = stop_confirmed
    ontology_id = ontology["id"]
    conversation_id = _enrol(client, auth_headers, ontology_id, model_config(db, admin_user.id))["id"]
    run_id = _create_run(client, auth_headers, conversation_id, "turn", "turn-1").json()["run_id"]
    message = {"run_id": run_id, "command_id": "unit-dispatch", "message_ref": f"run://{run_id}"}
    db.commit()

    async def scenario():
        activation = asyncio.create_task(_deliver(message))
        await asyncio.wait_for(hold.reached.wait(), timeout=10)
        # A redelivered message while the engine is live changes nothing.
        await _deliver(message)
        view = await asyncio.to_thread(client.get, f"{PREFIX}/runs/{run_id}", headers=auth_headers)
        response = await asyncio.to_thread(
            client.post, f"{PREFIX}/runs/{run_id}/cancel",
            headers={**auth_headers, **_matching("cancel-1", view.json()["version"])},
            json={"idempotency_key": "cancel-1"},
        )
        assert response.status_code == 202, response.text
        assert response.json()["status"] == "cancel_requested"
        # The credential dies with the fencing epoch, before any stop is observed.
        with TestSession() as session:
            assert authorize_run_query(session, run_id, toy.requests[0].run_token, ontology_id) is None
        hold.released.set()
        await asyncio.wait_for(activation, timeout=10)

    asyncio.run(scenario())

    db.expire_all()
    run = db.get(ExecutionRun, run_id)
    call = db.query(ExecutionCall).filter_by(run_id=run_id).one()
    attempt = db.query(ExecutionAttempt).filter_by(call_id=call.id).one()
    projected = _assistant_message(db, conversation_id)
    # Text that arrived after the cancel was dropped; the observed prefix is kept.
    assert run.engine_text == "已生成的片段"
    assert (run.engine_access_hash, run.lease_owner) == (None, None)
    assert (projected.id, projected.content, projected.completed_at) == (f"dsh-run-{run_id}", "已生成的片段", None)
    assert _events(db, run_id, "assistant.message") == []
    assert (len(toy.requests), toy.stops) == (1, [run_id])
    last = _events(db, run_id, "run.status_changed")[-1].payload
    assert (last["from"], last["to"]) == ("cancel_requested", run.status)
    if stop_confirmed:
        assert (run.status, run.cancel_reason, run.wait_reason) == ("cancelled", "user", None)
        assert (call.status, call.outcome, call.manual_attention) == ("closed", "cancelled_confirmed", False)
        assert attempt.provider_status == "cancelled_confirmed"
        assert (projected.status, last["reason"]) == ("cancelled", "engine_stopped")
        assert _events(db, run_id, "run.cancel_timeout") == []
    else:
        # An unobserved stop is never reported as a clean cancellation.
        assert (run.status, run.wait_reason) == ("failed", "engine_stop_unconfirmed")
        assert (call.status, call.outcome, call.manual_attention) == ("reconciling", "outcome_unknown", True)
        assert attempt.provider_status == "outcome_unknown"
        assert (projected.status, last["reason"]) == ("error", "engine_stop_unconfirmed")


# ------------------------------------------------- loss and recovery


def test_lost_worker_is_fenced_as_interrupted_and_never_relaunched(db, admin_user, ontology, dsh, toy, kernel_sessions):
    policy = ExecutionPolicy(stuck_detector=timedelta(seconds=1))
    conversation = _external_conversation(db, admin_user, ontology["id"], model_config(db, admin_user.id))
    run = _queued_turn(db, admin_user, conversation, "turn", "turn-1")
    outbox_before = {row.command_id for row in _outbox(db, run.id)}
    activation = external_engine._claim(run.id)
    token = activation.request.run_token
    # The worker vanishes: its lease lapses without any progress.
    db.expire_all()
    lost = db.get(ExecutionRun, run.id)
    lost.lease_expires_at = lost.updated_at = _past()
    db.commit()

    assert recover_stuck_runs_once(db, policy=policy) == 1
    db.expire_all()
    fenced = db.get(ExecutionRun, run.id)
    assert (fenced.status, fenced.wait_reason) == ("failed", "engine_interrupted")
    assert (fenced.lease_epoch, fenced.lease_owner, fenced.engine_access_hash) == (activation.lease.epoch + 1, None, None)
    call = db.query(ExecutionCall).filter_by(run_id=run.id).one()
    assert (call.status, call.outcome, call.manual_attention) == ("reconciling", "outcome_unknown", True)
    assert db.query(ExecutionAttempt).filter_by(call_id=call.id).one().provider_status == "outcome_unknown"
    assert _assistant_message(db, conversation.id).status == "error"
    last = _events(db, run.id, "run.status_changed")[-1].payload
    assert (last["from"], last["to"], last["reason"], last["actor"]) == ("active", "failed", "engine_interrupted", "system")
    with TestSession() as session:
        assert authorize_run_query(session, run.id, token, ontology["id"]) is None

    # Losing the lease is not proof that the engine exited: nothing asks for a
    # new activation, and a redelivered message changes nothing.
    assert {row.command_id for row in _outbox(db, run.id)} == outbox_before
    version = fenced.version
    _dispatch(run.id)
    assert toy.requests == []
    assert recover_stuck_runs_once(db, policy=policy) == 0
    db.expire_all()
    assert db.get(ExecutionRun, run.id).version == version


def test_queued_run_with_a_lost_dispatch_is_woken_on_its_lane_and_never_fenced(
    db, admin_user, ontology, dsh, toy, kernel_sessions, monkeypatch,
):
    # Advance the kernel clock instead of backdating rows, so the Run keeps the
    # timestamps the application itself assigned.
    offset = [timedelta(0)]
    real_now = store._now
    for module in (store, recovery, external_engine):
        monkeypatch.setattr(module, "_now", lambda: real_now() + offset[0])

    def advance(seconds):
        offset[0] = timedelta(seconds=seconds)
        db.expire_all()

    conversation = _external_conversation(db, admin_user, ontology["id"], model_config(db, admin_user.id))
    run = _queued_turn(db, admin_user, conversation, "turn", "turn-1")
    created = {row.command_id for row in _outbox(db, run.id)}

    # Under thirty seconds without a start the scanner leaves the Run alone.
    advance(29)
    assert recover_stuck_runs_once(db) == 0
    assert {row.command_id for row in _outbox(db, run.id)} == created

    # From thirty seconds it re-enqueues the wake-up on the DSH lane, minutes
    # before the deadline would expire the Run, and it takes no lease.
    advance(31)
    assert expire_due_runs_once(db) == 0
    assert recover_stuck_runs_once(db) == 1
    db.expire_all()
    woken = db.get(ExecutionRun, run.id)
    assert (woken.status, woken.engine_started_at) == ("queued", None)
    assert (woken.lease_owner, woken.lease_expires_at, woken.lease_epoch) == (None, None, 0)
    creation, wake = _outbox(db, run.id)
    assert (creation.subject, wake.subject, wake.message_ref) == (
        f"sa.execution.dsh.{admin_user.id}", f"sa.execution.dsh.{admin_user.id}", f"run://{run.id}",
    )
    assert wake.command_id not in created

    # A lease held on a never-started Run defers the claim, which is why the
    # scanner must not take one: the wake-up would be consumed for nothing.
    store.acquire_lease(db, run_id=run.id, worker_id="kernel:recovery", ttl=timedelta(seconds=30))
    db.commit()
    _publish(wake)
    assert toy.requests == []
    # Once it lapses the same wake-up activates the engine exactly once.
    advance(62)
    toy.script = [_Result("迟到的唤醒")]
    _publish(wake)
    db.expire_all()
    assert (len(toy.requests), db.get(ExecutionRun, run.id).status) == (1, "completed")

    # Past the deadline a never-started Run is expired, not re-woken.
    advance(0)
    late = _queued_turn(db, admin_user, conversation, "turn", "turn-2")
    advance(301)
    assert recover_stuck_runs_once(db) == 0
    assert expire_due_runs_once(db) == 1
    db.expire_all()
    assert (db.get(ExecutionRun, late.id).status, len(toy.requests)) == ("expired", 1)


def test_deadline_expiry_revokes_the_token_before_any_stop_is_observed(
    db, admin_user, ontology, dsh, toy, kernel_sessions,
):
    conversation = _external_conversation(db, admin_user, ontology["id"], model_config(db, admin_user.id))
    # Never started: the deadline expires the Run outright.
    queued = _queued_turn(db, admin_user, conversation, "第一问", "turn-1")
    db.expire_all()
    db.get(ExecutionRun, queued.id).deadline = _past()
    db.commit()
    assert expire_due_runs_once(db) == 1
    db.expire_all()
    expired = db.get(ExecutionRun, queued.id)
    assert (expired.status, expired.engine_started_at) == ("expired", None)
    assert _events(db, queued.id, "run.status_changed")[-1].payload["reason"] == "engine_never_started"

    # Started: the deadline only requests a stop. The credential, the lease and
    # the epoch move at once, so the engine loses ontology access immediately.
    started = _queued_turn(db, admin_user, conversation, "第二问", "turn-2")
    activation = external_engine._claim(started.id)
    db.expire_all()
    db.get(ExecutionRun, started.id).deadline = _past()
    db.commit()
    assert expire_due_runs_once(db) == 1
    db.expire_all()
    run = db.get(ExecutionRun, started.id)
    assert (run.status, run.cancel_reason) == ("cancel_requested", "deadline")
    assert (run.engine_access_hash, run.lease_owner) == (None, None)
    assert run.lease_epoch == activation.lease.epoch + 1
    with TestSession() as session:
        assert authorize_run_query(session, started.id, activation.request.run_token, ontology["id"]) is None
    # Inside the cancel grace nothing is closed.
    assert expire_due_runs_once(db) == 0
    db.get(ExecutionRun, started.id).cancel_deadline = _past()
    db.commit()
    assert expire_due_runs_once(db) == 1
    db.expire_all()
    run = db.get(ExecutionRun, started.id)
    # No worker observed the engine stopping, so the Run must not read as expired.
    assert (run.status, run.wait_reason) == ("failed", "engine_stop_unconfirmed")
    call = db.query(ExecutionCall).filter_by(run_id=started.id).one()
    assert (call.status, call.outcome, call.manual_attention) == ("reconciling", "outcome_unknown", True)
    assert [event.payload["run_terminal_status"] for event in _events(db, started.id, "run.cancel_timeout")] == ["failed"]
    assert (toy.requests, toy.stops) == ([], [])

    # Terminal: both scanners stay silent and a redelivered message changes nothing.
    version = run.version
    assert expire_due_runs_once(db) == 0
    assert recover_stuck_runs_once(db, policy=ExecutionPolicy(stuck_detector=timedelta(seconds=1))) == 0
    _dispatch(started.id)
    assert toy.requests == []
    db.expire_all()
    assert db.get(ExecutionRun, started.id).version == version


def test_claim_fails_closed_when_the_engine_the_model_or_the_read_access_withdrew(
    db, admin_user, ontology, dsh, toy, kernel_sessions, monkeypatch,
):
    model = model_config(db, admin_user.id)
    conversation = _external_conversation(db, admin_user, ontology["id"], model)
    # The deployment lost its engine runtime after the Run was queued.
    retired = _queued_turn(db, admin_user, conversation, "turn", "turn-1")
    monkeypatch.setattr(external_engine, "dsh_runtime", lambda: None)
    _dispatch(retired.id)
    db.expire_all()
    run = db.get(ExecutionRun, retired.id)
    assert (run.status, run.wait_reason) == ("failed", "engine_unavailable")

    # The runtime is back, but the entry behind the Run's frozen binding was disabled.
    monkeypatch.setattr(external_engine, "dsh_runtime", lambda: RUNTIME)
    disabled = _queued_turn(db, admin_user, conversation, "turn", "turn-2")
    db.get(ModelConfig, model.id).enabled = False
    db.commit()
    _dispatch(disabled.id)
    db.expire_all()
    run = db.get(ExecutionRun, disabled.id)
    assert (run.status, run.wait_reason) == ("failed", "dsh_model_unavailable")

    # The entry is eligible again, but it was retargeted while the Run sat in
    # the queue: the revision the Run froze is no longer the entry's.
    db.get(ModelConfig, model.id).enabled = True
    db.commit()
    retargeted = _queued_turn(db, admin_user, conversation, "turn", "turn-3")
    db.get(ModelConfig, model.id).api_base = "https://retargeted.invalid/v1"
    db.commit()
    _dispatch(retargeted.id)
    db.expire_all()
    run = db.get(ExecutionRun, retargeted.id)
    assert (run.status, run.wait_reason) == ("failed", "dsh_model_unavailable")

    # The model is intact, but the ontology no longer has a current release.
    revoked = _queued_turn(db, admin_user, conversation, "turn", "turn-4")
    db.get(OntologyProject, ontology["id"]).current_release_id = None
    db.commit()
    _dispatch(revoked.id)
    db.expire_all()
    run = db.get(ExecutionRun, revoked.id)
    assert (run.status, run.wait_reason) == ("failed", "engine_access_revoked")

    # No Run ever reached an engine or opened a Call.
    refused = [retired.id, disabled.id, retargeted.id, revoked.id]
    assert (toy.requests, toy.configs) == ([], [])
    assert db.query(ExecutionCall).filter(ExecutionCall.run_id.in_(refused)).count() == 0
    assert [message.status for message in db.query(SuperAssistantMessage).filter_by(
        conversation_id=conversation.id, role="assistant",
    )] == ["error"] * 4


# ------------------------------------------------- the model binding of a Run


def test_a_queued_run_claims_with_the_current_key_of_an_unchanged_model(
    db, admin_user, ontology, dsh, toy, kernel_sessions,
):
    model = model_config(db, admin_user.id)
    conversation = _external_conversation(db, admin_user, ontology["id"], model)
    queued = _queued_turn(db, admin_user, conversation, "turn", "turn-1")
    revision = db.get(ExecutionRun, queued.id).engine_config_revision

    # Model Management: rotating the key withdraws the entry until it is tested
    # and enabled again. That is its workflow, and the engine leaves it alone.
    rotated = config_service.update_model(db, model.id, ModelConfigUpdate(api_key="rotated-secret"))
    assert (rotated["enabled"], rotated["last_test_status"]) == (False, None)
    db.get(ModelConfig, model.id).last_test_status = "success"
    db.commit()
    assert config_service.set_enabled(db, model.id, True)["enabled"] is True
    assert dsh_model_revision(RUNTIME, db.get(ModelConfig, model.id)) == revision

    # The claim that follows is handed the key that is current now.
    toy.script = [_Result("回答")]
    _dispatch(queued.id)
    db.expire_all()
    assert db.get(ExecutionRun, queued.id).status == "completed"
    assert toy.configs == [DshConfig(UNIT_PROFILE.base_url, UNIT_PROFILE.model, UNIT_PROFILE.mcp_origin,
                                     SecretStr("rotated-secret"))]


def test_a_model_withdrawn_mid_flight_ends_the_run_and_its_ontology_access(
    db, editor_user, ontology, dsh, toy, kernel_sessions,
):
    hold = _Hold()
    toy.script = ["已生成的片段", hold, "撤销之后仍然到达的片段"]
    model = model_config(db, editor_user.id)
    ontology_id = ontology["id"]
    conversation = _external_conversation(db, editor_user, ontology_id, model)
    run = _queued_turn(db, editor_user, conversation, "turn", "turn-1")
    message = {"run_id": run.id, "command_id": "unit-dispatch", "message_ref": f"run://{run.id}"}
    db.commit()

    async def scenario():
        activation = asyncio.create_task(_deliver(message))
        await asyncio.wait_for(hold.reached.wait(), timeout=10)
        token = toy.requests[0].run_token

        def authorize():
            with TestSession() as session:
                return authorize_run_query(session, run.id, token, ontology_id)

        assert authorize().id == editor_user.id
        # Model Management disables the entry while the engine is running.
        with TestSession() as session:
            config_service.set_enabled(session, model.id, False)
        # Ontology access is withdrawn at once, before anything observes a stop.
        assert authorize() is None
        hold.released.set()
        await asyncio.wait_for(activation, timeout=10)

    asyncio.run(scenario())

    db.expire_all()
    finished = db.get(ExecutionRun, run.id)
    # Text that arrived after the withdrawal is dropped; the observed prefix is kept.
    assert (finished.status, finished.wait_reason, finished.engine_text) == ("failed", "dsh_model_unavailable", "已生成的片段")
    assert (finished.engine_access_hash, finished.lease_owner, finished.lease_expires_at) == (None, None, None)
    closing = _events(db, run.id, "run.status_changed")[-1].payload
    assert (closing["from"], closing["to"], closing["reason"]) == ("active", "failed", "dsh_model_unavailable")
    assert _events(db, run.id, "assistant.message") == []
    projected = _assistant_message(db, conversation.id)
    assert (projected.id, projected.content, projected.status, projected.completed_at) == (
        f"dsh-run-{run.id}", "已生成的片段", "error", None,
    )
    assert toy.stops == [run.id]


def test_the_key_is_decrypted_only_when_a_run_is_claimed(
    client, db, admin_user, auth_headers, ontology, dsh, toy, kernel_sessions, monkeypatch,
):
    model = model_config(db, admin_user.id)
    decrypts = []
    decrypt = encryption_service.decrypt
    monkeypatch.setattr(encryption_service, "decrypt",
                        lambda ciphertext: (decrypts.append(ciphertext), decrypt(ciphertext))[1])

    # Listing, enrolling, rebinding and admitting read metadata, never the key.
    assert client.get(f"{PREFIX}/execution-engines", headers=auth_headers).status_code == 200
    conversation_id = _enrol(client, auth_headers, ontology["id"], model)["id"]
    rebound = client.patch(f"{PREFIX}/conversations/{conversation_id}", headers=auth_headers,
                           json={"model_config_id": model.id})
    assert rebound.status_code == 200

    def turn(name):
        run_id = _create_run(client, auth_headers, conversation_id, name, name).json()["run_id"]
        db.commit()
        return run_id

    # A claim refused for another reason does not reach the stored key either.
    without_runtime = turn("no-runtime")
    monkeypatch.setattr(external_engine, "dsh_runtime", lambda: None)
    _dispatch(without_runtime)
    monkeypatch.setattr(external_engine, "dsh_runtime", lambda: RUNTIME)
    withdrawn = turn("withdrawn")
    db.expire_all()
    db.get(ModelConfig, model.id).enabled = False
    db.commit()
    _dispatch(withdrawn)
    # Reading what happened needs the model's metadata, not its key.
    view = client.get(f"{PREFIX}/runs/{withdrawn}", headers=auth_headers)
    assert (view.status_code, view.json()["status"], view.json()["wait_reason"]) == (200, "failed", "dsh_model_unavailable")
    assert decrypts == []

    # Exactly one decryption, for the Run that was actually activated.
    db.get(ModelConfig, model.id).enabled = True
    db.commit()
    toy.script = [_Result("答")]
    _dispatch(turn("activated"))
    assert decrypts == [model.api_key_encrypted]
    assert toy.configs == [UNIT_PROFILE]
