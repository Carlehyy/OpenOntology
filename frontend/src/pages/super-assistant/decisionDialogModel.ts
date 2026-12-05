/**
 * 决策事项弹窗的纯规则层：无 DOM、Store、API 依赖，由 node 单测直接覆盖。
 *
 * 弹窗只服务一件事——让人在尽量短的时间里看懂「要我决定什么、有哪几个选择」，
 * 然后放心提交。这里收口三类可判定的规则：
 * - 待办何时自动进入（单项才自动进入，多项保留总览）；
 * - 提交内容的措辞（答复替代所选方案，文案必须如实）；
 * - 事项在填写期间被后台更新时，草稿哪些保留、哪些必须作废。
 */
import type { DecisionItem } from '../../api/autoloop.ts'
import { formatWaiting } from './decisionAlertModel.ts'

type DecisionOption = DecisionItem['options'][number]
type DecisionResolution = NonNullable<DecisionItem['resolution']>

/** 待办来源的陈述句：元信息行里读作「超级助手提出 · 11-24 23:00」。 */
export const DECISION_SOURCE_CLAUSE: Record<DecisionItem['source'], string> = {
  assistant: '超级助手提出',
  watchdog: '看门狗巡检发现',
  kernel_fallback: '系统兜底生成',
}

/** 只有高优先级值得占用列表项的一行；中、低优先级不显示徽章。 */
export const HIGH_PRIORITY_LABEL = '高优先级'

/** 弹窗描述的兜底文案：计数未知或没有待办时说明该做什么。 */
const DESCRIPTION_FALLBACK = '选择一个方案或填写答复。'

/** 写进提示与处理结果里的答复片段上限：超出部分以省略号收尾，全文仍在事项里。 */
const ANSWER_CLIP = 80
const REASON_CLIP = 120

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 列表项上的「已等待」：按分钟推进，绝对时间另放在 title 里。创建时间无效时不显示。 */
export function decisionWaitingLabel(createdAt: string, now: number): string | null {
  const created = Date.parse(createdAt)
  if (Number.isNaN(created)) return null
  return `已等待 ${formatWaiting(Math.max(0, now - created))}`
}

/** 弹窗描述：有待办时给出数量与最长等待，否则回到操作说明。 */
export function dialogDescription(openCount: number | null, longestWaiting: string | null): string {
  if (openCount === null || openCount <= 0) return DESCRIPTION_FALLBACK
  const count = `有 ${openCount} 项需要你拍板`
  return longestWaiting ? `${count} · 最早已等待 ${longestWaiting}` : count
}

/**
 * 打开弹窗且未指定事项时的自动进入目标：待办恰好一项才直接进入。
 * 多项时桌面端保留总览，移动端保留列表优先——移动端的列表与详情互斥，
 * 直接进详情就看不到一共有几条。
 */
export function autoSelectTarget(selected: string | null, items: readonly { id: string }[]): string | null {
  const only = selected === null && items.length === 1 ? items[0] : undefined
  return only?.id ?? null
}

/** 有尚未提交的内容：选了方案，或答复框里有字。 */
export function hasUnsentDraft(optionId: string, freeText: string): boolean {
  return optionId !== '' || freeText.trim() !== ''
}

/**
 * 底栏的已选摘要。填写了文字时如实说明它将替代所选方案——
 * 服务端写回的是「有文字用文字，否则用方案名」。
 */
export function submissionSummary(optionId: string, freeText: string, options: readonly DecisionOption[]): string {
  if (freeText.trim() !== '') return optionId ? '将提交：你的答复（替代所选方案）' : '将提交：你的答复'
  const chosen = options.find(option => option.id === optionId)
  return chosen ? `将提交：${chosen.label}` : '请选择一个方案，或写下答复'
}

/** 实际提交出去的答复：与服务端一致，文字优先于方案名。 */
export function decisionAnswer(optionId: string | null | undefined, freeText: string | null | undefined, options: readonly DecisionOption[]): string | null {
  const text = freeText?.trim()
  if (text) return clip(text, ANSWER_CLIP)
  return options.find(option => option.id === optionId)?.label ?? null
}

/**
 * 事项内容在填写期间更新：文字答复原样保留；所选方案只有在仍然存在时才保留，
 * 否则提交会被服务端以 422 拒绝。
 */
export function reconcileDraft(optionId: string, options: readonly DecisionOption[]): { optionId: string; dropped: boolean } {
  if (optionId === '' || options.some(option => option.id === optionId)) return { optionId, dropped: false }
  return { optionId: '', dropped: true }
}

/** 后台更新后的提示：所选方案被移除时必须明说，其余情况请用户自行确认答复是否仍适用。 */
export function contentUpdatedNotice(draft: { optionDropped: boolean; hasDraft: boolean }): string {
  if (draft.optionDropped) return '事项内容已更新，之前选择的方案已不存在，请重新选择。'
  if (draft.hasDraft) return '事项内容已更新，请确认你的答复仍然适用。'
  return '事项内容已更新，请以最新内容为准。'
}

/**
 * 已处理事项的结果陈述：谁、何时、做了什么。
 * 「谁」只能分辨本人、他人与看门狗——接口只回传用户标识，没有可展示的姓名。
 */
export function resolutionOutcome(
  resolution: DecisionResolution | null | undefined,
  context: { currentUserId: string | null | undefined; formatTime: (iso: string) => string },
): string | null {
  if (!resolution) return null
  const who = resolution.actor === 'system:watchdog' ? '系统' : resolution.actor === context.currentUserId ? '你' : '其他人'
  const at = context.formatTime(resolution.at)
  if (resolution.kind === 'completed') {
    const answer = resolution.freeText?.trim() || resolution.optionLabel?.trim()
    return answer ? `${who}已于 ${at} 提交决定：${clip(answer, ANSWER_CLIP)}` : `${who}已于 ${at} 提交决定。`
  }
  const reason = resolution.reason?.trim()
  const verb = resolution.kind === 'handled' ? '关闭此事项' : '撤回此事项'
  return reason ? `${who}已于 ${at} ${verb}：${clip(reason, REASON_CLIP)}` : `${who}已于 ${at} ${verb}。`
}

/** 来源事件：eventIds[0] 按构造即来源通知，其余事件与它解析到同一条追踪记录。 */
export function sourceEventId(eventIds: readonly string[]): string | null {
  return eventIds[0] ?? null
}

/** 来源通知的标题：追踪记录缺失或标题为空时返回 null，此时只保留链接。 */
export function sourceTitleOf(trace: { title?: string | null } | null | undefined): string | null {
  const title = trace?.title?.trim()
  return title ? title : null
}
