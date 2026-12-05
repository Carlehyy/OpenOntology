import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { DecisionItem } from '../../../api/autoloop.ts'
import {
  DECISION_SOURCE_CLAUSE,
  HIGH_PRIORITY_LABEL,
  autoSelectTarget,
  contentUpdatedNotice,
  decisionAnswer,
  decisionWaitingLabel,
  dialogDescription,
  hasUnsentDraft,
  reconcileDraft,
  resolutionOutcome,
  sourceEventId,
  sourceTitleOf,
  submissionSummary,
} from '../../../pages/super-assistant/decisionDialogModel.ts'

type Resolution = NonNullable<DecisionItem['resolution']>

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = Date.parse('2026-12-05T10:00:00Z')
const at = (age: number) => new Date(NOW - age).toISOString()
const options: DecisionItem['options'] = [{ id: 'evidence', label: '以现有证据验收' }, { id: 'probe', label: '新建探针表验证' }]
const formatTime = (iso: string) => iso.slice(0, 10)

describe('decisionWaitingLabel：列表项上的等待时长', () => {
  it('按分钟、小时、天分级，并在创建时间无效时不显示', () => {
    assert.equal(decisionWaitingLabel(at(35 * MINUTE), NOW), '已等待 35 分钟')
    assert.equal(decisionWaitingLabel(at(23 * HOUR), NOW), '已等待 23 小时')
    assert.equal(decisionWaitingLabel(at(9 * DAY + 3 * HOUR), NOW), '已等待 9 天')
    assert.equal(decisionWaitingLabel('not-a-date', NOW), null)
  })

  it('不足一分钟与时钟回拨都显示为一分钟，不出现零或负数', () => {
    assert.equal(decisionWaitingLabel(at(5_000), NOW), '已等待 1 分钟')
    assert.equal(decisionWaitingLabel(at(-5 * MINUTE), NOW), '已等待 1 分钟')
  })
})

describe('dialogDescription：弹窗描述', () => {
  it('有待办时给出数量与最长等待', () => {
    assert.equal(dialogDescription(1, '9 天'), '有 1 项需要你拍板 · 最早已等待 9 天')
  })

  it('最长等待未知时只给数量', () => {
    assert.equal(dialogDescription(3, null), '有 3 项需要你拍板')
  })

  it('计数未知或没有待办时回到操作说明', () => {
    assert.equal(dialogDescription(null, '9 天'), '选择一个方案或填写答复。')
    assert.equal(dialogDescription(0, null), '选择一个方案或填写答复。')
  })
})

describe('autoSelectTarget：待办恰好一项时自动进入', () => {
  const one = [{ id: 'only' }]
  const many = [{ id: 'a' }, { id: 'b' }]

  it('未指定事项且只有一项时返回它', () => {
    assert.equal(autoSelectTarget(null, one), 'only')
  })

  it('已指定事项时不改选，即使列表只有一项', () => {
    assert.equal(autoSelectTarget('only', one), null)
    assert.equal(autoSelectTarget('missing', one), null)
  })

  it('多项或没有待办时不自动进入，保留总览', () => {
    assert.equal(autoSelectTarget(null, many), null)
    assert.equal(autoSelectTarget(null, []), null)
  })
})

describe('hasUnsentDraft：是否还有未提交的内容', () => {
  it('选了方案或写了非空白文字即算有草稿', () => {
    assert.equal(hasUnsentDraft('evidence', ''), true)
    assert.equal(hasUnsentDraft('', '先按方案二执行'), true)
    assert.equal(hasUnsentDraft('evidence', '补充说明'), true)
  })

  it('只有空白文字不算草稿', () => {
    assert.equal(hasUnsentDraft('', ''), false)
    assert.equal(hasUnsentDraft('', '  \n\t '), false)
  })
})

describe('submissionSummary：底栏已选摘要', () => {
  it('未选择时说明还需要做什么', () => {
    assert.equal(submissionSummary('', '', options), '请选择一个方案，或写下答复')
  })

  it('只选方案时显示方案名', () => {
    assert.equal(submissionSummary('evidence', '', options), '将提交：以现有证据验收')
    assert.equal(submissionSummary('evidence', '   ', options), '将提交：以现有证据验收')
  })

  it('填写文字后如实说明它将替代所选方案', () => {
    assert.equal(submissionSummary('evidence', '另走审计流程', options), '将提交：你的答复（替代所选方案）')
    assert.equal(submissionSummary('', '另走审计流程', options), '将提交：你的答复')
  })

  it('所选方案已不在选项里时回到未选择提示', () => {
    assert.equal(submissionSummary('removed', '', options), '请选择一个方案，或写下答复')
  })
})

describe('decisionAnswer：实际提交的答复', () => {
  it('文字优先于方案名，与服务端写回规则一致', () => {
    assert.equal(decisionAnswer('evidence', '另走审计流程', options), '另走审计流程')
    assert.equal(decisionAnswer('evidence', '  ', options), '以现有证据验收')
    assert.equal(decisionAnswer(null, null, options), null)
  })

  it('长文字截断并保留省略号', () => {
    const answer = decisionAnswer(null, '很长'.repeat(60), options)
    assert.equal(answer?.length, 81)
    assert.equal(answer?.endsWith('…'), true)
  })
})

describe('reconcileDraft + contentUpdatedNotice：内容在填写期间更新', () => {
  const nextOptions = [{ id: 'evidence', label: '以现有证据验收（已更新）' }, { id: 'credentials', label: '提供源凭据' }]

  it('所选方案仍然存在时保留选择', () => {
    assert.deepEqual(reconcileDraft('evidence', nextOptions), { optionId: 'evidence', dropped: false })
    assert.equal(contentUpdatedNotice({ optionDropped: false, hasDraft: true }), '事项内容已更新，请确认你的答复仍然适用。')
  })

  it('所选方案被移除时作废选择，并明说原因', () => {
    assert.deepEqual(reconcileDraft('probe', nextOptions), { optionId: '', dropped: true })
    assert.equal(contentUpdatedNotice({ optionDropped: true, hasDraft: true }), '事项内容已更新，之前选择的方案已不存在，请重新选择。')
    // 只写了文字、没选方案时不会触发「方案不存在」
    assert.deepEqual(reconcileDraft('', nextOptions), { optionId: '', dropped: false })
  })

  it('没有草稿时只提示以最新内容为准', () => {
    assert.equal(contentUpdatedNotice({ optionDropped: false, hasDraft: false }), '事项内容已更新，请以最新内容为准。')
  })
})

describe('resolutionOutcome：已处理事项的结果陈述', () => {
  const base: Resolution = { kind: 'handled', actor: 'u-1', at: '2026-11-24T23:00:00Z' }

  it('分辨本人、他人与看门狗', () => {
    assert.equal(resolutionOutcome(base, { currentUserId: 'u-1', formatTime }), '你已于 2026-11-24 关闭此事项。')
    assert.equal(resolutionOutcome(base, { currentUserId: 'u-2', formatTime }), '其他人已于 2026-11-24 关闭此事项。')
    assert.equal(resolutionOutcome({ ...base, actor: 'system:watchdog', kind: 'withdrawn' }, { currentUserId: 'u-1', formatTime }), '系统已于 2026-11-24 撤回此事项。')
  })

  it('已提交的决定写明提交的是方案还是文字，文字优先', () => {
    const completed: Resolution = { ...base, kind: 'completed', optionLabel: '以现有证据验收', freeText: null }
    assert.equal(resolutionOutcome(completed, { currentUserId: 'u-1', formatTime }), '你已于 2026-11-24 提交决定：以现有证据验收')
    assert.equal(resolutionOutcome({ ...completed, freeText: '另走审计流程' }, { currentUserId: 'u-1', formatTime }), '你已于 2026-11-24 提交决定：另走审计流程')
    assert.equal(resolutionOutcome({ ...completed, optionLabel: null }, { currentUserId: 'u-1', formatTime }), '你已于 2026-11-24 提交决定。')
  })

  it('带原因时附上原因，长原因截断', () => {
    assert.equal(resolutionOutcome({ ...base, reason: '已在别处处理完' }, { currentUserId: 'u-1', formatTime }), '你已于 2026-11-24 关闭此事项：已在别处处理完')
    const long = resolutionOutcome({ ...base, reason: '原因'.repeat(100) }, { currentUserId: 'u-1', formatTime })
    assert.equal(long?.endsWith('…'), true)
    assert.equal(long?.startsWith('你已于 2026-11-24 关闭此事项：'), true)
  })

  it('没有处理结果时不出声', () => {
    assert.equal(resolutionOutcome(null, { currentUserId: 'u-1', formatTime }), null)
    assert.equal(resolutionOutcome(undefined, { currentUserId: null, formatTime }), null)
  })
})

describe('sourceEventId + sourceTitleOf：来源通知', () => {
  it('来源事件取第一个：按构造它就是来源通知', () => {
    assert.equal(sourceEventId(['origin', 'decision.created', 'routing.completed']), 'origin')
    assert.equal(sourceEventId([]), null)
  })

  it('追踪记录缺失或标题为空时不展示标题', () => {
    assert.equal(sourceTitleOf({ title: ' 【ZCode 待确认】集成数据集修复已上线 ' }), '【ZCode 待确认】集成数据集修复已上线')
    assert.equal(sourceTitleOf({ title: null }), null)
    assert.equal(sourceTitleOf({ title: '   ' }), null)
    assert.equal(sourceTitleOf(null), null)
    assert.equal(sourceTitleOf(undefined), null)
  })
})

describe('展示用常量', () => {
  it('三种来源都有陈述句，与接口枚举一一对应', () => {
    assert.deepEqual(Object.keys(DECISION_SOURCE_CLAUSE).sort(), ['assistant', 'kernel_fallback', 'watchdog'])
  })

  it('高优先级文案成词', () => {
    assert.equal(HIGH_PRIORITY_LABEL, '高优先级')
  })
})
