// Hindsight 记忆面板的纯逻辑：来源状态展示、可用模型过滤、来源动作可用性、
// 来源快照合并（过期响应保护）、按 ID 跟踪与设置判定。
// 本模块被单元测试在 Node --experimental-strip-types 下直接执行，
// 运行时 import 只允许纯逻辑兄弟模块与 type-only import（strip 后不触发别名解析）。

import type { MemoryRecallItem, MemorySource } from '@/api/superAssistant'
import type { ModelConfig } from '@/types/ontology'

export type MemorySourceTone = 'ok' | 'busy' | 'warn' | 'muted'

export interface MemorySourceStatusPresentation {
  label: string
  tone: MemorySourceTone
}

/** 来源状态展示：中间态与失败态宽容映射，未知状态原样透出。
 *  synced 一律只说「已处理」：完成路径只核实到「已有效索引」，不核实事实真实性
 *  （存量显式来源也可能零条有效事实），不能升级为「已验证」。某条记忆是否真的
 *  能被召回，只看「记忆召回」里 source_ids 的实际命中。
 *  retry_wait 后端当前不产出，仅保留可读展示，不作为任何操作的依据。 */
const SOURCE_STATUS_PRESENTATIONS: Record<string, MemorySourceStatusPresentation> = {
  synced: { label: '已处理', tone: 'ok' },
  pending: { label: '待处理', tone: 'busy' },
  submitted: { label: '已提交', tone: 'busy' },
  processing: { label: '处理中', tone: 'busy' },
  retry_wait: { label: '等待重试', tone: 'busy' },
  failed: { label: '失败', tone: 'warn' },
  forgetting: { label: '遗忘中', tone: 'busy' },
  forgotten: { label: '已遗忘', tone: 'muted' },
  dead: { label: '已失效', tone: 'warn' },
}

export function memorySourceStatusPresentation(status: string): MemorySourceStatusPresentation {
  return SOURCE_STATUS_PRESENTATIONS[status] ?? { label: status, tone: 'muted' }
}

/** 记忆可用模型：启用中的 LLM 且 provider 属 openai 兼容系（后端沉淀链路能力约束） */
const MEMORY_CAPABLE_PROVIDERS = new Set(['openai', 'compatible'])

export function isMemoryCapableModel(
  model: Pick<ModelConfig, 'config_type' | 'enabled' | 'provider'>,
): boolean {
  return model.config_type === 'llm'
    && model.enabled !== false
    && MEMORY_CAPABLE_PROVIDERS.has(model.provider)
}

export function memoryCapableModels(models: readonly ModelConfig[]): ModelConfig[] {
  return models.filter(isMemoryCapableModel)
}

/** 平台共享模型的展示名：从页面已加载的模型清单取名；清单里找不到（已停用、
 *  非当前用户可选等）时退回 id 前缀，不把模型 id 整串甩给用户。 */
export function memoryModelLabel(
  models: readonly Pick<ModelConfig, 'id' | 'name'>[],
  modelConfigId: string | null | undefined,
): string | null {
  if (!modelConfigId) return null
  return models.find(model => model.id === modelConfigId)?.name ?? `模型 ${modelConfigId.slice(0, 8)}`
}

/** 控制台使用独立配置的 Web origin，不从服务端 API 地址或当前主机推导。 */
export function memoryWebUrl(value: string | null | undefined): string | null {
  if (!value || /[\s\\?#]/u.test(value)) return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)
      || url.username || url.password || url.search || url.hash
      || url.pathname !== '/') return null
    return url.origin
  } catch {
    return null
  }
}

/** 保存设置的请求体：启用开关是用户级的，人人可改；平台共享模型全局生效，
 *  只有管理员可以改——普通用户只提交 enabled，绝不夹带 model_config_id。 */
export function memorySettingsPatchBody(input: {
  enabled: boolean
  modelConfigId: string | null
  isAdmin: boolean
}): { enabled: boolean; model_config_id?: string | null } {
  return input.isAdmin
    ? { enabled: input.enabled, model_config_id: input.modelConfigId }
    : { enabled: input.enabled }
}

/** retry 对失败终态开放：failed 与 dead（自动重试已用尽）都可人工重试；
 *  成功终态与遗忘中没有可重试的工作。 */
export function canRetryMemorySource(source: Pick<MemorySource, 'status'>): boolean {
  return source.status === 'failed' || source.status === 'dead'
}

/** 遗忘中/已遗忘不可重复忘记；其余来源（含失败、已失效）都可按来源清理 */
export function canForgetMemorySource(source: Pick<MemorySource, 'status'>): boolean {
  return source.status !== 'forgetting' && source.status !== 'forgotten'
}

/** 已进入遗忘流程的来源： forget_source 先落 tombstone，旧响应不得把它复活 */
export function isMemorySourceTombstone(status: string): boolean {
  return status === 'forgetting' || status === 'forgotten'
}

/** 手动记住/追加更正的提交门槛：trim 后非空 */
export function memorySourceDraftValid(content: string): boolean {
  return content.trim().length > 0
}

/** 分页「加载更多」可见性：已加载数小于服务端 total */
export function hasMoreSources(loaded: number, total: number): boolean {
  return loaded < total
}

/** 来源角色标签：手动记住/更正的来源以 explicit 标记为准 */
export function memorySourceRoleLabel(source: Pick<MemorySource, 'role' | 'explicit'>): string {
  if (source.explicit) return '手动'
  if (source.role === 'assistant') return '助手'
  if (source.role === 'user') return '用户'
  return source.role || '来源'
}

// ---------------------------------------------------------------------------
// 来源快照合并（过期响应保护）
// ---------------------------------------------------------------------------

function sourceStamp(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN
  return Number.isNaN(parsed) ? 0 : parsed
}

/** incoming 是否比 current 旧（按 updated_at）。时间相同视为不旧；incoming 的时间
 *  无法解析时无从判断新旧，同样不当作旧快照丢弃（复活防护另由 tombstone 规则把守）。 */
export function memorySourceOlderThan(
  incoming: Pick<MemorySource, 'updated_at'>,
  current: Pick<MemorySource, 'updated_at'>,
): boolean {
  const incomingStamp = sourceStamp(incoming.updated_at)
  if (incomingStamp === 0) return false
  return incomingStamp < sourceStamp(current.updated_at)
}

/** 按 ID 合并来源快照：列表页、详情、变更响应与跟踪轮询都经由这里落盘。
 *  - 旧响应不能把已进入遗忘的来源复活（遗忘受理后迟到的 synced/forgetting 之前快照一律丢弃）；
 *  - 旧响应不能用更旧的快照覆盖已知的新快照。
 *  返回 current 本身即表示 incoming 整体过期。 */
export function mergeMemorySource(current: MemorySource | undefined, incoming: MemorySource): MemorySource {
  if (!current) return incoming
  if (current.status === 'forgotten') return current
  if (current.status === 'forgetting' && !isMemorySourceTombstone(incoming.status)) return current
  if (isMemorySourceTombstone(incoming.status) && incoming.status !== current.status) return incoming
  return memorySourceOlderThan(incoming, current) ? current : incoming
}

/** 批量合并进 overlay（copy-on-write：无变化时返回原引用，便于 React 跳过渲染） */
export function mergeMemorySources(
  overlay: Record<string, MemorySource>,
  incoming: readonly MemorySource[],
): Record<string, MemorySource> {
  let next = overlay
  for (const item of incoming) {
    const merged = mergeMemorySource(overlay[item.id], item)
    if (merged === overlay[item.id]) continue
    if (next === overlay) next = { ...overlay }
    next[item.id] = merged
  }
  return next
}

/** 撤下引用了指定来源的召回项：遗忘一经受理，旧召回结果立即失效 */
export function recallItemsWithoutSources(
  items: readonly MemoryRecallItem[],
  removedIds: ReadonlySet<string>,
): MemoryRecallItem[] {
  if (removedIds.size === 0) return [...items]
  return items.filter(item => !item.source_ids.some(id => removedIds.has(id)))
}

/** 本轮召回中引用了某来源的其它记忆（同源多条时提示：先把要保留的内容独立保存） */
export function recallItemsForSource(
  items: readonly MemoryRecallItem[] | null,
  sourceId: string,
  excludeItemId: string | null = null,
): MemoryRecallItem[] {
  if (!items) return []
  return items.filter(item => item.id !== excludeItemId && item.source_ids.includes(sourceId))
}

// ---------------------------------------------------------------------------
// 按 ID 跟踪（有界）
// ---------------------------------------------------------------------------

export type MemoryTrackKind = 'create' | 'forget'

/** 仍在等待后台处理的来源状态 */
const IN_PROGRESS_STATUSES: ReadonlySet<string> = new Set(['pending', 'submitted', 'processing', 'retry_wait'])

/** 来源是否仍在后台处理中（已入队或已被认领） */
export function memorySourceInProgress(status: string): boolean {
  return IN_PROGRESS_STATUSES.has(status)
}

/** 跟踪目标的终态：新建来源等到处理完成、自动重试用尽（dead）或进入遗忘；failed 不是
 *  终态——后台仍会自动重试，只是同时开放人工重试。遗忘只认「已遗忘」：后台在
 *  上游文档确认删除前不会离开 forgetting。 */
export function memoryTrackSettled(
  kind: MemoryTrackKind,
  source: Pick<MemorySource, 'status'>,
): boolean {
  if (kind === 'forget') return source.status === 'forgotten'
  return !memorySourceInProgress(source.status) && source.status !== 'failed'
}

export interface MemoryTrackedSource {
  id: string
  /** 本次跟踪针对的动作：用户新建的来源，或用户刚请求遗忘的来源 */
  kind: MemoryTrackKind
  /** 已发起的状态检查次数（有界：达到上限即停止自动检查） */
  polls: number
  /** waiting：自动检查中；settled：已确认终态；unconfirmed：检查次数用尽仍未落定 */
  state: 'waiting' | 'settled' | 'unconfirmed'
  /** 最近一次检查失败的原因（请求失败时保留，供面板呈现） */
  error: string | null
}

export const MEMORY_TRACK_INTERVAL_MS = 3000
/** 每位来源的自动检查次数上限：到达即停止，交给手动「重新检查」 */
export const MEMORY_TRACK_MAX_POLLS = 20

/** 登记一条跟踪。同一位来源重复登记（人工重试后重新入队）时重新计数。 */
export function addTrackedSource(
  current: Record<string, MemoryTrackedSource>,
  entry: { id: string; kind: MemoryTrackKind },
): Record<string, MemoryTrackedSource> {
  return { ...current, [entry.id]: { id: entry.id, kind: entry.kind, polls: 0, state: 'waiting', error: null } }
}

/** 一次检查后的跟踪状态：仍等待则计一次；次数用尽仍未落定转为 unconfirmed。 */
export function trackedAfterPoll(
  item: MemoryTrackedSource,
  outcome: { settled: boolean; error?: string | null },
): MemoryTrackedSource {
  if (outcome.settled) return { ...item, polls: item.polls + 1, state: 'settled', error: null }
  const exhausted = item.polls + 1 >= MEMORY_TRACK_MAX_POLLS
  return { ...item, polls: item.polls + 1, state: exhausted ? 'unconfirmed' : 'waiting', error: outcome.error ?? null }
}

// ---------------------------------------------------------------------------
// 有界请求的错误归类
// ---------------------------------------------------------------------------

type RequestError = { code?: unknown; message?: unknown } | null | undefined

/** 客户端有界等待到期（axios timeout）：请求没有结果，不等于空结果 */
export function isTimeoutRequest(error: unknown): boolean {
  const value = error as RequestError
  return value?.code === 'ECONNABORTED' || value?.code === 'ETIMEDOUT'
}

/** 网络层失败（断网、连接被拒）：没有拿到服务端响应 */
export function isNetworkRequest(error: unknown): boolean {
  if (isTimeoutRequest(error)) return false
  const value = error as RequestError
  if (value?.code === 'ERR_NETWORK') return true
  return typeof value?.message === 'string' && /network error/i.test(value.message)
}

export const MEMORY_REQUEST_TIMEOUT_TEXT = '请求超时，未拿到结果'
export const MEMORY_NETWORK_ERROR_TEXT = '网络连接失败，请检查网络后重试'

// ---------------------------------------------------------------------------
// 文案
// ---------------------------------------------------------------------------

/** 忘记来源的确认文案：说明清理范围（该来源沉淀的记忆）、不受影响的部分
 *  （原会话、其它来源）、以及异步完成——绝不承诺立刻或永久删除。 */
export const FORGET_SOURCE_DESCRIPTION = '将对该来源提交忘记请求：它沉淀出的相关记忆会一并清理。原会话消息本身保留，不受影响；同一事实如果还来自其它来源（例如在别的会话里重复提过），那些来源的记忆不会随本次清理。遗忘在后台异步完成，期间来源状态显示「遗忘中」，后台核实后才变为「已遗忘」。'

/** 同源多条（同一来源既有要保留的、也有要忘记的内容）时的操作指引 */
export const SAME_SOURCE_KEEP_GUIDANCE = '忘记会一并清理该来源沉淀出的全部记忆。其中有需要保留的内容时，请先用「记住」把它独立保存，等它处理完成并重新召回确认能命中，再回来忘记此来源。'
