/** Multica 任务中心（当前生效 profile）的纯逻辑边界：无 DOM、无请求。
 *  MulticaTasksDialog / MulticaTaskBoard / MulticaTaskDetail 与单测共用。
 *  API 契约见 superAssistantApi.multicaTasks / multicaTask / multicaTaskComments。
 *  值导入统一写 .ts 扩展名：Node 单测直接加载本模块，无扩展的相对导入无法解析
 *  （同 autoloopLogic.ts）。 */
import type {
  MulticaProfile,
  MulticaProfilesResult,
  MulticaTaskCard,
  MulticaTaskComment,
  MulticaTaskCommentsPage,
  MulticaTaskExecutionSnapshot,
  MulticaTaskExecutionStatus,
  MulticaTaskPage,
  MulticaTaskStatus,
} from '@/api/superAssistant'
import { trustedIssueUrl } from './components/autoloopLogic.ts'
import { resolveMulticaWebUrl } from './components/multicaProfileModel.ts'
import { resolveNativeWebUrl } from './webEntryUrl.ts'

/** 看板六列：请求参数与展示顺序的唯一事实源 */
export const TASK_STATUSES: readonly MulticaTaskStatus[] = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done']

export const TASK_STATUS_LABEL: Record<MulticaTaskStatus, string> = {
  backlog: '待规划',
  todo: '待办',
  in_progress: '进行中',
  in_review: '审核中',
  blocked: '已阻塞',
  done: '已完成',
}

/** 每页条数（后端默认值；上限 100 由 API 层钳制） */
export const TASK_PAGE_SIZE = 25
export const TASK_COMMENT_MAX_LENGTH = 4000

export function isMulticaTaskStatus(value: string): value is MulticaTaskStatus {
  return TASK_STATUSES.some(status => status === value)
}

export function taskIssueRevision(task: Pick<MulticaTaskCard, 'issue_revision'>): number | null {
  const value = task.issue_revision
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null
}

/** React Query 键根：任务中心的全部查询都挂在它下面，关闭/切账号/能力拓展保存后
 *  按根取消并移除——旧 profile 或旧账号的任务不得经缓存复活。 */
export const MULTICA_TASKS_QUERY_KEY = ['multica-tasks'] as const

/** ['multica-tasks', ownerId]：某账号在任务中心的全部查询（关闭/切账号时整组取消并移除） */
export function multicaTasksOwnerKey(ownerId: string) {
  return ['multica-tasks', ownerId] as const
}

/** ['multica-tasks', ownerId, group, profileId, revision, …] */
export function multicaTasksQueryKey(ownerId: string, group: 'profiles' | 'tasks' | 'task' | 'comments' | 'table' | 'execution', ...rest: Array<string | number>) {
  return ['multica-tasks', ownerId, group, ...rest] as const
}

// ---------- Hash query（?multicaTasks=1&multicaIssue=&multicaTaskProfile=&multicaTaskRevision=） ----------

/** 弹窗定位：issueId 为 null 是看板；详情必须同时携带打开时的 profile 与版本 */
export interface MulticaTasksLocation {
  issueId: string | null
  profileId: string | null
  revision: number | null
}

export const TASKS_BOARD_LOCATION: MulticaTasksLocation = { issueId: null, profileId: null, revision: null }

const QUERY_KEYS = ['multicaTasks', 'multicaIssue', 'multicaTaskProfile', 'multicaTaskRevision'] as const

/** 只认 multicaTasks=1；其余参数缺失或非法时为 null（由详情校验判定为过期链接） */
export function multicaTasksLocation(params: URLSearchParams): MulticaTasksLocation | null {
  if (params.get('multicaTasks') !== '1') return null
  const value = (key: string) => params.get(key) || null
  const rawRevision = value('multicaTaskRevision')
  return {
    issueId: value('multicaIssue'),
    profileId: value('multicaTaskProfile'),
    revision: rawRevision && /^(?:0|[1-9]\d{0,9})$/.test(rawRevision) ? Number(rawRevision) : null,
  }
}

/** 返回副本：写入/清除任务中心参数，其余查询参数原样保留；profile 与版本只在定位详情时写入 */
export function writeMulticaTasksLocation(params: URLSearchParams, location: MulticaTasksLocation | null): URLSearchParams {
  const next = new URLSearchParams(params)
  for (const key of QUERY_KEYS) next.delete(key)
  if (!location) return next
  next.set('multicaTasks', '1')
  if (location.issueId) next.set('multicaIssue', location.issueId)
  if (location.issueId && location.profileId) next.set('multicaTaskProfile', location.profileId)
  if (location.issueId && location.revision !== null) next.set('multicaTaskRevision', String(location.revision))
  return next
}

export function sameMulticaTasksLocation(a: MulticaTasksLocation | null, b: MulticaTasksLocation | null): boolean {
  return a?.issueId === b?.issueId && a?.profileId === b?.profileId && a?.revision === b?.revision
}

// ---------- 生效 profile 与深链校验 ----------

export type MulticaTaskScope =
  /** 找到生效 profile 行：任务请求按它的 id 与 revision 发出 */
  | { kind: 'ready'; profile: MulticaProfile }
  /** 没有可用生效 profile：无从发起任务请求（未启用，或目录里找不到被标记为生效的行） */
  | { kind: 'unconfigured'; reason: 'no-active' | 'missing' }

export function resolveTaskScope(result: MulticaProfilesResult): MulticaTaskScope {
  const id = result.active_profile_id
  const profile = id ? result.profiles.find(item => item.id === id) ?? null : null
  return profile ? { kind: 'ready', profile } : { kind: 'unconfigured', reason: id ? 'missing' : 'no-active' }
}

export type StaleIssueReason = 'invalid-id' | 'scope-missing' | 'profile-changed' | 'revision-changed'

export type RequestedIssue =
  | { kind: 'board' }
  | { kind: 'detail'; issueId: string }
  | { kind: 'stale'; reason: StaleIssueReason }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 深链里的任务能否按当前生效 profile 打开。UUID 本身不足以定位任务：链接还必须携带
 *  打开时的 profile 与版本，且与当前生效值完全一致，否则不打开详情、不发详情请求。 */
export function resolveRequestedIssue(location: MulticaTasksLocation | null, profile: MulticaProfile): RequestedIssue {
  if (!location?.issueId) return { kind: 'board' }
  const issueId = location.issueId
  if (!UUID_RE.test(issueId)) return { kind: 'stale', reason: 'invalid-id' }
  if (location.profileId !== profile.id) {
    return { kind: 'stale', reason: location.profileId === null ? 'scope-missing' : 'profile-changed' }
  }
  if (location.revision !== profile.revision) {
    return { kind: 'stale', reason: location.revision === null ? 'scope-missing' : 'revision-changed' }
  }
  return { kind: 'detail', issueId }
}

export const STALE_ISSUE_NOTICE: Record<StaleIssueReason, string> = {
  'invalid-id': '链接里的任务编号无效，未打开该任务。',
  'scope-missing': '链接缺少任务所属的 Multica 配置，未打开该任务。',
  'profile-changed': '链接指向的 Multica 配置已不是当前生效配置，未打开该任务。',
  'revision-changed': '链接指向的 Multica 配置已被修改，未打开该任务。',
}

// ---------- 列分页：合并、去重、如实区分未加载完整 ----------

export interface MergedTaskPages {
  /** 按 id 去重，保持首次出现的顺序 */
  items: MulticaTaskCard[]
  /** 最近一页报告的总数；尚未拿到任何一页时为 null */
  total: number | null
  /** 还有下一页可加载 */
  hasNext: boolean
  /** 因重复而被丢弃的条数（上游列表在翻页期间发生位移） */
  duplicateCount: number
  /** 各页报告的总数不一致（或加载条数超过总数）：列表在加载期间已变化 */
  shifted: boolean
  /** 游标已耗尽但已加载条数仍少于总数：结果不完整，不得呈现为「全部已加载」 */
  incomplete: boolean
}

/** 下一页 offset：游标为 null、非法、越界（后端保证 next_offset < total）或不前进时停止，避免空转翻页。
 *  页内条数可以为 0——后端按上游窗口推进游标，被过滤掉的行不应把客户端钉在一页上。 */
export function nextTaskPageParam(lastPage: MulticaTaskPage, allPages: MulticaTaskPage[]): number | undefined {
  const next = lastPage.next_offset
  if (next === null || !Number.isSafeInteger(next) || next < 0 || next >= lastPage.total) return undefined
  const current = allPages.length > 1 ? allPages[allPages.length - 2].next_offset ?? 0 : 0
  return next > current ? next : undefined
}

export function mergeTaskPages(pages: readonly MulticaTaskPage[] | undefined): MergedTaskPages {
  const seen = new Set<string>()
  const items: MulticaTaskCard[] = []
  let total: number | null = null
  let duplicateCount = 0
  let shifted = false
  pages?.forEach(page => {
    if (total !== null && page.total !== total) shifted = true
    total = page.total
    for (const card of page.items) {
      if (seen.has(card.id)) {
        duplicateCount += 1
        continue
      }
      seen.add(card.id)
      items.push(card)
    }
  })
  const last = pages?.[pages.length - 1]
  const hasNext = !!last && nextTaskPageParam(last, pages as MulticaTaskPage[]) !== undefined
  if (total !== null && !hasNext && items.length > total) shifted = true
  return { items, total, hasNext, duplicateCount, shifted, incomplete: total !== null && !hasNext && items.length < total }
}

// ---------- 评论：首页最新，向更早翻页 ----------

/** before 与 before_id 必须成对回传 */
export interface CommentCursor {
  before: string
  before_id: string | null
}

export function nextCommentCursor(lastPage: MulticaTaskCommentsPage, allPages: MulticaTaskCommentsPage[]): CommentCursor | undefined {
  const before = lastPage.next_before
  if (!before) return undefined
  // 页内条数可以为 0（后端会丢弃不属于该任务的行）：只以游标是否前进判断是否还有更早一页
  const previous = allPages.length > 1 ? allPages[allPages.length - 2] : null
  // 游标不前进时停止，避免同一段评论被反复加载
  if (previous && previous.next_before === before && previous.next_before_id === lastPage.next_before_id) return undefined
  return { before, before_id: lastPage.next_before_id }
}

export interface MergedCommentPages {
  /** 按时间正序（更早的页在前），按 id 去重；时间戳齐全时按 created_at 升序，否则沿用上游顺序 */
  items: MulticaTaskComment[]
  /** 仍有更早一页可加载 */
  hasMore: boolean
  /** 上游未提供完整历史且已无游标：仍有更早评论但不可达 */
  olderUnavailable: boolean
}

export function mergeCommentPages(pages: readonly MulticaTaskCommentsPage[] | undefined): MergedCommentPages {
  const seen = new Set<string>()
  const items: MulticaTaskComment[] = []
  let truncated = false
  // 从最早的一页开始去重：相邻窗口重叠的评论只在时间正序的位置出现一次
  for (const page of [...(pages ?? [])].reverse()) {
    if (page.truncated) truncated = true
    for (const comment of page.items) {
      if (seen.has(comment.id)) continue
      seen.add(comment.id)
      items.push(comment)
    }
  }
  const last = pages?.[pages.length - 1]
  const hasMore = !!last && nextCommentCursor(last, pages as MulticaTaskCommentsPage[]) !== undefined
  // 上游页内顺序未约定（最新在前或最早在前）：时间戳齐全时统一按时间正序阅读，
  // 回复（parent_id）自然排在父评论之后；时间戳缺失时不臆测顺序，沿用接口顺序
  if (items.length > 1 && items.every(comment => comment.created_at)) {
    items.sort((a, b) => Date.parse(a.created_at as string) - Date.parse(b.created_at as string))
  }
  return { items, hasMore, olderUnavailable: truncated && !hasMore }
}

// ---------- 结构化错误 ----------

export type MulticaTaskFailure =
  | 'unconfigured' | 'forbidden' | 'not-found' | 'source-changed' | 'rate-limited'
  | 'upstream' | 'server' | 'invalid' | 'conflict' | 'network' | 'unknown'

export interface MulticaTaskProblem {
  /** cancelled：请求被主动取消（关闭/切换/刷新重置），不是失败，界面不得当作错误呈现 */
  kind: MulticaTaskFailure | 'cancelled'
  /** HTTP 状态码；未收到响应（断网、超时、取消）为 null */
  status: number | null
  /** 服务端 detail 的说明文字（字符串 detail 或对象 detail.message）；没有则 null */
  message: string | null
}

const FAILURE_BY_CODE: Record<string, MulticaTaskFailure> = {
  MULTICA_TASKS_UNCONFIGURED: 'unconfigured',
  MULTICA_TASKS_FORBIDDEN: 'forbidden',
  MULTICA_TASK_NOT_FOUND: 'not-found',
  MULTICA_TASK_SOURCE_CHANGED: 'source-changed',
  MULTICA_TASK_RATE_LIMIT: 'rate-limited',
  MULTICA_TASK_UPSTREAM_ERROR: 'upstream',
}

/** 属于数据源整体不可读的失败：各列会同样失败，界面合并成一个状态面而不是六份相同报错 */
export const SCOPE_TASK_FAILURES: ReadonlySet<MulticaTaskFailure> = new Set<MulticaTaskFailure>(['unconfigured', 'forbidden', 'source-changed', 'conflict'])

export const TASK_FAILURE_TEXT: Record<MulticaTaskFailure, string> = {
  unconfigured: '当前 Multica 配置未启用或缺少凭据，无法读取任务。',
  forbidden: '没有权限查看当前配置的任务。',
  'not-found': '任务不存在，或当前配置无权查看。',
  'source-changed': 'Multica 配置已变化，当前结果可能已过期。',
  'rate-limited': '请求过于频繁，已被限流，请稍后再试。',
  upstream: 'Multica 服务暂时不可用或返回异常。',
  server: '服务暂时不可用。',
  invalid: '请求未被接受。',
  conflict: '请求与当前配置状态冲突，请刷新后重试。',
  network: '网络连接失败或请求超时。',
  unknown: '读取失败。',
}

/** 失败的界面文案（取消不是失败，防御性按未知失败处理） */
export function taskFailureText(problem: MulticaTaskProblem): string {
  return problem.kind === 'cancelled' ? TASK_FAILURE_TEXT.unknown : TASK_FAILURE_TEXT[problem.kind]
}

/** 把 apiClient 的拒绝值（裸 detail 负载 + status）归一为结构化失败：优先 detail.code，其次按状态码兜底 */
export function taskFailure(error: unknown): MulticaTaskProblem {
  const source = (error ?? {}) as {
    status?: unknown
    detail?: unknown
    code?: unknown
    name?: unknown
    response?: { status?: unknown }
  }
  if (source.code === 'ERR_CANCELED' || source.name === 'CanceledError' || source.name === 'AbortError') {
    return { kind: 'cancelled', status: null, message: null }
  }
  const rawStatus = typeof source.status === 'number' ? source.status : source.response?.status
  const status = typeof rawStatus === 'number' ? rawStatus : null
  const detail = source.detail
  const record = detail && typeof detail === 'object' && !Array.isArray(detail)
    ? detail as { code?: unknown; message?: unknown }
    : null
  const code = typeof record?.code === 'string' ? record.code : null
  const serverMessage = typeof detail === 'string' && detail.trim()
    ? detail.trim()
    : typeof record?.message === 'string' && record.message.trim() ? record.message.trim() : null
  const problem = (kind: MulticaTaskFailure): MulticaTaskProblem => ({ kind, status, message: serverMessage })
  if (code && FAILURE_BY_CODE[code]) return problem(FAILURE_BY_CODE[code])
  if (status === null) return problem('network')
  if (status === 403) return problem('forbidden')
  if (status === 404) return problem('not-found')
  if (status === 409) return problem('conflict')
  if (status === 429) return problem('rate-limited')
  if (status === 502) return problem('upstream')
  if (status >= 500) return problem('server')
  if (status >= 400) return problem('invalid')
  return problem('unknown')
}

// ---------- 写入反馈：未明确知道结果时，不能把错误当成未写入 ----------

const WRITE_FAILURE_TEXT = {
  'issue-conflict': '任务已在 Multica 中更新。本次未更改状态，请核对最新任务后再操作。',
  'source-changed': '生效的 Multica 配置已变化，本次没有写入。',
  'source-changed-after-write': '请求发出后 Multica 配置已变化。请到原工作区核对结果，避免重复提交。',
  'preflight-failed': '未能在 Multica 核实任务，本次没有写入。请稍后再试。',
  forbidden: '当前角色或 Multica 凭据没有此次写入的权限。',
  'not-found': '任务不存在，或当前配置无权访问。',
  'rate-limited': '请求已被限流，本次没有写入。请稍后再试。',
  rejected: '此次操作未被接受，本次没有写入。',
  unknown: '无法确认 Multica 是否已保存。请先核对实际结果，避免重复提交。',
} as const

type TaskWriteFailureKind = keyof typeof WRITE_FAILURE_TEXT

const WRITE_FAILURE_BY_CODE: Readonly<Record<string, TaskWriteFailureKind>> = {
  MULTICA_TASK_ISSUE_CONFLICT: 'issue-conflict',
  MULTICA_TASK_SOURCE_CHANGED: 'source-changed',
  MULTICA_TASK_SOURCE_CHANGED_AFTER_WRITE: 'source-changed-after-write',
  MULTICA_TASKS_UNCONFIGURED: 'source-changed',
  MULTICA_TASK_UPSTREAM_ERROR: 'preflight-failed',
  MULTICA_TASK_WRITE_FORBIDDEN: 'forbidden',
  MULTICA_TASK_WRITE_REJECTED: 'rejected',
  MULTICA_TASK_WRITE_OUTCOME_UNKNOWN: 'unknown',
  MULTICA_TASK_NOT_FOUND: 'not-found',
  MULTICA_TASK_RATE_LIMIT: 'rate-limited',
}

export function taskWriteProblem(kind: TaskWriteFailureKind) {
  return { kind, text: WRITE_FAILURE_TEXT[kind] }
}

export function taskWriteFailure(error: unknown) {
  const code = (error as { detail?: { code?: unknown } } | undefined)?.detail?.code
  const { status } = taskFailure(error)
  const known = typeof code === 'string' && Object.hasOwn(WRITE_FAILURE_BY_CODE, code) ? WRITE_FAILURE_BY_CODE[code] : undefined
  const kind: TaskWriteFailureKind = known ?? (status === 401 || status === 403 ? 'forbidden'
    : status === 404 ? 'not-found'
      : status === 429 ? 'rate-limited'
        : status === 400 || status === 422 ? 'rejected' : 'unknown')
  return taskWriteProblem(kind)
}

export function isSavedTaskComment(value: MulticaTaskComment | null | undefined): value is MulticaTaskComment {
  return !!value && typeof value.id === 'string' && UUID_RE.test(value.id)
    && typeof value.content === 'string' && value.content.trim().length > 0
}

// ---------- 「在 Multica 打开」 ----------

/** 优先用后端下发的任务直达地址（仅接受无凭据的 http(s) 绝对地址）；没有时回退到生效
 *  profile 显式配置的 web_url。不从 API base_url 推测，也不走一键免登录票据。 */
export function resolveMulticaOpenUrl(
  detailWebUrl: string | null | undefined,
  profile: Pick<MulticaProfile, 'web_url' | 'kind'>,
): { url: string; target: 'issue' | 'workspace' } | null {
  const issue = trustedIssueUrl(detailWebUrl)
  if (issue) return { url: issue, target: 'issue' }
  const workspace = profile.kind === 'platform_default'
    ? resolveNativeWebUrl(profile.web_url)
    : resolveMulticaWebUrl(profile.web_url)
  return workspace ? { url: workspace, target: 'workspace' } : null
}

// ---------- 执行状态（与任务状态、负责人分开） ----------

export type TaskExecutionState = MulticaTaskExecutionStatus | 'none' | 'pending' | 'unknown'

const ACTIVE_EXECUTION_STATES = new Set<MulticaTaskExecutionStatus>([
  'running', 'dispatched', 'queued', 'waiting_local_directory', 'deferred',
])

export function taskExecutionIndex(snapshot: MulticaTaskExecutionSnapshot | undefined, pending = false) {
  const active = new Map<string, MulticaTaskExecutionStatus>()
  let complete = Array.isArray(snapshot?.items) && snapshot.complete === true
  for (const item of Array.isArray(snapshot?.items) ? snapshot.items : []) {
    if (typeof item?.issue_id !== 'string' || !UUID_RE.test(item.issue_id) || !ACTIVE_EXECUTION_STATES.has(item.status)) {
      complete = false
      continue
    }
    active.set(item.issue_id.toLowerCase(), item.status)
  }
  const missing = complete ? 'none' : pending ? 'pending' : 'unknown'
  return (issueId: string): TaskExecutionState => active.get(issueId.toLowerCase()) ?? missing
}

// ---------- 展示 ----------

export function taskStatusLabel(card: Pick<MulticaTaskCard, 'status' | 'status_name'>): string {
  return card.status_name?.trim() || (isMulticaTaskStatus(card.status) ? TASK_STATUS_LABEL[card.status] : card.status)
}

/** 负责人文案：有名字显示名字；已分配但姓名未能解析显示「已分配」（不与未分配混同）；未分配返回 null */
export function taskAssigneeText(card: Pick<MulticaTaskCard, 'assignee_name' | 'assignee_id'>): string | null {
  const name = card.assignee_name?.trim()
  if (name) return name
  return card.assignee_id?.trim() ? '已分配' : null
}

const ASSIGNEE_TYPE_LABEL: Readonly<Record<string, string>> = { squad: '小队', agent: '智能体', member: '成员' }

export function taskCardAssigneeText(card: Pick<MulticaTaskCard, 'assignee_id' | 'assignee_name' | 'assignee_type'>): string {
  const name = card.assignee_name?.trim()
  if (!name && !card.assignee_id?.trim()) return '未分配'
  const type = card.assignee_type?.trim() ?? ''
  const label = Object.hasOwn(ASSIGNEE_TYPE_LABEL, type) ? ASSIGNEE_TYPE_LABEL[type] : '负责人'
  return `${label}：${name || '已分配，名称不可用'}`
}

/** 项目文案：有名称显示名称；归属项目但名称未能解析时如实写「名称未知的项目」；无项目返回 null */
export function taskProjectText(card: Pick<MulticaTaskCard, 'project_name' | 'project_id'>): string | null {
  const name = card.project_name?.trim()
  if (name) return name
  return card.project_id?.trim() ? '名称未知的项目' : null
}

const PRIORITY_LABEL: Record<string, string> = {
  urgent: '紧急', high: '高', medium: '中', normal: '中', low: '低', none: '无',
  // 上游数值优先级：0 无 / 1 紧急 / 2 高 / 3 中 / 4 低
  '0': '无', '1': '紧急', '2': '高', '3': '中', '4': '低',
}
const PRIORITY_TONE: Record<string, 'danger' | 'warning'> = { urgent: 'danger', '1': 'danger', high: 'warning', '2': 'warning' }

/** 未知取值原样显示（不猜测）；没有优先级返回 null */
export function taskPriorityLabel(priority: string | null | undefined): string | null {
  const text = priority?.trim()
  if (!text) return null
  return PRIORITY_LABEL[text.toLowerCase()] ?? text
}

export function taskPriorityTone(priority: string | null | undefined): 'danger' | 'warning' | 'secondary' {
  return PRIORITY_TONE[priority?.trim().toLowerCase() ?? ''] ?? 'secondary'
}

const CLOSED_TASK_STATUSES: ReadonlySet<string> = new Set(['done', 'completed', 'canceled', 'cancelled'])

/** 截止日早于本地今天且任务未完成；due_date 取日期部分（纯日期或 ISO 时间前缀） */
export function isTaskOverdue(dueDate: string | null | undefined, status: string | null | undefined, now: Date = new Date()): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dueDate?.trim() ?? '')
  if (!match || CLOSED_TASK_STATUSES.has(status ?? '')) return false
  const due = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  if (Number.isNaN(due.getTime())) return false
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return due.getTime() < today.getTime()
}

/** 纯日期（YYYY-MM-DD）原样展示；带时间的值返回 null，由调用方走全站 formatDateTime */
export function taskDateOnly(value: string | null | undefined): string | null {
  const text = value?.trim() ?? ''
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null
}
