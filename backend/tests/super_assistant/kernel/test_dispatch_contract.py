from app.data_channel.pipeline_tasks.dispatch import (
    EXECUTION_DLQ_SUBJECT,
    EXECUTION_DSH_SUBJECT,
    EXECUTION_CALL_SUBJECT,
    EXECUTION_RECONCILE_SUBJECT,
    EXECUTION_RUN_SUBJECT,
    EXECUTION_STREAM,
)
from app.data_channel.pipeline_tasks.nats_executor import _execution_handler_registry


def test_execution_stream_contract_isolated_from_pipeline_stream(monkeypatch):
    monkeypatch.delenv("TASK_INSTANCES_EXECUTOR", raising=False)
    assert EXECUTION_STREAM == "SA_EXECUTION_V1"
    assert EXECUTION_RUN_SUBJECT == "sa.execution.run.*"
    assert EXECUTION_CALL_SUBJECT == "sa.execution.call.*"
    assert EXECUTION_RECONCILE_SUBJECT == "sa.execution.reconcile"
    assert EXECUTION_DLQ_SUBJECT == "sa.execution.dlq"
    assert EXECUTION_DSH_SUBJECT == "sa.execution.dsh.*"
    assert {subject: durable for subject, durable, _ in _execution_handler_registry()} == {
        EXECUTION_RUN_SUBJECT: "sa-kernel-v1",
        EXECUTION_CALL_SUBJECT: "sa-call-v1",
        EXECUTION_RECONCILE_SUBJECT: "sa-reconciler-v1",
        EXECUTION_DSH_SUBJECT: "sa-dsh-v1",
    }
    monkeypatch.setenv("TASK_INSTANCES_EXECUTOR", "docker")
    monkeypatch.setenv("TASK_INSTANCES_CONTROL_EXCLUDE", "0")
    assert [subject for subject, _, _ in _execution_handler_registry()] == [
        EXECUTION_RUN_SUBJECT, EXECUTION_CALL_SUBJECT, EXECUTION_RECONCILE_SUBJECT,
    ]
    monkeypatch.setenv("TASK_INSTANCES_CONTROL_EXCLUDE", "1")
    assert any(subject == EXECUTION_DSH_SUBJECT for subject, _, _ in _execution_handler_registry())
