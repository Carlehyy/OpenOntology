"""
流水线任务 NATS executor 进程

独立进程消费 JetStream 工作队列并执行后台任务，把执行负载（GIL、内存、
数据库连接）移出 Web 进程。NATS 只负责送达；并发正确性由执行引擎的
数据库原子租约（``engine._claim_task``）与各任务自身的数据库/文件
状态机兜底，重复消息在执行侧幂等消化后直接 ack 丢弃。

当前消费的 subject：

- ``pipeline.task.execute``：数据任务池的调度/手动单任务触发；
- ``task.pipeline.run``：UI 手动运行整条流水线（不带 write_opts）；
- ``task.dataset.import``：数据集导入的解析（inspect）/提交（commit）；
- ``task.dataset.migrate``：成品数据集异步迁移为人工数据集；
- ``integrated.sync``：持久化 queued run 的完整不可变源快照；
- ``super_assistant.reflect.micro/full/focused``：超级助手三种自我进化
  反思任务（micro 每轮后 / full 手动 / focused 定向技能）；
- ``super_assistant.scheduled.run``：超级助手用户定时任务的无人值守执行；
- ``ontology.assistant.run``：本体助手聊天后台回合（独立并发闸，不与
  流水线任务争抢默认 2 个槽位）。

每个 subject 使用独立 durable pull consumer；流水线/助手各用独立进程级
并发信号量（助手默认 2、总并发仍有界）。
启动方式::

    python -m app.data_channel.pipeline_tasks.nats_executor

已知语义：进程被打断时，in-flight 任务表现为「执行中断」，其数据库租约
最长 6 小时（``engine._TASK_LEASE``）后过期，再由 Web 进程内的对账器
（默认 5 分钟周期，``reconciler.reconcile_pipeline_executions``）收口为
failed——与此前部署打断内联执行的语义一致。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import sys
import time
from collections.abc import Awaitable, Callable

logger = logging.getLogger(__name__)

HEARTBEAT_PATH = "/tmp/nats_executor.heartbeat"
# Pull subscriptions can otherwise keep ``nc.drain()`` waiting for nats-py's
# 30-second default, racing the container stop grace period.
_NATS_DRAIN_TIMEOUT_SECONDS = 5
# compose stop 默认宽限 30 秒，这里留出 5 秒余量
_SHUTDOWN_TIMEOUT_SECONDS = 25
# ack_wait=30s，执行期间每 20 秒续约一次防止重投
_IN_PROGRESS_INTERVAL_SECONDS = 20
_FETCH_TIMEOUT_SECONDS = 5
_HEARTBEAT_INTERVAL_SECONDS = 5
_CONSUMER_DURABLE = "pipeline-executor"
_PIPELINE_RUN_DURABLE = "pipeline-run-executor"
_DATASET_IMPORT_DURABLE = "dataset-import-executor"
_MAPPING_APPLY_DURABLE = "mapping-apply-executor"
_CONNECTION_SYNC_DURABLE = "connection-sync-executor"
_DATASET_EVENT_DURABLE = "dataset-event-executor"
_DATASET_MIGRATE_DURABLE = "dataset-migrate-executor"
_INTEGRATED_SYNC_DURABLE = "integrated-sync-executor"
_SUPER_ASSISTANT_REFLECT_MICRO_DURABLE = "super-assistant-reflect-micro"
_ASSISTANT_EVAL_AUTOPILOT_DURABLE = "assistant-eval-autopilot"
_SUPER_ASSISTANT_REFLECT_FULL_DURABLE = "super-assistant-reflect-full"
_SUPER_ASSISTANT_REFLECT_FOCUSED_DURABLE = "super-assistant-reflect-focused"
_SUPER_ASSISTANT_SCHEDULED_RUN_DURABLE = "super-assistant-scheduled-run"
_SUPER_ASSISTANT_MEMORY_SYNC_DURABLE = "sa-memory-sync"
_AUTOLOOP_DISPATCH_DURABLE = "super-assistant-autoloop-dispatch"
_TASK_INSTANCES_CONTROL_DURABLE = "task-instances-control"
_ONTOLOGY_ASSISTANT_RUN_DURABLE = "ontology-assistant-run-executor"
_EXECUTION_KERNEL_DURABLE = "sa-kernel-v1"
_EXECUTION_DSH_DURABLE = "sa-dsh-v1"
_EXECUTION_CALL_DURABLE = "sa-call-v1"
_EXECUTION_RECONCILER_DURABLE = "sa-reconciler-v1"
_PLUGIN_RUNNER_REPLY_DURABLE = "sa-plugin-reply-v1"

# 本体助手后台回合的独立并发闸：长 LLM 回合不能占满流水线 executor 的
# 默认 2 个槽位，否则手动流水线/数据集导入会被聊天积压拖住；同时该闸
# 仍然有界，避免聊天流量无限扩张 executor 的线程/数据库连接占用。
ONTOLOGY_ASSISTANT_CONCURRENCY = 2

# 消息处理器：解析后的 payload → 协程；业务异常必须在 handler 内消化，
# 逃到 ``_process_message`` 的异常一律 nak 重投
MessageHandler = Callable[[dict], Awaitable[None]]


def _touch_heartbeat() -> None:
    """刷新心跳文件 mtime，供 compose 健康检查判断主循环存活。"""
    now = time.time()
    fd = os.open(HEARTBEAT_PATH, os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o644)
    os.close(fd)
    os.utime(HEARTBEAT_PATH, (now, now))


async def _execute_pipeline_task_message(payload: dict) -> None:
    """pipeline.task.execute：数据任务池调度/手动触发的单任务执行。"""
    task_id = str(payload["task_id"])
    trigger_type = str(payload.get("trigger_type") or "manual")
    full_refresh = bool(payload.get("full_refresh", False))

    from app.data_channel.pipeline_tasks.engine import execute_pipeline_task

    result = await asyncio.to_thread(
        execute_pipeline_task, task_id, trigger_type, full_refresh)
    if isinstance(result, dict) and result.get("status") == "ok":
        logger.info("PipelineTask %s 执行完成", task_id)
        return
    # 定时触发遇停用流水线属预期暂停（engine 返回 skipped，无 error 键），
    # 同样不进失败告警
    if isinstance(result, dict) and result.get("status") == "skipped":
        logger.info("PipelineTask %s 跳过执行: %s", task_id, result.get("reason"))
        return
    error = (result or {}).get("error") if isinstance(result, dict) else result
    # claim 冲突（租约被前一运行持有）与业务失败都算送达成功：正确性由
    # 数据库租约兜底，消息直接 ack 丢弃。冲突是调度重叠时的预期结果，
    # 记 info 避免把正常跳过混进失败告警；其余未成功仍记 warning。
    if isinstance(error, str) and "任务正在执行中" in error:
        logger.info("PipelineTask %s 租约冲突，跳过本次触发: %s", task_id, error)
    else:
        logger.warning("PipelineTask %s 执行未成功: %s", task_id, error)


async def _run_pipeline_run_message(payload: dict) -> None:
    """task.pipeline.run：UI 手动运行整条流水线（不带 write_opts）。"""
    pipeline_id = str(payload["pipeline_id"])
    run_id = str(payload["run_id"])

    from app.tasks.v2.pipeline_run import pipeline_run_task

    # Celery 包装下裸函数在 .run 上；无 Celery 环境时本体即可调用
    run_fn = getattr(pipeline_run_task, "run", pipeline_run_task)
    await asyncio.to_thread(run_fn, pipeline_id, run_id)
    logger.info("Pipeline %s 运行 %s 执行完成", pipeline_id, run_id)


async def _run_dataset_import_message(payload: dict) -> None:
    """task.dataset.import：数据集导入的解析/提交两个阶段。"""
    job_id = str(payload["job_id"])
    kind = str(payload["kind"])

    from app.tasks.v2 import dataset_import

    task = {
        "inspect": dataset_import.inspect_dataset_import,
        "commit": dataset_import.commit_dataset_import,
    }.get(kind)
    if task is None:
        raise ValueError(f"未知的数据集导入任务类型: {kind!r}")
    # 同 pipeline_run_task：兼容 Celery 包装与裸函数两种形态
    run_fn = getattr(task, "run", task)
    await asyncio.to_thread(run_fn, job_id)
    logger.info("数据集导入任务 %s（%s）执行完成", job_id, kind)


async def _run_dataset_migrate_message(payload: dict) -> None:
    """task.dataset.migrate：成品数据集异步迁移为人工数据集。"""
    job_id = str(payload["job_id"])
    source_dataset_id = str(payload["source_dataset_id"])

    from app.tasks.v2 import dataset_migration

    await asyncio.to_thread(
        dataset_migration.migrate_curated_to_manual,
        job_id,
        source_dataset_id,
    )
    logger.info("数据集迁移任务 %s 执行完成", job_id)


async def _run_mapping_apply_message(payload: dict) -> None:
    """task.mapping.apply：增量编排触发的 Mapping 异步应用。"""
    from app.tasks.v2.mapping_apply import mapping_apply_task

    await asyncio.to_thread(
        mapping_apply_task, str(payload["mapping_id"]), str(payload["ontology_id"]))
    logger.info("Mapping %s 应用完成", payload["mapping_id"])


async def _run_connection_sync_message(payload: dict) -> None:
    """task.connection.sync：手动触发的 Connection 异步数据同步。"""
    from app.tasks.v2.connection_sync import sync_connection

    result = await asyncio.to_thread(
        sync_connection,
        str(payload["connection_id"]),
        str(payload.get("mode") or "full"),
        payload.get("resource") or None,
    )
    logger.info("Connection %s 异步同步完成: %s", payload["connection_id"],
                result.get("status") if isinstance(result, dict) else result)


async def _run_dataset_event_message(payload: dict) -> None:
    """task.dataset.event：已 claim 的 DatasetVersion 事件终态处理。"""
    from app.tasks.v2.dataset_event_processing import process_dataset_version_event

    await asyncio.to_thread(
        process_dataset_version_event,
        str(payload["event_id"]), str(payload["claim_token"]))
    logger.info("DatasetVersion 事件 %s 处理完成", payload["event_id"])


async def _run_integrated_sync_message(payload: dict) -> None:
    """Execute the exact precreated run; malformed wakeups cannot create work.

    The task body acknowledges persisted terminal/duplicate outcomes and raises
    only when a durable platform outcome could not be confirmed.
    """
    if not isinstance(payload, dict):
        logger.error("Discarding malformed integrated sync wakeup")
        return
    identifiers = tuple(payload.get(name) for name in ("run_id", "asset_id", "actor_id"))
    batch_size = payload.get("batch_size")
    if (not all(isinstance(value, str) and value.strip() for value in identifiers)
            or type(batch_size) is not int or not 1 <= batch_size <= 1000):
        # A queue poison message cannot be repaired by unlimited redelivery.
        # Do not echo payloads, source configuration or identifiers in logs.
        logger.error("Discarding invalid integrated sync wakeup")
        return
    from app.tasks.v2.integrated_sync import integrated_sync_task

    run_id, asset_id, actor_id = identifiers
    await asyncio.to_thread(
        integrated_sync_task, asset_id, actor_id, batch_size, run_id=run_id)


async def _run_super_assistant_memory_message(payload: dict) -> None:
    from app.super_assistant.memory_tasks import process_message

    await asyncio.to_thread(process_message, payload)


def _handler_registry():
    """subject → (durable, handler)：每 subject 独立 durable pull consumer。"""
    from app.data_channel.pipeline_tasks.dispatch import (
        ASSISTANT_EVAL_AUTOPILOT_SUBJECT,
        AUTOLOOP_DISPATCH_SUBJECT,
        CONNECTION_SYNC_SUBJECT,
        DATASET_EVENT_SUBJECT,
        DATASET_IMPORT_SUBJECT,
        DATASET_MIGRATE_SUBJECT,
        INTEGRATED_SYNC_SUBJECT,
        MAPPING_APPLY_SUBJECT,
        ONTOLOGY_ASSISTANT_RUN_SUBJECT,
        PIPELINE_EXECUTE_SUBJECT,
        PIPELINE_RUN_SUBJECT,
        SUPER_ASSISTANT_SCHEDULED_RUN_SUBJECT,
        SUPER_ASSISTANT_MEMORY_SYNC_SUBJECT,
        SUPER_ASSISTANT_REFLECT_FOCUSED_SUBJECT,
        SUPER_ASSISTANT_REFLECT_FULL_SUBJECT,
        SUPER_ASSISTANT_REFLECT_MICRO_SUBJECT,
        TASK_INSTANCES_CONTROL_SUBJECT,
    )
    from app.assistant_evaluation import autopilot_tasks
    from app.super_assistant import reflection_tasks, scheduled_tasks
    from app.super_assistant.autoloop.dispatching import run_dispatch_message
    from app.task_instances import executor as task_instances_executor
    from app.tasks import ontology_assistant_tasks

    entries = [
        (PIPELINE_EXECUTE_SUBJECT, _CONSUMER_DURABLE, _execute_pipeline_task_message),
        (PIPELINE_RUN_SUBJECT, _PIPELINE_RUN_DURABLE, _run_pipeline_run_message),
        (DATASET_IMPORT_SUBJECT, _DATASET_IMPORT_DURABLE, _run_dataset_import_message),
        (MAPPING_APPLY_SUBJECT, _MAPPING_APPLY_DURABLE, _run_mapping_apply_message),
        (CONNECTION_SYNC_SUBJECT, _CONNECTION_SYNC_DURABLE, _run_connection_sync_message),
        (DATASET_EVENT_SUBJECT, _DATASET_EVENT_DURABLE, _run_dataset_event_message),
        (
            SUPER_ASSISTANT_REFLECT_MICRO_SUBJECT,
            _SUPER_ASSISTANT_REFLECT_MICRO_DURABLE,
            reflection_tasks.run_micro_reflection_message,
        ),
        (
            SUPER_ASSISTANT_REFLECT_FULL_SUBJECT,
            _SUPER_ASSISTANT_REFLECT_FULL_DURABLE,
            reflection_tasks.run_full_reflection_message,
        ),
        (
            SUPER_ASSISTANT_REFLECT_FOCUSED_SUBJECT,
            _SUPER_ASSISTANT_REFLECT_FOCUSED_DURABLE,
            reflection_tasks.run_focused_reflection_message,
        ),
        (
            DATASET_MIGRATE_SUBJECT,
            _DATASET_MIGRATE_DURABLE,
            _run_dataset_migrate_message,
        ),
        (
            ASSISTANT_EVAL_AUTOPILOT_SUBJECT,
            _ASSISTANT_EVAL_AUTOPILOT_DURABLE,
            autopilot_tasks.run_autopilot_cycle_message,
        ),
        (
            SUPER_ASSISTANT_SCHEDULED_RUN_SUBJECT,
            _SUPER_ASSISTANT_SCHEDULED_RUN_DURABLE,
            scheduled_tasks.run_scheduled_task_message,
        ),
    ]
    # 任务实例控制面的消费归属：生产部署中由 task_worker 服务独占消费
    # （挂 docker.sock 的容器执行体）；本进程设 TASK_INSTANCES_CONTROL_EXCLUDE
    # 后让出该 subject，避免同一 durable 在无 sock 的进程间负载均衡。
    if os.environ.get("TASK_INSTANCES_CONTROL_EXCLUDE") != "1":
        entries.append(
            (TASK_INSTANCES_CONTROL_SUBJECT,
             _TASK_INSTANCES_CONTROL_DURABLE,
             task_instances_executor.run_control_message))
    entries.append((INTEGRATED_SYNC_SUBJECT, _INTEGRATED_SYNC_DURABLE,
                    _run_integrated_sync_message))
    if not _is_task_worker():
        entries.append((
            ONTOLOGY_ASSISTANT_RUN_SUBJECT,
            _ONTOLOGY_ASSISTANT_RUN_DURABLE,
            ontology_assistant_tasks.run_ontology_assistant_run_message,
        ))
        entries.append((
            SUPER_ASSISTANT_MEMORY_SYNC_SUBJECT,
            _SUPER_ASSISTANT_MEMORY_SYNC_DURABLE,
            _run_super_assistant_memory_message,
        ))
        entries.append((
            AUTOLOOP_DISPATCH_SUBJECT,
            _AUTOLOOP_DISPATCH_DURABLE,
            run_dispatch_message,
        ))
    return tuple(entries)


async def _run_kernel_execution_message(payload: dict) -> None:
    from app.super_assistant.kernel.runtime import process_execution_message

    await process_execution_message(payload)


async def _run_kernel_call_message(payload: dict) -> None:
    from app.super_assistant.kernel.runtime import process_external_call_message

    # A call message is the only durable trigger for the initial provider
    # invocation.  The runtime returns False when it could not persist a
    # state transition (for example a transient DB failure); acknowledging
    # that message would strand a waiting Call with no remote task reference.
    applied = await process_external_call_message(payload)
    if applied is False:
        raise RuntimeError("kernel external call was not applied")


async def _run_kernel_reconcile_message(payload: dict) -> None:
    from app.super_assistant.kernel.runtime import reconcile_execution_message

    # ``reconcile_execution_message`` deliberately keeps a narrow direct-call
    # contract and returns ``False`` when the observation could not be
    # durably applied (for example a transient database failure).  Do not ack
    # such a message: an ack here would permanently lose the provider
    # observation and leave the Call waiting forever.  Missing/stale
    # run/call references are treated as successful no-ops by the runtime and
    # therefore still ack normally.
    applied = await reconcile_execution_message(payload)
    if applied is False:
        raise RuntimeError("kernel reconciliation observation was not applied")


async def _run_plugin_runner_reply_message(payload: dict) -> None:
    """Validate one runner event and enqueue it for the Kernel reconciler.

    The reply consumer never mutates a Call directly.  It only persists an
    owner/run/call-bound observation in the existing outbox, preserving the
    single state-transition authority and provider-event idempotency rules.
    """
    from app.super_assistant.kernel.plugin_runner import PluginRunnerEventEnvelope
    from app.super_assistant.kernel.store import enqueue_reconcile_observation
    from app.super_assistant.kernel.models import ExecutionCall, ExecutionRun
    from app.super_assistant.models import SuperAssistantProcessPlugin
    from app.shared.database import SessionLocal
    from sqlalchemy import select

    try:
        event = PluginRunnerEventEnvelope.from_payload(payload)
    except Exception as exc:
        logger.error("invalid plugin runner reply envelope: %s", str(exc)[:300])
        return

    db = SessionLocal()
    try:
        run = db.scalar(select(ExecutionRun).where(ExecutionRun.id == event.run_id).with_for_update())
        call = db.scalar(select(ExecutionCall).where(
            ExecutionCall.id == event.call_id, ExecutionCall.run_id == event.run_id,
        ).with_for_update())
        plugin = db.scalar(select(SuperAssistantProcessPlugin).where(
            SuperAssistantProcessPlugin.owner_id == event.owner_id,
            (SuperAssistantProcessPlugin.id == event.plugin_id)
            | (SuperAssistantProcessPlugin.key == event.plugin_id),
        ))
        if run is None or call is None or run.owner_id != event.owner_id or plugin is None:
            db.rollback()
            return
        if call.capability_revision != event.capability_revision or plugin.revision != event.revision:
            db.rollback()
            logger.error("plugin runner reply revision mismatch for call=%s", event.call_id)
            return
        if event.manifest_hash != plugin.manifest_hash or event.request_id != f"plugin-call:{call.id}":
            db.rollback()
            logger.error("plugin runner reply invocation identity mismatch for call=%s", event.call_id)
            return
        if call.target_ref not in {plugin.id, plugin.key}:
            db.rollback()
            logger.error("plugin runner reply target mismatch for call=%s", event.call_id)
            return
        state = {
            "progress": "running", "artifact": "running",
            "completed": "completed", "failed": "failed",
            "cancelled": "cancelled", "unknown": "unknown",
            # Approval is intentionally left unresolved until the adapter has
            # a durable Approval/Inbox mapping; never claim completion.
            "approval_requested": "unknown",
        }[event.kind]
        content = ""
        for key in ("content", "message", "summary"):
            value = event.payload.get(key)
            if isinstance(value, str):
                content = value[:20000]
                break
        artifacts = [
            {
                "kind": "external.artifact", "name": item["name"],
                "mime_type": item["mime_type"], "size": item["size"],
                "checksum": item["checksum"], "storage_ref": item["artifact_ref"],
            }
            for item in event.artifacts
        ]
        enqueue_reconcile_observation(
            db, run=run, call=call,
            observation={
                "remote_state": state, "status": state,
                "provider_event_id": f"{event.request_id}:{event.event_seq}",
                "connector_id": f"plugin-runner:{event.plugin_id}",
                "content": content, "artifacts": artifacts,
                "evidence_ref": artifacts[0]["storage_ref"] if artifacts else None,
                "event_kind": event.kind, "event_payload": dict(event.payload),
            },
        )
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("plugin runner reply could not be persisted for call=%s", event.call_id)
        raise
    finally:
        db.close()


def _is_task_worker() -> bool:
    return os.environ.get("TASK_INSTANCES_EXECUTOR") == "docker" and os.environ.get("TASK_INSTANCES_CONTROL_EXCLUDE") != "1"


def _execution_handler_registry():
    """kernel.v1 使用独立 stream，但复用本 executor 进程和并发治理。"""
    from app.data_channel.pipeline_tasks.dispatch import (
        EXECUTION_CALL_SUBJECT,
        EXECUTION_DSH_SUBJECT,
        EXECUTION_RECONCILE_SUBJECT,
        EXECUTION_RUN_SUBJECT,
    )
    entries = [
        (EXECUTION_RUN_SUBJECT, _EXECUTION_KERNEL_DURABLE, _run_kernel_execution_message),
        (EXECUTION_CALL_SUBJECT, _EXECUTION_CALL_DURABLE, _run_kernel_call_message),
        (EXECUTION_RECONCILE_SUBJECT, _EXECUTION_RECONCILER_DURABLE, _run_kernel_reconcile_message),
    ]
    # The production task_worker does not carry the SDK or model credentials.
    if not _is_task_worker():
        entries.append((EXECUTION_DSH_SUBJECT, _EXECUTION_DSH_DURABLE, _run_kernel_execution_message))
    return tuple(entries)


class PipelineExecutor:
    """流水线执行消费者：拉取消息、限并发执行、按结果 ack/nak。"""

    def __init__(self) -> None:
        from app.config import settings

        self._concurrency = max(
            1, int(settings.pipeline_executor_concurrency or 2)
        )
        self._semaphore = asyncio.Semaphore(self._concurrency)
        # 独立 lane：助手回合不占用流水线槽位，且自身并发有界。
        self._assistant_concurrency = max(1, int(ONTOLOGY_ASSISTANT_CONCURRENCY))
        self._assistant_semaphore = asyncio.Semaphore(
            self._assistant_concurrency
        )
        self._dsh_semaphore = asyncio.Semaphore(self._assistant_concurrency)
        self._shutdown = asyncio.Event()
        self._in_flight: set[asyncio.Task] = set()

    def request_shutdown(self) -> None:
        """信号回调：停止拉取与续约，在途执行最多再宽限一段后退出。"""
        if not self._shutdown.is_set():
            logger.info("流水线 executor 收到关闭信号，停止拉取新消息")
        self._shutdown.set()

    async def _process_message(
        self,
        msg,
        handler: MessageHandler,
        description: str,
    ) -> None:
        """执行一条消息并按结果 ack/nak；执行期间周期续约。"""
        try:
            payload = json.loads(msg.data.decode())
        except Exception:
            # 不可解析的消息无法通过重投修复：nak 只会空烧投递次数，
            # 必须显式 ack 丢弃（数据库侧的事件幂等仍是最终防线）。
            logger.error("%s 消息无法解析，ack 丢弃: %r", description, msg.data)
            await msg.ack()
            return

        execute = asyncio.ensure_future(handler(payload))
        while True:
            done, _ = await asyncio.wait(
                {execute}, timeout=_IN_PROGRESS_INTERVAL_SECONDS
            )
            if done:
                break
            if self._shutdown.is_set():
                # 关闭流程中不再续约，但仍等执行线程自然结束；消息若因
                # ack_wait 到期被重投，由数据库租约/文件状态机拦下重复执行
                continue
            try:
                await msg.in_progress()
            except Exception:
                logger.exception("%s 执行消息续约失败", description)
        try:
            execute.result()
        except Exception as exc:
            # handler 内部消化所有业务异常；能逃到这里的是解析/线程级意外，
            # 交给 nak 重投。带延迟防止瞬时故障瞬间烧完投递——丢一条
            # kernel 派发消息意味着 Run 挂死到 deadline 兜底。
            # A handler may carry an explicit retry delay (for example a live
            # integrated-sync owner lease); never ACK an unresolved wakeup.
            logger.exception("%s 执行异常逃逸", description)
            try:
                retry_after = float(getattr(exc, "retry_after", 5) or 5)
            except (TypeError, ValueError):
                retry_after = 5
            await msg.nak(delay=retry_after if retry_after > 0 else 5)
            return
        await msg.ack()

    async def _run_message(
        self,
        msg,
        handler: MessageHandler,
        description: str,
        semaphore: asyncio.Semaphore | None = None,
    ) -> None:
        try:
            await self._process_message(msg, handler, description)
        except Exception:
            logger.exception("%s 消息处理异常", description)
            try:
                await msg.nak(delay=5)
            except Exception:
                logger.exception("%s 消息 nak 失败", description)
        finally:
            (semaphore or self._semaphore).release()

    async def _fetch_loop(
        self,
        subscription,
        handler: MessageHandler,
        description: str,
        *,
        semaphore: asyncio.Semaphore | None = None,
        batch_size: int | None = None,
    ) -> None:
        """批量拉取消息并限并发派发执行；关闭信号到来时退出循环。

        ``semaphore``/``batch_size`` 允许不同 subject 使用独立 lane（本体
        助手回合不占流水线并发），未指定时沿用进程级流水线 lane。
        """
        lane = semaphore if semaphore is not None else self._semaphore
        batch = batch_size if batch_size is not None else self._concurrency
        while not self._shutdown.is_set():
            try:
                messages = await subscription.fetch(
                    batch=batch, timeout=_FETCH_TIMEOUT_SECONDS
                )
            except asyncio.TimeoutError:
                # nats.py 拉取超时即为空批次，继续等下一批/关闭信号
                continue
            except Exception:
                if self._shutdown.is_set():
                    break
                logger.exception("%s 消息拉取失败，5 秒后重试", description)
                await asyncio.sleep(5)
                continue
            for msg in messages:
                if self._shutdown.is_set():
                    # 已拉取但未开始的消息立即 nak，让其他 executor 尽快接管
                    try:
                        await msg.nak()
                    except Exception:
                        logger.exception("关闭时退回未执行消息失败")
                    continue
                await lane.acquire()
                if self._shutdown.is_set():
                    # 等待信号量期间收到关闭信号：同样不再启动新执行
                    lane.release()
                    try:
                        await msg.nak()
                    except Exception:
                        logger.exception("关闭时退回未执行消息失败")
                    continue
                task = asyncio.ensure_future(
                    self._run_message(msg, handler, description, lane)
                )
                self._in_flight.add(task)
                task.add_done_callback(self._in_flight.discard)

    async def _heartbeat_loop(self) -> None:
        while True:
            _touch_heartbeat()
            await asyncio.sleep(_HEARTBEAT_INTERVAL_SECONDS)

    async def run(self) -> None:
        import nats
        from nats.js.api import ConsumerConfig

        from app.config import settings
        from app.data_channel.pipeline_tasks.dispatch import (
            ONTOLOGY_ASSISTANT_RUN_SUBJECT,
            PIPELINE_STREAM,
            ensure_pipeline_stream,
            EXECUTION_DSH_SUBJECT,
            EXECUTION_STREAM,
            ensure_execution_stream,
        )
        from app.super_assistant.kernel.plugin_runner import PLUGIN_RUNNER_REPLY_PREFIX, PLUGIN_RUNNER_STREAM
        from app.super_assistant.kernel.plugin_runner_service import ensure_plugin_runner_stream

        nc = await nats.connect(
            settings.nats_url.strip(),
            connect_timeout=3,
            drain_timeout=_NATS_DRAIN_TIMEOUT_SECONDS,
        )
        heartbeat = asyncio.ensure_future(self._heartbeat_loop())
        try:
            js = nc.jetstream()
            await ensure_pipeline_stream(js)
            await ensure_execution_stream(js)
            await ensure_plugin_runner_stream(js)
            loops = []
            for subject, durable, handler in _handler_registry():
                subscription = await js.pull_subscribe(
                    subject,
                    durable=durable,
                    stream=PIPELINE_STREAM,
                    config=ConsumerConfig(ack_wait=60),
                )
                logger.info(
                    "流水线 executor 已订阅 %s（durable=%s）",
                    subject,
                    durable,
                )
                if subject == ONTOLOGY_ASSISTANT_RUN_SUBJECT:
                    lane_semaphore = self._assistant_semaphore
                    lane_batch = self._assistant_concurrency
                else:
                    lane_semaphore = self._semaphore
                    lane_batch = self._concurrency
                loops.append(
                    asyncio.ensure_future(
                        self._fetch_loop(
                            subscription,
                            handler,
                            subject,
                            semaphore=lane_semaphore,
                            batch_size=lane_batch,
                        )
                    )
                )
            for subject, durable, handler in _execution_handler_registry():
                subscription = await js.pull_subscribe(
                    subject,
                    durable=durable,
                    stream=EXECUTION_STREAM,
                    config=ConsumerConfig(ack_wait=60),
                )
                logger.info(
                    "kernel executor 已订阅 %s（durable=%s）", subject, durable,
                )
                lane = (
                    {"semaphore": self._dsh_semaphore, "batch_size": self._assistant_concurrency}
                    if subject == EXECUTION_DSH_SUBJECT else {}
                )
                loops.append(asyncio.ensure_future(self._fetch_loop(subscription, handler, subject, **lane)))
            reply_subscription = await js.pull_subscribe(
                f"{PLUGIN_RUNNER_REPLY_PREFIX}*",
                durable=_PLUGIN_RUNNER_REPLY_DURABLE,
                stream=PLUGIN_RUNNER_STREAM,
                config=ConsumerConfig(ack_wait=60),
            )
            loops.append(asyncio.ensure_future(self._fetch_loop(
                reply_subscription, _run_plugin_runner_reply_message,
                "plugin-runner-reply",
            )))
            logger.info(
                "流水线 executor 已启动（流水线并发上限 %d，助手并发上限 %d，"
                "%d 个 subject）",
                self._concurrency,
                self._assistant_concurrency,
                len(loops),
            )
            await asyncio.gather(*loops)
            if self._in_flight:
                logger.info(
                    "等待 %d 个在途执行结束（至多 %d 秒）",
                    len(self._in_flight),
                    _SHUTDOWN_TIMEOUT_SECONDS,
                )
                _, pending = await asyncio.wait(
                    self._in_flight, timeout=_SHUTDOWN_TIMEOUT_SECONDS
                )
                for task in pending:
                    task.cancel()
            logger.info("流水线 executor 已退出")
        finally:
            heartbeat.cancel()
            try:
                await nc.drain()
            except Exception:
                logger.exception("流水线 executor 关闭 NATS 连接失败")


async def _async_main() -> int:
    from app.config import settings

    nats_url = (settings.nats_url or "").strip()
    if not nats_url:
        print(
            "流水线 executor 启动失败：未配置 NATS_URL（JetStream 消息通道），"
            "生产环境必须显式配置后再启动",
            file=sys.stderr,
        )
        return 1

    executor = PipelineExecutor()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, executor.request_shutdown)
        except (NotImplementedError, RuntimeError):  # 非 Unix 事件循环
            pass
    await executor.run()
    return 0


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    # executor 进程不经过 app.main 的导入链，必须自行注册全部表映射——
    # 否则首次 INSERT 的依赖排序解析不到 FK 目标表（如 v2_dataset_versions），
    # 运行记录初始化会以 NoReferencedTableError 失败。
    from app.model_registry import import_all_models

    import_all_models()

    # 与 Web main 共用同一组成根：executor 不走 app.main 导入链，如果不
    # 在这里安装 query provider / 本体读端口，worker 内助手查询会以
    # query_provider_unavailable / remote_query_unavailable 失败。
    from app.bootstrap.runtime_composition import install_runtime_ports

    install_runtime_ports()
    raise SystemExit(asyncio.run(_async_main()))


if __name__ == "__main__":
    main()
