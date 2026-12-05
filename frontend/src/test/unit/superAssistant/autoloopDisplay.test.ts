import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AutoLoopOutcome } from '../../../api/autoloop.ts'
import {
  EVENT_ACTION_LABEL, EVENT_OUTCOME, EVENT_OUTCOME_GROUPS, EVENT_OUTCOME_GROUPS_OPTIONS, EVENT_OUTCOME_GROUP_LABEL,
  EVENT_OUTCOME_NOTE, EVENT_PENDING_ROUTE_NOTE, EVENT_ROUTE_LABEL, appliedConditions, copyResultMessage, eventConclusion,
  formatStatsWindow, outcomeBadgeClass, promptProvenance, routingPromptLabel, type EventOutcomeGroup,
} from '../../../pages/super-assistant/components/autoloopDisplay.ts'

const OUTCOMES = Object.keys(EVENT_OUTCOME) as AutoLoopOutcome[]
/** 颜色族 = Badge variant + 衬底类；同一族内的状态必须完全一致。 */
const color = (outcome: AutoLoopOutcome) => `${EVENT_OUTCOME[outcome].variant}:${outcomeBadgeClass(outcome)}`

describe('EVENT_OUTCOME：处理状态按「下一步谁来动」分五族', () => {
  it('11 种状态各自归入一族，五族都有成员，没有状态落在族外', () => {
    assert.equal(OUTCOMES.length, 11)
    const grouped = EVENT_OUTCOME_GROUPS_OPTIONS.flatMap(group => group.outcomes)
    assert.deepEqual([...grouped].sort(), [...OUTCOMES].sort())
    for (const group of EVENT_OUTCOME_GROUPS_OPTIONS) assert.ok(group.outcomes.length > 0, `${group.label} 不应为空`)
  })

  it('同族同色、异族异色：不再有多种相反的状态共用同一种灰', () => {
    const colorOf = (outcome: AutoLoopOutcome) => `${EVENT_OUTCOME[outcome].variant}:${outcomeBadgeClass(outcome)}`
    const familyColors = new Map<EventOutcomeGroup, Set<string>>()
    for (const outcome of OUTCOMES) {
      const { group } = EVENT_OUTCOME[outcome]
      familyColors.set(group, (familyColors.get(group) ?? new Set()).add(colorOf(outcome)))
    }
    for (const [group, colors] of familyColors) assert.equal(colors.size, 1, `${EVENT_OUTCOME_GROUP_LABEL[group]} 族内配色应一致`)
    assert.equal(new Set([...familyColors.values()].map(colors => [...colors][0])).size, EVENT_OUTCOME_GROUPS.length)
  })

  it('需要人处理的是琥珀色，已办结的是绿色，未执行的是带衬底的描边', () => {
    assert.equal(color('review'), 'warning:')
    assert.equal(color('unknown'), 'warning:')
    for (const outcome of ['confirmed', 'recorded', 'handled'] as const) assert.equal(color(outcome), 'success:')
    for (const outcome of ['ignored', 'cancelled'] as const) assert.equal(color(outcome), 'outline:bg-card')
    assert.equal(color('failed'), 'danger:')
    assert.equal(color('pending'), 'info:')
  })

  it('处理状态的 pending 叫「处理中」，与路由结果的「等待路由」区分开', () => {
    assert.equal(EVENT_OUTCOME.pending.label, '处理中')
    assert.equal(EVENT_ROUTE_LABEL.pending, '等待路由')
    // 「已忽略」与「已人工处理」语义相反，不能同文同色。
    assert.notEqual(EVENT_OUTCOME.ignored.label, EVENT_OUTCOME.handled.label)
  })

  it('面向用户的标签不暴露集成产品名 Multica', () => {
    const labels = [...OUTCOMES.map(outcome => EVENT_OUTCOME[outcome].label), ...Object.values(EVENT_ROUTE_LABEL), ...Object.values(EVENT_ACTION_LABEL)]
    for (const label of labels) assert.ok(!label.includes('Multica'), label)
    assert.ok(!EVENT_OUTCOME_NOTE.unknown.includes('Multica'))
  })

  it('分组选项按「进行中 → 待你处理 → 已完成 → 未执行 → 失败」排列，组内顺序固定', () => {
    assert.deepEqual(EVENT_OUTCOME_GROUPS_OPTIONS.map(group => group.label), ['进行中', '待你处理', '已完成', '未执行', '失败'])
    assert.deepEqual(EVENT_OUTCOME_GROUPS_OPTIONS.map(group => group.outcomes), [
      ['pending', 'queued', 'sending'], ['review', 'unknown'], ['confirmed', 'recorded', 'handled'], ['ignored', 'cancelled'], ['failed'],
    ])
  })
})

describe('eventConclusion：研判列表与事件详情共用同一句结论', () => {
  it('处理中按路由阶段细分', () => {
    assert.equal(eventConclusion({ outcome: 'pending', route: 'rule' }), EVENT_PENDING_ROUTE_NOTE.rule)
    assert.equal(eventConclusion({ outcome: 'pending', route: 'assistant' }), '未命中已启用的规则，等待助手研判。')
  })

  it('决定已记录但没有匹配到启用规则时，补上「未执行」的事实', () => {
    assert.equal(
      eventConclusion({ outcome: 'recorded', route: 'assistant', reason: 'decision_answered_without_rule' }),
      '人工决定已记录，但没有匹配的启用规则，未执行任何动作。',
    )
  })

  it('其余情况与状态说明同源；别的状态带同一个原因码也不受影响', () => {
    assert.equal(eventConclusion({ outcome: 'recorded', route: 'assistant' }), EVENT_OUTCOME_NOTE.recorded)
    assert.equal(eventConclusion({ outcome: 'ignored', route: 'assistant', reason: 'decision_answered_without_rule' }), EVENT_OUTCOME_NOTE.ignored)
  })
})

describe('提示词版本标签：内置与自定义只有两种叫法', () => {
  it('没有版本信息时返回空串，由调用方决定不渲染', () => {
    assert.equal(promptProvenance(null), '')
    assert.equal(promptProvenance(undefined), '')
  })

  it('0 表示从未自定义（内置），正数表示自定义版本', () => {
    assert.equal(promptProvenance(0), '内置提示词')
    assert.equal(promptProvenance(3), '自定义提示词 v3')
    assert.equal(routingPromptLabel(0, null), '内置提示词')
    assert.equal(routingPromptLabel(2, '偏好'), '自定义提示词 v2')
    assert.equal(routingPromptLabel(3, null), '内置提示词（v3）')
  })
})

describe('formatStatsWindow：统计范围的摘要与完整值', () => {
  // 用本地时间构造，断言不依赖运行机器的时区；时区标注单独用格式断言。

  it('同一年省略年份，时区只写一次；完整值保留到秒', () => {
    const window = formatStatsWindow(new Date(2026, 10, 27, 22, 32, 36), new Date(2026, 11, 4, 22, 32, 36))
    assert.equal(`${window.from} ～ ${window.to}`, '11-27 22:32 ～ 12-04 22:32')
    assert.match(window.zone, /^UTC[+-][0-9]{2}:[0-9]{2}$/)
    assert.match(window.full, /^统计范围：2026-11-27 22:32:36（UTC[+-][0-9]{2}:[0-9]{2}） 至 2026-12-04 22:32:36（UTC[+-][0-9]{2}:[0-9]{2}）$/)
  })

  it('跨年时起点带上年份，不会读成同一年的 12 月到 1 月', () => {
    const window = formatStatsWindow(new Date(2026, 11, 30, 8, 0), new Date(2027, 0, 6, 8, 0))
    assert.equal(`${window.from} ～ ${window.to}`, '2026-12-30 08:00 ～ 01-06 08:00')
  })

  it('时间缺失或非法时如实写「时间未知」，不给出看似有效的范围', () => {
    assert.deepEqual(formatStatsWindow(null, new Date(2026, 11, 4)), { from: '时间未知', to: '', zone: '', full: '' })
    assert.deepEqual(formatStatsWindow('not-a-time', new Date(2026, 11, 4)), { from: '时间未知', to: '', zone: '', full: '' })
  })
})

describe('copyResultMessage：剪贴板结果如实反馈', () => {
  it('只有可靠的 Clipboard API 路径才说「已复制」；以字母结尾的对象与后面的中文之间留空格', () => {
    assert.equal(copyResultMessage('clipboard-api', '事件 ID'), '事件 ID 已复制')
    assert.equal(copyResultMessage('clipboard-api', '规则'), '规则已复制')
  })

  it('降级路径不宣称成功，并指明不依赖剪贴板的手动路径', () => {
    const fallback = copyResultMessage('fallback', '事件 ID')
    assert.ok(!fallback.includes('已复制'), fallback)
    assert.match(fallback, /已尝试写入剪贴板/)
    assert.match(fallback, /手动复制/)
    assert.equal(fallback, '已尝试写入剪贴板，请粘贴验证；也可直接选中事件 ID 手动复制')
  })

  it('失败时同样给出手动路径', () => {
    assert.equal(copyResultMessage('failed', '事件 ID'), '复制失败，请直接选中事件 ID 手动复制')
  })
})

describe('appliedConditions：条件标签与输入框用同一套叫法', () => {
  it('处理方、路由规则、定时任务、定时任务执行', () => {
    const labels = appliedConditions(
      { route: 'assistant', ruleId: 'r1', scheduledTaskId: 't1', scheduledRunId: 'run1', sourceSystem: 'MBP' },
      { r1: '甲' },
    ).map(condition => `${condition.label}：${condition.text}`)
    assert.deepEqual(labels, ['处理方：助手研判', '路由规则：甲', '来源系统：MBP', '定时任务：t1', '定时任务执行：run1'])
  })
})
