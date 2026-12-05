import type { AutoLoopEventTrace, AutoLoopOutcome, AutoLoopRoute, AutoLoopTraceFilters } from '@/api/autoloop'
import type { BadgeProps } from '@/components/ui/Badge'
// 相对路径 + .ts 扩展名（与同目录 autoloopLogic.ts / ruleRoutingForm.ts 同例）：
// 本模块是无 DOM 纯函数层，供 node --experimental-strip-types 单测直接加载；@/ 别名在 node 下不可解析。
import { formatDateTime, formatShortDate, formatTime, parseServerTime, type DateInput } from '../../../utils/datetime.ts'

export const EVENT_SOURCE_LABEL: Record<string, string> = { notification: '外部通知', schedule: '定时任务' }

/** 路由结果说明事件交给了谁处理，与左侧分区同名；筛选与流水表里叫「处理方」。 */
export const EVENT_ROUTE_LABEL: Record<AutoLoopRoute, string> = {
  pending: '等待路由', rule: '命中规则', assistant: '助手研判',
}

/**
 * 处理状态按「下一步谁来动」分五族：徽标配色、筛选下拉分组、研判列表置顶共用这一份归组。
 * 路由结果与处理状态是两列——路由已出结果但尚未执行完时，处理状态同为 pending，
 * 所以处理状态的 pending 叫「处理中」而不叫「等待路由」，否则同一行会出现两个一样的词。
 */
export const EVENT_OUTCOME_GROUPS = ['active', 'attention', 'done', 'skipped', 'failed'] as const
export type EventOutcomeGroup = (typeof EVENT_OUTCOME_GROUPS)[number]

export const EVENT_OUTCOME_GROUP_LABEL: Record<EventOutcomeGroup, string> = {
  active: '进行中', attention: '待你处理', done: '已完成', skipped: '未执行', failed: '失败',
}

export const EVENT_OUTCOME: Record<AutoLoopOutcome, {
  label: string
  variant: BadgeProps['variant']
  group: EventOutcomeGroup
  /** 需要衬底：表格行 hover 的灰底与灰底徽标同色，描边徽标带上面板底色才不会被吞掉。 */
  raised?: boolean
}> = {
  pending: { label: '处理中', variant: 'info', group: 'active' },
  queued: { label: '排队中', variant: 'info', group: 'active' },
  sending: { label: '执行中', variant: 'info', group: 'active' },
  review: { label: '待人工处理', variant: 'warning', group: 'attention' },
  unknown: { label: '写入结果未知', variant: 'warning', group: 'attention' },
  confirmed: { label: '已同步到任务中心', variant: 'success', group: 'done' },
  recorded: { label: '决定已记录', variant: 'success', group: 'done' },
  handled: { label: '已人工处理', variant: 'success', group: 'done' },
  ignored: { label: '已忽略', variant: 'outline', group: 'skipped', raised: true },
  cancelled: { label: '已取消', variant: 'outline', group: 'skipped', raised: true },
  failed: { label: '处理失败', variant: 'danger', group: 'failed' },
}

/** 徽标的样式类：需要衬底的状态带面板底色，行 hover 时边界仍然可见。 */
export function outcomeBadgeClass(outcome: AutoLoopOutcome): string {
  return EVENT_OUTCOME[outcome].raised ? 'bg-card' : ''
}

/** 状态下拉的分组：五族各一组，组内沿用 EVENT_OUTCOME 的声明顺序；「全部」项由调用方放在最前。 */
export const EVENT_OUTCOME_GROUPS_OPTIONS: { group: EventOutcomeGroup; label: string; outcomes: AutoLoopOutcome[] }[] = EVENT_OUTCOME_GROUPS.map(group => ({
  group, label: EVENT_OUTCOME_GROUP_LABEL[group],
  outcomes: (Object.keys(EVENT_OUTCOME) as AutoLoopOutcome[]).filter(outcome => EVENT_OUTCOME[outcome].group === group),
}))

/** 结论的一句话说明：只陈述服务端已记录的事实，与徽章文案同源，不推测后续结果。 */
export const EVENT_OUTCOME_NOTE: Record<AutoLoopOutcome, string> = {
  pending: '事件正在处理，稍后可刷新查看进展。',
  queued: '处理动作已生成，正在排队等待执行。',
  sending: '正在写入任务中心。',
  confirmed: '任务中心已确认写入。',
  review: '需要人工处理，有待决定的事项。',
  recorded: '人工决定已记录。',
  ignored: '事件已忽略，不再继续处理。',
  handled: '待决事项已人工处理。',
  cancelled: '处理已取消。',
  failed: '处理失败，可在详情中查看原因。',
  unknown: '任务中心未返回确认，请先核对其中的记录，避免重复创建。',
}

/** 「待处理」按路由阶段细分：路由结果比处理状态更能说明卡在哪一步。 */
export const EVENT_PENDING_ROUTE_NOTE: Record<AutoLoopRoute, string> = {
  pending: '事件已接收，等待路由处理。',
  rule: '规则已命中，等待执行。',
  assistant: '未命中已启用的规则，等待助手研判。',
}

/** 没有匹配到可执行规则时，后端把决定落成一条 ignore 计划并记下这个原因码。 */
const REASON_NO_MATCHING_RULE = 'decision_answered_without_rule'

/**
 * 事件的结论句：研判列表的结论行与事件详情的「处理结论」同源。
 * 「决定已记录」是绿色徽标，容易被读成「已经办结」；没有匹配到启用规则时补上「未执行」这一事实。
 */
export function eventConclusion(event: Pick<AutoLoopEventTrace, 'outcome' | 'route' | 'reason'>): string {
  if (event.outcome === 'pending') return EVENT_PENDING_ROUTE_NOTE[event.route]
  if (event.outcome === 'recorded' && event.reason === REASON_NO_MATCHING_RULE) return '人工决定已记录，但没有匹配的启用规则，未执行任何动作。'
  return EVENT_OUTCOME_NOTE[event.outcome]
}

/** 复制结果的提示文案：降级路径的「成功」无法验证，文案如实，并指明不依赖剪贴板的手动路径。 */
export function copyResultMessage(result: 'clipboard-api' | 'fallback' | 'failed', subject: string): string {
  // 指代对象以字母或数字结尾时（如「事件 ID」）补一个空格，不与后面的中文粘在一起
  const target = /[A-Za-z0-9]$/.test(subject) ? `${subject} ` : subject
  if (result === 'clipboard-api') return `${target}已复制`
  if (result === 'fallback') return `已尝试写入剪贴板，请粘贴验证；也可直接选中${target}手动复制`
  return `复制失败，请直接选中${target}手动复制`
}

export const EVENT_ACTION_LABEL: Record<string, string> = {
  create_task: '创建任务中心的任务', append_task: '给任务中心的任务追加评论', create_decision: '转人工处理',
  ignore: '忽略事件', kernel_fallback: '转人工核查',
  'issue.create': '创建任务中心的任务', 'issue.comment': '给任务中心的任务追加评论', 'decision.answered': '记录人工决定',
}

export const EVENT_ERROR_LABEL: Record<string, string> = {
  model_unavailable: '尚未配置可用的研判模型。',
  explicit_model_unavailable: '指定的研判模型不可用。',
  invalid_model_output: '助手返回的研判内容无法使用。',
  invalid_watchdog_action: '看门狗提出了超出只读研判范围的操作，请人工核查。',
  invalid_readonly_action: '助手提出了超出只读研判范围的操作，请人工核查。',
  untrusted_readonly_plan: '助手的研判方案包含未获授权的动作或目标，请人工核查。',
  decision_answered_without_rule: '已记录人工决定，没有匹配的启用规则。',
  multica_unavailable: '当前账号没有可用的 Multica 连接。',
  untrusted_issue_target: '无法验证关联任务，请核对规则和 Multica 工作区。',
  issue_not_found: '未找到关联的任务中心任务。',
  issue_workspace_unverified: '无法确认任务属于当前 Multica 工作区。',
  issue_identity_mismatch: '任务中心返回的任务与规则指定的不一致。',
  workspace_changed: 'Multica 工作区已变更，请核对执行目标。',
  connector_changed: 'Multica 连接地址已变更，请核对执行目标。',
  binding_connector_changed: '历史关联使用了不同的 Multica 连接，请核对执行目标。',
  binding_target_missing: '事件内容中未找到规则指定的关联任务。',
  binding_requires_ingest_key_scope: '关联任务前须在规则中指定已验证的来源身份。',
  template_render_limit: '任务文本为空或超出长度限制，请检查规则模板。',
  multica_request_rejected: 'Multica 拒绝了这次请求，请核对任务和连接配置。',
  multica_request_unknown: '无法确认任务中心是否收到这次请求，请先核对远端记录。',
  writeback_unknown: '远端写入结果未确认，请先核对任务中心中的任务或评论。',
  writeback_validation_failed: '写入前校验未通过，请核对 Multica 连接和执行目标。',
  routing_validation_failed: '路由处理未通过校验，请查看动作步骤和原始记录。',
  hop_limit_exceeded: '事件关联层数已达上限，请核对来源。',
  owner_inactive: '事件所属账号当前不可用。',
  awaiting_business_router: '事件已接收，正在等待路由处理。',
}

/**
 * 研判提示词版本溯源：只显示版本号，不涉及提示词正文。
 * null = 早于版本冻结的历史事实：没有版本信息就返回空串，调用方不渲染这一项——
 * 逐条重复「未记录」读起来像一条待修复的告警。0 = 账号从未自定义过提示词（内置），与
 * routingPromptLabel 对 0 的口径一致，不写成会误导的「v0」。
 */
export function promptProvenance(version: number | null | undefined): string {
  if (version == null) return ''
  return version > 0 ? `自定义提示词 v${version}` : '内置提示词'
}

/** 当前生效的提示词标签：只看账号是否自定义过正文；0 表示从未自定义（内置提示词）。 */
export function routingPromptLabel(version: number, promptText: string | null): string {
  if (promptText != null) return `自定义提示词 v${version}`
  return version ? `内置提示词（v${version}）` : '内置提示词'
}

/** 统计窗口的摘要：同年省略年份、时区只写一次；完整值（到秒）放悬停提示。起止分开返回，界面各自包 <time>。 */
export function formatStatsWindow(since: DateInput, until: DateInput): { from: string; to: string; zone: string; full: string } {
  const from = toDate(since), to = toDate(until)
  if (!from || !to) return { from: '时间未知', to: '', zone: '', full: '' }
  const clock = (date: Date) => formatTime(date, { fallback: '' })
  return {
    from: from.getFullYear() === to.getFullYear() ? `${formatShortDate(from, { fallback: '' })} ${clock(from)}` : formatDateTime(from),
    to: `${formatShortDate(to, { fallback: '' })} ${clock(to)}`,
    zone: timezoneLabel(to),
    full: `统计范围：${formatEventTimeFull(since)} 至 ${formatEventTimeFull(until)}`,
  }
}

function toDate(value: DateInput): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  return typeof value === 'string' && value.trim() ? parseServerTime(value) : null
}

/** 列表与条件摘要用：YYYY-MM-DD HH:mm，到分钟。 */
export function formatEventTime(value: DateInput): string {
  return formatDateTime(value, { fallback: '时间未知' })
}

/** 本地时区标签（如 UTC+08:00），取该时刻的实际偏移（含夏令时）；不经 Intl，输出与浏览器语言无关。 */
export function timezoneLabel(value: DateInput): string {
  const date = toDate(value)
  if (!date) return ''
  const offset = -date.getTimezoneOffset()
  const minutes = Math.abs(offset)
  const sign = offset < 0 ? '-' : '+'
  return `UTC${sign}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/** 详情与统计窗口用：YYYY-MM-DD HH:mm:ss（UTC±HH:MM）。 */
export function formatEventTimeFull(value: DateInput): string {
  const date = toDate(value)
  return date ? `${formatDateTime(date, { seconds: true })}（${timezoneLabel(date)}）` : '时间未知'
}

export type AppliedConditionKey =
  | 'source' | 'outcome' | 'route' | 'ruleId' | 'sourceSystem' | 'scheduledTaskId' | 'scheduledRunId' | 'timeRange'

export interface AppliedCondition {
  key: AppliedConditionKey
  /** 条件名，同时用于「移除筛选」按钮的可访问名称 */
  label: string
  /** 展示值（时间到分钟） */
  text: string
  /** 展示值被截短时的完整值（时间到秒并带时区） */
  full?: string
}

/** 已应用条件摘要：只读驱动请求的 applied 状态，不读输入草稿。顺序与工具栏一致，时间窗计 1 项。 */
export function appliedConditions(applied: AutoLoopTraceFilters, ruleNames: Record<string, string>): AppliedCondition[] {
  const conditions: AppliedCondition[] = []
  const add = (key: AppliedConditionKey, label: string, text: string | null | undefined, full?: string) => {
    if (!text) return
    conditions.push(full && full !== text ? { key, label, text, full } : { key, label, text })
  }
  if (applied.source) add('source', '来源类型', EVENT_SOURCE_LABEL[applied.source] ?? applied.source)
  if (applied.outcome) add('outcome', '处理状态', EVENT_OUTCOME[applied.outcome].label)
  if (applied.route) add('route', '处理方', EVENT_ROUTE_LABEL[applied.route])
  if (applied.ruleId) add('ruleId', '路由规则', ruleNames[applied.ruleId] ?? '历史规则')
  if (applied.sourceSystem) add('sourceSystem', '来源系统', applied.sourceSystem)
  if (applied.scheduledTaskId) add('scheduledTaskId', '定时任务', applied.scheduledTaskId)
  if (applied.scheduledRunId) add('scheduledRunId', '定时任务执行', applied.scheduledRunId)
  if (applied.since || applied.until) {
    const range = (format: (value: string | undefined) => string) => `${format(applied.since)} 至 ${format(applied.until)}`
    add('timeRange', '接收时间', range(value => value ? formatEventTime(value) : '不限'),
      applied.since && applied.until ? range(value => formatEventTimeFull(value)) : undefined)
  }
  return conditions
}

/** 「更多筛选」旁的数量：首行两个下拉之外已应用的条件数。 */
export function advancedConditionCount(applied: AutoLoopTraceFilters): number {
  return appliedConditions(applied, {}).filter(condition => condition.key !== 'source' && condition.key !== 'outcome').length
}

/** 移除单个条件时要清掉的筛选字段（时间窗的起止一起清）。 */
export function conditionReset(key: AppliedConditionKey): Partial<AutoLoopTraceFilters> {
  if (key === 'timeRange') return { since: undefined, until: undefined }
  return { [key]: undefined } as Partial<AutoLoopTraceFilters>
}
