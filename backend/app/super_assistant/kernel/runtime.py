"""kernel.v1 最小可恢复激活循环。

该实现先把模型一步执行、结果 Artifact 和事件事实串成完整闭环；工具/远端
Connector 通过同一 Call 接口逐步接入，不把模型调用塞回 HTTP 请求线程。
"""
from __future__ import annotations

import hashlib
import json
import logging
import uuid
import asyncio
import threading
from dataclasses import dataclass
from datetime import datetime, timezone, timedelta

from sqlalchemy import select

from app.model_configs.llm_gateway import strip_think_content
from app.model_configs.selector import llm_call_kwargs, select_llm_model_config
from app.shared.database import SessionLocal
from app.super_assistant import delegation, provider
from app.super_assistant.engines import BUILTIN
from app.super_assistant.models import SuperAssistantConversation

from .external_engine import process_external_run

from .contracts import CallOutcome, CallStatus, ContractError, RunStatus
from .context import ContextCandidate, ContextPackPlanner, ContextTier, SourceRef
from .context_sources import collect_context_candidates, mark_selected_context_sources
from .reconciler import ReconcileAction, RemoteObservation, decide_reconciliation, normalize_remote_state
from .models import (
    Artifact,
    ExecutionEvent,
    ContextSnapshot,
    ExecutionAttempt,
    ExecutionCall,
    ExecutionRun,
    ExecutionStep,
    ExecutionTurn,
    InboxItem,
)
from .policies import ErrorEnvelope, ExecutionPolicy, SideEffectClass, requires_approval
from .artifacts import MAX_ARTIFACT_BYTES, validate_object_storage_ref
from .store import _add_outbox, _hash_payload, _now, acquire_lease, append_event, assert_lease, create_run, renew_lease
from .connectors import (
    MULTICA_TOOL_KEYS,
    ConnectorRegistry,
    McpToolConnector,
    MulticaToolConnector,
    PluginRunnerConnector,
    ProcessPluginConnector,
    TrustLevel,
    multica_config_digest_value,
    multica_config_for,
    multica_learned_remote_ref,
    multica_ref_metadata,
    stable_manifest_hash,
    verify_multica_ref_source,
)


# Implementations are registered by application bootstrap (and by tests).
# Capability snapshots remain the authorization source; this registry only
# resolves the already-selected transport implementation.
connector_registry = ConnectorRegistry()

logger = logging.getLogger(__name__)


def _renew_run_lease_once(run_id: str, token, ttl: timedelta) -> bool:
    """Renew a lease in an independent transaction while provider work runs.

    Provider calls must not hold the Run row lock.  A separate short-lived
    session lets the scheduler/recovery process observe the same lease epoch;
    if another worker fenced this token, renewal simply returns ``False`` and
    the owning activation will fail its next fenced write.
    """
    db = SessionLocal()
    try:
        renewed = renew_lease(db, token=token, ttl=ttl)
        db.commit()
        return renewed.epoch == token.epoch and renewed.owner == token.owner
    except Exception:
        db.rollback()
        return False
    finally:
        db.close()


async def _lease_heartbeat(run_id: str, token, policy: ExecutionPolicy, stop: asyncio.Event) -> None:
    """Keep a long provider/model step fenced until it yields or completes."""
    interval = max(0.5, policy.heartbeat_interval.total_seconds())
    ttl = max(policy.lease_ttl, policy.heartbeat_interval * 3)
    while True:
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
            return
        except asyncio.TimeoutError:
            ok = await asyncio.to_thread(_renew_run_lease_once, run_id, token, ttl)
            if not ok:
                logger.warning("lease heartbeat lost for run=%s owner=%s epoch=%s", run_id, token.owner, token.epoch)
                return


def _child_cancelled(run_id: str) -> bool:
    """Read a child Run's control state without sharing the worker Session."""
    db = SessionLocal()
    try:
        run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id))
        return run is None or run.status in {
            RunStatus.CANCEL_REQUESTED.value,
            RunStatus.CANCELLING.value,
            RunStatus.CANCELLED.value,
            RunStatus.EXPIRED.value,
        }
    finally:
        db.close()


async def _watch_child_cancel(run_id: str, cancel_event: threading.Event, stop: asyncio.Event) -> None:
    """Bridge durable parent/child cancellation into the Hub adapter contract."""
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=0.5)
            return
        except asyncio.TimeoutError:
            if await asyncio.to_thread(_child_cancelled, run_id):
                cancel_event.set()
                return


def _checksum(content: str) -> str:
    return "sha256:" + hashlib.sha256(content.encode("utf-8")).hexdigest()


def _bounded_ref(value: object, *, limit: int = 1000) -> str | None:
    """Accept provider references only when they fit the durable column.

    A remote response is untrusted input.  Silently truncating an opaque task
    id would point reconciliation at a different task, so oversized values
    are treated as unavailable and routed to the unknown/manual path instead
    of causing a DB error after the provider side effect has already happened.
    """
    if value is None:
        return None
    text = str(value)
    return text if len(text.encode("utf-8")) <= limit else None


def _bounded_provider_event_id(value: object) -> str | None:
    return _bounded_ref(value, limit=255)


def _control_outcome(status: str) -> tuple[str, str]:
    """Return durable Call/Attempt values when control preempts a worker."""
    if status in {RunStatus.CANCEL_REQUESTED.value, RunStatus.CANCELLING.value, RunStatus.CANCELLED.value, RunStatus.EXPIRED.value}:
        # A local cancel request is not evidence that a provider stopped. The
        # reconciliation path may later promote it to cancelled_confirmed.
        return CallOutcome.OUTCOME_UNKNOWN.value, "cancelled"
    return CallOutcome.OUTCOME_UNKNOWN.value, "interrupted"


def _close_controlled_model_call(db, run, call, attempt, *, reason: str, lease=None) -> None:
    """Close a model Call after pause/cancel without claiming a late success."""
    outcome, provider_status = _control_outcome(run.status)
    # Unknown control interruption is not proof of cancellation. Keep the
    # Call reconciling so cancel grace/manual attention can close it honestly.
    call.status, call.outcome = CallStatus.RECONCILING.value, outcome
    call.manual_attention = True
    _append_manual_attention(db, run, call, "control_interrupted")
    attempt.provider_status = provider_status
    attempt.safe_to_retry = False
    attempt.finished_at = attempt.finished_at or _now()
    append_event(
        db, run, event_type="call.outcome_changed",
        payload={"call_id": call.id, "status": call.status, "outcome": call.outcome, "evidence_ref": None, "connector_id": None, "provider_event_id": None},
        actor={"kind": "worker"}, command_id=f"control:{call.id}:outcome", idempotency_key=f"control-outcome:{call.id}", lease=lease,
    )
    append_event(
        db, run, event_type="attempt.result",
        payload={"attempt_id": attempt.id, "provider_status": attempt.provider_status, "result_ref": None, "error_ref": attempt.error_ref, "safe_to_retry": False, "token_usage_ref": None, "cost_ref": None},
        actor={"kind": "worker"}, command_id=f"control:{attempt.id}:result", idempotency_key=f"control-result:{attempt.id}", lease=lease,
    )


def _close_controlled_step(db, run, turn, step, *, reason: str, lease=None) -> None:
    close_reason = "cancelled" if reason in {RunStatus.CANCEL_REQUESTED.value, RunStatus.CANCELLING.value, RunStatus.CANCELLED.value, RunStatus.EXPIRED.value} else "paused"
    if step is not None and step.status != "closed":
        step.status, step.close_reason, step.closed_at = "closed", close_reason, _now()
        append_event(db, run, event_type="step.closed", payload={"step_id": step.id, "reason": close_reason}, actor={"kind": "worker"}, command_id=f"control:{step.id}:close", idempotency_key=f"control-step:{step.id}", lease=lease)
    if turn is not None and turn.status == "open":
        turn.status, turn.close_reason, turn.closed_at = "closed", close_reason, _now()
        append_event(db, run, event_type="turn.closed", payload={"turn_id": turn.id, "reason": close_reason}, actor={"kind": "worker"}, command_id=f"control:{turn.id}:close", idempotency_key=f"control-turn:{turn.id}", lease=lease)
    run.lease_owner, run.lease_expires_at = None, None


def _run_id(payload: dict) -> str:
    value = payload.get("run_id") or str(payload.get("message_ref", "")).removeprefix("run://")
    if not value:
        raise ValueError("execution message missing run_id")
    return str(value)


async def _invoke_model_with_retries(
    db, run, call, step, attempt, token, policy, call_kwargs, request_messages, tools,
):
    """Invoke the model with durable bounded Attempts and retry evidence."""
    current_attempt = attempt
    for index in range(policy.call_max_attempts):
        heartbeat_stop = asyncio.Event()
        heartbeat = asyncio.create_task(_lease_heartbeat(run.id, token, policy, heartbeat_stop))
        try:
            # Re-admit every retry after its durable Attempt commit. A cancel
            # can arrive in that gap and must prevent the next provider call.
            db.rollback(); db.begin()
            admission_run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run.id).with_for_update())
            if admission_run is None:
                raise RuntimeError("execution Run disappeared")
            if admission_run.status != RunStatus.ACTIVE.value:
                current_call = db.get(ExecutionCall, call.id)
                current_attempt = db.get(ExecutionAttempt, current_attempt.id)
                if current_call is not None and current_attempt is not None and current_call.status not in {CallStatus.CLOSED.value, CallStatus.RECONCILING.value}:
                    _close_controlled_model_call(db, admission_run, current_call, current_attempt, reason=admission_run.status, lease=None)
                db.commit()
                return {"content": "", "tool_calls": [], "_control_interrupted": True}, current_attempt.id if current_attempt is not None else attempt.id
            assert_lease(admission_run, token)
            db.commit()
            result = await asyncio.to_thread(provider.chat, call_kwargs, request_messages, tools)
        except Exception as exc:
            heartbeat_stop.set()
            await heartbeat
            db.rollback()
            db.begin()
            current_run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run.id).with_for_update())
            if current_run is None:
                raise
            current_call = db.get(ExecutionCall, call.id)
            current_attempt = db.get(ExecutionAttempt, current_attempt.id)
            if current_call is None or current_attempt is None:
                raise RuntimeError("model Call or Attempt disappeared")
            if current_run.status != RunStatus.ACTIVE.value:
                current_attempt.error_ref = str(exc)[:1000]
                _close_controlled_model_call(db, current_run, current_call, current_attempt, reason=current_run.status, lease=None)
                db.commit()
                return {"content": "", "tool_calls": [], "_control_interrupted": True}, current_attempt.id
            assert_lease(current_run, token)
            retryable = index + 1 < policy.call_max_attempts
            current_attempt.provider_status = "failed"
            current_attempt.error_ref = str(exc)[:1000]
            current_attempt.finished_at = _now()
            current_attempt.safe_to_retry = retryable
            append_event(
                db, current_run, event_type="attempt.result",
                payload={"attempt_id": current_attempt.id, "provider_status": "failed",
                         "result_ref": None, "error_ref": current_attempt.error_ref,
                         "safe_to_retry": retryable, "token_usage_ref": None, "cost_ref": None},
                actor={"kind": "worker"}, command_id=f"attempt:{current_attempt.id}:failure",
                idempotency_key=f"result:{current_attempt.id}", lease=token,
            )
            if not retryable:
                current_call.status, current_call.outcome = CallStatus.CLOSED.value, CallOutcome.FAILED.value
                append_event(
                    db, current_run, event_type="call.outcome_changed",
                    payload={"call_id": current_call.id, "status": current_call.status,
                             "outcome": current_call.outcome, "evidence_ref": None,
                             "connector_id": None, "provider_event_id": None},
                    actor={"kind": "worker"}, command_id=f"call:{current_call.id}:failed",
                    idempotency_key=f"outcome:{current_call.id}", lease=token,
                )
                db.commit()
                raise
            next_attempt = ExecutionAttempt(
                call_id=current_call.id, attempt_no=current_attempt.attempt_no + 1,
                provider_status="started", transport_request_ref=current_attempt.transport_request_ref,
            )
            db.add(next_attempt)
            db.flush()
            append_event(
                db, current_run, event_type="attempt.started",
                payload={"attempt_id": next_attempt.id, "provider_status": "started",
                         "request_ref": next_attempt.transport_request_ref or f"call:{current_call.id}",
                         "started_at": next_attempt.started_at.isoformat()},
                actor={"kind": "worker"}, command_id=f"attempt:{next_attempt.id}:start",
                idempotency_key=f"external-attempt-start:{next_attempt.id}", lease=token,
            )
            db.commit()
            current_attempt = next_attempt
            continue
        finally:
            if not heartbeat_stop.is_set():
                heartbeat_stop.set()
                await heartbeat
        return result, current_attempt.id
    raise RuntimeError("model retry loop exhausted")


async def process_execution_message(payload: dict) -> None:
    """Run one durable activation and continue its model loop until it yields.

    A Run is deliberately advanced in short, persisted Steps. Every model
    request gets its own Call/Attempt and the next request is only issued after
    the previous facts are committed. Waiting states close the current Turn;
    a later user input, approval decision, or connector observation wakes a
    fresh activation through the existing outbox path.
    """
    run_id = _run_id(payload)
    db = SessionLocal()
    try:
        run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id).with_for_update())
        terminal = {s.value for s in {RunStatus.CANCELLED, RunStatus.EXPIRED, RunStatus.COMPLETED, RunStatus.FAILED}}
        if run is None or run.status in terminal:
            db.rollback(); return
        if run.execution_engine != BUILTIN:
            # The external lifecycle takes its own, short Run transactions.
            db.rollback()
        else:
            await _process_builtin_run(db, run, run_id, payload, terminal)
            return
    finally:
        db.close()
    await process_external_run(run_id)


async def _process_builtin_run(db, run, run_id: str, payload: dict, terminal: set[str]) -> None:
    token = None
    try:
        if run.status not in {RunStatus.QUEUED.value, RunStatus.ACTIVE.value}:
            db.rollback(); return
        policy = _policy_for_run(run)
        token = acquire_lease(db, run_id=run.id, worker_id=f"kernel:{uuid.uuid4().hex[:12]}", ttl=policy.step_model_timeout + timedelta(seconds=30))
        before = run.status
        if before == RunStatus.QUEUED.value:
            run.status = RunStatus.ACTIVE.value; run.version += 1
            append_event(db, run, event_type="run.status_changed", payload={"from": before, "to": run.status, "reason": "activation", "actor": "worker", "version": run.version}, actor={"kind": "worker"}, command_id=str(payload.get("command_id") or uuid.uuid4()), idempotency_key=f"activate:{run.id}", lease=token)
            # First activation only: materialize the deployment-derived
            # default Multica profile inside this same short transaction (the
            # one that commits below, before any provider/model I/O — the
            # service takes the owner lock only on settings drift and never
            # does network work under it).  This keeps the tool menu below
            # and every later source freeze reading a settled projection.
            from app.super_assistant import multica_service

            multica_service.sync_deployment_default(db, run.owner_id)
        conversation = db.scalar(select(SuperAssistantConversation).where(SuperAssistantConversation.id == run.conversation_id))
        if conversation is None: raise RuntimeError("conversation missing for execution Run")
        # Read pending user inputs into this activation, but do not consume
        # them yet.  Consumption is part of the same transaction as the first
        # successful model result; a provider failure must leave the Inbox
        # item pending for a later activation.
        pending_input_ids: list[str] = []
        message_candidates = _collect_message_candidates(db, run, consume=False, pending_ids=pending_input_ids)
        delegation_tools = delegation.delegation_tools(db, run.owner_id)
        tools = [*delegation_tools, *_kernel_connector_tool_schemas(db, run.owner_id)]
        db.commit()
        binding = _binding_snapshot(run)
        if binding.get("binding_mode") == "assistant_child":
            await _process_assistant_child(db, run, token, policy, binding)
            return
        turn = _open_turn(db, run, trigger_ref=str(payload.get("message_ref") or f"run:{run.id}"), lease=token)
        db.commit()
        from sqlalchemy import func
        total_steps = db.scalar(select(func.count(ExecutionStep.id)).where(ExecutionStep.turn_id == turn.id)) or 0
        prior_turn_events = db.scalars(select(ExecutionEvent).where(ExecutionEvent.run_id == run.id, ExecutionEvent.event_type == "turn.started")).all()
        turn_started = any((event.payload or {}).get("turn_id") == turn.id for event in prior_turn_events)
        db.rollback()  # scalar() starts an implicit read transaction
        yielded = False
        for step_no in range(int(total_steps), policy.max_steps):
            db.begin()
            run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id).with_for_update())
            if run is None or run.status in terminal:
                db.rollback(); return
            if run.status != RunStatus.ACTIVE.value:
                db.rollback(); return
            assert_lease(run, token)
            turn = db.get(ExecutionTurn, turn.id)
            if turn is None: raise RuntimeError("execution Turn disappeared")
            step = ExecutionStep(turn_id=turn.id, step_no=step_no, status="open")
            db.add(step); db.flush()
            call = ExecutionCall(run_id=run.id, turn_id=turn.id, step_id=step.id, call_index=_next_call_index(db, run.id), capability_key="model.chat", capability_revision=1, input_snapshot_ref=f"run:{run.id}:context:{turn.turn_no}:{step_no}", side_effect_class="read_only", authorization_snapshot_ref=run.permission_snapshot_ref, idempotency_key=f"model:{run.id}:{turn.turn_no}:{step_no}", status="running", outcome="accepted", lease_epoch=token.epoch, lease_owner=token.owner, lease_expires_at=token.expires_at)
            db.add(call); db.flush()
            attempt = ExecutionAttempt(call_id=call.id, attempt_no=1, provider_status="started")
            db.add(attempt); db.flush()
            candidates = [ContextCandidate(SourceRef("run_goal", run.id, str(run.version), f"run://{run.id}/goal", "kernel.v1", "kernel.v1"), run.goal, ContextTier.REQUIRED, relevance=1.0, section="working")]
            candidates.extend(collect_context_candidates(db, run.owner_id, run.goal))
            pack = ContextPackPlanner().plan(candidates)
            mark_selected_context_sources(db, pack.source_refs)
            snapshot = ContextSnapshot(run_id=run.id, turn_id=turn.id, attempt_id=attempt.id, pack_hash=pack.pack_hash, source_refs=list(pack.source_refs), budget=pack.budget, policy_revision="kernel.v1", redaction_revision="kernel.v1")
            db.add(snapshot); db.flush()
            if not turn_started:
                append_event(db, run, event_type="turn.started", payload={"turn_id": turn.id, "turn_no": turn.turn_no, "trigger_ref": turn.trigger_ref or f"run:{run.id}"}, actor={"kind": "worker"}, command_id=f"turn:{turn.id}:start", idempotency_key=f"turn-start:{turn.id}", lease=token)
                turn_started = 1
            append_event(db, run, event_type="step.started", payload={"step_id": step.id, "step_no": step_no}, actor={"kind": "worker"}, command_id=f"step:{step.id}:start", idempotency_key=f"step-start:{step.id}", lease=token)
            append_event(db, run, event_type="call.intent", payload={"call_id": call.id, "capability_key": call.capability_key, "capability_revision": call.capability_revision, "input_snapshot_ref": call.input_snapshot_ref, "side_effect_class": call.side_effect_class, "idempotency_key": call.idempotency_key}, actor={"kind": "worker"}, command_id=f"call:{call.id}:intent", idempotency_key=f"call-intent:{call.id}", lease=token)
            append_event(db, run, event_type="context.snapshot", payload={"snapshot_id": snapshot.id, "pack_hash": snapshot.pack_hash, "source_refs": list(pack.source_refs)}, actor={"kind": "worker"}, command_id=f"step:{step.id}", idempotency_key=f"context:{snapshot.id}", lease=token)
            append_event(db, run, event_type="attempt.started", payload={"attempt_id": attempt.id, "provider_status": "started", "request_ref": f"context:{snapshot.id}", "started_at": attempt.started_at.isoformat()}, actor={"kind": "worker"}, command_id=f"attempt:{attempt.id}:start", idempotency_key=f"attempt-start:{attempt.id}", lease=token)
            attempt.transport_request_ref = f"context:{snapshot.id}"
            db.commit()
            config = select_llm_model_config(db=db, model_id=conversation.model_config_id, purpose_tags=("super_assistant",), allow_vlm=False)
            call_kwargs = llm_call_kwargs(config)
            if not call_kwargs: raise provider.ProviderError("没有可用的文本模型，请先配置模型")
            db.rollback(); db.begin()
            run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id).with_for_update()); assert run is not None; assert_lease(run, token)
            request_candidates, request_budget = _bound_request_candidates(
                message_candidates, context_content=pack.content,
            )
            request_messages = [candidate.as_message() for candidate in request_candidates]
            append_event(db, run, event_type="request.header", payload={"snapshot_id": snapshot.id, "pack_hash": snapshot.pack_hash, "model": str(call_kwargs.get("model") or "unknown"), "prompt_ref": "inline://kernel-system-prompt", "capability_snapshot_ref": "capability://kernel.v1", "context_budget": request_budget}, actor={"kind": "worker"}, command_id=f"step:{step.id}", idempotency_key=f"request:{attempt.id}", lease=token)
            db.commit()
            # ContextPack is the model-facing request view. Keep the durable
            # message history compact while injecting the current selected
            # sources for each Step.
            # Provider/model work can outlive the ordinary lease TTL.  Renew
            # the same fencing epoch in a separate DB session while awaiting
            # it; this prevents a long step from being mistaken for a stuck
            # Run and reclaimed by the recovery scanner.
            result, attempt_id = await _invoke_model_with_retries(
                db, run, call, step, attempt, token, policy,
                call_kwargs, request_messages, tools,
            )
            # Control commands may arrive while the provider is running.  A
            # late result is evidence for the Call, but it must never create
            # a new side effect or advance a paused/cancelled Run.
            db.rollback(); db.begin()
            current = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id).with_for_update())
            if current is None:
                db.rollback(); return
            if current.status != RunStatus.ACTIVE.value:
                late_call = db.get(ExecutionCall, call.id)
                late_attempt = db.get(ExecutionAttempt, attempt_id)
                late_turn = db.get(ExecutionTurn, turn.id)
                late_step = db.get(ExecutionStep, step.id)
                if late_call is not None and late_attempt is not None and late_call.status not in {CallStatus.CLOSED.value, CallStatus.RECONCILING.value}:
                    _close_controlled_model_call(db, current, late_call, late_attempt, reason=current.status, lease=None)
                _close_controlled_step(db, current, late_turn, late_step, reason=current.status, lease=None)
                db.commit()
                db.rollback(); return
            assert_lease(current, token)
            run = current
            tool_calls = result.get("tool_calls") or []
            wait = _wait_request(result, tool_calls)
            if tool_calls and wait is None:
                handled = False
                for tool_index, tool_call in enumerate(tool_calls):
                    if tool_call.get("name") == "delegate_to_assistant" and not handled:
                        invocation_ref = str(tool_call.get("id") or f"step:{step.id}:tool:{tool_index}")
                        delegate_result = _invoke_hub_delegation(
                            db, run, tool_call.get("arguments") or {},
                            invocation_ref=invocation_ref,
                        )
                        assistant_content = str(result.get("content") or "")
                        if assistant_content:
                            message_candidates.append(
                                _MessageCandidate("assistant", assistant_content, "assistant")
                            )
                        message_candidates.append(
                            _MessageCandidate("tool", delegate_result, "tool_result")
                        )
                        try:
                            delegate_payload = json.loads(delegate_result)
                        except (TypeError, ValueError, json.JSONDecodeError):
                            delegate_payload = {}
                        if delegate_payload.get("status") == "queued" and delegate_payload.get("child_run_id"):
                            wait = {"kind": "child_run", "reason": "delegation", "target_ref": str(delegate_payload["child_run_id"]), "input_ref": delegate_result}
                        elif delegate_payload.get("status") == "needs_input":
                            wait = {
                                "kind": "question_answer",
                                "reason": str(delegate_payload.get("reason") or "delegation_binding_required"),
                                "question_id": str(delegate_payload.get("question_id") or uuid.uuid4().hex),
                                "question": str(delegate_payload.get("question") or "请补充委派所需的业务绑定信息"),
                            }
                        handled = True; break
                if not handled:
                    tool_call = tool_calls[0]
                    wait = {
                        "kind": "external_event",
                        "reason": "connector_call",
                        "target_ref": str(tool_call.get("name") or "external"),
                        "input_ref": json.dumps({"message": str(run.goal), "arguments": tool_call.get("arguments") or {}}, ensure_ascii=False),
                    }
            content = strip_think_content(str(result.get("content") or ""))
            db.rollback()  # connector/tool adapters may have opened an implicit transaction
            db.begin(); run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id).with_for_update()); assert run is not None
            if run.status != RunStatus.ACTIVE.value:
                late_call = db.get(ExecutionCall, call.id)
                late_attempt = db.get(ExecutionAttempt, attempt_id)
                late_turn = db.get(ExecutionTurn, turn.id)
                late_step = db.get(ExecutionStep, step.id)
                if late_call is not None and late_attempt is not None and late_call.status not in {CallStatus.CLOSED.value, CallStatus.RECONCILING.value}:
                    _close_controlled_model_call(db, run, late_call, late_attempt, reason=run.status, lease=None)
                _close_controlled_step(db, run, late_turn, late_step, reason=run.status, lease=None)
                db.commit()
                db.rollback(); return
            assert_lease(run, token)
            call = db.get(ExecutionCall, call.id); attempt = db.get(ExecutionAttempt, attempt_id)
            artifact = _persist_assistant_artifact(db, run, call, attempt, content, token) if content else None
            _close_model_call(db, run, call, attempt, step, artifact, token)
            _consume_pending_inputs(db, run, pending_input_ids, token)
            pending_input_ids.clear()
            if wait is not None:
                _persist_waiting_state(db, run, turn, step, wait, token, call=call); db.commit(); yielded = True; break
            if not tool_calls:
                if not content: raise provider.ProviderError("模型未返回有效内容")
                step.status, step.close_reason, step.closed_at = "closed", "decision_complete", _now()
                append_event(db, run, event_type="step.closed", payload={"step_id": step.id, "reason": "decision_complete"}, actor={"kind": "worker"}, command_id=f"step:{step.id}:close", idempotency_key=f"step-close:{step.id}", lease=token)
                turn.status, turn.close_reason, turn.closed_at = "closed", "completed", _now()
                before = run.status; run.status, run.version, run.finished_at, run.wait_reason = "completed", run.version + 1, _now(), None
                append_event(db, run, event_type="turn.closed", payload={"turn_id": turn.id, "reason": "completed"}, actor={"kind": "worker"}, command_id=f"turn:{turn.id}:close", idempotency_key=f"turn-close:{turn.id}", lease=token)
                append_event(db, run, event_type="run.status_changed", payload={"from": before, "to": run.status, "reason": "goal_result", "actor": "worker", "version": run.version}, actor={"kind": "worker"}, command_id=f"run:{run.id}:complete", idempotency_key=f"complete:{run.id}", lease=token)
                run.lease_owner, run.lease_expires_at = None, None
                db.commit(); yielded = True; break
            # Tool result is fed into the next model step while this Turn stays open.
            step.status, step.close_reason, step.closed_at = "closed", "decision_complete", _now()
            db.commit()
        if not yielded:
            db.begin(); run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id).with_for_update()); assert run is not None; assert_lease(run, token)
            step = db.scalar(select(ExecutionStep).where(ExecutionStep.turn_id == turn.id).order_by(ExecutionStep.step_no.desc()))
            _persist_waiting_state(db, run, turn, step, {"kind": "resume", "reason": "max_steps"}, token); db.commit()
    except Exception as exc:
        db.rollback(); logger.exception("kernel Run %s execution failed", run_id); _mark_run_failed(run_id, exc, expected_token=token)


def _resolve_external_connector(db, run: ExecutionRun, call: ExecutionCall):
    """Resolve only an owner-scoped, enabled connector for a frozen Call.

    The registry is an implementation directory, never an authorization
    source. A database-backed remote agent is registered lazily so worker
    processes can recover after restart without relying on process-local
    bootstrap order.
    """
    target = str(call.target_ref or "").strip()
    if not target:
        return None
    # Persisted process plugins are owner-scoped and must pass both live
    # CapabilityRevision authorization and the plugin's DB call admission
    # counter before a child process is contacted.
    try:
        from app.super_assistant.models import SuperAssistantProcessPlugin
        from app.super_assistant.process_plugin_service import (
            _descriptor, _manifest, admit_plugin_call, capability_key,
            release_plugin_call,
        )
        plugin = db.scalar(select(SuperAssistantProcessPlugin).where(
            SuperAssistantProcessPlugin.owner_id == run.owner_id,
            SuperAssistantProcessPlugin.state == "enabled",
            SuperAssistantProcessPlugin.revision == int(call.capability_revision),
            (SuperAssistantProcessPlugin.id == target) | (SuperAssistantProcessPlugin.key == target),
        ))
        if plugin is not None:
            from app.shared.config import settings
            from app.shared.config import normalized_environment
            from app.super_assistant.process_plugin_service import _manifest_hash
            # The current install path only supports user_untrusted plugins.
            # Do not trust a mutable DB string to elevate a process plugin to
            # a future verified/platform tier; that tier needs a signed trust
            # root and a dedicated runner before it can be executable.
            if plugin.trust_level != TrustLevel.USER_UNTRUSTED.value:
                logger.error("refusing process plugin with unsupported trust level: %s", plugin.id)
                return None
            if normalized_environment(settings.environment) in {"production", "prod"} and plugin.trust_level == TrustLevel.USER_UNTRUSTED.value:
                logger.error("refusing user_untrusted process plugin in production: %s", plugin.id)
                return None
            # The database row is mutable storage, not an integrity source.
            # Recompute the complete manifest before constructing a host so a
            # direct edit to entrypoint, capabilities or any policy scope
            # cannot execute under an old digest after worker restart.
            actual_hash = _manifest_hash(plugin)
            if actual_hash != plugin.manifest_hash:
                from .capability_service import revoke_capability_revisions
                revoke_capability_revisions(
                    db, [capability_key(run.owner_id, plugin.key)],
                    revision=int(plugin.revision),
                )
                db.flush()
                logger.error("refusing process plugin with manifest integrity mismatch: %s", plugin.id)
                return None
            capability = _capability_snapshot(
                db, capability_key(run.owner_id, plugin.key), int(plugin.revision),
            )
            if capability is None or not capability.enabled or capability.manifest_hash != actual_hash:
                logger.error("refusing process plugin without matching capability snapshot: %s", plugin.id)
                return None
            # A raw subprocess in the API/executor process is only a protocol
            # fixture.  Production-capable execution must go through the
            # separate rootless runner contract; never silently fall back to
            # the in-process host when that service is absent or misconfigured.
            runner_mode = str(getattr(settings, "super_assistant_process_plugin_runner_mode", "disabled") or "").strip().lower()
            if runner_mode == "nats":
                # The external runner is the only production path.  Secret
                # names are not leases: until Scope Broker can exchange them
                # for one-time owner/run/call-bound leases, refuse plugins
                # that request credentials instead of passing metadata through
                # as if it were authorization.
                if plugin.secret_refs:
                    logger.error("refusing runner plugin with unresolved secret refs: %s", plugin.id)
                    return None
                connector = PluginRunnerConnector(
                    owner_id=run.owner_id, plugin_id=plugin.id,
                    descriptor_value=_descriptor(plugin),
                    revision=int(plugin.revision), capability_revision=int(call.capability_revision),
                    manifest_hash=actual_hash,
                    workspace_snapshot_ref=f"workspace://{run.owner_id}/run/{run.id}",
                    network_scope=tuple(plugin.network_scope or ()),
                    workspace_scope=tuple(plugin.workspace_scope or ()),
                )
                # Installation already froze and this branch validated the
                # capability snapshot.  Switching the host to NATS cannot
                # rewrite its source, permissions or transport features.
                connector_registry.register(connector)
                return connector
            if runner_mode != "direct_dev":
                logger.error(
                    "refusing process plugin without dedicated runner (mode=%s): %s",
                    runner_mode or "disabled",
                    plugin.id,
                )
                return None
            if normalized_environment(settings.environment) not in {"development", "test"}:
                logger.error("refusing direct process plugin host outside development/test: %s", plugin.id)
                return None
            from app.super_assistant.kernel.plugin_host import ProcessPluginHost
            host = ProcessPluginHost(_manifest(plugin))
            descriptor = _descriptor(plugin)
            lease_ref: dict[str, str] = {}
            def admit() -> None:
                session = SessionLocal()
                try:
                    lease_ref["id"] = admit_plugin_call(
                        session, run.owner_id, plugin.id, call_id=call.id,
                    )
                    session.commit()
                finally:
                    session.close()
            def release() -> None:
                invocation_id = lease_ref.get("id")
                if not invocation_id:
                    return
                session = SessionLocal()
                try:
                    release_plugin_call(
                        session, run.owner_id, plugin.id,
                        invocation_id=invocation_id, call_id=call.id,
                    )
                    session.commit()
                finally:
                    session.close()
            connector = ProcessPluginConnector(
                plugin_id=plugin.id, descriptor_value=descriptor, host=host,
                admit=admit, release=release,
            )
            _persist_connector_capability(db, connector, source="process_plugin")
            connector_registry.register(connector)
            return connector
    except Exception:
        logger.exception("failed to resolve process plugin target=%s", target)
    # User-scoped targets must be resolved from the owner row first. Looking
    # in a process-global registry first could otherwise reuse another user's
    # connector with the same key after a worker restart.
    # These descriptors are owner-scoped and rebuilt from persisted rows;
    # never reuse another owner's process-global connector instance.
    if not (target.startswith("remote.") or target.startswith("mcp__") or target.startswith("plugin:") or target.startswith("multica_")):
        try:
            return connector_registry.resolve(target, int(call.capability_revision))
        except Exception:
            pass
    if target in MULTICA_TOOL_KEYS:
        try:
            from app.super_assistant import multica_service
            # Source proof, fail closed: a Multica Call executes only against
            # the source it can prove — an explicit revision binding (Call
            # column, else revision metadata carried by the reference),
            # endpoint/workspace evidence on an old reference, or, for
            # pure-legacy references, the frozen capability digest.  Nothing
            # ever borrows the currently active profile.
            bound_revision_id, ref_base_url, ref_workspace_id = _multica_call_evidence(call)
            capability_revision = int(call.capability_revision)
            config, resolved_revision_id = _multica_resolve_source(
                db, run.owner_id, target, capability_revision,
                bound_revision_id, ref_base_url, ref_workspace_id,
            )
            # Cross-workspace identity: a provider reference that records its
            # source must match the source this Call just resolved to.
            verify_multica_ref_source(call.remote_task_ref, config, resolved_revision_id)
            digest = multica_config_digest_value(config)

            def execute(arguments: dict) -> str:
                session = SessionLocal()
                try:
                    _, proven_revision_id = _multica_resolve_source(
                        session, run.owner_id, target, capability_revision,
                        bound_revision_id, ref_base_url, ref_workspace_id,
                    )
                    return multica_service.execute_tool(
                        session, run.owner_id, target, arguments,
                        revision_id=proven_revision_id,
                    )
                finally:
                    session.close()

            def query(remote_task_ref: str) -> dict:
                session = SessionLocal()
                try:
                    bound, proven_revision_id = _multica_resolve_source(
                        session, run.owner_id, target, capability_revision,
                        bound_revision_id, ref_base_url, ref_workspace_id,
                    )
                    verify_multica_ref_source(remote_task_ref, bound, proven_revision_id)
                    return multica_service.query_external_task(
                        session, run.owner_id, remote_task_ref,
                        revision_id=proven_revision_id,
                    )
                finally:
                    session.close()

            def cancel(remote_task_ref: str) -> dict:
                session = SessionLocal()
                try:
                    bound, proven_revision_id = _multica_resolve_source(
                        session, run.owner_id, target, capability_revision,
                        bound_revision_id, ref_base_url, ref_workspace_id,
                    )
                    verify_multica_ref_source(remote_task_ref, bound, proven_revision_id)
                    return multica_service.cancel_external_task(
                        session, run.owner_id, remote_task_ref,
                        revision_id=proven_revision_id,
                    )
                finally:
                    session.close()

            connector = MulticaToolConnector(
                tool_name=target,
                executor=execute,
                query_executor=query if target == "multica_create_task" else None,
                cancel_executor=cancel if target == "multica_create_task" else None,
                # Revision 2 records the newly proven async query/cancel
                # contract; old revision-1 Calls remain immutable and
                # continue to use their historical synchronous snapshot.
                revision=capability_revision, manifest_hash=digest,
                profile_revision_id=resolved_revision_id,
                profile_base_url=str(config.base_url or "") or None,
                profile_workspace_id=str(config.workspace_id or "") or None,
            )
            _persist_connector_capability(db, connector, source="multica")
            connector_registry.register(connector)
            return connector
        except Exception:
            logger.exception("failed to resolve Multica connector target=%s", target)
    try:
        from app.super_assistant.models import SuperAssistantRemoteAgent
        row = db.scalar(select(SuperAssistantRemoteAgent).where(
            SuperAssistantRemoteAgent.owner_id == run.owner_id,
            SuperAssistantRemoteAgent.enabled.is_(True),
            (SuperAssistantRemoteAgent.id == target) | (SuperAssistantRemoteAgent.key == target),
        ))
    except Exception:
        row = None
    if row is None:
        # Pull-mode agents require a durable task queue adapter; treating them
        # as direct would violate the connector transport contract.
        # MCP tools use the same immutable Call boundary. Resolve the
        # namespaced tool from the owner-scoped manifest and decrypt secrets
        # only inside this worker invocation.
        try:
            from app.super_assistant.models import SuperAssistantMcpServer
            from app.super_assistant.mcp_client import decrypt_env, decrypt_headers, namespaced_tool_name
            servers = db.scalars(select(SuperAssistantMcpServer).where(
                SuperAssistantMcpServer.owner_id == run.owner_id,
                SuperAssistantMcpServer.enabled.is_(True),
            )).all()
            for server in servers:
                if int(getattr(server, "manifest_revision", 1) or 1) != int(call.capability_revision):
                    continue
                for item in (server.tool_manifest or []):
                    tool_name = str(item.get("name") or "") if isinstance(item, dict) else ""
                    if tool_name and namespaced_tool_name(server.name, tool_name) == target:
                        digest = getattr(server, "manifest_hash", None) or _external_config_hash({"kind": "mcp", "transport": server.transport, "url": server.url, "command": server.command, "args": server.args or [], "headers": server.headers_encrypted, "env": server.env_encrypted, "tools": server.tool_manifest or []})
                        capability = _capability_snapshot(db, target, int(call.capability_revision))
                        if capability is not None and (not capability.enabled or capability.manifest_hash != digest):
                            return None
                        weknora_endpoint_id = getattr(server, "weknora_endpoint_id", None)
                        managed_fields: dict[str, object] = {}
                        if weknora_endpoint_id:
                            # 受管 WeKnora 端点在既有 capability 检查之上仍要求
                            # 验证链当前有效（constrained 由主服务验证置位、
                            # last_test_status=success），防止未验证行套用存量
                            # 连接摘要 fallback 直接解析成连接器。
                            if not server.constrained or server.last_test_status != "success":
                                return None
                            managed_fields = {
                                "weknora_endpoint_id": weknora_endpoint_id,
                                "weknora_scope": dict(getattr(server, "weknora_scope", None) or {}),
                                "owner_id": server.owner_id,
                            }
                        connector = McpToolConnector(
                            server_id=server.id,
                            server_name=server.name,
                            tool_name=tool_name,
                            transport=server.transport,
                            url=server.url,
                            headers=decrypt_headers(server.headers_encrypted),
                            command=server.command,
                            args=tuple(str(value) for value in (server.args or [])),
                            env=decrypt_env(server.env_encrypted),
                            revision=int(call.capability_revision), manifest_hash=digest,
                            builtin_key=server.builtin_key,
                            **managed_fields,
                        )
                        _persist_connector_capability(db, connector, source="mcp")
                        connector_registry.register(connector)
                        return connector
        except Exception:
            logger.exception("failed to resolve MCP connector target=%s", target)
        return None
    digest = _external_config_hash({"kind": "remote_agent", "key": row.key, "endpoint": row.endpoint, "token": row.token_encrypted, "mode": row.mode, "timeout_seconds": row.timeout_seconds, "rap_version": row.rap_version})
    if _capability_revision_for_target(db, run.owner_id, row.key) != int(call.capability_revision):
        return None
    capability = _capability_snapshot(db, row.key, int(call.capability_revision))
    if capability is not None and (not capability.enabled or capability.manifest_hash != digest):
        return None
    try:
        from app.super_assistant import remote_agent_service

        def pull_enqueue(message: str, session_ref: str | None, timeout_seconds: int, call_id: str) -> dict:
            session = SessionLocal()
            try:
                return remote_agent_service.enqueue_kernel_task(
                    session, row.id, call_id, message, session_ref, timeout_seconds,
                )
            finally:
                session.close()

        def pull_query(remote_task_ref: str) -> dict:
            session = SessionLocal()
            try:
                return remote_agent_service.query_kernel_task(session, row.id, remote_task_ref)
            finally:
                session.close()

        def pull_cancel(remote_task_ref: str) -> dict:
            session = SessionLocal()
            try:
                return remote_agent_service.cancel_kernel_task(session, row.id, remote_task_ref)
            finally:
                session.close()

        connector = remote_agent_service.kernel_connector(
            row,
            pull_enqueue=pull_enqueue if (row.mode or "direct") == "pull" else None,
            pull_query=pull_query if (row.mode or "direct") == "pull" else None,
            pull_cancel=pull_cancel if (row.mode or "direct") == "pull" else None,
            revision=int(call.capability_revision), manifest_hash=digest,
        )
        _persist_connector_capability(db, connector, source="remote_agent")
        connector_registry.register(connector)
        return connector
    except Exception:
        logger.exception("failed to register external connector target=%s", target)
        return None


def _persist_connector_capability(db, connector, *, source: str) -> None:
    """Freeze/authorize a connector descriptor before its first Call."""
    from .capability_service import persist_capability_revision

    descriptor = connector.descriptor()
    manifest = json.dumps({
        "agent_id": descriptor.agent_id,
        "key": descriptor.key,
        "revision": descriptor.revision,
        "transport": descriptor.transport,
        "capabilities": descriptor.capabilities,
    }, sort_keys=True, ensure_ascii=False)
    digest = hashlib.sha256(manifest.encode("utf-8")).hexdigest()
    # Process-plugin manifests are frozen at installation time.  Their hash
    # includes executable and policy fields that are intentionally absent from
    # the generic descriptor; use the persisted value so a restart resolves
    # the same immutable CapabilityRevision instead of tripping immutability.
    capability_scope: dict[str, list[str]] = {}
    if source == "process_plugin":
        plugin_id = getattr(connector, "plugin_id", None)
        if plugin_id:
            from app.super_assistant.models import SuperAssistantProcessPlugin
            persisted = db.scalar(select(SuperAssistantProcessPlugin).where(
                SuperAssistantProcessPlugin.id == str(plugin_id),
            ))
            if persisted is not None:
                digest = persisted.manifest_hash
                capability_scope = {
                    "workspace_scope": list(persisted.workspace_scope or []),
                    "network_scope": list(persisted.network_scope or []),
                    "secret_refs": list(persisted.secret_refs or []),
                }
    elif source == "mcp":
        persisted_hash = getattr(connector, "manifest_hash", None)
        if persisted_hash:
            digest = persisted_hash
    else:
        persisted_hash = getattr(connector, "manifest_hash", None)
        if persisted_hash:
            digest = persisted_hash
        # Multica snapshots deliberately record no extra scope fields here:
        # the manifest digest already freezes the endpoint/workspace/token
        # triple, and source isolation is enforced per Call by
        # ``_multica_resolve_source``/``verify_multica_ref_source``.  Generic
        # extra fields would make every snapshot persisted by an older code
        # shape trip the immutable-revision contract on re-registration.
    row = persist_capability_revision(
        db,
        descriptor,
        source=source,
        trust_level=TrustLevel.USER_UNTRUSTED,
        manifest_hash=digest,
        side_effect_class=getattr(connector, "side_effect_class", "external_async"),
        **capability_scope,
    )
    if not row.enabled:
        raise ValueError("connector capability is disabled")


def _map_confirmation_state_to_call(state: str) -> tuple[str, str, bool]:
    """确认状态 → (CallStatus, CallOutcome, manual_attention)。"""
    if state == "succeeded":
        return CallStatus.CLOSED.value, CallOutcome.COMPLETED.value, False
    if state in ("failed_not_executed", "approval_rejected", "denied",
                 "cancelled", "expired"):
        return CallStatus.CLOSED.value, CallOutcome.FAILED.value, False
    if state in ("unknown", "compensation_required"):
        return (CallStatus.RECONCILING.value, CallOutcome.OUTCOME_UNKNOWN.value,
                True)
    # dispatch_queued / executing / pending_approval / prepared
    return (CallStatus.WAITING_EXTERNAL.value, CallOutcome.REMOTE_RUNNING.value,
            False)


def _confirmation_event_projection(confirmation: dict) -> dict:
    """SSE/RunView 同构的确认投影 — 前端 reducer 用同一结构渲染确认卡。"""
    return {
        "confirmationId": confirmation.get("confirmationId"),
        "state": confirmation.get("state"),
        "payloadHash": confirmation.get("payloadHash"),
        "requiresApproval": confirmation.get("requiresApproval"),
        "display": confirmation.get("display") or {},
        "failureCode": confirmation.get("failureCode"),
        "blockReason": confirmation.get("blockReason"),
        "operationId": confirmation.get("operationId"),
    }


def _apply_confirmation_state_to_call(db, run, call, confirmation: dict,
                                      actor: str = "connector") -> None:
    state = str(confirmation.get("state") or "")
    status, outcome, manual = _map_confirmation_state_to_call(state)
    call.status, call.outcome = status, outcome
    call.manual_attention = bool(manual)
    call.remote_observed_state_ref = f"confirmation:{state}"
    if confirmation.get("operationId"):
        call.remote_task_ref = f"confirmation:{confirmation['operationId']}"
    append_event(db, run, event_type="call.outcome_changed", payload={
        "call_id": call.id, "status": call.status, "outcome": call.outcome,
        "evidence_ref": call.remote_observed_state_ref,
        "connector_id": call.target_ref,
        "provider_event_id": confirmation.get("confirmationId"),
        "confirmationState": state,
        "manual_attention": call.manual_attention,
        "confirmation": _confirmation_event_projection(confirmation),
    }, actor={"kind": actor}, command_id=f"call:{call.id}:ontology",
        idempotency_key=f"call-ontology:{call.id}:{state}",
        connector_id=call.target_ref)
    if status == CallStatus.CLOSED.value:
        stale = db.scalar(select(InboxItem).where(
            InboxItem.run_id == run.id, InboxItem.kind == "external_event",
            InboxItem.call_id == call.id, InboxItem.status == "pending"))
        if stale is not None:
            stale.status, stale.consumed_at = "consumed", _now()
        if run.status == RunStatus.WAITING_EXTERNAL.value:
            run.status, run.wait_reason = RunStatus.ACTIVE.value, None
            from .store import _add_outbox
            _add_outbox(db, run, command_id=f"ontology-result:{call.id}",
                        message_ref=f"call://{call.id}")


async def _dispatch_ontology_execute_call(db, run, call) -> bool:
    """outbox 消费：唤醒已批准确认并按确认状态机收敛 Call（P2-5 kernel 映射）。

    幂等：确认协议的 proposal:{cid} 引擎键 + Call 状态门（offered/
    waiting_external 才派发）共同保证不重复副作用；unknown 语义与确认
    状态机一致（不伪装成功/失败）。写总闸关闭时确认保持 dispatch_queued，
    Call 停留 waiting_external 可后继收敛。
    """
    from app.super_assistant import ontology_tools
    from app.models.user import User

    request = ontology_tools.parse_ontology_execute_request(
        call.input_snapshot_ref)
    user = db.scalar(select(User).where(User.id == run.owner_id)) \
        if request else None
    if request is None or user is None:
        call.status, call.outcome, call.manual_attention = (
            CallStatus.RECONCILING.value, CallOutcome.OUTCOME_UNKNOWN.value,
            True)
        call.remote_observed_state_ref = "ontology_request_invalid"
        append_event(db, run, event_type="call.outcome_changed", payload={
            "call_id": call.id, "status": call.status,
            "outcome": call.outcome, "evidence_ref": None,
            "connector_id": call.target_ref, "provider_event_id": None,
            "manual_attention": call.manual_attention,
        }, actor={"kind": "system"}, command_id=f"call:{call.id}:invalid",
            idempotency_key=f"call-ontology-invalid:{call.id}",
            connector_id=call.target_ref)
        db.commit()
        return True
    attempt_no = (db.scalar(select(ExecutionAttempt.attempt_no).where(
        ExecutionAttempt.call_id == call.id).order_by(
            ExecutionAttempt.attempt_no.desc())) or 0) + 1
    attempt = ExecutionAttempt(call_id=call.id, attempt_no=attempt_no,
                               provider_status="started",
                               transport_request_ref=call.input_snapshot_ref)
    db.add(attempt)
    call.status, call.outcome = (CallStatus.RUNNING.value,
                                 CallOutcome.ACCEPTED.value)
    db.flush()
    append_event(db, run, event_type="attempt.started", payload={
        "attempt_id": attempt.id, "provider_status": "started",
        "request_ref": call.input_snapshot_ref or f"call:{call.id}",
        "started_at": attempt.started_at.isoformat()},
        actor={"kind": "connector"}, command_id=f"external:{attempt.id}:start",
        idempotency_key=f"external-attempt-start:{attempt.id}",
        connector_id=call.target_ref)
    db.commit()
    try:
        confirmation = ontology_tools.kernel_execute_confirmation(
            db, user, request)
    except Exception as exc:  # noqa: BLE001 - 异常 → outcome_unknown 对账
        db.rollback()
        call = db.scalar(select(ExecutionCall).where(
            ExecutionCall.id == call.id).with_for_update())
        run = db.scalar(select(ExecutionRun).where(
            ExecutionRun.id == run.id).with_for_update())
        if call is None or run is None:
            return True
        call.status, call.outcome, call.manual_attention = (
            CallStatus.RECONCILING.value, CallOutcome.OUTCOME_UNKNOWN.value,
            True)
        call.remote_observed_state_ref = f"ontology_bridge_error:{exc}"[:200]
        append_event(db, run, event_type="call.outcome_changed", payload={
            "call_id": call.id, "status": call.status,
            "outcome": call.outcome, "evidence_ref": None,
            "connector_id": call.target_ref, "provider_event_id": None,
            "manual_attention": call.manual_attention,
        }, actor={"kind": "connector"}, command_id=f"call:{call.id}:error",
            idempotency_key=f"call-ontology-error:{call.id}",
            connector_id=call.target_ref)
        db.commit()
        return True
    db.rollback()
    call = db.scalar(select(ExecutionCall).where(
        ExecutionCall.id == call.id).with_for_update())
    run = db.scalar(select(ExecutionRun).where(
        ExecutionRun.id == run.id).with_for_update())
    if call is None or run is None:
        return True
    _apply_confirmation_state_to_call(db, run, call, confirmation)
    db.commit()
    return True


def converge_ontology_execute_calls(db, batch_size: int = 50) -> int:
    """收敛扫描：waiting_external 的本体执行 Call 按确认真实状态推进。

    覆盖 pending_approval → HITL 批准后、写总闸开启后的延迟收敛；
    unknown/compensation 保持 manual_attention，不伪装成功。
    """
    from app.super_assistant import ontology_tools
    from app.super_assistant.ontology_tools import (
        ONTOLOGY_EXECUTE_CAPABILITY,
    )
    from app.models.user import User

    rows = db.execute(select(ExecutionCall, ExecutionRun).join(
        ExecutionRun, ExecutionRun.id == ExecutionCall.run_id).where(
            ExecutionCall.capability_key == ONTOLOGY_EXECUTE_CAPABILITY,
            ExecutionCall.status == CallStatus.WAITING_EXTERNAL.value,
    ).limit(batch_size)).all()
    converged = 0
    for call, run in rows:
        request = ontology_tools.parse_ontology_execute_request(
            call.input_snapshot_ref)
        if request is None:
            continue
        user = db.scalar(select(User).where(User.id == run.owner_id))
        if user is None:
            continue
        confirmation = ontology_tools.kernel_reconcile_confirmation(
            db, user, request)
        if confirmation is None:
            continue
        state = str(confirmation.get("state") or "")
        if call.remote_observed_state_ref == f"confirmation:{state}":
            continue
        locked_call = db.scalar(select(ExecutionCall).where(
            ExecutionCall.id == call.id).with_for_update())
        locked_run = db.scalar(select(ExecutionRun).where(
            ExecutionRun.id == run.id).with_for_update())
        if locked_call is None or locked_run is None:
            continue
        _apply_confirmation_state_to_call(db, locked_run, locked_call,
                                          confirmation, actor="system")
        converged += 1
    if converged:
        db.commit()
    return converged


async def process_external_call_message(payload: dict) -> bool:
    """Dispatch one durable external Call through ConnectorRegistry.

    The outbox publisher invokes this handler through ``sa.execution.call.*``.
    Provider execution happens outside the database transaction; the result is
    then fenced by a fresh row lock and represented as Call/Attempt/Artifact
    facts. Exceptions become ``outcome_unknown`` for reconciliation rather
    than being reported as a fabricated provider failure.
    """
    run_id, call_id = payload.get("run_id"), payload.get("call_id")
    if not run_id or not call_id:
        logger.warning("external call message missing run_id/call_id")
        # A malformed envelope cannot be repaired by redelivery.  Ack it as a
        # no-op; persistence/processing errors in the body return False and
        # are nak'ed by the NATS handler for retry.
        return True
    db = SessionLocal()
    try:
        run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == str(run_id)).with_for_update())
        call = db.scalar(select(ExecutionCall).where(ExecutionCall.id == str(call_id), ExecutionCall.run_id == str(run_id)).with_for_update())
        if run is None or call is None:
            db.rollback()
            # Stale duplicate deliveries are safe no-ops.
            return True
        if call.status == CallStatus.RUNNING.value:
            # The initial invocation committed RUNNING before leaving the DB
            # transaction.  If the worker crashed (or failed to persist the
            # provider response) before the follow-up commit, redelivery must
            # recover the Call into the reconciliation/manual path instead of
            # treating RUNNING as a harmless duplicate forever.  We never
            # invoke the provider a second time from this branch.
            call.status = CallStatus.RECONCILING.value
            call.outcome = CallOutcome.OUTCOME_UNKNOWN.value
            call.manual_attention = True
            call.next_reconcile_at = _now() if call.remote_task_ref else None
            append_event(db, run, event_type="call.outcome_changed", payload={"call_id": call.id, "status": call.status, "outcome": call.outcome, "evidence_ref": None, "connector_id": call.target_ref, "provider_event_id": None}, actor={"kind": "system"}, command_id=f"call:{call.id}:redelivered", idempotency_key=f"call-redelivered:{call.id}", connector_id=call.target_ref)
            _append_manual_attention(db, run, call, "initial_call_interrupted")
            db.commit()
            return True
        if call.status not in {CallStatus.WAITING_EXTERNAL.value, CallStatus.OFFERED.value}:
            # A terminal/already reconciled Call is an idempotent no-op.
            db.rollback()
            return True
        if run.status in {s.value for s in {RunStatus.CANCEL_REQUESTED, RunStatus.CANCELLING, RunStatus.PAUSED, RunStatus.CANCELLED, RunStatus.EXPIRED, RunStatus.COMPLETED, RunStatus.FAILED}}:
            # 取消意图只写 status，不改写 outcome：已观测到的 accepted/
            # remote_running 是事实，是否真正停止由对账/远端确认决定。
            call.status = CallStatus.CANCEL_REQUESTED.value
            append_event(db, run, event_type="call.outcome_changed", payload={"call_id": call.id, "status": call.status, "outcome": call.outcome, "evidence_ref": None, "connector_id": call.target_ref, "provider_event_id": None}, actor={"kind": "system"}, command_id=f"call:{call.id}:cancel-preempted", idempotency_key=f"call-cancel-preempted:{call.id}", connector_id=call.target_ref)
            db.commit()
            return True
        from app.super_assistant.ontology_tools import (
            ONTOLOGY_EXECUTE_CAPABILITY,
        )
        if call.capability_key == ONTOLOGY_EXECUTE_CAPABILITY:
            return await _dispatch_ontology_execute_call(db, run, call)
        connector = _resolve_external_connector(db, run, call)
        if connector is None:
            call.status, call.outcome, call.manual_attention = CallStatus.RECONCILING.value, CallOutcome.OUTCOME_UNKNOWN.value, True
            call.remote_observed_state_ref = "connector_unavailable"
            _append_manual_attention(db, run, call, "connector_unavailable")
            append_event(db, run, event_type="call.outcome_changed", payload={"call_id": call.id, "status": call.status, "outcome": call.outcome, "evidence_ref": None, "connector_id": call.target_ref, "provider_event_id": None}, actor={"kind": "connector"}, command_id=f"call:{call.id}:unavailable", idempotency_key=f"call-unavailable:{call.id}", connector_id=call.target_ref)
            db.commit()
            return True
        if call.remote_task_ref:
            # 首次 invoke 已拿到远端句柄：本条投递是 Outbox/NATS 的重复投递，
            # 绝不能对 provider 发起第二次 invoke（可能产生重复外部副作用）。
            # 后续推进由 reconciler/调度器经 query_status 完成。
            db.rollback()
            return True
        descriptor = connector.descriptor()
        attempt_no = (db.scalar(select(ExecutionAttempt.attempt_no).where(ExecutionAttempt.call_id == call.id).order_by(ExecutionAttempt.attempt_no.desc())) or 0) + 1
        if attempt_no > ExecutionPolicy().call_max_attempts:
            # Call 的 Attempt 预算耗尽：转入人工，不继续向 provider 发送。
            call.status, call.outcome, call.manual_attention = CallStatus.RECONCILING.value, CallOutcome.OUTCOME_UNKNOWN.value, True
            call.remote_observed_state_ref = "attempt_budget_exhausted"
            _append_manual_attention(db, run, call, "attempt_budget_exhausted")
            append_event(db, run, event_type="call.outcome_changed", payload={"call_id": call.id, "status": call.status, "outcome": call.outcome, "evidence_ref": None, "connector_id": call.target_ref, "provider_event_id": None}, actor={"kind": "system"}, command_id=f"call:{call.id}:attempt-budget", idempotency_key=f"call-attempt-budget:{call.id}", connector_id=call.target_ref)
            db.commit()
            return True
        attempt = ExecutionAttempt(call_id=call.id, attempt_no=attempt_no, provider_status="started", transport_request_ref=call.input_snapshot_ref)
        db.add(attempt)
        call.status, call.outcome = CallStatus.RUNNING.value, CallOutcome.ACCEPTED.value
        db.flush()
        append_event(db, run, event_type="attempt.started", payload={"attempt_id": attempt.id, "provider_status": "started", "request_ref": call.input_snapshot_ref or f"call:{call.id}", "started_at": attempt.started_at.isoformat()}, actor={"kind": "connector"}, command_id=f"external:{attempt.id}:start", idempotency_key=f"external-attempt-start:{attempt.id}", connector_id=descriptor.agent_id)
        append_event(db, run, event_type="call.outcome_changed", payload={"call_id": call.id, "status": call.status, "outcome": call.outcome, "evidence_ref": None, "connector_id": descriptor.agent_id, "provider_event_id": None}, actor={"kind": "connector"}, command_id=f"external:{call.id}:running", idempotency_key=f"external-running:{call.id}", connector_id=descriptor.agent_id)
        db.commit()
        try:
            result = await connector.invoke(run_id=run.id, call_id=call.id, input_ref=call.input_snapshot_ref or json.dumps({"message": run.goal, "session_ref": None}), deadline=run.deadline)
        except Exception as exc:
            db.rollback()
            current = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run.id).with_for_update())
            current_call = db.scalar(select(ExecutionCall).where(ExecutionCall.id == call.id).with_for_update())
            if current is None or current_call is None:
                return True
            current_call.status, current_call.outcome = CallStatus.RECONCILING.value, CallOutcome.OUTCOME_UNKNOWN.value
            current_call.reconcile_attempt_count += 1
            current_call.next_reconcile_at = _now() + timedelta(seconds=min(300, 5 * (2 ** max(0, current_call.reconcile_attempt_count - 1))))
            current_call.remote_observed_state_ref = "invoke_exception"
            latest = db.scalar(select(ExecutionAttempt).where(ExecutionAttempt.call_id == current_call.id).order_by(ExecutionAttempt.attempt_no.desc()))
            if latest is not None:
                latest.provider_status, latest.error_ref, latest.finished_at = "unknown", str(exc)[:1000], _now()
            append_event(db, current, event_type="call.outcome_changed", payload={"call_id": current_call.id, "status": current_call.status, "outcome": current_call.outcome, "evidence_ref": None, "connector_id": descriptor.agent_id, "provider_event_id": None}, actor={"kind": "connector"}, command_id=f"external:{current_call.id}:unknown:{current_call.reconcile_attempt_count}", idempotency_key=f"external-unknown:{current_call.id}:{current_call.reconcile_attempt_count}", connector_id=descriptor.agent_id)
            _append_manual_attention(db, current, current_call, "invoke_exception")
            db.commit()
            return True
        db.rollback()
        current = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run.id).with_for_update())
        current_call = db.scalar(select(ExecutionCall).where(ExecutionCall.id == call.id).with_for_update())
        if current is None or current_call is None:
            return True
        if current.status in {s.value for s in {RunStatus.CANCEL_REQUESTED, RunStatus.CANCELLING, RunStatus.PAUSED, RunStatus.CANCELLED, RunStatus.EXPIRED, RunStatus.COMPLETED, RunStatus.FAILED}}:
            # Preserve the late provider result for reconciliation; never
            # reopen a terminal Run. A remote handle is essential here: the
            # cancellation grace scheduler can only issue connector.cancel
            # when it has something durable to address.
            result_map = result if isinstance(result, dict) else {}
            remote_ref = _bounded_ref(result_map.get("remote_task_ref"))
            normalized = str(result_map.get("status") or "unknown").lower()
            current_call.remote_task_ref = str(remote_ref) if remote_ref else current_call.remote_task_ref
            current_call.remote_observed_state_ref = "late_provider_result"
            current_call.next_reconcile_at = _now() if current_call.remote_task_ref else None
            current_call.status = CallStatus.WAITING_EXTERNAL.value if current_call.remote_task_ref else CallStatus.RECONCILING.value
            current_call.outcome = CallOutcome.REMOTE_RUNNING.value if current_call.remote_task_ref and normalized in {"running", "pending", "queued", "accepted", "in_progress", "processing"} else CallOutcome.OUTCOME_UNKNOWN.value
            latest = db.scalar(select(ExecutionAttempt).where(ExecutionAttempt.call_id == current_call.id).order_by(ExecutionAttempt.attempt_no.desc()))
            if latest is not None and latest.finished_at is None:
                latest.provider_status, latest.finished_at, latest.safe_to_retry = normalized, _now(), False
                append_event(db, current, event_type="attempt.result", payload={"attempt_id": latest.id, "provider_status": normalized, "result_ref": None, "error_ref": "late_control_result", "safe_to_retry": False, "token_usage_ref": None, "cost_ref": None}, actor={"kind": "connector"}, command_id=f"external:{latest.id}:late", idempotency_key=f"external-attempt-late:{latest.id}", connector_id=descriptor.agent_id)
            if not current_call.remote_task_ref:
                current_call.manual_attention = True
                _append_manual_attention(db, current, current_call, "late_control_result")
            late_event_id = _bounded_provider_event_id(result_map.get("provider_event_id"))
            append_event(db, current, event_type="call.outcome_changed", payload={"call_id": current_call.id, "status": current_call.status, "outcome": current_call.outcome, "evidence_ref": None, "connector_id": descriptor.agent_id, "provider_event_id": late_event_id}, actor={"kind": "connector"}, command_id=f"external:{current_call.id}:late", idempotency_key=f"external-late:{current_call.id}", connector_id=descriptor.agent_id, provider_event_id=late_event_id)
            db.commit()
            return True
        normalized = str(result.get("status") or "unknown").lower() if isinstance(result, dict) else "unknown"
        if normalized in {"running", "pending", "queued", "accepted", "in_progress", "processing"}:
            # Provider accepted the work but has not produced a result. Keep
            # the Call open and persist its opaque identity; the kernel
            # scheduler/reconciler can later call query_status with this ref.
            current_call.remote_task_ref = _bounded_ref((result or {}).get("remote_task_ref")) if isinstance(result, dict) else None
            if current_call.remote_task_ref:
                current_call.status = CallStatus.WAITING_EXTERNAL.value
                current_call.outcome = CallOutcome.REMOTE_RUNNING.value
            else:
                # An accepted asynchronous task without a durable provider
                # reference cannot be polled or cancelled safely. Preserve
                # the unknown outcome and expose manual attention instead of
                # leaving a permanently waiting Call.
                current_call.status = CallStatus.RECONCILING.value
                current_call.outcome = CallOutcome.OUTCOME_UNKNOWN.value
                current_call.manual_attention = True
                _append_manual_attention(db, current, current_call, "missing_remote_task_ref")
            current_call.remote_observed_state_ref = normalized
            current_call.next_reconcile_at = _now() + ExecutionPolicy().reconciliation_initial if current_call.remote_task_ref else None
            latest = db.scalar(select(ExecutionAttempt).where(ExecutionAttempt.call_id == current_call.id).order_by(ExecutionAttempt.attempt_no.desc()))
            if latest is not None:
                latest.provider_status = normalized
            append_event(
                db, current, event_type="call.outcome_changed",
                payload={"call_id": current_call.id, "status": current_call.status, "outcome": current_call.outcome, "evidence_ref": None, "connector_id": descriptor.agent_id, "provider_event_id": _bounded_provider_event_id((result or {}).get("provider_event_id")) if isinstance(result, dict) else None},
                actor={"kind": "connector"}, command_id=f"external:{current_call.id}:accepted", idempotency_key=f"external-accepted:{current_call.id}", connector_id=descriptor.agent_id,
            )
            db.commit()
            return True
        if normalized not in {"answered", "failed", "cancelled"}:
            # 未识别或缺失的 provider 终态不是失败证据：按未知结果进入对账，
            # 不得把 "unknown"/provider 私有状态猜成 failed。
            current_call.status = CallStatus.RECONCILING.value
            current_call.outcome = CallOutcome.OUTCOME_UNKNOWN.value
            current_call.remote_observed_state_ref = "provider_unknown"
            current_call.reconcile_attempt_count += 1
            current_call.next_reconcile_at = _now() + ExecutionPolicy().reconciliation_initial
            latest = db.scalar(select(ExecutionAttempt).where(ExecutionAttempt.call_id == current_call.id).order_by(ExecutionAttempt.attempt_no.desc()))
            if latest is not None:
                latest.provider_status = "unknown"
            unknown_event_id = _bounded_provider_event_id((result or {}).get("provider_event_id")) if isinstance(result, dict) else None
            append_event(db, current, event_type="call.outcome_changed", payload={"call_id": current_call.id, "status": current_call.status, "outcome": current_call.outcome, "evidence_ref": None, "connector_id": descriptor.agent_id, "provider_event_id": unknown_event_id}, actor={"kind": "connector"}, command_id=f"external:{current_call.id}:unknown-response", idempotency_key=f"external-unknown-response:{current_call.id}", connector_id=descriptor.agent_id)
            _append_manual_attention(db, current, current_call, "provider_unknown")
            db.commit()
            return True
        outcome = {"answered": CallOutcome.COMPLETED.value, "failed": CallOutcome.FAILED.value, "cancelled": CallOutcome.CANCELLED_CONFIRMED.value}[normalized]
        content = str((result or {}).get("content") or "")[:20000] if isinstance(result, dict) else str(result)[:20000]
        artifact = None
        if content:
            artifact = Artifact(owner_id=current.owner_id, run_id=current.id, call_id=current_call.id, kind="external.result", mime_type="text/markdown", size=len(content.encode("utf-8")), checksum=_checksum(content), storage_ref=f"inline://{current.id}/{current_call.id}", inline_content=content, status="complete", integrity_status="verified", business_status="success" if outcome == CallOutcome.COMPLETED.value else "failed", visibility="owner")
            db.add(artifact); db.flush()
        if outcome == CallOutcome.COMPLETED.value:
            structured = _persist_external_artifacts(db, current, current_call, ((result or {}).get("artifacts") or []) if isinstance(result, dict) else [])
            if artifact is None and structured:
                artifact = structured[0]
        current_call.status, current_call.outcome = CallStatus.CLOSED.value, outcome
        current_call.evidence_ref = f"artifact://{artifact.id}" if artifact else None
        current_call.remote_task_ref = _bounded_ref((result or {}).get("remote_task_ref")) if isinstance(result, dict) else None
        current_call.provider_event_id = _bounded_provider_event_id((result or {}).get("provider_event_id")) if isinstance(result, dict) else None
        latest = db.scalar(select(ExecutionAttempt).where(ExecutionAttempt.call_id == current_call.id).order_by(ExecutionAttempt.attempt_no.desc()))
        if latest is not None:
            latest.provider_status, latest.result_ref, latest.finished_at = normalized, current_call.evidence_ref, _now()
        append_event(db, current, event_type="call.outcome_changed", payload={"call_id": current_call.id, "status": current_call.status, "outcome": current_call.outcome, "evidence_ref": current_call.evidence_ref, "connector_id": descriptor.agent_id, "provider_event_id": current_call.provider_event_id}, actor={"kind": "connector"}, command_id=f"external:{current_call.id}:close", idempotency_key=f"external-close:{current_call.id}", connector_id=descriptor.agent_id, provider_event_id=current_call.provider_event_id)
        if artifact is not None:
            append_event(db, current, event_type="assistant.message", payload={"attempt_id": latest.id if latest else current_call.id, "message_ref": f"artifact://{artifact.id}"}, actor={"kind": "connector"}, command_id=f"external:{artifact.id}:message", idempotency_key=f"external-artifact:{artifact.id}", connector_id=descriptor.agent_id)
        remaining = db.scalar(select(ExecutionCall.id).where(ExecutionCall.run_id == current.id, ExecutionCall.id != current_call.id, ExecutionCall.status.in_((CallStatus.WAITING_EXTERNAL.value, CallStatus.RECONCILING.value, CallStatus.RUNNING.value))))
        if remaining is None and current.status == RunStatus.WAITING_EXTERNAL.value:
            before = current.status
            current.status, current.wait_reason, current.version = RunStatus.ACTIVE.value, None, current.version + 1
            append_event(db, current, event_type="run.status_changed", payload={"from": before, "to": current.status, "reason": "external_result", "actor": "connector", "version": current.version}, actor={"kind": "connector"}, command_id=f"external-wake:{current.id}:{current.version}", idempotency_key=f"external-wake:{current.id}:{current.version}", connector_id=descriptor.agent_id)
            _add_outbox(db, current, command_id=f"external-wake-dispatch:{current.id}:{current.version}", message_ref=f"run://{current.id}")
        db.commit()
        return True
    except Exception:
        db.rollback()
        logger.exception("external call dispatch failed for run=%s call=%s", run_id, call_id)
        return False
    finally:
        db.close()


def _policy_for_run(run: ExecutionRun) -> ExecutionPolicy:
    values = {}
    if run.budget_snapshot_ref:
        try: values = json.loads(run.budget_snapshot_ref) if isinstance(run.budget_snapshot_ref, str) else dict(run.budget_snapshot_ref)
        except (TypeError, ValueError, json.JSONDecodeError): values = {}
    try: max_steps = max(1, min(int(values.get("max_steps", 8)), 128))
    except (TypeError, ValueError): max_steps = 8
    return ExecutionPolicy(max_steps=max_steps)


def _kernel_connector_tool_schemas(db, owner_id: str) -> list[dict]:
    """Expose only persisted, owner-scoped connector capabilities to the model.

    The model receives a small routing schema; authorization and immutable
    revision checks still happen later at Call dispatch.  Unknown tool names
    therefore cannot become an implicit capability merely because a provider
    emitted them.
    """
    tools: list[dict] = []
    seen: set[str] = set()
    try:
        from app.super_assistant.models import SuperAssistantMcpServer, SuperAssistantProcessPlugin, SuperAssistantRemoteAgent
        from app.super_assistant.mcp_client import namespaced_tool_name
        servers = db.scalars(select(SuperAssistantMcpServer).where(SuperAssistantMcpServer.owner_id == owner_id, SuperAssistantMcpServer.enabled.is_(True))).all()
        for server in servers:
            if server.weknora_endpoint_id and (not server.constrained or server.last_test_status != "success"):
                continue
            for item in server.tool_manifest or []:
                if not isinstance(item, dict) or not item.get("name"):
                    continue
                name = namespaced_tool_name(server.name, str(item["name"]))
                if name in seen:
                    continue
                schema = item.get("input_schema") or {"type": "object", "properties": {}, "additionalProperties": True}
                tools.append({"name": name, "description": f"MCP {server.name}: {item.get('description') or item['name']}", "parameters": schema})
                seen.add(name)
        agents = db.scalars(select(SuperAssistantRemoteAgent).where(SuperAssistantRemoteAgent.owner_id == owner_id, SuperAssistantRemoteAgent.enabled.is_(True))).all()
        for agent in agents:
            if agent.key in seen:
                continue
            tools.append({"name": agent.key, "description": f"外部助手：{agent.label}。通过异步任务执行并返回结果。", "parameters": {"type": "object", "properties": {"task": {"type": "string"}, "session_ref": {"type": ["string", "null"]}}, "required": ["task"], "additionalProperties": False}})
            seen.add(agent.key)
        plugins = db.scalars(select(SuperAssistantProcessPlugin).where(SuperAssistantProcessPlugin.owner_id == owner_id, SuperAssistantProcessPlugin.state == "enabled")).all()
        for plugin in plugins:
            name = plugin.id
            if name in seen:
                continue
            tools.append({"name": name, "description": f"用户插件：{plugin.display_name or plugin.key}。", "parameters": {"type": "object", "properties": {"arguments": {"type": "object"}}, "additionalProperties": False}})
            seen.add(name)
    except Exception:
        logger.exception("failed to build owner-scoped kernel connector schemas")
    if any(name not in seen for name in ("multica_list_agents", "multica_list_tasks", "multica_create_task")):
        try:
            from app.super_assistant import multica_service
            if multica_service.active_config(db, owner_id) is not None:
                for name in ("multica_list_agents", "multica_list_tasks", "multica_create_task"):
                    if name in seen:
                        continue
                    tools.append({"name": name, "description": f"Multica {name.removeprefix('multica_')}", "parameters": {"type": "object", "properties": {}, "additionalProperties": True}})
                    seen.add(name)
        except Exception:
            logger.exception("failed to build Multica kernel schemas")
    return tools


REQUEST_TOKEN_HARD_CAP = 32_000
_MESSAGE_OVERHEAD_TOKENS = 8
_MIN_REQUIRED_CONTENT_TOKENS = 96
_TRUNCATION_MARKER = "\n…[context truncated]…\n"


@dataclass(frozen=True, slots=True)
class _MessageCandidate:
    """A model message plus the retention policy used by the context gate."""

    role: str
    content: str
    kind: str

    def as_message(self) -> dict[str, str]:
        return {"role": self.role, "content": self.content}


def _message_token_estimate(candidate: _MessageCandidate) -> int:
    """Return a conservative request size estimate.

    UTF-8 bytes are an upper bound for token count for a byte-pair tokenizer;
    the fixed envelope allowance covers role/message framing.  The bound is
    deliberately conservative so the request gate cannot exceed its cap even
    when the provider tokenizer is unavailable in the worker.
    """

    return _MESSAGE_OVERHEAD_TOKENS + len(candidate.content.encode("utf-8"))


def _truncate_context(text: str, content_budget: int) -> str:
    """Keep both ends of an oversized value and leave an explicit marker."""

    encoded = str(text).encode("utf-8")
    if len(encoded) <= content_budget:
        return str(text)
    marker = _TRUNCATION_MARKER.encode("utf-8")
    if content_budget <= len(marker):
        return marker[:content_budget].decode("utf-8", "ignore")
    remaining = content_budget - len(marker)
    head_budget = remaining // 2
    tail_budget = remaining - head_budget
    head = encoded[:head_budget].decode("utf-8", "ignore")
    tail = encoded[-tail_budget:].decode("utf-8", "ignore") if tail_budget else ""
    return f"{head}{_TRUNCATION_MARKER}{tail}"


def _fit_candidate(candidate: _MessageCandidate, allowance: int) -> _MessageCandidate:
    """Fit one candidate to an allowance while retaining its role and kind."""

    content_budget = max(0, allowance - _MESSAGE_OVERHEAD_TOKENS)
    return _MessageCandidate(
        candidate.role,
        _truncate_context(candidate.content, content_budget),
        candidate.kind,
    )


def _bound_request_candidates(
    candidates: list[_MessageCandidate], *, context_content: str | None = None,
) -> tuple[list[_MessageCandidate], dict[str, object]]:
    """Apply one deterministic hard gate to history plus selected context.

    The goal, latest user input, and every tool/child result are mandatory.
    Mandatory values are head/tail truncated when necessary; optional older
    model messages are dropped oldest-first.  The context pack is optional and
    is admitted before optional history, then truncated if it is the only way
    to fit.  The returned trace is persisted in ``request.header``.
    """

    all_candidates = list(candidates)
    if context_content is not None:
        all_candidates.append(_MessageCandidate("system", str(context_content), "context"))
    if not all_candidates:
        return [], {
            "hard_cap": REQUEST_TOKEN_HARD_CAP,
            "original_estimated_tokens": 0,
            "estimated_tokens": 0,
            "compacted": False,
            "strategy": "required_goal_latest_user_tool_child; drop_oldest_optional; head_tail_truncate",
            "dropped_message_count": 0,
            "truncated_message_count": 0,
            "dropped_kinds": [],
            "truncated_kinds": [],
        }

    original_tokens = sum(_message_token_estimate(candidate) for candidate in all_candidates)
    required_indices: set[int] = {
        index for index, candidate in enumerate(all_candidates)
        # approval = 用户的明确决定：压缩不得丢弃，否则模型会重新申请
        # 已批准/已拒绝的动作（baseline §9 MUST-KEEP）。
        if candidate.kind in {"system", "goal", "tool_result", "child_result", "approval"}
    }
    user_indices = [
        index for index, candidate in enumerate(all_candidates)
        if candidate.kind == "user_input"
    ]
    if user_indices:
        required_indices.add(user_indices[-1])
    # A malformed/legacy history should still retain a usable system message.
    if not any(all_candidates[index].kind == "system" for index in required_indices):
        required_indices.add(0)

    # Allocate mandatory values in semantic priority order, reserving a small
    # floor for every later required value so one huge child result cannot starve
    # the latest user input or another required result.
    priority = {"system": 0, "goal": 1, "user_input": 2, "tool_result": 3, "child_result": 3}
    required_order = sorted(
        required_indices,
        key=lambda index: (priority.get(all_candidates[index].kind, 4), index),
    )
    required_minimums = [
        min(
            _message_token_estimate(all_candidates[index]),
            _MESSAGE_OVERHEAD_TOKENS + _MIN_REQUIRED_CONTENT_TOKENS,
        )
        for index in required_order
    ]
    suffix_reserve = [0] * (len(required_order) + 1)
    for position in range(len(required_order) - 1, -1, -1):
        suffix_reserve[position] = suffix_reserve[position + 1] + required_minimums[position]
    selected: dict[int, _MessageCandidate] = {}
    remaining = REQUEST_TOKEN_HARD_CAP
    for position, index in enumerate(required_order):
        candidate = all_candidates[index]
        reserve = suffix_reserve[position + 1]
        allowance = min(
            _message_token_estimate(candidate),
            max(_MESSAGE_OVERHEAD_TOKENS, remaining - reserve),
        )
        fitted = _fit_candidate(candidate, allowance)
        selected[index] = fitted
        used = _message_token_estimate(fitted)
        remaining = max(0, remaining - used)

    # Context and newest optional history are more useful than old model turns.
    # We still emit them in original sequence order after admission.
    optional_indices = [index for index in range(len(all_candidates)) if index not in required_indices]
    optional_order = sorted(
        optional_indices,
        key=lambda index: (0 if all_candidates[index].kind == "context" else 1, -index),
    )
    for index in optional_order:
        candidate = all_candidates[index]
        full = _message_token_estimate(candidate)
        if full <= remaining:
            selected[index] = candidate
            remaining -= full
            continue
        if candidate.kind == "context" and remaining > _MESSAGE_OVERHEAD_TOKENS:
            fitted = _fit_candidate(candidate, remaining)
            selected[index] = fitted
            remaining = max(0, remaining - _message_token_estimate(fitted))

    bounded = [selected[index] for index in sorted(selected)]
    dropped = [index for index in range(len(all_candidates)) if index not in selected]
    truncated = [
        index for index in selected
        if selected[index].content != all_candidates[index].content
    ]

    def _kinds(indices: list[int]) -> list[str]:
        return sorted({all_candidates[index].kind for index in indices})

    final_tokens = sum(_message_token_estimate(candidate) for candidate in bounded)
    trace: dict[str, object] = {
        "hard_cap": REQUEST_TOKEN_HARD_CAP,
        "original_estimated_tokens": original_tokens,
        "estimated_tokens": final_tokens,
        "compacted": bool(dropped or truncated),
        "strategy": "required_goal_latest_user_tool_child; drop_oldest_optional; head_tail_truncate",
        "dropped_message_count": len(dropped),
        "truncated_message_count": len(truncated),
        "dropped_kinds": _kinds(dropped),
        "truncated_kinds": _kinds(truncated),
    }
    return bounded, trace


def _collect_message_candidates(
    db, run: ExecutionRun, *, consume: bool = True, pending_ids: list[str] | None = None,
) -> list[_MessageCandidate]:
    candidates = [
        _MessageCandidate(
            "system",
            "你是 OpenOntology 的超级助手。请直接完成用户目标，并在无法完成时说明原因。",
            "system",
        ),
        _MessageCandidate("user", run.goal, "goal"),
    ]
    message_events = db.scalars(select(ExecutionEvent).where(ExecutionEvent.run_id == run.id, ExecutionEvent.event_type == "assistant.message").order_by(ExecutionEvent.seq)).all()
    seen_artifacts: set[str] = set()
    for event in message_events:
        ref = str((event.payload or {}).get("message_ref") or "")
        artifact_id = ref.removeprefix("artifact://")
        artifact = db.get(Artifact, artifact_id) if artifact_id else None
        if artifact is not None and artifact.inline_content and artifact.id not in seen_artifacts:
            kind = (
                "child_result"
                if artifact.kind in {"child.result", "assistant.child.result"}
                else "tool_result"
                if artifact.kind.endswith(".result") or artifact.kind in {"external.result", "tool.result"}
                else "assistant"
            )
            candidates.append(_MessageCandidate("assistant", artifact.inline_content, kind))
            seen_artifacts.add(artifact.id)
    def _question_text(question_id: str | None) -> str:
        if not question_id:
            return ""
        row = db.scalar(select(InboxItem).where(
            InboxItem.run_id == run.id, InboxItem.kind == "question_answer",
            InboxItem.source == "system", InboxItem.question_id == question_id,
        ).order_by(InboxItem.accepted_at.desc(), InboxItem.id.desc()))
        return str((row.payload or {}).get("question") or "") if row is not None else ""

    consumed_events = db.scalars(
        select(ExecutionEvent)
        .where(ExecutionEvent.run_id == run.id, ExecutionEvent.event_type == "inbox.consumed")
        .order_by(ExecutionEvent.seq)
    ).all()
    consumed_ids: set[str] = set()
    for event in consumed_events:
        inbox_id = str((event.payload or {}).get("inbox_id") or "")
        item = db.get(InboxItem, inbox_id) if inbox_id else None
        if item is None or item.id in consumed_ids:
            continue
        payload = item.payload or {}; content = payload.get("content") or payload.get("content_ref")
        if content:
            # 回答必须与其问题成对出现：唤醒后模型只见答案不见问题会误解
            # 上下文。问题原文以 system 候选注入，紧跟用户回答。
            if item.kind == "question_answer" and item.question_id:
                question = _question_text(item.question_id)
                if question:
                    candidates.append(_MessageCandidate("system", f"系统提问：{question[:500]}", "system"))
            candidates.append(_MessageCandidate("user", str(content), "user_input"))
        consumed_ids.add(item.id)
    pending = db.scalars(select(InboxItem).where(InboxItem.run_id == run.id, InboxItem.status == "pending", InboxItem.source == "user").order_by(InboxItem.accepted_at, InboxItem.id)).all()
    for item in pending:
        payload = item.payload or {}; content = payload.get("content") or payload.get("content_ref")
        if content:
            if item.kind == "question_answer" and item.question_id:
                question = _question_text(item.question_id)
                if question:
                    candidates.append(_MessageCandidate("system", f"系统提问：{question[:500]}", "system"))
            candidates.append(_MessageCandidate("user", str(content), "user_input"))
        if consume:
            append_event(
                db, run, event_type="inbox.consumed",
                payload={"inbox_id": item.id, "kind": item.kind, "question_id": item.question_id},
                actor={"kind": "worker"}, command_id=f"inbox-consume:{item.id}",
                idempotency_key=f"inbox-consumed:{item.id}",
            )
            item.status, item.consumed_at = "consumed", _now()
        elif pending_ids is not None:
            pending_ids.append(item.id)
    from .models import Approval
    approvals = db.scalars(select(Approval).where(Approval.run_id == run.id, Approval.status.in_(("approved", "denied"))).order_by(Approval.decided_at, Approval.id)).all()
    for approval in approvals:
        candidates.append(_MessageCandidate("system", f"用户审批结果：{approval.status}（审批 {approval.id}）", "approval"))
    # 已过期且未获回答的问题必须进入模型视图：模型不得假设答案，应按
    # 失败分支继续推进或如实说明缺口。已接受回答（存在 user 侧回答行）的
    # 问题不得再注入"未获回答"；同一 question_id 的原始行+reask 行只注入一次。
    answered_question_ids = set(db.scalars(select(InboxItem.question_id).where(
        InboxItem.run_id == run.id,
        InboxItem.kind == "question_answer",
        InboxItem.source == "user",
        InboxItem.question_id.isnot(None),
    )).all())
    injected_expired: set[str] = set()
    expired_questions = db.scalars(
        select(InboxItem).where(
            InboxItem.run_id == run.id,
            InboxItem.kind == "question_answer",
            InboxItem.status == "expired",
            InboxItem.source == "system",
        ).order_by(InboxItem.accepted_at, InboxItem.id)
    ).all()
    for item in expired_questions:
        if item.question_id and (item.question_id in answered_question_ids or item.question_id in injected_expired):
            continue
        if item.question_id:
            injected_expired.add(item.question_id)
        question = str((item.payload or {}).get("question") or "").strip()
        if question:
            candidates.append(_MessageCandidate(
                "system",
                f"问题已过期且未获回答：{question[:500]}（按 {item.expiry_policy or 'fail_run'} 策略继续，不要假设答案）",
                "system",
            ))
    return candidates


def _consume_pending_inputs(db, run, inbox_ids: list[str], token) -> None:
    """Consume inputs only after a model result is durably recorded.

    The list is captured before provider work starts.  Locking each row here
    prevents a concurrent replay from turning a pending item into an
    at-most-once message while preserving the existing event-sourced history.
    """
    for inbox_id in inbox_ids:
        item = db.scalar(select(InboxItem).where(
            InboxItem.id == inbox_id, InboxItem.run_id == run.id,
        ).with_for_update())
        if item is None or item.status != "pending":
            continue
        append_event(
            db, run, event_type="inbox.consumed",
            payload={"inbox_id": item.id, "kind": item.kind, "question_id": item.question_id},
            actor={"kind": "worker"}, command_id=f"inbox-consume:{item.id}",
            idempotency_key=f"inbox-consumed:{item.id}", lease=token,
        )
        item.status, item.consumed_at = "consumed", _now()


def _rebuild_messages(
    db, run: ExecutionRun, *, with_trace: bool = False,
) -> list[dict] | tuple[list[dict], dict[str, object]]:
    """Rebuild bounded history; request construction applies the final cap.

    ``with_trace`` is used by request construction/tests that need to expose
    why history was compacted.  The default keeps the original list-returning
    helper contract for callers that only need model messages.
    """

    candidates, trace = _bound_request_candidates(_collect_message_candidates(db, run))
    messages = [candidate.as_message() for candidate in candidates]
    return (messages, trace) if with_trace else messages


def _open_turn(db, run, *, trigger_ref: str, lease) -> ExecutionTurn:
    turn = db.scalar(select(ExecutionTurn).where(ExecutionTurn.run_id == run.id, ExecutionTurn.status == "open").order_by(ExecutionTurn.turn_no.desc()))
    if turn is not None: return turn
    latest = db.scalar(select(ExecutionTurn.turn_no).where(ExecutionTurn.run_id == run.id).order_by(ExecutionTurn.turn_no.desc()))
    turn = ExecutionTurn(run_id=run.id, turn_no=(latest + 1 if latest is not None else 0), trigger_ref=trigger_ref); db.add(turn); db.flush(); return turn


def _next_call_index(db, run_id: str) -> int:
    latest = db.scalar(select(ExecutionCall.call_index).where(ExecutionCall.run_id == run_id).order_by(ExecutionCall.call_index.desc()))
    return int(latest + 1 if latest is not None else 0)


def _wait_request(result: dict, tool_calls: list[dict]) -> dict | None:
    value = result.get("wait_for_input") or result.get("needs_input") or result.get("request_input")
    if value:
        detail = value if isinstance(value, dict) else {"question": str(value)}
        return {"kind": "question_answer", "reason": detail.get("reason") or "question", "question_id": detail.get("question_id") or uuid.uuid4().hex, "question": detail.get("question") or detail.get("prompt") or "请补充必要信息"}
    value = result.get("wait_for_approval") or result.get("approval_request")
    if value:
        detail = value if isinstance(value, dict) else {"target": str(value)}
        return {"kind": "approval_decision", "reason": "approval_required", "target_ref": detail.get("target_ref") or detail.get("target") or "approval", "target_summary": detail.get("target_summary") or detail.get("target") or "需要用户审批", "parameter_summary": detail.get("parameter_summary") or "{}", "scope_summary": detail.get("scope_summary") or "run scope"}
    value = result.get("wait_for_external") or result.get("external_call")
    if value:
        detail = value if isinstance(value, dict) else {"target_ref": str(value)}
        wait = {
            "kind": "external_event",
            "reason": detail.get("reason") or "external_call",
            "target_ref": detail.get("target_ref") or detail.get("target") or "external",
            "_detail": detail,
            "message": detail.get("message") or detail.get("prompt"),
            "session_ref": detail.get("session_ref"),
            "input_ref": detail.get("input_ref"),
        }
        return wait
    return None


def _persist_assistant_artifact(db, run, call, attempt, content: str, token):
    artifact = Artifact(owner_id=run.owner_id, run_id=run.id, call_id=call.id, kind="assistant.message", mime_type="text/markdown", size=len(content.encode()), checksum=_checksum(content), storage_ref=f"inline://{run.id}/{attempt.id}", inline_content=content, status="complete", integrity_status="verified", business_status="success", visibility="owner")
    db.add(artifact); db.flush()
    append_event(db, run, event_type="assistant.delta", payload={"attempt_id": attempt.id, "delta_seq": 0, "content_ref": f"artifact://{artifact.id}"}, actor={"kind": "worker"}, command_id=f"attempt:{attempt.id}", idempotency_key=f"delta:{attempt.id}:0", lease=token)
    append_event(db, run, event_type="assistant.message", payload={"attempt_id": attempt.id, "message_ref": f"artifact://{artifact.id}"}, actor={"kind": "worker"}, command_id=f"attempt:{attempt.id}", idempotency_key=f"message:{attempt.id}", lease=token)
    return artifact


def _multica_call_evidence(call) -> tuple[str | None, str | None, str | None]:
    """Source evidence a Multica Call carries: (bound revision id, reference
    base_url, reference workspace_id).  The Call column is authoritative;
    revision metadata embedded in the reference binds legacy rows that were
    reconciled against refs written by a bound flow."""
    metadata = multica_ref_metadata(call.remote_task_ref)
    bound = call.multica_profile_revision_id or (metadata or {}).get("profile_revision_id")
    return (
        str(bound) if bound else None,
        (metadata or {}).get("base_url"),
        (metadata or {}).get("workspace_id"),
    )


def _multica_resolve_source(
    db, owner_id: str, target: str, capability_revision: int,
    bound_revision_id: str | None, ref_base_url: str | None, ref_workspace_id: str | None,
):
    """Resolve ``(config, revision_id)`` a Multica Call must execute against.

    Fail-closed source proof — raises :class:`ContractError` when the source
    cannot be proven, so an old reference is never retargeted to the currently
    active profile:

    - an explicit binding (Call column, else revision metadata on the
      reference) resolves that immutable revision forever — a profile switch,
      soft delete or token edit (new retired revision) keeps it resolvable,
      only an explicit revocation fails;
    - endpoint/workspace evidence on an old reference resolves the unique
      usable revision of exactly that source via ``config_for_source``;
    - a pure-legacy reference is resolved from the authoritative persisted
      capability digest: the frozen ``CapabilityRevision.manifest_hash`` is
      the only durable record of the source the Call was created under, and
      the owner's revisions are read across any later profile switch to find
      a usable unrevoked revision whose digest proves it.  A digest whose
      credential was explicitly revoked on any matching revision — including
      an identical twin row — fails closed.  Without a persisted snapshot —
      or when no usable revision matches — nothing proves the source, and
      the Call fails closed instead of guessing.

    The returned revision id is what closures must hand to the service layer
    (its query/cancel contract requires an explicit source); the active
    profile is never borrowed for a legacy Call.
    """
    if bound_revision_id:
        config = multica_config_for(db, owner_id, bound_revision_id)
        if config is None:
            raise ContractError("multica profile revision is no longer resolvable")
        return config, bound_revision_id
    if ref_base_url and ref_workspace_id:
        config = multica_config_for(
            db, owner_id, base_url=ref_base_url, workspace_id=ref_workspace_id,
        )
        if config is None:
            raise ContractError("multica reference source is no longer resolvable")
        return config, str(config.id)
    snapshot = _capability_snapshot(db, target, capability_revision)
    if snapshot is None:
        raise ContractError("multica legacy call has no persisted capability snapshot")
    if not snapshot.enabled:
        raise ContractError("multica legacy capability is disabled")
    revision = _multica_revision_for_digest(db, owner_id, snapshot.manifest_hash)
    if revision is None:
        raise ContractError("multica legacy call no longer matches any usable source revision")
    return revision, str(revision.id)


def _multica_revision_for_digest(db, owner_id: str, manifest_hash: str):
    """The owner's usable unrevoked revision whose digest proves the source.

    A canonical pure DB read, narrowly scoped to the owner's profiles.  It
    mirrors the service's revision semantics (``config_for_revision`` /
    ``config_for_source``): retired revisions stay resolvable — a token edit
    must not strand pending work on the old credential — while revoked,
    disabled or incomplete revisions never authorize execution.  Identical
    digests cover the identical endpoint/workspace/credential triple, so the
    deterministic latest-first pick among them is proof, not a guess — with
    one security carve-out: when ANY digest-matching revision is revoked, the
    credential behind that digest was explicitly withdrawn, and no twin row
    may be substituted for it; resolution fails closed instead.  Explicit
    bindings (Call column or reference evidence) never pass through here.
    Returns ``None`` (fail closed) when no usable revision matches.
    """
    from app.super_assistant.models import (
        SuperAssistantMulticaProfile,
        SuperAssistantMulticaProfileRevision,
    )

    rows = db.scalars(select(SuperAssistantMulticaProfileRevision).join(
        SuperAssistantMulticaProfile,
        SuperAssistantMulticaProfile.id == SuperAssistantMulticaProfileRevision.profile_id,
    ).where(
        SuperAssistantMulticaProfile.owner_id == str(owner_id),
    ).order_by(
        SuperAssistantMulticaProfileRevision.created_at.desc(),
        SuperAssistantMulticaProfileRevision.revision_no.desc(),
    )).all()
    matches: list[SuperAssistantMulticaProfileRevision] = []
    for row in rows:
        if not (str(row.base_url or "").strip() and str(row.workspace_id or "").strip() and row.token_encrypted):
            continue
        if multica_config_digest_value(row) == manifest_hash:
            matches.append(row)
    if any(row.revoked_at is not None for row in matches):
        # A revoked match revokes the credential itself: an unrevoked twin
        # with the identical ciphertext must never be substituted for it.
        return None
    for row in matches:
        if row.enabled:
            return row
    return None


def _multica_freeze_source(db, owner_id: str):
    """``(digest, revision_id)`` of the ONE effective binding NEW work freezes.

    A single projection read returns both the manifest digest (which derives
    the frozen capability revision number) and the profile revision id (which
    becomes the Call's immutable source binding).  Because both come from the
    same effective revision row, a profile switch between tool menu and
    launch — or any other change of the effective binding mid-flight — can
    never freeze a digest from one source with the revision id of another.
    ``None`` means no usable source is active.
    """
    config = multica_config_for(db, owner_id)
    if config is None:
        return None
    revision_id = str(getattr(config, "profile_revision_id", "") or "") or None
    return multica_config_digest_value(config), revision_id


def _multica_freeze_capability(db, owner_id: str, target: str) -> tuple[int, str | None]:
    """``(capability_revision, source binding)`` frozen from one binding read.

    Both values derive from the single :func:`_multica_freeze_source` read, so
    the persisted capability digest behind the revision number and the Call's
    ``multica_profile_revision_id`` always describe the same effective source.
    """
    default = 2 if target == "multica_create_task" else 1
    frozen = _multica_freeze_source(db, owner_id)
    if frozen is None:
        return default, None
    digest, revision_id = frozen
    return _capability_revision_for_hash(db, target, digest, default), revision_id


def _external_call_capability_stale(db, run, call) -> bool:
    """True when a Call's frozen capability can no longer authorize it.

    Multica Calls are judged against their proven source: an unprovable source
    is terminal (fail closed), a bound revision whose persisted snapshot hash
    drifted is terminal, and transient resolution errors stay retryable.
    Other targets keep the historical revision-number and enabled semantics.
    """
    target = str(call.target_ref or "")
    if target in MULTICA_TOOL_KEYS:
        try:
            bound_revision_id, ref_base_url, ref_workspace_id = _multica_call_evidence(call)
            config, _ = _multica_resolve_source(
                db, run.owner_id, target, int(call.capability_revision),
                bound_revision_id, ref_base_url, ref_workspace_id,
            )
        except ContractError:
            return True
        except Exception:
            logger.exception("failed to resolve multica source for target=%s", target)
            return False
        if bound_revision_id:
            snapshot = _capability_snapshot(db, target, int(call.capability_revision))
            return snapshot is not None and snapshot.manifest_hash != multica_config_digest_value(config)
        return False
    try:
        if _capability_revision_for_target(db, run.owner_id, target) != int(call.capability_revision):
            return True
        if target:
            from .models import CapabilityRevision

            snapshot = db.scalar(select(CapabilityRevision).where(
                CapabilityRevision.key == target,
                CapabilityRevision.revision == int(call.capability_revision),
            ))
            return snapshot is not None and not snapshot.enabled
    except Exception:
        logger.exception("failed to resolve capability staleness for target=%s", target)
        return False
    return False


def _capability_revision_for_hash(db, key: str, manifest_hash: str, default: int) -> int:
    from .models import CapabilityRevision
    from sqlalchemy import inspect
    bind = db.get_bind()
    if bind is None or not inspect(bind).has_table(CapabilityRevision.__tablename__):
        return default
    rows = db.scalars(select(CapabilityRevision).where(
        CapabilityRevision.key == key,
    ).order_by(CapabilityRevision.revision.desc())).all()
    for row in rows:
        if row.enabled and row.manifest_hash == manifest_hash:
            return int(row.revision)
    return (int(rows[0].revision) + 1) if rows else default


def _capability_revision_for_target(db, owner_id: str, target_ref: str | None) -> int:
    """Resolve the immutable revision recorded on a new external Call."""
    target = str(target_ref or "").strip()
    if target.startswith("multica_"):
        frozen = _multica_freeze_source(db, owner_id)
        if frozen is not None:
            return _capability_revision_for_hash(db, target, frozen[0], 2 if target == "multica_create_task" else 1)
        return 2 if target == "multica_create_task" else 1
    try:
        from app.super_assistant.models import SuperAssistantProcessPlugin
        plugin = db.scalar(select(SuperAssistantProcessPlugin).where(
            SuperAssistantProcessPlugin.owner_id == owner_id,
            SuperAssistantProcessPlugin.state == "enabled",
            (SuperAssistantProcessPlugin.id == target) | (SuperAssistantProcessPlugin.key == target),
        ))
        if plugin is not None:
            return int(plugin.revision)
        from app.super_assistant.models import SuperAssistantMcpServer
        from app.super_assistant.mcp_client import namespaced_tool_name
        for server in db.scalars(select(SuperAssistantMcpServer).where(
            SuperAssistantMcpServer.owner_id == owner_id,
            SuperAssistantMcpServer.enabled.is_(True),
        )).all():
            if any(
                isinstance(tool, dict)
                and namespaced_tool_name(server.name, str(tool.get("name") or "")) == target
                for tool in (server.tool_manifest or [])
            ):
                digest = getattr(server, "manifest_hash", None) or _external_config_hash({
                    "kind": "mcp", "transport": server.transport, "url": server.url,
                    "command": server.command, "args": server.args or [],
                    "headers": server.headers_encrypted, "env": server.env_encrypted,
                    "tools": server.tool_manifest or [],
                })
                return _capability_revision_for_hash(db, target, digest, int(getattr(server, "manifest_revision", 1) or 1))
        from app.super_assistant.models import SuperAssistantRemoteAgent
        remote = db.scalar(select(SuperAssistantRemoteAgent).where(
            SuperAssistantRemoteAgent.owner_id == owner_id,
            SuperAssistantRemoteAgent.enabled.is_(True),
            (SuperAssistantRemoteAgent.id == target) | (SuperAssistantRemoteAgent.key == target),
        ))
        if remote is not None:
            digest = _external_config_hash({
                "kind": "remote_agent", "key": remote.key, "endpoint": remote.endpoint,
                "token": remote.token_encrypted, "mode": remote.mode,
                "timeout_seconds": remote.timeout_seconds, "rap_version": remote.rap_version,
            })
            return _capability_revision_for_hash(db, remote.key, digest, 1)
    except Exception:
        logger.exception("failed to resolve capability revision for target=%s", target)
    return 1


def _external_config_hash(value: dict) -> str:
    # Single implementation: the formula lives in the connectors layer
    # (``stable_manifest_hash``) so the Multica digest and every manifest
    # hash here share it without an import cycle.
    return stable_manifest_hash(value)


def _capability_snapshot(db, key: str, revision: int):
    from sqlalchemy import inspect
    from .models import CapabilityRevision
    bind = db.get_bind()
    if bind is None or not inspect(bind).has_table(CapabilityRevision.__tablename__):
        return None
    return db.scalar(select(CapabilityRevision).where(
        CapabilityRevision.key == str(key), CapabilityRevision.revision == int(revision),
    ))


def _close_model_call(db, run, call, attempt, step, artifact, token):
    evidence_ref = f"artifact://{artifact.id}" if artifact is not None else None
    append_event(db, run, event_type="call.outcome_changed", payload={"call_id": call.id, "status": "closed", "outcome": "completed", "evidence_ref": evidence_ref, "connector_id": None, "provider_event_id": None}, actor={"kind": "worker"}, command_id=f"attempt:{attempt.id}", idempotency_key=f"outcome:{call.id}", lease=token)
    append_event(db, run, event_type="attempt.result", payload={"attempt_id": attempt.id, "provider_status": "completed", "result_ref": evidence_ref, "error_ref": None, "safe_to_retry": False, "token_usage_ref": None, "cost_ref": None}, actor={"kind": "worker"}, command_id=f"attempt:{attempt.id}", idempotency_key=f"result:{attempt.id}", lease=token)
    call.status, call.outcome = "closed", "completed"; attempt.provider_status, attempt.result_ref, attempt.finished_at = "completed", evidence_ref, _now()


def _reject_ontology_write_capability(capability_key: str | None) -> None:
    """YIYA-36 P2-5：kernel 侧本体写能力 fail-closed。

    本体业务写的唯一入口是确认协议（cid 绑定 + 一次用户确认 + guard）；
    kernel 当前没有按该协议派发的 builtin ontology capability。在 call
    创建面显式拒绝 ``ontology:*`` 写能力键，防止未来 connector/plugin
    以任意 capability key 绕过确认协议。启用完整 gated 派发前此守卫
    不得移除。
    """
    key = str(capability_key or "")
    from app.super_assistant.ontology_tools import (
        ONTOLOGY_EXECUTE_CAPABILITY, ONTOLOGY_READ_CAPABILITIES,
    )
    allowed = set(ONTOLOGY_READ_CAPABILITIES) | {
        "ontology:discover", "ontology:structure", "ontology:query",
        ONTOLOGY_EXECUTE_CAPABILITY,
    }
    if key.startswith(("ontology:", "ontology.")) and key not in allowed:
        from .contracts import ContractError
        raise ContractError(
            "ontology write capability is not dispatched via kernel; "
            "use the confirmation protocol (ontology_execute_action)")


def _ontology_approval_summaries(db, run, ontology_request: dict):
    """从确认协议 display 生成审批卡三段人类可读摘要。

    审批必须让用户看清本体动作、目标与最终参数（含参数来源），不能只给
    confirmationId。display 缺失/确认不可读时返回 None，调用方退回原始
    摘要，不阻断审批门落地。"""
    from app.models.user import User
    from app.super_assistant import ontology_tools

    user = db.scalar(select(User).where(User.id == run.owner_id))
    if user is None:
        return None
    confirmation = ontology_tools.kernel_confirmation_status(
        db, user, ontology_request)
    display = (confirmation or {}).get("display") or {}
    if not display:
        return None
    action = display.get("action") or {}
    ontology = display.get("ontology") or {}
    target = display.get("target") or {}
    release = display.get("release") or {}
    action_label = str(action.get("name") or action.get("id")
                       or ontology_request.get("confirmationId"))
    target_label = str(target.get("label") or target.get("id") or "")
    target_summary = (f"{action_label} @ {target_label}" if target_label
                      else action_label)
    parameters = [p for p in (display.get("parameters") or [])
                  if isinstance(p, dict)]
    parameter_summary = "; ".join(
        f"{p.get('name')}={p.get('value')!r} (source: {p.get('source')})"
        for p in parameters) or "(no parameters)"
    scope_summary = (
        f"ontology {ontology.get('name') or ontology.get('id')}"
        f" release {release.get('version') or release.get('id')}"
        f"; requiresApproval={bool(display.get('requiresApproval'))}")
    return target_summary, parameter_summary[:2000], scope_summary, display


def _persist_waiting_state(db, run, turn, step, wait, token, *, call=None):
    kind = wait.get("kind") or "resume"; run.wait_reason = wait.get("reason") or kind; target_ref = wait.get("target_ref"); inbox = None; external_call = None; question_expires_at = None; expiry_policy = None; gated = False
    if kind == "approval_decision":
        from .models import Approval
        approval = Approval(owner_id=run.owner_id, run_id=run.id, call_id=call.id if call is not None else None, target_summary=str(wait.get("target_summary") or "需要用户审批"), parameter_summary=str(wait.get("parameter_summary") or "{}"), scope_summary=str(wait.get("scope_summary") or "run scope"), capability_revision=1, parameter_hash=_checksum(str(wait)), status="pending", expires_at=min(run.deadline or (_now() + timedelta(hours=24)), _now() + timedelta(hours=1)))
        db.add(approval); db.flush()
        inbox = InboxItem(run_id=run.id, kind=kind, priority=10, status="pending", approval_id=approval.id, target_ref=target_ref or approval.id, payload={"approval_id": approval.id}, source="system", expires_at=approval.expires_at, expiry_policy="fail_run", idempotency_key=f"approval:{approval.id}"); db.add(inbox); db.flush()
        append_event(db, run, event_type="approval.requested", payload={"approval_id": approval.id, "run_id": run.id, "call_id": approval.call_id, "scope_snapshot_ref": run.permission_snapshot_ref or f"run://{run.id}/scope", "expires_at": approval.expires_at.isoformat()}, actor={"kind": "worker"}, command_id=f"approval:{approval.id}", idempotency_key=f"approval-request:{approval.id}", lease=token)
    elif kind in {"question_answer", "external_event"}:
        if kind == "external_event" and call is not None:
            _reject_ontology_write_capability(call.capability_key)
        ontology_request = None
        if kind == "external_event":
            from app.super_assistant.ontology_tools import (
                ONTOLOGY_EXECUTE_CAPABILITY, build_ontology_execute_request,
                parse_ontology_execute_request,
            )
            detail = wait.get("_detail") or {}
            if (str(target_ref or "") == ONTOLOGY_EXECUTE_CAPABILITY
                    or str(detail.get("capability") or "")
                    == ONTOLOGY_EXECUTE_CAPABILITY):
                ontology_request = parse_ontology_execute_request(
                    build_ontology_execute_request(
                        confirmation_id=str(detail.get("confirmationId") or ""),
                        session_id=str(detail.get("sessionId")
                                        or run.conversation_id or ""),
                        ontology_id=str(detail.get("ontologyId") or ""),
                        payload_hash=str(detail.get("payloadHash") or "")))
                if ontology_request is None:
                    from .contracts import ContractError
                    raise ContractError(
                        "ontology execute request is missing required fields")
            # The model decision is closed above; the requested remote work is
            # a separate long-lived Call so reconciliation can advance it
            # without reopening the model Call.
            multica_revision_binding = None
            if ontology_request is not None:
                from app.super_assistant.ontology_tools import (
                    ONTOLOGY_EXECUTE_CAPABILITY,
                )
                input_ref = json.dumps(ontology_request, ensure_ascii=False,
                                       sort_keys=True)
                capability_revision = 1
                side_effect_class = SideEffectClass.NON_IDEMPOTENT_WRITE.value
                call_capability = ONTOLOGY_EXECUTE_CAPABILITY
                call_target = f"ontology:{ontology_request['ontologyId']}"
                call_idem = (f"ontology-execute:{run.id}:"
                             f"{ontology_request['confirmationId']}")
            else:
                input_ref = wait.get("input_ref") or json.dumps(
                    {"message": str(wait.get("message") or run.goal), "session_ref": wait.get("session_ref")},
                    ensure_ascii=False,
                )
                call_capability = f"external:{target_ref or 'agent'}"
                call_target = target_ref
                call_idem = f"external:{run.id}:{run.version}:{target_ref or 'agent'}"
                if str(call_target or "") in MULTICA_TOOL_KEYS:
                    # One effective-binding read freezes BOTH the capability
                    # digest (-> frozen revision number) and the profile
                    # source binding together: a config switch between tool
                    # menu and launch may change the pair, but the Call can
                    # never carry a digest from one source with the revision
                    # id of another.  An unavailable source stays unbound and
                    # remains subject to the same fail-closed snapshot proof
                    # as every legacy Call.
                    capability_revision, multica_revision_binding = _multica_freeze_capability(
                        db, run.owner_id, str(call_target))
                else:
                    capability_revision = _capability_revision_for_target(db, run.owner_id, target_ref)
                snapshot = _capability_snapshot(db, str(target_ref or "agent"), int(capability_revision)) if target_ref else None
                side_effect_class = getattr(snapshot, "side_effect_class", None) or SideEffectClass.EXTERNAL_ASYNC.value
            external_call = ExecutionCall(run_id=run.id, turn_id=turn.id, step_id=step.id if step is not None else None, call_index=_next_call_index(db, run.id), capability_key=call_capability, capability_revision=capability_revision, target_ref=call_target, input_snapshot_ref=input_ref, side_effect_class=side_effect_class, authorization_snapshot_ref=run.permission_snapshot_ref, idempotency_key=call_idem, status="offered", outcome="not_sent", lease_epoch=token.epoch, lease_owner=token.owner, lease_expires_at=token.expires_at, multica_profile_revision_id=multica_revision_binding)
            db.add(external_call); db.flush()
            append_event(db, run, event_type="call.intent", payload={"call_id": external_call.id, "capability_key": external_call.capability_key, "capability_revision": capability_revision, "input_snapshot_ref": external_call.input_snapshot_ref or f"run:{run.id}:external", "side_effect_class": side_effect_class, "idempotency_key": external_call.idempotency_key}, actor={"kind": "worker"}, command_id=f"call:{external_call.id}:intent", idempotency_key=f"call-intent:{external_call.id}", lease=token)
            append_event(db, run, event_type="call.outcome_changed", payload={"call_id": external_call.id, "status": "offered", "outcome": "not_sent", "evidence_ref": None, "connector_id": target_ref, "provider_event_id": None}, actor={"kind": "worker"}, command_id=f"call:{external_call.id}:waiting", idempotency_key=f"call-waiting:{external_call.id}", connector_id=target_ref, lease=token)
            gated = requires_approval(side_effect_class)
            if gated:
                # 审批门：需审批的 Call 只落地 intent，不写派发 Outbox——provider
                # 在用户决定前绝不能被接触。批准后由决策端点补写
                # external-dispatch；拒绝/过期则收敛为 closed/not_sent。
                from .models import Approval
                from .policies import approval_expires_at
                deadline = run.deadline
                if deadline is not None and deadline.tzinfo is None:
                    deadline = deadline.replace(tzinfo=timezone.utc)
                summaries = (_ontology_approval_summaries(db, run,
                                                           ontology_request)
                             if ontology_request is not None else None)
                if ontology_request is not None and summaries is None:
                    # 本体审批卡没有可读的确认 display（确认丢失/不可读）时
                    # fail-closed：不允许只有 confirmationId 的裸审批。
                    from .contracts import ContractError
                    raise ContractError(
                        "ontology approval requires a readable confirmation "
                        "display (action/target/parameters)")
                approval = Approval(
                    owner_id=run.owner_id, run_id=run.id, call_id=external_call.id,
                    target_summary=(summaries[0] if summaries
                                    else str(target_ref or "external")),
                    parameter_summary=(summaries[1] if summaries
                                       else str(input_ref or "")[:2000]),
                    scope_summary=(summaries[2] if summaries
                                   else str(run.permission_snapshot_ref or f"run://{run.id}/scope")),
                    capability_revision=int(capability_revision),
                    parameter_hash=_checksum(str(input_ref or "")),
                    status="pending",
                    expires_at=approval_expires_at(now=_now(), requested_ttl=timedelta(hours=1), run_deadline=deadline or _now() + timedelta(hours=24)),
                )
                db.add(approval); db.flush()
                approval_payload = {"approval_id": approval.id,
                                    "call_id": external_call.id}
                if ontology_request is not None:
                    approval_payload["confirmation_id"] = str(
                        ontology_request.get("confirmationId") or "")
                approval_inbox = InboxItem(run_id=run.id, kind="approval_decision", priority=10, status="pending", approval_id=approval.id, call_id=external_call.id, target_ref=external_call.id, payload=approval_payload, source="system", expires_at=approval.expires_at, expiry_policy="fail_run", idempotency_key=f"approval:{approval.id}")
                db.add(approval_inbox); db.flush()
                approval_event_payload = {
                    "approval_id": approval.id, "run_id": run.id,
                    "call_id": external_call.id,
                    "scope_snapshot_ref": run.permission_snapshot_ref or f"run://{run.id}/scope",
                    "expires_at": approval.expires_at.isoformat(),
                    "target_summary": approval.target_summary,
                    "parameter_summary": approval.parameter_summary,
                    "scope_summary": approval.scope_summary,
                    "confirmation_id": approval_payload.get("confirmation_id"),
                }
                if summaries is not None:
                    # 与 RunView/confirmation_out 同构的 display 投影 — SSE
                    # reducer 不必回查 GET 也能渲染审批卡。
                    approval_event_payload["confirmation"] = {
                        "confirmationId": ontology_request.get("confirmationId"),
                        "payloadHash": ontology_request.get("payloadHash"),
                        "display": summaries[3],
                    }
                append_event(db, run, event_type="approval.requested", payload=approval_event_payload, actor={"kind": "worker"}, command_id=f"approval:{approval.id}", idempotency_key=f"approval-request:{approval.id}", lease=token)
            else:
                _add_outbox(
                    db,
                    run,
                    command_id=f"external-dispatch:{external_call.id}",
                    message_ref=f"call://{external_call.id}",
                    subject=f"sa.execution.call.{run.owner_id}",
                )
        if kind == "question_answer":
            deadline = run.deadline
            if deadline is not None and deadline.tzinfo is None:
                deadline = deadline.replace(tzinfo=timezone.utc)
            question_expires_at = min(deadline, _now() + timedelta(minutes=30)) if deadline else _now() + timedelta(minutes=30)
            # 可选信息默认 reask_once（二次到期由恢复扫描降级为 fail_branch）；
            # 必需绑定（如业务探索委派的本体+草稿绑定）默认 fail_branch：
            # 到期只结束当前等待分支并保留其他可推进工作。只有明确的 Run 安全
            # 前置条件（审批等）使用 fail_run。
            expiry_policy = "fail_branch" if wait.get("reason") == "delegation_binding_required" else "reask_once"
    if kind != "child_run" and inbox is None:
        inbox = InboxItem(run_id=run.id, kind=kind, priority=20 if kind == "external_event" else 30, status="pending", call_id=external_call.id if external_call is not None else None, question_id=wait.get("question_id"), target_ref=target_ref, payload={"question": wait.get("question")} if kind == "question_answer" else {"target_ref": target_ref}, source="system", expires_at=question_expires_at, expiry_policy=expiry_policy, idempotency_key=f"wait:{run.id}:{run.version}:{kind}"); db.add(inbox); db.flush()
    before = run.status; run.status = "waiting_approval" if gated else {"question_answer": "waiting_input", "approval_decision": "waiting_approval", "external_event": "waiting_external", "child_run": "waiting_external", "resume": "waiting_retry"}.get(kind, "waiting_retry"); run.version += 1
    if gated:
        run.wait_reason = "approval"
    if inbox is not None:
        append_event(db, run, event_type="inbox.appended", payload={"inbox_id": inbox.id, "kind": kind, "target_ref": target_ref or inbox.id, "expiry_policy": expiry_policy or "none", "question_id": inbox.question_id}, actor={"kind": "worker"}, command_id=f"wait:{run.id}:{run.version}", idempotency_key=f"wait-event:{run.id}:{run.version}", lease=token)
    reason = {
        "waiting_input": "waiting_input", "waiting_approval": "waiting_approval",
        "waiting_external": "waiting_external", "waiting_retry": "waiting_retry",
    }.get(run.status, "waiting_retry")
    if step is not None:
        if step.status != "closed":
            step.status, step.close_reason, step.closed_at = "closed", reason, _now()
            append_event(db, run, event_type="step.closed", payload={"step_id": step.id, "reason": reason}, actor={"kind": "worker"}, command_id=f"step:{step.id}:wait", idempotency_key=f"step-wait:{step.id}", lease=token)
        elif step.close_reason != reason:
            # The model Call may already have closed the Step as
            # ``decision_complete`` immediately before the activation limit.
            # Update the durable projection without emitting a second close
            # event; an event-sourced projection sees the final reason.
            step.close_reason = reason
    turn.status, turn.close_reason, turn.closed_at = "closed", reason, _now(); append_event(db, run, event_type="turn.closed", payload={"turn_id": turn.id, "reason": reason}, actor={"kind": "worker"}, command_id=f"turn:{turn.id}:wait", idempotency_key=f"turn-wait:{turn.id}", lease=token)
    append_event(db, run, event_type="run.status_changed", payload={"from": before, "to": run.status, "reason": run.wait_reason, "actor": "worker", "version": run.version}, actor={"kind": "worker"}, command_id=f"run:{run.id}:wait:{run.version}", idempotency_key=f"run-wait:{run.id}:{run.version}", lease=token)
    # A yielded Turn must not hold a worker lease across human/external wait.
    run.lease_owner, run.lease_expires_at = None, None


def _fence_stale_activation(db, run, token) -> None:
    """Reconcile Calls owned by a worker whose lease was fenced."""
    stale_calls = db.scalars(select(ExecutionCall).where(
        ExecutionCall.run_id == run.id,
        ExecutionCall.lease_epoch == token.epoch,
        ExecutionCall.status.in_((CallStatus.OFFERED.value, CallStatus.DISPATCHED.value, CallStatus.RUNNING.value)),
    ).with_for_update()).all()
    for call in stale_calls:
        call.status, call.outcome, call.manual_attention = CallStatus.RECONCILING.value, CallOutcome.OUTCOME_UNKNOWN.value, True
        call.remote_observed_state_ref = "worker_fenced"
        attempt = db.scalar(select(ExecutionAttempt).where(ExecutionAttempt.call_id == call.id).order_by(ExecutionAttempt.attempt_no.desc()).with_for_update())
        if attempt is not None and attempt.finished_at is None:
            attempt.provider_status, attempt.finished_at, attempt.safe_to_retry = "unknown", _now(), False
            append_event(db, run, event_type="attempt.result", payload={"attempt_id": attempt.id, "provider_status": "unknown", "result_ref": None, "error_ref": "worker_fenced", "safe_to_retry": False, "token_usage_ref": None, "cost_ref": None}, actor={"kind": "system"}, command_id=f"stale:{attempt.id}:result", idempotency_key=f"stale-attempt:{attempt.id}")
        if call.step_id:
            step = db.get(ExecutionStep, call.step_id)
            if step is not None and step.status != "closed":
                step.status, step.close_reason, step.closed_at = "closed", "interrupted", _now()
            if step is not None:
                turn = db.get(ExecutionTurn, step.turn_id)
                if turn is not None and turn.status == "open":
                    turn.status, turn.close_reason, turn.closed_at = "closed", "interrupted", _now()
                    append_event(db, run, event_type="turn.closed", payload={"turn_id": turn.id, "reason": "interrupted"}, actor={"kind": "system"}, command_id=f"stale:{turn.id}:close", idempotency_key=f"stale-turn:{turn.id}")
        append_event(db, run, event_type="call.outcome_changed", payload={"call_id": call.id, "status": call.status, "outcome": call.outcome, "evidence_ref": None, "connector_id": call.target_ref, "provider_event_id": None}, actor={"kind": "system"}, command_id=f"stale:{call.id}:outcome", idempotency_key=f"stale-call:{call.id}", connector_id=call.target_ref)

def _mark_run_failed(run_id: str, exc: Exception, *, expected_token=None) -> None:
    db = SessionLocal()
    try:
        run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id).with_for_update())
        if run is None or run.status in {s.value for s in {RunStatus.COMPLETED, RunStatus.CANCELLED, RunStatus.EXPIRED}}:
            db.rollback()
            return
        if expected_token is not None:
            try:
                assert_lease(run, expected_token)
            except Exception:
                # A duplicate or stale activation must never overwrite the
                # current worker's projection with FAILED. Reconcile only
                # Calls carrying this fenced epoch; a newer worker's Calls
                # remain untouched.
                _fence_stale_activation(db, run, expected_token)
                db.commit()
                return
        elif "lease is held by another worker" in str(exc) or "terminal Run cannot acquire lease" in str(exc):
            db.rollback()
            return
        before = run.status
        # Cancellation/deadline intent wins over a late worker exception.  A
        # worker must never turn a user cancellation into a misleading failure.
        if before in {RunStatus.CANCEL_REQUESTED.value, RunStatus.CANCELLING.value}:
            terminal = RunStatus.EXPIRED.value if run.cancel_reason == "deadline" else RunStatus.CANCELLED.value
            run.status, run.version, run.finished_at = terminal, run.version + 1, _now()
            error = ErrorEnvelope("cancelled_during_execution", str(exc), retryable=False, safe_to_retry=False)
        else:
            run.status, run.version, run.finished_at = "failed", run.version + 1, _now()
            error = ErrorEnvelope("execution_failed", str(exc), retryable=False, safe_to_retry=False)
        append_event(
            db, run, event_type="run.status_changed",
            payload={"from": before, "to": run.status, "reason": error.error_code, "actor": "worker", "version": run.version},
            actor={"kind": "worker"}, command_id=f"run:{run.id}:failure", idempotency_key=f"failure:{run.id}",
        )
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("kernel Run %s failure could not be persisted", run_id)
    finally:
        db.close()


async def reconcile_execution_message(payload: dict) -> bool:
    """应用一次 Connector 对账观察，并以事实事件推进 Call。

    终态 Run 不会被迟到回调重开；未知结果按指数退避，超过预算标记人工介入。
    """
    run_id, call_id = payload.get("run_id"), payload.get("call_id")
    if not run_id or not call_id:
        logger.warning("kernel reconciliation message missing run_id/call_id")
        # A malformed/stale envelope cannot be repaired by redelivery.  Treat
        # it as a consumed no-op so the JetStream consumer does not spin on a
        # poison message; persistence/processing failures below return False
        # and are explicitly nak'ed by the NATS handler.
        return True
    db = SessionLocal()
    try:
        run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == str(run_id)).with_for_update())
        call = db.scalar(select(ExecutionCall).where(ExecutionCall.id == str(call_id), ExecutionCall.run_id == str(run_id)).with_for_update())
        if run is None or call is None:
            db.rollback(); return True
        # A query observation may learn the original task/issue identity its
        # reference was missing.  Persist that enrichment even when the
        # provider event itself is a duplicate, so later polls reconcile the
        # pinned execution instead of re-resolving whatever is active now.
        learned_ref = _bounded_ref(payload.get("remote_task_ref"))
        if learned_ref is None:
            learning = "noop"
        else:
            learning = multica_learned_remote_ref(call, learned_ref)
        if learning == "rejected":
            # The candidate reference contradicts the identity this Call
            # pinned (rerun task id, foreign issue, different source).  The
            # observation describes a different remote execution: drop it
            # with no effects so a wrong task's status can never close, fail
            # or retarget the original Call.  The message is consumed rather
            # than nak'ed — redelivery cannot repair a foreign identity, and
            # the scheduler keeps polling the pinned reference for the truth.
            logger.warning(
                "dropped foreign multica observation for run=%s call=%s",
                run.id, call.id,
            )
            db.rollback()
            return True
        ref_learned = learning == "adopted"
        provider_event_id = _bounded_provider_event_id(payload.get("provider_event_id"))
        connector_id = _bounded_provider_event_id(payload.get("connector_id"))
        evidence_ref = _bounded_ref(payload.get("evidence_ref"))
        # The payload hash keeps its historical shape (no ``remote_task_ref``
        # key): pre-upgrade stored events must redeliver-and-ack against the
        # hash they were written with, and Multica observations do not need
        # the reference here — their ``provider_event_id`` fingerprint already
        # covers the enriched reference, status and content, so a changed
        # reference is a different event identity, not a hash conflict.
        provider_payload_hash = _hash_payload({
            "run_id": run.id, "call_id": call.id,
            "remote_state": payload.get("remote_state") or payload.get("status"),
            "content": str(payload.get("content") or "")[:20000], "evidence_ref": evidence_ref,
            "artifacts": payload.get("artifacts"),
        })
        if provider_event_id and connector_id:
            prior = db.scalar(select(ExecutionEvent).where(
                ExecutionEvent.connector_id == connector_id,
                ExecutionEvent.provider_event_id == provider_event_id,
            ))
            if prior is not None:
                # An identical provider observation is already applied.  A
                # reused event id with different content is rejected before
                # touching Call state or creating duplicate Artifacts.
                if (prior.payload or {}).get("provider_payload_hash") != provider_payload_hash:
                    raise ValueError("provider_event_id payload hash conflict")
                if ref_learned:
                    db.commit()
                else:
                    db.rollback()
                return True
        latest_attempt = db.scalar(select(ExecutionAttempt).where(ExecutionAttempt.call_id == call.id).order_by(ExecutionAttempt.attempt_no.desc()))
        try:
            run_status, call_status, call_outcome = RunStatus(run.status), CallStatus(call.status), CallOutcome(call.outcome)
        except ValueError:
            db.rollback(); return False
        side_effect = SideEffectClass(call.side_effect_class) if call.side_effect_class in {x.value for x in SideEffectClass} else SideEffectClass.READ_ONLY
        observation = RemoteObservation(normalize_remote_state(payload.get("remote_state") or payload.get("status")), provider_event_id=provider_event_id, evidence_ref=evidence_ref, raw_state=str(payload.get("remote_state") or payload.get("status") or "")[:1000])
        decision = decide_reconciliation(observation=observation, run_status=run_status, call_status=call_status, call_outcome=call_outcome, side_effect=side_effect, safe_to_retry=bool(getattr(latest_attempt, "safe_to_retry", False)), reconcile_attempt_count=call.reconcile_attempt_count, policy=ExecutionPolicy(), now=_now())
        artifact = None
        if decision.action is ReconcileAction.IGNORE_LATE:
            status, outcome = call_status, call_outcome
            call.remote_observed_state_ref = observation.raw_state
        else:
            status, outcome = decision.call_status, decision.call_outcome
            call.status, call.outcome = status.value, outcome.value
            call.reconcile_attempt_count += 1
            call.next_reconcile_at = decision.next_reconcile_at
            call.remote_observed_state_ref = observation.raw_state
            call.evidence_ref = observation.evidence_ref
            call.provider_event_id = provider_event_id or call.provider_event_id
            call.manual_attention = decision.action is ReconcileAction.MANUAL_ATTENTION
            if call.manual_attention:
                _append_manual_attention(db, run, call, observation.raw_state)
            observed_content = str(payload.get("content") or "")[:20000]
            if decision.action is ReconcileAction.CLOSE and decision.call_outcome is CallOutcome.COMPLETED and observed_content:
                text = str(observed_content)[:20000]
                artifact = Artifact(
                    owner_id=run.owner_id, run_id=run.id, call_id=call.id,
                    kind="external.result", mime_type="text/markdown",
                    size=len(text.encode("utf-8")), checksum=_checksum(text),
                    storage_ref=f"inline://{run.id}/{call.id}/reconcile",
                    inline_content=text, status="complete", integrity_status="verified",
                    business_status="success", visibility="owner",
                )
                db.add(artifact)
                db.flush()
                call.evidence_ref = f"artifact://{artifact.id}"
                observation = RemoteObservation(
                    observation.state, provider_event_id=observation.provider_event_id,
                    evidence_ref=call.evidence_ref, raw_state=observation.raw_state,
                )
            structured_artifacts = []
            if decision.action is ReconcileAction.CLOSE and decision.call_outcome is CallOutcome.COMPLETED:
                try:
                    structured_artifacts = _persist_external_artifacts(db, run, call, payload.get("artifacts") or [])
                except ValueError as exc:
                    # A provider artifact is untrusted input. Rejecting the
                    # whole durable observation would cause infinite NATS
                    # redelivery, so close this attempt as auditable manual
                    # attention and let an operator repair/retry the artifact.
                    db.rollback()
                    current = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run.id).with_for_update())
                    current_call = db.scalar(select(ExecutionCall).where(ExecutionCall.id == call.id).with_for_update())
                    if current is None or current_call is None:
                        return True
                    current_call.status = CallStatus.RECONCILING.value
                    current_call.outcome = CallOutcome.OUTCOME_UNKNOWN.value
                    current_call.manual_attention = True
                    _append_manual_attention(db, current, current_call, f"invalid_external_artifact:{str(exc)[:200]}")
                    db.commit()
                    return True
                if artifact is None and structured_artifacts:
                    artifact = structured_artifacts[0]
                    call.evidence_ref = f"artifact://{artifact.id}"
            if decision.action is ReconcileAction.CLOSE and run.status == RunStatus.WAITING_EXTERNAL.value:
                remaining = db.scalar(select(ExecutionCall.id).where(
                    ExecutionCall.run_id == run.id,
                    ExecutionCall.id != call.id,
                    ExecutionCall.status.in_((CallStatus.WAITING_EXTERNAL.value, CallStatus.RECONCILING.value)),
                ))
                if remaining is None:
                    before = run.status
                    run.status, run.wait_reason, run.version = RunStatus.ACTIVE.value, None, run.version + 1
                    append_event(db, run, event_type="run.status_changed", payload={"from": before, "to": run.status, "reason": "external_result", "actor": "reconciler", "version": run.version}, actor={"kind": "reconciler"}, command_id=f"reconcile-wake:{run.id}:{run.version}", idempotency_key=f"reconcile-wake:{run.id}:{run.version}")
                    _add_outbox(db, run, command_id=f"reconcile-dispatch:{run.id}:{run.version}", message_ref=f"run://{run.id}")
        key = provider_event_id or str(call.reconcile_attempt_count)
        append_event(db, run, event_type="call.outcome_changed", payload={"call_id": call.id, "status": status.value, "outcome": outcome.value, "evidence_ref": observation.evidence_ref, "connector_id": connector_id, "provider_event_id": provider_event_id, "provider_payload_hash": provider_payload_hash}, actor={"kind": "reconciler"}, command_id=f"reconcile:{call.id}:{key}", idempotency_key=f"reconcile:{call.id}:{key}", connector_id=connector_id, provider_event_id=provider_event_id)
        if artifact is not None:
            append_event(
                db, run, event_type="assistant.message",
                payload={"attempt_id": latest_attempt.id if latest_attempt else call.id, "message_ref": f"artifact://{artifact.id}"},
                actor={"kind": "connector"}, command_id=f"reconcile:{artifact.id}:message", idempotency_key=f"reconcile-artifact:{artifact.id}", connector_id=connector_id,
            )
        db.commit()
        return True
    except Exception:
        db.rollback(); logger.exception("kernel reconciliation failed for run=%s call=%s", run_id, call_id)
        return False
    finally:
        db.close()


def _persist_external_artifacts(db, run: ExecutionRun, call: ExecutionCall, values: list) -> list[Artifact]:
    """Persist provider-declared structured Artifacts with bounded inline data."""
    if not isinstance(values, list):
        raise ValueError("external artifacts must be a list")
    if len(values) > 32:
        raise ValueError("external artifact count exceeds limit")
    created: list[Artifact] = []
    total_inline_bytes = 0
    for index, value in enumerate(values):
        if not isinstance(value, dict):
            raise ValueError("external artifact must be an object")
        kind = str(value.get("kind") or "external.artifact")[:64]
        mime_type = str(value.get("mime_type") or "application/json")[:255]
        raw = value.get("content", value.get("data"))
        inline = None
        storage_ref = str(value.get("storage_ref") or "")
        if raw is not None:
            inline = raw if isinstance(raw, str) else json.dumps(raw, ensure_ascii=False, sort_keys=True)
            inline_size = len(inline.encode("utf-8"))
            if inline_size > 1024 * 1024:
                raise ValueError("external artifact exceeds inline size limit")
            total_inline_bytes += inline_size
            if total_inline_bytes > 8 * 1024 * 1024:
                raise ValueError("external artifact aggregate exceeds inline size limit")
            storage_ref = f"inline://{run.id}/{call.id}/{index}"
        if not storage_ref:
            raise ValueError("external artifact requires content or storage_ref")
        declared_size = int(value.get("size") or 0)
        if inline is None and not 0 <= declared_size <= MAX_ARTIFACT_BYTES:
            raise ValueError("external artifact size exceeds configured maximum")
        # Artifact.storage_ref is a 1000-byte database column. Reject before
        # flush so an untrusted provider cannot turn a valid callback into a
        # late database truncation/500 or a poison-message retry.
        if len(storage_ref) > 1000:
            raise ValueError("external artifact storage_ref is too long")
        computed_checksum = _checksum(inline) if inline is not None else ""
        checksum = str(value.get("checksum") or computed_checksum)
        if not checksum:
            raise ValueError("external artifact requires checksum")
        if inline is not None and checksum != computed_checksum:
            raise ValueError("external artifact checksum mismatch")
        inline_verified = inline is not None
        artifact = Artifact(
            owner_id=run.owner_id, run_id=run.id, call_id=call.id, kind=kind,
            mime_type=mime_type, size=len(inline.encode("utf-8")) if inline is not None else declared_size,
            checksum=checksum, storage_ref=storage_ref, inline_content=inline,
            status="complete" if inline_verified else "declared", integrity_status="verified" if inline_verified else "pending",
            business_status="success", visibility=(
                str(value.get("visibility") or "owner")
                if str(value.get("visibility") or "owner") in {"owner", "run", "call"}
                else "owner"
            ),
            provenance_ref=f"connector:{call.id}:artifact:{index}",
        )
        db.add(artifact)
        db.flush()
        if inline is None:
            validate_object_storage_ref(
                storage_ref, owner_id=run.owner_id, run_id=run.id, artifact_id=artifact.id,
            )
        append_event(
            db, run, event_type="artifact.declared",
            payload={"artifact_id": artifact.id, "kind": artifact.kind, "mime_type": artifact.mime_type,
                     "size": artifact.size, "checksum": artifact.checksum, "storage_ref": artifact.storage_ref,
                     "visibility": artifact.visibility},
            actor={"kind": "connector"}, command_id=f"artifact:{artifact.id}:declare",
            idempotency_key=f"artifact:{call.id}:{index}:declare", connector_id=call.target_ref,
        )
        if inline_verified:
            append_event(
                db, run, event_type="artifact.completed",
                payload={"artifact_id": artifact.id, "checksum": artifact.checksum,
                         "integrity_status": artifact.integrity_status, "business_status": artifact.business_status},
                actor={"kind": "connector"}, command_id=f"artifact:{artifact.id}:complete",
                idempotency_key=f"artifact:{call.id}:{index}:complete", connector_id=call.target_ref,
            )
        created.append(artifact)
    return created


def _append_manual_attention(db, run: ExecutionRun, call: ExecutionCall, observed_state: str) -> None:
    """Create one durable operator inbox item for an exhausted reconciliation."""
    key = f"manual-attention:{call.id}"
    existing = db.scalar(select(InboxItem).where(InboxItem.run_id == run.id, InboxItem.idempotency_key == key))
    if existing is not None:
        return
    item = InboxItem(
        run_id=run.id, kind="manual_attention", priority=0, status="pending",
        call_id=call.id, target_ref=call.target_ref or call.id,
        payload={"call_id": call.id, "observed_state": observed_state, "reason": "reconciliation_exhausted"},
        source="system", idempotency_key=key, accepted_at=_now(),
    )
    db.add(item)
    db.flush()
    append_event(
        db, run, event_type="inbox.appended",
        payload={"inbox_id": item.id, "kind": item.kind, "target_ref": item.target_ref, "expiry_policy": "none"},
        actor={"kind": "system"}, command_id=key, idempotency_key=key,
    )


def _binding_snapshot(run: ExecutionRun) -> dict:
    try:
        value = json.loads(run.binding_snapshot_ref or "{}")
    except (TypeError, ValueError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def _child_ref_from_result(value: str) -> str:
    try:
        parsed = json.loads(value)
    except (TypeError, ValueError, json.JSONDecodeError):
        return value
    return str(parsed.get("child_run_id") or value) if isinstance(parsed, dict) else value


def _invoke_hub_delegation(
    db,
    run: ExecutionRun,
    arguments: dict,
    *,
    invocation_ref: str | None = None,
) -> str:
    """Create a durable Kernel child Run for an Assistant Hub delegation."""
    assistant_key = str(arguments.get("assistant") or arguments.get("assistant_key") or "").strip()
    task = str(arguments.get("task") or "").strip()
    if not assistant_key or not task:
        return json.dumps({"status": "failed", "error": "assistant and task are required"}, ensure_ascii=False)
    raw_context = arguments.get("context") if isinstance(arguments.get("context"), dict) else {}
    context = dict(raw_context)
    if assistant_key == "exploration":
        # Business exploration is the one Hub assistant whose delegated path
        # has a mandatory editable ontology draft.  Validate before creating
        # the child Run, otherwise a missing prerequisite would leave an
        # unbound child session behind and only fail much later in the adapter.
        from app.auth.models import User
        from app.assistant_hub.adapters.exploration import prepare_delegated_binding
        user = db.get(User, run.owner_id)
        try:
            normalized = prepare_delegated_binding(db, user, context) if user is not None else None
        except ValueError as exc:
            return json.dumps({
                "status": "needs_input",
                "reason": "delegation_binding_required",
                "question_id": uuid.uuid4().hex,
                "question": str(exc),
                "assistant": assistant_key,
            }, ensure_ascii=False)
        if normalized is None:
            return json.dumps({
                "status": "needs_input",
                "reason": "delegation_binding_required",
                "question_id": uuid.uuid4().hex,
                "question": "请先选择可写的本体及 editing draft 版本，再委派业务探索。",
                "assistant": assistant_key,
            }, ensure_ascii=False)
        context.update(normalized)
        context["delegated_kernel"] = True
    elif assistant_key == "ontology_agent":
        # Kernel delegation must freeze the target ontology at dispatch time.
        # The direct UI adapter may retain its historical "use the most recent
        # ontology" convenience, but a durable child Run cannot depend on a
        # mutable recent-session lookup.  The adapter rechecks ownership and
        # access before starting the child turn.
        ontology_id = str(context.get("ontology_id") or "").strip()
        if not ontology_id:
            return json.dumps({
                "status": "needs_input",
                "reason": "delegation_binding_required",
                "question_id": uuid.uuid4().hex,
                "question": "请先选择要委派的目标本体，再调用本体助手。",
                "assistant": assistant_key,
            }, ensure_ascii=False)
        context["ontology_id"] = ontology_id
    binding = {
        "binding_mode": "assistant_child", "assistant_key": assistant_key,
        "session": str(arguments.get("session") or "resume"),
        "context": context,
    }
    try:
        # Idempotency belongs to one model tool invocation.  Task text is not
        # an idempotency key: two deliberate delegations may have identical
        # wording but must still create two child Runs.
        invocation_ref = str(invocation_ref or uuid.uuid4().hex)
        child, replayed = create_run(
            db, owner_id=run.owner_id, conversation_id=run.conversation_id,
            goal=task, idempotency_key=f"delegate:{run.id}:{invocation_ref}",
            parent_run_id=run.id, join_policy="all", max_steps=8, binding=binding,
        )
        return json.dumps({"status": "queued", "child_run_id": child.id, "assistant": assistant_key, "replayed": replayed}, ensure_ascii=False)
    except Exception as exc:
        db.rollback()
        logger.exception("kernel child delegation creation failed for run=%s", run.id)
        return json.dumps({"status": "failed", "error": str(exc)[:500]}, ensure_ascii=False)


def _run_hub_child(owner_id: str, conversation_id: str, binding: dict, task: str, cancel_event: threading.Event | None = None) -> str:
    """Execute one Hub turn in a worker-owned session for a child Run."""
    child_db = SessionLocal()
    try:
        arguments = {
            "assistant": binding.get("assistant_key"), "task": task,
            "session": binding.get("session") or "resume", "context": binding.get("context") or {},
        }
        generator = delegation.run_delegation_tool(
            child_db, owner_id=owner_id, conversation_id=conversation_id,
            arguments=arguments, should_cancel=lambda: bool(cancel_event and cancel_event.is_set()),
        )
        while True:
            try:
                next(generator)
            except StopIteration as stop:
                return str(stop.value or "")
    finally:
        child_db.close()


async def _process_assistant_child(db, run: ExecutionRun, token, policy: ExecutionPolicy, binding: dict) -> None:
    """Run the Hub adapter as a first-class child Run and close its facts."""
    turn = _open_turn(db, run, trigger_ref=f"run:{run.id}:assistant-child", lease=token)
    step = ExecutionStep(turn_id=turn.id, step_no=0, status="open")
    db.add(step); db.flush()
    call = ExecutionCall(
        run_id=run.id, turn_id=turn.id, step_id=step.id, call_index=0,
        capability_key=f"assistant_hub:{binding.get('assistant_key')}", capability_revision=1,
        target_ref=str(binding.get("assistant_key") or ""), input_snapshot_ref=run.goal,
        side_effect_class="read_only", authorization_snapshot_ref=run.permission_snapshot_ref,
        idempotency_key=f"assistant-child:{run.id}", status="running", outcome="accepted", lease_epoch=token.epoch, lease_owner=token.owner, lease_expires_at=token.expires_at,
    )
    db.add(call); db.flush()
    attempt = ExecutionAttempt(call_id=call.id, attempt_no=1, provider_status="started")
    db.add(attempt); db.flush()
    append_event(db, run, event_type="call.intent", payload={"call_id": call.id, "capability_key": call.capability_key, "capability_revision": 1, "input_snapshot_ref": run.goal, "side_effect_class": "read_only", "idempotency_key": call.idempotency_key}, actor={"kind": "worker"}, command_id=f"child:{call.id}:intent", idempotency_key=f"child:{call.id}:intent", lease=token)
    db.commit()
    stop = asyncio.Event()
    cancel_event = threading.Event()
    cancel_watch_stop = asyncio.Event()
    heartbeat = asyncio.create_task(_lease_heartbeat(run.id, token, policy, stop))
    cancel_watch = asyncio.create_task(_watch_child_cancel(run.id, cancel_event, cancel_watch_stop))
    try:
        raw = await asyncio.to_thread(_run_hub_child, run.owner_id, run.conversation_id, binding, run.goal, cancel_event)
    finally:
        stop.set(); cancel_watch_stop.set(); await heartbeat; await cancel_watch
    try:
        result = json.loads(raw)
    except (TypeError, ValueError, json.JSONDecodeError):
        result = {"status": "failed", "error": "invalid Hub result"}
    status = str(result.get("status") or "failed")
    content = str(result.get("content") or result.get("error") or "")[:20000]
    db.rollback()
    db.begin()
    current = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run.id).with_for_update())
    if current is None:
        db.rollback(); return
    if current.status != RunStatus.ACTIVE.value:
        # The Hub result arrived after pause/cancel. Preserve the control
        # decision and avoid projecting a successful child completion.
        late_call = db.get(ExecutionCall, call.id)
        late_attempt = db.get(ExecutionAttempt, attempt.id)
        late_turn = db.get(ExecutionTurn, turn.id)
        late_step = db.get(ExecutionStep, step.id)
        if late_call is not None and late_attempt is not None and late_call.status not in {CallStatus.CLOSED.value, CallStatus.RECONCILING.value}:
            _close_controlled_model_call(db, current, late_call, late_attempt, reason=current.status, lease=None)
        _close_controlled_step(db, current, late_turn, late_step, reason=current.status, lease=None)
        db.commit()
        db.rollback()
        return
    assert_lease(current, token)
    call = db.get(ExecutionCall, call.id); attempt = db.get(ExecutionAttempt, attempt.id); turn = db.get(ExecutionTurn, turn.id); step = db.get(ExecutionStep, step.id)
    artifact = None
    if content:
        artifact = Artifact(owner_id=current.owner_id, run_id=current.id, call_id=call.id, kind="assistant.child.result", mime_type="text/markdown", size=len(content.encode()), checksum=_checksum(content), storage_ref=f"inline://{current.id}/{attempt.id}", inline_content=content, status="complete", integrity_status="verified", business_status="success" if status == "answered" else "failed", visibility="owner")
        db.add(artifact); db.flush()
    outcome = "completed" if status == "answered" else ("cancelled_confirmed" if status == "cancelled" else "failed")
    call.status, call.outcome, call.evidence_ref = "closed", outcome, f"artifact://{artifact.id}" if artifact else None
    attempt.provider_status, attempt.result_ref, attempt.finished_at = status, call.evidence_ref, _now()
    step.status, step.close_reason, step.closed_at = "closed", "decision_complete", _now()
    turn.status, turn.close_reason, turn.closed_at = "closed", "completed" if status == "answered" else outcome, _now()
    append_event(db, current, event_type="call.outcome_changed", payload={"call_id": call.id, "status": call.status, "outcome": call.outcome, "evidence_ref": call.evidence_ref, "connector_id": binding.get("assistant_key"), "provider_event_id": None}, actor={"kind": "worker"}, command_id=f"child:{call.id}:outcome", idempotency_key=f"child:{call.id}:outcome", lease=token)
    append_event(db, current, event_type="attempt.result", payload={"attempt_id": attempt.id, "provider_status": status, "result_ref": call.evidence_ref, "error_ref": None if status == "answered" else str(result.get("error") or "hub_failed")[:1000], "safe_to_retry": False, "token_usage_ref": None, "cost_ref": None}, actor={"kind": "worker"}, command_id=f"child:{attempt.id}:result", idempotency_key=f"child:{attempt.id}:result", lease=token)
    if artifact is not None:
        append_event(db, current, event_type="assistant.message", payload={"attempt_id": attempt.id, "message_ref": f"artifact://{artifact.id}"}, actor={"kind": "worker"}, command_id=f"child:{artifact.id}:message", idempotency_key=f"child:{artifact.id}:message", lease=token)
    before = current.status
    current.status, current.version, current.finished_at, current.wait_reason = ("completed" if status == "answered" else "failed"), current.version + 1, _now(), None
    append_event(db, current, event_type="run.status_changed", payload={"from": before, "to": current.status, "reason": "assistant_child_result", "actor": "worker", "version": current.version}, actor={"kind": "worker"}, command_id=f"child:{current.id}:status", idempotency_key=f"child:{current.id}:status", lease=token)
    current.lease_owner, current.lease_expires_at = None, None
    db.commit()
