// 悬浮 AI 助手的纯逻辑：会话挑选、SSE 流事件归约、思考链视图模型、错误文案提取。
// 本模块被单元测试在 Node --experimental-strip-types 下直接执行，
// 运行时 import 只允许同为纯逻辑的兄弟模块（相对路径，@ 别名不可解析），
// 禁止引入任何运行时依赖。

import { parsePendingConfirmation } from '../ontologyConfirmationModel.ts'
import type { PendingToolConfirmation } from '../ontologyConfirmationModel'
import type { MemoryRuntimeState, MemoryStatus, StreamEvent, SuperMessage, ToolStep } from '../../api/superAssistant'

export type PendingConfirmation = PendingToolConfirmation

/**
 * 会话初始选中：优先 URL/调用方指定的会话（须存在于列表中），否则取最新一条。
 * 超级助手页面（?conversation= 参数）与悬浮窗共用同一套挑选语义。
 */
export function pickInitialConversationId(
  conversations: ReadonlyArray<{ id: string }>,
  requestedId?: string | null,
): string | null {
  if (requestedId && conversations.some(item => item.id === requestedId)) return requestedId
  return conversations[0]?.id ?? null
}

/** 提取接口/流式错误的可读文案。apiClient 拦截器会把后端响应体（{detail}）直接作为拒绝值。 */
export function errorMessage(error: unknown, fallback = '操作失败'): string {
  const detail = (error as { detail?: unknown } | null)?.detail
  if (typeof detail === 'string' && detail) return detail
  if (detail && typeof detail === 'object') {
    const message = (detail as { message?: unknown }).message
    if (typeof message === 'string' && message) return message
  }
  const message = (error as { message?: unknown } | null)?.message
  return typeof message === 'string' && message ? message : fallback
}

/** 后端 menu_guard 的无权限拒绝（403 + detail.code = MENU_ACCESS_DENIED）。 */
export function isMenuAccessDenied(error: unknown): boolean {
  const detail = (error as { detail?: unknown } | null)?.detail
  return Boolean(
    detail
    && typeof detail === 'object'
    && (detail as { code?: unknown }).code === 'MENU_ACCESS_DENIED',
  )
}

export interface StreamReduceResult {
  message: SuperMessage
  /** tool_confirmation_required 事件给出的待确认卡片信息 */
  pendingConfirmation?: PendingConfirmation
  /** tool_result 事件给出应解除待确认卡片的 toolRunId */
  clearPendingFor?: string
  /** error 事件的可读文案（供全局提示使用） */
  errorText?: string
}

/**
 * 聊天流内 memory_status 事件的轻量快照（主聊天与悬浮助手共用展示形态）。
 * 与 GET /memory/status 同形，但轮询/SSE 未必携带全部字段，计数允许为 null。
 * 记忆状态是用户级运行时状态：与消息本体、工具步骤、生成终态完全独立，
 * 记忆故障绝不作为聊天 error 呈现。
 */
export interface MemoryStatusSnapshot {
  state: MemoryRuntimeState
  message: string | null
  pendingCount: number | null
  failedCount: number | null
  lastSyncedAt: string | null
}

const MEMORY_RUNTIME_STATES: readonly MemoryRuntimeState[] = [
  'ready', 'unconfigured', 'unavailable', 'syncing', 'error',
]

/** 解析 SSE memory_status 事件载荷；state 缺失/非法时返回 null（事件整体忽略） */
export function parseMemoryStatusEvent(data: Record<string, any> | undefined): MemoryStatusSnapshot | null {
  const payload = data ?? {}
  const state = payload.state
  if (typeof state !== 'string' || !MEMORY_RUNTIME_STATES.includes(state as MemoryRuntimeState)) return null
  return {
    state: state as MemoryRuntimeState,
    message: typeof payload.message === 'string' && payload.message ? payload.message : null,
    pendingCount: typeof payload.pending_count === 'number' ? payload.pending_count : null,
    failedCount: typeof payload.failed_count === 'number' ? payload.failed_count : null,
    lastSyncedAt: typeof payload.last_synced_at === 'string' ? payload.last_synced_at : null,
  }
}

/** GET /memory/status 响应转聊天区快照（面板轮询与 SSE 同源展示） */
export function memoryStatusSnapshot(status: MemoryStatus): MemoryStatusSnapshot {
  return {
    state: status.state,
    message: status.message,
    pendingCount: typeof status.pending_count === 'number' ? status.pending_count : null,
    failedCount: typeof status.failed_count === 'number' ? status.failed_count : null,
    lastSyncedAt: status.last_synced_at ?? null,
  }
}

export type MemoryStatusTone = 'ok' | 'busy' | 'idle' | 'warn'

/** 记忆运行时状态的展示文案与色调（所有状态都可见，unconfigured 也给轻量提示） */
export function memoryStatusPresentation(state: MemoryRuntimeState): { label: string; tone: MemoryStatusTone } {
  // ready 只说明记忆链路可用：可能还没有任何已同步的来源，不能说「已同步」
  if (state === 'ready') return { label: '记忆可用', tone: 'ok' }
  if (state === 'syncing') return { label: '记忆同步中…', tone: 'busy' }
  if (state === 'unconfigured') return { label: '记忆未配置', tone: 'idle' }
  if (state === 'unavailable') return { label: '记忆服务不可用', tone: 'warn' }
  return { label: '记忆同步失败', tone: 'warn' }
}

/**
 * 把单个 SSE 事件归约到乐观插入的助手消息上。
 * 语义与 SuperAssistantPage 的内联处理保持一致，修改时需两侧同步验证。
 * thinking / done 事件不改变消息本体（thinkingRound 由调用方单独维护），返回原引用。
 */
export function reduceStreamEvent(message: SuperMessage, event: StreamEvent): StreamReduceResult {
  const { event: name, data } = event
  if (name === 'text_delta') {
    return { message: { ...message, content: message.content + String(data.delta || '') } }
  }
  if (name === 'tool_start') {
    const step: ToolStep = { toolName: data.toolName, status: 'running', arguments: data.arguments }
    return { message: { ...message, steps: [...message.steps, step] } }
  }
  if (name === 'tool_confirmation_required') {
    const steps = message.steps.map((step, index) => (
      index === message.steps.length - 1 ? { ...step, status: 'awaiting_confirmation' } : step
    ))
    return {
      message: { ...message, steps },
      pendingConfirmation: parsePendingConfirmation(data),
    }
  }
  if (name === 'tool_result') {
    const steps = message.steps.map((step, index) => (
      index === message.steps.length - 1
        ? { ...step, status: String(data.status || step.status), preview: data.preview }
        : step
    ))
    return { message: { ...message, steps }, clearPendingFor: String(data.toolRunId ?? '') }
  }
  if (name === 'message_end') {
    return {
      message: {
        ...message,
        content: data.message?.content || message.content,
        steps: data.message?.steps || message.steps,
        token_usage: data.message?.tokenUsage || {},
        status: 'complete',
      },
    }
  }
  if (name === 'cancelled') {
    return { message: { ...message, status: 'cancelled' } }
  }
  if (name === 'error') {
    const text = typeof data.message === 'string' && data.message ? data.message : '生成失败'
    return { message: { ...message, content: text, status: 'error' }, errorText: text }
  }
  return { message }
}

/** 思考链节点的展示状态（与 @ant-design/x ThoughtChainItemType.status 对齐）。 */
export type ChainStepStatus = 'loading' | 'success' | 'error' | 'abort'

export interface ChainStepView {
  key: string
  title: string
  status: ChainStepStatus
  /** 工具结果摘要（截断后由后端给出，≤800 字符） */
  previewText?: string
  /** 工具入参的 JSON 文本，可折叠展示 */
  argumentsText?: string
}

export function mapToolStepStatus(status: string): ChainStepStatus {
  if (status === 'success') return 'success'
  if (status === 'running' || status === 'awaiting_confirmation') return 'loading'
  if (status === 'cancelled') return 'abort'
  return 'error'
}

/**
 * 悬浮球/面板的锚定与层级策略。平台自身占用右下角固定位的页面需要避让：
 * - 本体图谱编辑器（/ontologies/:id/graph）：全屏覆盖层 z-[9999] + FloatingMenu 悬浮菜单，
 *   需要同时“抬层级”（压过覆盖层）和“上移”（让开菜单按钮）→ overlay
 * - 同步任务（/data/pipelines/sync-tasks）：长表滚到底部时底部分页条位于右下角 → lifted
 * - 事件登记（/events）：移动端右下角新建 FAB（仅小屏）→ liftedMobileOnly
 * - 场景助手（/scenes/modeling）：edge-to-edge 双卡布局，右卡对话输入区贴到视口
 *   右下角，「发送」按钮正处悬浮球默认位 → aboveComposer（整体抬到输入区上方）
 * 其余页面保持 z-40：高于普通页面内容，但让抽屉/模态（z-50+）与 toast（z-500）正常覆盖，
 * 避免悬浮球遮挡它们的右下角控件。新增页面若在右下角放置固定控件导致点击被遮挡，在此登记。
 */
export type WidgetAnchor = 'default' | 'overlay' | 'lifted' | 'liftedMobileOnly' | 'aboveComposer'

export function widgetAnchor(pathname: string): WidgetAnchor {
  if (pathname === '/events' || pathname.startsWith('/events/')) return 'liftedMobileOnly'
  if (/^\/ontologies\/[^/]+\/graph$/.test(pathname)) return 'overlay'
  if (pathname === '/data/pipelines/sync-tasks' || pathname.startsWith('/data/pipelines/sync-tasks/')) return 'lifted'
  if (pathname === '/scenes/modeling') return 'aboveComposer'
  return 'default'
}

/**
 * 没有浏览器本地位置时，悬浮球贴右缘，只按页面改 bottom。
 * 用户拖动后的坐标见 WIDGET_POSITION_STORAGE_KEY，会盖过这里的 bottom/right，
 * 但不盖过 WIDGET_Z（图谱页仍要压过全屏层）。
 * Tailwind 扫描需要字面量类名。
 */
export const WIDGET_FAB_BOTTOM: Record<WidgetAnchor, string> = {
  default: 'bottom-5',
  overlay: 'bottom-20',
  lifted: 'bottom-20',
  liftedMobileOnly: 'bottom-20 md:bottom-5',
  // 输入栏已对齐本体助手页（单行胶囊，高 ≈67px）+ 卡片间距 4px ≈ 4.5rem
  aboveComposer: 'bottom-[4.75rem]',
}

/** 悬浮球/面板层级（见 widgetAnchor 注释）。面板是球的绝对定位子节点，跟着球走，不再单独写 bottom。 */
export const WIDGET_Z: Record<WidgetAnchor, string> = {
  default: 'z-40',
  overlay: 'z-[10000]',
  lifted: 'z-40',
  liftedMobileOnly: 'z-40',
  aboveComposer: 'z-40',
}

/** 悬浮球位置只存在本机，不入库。换浏览器或清站点数据后回到默认锚点。 */
export const WIDGET_POSITION_STORAGE_KEY = 'ob:assistant-widget-position:v1'
export const WIDGET_FAB_SIZE = 48
export const WIDGET_DRAG_THRESHOLD_PX = 4

export interface WidgetViewportPoint {
  left: number
  top: number
}

export interface WidgetFabRect {
  left: number
  top: number
  width: number
  height: number
}

export function parseWidgetPosition(raw: string | null): WidgetViewportPoint | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as { left?: unknown; top?: unknown }
    if (typeof value?.left !== 'number' || typeof value?.top !== 'number') return null
    if (!Number.isFinite(value.left) || !Number.isFinite(value.top)) return null
    return { left: value.left, top: value.top }
  } catch {
    return null
  }
}

/** 把球的左上角限制在视口内，避免拖出屏幕或换一台更小的窗口后找不到。 */
export function clampWidgetPosition(
  point: WidgetViewportPoint,
  viewport: { width: number; height: number },
  fabSize = WIDGET_FAB_SIZE,
): WidgetViewportPoint {
  const maxLeft = Math.max(0, viewport.width - fabSize)
  const maxTop = Math.max(0, viewport.height - fabSize)
  return {
    left: Math.min(maxLeft, Math.max(0, point.left)),
    top: Math.min(maxTop, Math.max(0, point.top)),
  }
}

/**
 * 面板贴着球展开，并翻到视口里面。
 * align=right：面板右缘对齐球的右缘（默认右下角的历史行为）。
 * align=left：球靠近左缘时改为向右展开。
 */
export function widgetPanelPlacement(
  fab: WidgetFabRect,
  viewport: { width: number; height: number },
  panel: { width: number; height: number },
  gap = 8,
): { vertical: 'above' | 'below'; align: 'left' | 'right' } {
  const spaceAbove = fab.top
  const spaceBelow = viewport.height - (fab.top + fab.height)
  const need = panel.height + gap
  const vertical: 'above' | 'below' = spaceAbove >= need || spaceAbove >= spaceBelow ? 'above' : 'below'
  const fitsAlignRight = fab.left + fab.width >= panel.width
  const fitsAlignLeft = fab.left + panel.width <= viewport.width
  const align: 'left' | 'right' = fitsAlignRight || !fitsAlignLeft ? 'right' : 'left'
  return { vertical, align }
}

/**
 * 页面可见范围配置（系统设置 → 超级助手）使用的导航节点结构。
 * 与 config/navigation 的 PlatformNavItem 结构对齐，仅取判定所需字段；
 * 本模块保持零运行时依赖，不能 import navigation.ts（它会加载 lucide 等运行时模块），
 * 由调用方把 PLATFORM_NAV_ITEMS 传入。
 */
export interface WidgetNavNode {
  key: string
  to: string
  subItems?: readonly WidgetNavNode[]
}

/**
 * 解析路径命中的导航菜单键：取 `to` 与路径匹配（精确或 to + '/' 前缀）的最深节点，
 * 使 /data/pipelines/sync-tasks 命中 data.sync_tasks 而非 data.pipelines，
 * /ontologies/:id/graph 等详情页归属其所属的叶子菜单（ontologies）。
 * 一级目录的 to（如 /data）是重定向页，天然在最深匹配中输给子节点。
 * 未命中任何节点返回 null。
 */
export function widgetNavLeafKey(pathname: string, items: readonly WidgetNavNode[]): string | null {
  let bestKey: string | null = null
  let bestLength = -1
  const visit = (nodes: readonly WidgetNavNode[]) => {
    for (const node of nodes) {
      const matched = pathname === node.to || pathname.startsWith(node.to + '/')
      if (matched && node.to.length > bestLength) {
        bestKey = node.key
        bestLength = node.to.length
      }
      if (node.subItems) visit(node.subItems)
    }
  }
  visit(items)
  return bestKey
}

/**
 * 悬浮助手在指定路径是否可见：命中导航目录的按隐藏名单判定；
 * 未命中导航目录的路径（/inbox、/overview、公开分享页等）不在可配置范围内，
 * 保持功能上线前行为——始终可见。
 */
export function widgetVisibleOnPath(
  pathname: string,
  items: readonly WidgetNavNode[],
  hiddenMenuKeys: ReadonlySet<string>,
): boolean {
  const key = widgetNavLeafKey(pathname, items)
  if (!key) return true
  return !hiddenMenuKeys.has(key)
}

/**
 * 把一条助手消息的工具步骤映射为 ThoughtChain 视图项。
 * 流式进行中、尚无可见正文且没有正在执行/等待确认的工具时，
 * 末尾追加“正在思考”占位项（消费后端已发出但页面此前未使用的 thinking 事件轮次）。
 */
export function buildChainSteps(
  steps: readonly ToolStep[],
  opts: { streaming?: boolean; thinkingRound?: number | null; hasContent?: boolean },
): ChainStepView[] {
  const items: ChainStepView[] = steps.map((step, index) => ({
    key: `tool-${index}`,
    title: step.toolName || `工具调用 ${index + 1}`,
    status: mapToolStepStatus(step.status),
    previewText: step.preview || undefined,
    argumentsText: step.arguments && Object.keys(step.arguments).length
      ? JSON.stringify(step.arguments, null, 2)
      : undefined,
  }))
  const anyActive = steps.some(step => step.status === 'running' || step.status === 'awaiting_confirmation')
  if (opts.streaming && !anyActive && !opts.hasContent) {
    items.push({
      key: 'thinking',
      title: opts.thinkingRound ? `正在思考（第 ${opts.thinkingRound} 轮推理）` : '正在思考…',
      status: 'loading',
    })
  }
  return items
}
