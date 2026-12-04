import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { SuperMessage } from '../../../api/superAssistant.ts'
import type { StreamOverlay } from '../../../pages/super-assistant/components/chatTranscript.ts'
import {
  KERNEL_RUN_TERMINAL_STATUSES,
  dshAssistantRow,
  dshModelChoiceState,
  dshModelErrorText,
  dshOverlayMessageId,
  dshRunMessageStatus,
  dshTerminalFallbackRow,
  dshWaitReasonText,
  errorDetailCode,
  findActiveKernelRun,
  mergeDshServerMessages,
  selectDshCompatibleModels,
  stripDshTempMessages,
} from '../../../pages/super-assistant/dshConversation.ts'

const overlay = (patch: Partial<StreamOverlay> = {}): StreamOverlay => ({
  messageId: dshOverlayMessageId('run-1'),
  content: '',
  steps: [],
  status: 'streaming',
  tokenUsage: {},
  thinkingRound: null,
  ...patch,
})

const userRow: SuperMessage = {
  id: 'm-user', conversation_id: 'c-1', role: 'user', content: '整理供应商风险',
  status: 'complete', steps: [], token_usage: {}, created_at: '2026-12-01T08:00:00Z',
}

describe('dshConversation 纯逻辑', () => {
  it('maps run statuses onto chat message statuses (failed/expired never read as stopped or success)', () => {
    assert.equal(dshRunMessageStatus('queued'), 'streaming')
    assert.equal(dshRunMessageStatus('active'), 'streaming')
    assert.equal(dshRunMessageStatus('cancel_requested'), 'streaming')
    assert.equal(dshRunMessageStatus('cancelling'), 'streaming')
    assert.equal(dshRunMessageStatus('completed'), 'complete')
    assert.equal(dshRunMessageStatus('cancelled'), 'cancelled')
    // expired 是真实截止时间到点：按错误如实呈现，不是用户停止
    assert.equal(dshRunMessageStatus('expired'), 'error')
    assert.equal(dshRunMessageStatus('failed'), 'error')
  })

  it('finds the first non-terminal run as the active one', () => {
    const active = findActiveKernelRun([
      { run_id: 'a', status: 'completed' },
      { run_id: 'b', status: 'active' },
      { run_id: 'c', status: 'failed' },
    ])
    assert.equal(active?.run_id, 'b')
    assert.equal(findActiveKernelRun([{ run_id: 'a', status: 'cancelled' }]), null)
    assert.ok(KERNEL_RUN_TERMINAL_STATUSES.has('completed'))
  })

  it('appends the overlay assistant row after server rows while the run is live', () => {
    const merged = mergeDshServerMessages(
      [userRow],
      overlay({ content: '正在生成' }),
      { conversationId: 'c-1', createdAt: '2026-12-01T08:00:01Z' },
    )
    assert.equal(merged.length, 2)
    assert.equal(merged[1].id, dshOverlayMessageId('run-1'))
    assert.equal(merged[1].role, 'assistant')
    assert.equal(merged[1].content, '正在生成')
    assert.equal(merged[1].status, 'streaming')
  })

  it('yields to the server terminal row that reuses the overlay id (no duplicate areas)', () => {
    const serverTerminal: SuperMessage = {
      ...dshAssistantRow(overlay({ content: '最终回复', status: 'complete' }), {
        conversationId: 'c-1', createdAt: '2026-12-01T08:00:01Z',
      }),
    }
    const merged = mergeDshServerMessages(
      [userRow, serverTerminal],
      overlay({ content: '最终回复', status: 'complete' }),
      { conversationId: 'c-1', createdAt: '2026-12-01T08:00:01Z' },
    )
    assert.equal(merged.length, 2)
    assert.equal(merged.filter(item => item.role === 'assistant').length, 1)
  })

  it('strips optimistic temp rows but keeps server and overlay rows', () => {
    const tempUser: SuperMessage = { ...userRow, id: 'dsh-user-x1' }
    const tempAssistant: SuperMessage = { ...userRow, id: 'dsh-assistant-x1', role: 'assistant' }
    const kept = stripDshTempMessages([tempUser, tempAssistant, userRow])
    assert.deepEqual(kept.map(item => item.id), ['m-user'])
  })

  it('translates wait_reason machine codes and never labels failures as stopped', () => {
    assert.equal(dshWaitReasonText('engine_failed'), '引擎执行失败')
    assert.equal(dshWaitReasonText('engine_unavailable'), '引擎不可用')
    assert.equal(dshWaitReasonText('engine_access_revoked'), '引擎访问已收回')
    assert.equal(dshWaitReasonText('engine_interrupted'), '引擎中断')
    assert.equal(dshWaitReasonText('engine_stop_unconfirmed'), '停止结果未确认')
    assert.equal(dshWaitReasonText('dsh_model_unavailable'), '会话绑定的模型已不可用，请重新选择模型')
    assert.equal(dshWaitReasonText('novel_code'), 'novel_code')
    assert.equal(dshWaitReasonText(null), null)

    const failed = dshTerminalFallbackRow('c-1', 'run-9', '2026-12-01T08:00:00Z', 'failed', 'engine_unavailable')
    assert.equal(failed.status, 'error')
    assert.ok(failed.content.includes('引擎不可用'))
    assert.ok(!failed.content.includes('停止'))

    const expired = dshTerminalFallbackRow('c-1', 'run-9', '2026-12-01T08:00:00Z', 'expired', null)
    assert.equal(expired.status, 'error')
    assert.ok(expired.content.includes('过期'))
    assert.ok(!expired.content.includes('停止'))

    const cancelled = dshTerminalFallbackRow('c-1', 'run-9', '2026-12-01T08:00:00Z', 'cancelled', null)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(dshTerminalFallbackRow('c-1', 'run-9', 't', 'failed', null).status, 'error')
  })

  it('filters DSH compatible models from the raw enabled LLM set without builtin fallbacks', () => {
    const rawModels = [
      { id: 'model-1', name: 'DeepSeek' },
      { id: 'model-2', name: '抽取专用模型' },
      { id: 'model-3', name: 'GLM 备选' },
    ]
    // 按服务端兼容 id 过滤，保留原始顺序；不挑默认项、不做全集回退
    assert.deepEqual(
      selectDshCompatibleModels(rawModels, ['model-3', 'model-1']).map(model => model.id),
      ['model-1', 'model-3'],
    )
    // 兼容集含 usage_tags 后台配置时不过滤（builtin 才排除后台用途）
    assert.deepEqual(
      selectDshCompatibleModels(rawModels, ['model-2']).map(model => model.id),
      ['model-2'],
    )
    // 空兼容集 → 空可选集（DSH 必须显式选择，绝不回落全集/默认）
    assert.deepEqual(selectDshCompatibleModels(rawModels, []), [])
    // 目录未给出（未加载/未含 DSH）→ 空可选集
    assert.deepEqual(selectDshCompatibleModels(rawModels, null), [])
    assert.deepEqual(selectDshCompatibleModels(rawModels, undefined), [])
    // 兼容 id 不在原始集合中（如配置已删除）不会凭空造出选项
    assert.deepEqual(selectDshCompatibleModels(rawModels, ['model-9']), [])
  })

  it('classifies the DSH model choice as eligible / missing / unavailable', () => {
    const compatible = [{ id: 'model-1' }, { id: 'model-2' }]
    assert.equal(dshModelChoiceState('model-1', compatible), 'eligible')
    assert.equal(dshModelChoiceState('model-3', compatible), 'unavailable')
    assert.equal(dshModelChoiceState(null, compatible), 'missing')
    assert.equal(dshModelChoiceState(undefined, compatible), 'missing')
    assert.equal(dshModelChoiceState('', compatible), 'missing')
    assert.equal(dshModelChoiceState('model-1', []), 'unavailable')
  })

  it('translates known DSH model contract machine codes and extracts detail codes', () => {
    assert.equal(dshModelErrorText('dsh_model_unavailable'), '会话绑定的模型已不可用，请重新选择模型')
    assert.equal(dshModelErrorText('dsh_requires_ontology_and_model'), 'DSH 会话需绑定本体并选择模型')
    assert.equal(dshModelErrorText('dsh_requires_model'), '请先选择会话模型')
    assert.equal(dshModelErrorText('engine_run_in_progress'), '任务进行中，请稍后再试')
    assert.equal(dshModelErrorText('novel_code'), 'novel_code')
    assert.equal(dshModelErrorText(null), null)
    assert.equal(dshModelErrorText(''), null)

    assert.equal(errorDetailCode({ detail: 'engine_run_in_progress', status: 409 }), 'engine_run_in_progress')
    assert.equal(errorDetailCode(new Error('网络中断')), null)
    assert.equal(errorDetailCode({ detail: { code: 'x' } }), null)
    assert.equal(errorDetailCode(null), null)
  })
})
