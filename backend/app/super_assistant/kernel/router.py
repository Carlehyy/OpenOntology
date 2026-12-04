from __future__ import annotations

import asyncio
import json
import time
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Header, HTTPException, Query, status
from fastapi.responses import Response, StreamingResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.shared.database import SessionLocal

from app.deps import get_current_user, get_db
from app.super_assistant.engines import BUILTIN, list_engines
from app.super_assistant.kernel.contracts import CancelReason, ContractError
from app.super_assistant.kernel.models import Approval, Artifact, ExecutionCall, ExecutionCommand, ExecutionDispatchOutbox, ExecutionEvent, ExecutionRun, InboxItem
from app.super_assistant.kernel.schemas import ApprovalDecisionRequest, CancelRunRequest, ControlRunRequest, CreateRunRequest, ExecutionEngineView, InputRequest, RetryRunRequest, RunAccepted, RunSummary, RunView
from app.super_assistant.kernel.store import EngineModelUnavailable, EngineRunInProgress, EngineUnavailable, IdempotencyConflict, QuestionStateError, VersionConflict, append_event, append_input, cancel_run, control_run, create_run, record_command
from app.super_assistant.kernel.artifacts import artifact_is_expired, validate_object_storage_ref, verify_artifact
from app.shared.storage import get_storage_service
from app.super_assistant.kernel.outbox import replay_dead_once
from app.super_assistant.models import SuperAssistantConversation


router = APIRouter()


def _request_id() -> str:
    return str(uuid.uuid4())


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _require_matching_idempotency(body_key: str, header_key: str | None) -> None:
    if header_key is None or header_key != body_key:
        raise HTTPException(status_code=422, detail="Idempotency-Key must match body.idempotency_key")


def _confirmation_projection(db: Session, owner_id, input_ref) -> dict | None:
    """本体确认 Call 的确认协议投影（RunView/SSE 共用，只读不推进）。

    复用 confirmation_out 的 display（动作/目标/参数/来源/release），让
    审批与等待外部结果的展示不依赖裸 confirmationId。确认不可读时返回
    None，视图保持兼容不含该键。"""
    from app.super_assistant import ontology_tools

    request = ontology_tools.parse_ontology_execute_request(input_ref)
    if request is None:
        return None
    from app.models.user import User

    user = db.scalar(select(User).where(User.id == owner_id))
    if user is None:
        return None
    confirmation = ontology_tools.kernel_confirmation_status(db, user, request)
    if confirmation is None:
        return None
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


def _call_view(db: Session, run_id: str, owner_id, call: ExecutionCall) -> dict:
    view = {
        "call_id": call.id, "status": call.status, "outcome": call.outcome,
        "capability_key": call.capability_key,
        "manual_attention": bool(call.manual_attention),
        "remote_observed_state_ref": call.remote_observed_state_ref,
        "remote_task_ref": call.remote_task_ref,
    }
    from app.super_assistant.ontology_tools import ONTOLOGY_EXECUTE_CAPABILITY

    if call.capability_key == ONTOLOGY_EXECUTE_CAPABILITY:
        projection = _confirmation_projection(db, owner_id,
                                              call.input_snapshot_ref)
        if projection is not None:
            view["confirmation"] = projection
    return view


def _inbox_view(db: Session, run_id: str, owner_id, item: InboxItem) -> dict:
    view = {
        "inbox_id": item.id, "kind": item.kind,
        "question_id": item.question_id, "approval_id": item.approval_id,
        "expires_at": item.expires_at,
    }
    if item.kind != "approval_decision" or not item.approval_id:
        return view
    approval = db.scalar(select(Approval).where(
        Approval.id == item.approval_id, Approval.run_id == run_id))
    if approval is None:
        return view
    view["approval"] = {
        "approval_id": approval.id, "status": approval.status,
        "call_id": approval.call_id,
        "target_summary": approval.target_summary,
        "parameter_summary": approval.parameter_summary,
        "scope_summary": approval.scope_summary,
        "expires_at": approval.expires_at,
        "decided_at": approval.decided_at,
        "decided_by": approval.decided_by,
    }
    if approval.call_id:
        call = db.scalar(select(ExecutionCall).where(
            ExecutionCall.id == approval.call_id, ExecutionCall.run_id == run_id))
        if call is not None:
            projection = _confirmation_projection(db, owner_id,
                                                  call.input_snapshot_ref)
            if projection is not None:
                view["approval"]["confirmation"] = projection
    return view


@router.get("/execution-engines", response_model=list[ExecutionEngineView], response_model_exclude_unset=True)
def get_execution_engines(db: Session = Depends(get_db)):
    # Unset fields are left out, so the builtin entry never advertises models.
    return list_engines(db)


@router.post(
    "/conversations/{conversation_id}/runs",
    response_model=RunAccepted,
    status_code=status.HTTP_202_ACCEPTED,
)
def create_kernel_run(
    conversation_id: str,
    body: CreateRunRequest,
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
    idempotency_header: str | None = Header(default=None, alias="Idempotency-Key"),
):
    _require_matching_idempotency(body.idempotency_key, idempotency_header)
    try:
        run, _ = create_run(
            db, owner_id=user.id, conversation_id=conversation_id, goal=body.goal,
            idempotency_key=body.idempotency_key, deadline=body.deadline,
            parent_run_id=body.parent_run_id, join_policy=body.join_policy, max_steps=body.max_steps,
            binding=body.binding.model_dump(exclude_none=True) if body.binding else None,
        )
        db.commit()
        return RunAccepted(
            run_id=run.id, execution_version="kernel.v1",
            stream_url=f"/api/v2/super-assistant/runs/{run.id}/events",
            request_id=_request_id(),
        )
    except KeyError as exc:
        db.rollback()
        raise HTTPException(status_code=404, detail="conversation or parent run not found") from exc
    except IdempotencyConflict as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="idempotency_conflict") from exc
    except EngineRunInProgress as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except EngineUnavailable as exc:
        db.rollback()
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except EngineModelUnavailable as exc:
        db.rollback()
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ContractError as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/runs/{run_id}", response_model=RunView)
def get_kernel_run(run_id: str, db: Session = Depends(get_db), user=Depends(get_current_user)):
    run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id, ExecutionRun.owner_id == user.id))
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    calls = db.scalars(select(ExecutionCall).where(ExecutionCall.run_id == run.id).order_by(ExecutionCall.call_index)).all()
    inbox = db.scalars(select(InboxItem).where(InboxItem.run_id == run.id, InboxItem.status.in_(("pending", "claimed"))).order_by(InboxItem.priority, InboxItem.id)).all()
    artifacts = db.scalars(select(Artifact).where(Artifact.run_id == run.id, Artifact.owner_id == user.id).order_by(Artifact.id)).all()
    try:
        binding = json.loads(run.binding_snapshot_ref) if run.binding_snapshot_ref else {}
    except json.JSONDecodeError:
        binding = {}
    return RunView(
        run_id=run.id, conversation_id=run.conversation_id, status=run.status,
        wait_reason=run.wait_reason, version=run.version, execution_version=run.execution_version,
        goal=run.goal, deadline=run.deadline, binding_snapshot=binding,
        assistant_text=run.engine_text, assistant_text_seq=run.engine_text_seq,
        current_inbox=[_inbox_view(db, run.id, user.id, item) for item in inbox],
        calls=[_call_view(db, run.id, user.id, c) for c in calls],
        artifacts=[{"artifact_id": a.id, "kind": a.kind, "mime_type": a.mime_type, "size": a.size, "checksum": a.checksum, "status": a.status, "business_status": a.business_status} for a in artifacts],
    )


@router.post("/runs/{run_id}/retry", response_model=RunAccepted, status_code=status.HTTP_202_ACCEPTED)
def retry_kernel_run(
    run_id: str,
    body: RetryRunRequest,
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
    idempotency_header: str | None = Header(default=None, alias="Idempotency-Key"),
    if_match: str | None = Header(default=None, alias="If-Match"),
):
    """Retry a failed Run as a new immutable execution lineage.

    A terminal Run is never reopened. The new Run reuses the original goal and
    binding snapshot, while receiving a fresh idempotency key and execution
    facts so the failed attempt remains auditable.
    """
    expected_version = _parse_if_match(if_match)
    _require_matching_idempotency(body.idempotency_key, idempotency_header)
    source = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id, ExecutionRun.owner_id == user.id).with_for_update())
    if source is None:
        raise HTTPException(status_code=404, detail="run not found")
    if source.execution_engine != BUILTIN:
        raise HTTPException(status_code=409, detail="engine_retry_unsupported")
    if source.status != "failed":
        raise HTTPException(status_code=409, detail="only failed Run can retry")
    if source.version != expected_version:
        raise HTTPException(status_code=409, detail="version_conflict")
    try:
        binding = json.loads(source.binding_snapshot_ref) if source.binding_snapshot_ref else {}
        run, _ = create_run(
            db,
            owner_id=user.id,
            conversation_id=source.conversation_id,
            goal=source.goal,
            idempotency_key=body.idempotency_key,
            deadline=None,
            max_steps=body.max_steps,
            binding=binding,
        )
        db.commit()
        return RunAccepted(
            run_id=run.id,
            execution_version="kernel.v1",
            stream_url=f"/api/v2/super-assistant/runs/{run.id}/events",
            request_id=_request_id(),
        )
    except IdempotencyConflict as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="idempotency_conflict") from exc
    except ContractError as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/conversations/{conversation_id}/runs", response_model=list[RunSummary])
def list_kernel_runs(
    conversation_id: str,
    limit: int = Query(default=50, ge=1, le=100),
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
):
    """List independent long-running Runs for one conversation."""
    conversation = db.scalar(select(SuperAssistantConversation).where(
        SuperAssistantConversation.id == conversation_id,
        SuperAssistantConversation.owner_id == user.id,
    ))
    if conversation is None:
        raise HTTPException(status_code=404, detail="conversation not found")
    rows = db.scalars(
        select(ExecutionRun)
        .where(ExecutionRun.conversation_id == conversation_id, ExecutionRun.owner_id == user.id)
        .order_by(ExecutionRun.created_at.desc())
        .limit(limit)
    ).all()
    return [RunSummary(
        run_id=row.id,
        conversation_id=row.conversation_id,
        status=row.status,
        wait_reason=row.wait_reason,
        version=row.version,
        goal=row.goal,
        deadline=row.deadline,
        created_at=row.created_at,
        updated_at=row.updated_at,
    ) for row in rows]


@router.post("/runs/{run_id}/cancel", status_code=status.HTTP_202_ACCEPTED)
def cancel_kernel_run(
    run_id: str,
    body: CancelRunRequest,
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
    if_match: str | None = Header(default=None, alias="If-Match"),
    idempotency_header: str | None = Header(default=None, alias="Idempotency-Key"),
):
    expected_version = _parse_if_match(if_match)
    _require_matching_idempotency(body.idempotency_key, idempotency_header)
    try:
        run = cancel_run(
            db, run_id=run_id, owner_id=user.id, reason=CancelReason(body.reason),
            idempotency_key=body.idempotency_key, expected_version=expected_version,
        )
        command = db.scalar(select(ExecutionCommand).where(
            ExecutionCommand.run_id == run.id,
            ExecutionCommand.scope == f"run:{run.id}",
            ExecutionCommand.idempotency_key == body.idempotency_key,
        ))
        db.commit()
        return {"command_id": command.command_id if command else body.idempotency_key, "status": run.status, "version": run.version}
    except KeyError as exc:
        db.rollback()
        raise HTTPException(status_code=404, detail="run not found") from exc
    except VersionConflict as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="version_conflict") from exc
    except IdempotencyConflict as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="idempotency_conflict") from exc
    except ContractError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(exc)) from exc


def _parse_if_match(if_match: str | None) -> int:
    if if_match is None:
        raise HTTPException(status_code=428, detail="If-Match is required")
    try:
        return int(if_match.strip('"'))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="If-Match must be a Run version") from exc


@router.post("/runs/{run_id}/pause", status_code=status.HTTP_202_ACCEPTED)
def pause_kernel_run(run_id: str, body: ControlRunRequest, db: Session = Depends(get_db), user=Depends(get_current_user), if_match: str | None = Header(default=None, alias="If-Match"), idempotency_header: str | None = Header(default=None, alias="Idempotency-Key")):
    expected_version = _parse_if_match(if_match)
    _require_matching_idempotency(body.idempotency_key, idempotency_header)
    return _control_kernel_run(run_id, body, "pause", expected_version, db, user)


@router.post("/runs/{run_id}/resume", status_code=status.HTTP_202_ACCEPTED)
def resume_kernel_run(run_id: str, body: ControlRunRequest, db: Session = Depends(get_db), user=Depends(get_current_user), if_match: str | None = Header(default=None, alias="If-Match"), idempotency_header: str | None = Header(default=None, alias="Idempotency-Key")):
    expected_version = _parse_if_match(if_match)
    _require_matching_idempotency(body.idempotency_key, idempotency_header)
    return _control_kernel_run(run_id, body, "resume", expected_version, db, user)


def _control_kernel_run(run_id: str, body: ControlRunRequest, action: str, expected_version: int, db: Session, user):
    try:
        run = control_run(db, run_id=run_id, owner_id=user.id, action=action, idempotency_key=body.idempotency_key, expected_version=expected_version)
        command = db.scalar(select(ExecutionCommand).where(ExecutionCommand.run_id == run.id, ExecutionCommand.idempotency_key == body.idempotency_key))
        db.commit()
        return {"command_id": command.command_id if command else body.idempotency_key, "status": run.status, "version": run.version}
    except KeyError as exc:
        db.rollback()
        raise HTTPException(status_code=404, detail="run not found") from exc
    except VersionConflict as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="version_conflict") from exc
    except IdempotencyConflict as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="idempotency_conflict") from exc
    except ContractError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/runs/{run_id}/inputs", status_code=status.HTTP_202_ACCEPTED)
def submit_kernel_input(run_id: str, body: InputRequest, db: Session = Depends(get_db), user=Depends(get_current_user), if_match: str | None = Header(default=None, alias="If-Match"), idempotency_header: str | None = Header(default=None, alias="Idempotency-Key")):
    expected_version = _parse_if_match(if_match)
    _require_matching_idempotency(body.idempotency_key, idempotency_header)
    run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id, ExecutionRun.owner_id == user.id).with_for_update())
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    try:
        item = append_input(
            db, run_id=run_id, owner_id=user.id, kind=body.kind,
            payload={"content": body.content} if body.content is not None else {"content_ref": body.content_ref},
            idempotency_key=body.idempotency_key, question_id=body.question_id,
            target_ref=body.content_ref,
            expected_version=expected_version,
        )
        db.commit()
        return {"inbox_id": item.id, "status": item.status, "run_id": run_id}
    except KeyError as exc:
        db.rollback()
        raise HTTPException(status_code=404, detail="run not found") from exc
    except QuestionStateError as exc:
        db.rollback()
        raise HTTPException(status_code=404 if exc.not_found else 409, detail=str(exc)) from exc
    except VersionConflict as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="version_conflict") from exc
    except ContractError as exc:
        db.rollback()
        code = 409 if "terminal Run" in str(exc) or "not waiting" in str(exc) else 422
        raise HTTPException(status_code=code, detail=str(exc)) from exc


@router.post("/runs/{run_id}/approvals/{approval_id}/decision", status_code=status.HTTP_202_ACCEPTED)
def decide_kernel_approval(run_id: str, approval_id: str, body: ApprovalDecisionRequest, db: Session = Depends(get_db), user=Depends(get_current_user), if_match: str | None = Header(default=None, alias="If-Match"), idempotency_header: str | None = Header(default=None, alias="Idempotency-Key")):
    expected_version = _parse_if_match(if_match)
    _require_matching_idempotency(body.idempotency_key, idempotency_header)
    run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id, ExecutionRun.owner_id == user.id).with_for_update())
    approval = db.scalar(select(Approval).where(Approval.id == approval_id, Approval.run_id == run_id, Approval.owner_id == user.id).with_for_update())
    if run is None or approval is None:
        db.rollback()
        raise HTTPException(status_code=404, detail="run or approval not found")
    try:
        command, replayed = record_command(db, run, kind="approval_decision", idempotency_key=body.idempotency_key, payload={"approval_id": approval_id, "decision": body.decision, "expected_version": expected_version})
        if replayed:
            db.commit()
            return {"command_id": command.command_id, "status": approval.status, "version": run.version}
        if run.version != expected_version:
            raise VersionConflict("version_conflict")
        if approval.status != "pending":
            raise ContractError("approval is no longer pending")
        expires_at = approval.expires_at
        if expires_at is not None:
            if expires_at.tzinfo is None:
                expires_at = expires_at.replace(tzinfo=timezone.utc)
            if expires_at <= _utcnow():
                raise ContractError("approval has expired")
        if run.status != "waiting_approval":
            raise ContractError("run is not waiting for approval")
        approval.status, approval.decided_at, approval.decided_by = body.decision, _utcnow(), user.id
        append_event(db, run, event_type="approval.decided", payload={"approval_id": approval.id, "decision": body.decision, "actor": "user", "decided_at": approval.decided_at.isoformat(), "authorization_hash": approval.parameter_hash}, actor={"kind": "user"}, command_id=command.command_id, idempotency_key=body.idempotency_key)
        gated_call = db.scalar(select(ExecutionCall).where(ExecutionCall.id == approval.call_id, ExecutionCall.run_id == run.id)) if approval.call_id else None
        if gated_call is not None and gated_call.status in {"offered", "waiting_external"} and not gated_call.remote_task_ref:
            from .store import _add_outbox
            from app.super_assistant import ontology_tools as _ontology_tools
            if gated_call.capability_key == _ontology_tools.ONTOLOGY_EXECUTE_CAPABILITY:
                # YIYA-36 P2-5 kernel gated 写映射：审批决策原子映射到同一
                # 确认协议（唯一用户确认；decision_id 绑定本审批）。
                _request = _ontology_tools.parse_ontology_execute_request(
                    gated_call.input_snapshot_ref)
                if _request is None:
                    db.rollback()
                    raise HTTPException(status_code=409, detail={
                        "code": "ontology_request_invalid",
                        "message": "本体执行 Call 的输入快照非法"})
                try:
                    _ontology_tools.kernel_decide_confirmation(
                        db, user, _request, body.decision,
                        decision_id=f"kernel-approval:{approval.id}")
                except _ontology_tools.FacadeError as exc:
                    db.rollback()
                    raise HTTPException(status_code=exc.status,
                                        detail=exc.detail()) from exc

            if body.decision == "approved":
                # 批准后只解锁派发：Run 回到 waiting_external，等外部结果的
                # 自然唤醒。不立即唤醒模型——否则模型可能在结果未回时重发
                # 同一 tool_call 触发重复审批。command_id 幂等保证重复决定
                # 不会重复派发。
                _add_outbox(db, run, command_id=f"external-dispatch:{gated_call.id}", message_ref=f"call://{gated_call.id}", subject=f"sa.execution.call.{run.owner_id}")
                run.status, run.wait_reason, run.version = "waiting_external", "external_call", run.version + 1
                append_event(db, run, event_type="run.status_changed", payload={"from": "waiting_approval", "to": run.status, "reason": "approval_decided", "actor": "user", "version": run.version}, actor={"kind": "user"}, command_id=command.command_id, idempotency_key=f"run-approval:{approval.id}")
            else:
                # 拒绝：provider 从未被接触（无 dispatch Outbox、无 Attempt、
                # 无 remote_task_ref），closed/not_sent 是可证明的诚实终态。
                gated_call.status, gated_call.outcome = "closed", "not_sent"
                append_event(db, run, event_type="call.outcome_changed", payload={"call_id": gated_call.id, "status": "closed", "outcome": "not_sent", "evidence_ref": None, "connector_id": gated_call.target_ref, "provider_event_id": None}, actor={"kind": "user"}, command_id=command.command_id, idempotency_key=f"call-denied:{gated_call.id}")
                stale_wait = db.scalar(select(InboxItem).where(InboxItem.run_id == run.id, InboxItem.kind == "external_event", InboxItem.call_id == gated_call.id, InboxItem.status == "pending"))
                if stale_wait is not None:
                    stale_wait.status, stale_wait.consumed_at = "consumed", _utcnow()
                    append_event(db, run, event_type="inbox.consumed", payload={"inbox_id": stale_wait.id, "kind": stale_wait.kind, "question_id": None}, actor={"kind": "user"}, command_id=command.command_id, idempotency_key=f"inbox-denied:{stale_wait.id}")
        # 决定一经落库即消费审批收件箱行：否则它会挂到 TTL 才转 expired，
        # Run 视图的 current_inbox 一直显示一条已不存在的待决审批。
        approval_inbox = db.scalar(select(InboxItem).where(InboxItem.run_id == run.id, InboxItem.kind == "approval_decision", InboxItem.approval_id == approval.id, InboxItem.status == "pending"))
        if approval_inbox is not None:
            approval_inbox.status, approval_inbox.consumed_at = "consumed", _utcnow()
            append_event(db, run, event_type="inbox.consumed", payload={"inbox_id": approval_inbox.id, "kind": approval_inbox.kind, "question_id": None}, actor={"kind": "user"}, command_id=command.command_id, idempotency_key=f"inbox-approval:{approval_inbox.id}")
        if run.status == "waiting_approval":
            before = run.status
            run.status, run.wait_reason, run.version = "active", None, run.version + 1
            append_event(db, run, event_type="run.status_changed", payload={"from": before, "to": run.status, "reason": "approval_decided", "actor": "user", "version": run.version}, actor={"kind": "user"}, command_id=command.command_id, idempotency_key=body.idempotency_key)
            from .store import _add_outbox
            _add_outbox(db, run, command_id=command.command_id, message_ref=f"command://{command.command_id}")
        command.result = {"status": approval.status, "version": run.version}
        db.commit()
        return {"command_id": command.command_id, "status": approval.status, "version": run.version}
    except VersionConflict as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="version_conflict") from exc
    except (ContractError, ValueError) as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get("/runs/{run_id}/events", response_class=StreamingResponse, responses={200: {"content": {"text/event-stream": {}}}})
def stream_kernel_events(
    run_id: str,
    after_seq: int = Query(default=-1, ge=-1),
    last_event_id: str | None = Header(default=None, alias="Last-Event-ID"),
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
):
    run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id, ExecutionRun.owner_id == user.id))
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    cursor = after_seq
    if last_event_id:
        parts = last_event_id.split(":")
        if len(parts) != 2:
            raise HTTPException(status_code=400, detail="Last-Event-ID must be run_id:seq")
        if parts[0] != run_id:
            # A cursor minted for another Run must not leak its existence.
            raise HTTPException(status_code=404, detail="run not found")
        try:
            cursor = int(parts[1])
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Last-Event-ID must be run_id:seq") from exc
        if cursor < 0:
            raise HTTPException(status_code=400, detail="Last-Event-ID seq must be non-negative")
    oldest = db.scalar(select(ExecutionEvent.seq).where(ExecutionEvent.run_id == run_id).order_by(ExecutionEvent.seq).limit(1))
    if oldest is not None and cursor < oldest - 1:
        raise HTTPException(status_code=410, detail="event cursor is outside replay window")

    # The request dependency session must not remain pinned for the lifetime
    # of an SSE subscription.  Each short poll uses a fresh session and the
    # blocking SQL work is moved off the event loop.
    owner_id = user.id
    db.rollback()

    def read_batch():
        session = SessionLocal()
        try:
            current_run = session.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id))
            events = session.scalars(
                select(ExecutionEvent)
                .where(ExecutionEvent.run_id == run_id, ExecutionEvent.seq > cursor)
                .order_by(ExecutionEvent.seq).limit(100)
            ).all()
            if current_run is None:
                snapshot = None
            else:
                calls = session.scalars(select(ExecutionCall).where(ExecutionCall.run_id == current_run.id).order_by(ExecutionCall.call_index)).all()
                inbox = session.scalars(select(InboxItem).where(InboxItem.run_id == current_run.id, InboxItem.status.in_(("pending", "claimed"))).order_by(InboxItem.priority, InboxItem.id)).all()
                artifacts = session.scalars(select(Artifact).where(Artifact.run_id == current_run.id, Artifact.owner_id == owner_id).order_by(Artifact.id)).all()
                try:
                    binding = json.loads(current_run.binding_snapshot_ref) if current_run.binding_snapshot_ref else {}
                except json.JSONDecodeError:
                    binding = {}
                snapshot = {"run": {
                    "run_id": current_run.id, "conversation_id": current_run.conversation_id,
                    "status": current_run.status, "wait_reason": current_run.wait_reason,
                    "version": current_run.version, "execution_version": current_run.execution_version,
                    "goal": current_run.goal, "deadline": current_run.deadline,
                    "binding_snapshot": binding,
                    "current_inbox": [_inbox_view(session, current_run.id, owner_id, i) for i in inbox],
                    "calls": [_call_view(session, current_run.id, owner_id, c) for c in calls],
                    "artifacts": [{"artifact_id": a.id, "kind": a.kind, "mime_type": a.mime_type, "size": a.size, "checksum": a.checksum, "status": a.status, "business_status": a.business_status} for a in artifacts],
                }}
                if current_run.execution_engine != BUILTIN:
                    snapshot["run"].update(
                        assistant_text=current_run.engine_text,
                        assistant_text_seq=current_run.engine_text_seq,
                    )
            return snapshot, events
        finally:
            session.close()

    async def generate():
        nonlocal cursor
        last_ping = time.monotonic()
        sent_snapshot = False
        while True:
            snapshot, events = await asyncio.to_thread(read_batch)
            if not sent_snapshot and snapshot is not None:
                yield f"event: run.snapshot\ndata: {json.dumps(snapshot, ensure_ascii=False, default=str)}\nretry: 5000\n\n"
                sent_snapshot = True
            for event in events:
                cursor = event.seq
                yield f"id: {run_id}:{event.seq}\nevent: {event.event_type}\ndata: {json.dumps(event.payload, ensure_ascii=False, default=str)}\nretry: 5000\n\n"
            snapshot_run = snapshot.get("run") if snapshot else None
            if snapshot_run is None or (snapshot_run["status"] in {"cancelled", "expired", "completed", "failed"} and not events):
                break
            if time.monotonic() - last_ping >= 15:
                yield ": ping\n\n"
                last_ping = time.monotonic()
            await asyncio.sleep(0.25)

    return StreamingResponse(generate(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


def _artifact_bytes(artifact: Artifact, *, run_id: str) -> bytes:
    if artifact.inline_content is not None:
        data = artifact.inline_content.encode("utf-8")
    else:
        try:
            validate_object_storage_ref(
                artifact.storage_ref,
                owner_id=artifact.owner_id,
                run_id=run_id,
                artifact_id=artifact.id,
            )
        except ValueError as exc:
            raise HTTPException(status_code=409, detail="artifact_storage_ref_invalid") from exc
        try:
            data = get_storage_service().get_object(artifact.storage_ref)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail="artifact object not found") from exc
        except Exception as exc:
            # Do not turn a storage outage into a false 404.  The object store
            # is an operational dependency and callers should retry later.
            if getattr(exc, "code", None) in {"NoSuchKey", "NoSuchObject", "NoSuchBucket"}:
                raise HTTPException(status_code=404, detail="artifact object not found") from exc
            raise HTTPException(status_code=503, detail="artifact storage unavailable") from exc
    integrity = verify_artifact(data, expected_checksum=artifact.checksum, expected_size=artifact.size)
    if integrity.integrity_status != "verified":
        raise HTTPException(status_code=409, detail="artifact_integrity_failed")
    return data


def _load_kernel_artifact(run_id: str, artifact_id: str, db: Session, user):
    artifact = db.scalar(select(Artifact).where(Artifact.id == artifact_id, Artifact.run_id == run_id, Artifact.owner_id == user.id))
    if artifact is None:
        raise HTTPException(status_code=404, detail="artifact not found")
    if artifact_is_expired(status=artifact.status, retention_until=artifact.retention_until):
        raise HTTPException(status_code=410, detail="artifact expired or deleted")
    if artifact.status != "complete" or artifact.integrity_status != "verified":
        raise HTTPException(status_code=409, detail="artifact_not_ready")
    return artifact


@router.get("/runs/{run_id}/artifacts/{artifact_id}")
def get_kernel_artifact(run_id: str, artifact_id: str, db: Session = Depends(get_db), user=Depends(get_current_user)):
    artifact = _load_kernel_artifact(run_id, artifact_id, db, user)
    data = _artifact_bytes(artifact, run_id=run_id)
    # Preserve the existing JSON shape.  Binary/object-backed assets remain
    # represented by null content and use the explicit download endpoint.
    content = artifact.inline_content
    if content is None and (artifact.mime_type.startswith("text/") or artifact.mime_type == "application/json") and len(data) <= 1 * 1024 * 1024:
        try:
            content = data.decode("utf-8")
        except UnicodeDecodeError:
            content = None
    return {"artifact_id": artifact.id, "mime_type": artifact.mime_type, "size": artifact.size, "checksum": artifact.checksum, "status": artifact.status, "business_status": artifact.business_status, "content": content, "download_url": f"/api/v2/super-assistant/runs/{run_id}/artifacts/{artifact.id}/download"}


@router.get("/runs/{run_id}/artifacts/{artifact_id}/download", response_class=Response, responses={200: {"content": {"application/octet-stream": {}}}})
def download_kernel_artifact(run_id: str, artifact_id: str, db: Session = Depends(get_db), user=Depends(get_current_user)):
    artifact = _load_kernel_artifact(run_id, artifact_id, db, user)
    data = _artifact_bytes(artifact, run_id=run_id)
    return Response(
        content=data,
        media_type=artifact.mime_type or "application/octet-stream",
        headers={
            "Content-Disposition": f'attachment; filename="{artifact.id}"',
            "X-Artifact-Checksum": artifact.checksum,
            "X-Artifact-Size": str(artifact.size),
        },
    )


@router.post("/runs/{run_id}/dispatch/{outbox_id}/replay", status_code=status.HTTP_202_ACCEPTED)
def replay_kernel_dispatch(
    run_id: str,
    outbox_id: str,
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
    if_match: str | None = Header(default=None, alias="If-Match"),
    idempotency_header: str | None = Header(default=None, alias="Idempotency-Key"),
):
    expected_version = _parse_if_match(if_match)
    if not idempotency_header:
        raise HTTPException(status_code=422, detail="Idempotency-Key is required")
    run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == run_id, ExecutionRun.owner_id == user.id).with_for_update())
    row = db.scalar(select(ExecutionDispatchOutbox).where(ExecutionDispatchOutbox.id == outbox_id, ExecutionDispatchOutbox.run_id == run_id))
    if run is None or row is None:
        raise HTTPException(status_code=404, detail="dispatch not found")
    if run.version != expected_version:
        raise HTTPException(status_code=409, detail="version_conflict")
    try:
        replayed = replay_dead_once(db, outbox_id=outbox_id, owner_id=user.id)
    except KeyError as exc:
        db.rollback()
        raise HTTPException(status_code=404, detail="dispatch not found") from exc
    return {"outbox_id": outbox_id, "status": "pending" if replayed else row.status, "replayed": replayed}
