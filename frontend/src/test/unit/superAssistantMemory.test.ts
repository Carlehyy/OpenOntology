import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ModelConfig } from '../../types/ontology.ts'
import type { MemoryRecallItem, MemorySource } from '../../api/superAssistant.ts'
import {
  memoryStatusPresentation,
  memoryStatusSnapshot,
  parseMemoryStatusEvent,
  reduceStreamEvent,
} from '../../components/assistant-widget/logic.ts'
import {
  FORGET_SOURCE_DESCRIPTION,
  MEMORY_TRACK_MAX_POLLS,
  addTrackedSource,
  canForgetMemorySource,
  canRetryMemorySource,
  hasMoreSources,
  isMemorySourceTombstone,
  isNetworkRequest,
  isTimeoutRequest,
  memoryCapableModels,
  memoryModelLabel,
  memorySettingsPatchBody,
  memorySourceOlderThan,
  memorySourceDraftValid,
  memorySourceInProgress,
  memorySourceRoleLabel,
  memorySourceStatusPresentation,
  memoryTrackSettled,
  memoryWebUrl,
  mergeMemorySource,
  mergeMemorySources,
  recallItemsForSource,
  recallItemsWithoutSources,
  trackedAfterPoll,
  type MemoryTrackedSource,
} from '../../pages/super-assistant/components/memoryPanelLogic.ts'

const model = (overrides: Partial<ModelConfig>): ModelConfig => ({
  id: overrides.id || 'model-1',
  name: overrides.name || '模型',
  config_type: overrides.config_type || 'llm',
  provider: overrides.provider || 'openai',
  enabled: overrides.enabled,
  models: overrides.models || [],
  created_by: 'admin',
  created_at: '2026-11-09T00:00:00+00:00',
  updated_at: '2026-11-09T00:00:00+00:00',
})

const source = (overrides: Partial<MemorySource> = {}): MemorySource => ({
  id: 'src-1',
  role: 'user',
  content: '已整理好本周的部署安排',
  occurred_at: '2026-11-09T08:00:00+00:00',
  conversation_id: 'conv-1',
  message_id: 'msg-1',
  explicit: false,
  correction_of: null,
  status: 'synced',
  error: null,
  created_at: '2026-11-09T08:00:00+00:00',
  updated_at: '2026-11-09T08:00:00.000001+00:00',
  ...overrides,
})

describe('parseMemoryStatusEvent', () => {
  it('parses a full memory_status payload', () => {
    assert.deepEqual(parseMemoryStatusEvent({
      state: 'syncing', message: null, pending_count: 3, failed_count: 1, last_synced_at: '2026-11-09T08:00:00+00:00',
    }), {
      state: 'syncing', message: null, pendingCount: 3, failedCount: 1, lastSyncedAt: '2026-11-09T08:00:00+00:00',
    })
  })

  it('defaults missing fields so sparse SSE payloads stay usable', () => {
    assert.deepEqual(parseMemoryStatusEvent({ state: 'ready' }), {
      state: 'ready', message: null, pendingCount: null, failedCount: null, lastSyncedAt: null,
    })
  })

  it('rejects payloads without a known state (event ignored, message untouched)', () => {
    assert.equal(parseMemoryStatusEvent({}), null)
    assert.equal(parseMemoryStatusEvent({ state: 'exploded' }), null)
    assert.equal(parseMemoryStatusEvent(undefined), null)
  })
})

describe('memoryStatusSnapshot', () => {
  it('converts the GET /memory/status body to the chat snapshot shape', () => {
    assert.deepEqual(memoryStatusSnapshot({
      state: 'error', message: '模型不可用', pending_count: 2, failed_count: 5, last_synced_at: null,
    }), {
      state: 'error', message: '模型不可用', pendingCount: 2, failedCount: 5, lastSyncedAt: null,
    })
  })
})

describe('memoryStatusPresentation', () => {
  it('labels every runtime state with a distinct tone', () => {
    assert.deepEqual(memoryStatusPresentation('ready'), { label: '记忆可用', tone: 'ok' })
    assert.deepEqual(memoryStatusPresentation('syncing'), { label: '记忆同步中…', tone: 'busy' })
    assert.deepEqual(memoryStatusPresentation('unconfigured'), { label: '记忆未配置', tone: 'idle' })
    assert.deepEqual(memoryStatusPresentation('unavailable'), { label: '记忆服务不可用', tone: 'warn' })
    assert.deepEqual(memoryStatusPresentation('error'), { label: '记忆同步失败', tone: 'warn' })
  })
})

describe('reduceStreamEvent with memory_status', () => {
  const message = {
    id: 'assistant-1',
    conversation_id: 'conversation-1',
    role: 'assistant' as const,
    content: '部分内容',
    status: 'streaming' as const,
    steps: [],
    token_usage: {},
    created_at: '2026-11-09T00:00:00+00:00',
  }

  it('keeps the message untouched: memory status is not a tools step nor content', () => {
    const result = reduceStreamEvent(message, {
      event: 'memory_status',
      data: { state: 'error', message: '记忆故障但回复继续', pending_count: 4 },
    })
    assert.equal(result.message, message)
    assert.equal(result.errorText, undefined)
    assert.equal(result.pendingConfirmation, undefined)
  })
})

describe('memorySourceStatusPresentation', () => {
  it('labels the documented status machine: busy / warn / muted tones', () => {
    assert.equal(memorySourceStatusPresentation('pending').tone, 'busy')
    assert.equal(memorySourceStatusPresentation('submitted').tone, 'busy')
    assert.equal(memorySourceStatusPresentation('processing').tone, 'busy')
    assert.equal(memorySourceStatusPresentation('retry_wait').label, '等待重试')
    assert.equal(memorySourceStatusPresentation('failed').tone, 'warn')
    assert.equal(memorySourceStatusPresentation('forgetting').label, '遗忘中')
    assert.equal(memorySourceStatusPresentation('forgotten').tone, 'muted')
  })

  it('maps synced to the neutral processed label for every source', () => {
    // 完成路径只核实到「已有效索引」，不核实事实：存量显式来源也可能零条有效事实，
    // 任何 synced 行都不升级为「已验证」；能否召回只看召回里 source_ids 的实际命中
    assert.deepEqual(memorySourceStatusPresentation('synced'), { label: '已处理', tone: 'ok' })
  })

  it('marks dead as a retryable failure, not a quiet terminal state', () => {
    assert.deepEqual(memorySourceStatusPresentation('dead'), { label: '已失效', tone: 'warn' })
  })

  it('passes unknown statuses through untouched for graceful degradation', () => {
    assert.deepEqual(memorySourceStatusPresentation('queued_external'), { label: 'queued_external', tone: 'muted' })
  })
})

describe('memoryCapableModels', () => {
  it('keeps enabled openai/compatible LLMs only', () => {
    const models = [
      model({ id: 'a', provider: 'openai', enabled: true }),
      model({ id: 'b', provider: 'compatible', enabled: true }),
      model({ id: 'c', provider: 'openai', enabled: false }),
      model({ id: 'd', provider: 'anthropic', enabled: true }),
      model({ id: 'e', provider: 'openai', config_type: 'ocr' }),
    ]
    assert.deepEqual(memoryCapableModels(models).map(item => item.id), ['a', 'b'])
  })

  it('treats a missing enabled flag as enabled (backend contract default)', () => {
    assert.equal(memoryCapableModels([model({ id: 'a', provider: 'openai' })]).length, 1)
  })
})

describe('memoryWebUrl', () => {
  it('preserves the configured host and port without a loopback rewrite', () => {
    assert.equal(memoryWebUrl('http://127.0.0.1:19999'), 'http://127.0.0.1:19999')
    assert.equal(memoryWebUrl('https://memory.example.invalid:9443/'), 'https://memory.example.invalid:9443')
    assert.equal(memoryWebUrl('http://[::1]:19999'), 'http://[::1]:19999')
  })

  it('rejects missing, credential-bearing and non-origin addresses', () => {
    for (const value of [
      undefined, null, '', 'javascript:alert(1)', '//memory.example.invalid',
      'http://user:secret@memory.example.invalid', 'http://memory.example.invalid/path',
      'http://memory.example.invalid?token=secret', 'http://memory.example.invalid#secret',
      'http://memory.example.invalid?', 'http://memory.example.invalid#',
      'http://local host', 'http://host:invalid', ' http://host', 'http://host\\n',
      'http://host\\\\@elsewhere',
    ]) assert.equal(memoryWebUrl(value), null, String(value))
  })
})

describe('source action gating', () => {
  it('allows retry for failed and dead sources (dead = automatic retries exhausted, manual retry accepted)', () => {
    assert.equal(canRetryMemorySource({ status: 'failed' }), true)
    assert.equal(canRetryMemorySource({ status: 'dead' }), true)
    // 后端从不产出 retry_wait：保留可读展示，但不作为可重试依据
    assert.equal(canRetryMemorySource({ status: 'retry_wait' }), false)
    assert.equal(canRetryMemorySource({ status: 'synced' }), false)
    assert.equal(canRetryMemorySource({ status: 'forgotten' }), false)
    assert.equal(canRetryMemorySource({ status: 'pending' }), false)
  })

  it('blocks forgetting twice but allows forgetting failed and dead sources', () => {
    assert.equal(canForgetMemorySource({ status: 'synced' }), true)
    assert.equal(canForgetMemorySource({ status: 'failed' }), true)
    assert.equal(canForgetMemorySource({ status: 'dead' }), true)
    assert.equal(canForgetMemorySource({ status: 'forgetting' }), false)
    assert.equal(canForgetMemorySource({ status: 'forgotten' }), false)
  })

  it('requires non-blank content for manual remember / correction', () => {
    assert.equal(memorySourceDraftValid('  记住这一点  '), true)
    assert.equal(memorySourceDraftValid('   '), false)
    assert.equal(memorySourceDraftValid(''), false)
  })

  it('shows the load-more affordance only while more pages remain', () => {
    assert.equal(hasMoreSources(20, 35), true)
    assert.equal(hasMoreSources(35, 35), false)
    assert.equal(hasMoreSources(40, 35), false)
  })
})

describe('memorySourceRoleLabel', () => {
  it('labels user / assistant / explicit manual sources', () => {
    assert.equal(memorySourceRoleLabel({ role: 'user', explicit: false }), '用户')
    assert.equal(memorySourceRoleLabel({ role: 'assistant', explicit: false }), '助手')
    assert.equal(memorySourceRoleLabel({ role: 'user', explicit: true }), '手动')
    assert.equal(memorySourceRoleLabel({ role: 'system', explicit: false }), 'system')
  })
})

describe('FORGET_SOURCE_DESCRIPTION', () => {
  it('explains async forgetting and related-memory cleanup without promising instant removal', () => {
    assert.match(FORGET_SOURCE_DESCRIPTION, /一并清理/)
    assert.match(FORGET_SOURCE_DESCRIPTION, /异步/)
    assert.match(FORGET_SOURCE_DESCRIPTION, /遗忘中/)
    // 绝不出现“已忘记”式的即时承诺
    assert.doesNotMatch(FORGET_SOURCE_DESCRIPTION, /已忘记/)
  })

  it('states the scope: the original conversation is kept and other sources of the same fact stay', () => {
    assert.match(FORGET_SOURCE_DESCRIPTION, /原会话/)
    assert.match(FORGET_SOURCE_DESCRIPTION, /其它来源/)
    // 上游事实级停用可能因重提炼复活：不承诺永久删除
    assert.doesNotMatch(FORGET_SOURCE_DESCRIPTION, /永久/)
  })
})

describe('settings: user switch vs platform model', () => {
  it('lets admins save the platform model but never sends model_config_id for regular users', () => {
    assert.deepEqual(
      memorySettingsPatchBody({ enabled: true, modelConfigId: 'model-1', isAdmin: true }),
      { enabled: true, model_config_id: 'model-1' },
    )
    assert.deepEqual(
      memorySettingsPatchBody({ enabled: false, modelConfigId: null, isAdmin: true }),
      { enabled: false, model_config_id: null },
    )
    const regular = memorySettingsPatchBody({ enabled: true, modelConfigId: 'model-1', isAdmin: false })
    assert.deepEqual(regular, { enabled: true })
    assert.equal('model_config_id' in regular, false)
  })

  it('names the platform model from the loaded model list, with an id-prefix fallback', () => {
    const models = [model({ id: 'model-1', name: 'Fake model' })]
    assert.equal(memoryModelLabel(models, 'model-1'), 'Fake model')
    assert.equal(memoryModelLabel(models, 'unknown-id-123456'), '模型 unknown-')
    assert.equal(memoryModelLabel(models, null), null)
    assert.equal(memoryModelLabel(models, undefined), null)
  })
})

describe('source snapshot merge (stale response protection)', () => {
  it('treats forgetting/forgotten as tombstones', () => {
    assert.equal(isMemorySourceTombstone('forgetting'), true)
    assert.equal(isMemorySourceTombstone('forgotten'), true)
    assert.equal(isMemorySourceTombstone('synced'), false)
    assert.equal(isMemorySourceTombstone('failed'), false)
  })

  it('compares snapshots by updated_at and tolerates unparsable stamps', () => {
    assert.equal(memorySourceOlderThan({ updated_at: '2026-11-09T08:00:00Z' }, { updated_at: '2026-11-09T08:00:01Z' }), true)
    assert.equal(memorySourceOlderThan({ updated_at: '2026-11-09T08:00:01Z' }, { updated_at: '2026-11-09T08:00:00Z' }), false)
    // 同一时刻：不视为更旧，以后到的响应为准
    assert.equal(memorySourceOlderThan({ updated_at: '2026-11-09T08:00:00Z' }, { updated_at: '2026-11-09T08:00:00Z' }), false)
    // incoming 时间无法解析：无从判断新旧，不当作旧快照丢弃；current 时间无法解析则 incoming 恒不旧
    assert.equal(memorySourceOlderThan({ updated_at: 'not-a-date' }, { updated_at: '2026-11-09T08:00:00Z' }), false)
    assert.equal(memorySourceOlderThan({ updated_at: '2026-11-09T08:00:00Z' }, { updated_at: '' }), false)
    assert.equal(memorySourceOlderThan({ updated_at: '' }, { updated_at: '' }), false)
  })

  it('takes the incoming snapshot when there is nothing to protect', () => {
    const incoming = source({ status: 'pending' })
    assert.equal(mergeMemorySource(undefined, incoming), incoming)
    const current = source({ status: 'pending', updated_at: '2026-11-09T08:00:00Z' })
    const synced = source({ status: 'synced', updated_at: '2026-11-09T08:00:05Z' })
    assert.equal(mergeMemorySource(current, synced), synced)
  })

  it('never lets a late pre-forget response revive a tombstoned source', () => {
    const tombstone = source({ status: 'forgetting', updated_at: '2026-11-09T08:00:05Z' })
    // 迟到的旧快照：更旧的 updated_at
    assert.equal(mergeMemorySource(tombstone, source({ status: 'synced', updated_at: '2026-11-09T08:00:00Z' })), tombstone)
    // 即便时间戳更新或缺失，非 tombstone 快照同样不能复活
    assert.equal(mergeMemorySource(tombstone, source({ status: 'synced', updated_at: '2026-11-09T08:00:09Z' })), tombstone)
    assert.equal(mergeMemorySource(tombstone, source({ status: 'pending', updated_at: '' })), tombstone)
  })

  it('lets the tombstone itself advance to the confirmed terminal state', () => {
    const tombstone = source({ status: 'forgetting', updated_at: '2026-11-09T08:00:05Z' })
    const forgotten = source({ status: 'forgotten', content: '', updated_at: '2026-11-09T08:00:09Z' })
    assert.equal(mergeMemorySource(tombstone, forgotten), forgotten)
    // 终态不可回退，包括服务端时间精度在浏览器被取整到同一毫秒时。
    assert.equal(mergeMemorySource(forgotten, tombstone), forgotten)
    assert.equal(mergeMemorySource(forgotten, { ...tombstone, updated_at: forgotten.updated_at }), forgotten)
  })

  it('drops an older snapshot that would undo a newer transition', () => {
    const retried = source({ status: 'pending', updated_at: '2026-11-09T08:00:09Z' })
    const staleFailure = source({ status: 'failed', updated_at: '2026-11-09T08:00:00Z' })
    assert.equal(mergeMemorySource(retried, staleFailure), retried)
  })

  it('merges a page of sources copy-on-write', () => {
    const a = source({ id: 'a' })
    const b = source({ id: 'b', status: 'pending' })
    const overlay = mergeMemorySources({}, [a, b])
    assert.deepEqual(Object.keys(overlay), ['a', 'b'])
    // 无变化：返回原引用（React 可跳过渲染）
    assert.equal(mergeMemorySources(overlay, [a]), overlay)
    // 有变化：新对象，原 overlay 不被改动
    const next = mergeMemorySources(overlay, [source({ id: 'b', status: 'synced', updated_at: '2026-11-09T08:00:09Z' })])
    assert.notEqual(next, overlay)
    assert.equal(next.b.status, 'synced')
    assert.equal(overlay.b.status, 'pending')
    assert.equal(next.a, a)
  })
})

describe('recall item invalidation', () => {
  const items: MemoryRecallItem[] = [
    { id: 'r1', text: '甲', type: 'fact', document_id: null, occurred_start: null, occurred_end: null, source_ids: ['s1'] },
    { id: 'r2', text: '乙', type: 'fact', document_id: null, occurred_start: null, occurred_end: null, source_ids: ['s1', 's2'] },
    { id: 'r3', text: '丙', type: 'fact', document_id: null, occurred_start: null, occurred_end: null, source_ids: ['s3'] },
  ]

  it('withdraws every recall item referencing a tombstoned source, keeping the rest in order', () => {
    assert.deepEqual(
      recallItemsWithoutSources(items, new Set(['s1'])).map(item => item.id),
      ['r3'],
    )
    assert.deepEqual(
      recallItemsWithoutSources(items, new Set(['s2'])).map(item => item.id),
      ['r1', 'r3'],
    )
  })

  it('keeps all items when nothing is tombstoned', () => {
    assert.deepEqual(recallItemsWithoutSources(items, new Set()).map(item => item.id), ['r1', 'r2', 'r3'])
  })

  it('finds the other recall items sharing a source (same-source keep guidance)', () => {
    assert.deepEqual(recallItemsForSource(items, 's1', 'r2').map(item => item.id), ['r1'])
    assert.deepEqual(recallItemsForSource(items, 's3', 'r3'), [])
    assert.deepEqual(recallItemsForSource(null, 's1'), [])
  })
})

describe('bounded by-ID tracking', () => {
  it('settles a created source on completion or exhausted retries, but keeps waiting while failed (auto-retried)', () => {
    for (const status of ['synced', 'dead']) {
      assert.equal(memoryTrackSettled('create', { status }), true, status)
    }
    for (const status of ['pending', 'processing', 'submitted', 'retry_wait']) {
      assert.equal(memoryTrackSettled('create', { status }), false, status)
      assert.equal(memorySourceInProgress(status), true, status)
    }
    // failed 不是 worker 终态：后台带退避继续自动重试，跟踪继续等待
    assert.equal(memoryTrackSettled('create', { status: 'failed' }), false)
    assert.equal(memorySourceInProgress('failed'), false)
    assert.equal(memorySourceInProgress('synced'), false)
    assert.equal(memoryTrackSettled('forget', { status: 'forgotten' }), true)
    assert.equal(memoryTrackSettled('forget', { status: 'forgetting' }), false)
    assert.equal(memoryTrackSettled('forget', { status: 'synced' }), false)
  })

  const tracked = (id: string, overrides: Partial<MemoryTrackedSource> = {}): MemoryTrackedSource => ({
    id, kind: 'create', polls: 0, state: 'waiting', error: null, ...overrides,
  })

  it('registers a fresh waiting entry and restarts tracking of the same source on re-register', () => {
    let current = addTrackedSource({}, { id: 'a', kind: 'create' })
    assert.deepEqual(current.a, tracked('a'))
    // 人工重试后重新入队：同一位来源重新计数，不带入上一轮的次数与失败原因
    current = addTrackedSource(
      { ...current, a: tracked('a', { polls: 7, state: 'unconfirmed', error: '请求超时' }), b: tracked('b', { kind: 'forget' }) },
      { id: 'a', kind: 'create' },
    )
    assert.deepEqual(current.a, tracked('a'))
    assert.deepEqual(current.b, tracked('b', { kind: 'forget' }))
  })

  it('stops automatic checks once the poll budget is spent and keeps the last failure reason', () => {
    const waiting = trackedAfterPoll(tracked('a'), { settled: false, error: null })
    assert.equal(waiting.state, 'waiting')
    assert.equal(waiting.polls, 1)
    const failedPoll = trackedAfterPoll(waiting, { settled: false, error: '网络连接失败' })
    assert.equal(failedPoll.state, 'waiting')
    assert.equal(failedPoll.error, '网络连接失败')
    const lastPoll = trackedAfterPoll(tracked('a', { polls: MEMORY_TRACK_MAX_POLLS - 1 }), { settled: false, error: '请求超时' })
    assert.equal(lastPoll.state, 'unconfirmed')
    assert.equal(lastPoll.polls, MEMORY_TRACK_MAX_POLLS)
    assert.equal(lastPoll.error, '请求超时')
    const settled = trackedAfterPoll(lastPoll, { settled: true })
    assert.deepEqual(settled, tracked('a', { polls: MEMORY_TRACK_MAX_POLLS + 1, state: 'settled' }))
  })
})

describe('bounded request error classification', () => {
  it('recognizes timed-out and offline requests without confusing them', () => {
    assert.equal(isTimeoutRequest({ code: 'ECONNABORTED', message: 'timeout of 8000ms exceeded' }), true)
    assert.equal(isTimeoutRequest({ code: 'ETIMEDOUT' }), true)
    assert.equal(isTimeoutRequest({ code: 'ERR_NETWORK' }), false)
    assert.equal(isTimeoutRequest({ detail: '记忆来源不存在', status: 404 }), false)

    assert.equal(isNetworkRequest({ code: 'ERR_NETWORK', message: 'Network Error' }), true)
    assert.equal(isNetworkRequest({ message: 'Network Error' }), true)
    // 超时不是断网：写请求超时后要按 ID 核对，断网则直接按失败处理
    assert.equal(isNetworkRequest({ code: 'ECONNABORTED' }), false)
    assert.equal(isNetworkRequest({ detail: '记忆来源不存在', status: 404 }), false)
  })
})
