import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { KernelRunEvent, KernelRunView } from '../../../api/superAssistant.ts'
import { projectionFromSnapshot, reduceKernelRunEvent, type KernelRunProjection } from '../../../pages/super-assistant/components/kernelRunReducer.ts'

const snapshot: KernelRunView = {
  run_id: 'run-1', conversation_id: 'conv-1', status: 'active', wait_reason: null,
  version: 1, execution_version: 'kernel.v1', goal: '整理资料', deadline: null,
  binding_snapshot: {}, current_inbox: [], calls: [], artifacts: [],
}

const reduce = (events: KernelRunEvent[]): KernelRunProjection => events.reduce(reduceKernelRunEvent, projectionFromSnapshot(snapshot))

describe('kernel run event reducer', () => {
  it('projects calls, approvals, inbox and artifacts from event stream', () => {
    const result = reduce([
      { id: 'run-1:1', event: 'call.intent', data: { call_id: 'call-1', capability_key: 'remote.demo' } },
      { id: 'run-1:2', event: 'call.outcome_changed', data: { call_id: 'call-1', status: 'closed', outcome: 'completed' } },
      { id: 'run-1:3', event: 'approval.requested', data: { approval_id: 'approval-1', expires_at: '2026-09-13T01:00:00Z' } },
      { id: 'run-1:4', event: 'artifact.declared', data: { artifact_id: 'artifact-1', kind: 'report', mime_type: 'text/markdown', size: 2, checksum: 'abc' } },
      { id: 'run-1:5', event: 'artifact.completed', data: { artifact_id: 'artifact-1', checksum: 'def', business_status: 'success' } },
    ])
    assert.equal(result.run?.calls[0]?.status, 'closed')
    assert.equal(result.run?.calls[0]?.outcome, 'completed')
    assert.equal(result.run?.current_inbox[0]?.approval_id, 'approval-1')
    assert.equal(result.run?.artifacts[0]?.status, 'complete')
    assert.equal(result.run?.artifacts[0]?.checksum, 'def')
    assert.equal(result.lastSeq, 5)
  })

  it('drops duplicate and out-of-order events while preserving the latest projection', () => {
    const result = reduce([
      { id: 'run-1:2', event: 'run.status_changed', data: { from: 'active', to: 'waiting_input', reason: 'question', version: 2 } },
      { id: 'run-1:2', event: 'run.status_changed', data: { from: 'waiting_input', to: 'failed', reason: 'stale', version: 3 } },
      { id: 'run-1:1', event: 'run.status_changed', data: { from: 'active', to: 'failed', reason: 'stale', version: 9 } },
    ])
    assert.equal(result.run?.status, 'waiting_input')
    assert.equal(result.run?.version, 2)
    assert.equal(result.lastSeq, 2)
  })

  it('removes approval inbox entries after a decision or revocation', () => {
    const result = reduce([
      { id: 'run-1:1', event: 'approval.requested', data: { approval_id: 'approval-1' } },
      { id: 'run-1:2', event: 'approval.decided', data: { approval_id: 'approval-1', decision: 'approved' } },
    ])
    assert.deepEqual(result.run?.current_inbox, [])
  })

  it('projects confirmation display and manual_attention onto calls from outcome events', () => {
    const result = reduce([
      { id: 'run-1:1', event: 'call.intent', data: { call_id: 'call-9', capability_key: 'ontology.action' } },
      {
        id: 'run-1:2',
        event: 'call.outcome_changed',
        data: {
          call_id: 'call-9', status: 'reconciling', outcome: 'outcome_unknown', manual_attention: true,
          confirmation: {
            confirmationId: 'conf-9', state: 'unknown',
            display: {
              ontology: { id: 'o', name: '供应商域' }, action: { id: 'a', name: '下调供应商等级' },
              target: null, parameters: [], release: { id: 'r', version: '7' }, requiresApproval: true,
            },
          },
        },
      },
    ])
    const call = result.run?.calls[0]
    assert.equal(call?.status, 'reconciling')
    assert.equal(call?.manual_attention, true)
    assert.equal(call?.confirmation?.state, 'unknown')
    assert.equal(call?.confirmation?.display.action.name, '下调供应商等级')
  })

  it('keeps the last known confirmation when a later progress event omits it', () => {
    const result = reduce([
      {
        id: 'run-1:1',
        event: 'call.outcome_changed',
        data: {
          call_id: 'call-9', status: 'waiting_external', outcome: 'remote_running',
          confirmation: {
            confirmationId: 'conf-9', state: 'executing',
            display: {
              ontology: { id: 'o', name: 'N' }, action: { id: 'a', name: 'A' },
              target: null, parameters: [], release: { id: 'r', version: '1' }, requiresApproval: false,
            },
          },
        },
      },
      { id: 'run-1:2', event: 'call.progress', data: { call_id: 'call-9', status: 'running' } },
    ])
    const call = result.run?.calls[0]
    assert.equal(call?.status, 'running')
    assert.equal(call?.confirmation?.state, 'executing')
  })

  it('projects the approval summary onto approval.requested inbox items', () => {
    const result = reduce([
      {
        id: 'run-1:1',
        event: 'approval.requested',
        data: {
          approval_id: 'approval-7', expires_at: '2026-10-19T00:00:00Z',
          approval: {
            approval_id: 'approval-7', status: 'pending', call_id: 'call-9',
            target_summary: '供应商 SUP-0042', parameter_summary: '{"level":"C"}',
            scope_summary: '供应商域 v7 写权限', expires_at: '2026-10-19T00:00:00Z', decided_at: null,
          },
        },
      },
    ])
    const item = result.run?.current_inbox[0]
    assert.equal(item?.approval_id, 'approval-7')
    assert.equal(item?.approval?.target_summary, '供应商 SUP-0042')
    assert.equal(item?.approval?.parameter_summary, '{"level":"C"}')
  })

  it('leaves approval null for legacy events without the approval payload', () => {
    const result = reduce([
      { id: 'run-1:1', event: 'approval.requested', data: { approval_id: 'approval-8' } },
    ])
    assert.equal(result.run?.current_inbox[0]?.approval, null)
  })

  describe('assistant.delta（DSH 实时回复）', () => {
    const dshSnapshot: KernelRunView = {
      ...snapshot,
      execution_version: 'dsh.v1',
      assistant_text: '',
      assistant_text_seq: null,
    }
    const reduceDsh = (events: KernelRunEvent[]) => events.reduce(
      reduceKernelRunEvent,
      projectionFromSnapshot(dshSnapshot),
    )

    it('appends deltas in seq order and tracks assistant_text_seq', () => {
      const result = reduceDsh([
        { id: 'run-1:1', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 1, text_offset: 0, delta: '你好' } },
        { id: 'run-1:2', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 2, text_offset: 2, delta: '，世界' } },
      ])
      assert.equal(result.run?.assistant_text, '你好，世界')
      assert.equal(result.run?.assistant_text_seq, 2)
    })

    it('ignores replayed deltas already covered by the snapshot assistant_text_seq', () => {
      const ahead: KernelRunView = { ...dshSnapshot, assistant_text: '你好', assistant_text_seq: 1 }
      const result = [
        { id: 'run-1:1', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 1, text_offset: 0, delta: '你好' } } as KernelRunEvent,
        { id: 'run-1:2', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 2, text_offset: 2, delta: '，世界' } } as KernelRunEvent,
      ].reduce(reduceKernelRunEvent, projectionFromSnapshot(ahead))
      assert.equal(result.run?.assistant_text, '你好，世界')
      assert.equal(result.run?.assistant_text_seq, 2)
    })

    it('ignores deltas whose text_offset falls inside the accumulated text (snapshot leads replay)', () => {
      const result = reduceDsh([
        { id: 'run-1:1', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 1, text_offset: 0, delta: '重复段' } },
        // text_offset 落在已积累文本之内：即便 seq 更大也按重放丢弃
        { id: 'run-1:2', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 2, text_offset: 0, delta: '重放段' } },
        { id: 'run-1:3', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 3, text_offset: 3, delta: '新段' } },
      ])
      assert.equal(result.run?.assistant_text, '重复段新段')
      assert.equal(result.run?.assistant_text_seq, 3)
    })

    it('replaces assistant text wholesale on run.snapshot', () => {
      const result = reduceDsh([
        { id: 'run-1:1', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 1, text_offset: 0, delta: '局部' } },
        { id: 'run-1:2', event: 'run.snapshot', data: { run: { ...dshSnapshot, assistant_text: '权威全文', assistant_text_seq: 2 } } },
        { id: 'run-1:3', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 3, text_offset: 4, delta: '！' } },
      ])
      assert.equal(result.run?.assistant_text, '权威全文！')
      assert.equal(result.run?.assistant_text_seq, 3)
    })

    it('counts text_offset in Unicode code points, not UTF-16 units', () => {
      const result = reduceDsh([
        { id: 'run-1:1', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 1, text_offset: 0, delta: '𝌆𠮷' } },
        // 两个 astral 码点：UTF-16 length=4，码点 length=2；offset=2 是紧跟其后，不得被误判为重放
        { id: 'run-1:2', event: 'assistant.delta', data: { attempt_id: 'a1', delta_seq: 2, text_offset: 2, delta: 'A' } },
      ])
      assert.equal(result.run?.assistant_text, '𝌆𠮷A')
    })
  })
})
