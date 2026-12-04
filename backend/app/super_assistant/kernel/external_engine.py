"""Run lifecycle for single-shot external execution engines."""
from __future__ import annotations

import asyncio
import logging
import secrets
import uuid
from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy import select

from app.auth.models import User
from app.shared.database import SessionLocal
from app.super_assistant.dsh_adapter import DshAdapter
from app.super_assistant.engines import (
    EngineAdapter, EngineHandle, EngineRequest, activate_dsh_model, bound_dsh_model, dsh_runtime, read_scope, token_hash,
)
from app.super_assistant.models import SuperAssistantConversation, SuperAssistantMessage

from .contracts import ContractError, TERMINAL_RUN_STATUSES
from .models import ExecutionAttempt, ExecutionCall, ExecutionRun
from .store import CANCEL_GRACE, LeaseToken, _as_utc, _lock_run, _now, append_event, assert_lease, acquire_lease

logger = logging.getLogger(__name__)
LEASE_TTL = timedelta(seconds=15)
_POLL_SECONDS = 0.5
_CANCEL_PENDING = {"cancel_requested", "cancelling"}
_MAX_TEXT_BYTES = 128 * 1024
_HISTORY_BYTES = 64 * 1024


@dataclass(slots=True)
class Activation:
    lease: LeaseToken
    request: EngineRequest
    adapter: EngineAdapter


def _event(db, run, kind, payload, *, actor="worker", lease=None):
    key = f"engine:{run.id}:{run.next_event_seq}"
    return append_event(db, run, event_type=kind, payload=payload, actor={"kind": actor},
                        command_id=key, idempotency_key=key, lease=lease)


def _transition(db, run, status, reason, *, actor="worker") -> None:
    before, run.status = run.status, status
    run.version += 1
    _event(db, run, "run.status_changed", {
        "from": before, "to": status, "reason": reason, "actor": actor, "version": run.version,
    }, actor=actor)


def _call(db, run):
    return db.scalar(select(ExecutionCall).where(ExecutionCall.run_id == run.id, ExecutionCall.call_index == 0))


def _finish(db, run, status, reason, *, actor="worker", stopped=True) -> None:
    """Close and project under the Run lock. These writes commit together."""
    now = _now()
    call = _call(db, run)
    if call is not None:
        outcome = {"completed": "completed", "failed": "failed"}.get(status, "cancelled_confirmed")
        call.status, call.outcome = ("closed", outcome) if stopped else ("reconciling", "outcome_unknown")
        call.manual_attention = not stopped
        attempt = db.scalar(select(ExecutionAttempt).where(ExecutionAttempt.call_id == call.id))
        _event(db, run, "call.outcome_changed", {
            "call_id": call.id, "status": call.status, "outcome": call.outcome,
            "evidence_ref": None, "connector_id": None, "provider_event_id": None,
        }, actor=actor)
        attempt.provider_status = outcome if stopped else "outcome_unknown"
        attempt.finished_at = now
        attempt.result_ref = f"message:dsh-run-{run.id}" if status == "completed" else None
        attempt.error_ref = None if status == "completed" else reason
        _event(db, run, "attempt.result", {
            "attempt_id": attempt.id, "provider_status": attempt.provider_status,
            "result_ref": attempt.result_ref, "error_ref": attempt.error_ref,
            "safe_to_retry": False, "token_usage_ref": None, "cost_ref": None,
        }, actor=actor)
        if status == "completed":
            _event(db, run, "assistant.message", {
                "attempt_id": attempt.id, "message_ref": attempt.result_ref,
            }, actor=actor)
    message_status = {"completed": "complete", "cancelled": "cancelled", "expired": "error", "failed": "error"}[status]
    db.add(SuperAssistantMessage(
        id=f"dsh-run-{run.id}", conversation_id=run.conversation_id, role="assistant",
        content=run.engine_text or "", status=message_status, created_at=now,
        completed_at=now if status == "completed" else None,
    ))
    run.wait_reason = reason if status == "failed" else None
    run.finished_at = now
    run.engine_access_hash = None
    run.lease_owner = run.lease_expires_at = None
    _transition(db, run, status, reason, actor=actor)


def expire_external_run(db, run, now) -> bool:
    if run.status in _CANCEL_PENDING:
        if run.engine_started_at is None:
            status = "expired" if run.cancel_reason == "deadline" else "cancelled"
            _finish(db, run, status, "engine_never_started", actor="system")
            return True
        if not run.cancel_deadline or _as_utc(run.cancel_deadline) > now:
            return False
        call = _call(db, run)
        _event(db, run, "run.cancel_timeout", {
            "reason": run.cancel_reason, "cancel_deadline": run.cancel_deadline.isoformat(),
            "unresolved_call_ids": [call.id] if call else [], "run_terminal_status": "failed",
        }, actor="system")
        _finish(db, run, "failed", "engine_stop_unconfirmed", actor="system", stopped=False)
        return True
    if run.deadline is None or _as_utc(run.deadline) > now:
        return False
    call = _call(db, run)
    _event(db, run, "run.expiry_requested", {
        "reason": "deadline", "deadline": run.deadline.isoformat(),
        "unresolved_call_ids": [call.id] if call else [],
    }, actor="system")
    run.cancel_reason = "deadline"
    if run.engine_started_at is None:
        _finish(db, run, "expired", "engine_never_started", actor="system")
    else:
        run.engine_access_hash = None
        run.lease_epoch += 1
        run.lease_owner = run.lease_expires_at = None
        run.cancel_deadline = now + CANCEL_GRACE
        _transition(db, run, "cancel_requested", "deadline", actor="system")
    return True


def fence_lost_engine(db, run) -> None:
    """Losing the lease revokes access, but is not proof of process exit."""
    run.lease_epoch += 1
    _finish(db, run, "failed", "engine_interrupted", actor="system", stopped=False)


def _history(db, run) -> tuple[dict[str, str], ...]:
    prior = db.execute(select(ExecutionRun.goal, ExecutionRun.engine_text).where(
        ExecutionRun.id != run.id,
        ExecutionRun.conversation_id == run.conversation_id,
        ExecutionRun.owner_id == run.owner_id,
        ExecutionRun.execution_engine == run.execution_engine,
        ExecutionRun.engine_config_revision == run.engine_config_revision,
        ExecutionRun.engine_model_config_id == run.engine_model_config_id,
        ExecutionRun.permission_snapshot_ref == run.permission_snapshot_ref,
        ExecutionRun.status == "completed",
    ).order_by(ExecutionRun.created_at.desc(), ExecutionRun.id.desc()).limit(8))
    turns = []
    remaining = _HISTORY_BYTES
    for goal, text in prior:
        if not text:
            continue
        remaining -= len(goal.encode()) + len(text.encode())
        if remaining < 0:
            break
        turns.append(({"role": "user", "content": goal}, {"role": "assistant", "content": text}))
    return tuple(message for turn in reversed(turns) for message in turn)


def _binding_reason(db, run) -> str | None:
    """Why the Run can no longer run on its engine and model; None while it can.

    Metadata only. The model is rechecked against the revision frozen at
    admission, so a disabled, deleted or retargeted entry ends the Run.
    """
    runtime = dsh_runtime()
    if runtime is None:
        return "engine_unavailable"
    return None if bound_dsh_model(db, run, runtime) is not None else "dsh_model_unavailable"


def _claim(run_id: str) -> Activation | None:
    with SessionLocal.begin() as db:
        try:
            run = _lock_run(db, run_id)
        except KeyError:
            return None
        if run.status in TERMINAL_RUN_STATUSES or expire_external_run(db, run, _now()):
            return None
        if run.status != "queued" or run.engine_started_at is not None:
            return None
        # A recovery scanner may still hold a short lease on a never-started
        # Run. It does not acquire one for the external branch.
        if run.lease_expires_at and _as_utc(run.lease_expires_at) > _now():
            return None
        runtime = dsh_runtime()
        if runtime is None:
            _finish(db, run, "failed", "engine_unavailable")
            return None
        model = bound_dsh_model(db, run, runtime)
        if model is None:
            _finish(db, run, "failed", "dsh_model_unavailable")
            return None
        conversation = db.get(SuperAssistantConversation, run.conversation_id)
        scope = read_scope(db, db.get(User, run.owner_id), run.ontology_id) if run.ontology_id else None
        if (scope is None or conversation is None or conversation.owner_id != run.owner_id
                or conversation.execution_engine != run.execution_engine
                or conversation.execution_ontology_id != run.ontology_id or conversation.status != "active"):
            _finish(db, run, "failed", "engine_access_revoked")
            return None
        # Activation: the one point where a DSH credential is decrypted, after
        # every other reason to refuse the Run has been ruled out.
        try:
            config = activate_dsh_model(runtime, model)
        except ContractError:
            _finish(db, run, "failed", "dsh_model_unavailable")
            return None
        token = acquire_lease(db, run_id=run.id, worker_id=f"engine:{uuid.uuid4().hex}", ttl=LEASE_TTL)
        secret = secrets.token_urlsafe(32)
        run.engine_access_hash = token_hash(run.id, token.epoch, secret)
        run.engine_started_at = _now()
        run.permission_snapshot_ref = scope
        _transition(db, run, "active", "engine_activation")
        call = ExecutionCall(
            run_id=run.id, call_index=0, capability_key=f"execution_engine.{run.execution_engine}",
            capability_revision=1, input_snapshot_ref=f"run://{run.id}/goal",
            side_effect_class="read_only", authorization_snapshot_ref=scope,
            idempotency_key=f"engine:{run.id}", status="running", outcome="accepted",
        )
        db.add(call)
        db.flush()
        attempt = ExecutionAttempt(call_id=call.id, attempt_no=1, provider_status="started")
        db.add(attempt)
        db.flush()
        _event(db, run, "call.intent", {
            "call_id": call.id, "capability_key": call.capability_key, "capability_revision": 1,
            "input_snapshot_ref": call.input_snapshot_ref, "side_effect_class": "read_only",
            "idempotency_key": call.idempotency_key,
        }, lease=token)
        _event(db, run, "attempt.started", {
            "attempt_id": attempt.id, "provider_status": "started",
            "started_at": attempt.started_at.isoformat(), "request_ref": call.input_snapshot_ref,
        }, lease=token)
        return Activation(token, EngineRequest(run.id, run.goal, _history(db, run), run.ontology_id, secret), DshAdapter(config))


def _scope_unchanged(db, run) -> bool:
    scope = read_scope(db, db.get(User, run.owner_id), run.ontology_id)
    return scope is not None and scope == run.permission_snapshot_ref


def _keep_running(lease: LeaseToken) -> bool:
    with SessionLocal.begin() as db:
        run = _lock_run(db, lease.run_id)
        now = _now()
        if run.status != "active" or expire_external_run(db, run, now):
            return False
        assert_lease(run, lease)
        if not _scope_unchanged(db, run) or _binding_reason(db, run):
            return False
        if _as_utc(run.lease_expires_at) - now < LEASE_TTL / 2:
            run.lease_expires_at = now + LEASE_TTL
        return True


def _append_text(db, run, lease, text) -> None:
    current = run.engine_text or ""
    full = current + text
    if len(full.encode()) > _MAX_TEXT_BYTES or "\x00" in text:
        raise ContractError("invalid engine text")
    call = _call(db, run)
    attempt_id = db.scalar(select(ExecutionAttempt.id).where(ExecutionAttempt.call_id == call.id))
    offset = len(current)
    for start in range(0, len(text), 4096):
        delta = text[start:start + 4096]
        seq = run.next_event_seq
        _event(db, run, "assistant.delta", {
            "attempt_id": attempt_id, "delta_seq": seq, "content_ref": f"run://{run.id}/assistant/{seq}",
            "delta": delta, "text_offset": offset,
        }, lease=lease)
        run.engine_text_seq = seq
        offset += len(delta)
    run.engine_text = full


def _record_delta(lease: LeaseToken, text: str) -> bool:
    with SessionLocal.begin() as db:
        run = _lock_run(db, lease.run_id)
        if run.status != "active" or expire_external_run(db, run, _now()):
            return False
        assert_lease(run, lease)
        # Revoked text never reaches the user, whichever guard withdrew.
        if not _scope_unchanged(db, run) or _binding_reason(db, run):
            return False
        _append_text(db, run, lease, text)
        return True


def _close_owned_run(lease: LeaseToken, text: str | None, stopped: bool) -> None:
    with SessionLocal.begin() as db:
        run = _lock_run(db, lease.run_id)
        if run.status in TERMINAL_RUN_STATUSES:
            return
        expire_external_run(db, run, _now())
        if run.status in TERMINAL_RUN_STATUSES:
            return
        if run.status in _CANCEL_PENDING:
            if stopped:
                status = "expired" if run.cancel_reason == "deadline" else "cancelled"
                _finish(db, run, status, "engine_stopped")
            else:
                _finish(db, run, "failed", "engine_stop_unconfirmed", stopped=False)
            return
        try:
            assert_lease(run, lease)
        except ContractError:
            return  # A stale worker may stop its process, but cannot commit new facts.
        if not stopped:
            _finish(db, run, "failed", "engine_stop_unconfirmed", stopped=False)
        elif not _scope_unchanged(db, run):
            _finish(db, run, "failed", "engine_access_revoked")
        elif reason := _binding_reason(db, run):
            _finish(db, run, "failed", reason)
        elif (text is None or not text.strip() or not text.startswith(run.engine_text or "")
              or "\x00" in text or len(text.encode()) > _MAX_TEXT_BYTES):
            _finish(db, run, "failed", "engine_failed")
        else:
            suffix = text[len(run.engine_text or ""):]
            if suffix:
                _append_text(db, run, lease, suffix)
            _finish(db, run, "completed", "engine_result")


async def process_external_run(run_id: str) -> None:
    claim = await asyncio.to_thread(_claim, run_id)
    if claim is None:
        return
    handle: EngineHandle | None = None
    next_event: asyncio.Task | None = None
    final_text = None
    clean_exit = False
    try:
        if await asyncio.to_thread(_keep_running, claim.lease):
            handle = await claim.adapter.start(claim.request)
            loop = asyncio.get_running_loop()
            next_check = loop.time() + _POLL_SECONDS
            while True:
                if next_event is None:
                    next_event = asyncio.create_task(handle.next_event())
                done, _ = await asyncio.wait({next_event}, timeout=max(0, next_check - loop.time()))
                if loop.time() >= next_check:
                    if not await asyncio.to_thread(_keep_running, claim.lease):
                        break
                    next_check = loop.time() + _POLL_SECONDS
                if not done:
                    continue
                event, next_event = next_event.result(), None
                if event is None:
                    clean_exit = True
                    break
                if final_text is not None:
                    raise ContractError("output after engine result")
                if event.kind == "result":
                    final_text = event.text
                elif not await asyncio.to_thread(_record_delta, claim.lease, event.text):
                    break
    except Exception as exc:
        # Provider data and subprocess error text can contain credentials.
        logger.warning("External execution interrupted run=%s (%s)", run_id, type(exc).__name__)
    finally:
        if next_event is not None:
            next_event.cancel()
            await asyncio.gather(next_event, return_exceptions=True)
        stopped = handle is None or await handle.stop()
        await asyncio.to_thread(_close_owned_run, claim.lease, final_text if clean_exit else None, stopped)
