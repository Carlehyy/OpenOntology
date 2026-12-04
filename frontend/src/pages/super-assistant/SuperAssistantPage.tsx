import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ElementRef } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { Sender } from '@ant-design/x'
import { ConfigProvider, theme as antdTheme } from 'antd'
import {
  ArrowDown, Brain, Check, Clock, Cpu, Layers3, List, ListChecks, Loader2, Megaphone, Menu, Mic, Monitor, MoreHorizontal, Network, Paperclip, Pencil, Plug,
  ScrollText, Send, Settings2, Square, SquareKanban, X, Zap,
} from 'lucide-react'

import { modelApi, ontologyApi } from '@/api/ontologies'
import {
  BUILTIN_ENGINE_KEY,
  DSH_ENGINE_KEY,
  conversationExecutionEngine,
  superAssistantApi,
  superAssistantBrowserApi,
  type AssistantTool,
  type ExecutionEngine,
  type KaneoIntegration,
  type KernelRunStatus,
  type MulticaConfig,
  type SuperConversation,
  type SuperConversationFile,
  type SuperMcpServer,
  type SuperMessage,
  type SuperSkill,
  type ToolStep,
  type WeKnoraIntegration,
} from '@/api/superAssistant'
import { matchSlashCommands, slashCommandToken } from '@/lib/slashCommands'
import { insertAtCursor, shouldHoldInsertion } from '@/lib/voice/insertion'
import { voiceCaptureSupported } from '@/lib/voice/recorder'
import { useVoicePreferencesStore } from '@/stores/voicePreferencesStore'
import { useVoiceDictation } from './useVoiceDictation'
import { useQuickInputs } from './useQuickInputs'
import VoiceRecordingBar from './components/VoiceRecordingBar'
import QuickInputMenu from './components/QuickInputMenu'
import QuickInputsDialog from './components/QuickInputsDialog'
import ConversationSummaryDialog from './components/ConversationSummaryDialog'
import RuleRoutingDialog from './components/RuleRoutingDialog'
import { ruleRoutingLocation, sameRuleRoutingLocation, writeRuleRoutingLocation, type GuardRoutingNavigation, type RuleRoutingLocation } from './ruleRoutingLocation'
import {
  MULTICA_TASKS_QUERY_KEY, TASKS_BOARD_LOCATION, multicaTasksLocation, sameMulticaTasksLocation,
  writeMulticaTasksLocation, type MulticaTasksLocation,
} from './multicaTaskModel'
import DecisionItemsDialog from './components/DecisionItemsDialog'
import type { AutoLoopRuleCreate } from '@/api/autoloop'
import { createDecisionSession } from './components/autoloopLogic'
import { PendingDecisionCard } from './components/PendingDecisionCard'
import { noteDecisionDialogState } from './decisionAlerts'
import { createSummaryScheduler } from './summaryScheduler'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Dialog, DialogTrigger } from '@/components/ui/dialog'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu'
import CapabilityMapDialog from './components/CapabilityMapDialog'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { toast } from 'sonner'
import {
  parseMemoryStatusEvent,
  pickInitialConversationId,
  type MemoryStatusSnapshot,
} from '@/components/assistant-widget/logic'
import { MemoryStatusNotice } from '@/components/assistant-widget/MemoryStatusNotice'
import { parsePendingConfirmation } from '@/components/ontologyConfirmationModel'
import { hasMenuAccess } from '@/config/navigation'
import { useAuthStore } from '@/stores/authStore'
import { useThemeStore } from '@/stores/themeStore'
import ConfigurationPanel, { DEFAULT_CONFIG_PANEL_WIDTH, errorText } from './components/AssistantConfiguration'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import GlobalSearchPalette from './components/GlobalSearchPalette'
import BrowserModal, { type BrowserDisplayMode } from '@/components/browser-collaboration/BrowserCollaboration'
import NotificationsDialog from './components/NotificationsDialog'
import ScheduledTasksDialog from './components/ScheduledTasksDialog'
import TaskInstancesDialog from './components/TaskInstancesDialog'
import IntegrationsDialog from './components/IntegrationsDialog'
import MulticaTasksDialog from './components/MulticaTasksDialog'
import WorkbenchSidebar from './components/WorkbenchSidebar'
import KernelRunTaskCard from './components/KernelRunTaskCard'
import KernelRunList from './components/KernelRunList'
import {
  ChatMessage, ConfirmationCard, ContextUsage,
  type PendingConfirmation,
} from './components/AssistantConversation'
import {
  appendToolStart, enqueueMessage, mergeServerMessages, patchToolStep,
  sameConversationList, sameMessageList, shiftQueue,
} from './components/chatTranscript'
import { TurnRail } from './components/TurnRail'
import { deriveTurnRailItems, type TurnRailItem } from './components/turnRailModel'
import { readCachedConversations, writeCachedConversations } from './conversationCache'
import { readCachedDrafts, writeCachedDrafts } from './draftCache'
import { buildConversationExportFilename } from './exportFilename'
import { resolveWeKnoraEntryUrl, resolveWeKnoraWebUrl } from './weknoraUrl'
import { resolveNativeWebUrl } from './webEntryUrl'
import type { ModelConfig, OntologyListItem } from '@/types/ontology'
import TicketFormModal from '@/components/tickets/TicketFormModal'
import ConversationRenameDialog from './components/ConversationRenameDialog'
import { projectionFromSnapshot, reduceKernelRunEvent, type KernelRunProjection } from './components/kernelRunReducer'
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
  type DshOverlayMeta,
} from './dshConversation'
import type { AssistantConfigTab } from './components/AssistantConfiguration'

const ATTACH_ACCEPT = '.csv,.xlsx,.xls,.json,.xml,.pdf,.docx,.doc,.pptx,.ppt,.md,.txt'

/** 多端完成级同步的轮询周期：同一会话在其它浏览器/设备打开时，
 *  生成占位与新消息最晚在该周期内对齐到本端 */
const SYNC_POLL_INTERVAL_MS = 2000

/** 输入草稿防抖落盘周期：输入停顿该时长后写 localStorage，避免每击键写盘 */
const DRAFT_PERSIST_DEBOUNCE_MS = 500

/** 未落地新会话视图（selectedId 为 null）的草稿槽键 */
const NEW_DRAFT_KEY = '__new__'

/** 模型下拉底部「管理模型」项的哨兵值：不落库、不切换会话模型，仅触发跳转 */
const MANAGE_MODELS_VALUE = '__manage_models__'

/** 进行中的流式回复按会话隔离的运行时缓冲：切走再切回时，已生成内容经缓冲续看 */
interface StreamBuffer {
  messageId: string
  content: string
  steps: ToolStep[]
  status: SuperMessage['status']
  tokenUsage: Record<string, number>
  thinkingRound: number | null
}

/** DSH 活跃 Run 的订阅控制器：一会话最多一个；换会话/刷新后按 run_id 重入续订。
 *  事件投影复用 kernel.v1 reducer（assistant.delta 按 seq/text_offset 去重累加）。 */
interface DshRunController {
  runId: string
  conversationId: string
  createdAt: string
  abort: AbortController
  projection: KernelRunProjection
  lastEventId?: string
  disposed: boolean
}

/** super_assistant 是「对话首选」偏好标记而非后台用途；仅带它的配置仍面向用户可选 */
const SUPER_ASSISTANT_PREFERENCE_TAG = 'super_assistant'

/** 会话模型下拉只保留面向用户的对话模型：带后台用途 usage_tags
 *  （如 VLM 提取等）的启用配置排除在外；
 *  默认模型豁免——被排除后一个不剩时调用处回退全集 */
function isConversationSelectableModel(model: ModelConfig) {
  if (model.is_default) return true
  const raw = model.options?.usage_tags
  const tags = Array.isArray(raw) ? raw.map(tag => String(tag)) : []
  return tags.every(tag => tag === SUPER_ASSISTANT_PREFERENCE_TAG)
}

function formatFileSize(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

/** 弹窗关闭后的焦点回归（规则路由/任务中心共用）：同页交接后还有其它弹层打开时不抢焦点；
 *  优先回到打开它的入口，窄屏入口位于已收起的抽屉时改落顶栏导航按钮，否则落桌面端对应入口 */
function focusDialogOpener(opener: HTMLElement | null, desktopEntry: string) {
  if (document.querySelector('[role="dialog"][data-state="open"]')) return
  const narrow = window.matchMedia('(max-width: 767px)').matches
  if (opener?.isConnected && opener !== document.body && !(narrow && opener.closest('aside'))) opener.focus()
  else document.querySelector<HTMLElement>(narrow ? '[aria-label="打开工作台导航"]' : desktopEntry)?.focus()
}

export default function SuperAssistantPage() {
  const dark = useThemeStore(state => state.theme === 'dark')
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const user = useAuthStore(state => state.user)
  const { key: navigationKey } = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  // ?conversation= 双向绑定：悬浮窗跳转可携带（初次加载优先选中，参数变化继续跟随）；
  // 页内选中的会话也回写参数，地址栏始终标识当前会话，复制到其它浏览器可直达
  const initialRequestedIdRef = useRef(searchParams.get('conversation'))
  const requestedConversationId = searchParams.get('conversation')
  const kernelRunId = searchParams.get('run')
  const scheduleId = searchParams.get('schedule')
  const scheduleRunId = searchParams.get('scheduleRun')
  const [scheduledOpen, setScheduledOpen] = useState(Boolean(scheduleId))
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [taskInstancesOpen, setTaskInstancesOpen] = useState(false)
  const [taskInstanceId, setTaskInstanceId] = useState<string | null>(null)
  // 能力拓展入口（聊天区域右键菜单）打开的常开弹层；保存后刷新 multica 配置
  const [integrationsOpen, setIntegrationsOpen] = useState(false)
  // 刷新后侧栏「近期会话」先用上次快照秒开（stale-while-revalidate）：
  // 网络返回与 2s 轮询立即纠正为最新；无快照/损坏快照回退空列表，行为同旧版。
  // 快照按 user.id 隔离，见 conversationCache.ts。
  const [conversations, setConversations] = useState<SuperConversation[]>(
    () => readCachedConversations(user?.id) ?? [],
  )
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // 未落地新会话视图（selectedId 为 null）待生效的模型选择：会话尚未落库，
  // 无 PATCH 可发，暂存到懒建/首发时刻随请求携带；切回已落地会话即失效
  const [pendingModelId, setPendingModelId] = useState<string | null>(null)
  // 执行引擎目录（GET execution-engines）：加载失败静默降级为仅 builtin，
  // 与 DSH 未启用的部署同表现；引擎仅在新建会话时选择，落地后只读展示
  const [engines, setEngines] = useState<ExecutionEngine[]>([])
  // 目录请求是否已收口（成功或失败）：DSH 会话模型下拉区分「加载中」与「不可用」
  const [enginesLoaded, setEnginesLoaded] = useState(false)
  // 未落地新会话视图待生效的引擎与绑定本体：随懒建请求携带
  const [pendingEngine, setPendingEngine] = useState<string>(BUILTIN_ENGINE_KEY)
  const [pendingOntologyId, setPendingOntologyId] = useState<string | null>(null)
  // 可访问本体目录（DSH 绑定选择与既有 DSH 会话的徽标名称展示共用）
  const [ontologies, setOntologies] = useState<OntologyListItem[]>([])
  const [ontologiesLoading, setOntologiesLoading] = useState(false)
  const [ontologiesFailed, setOntologiesFailed] = useState(false)
  const [messages, setMessages] = useState<SuperMessage[]>([])
  const [models, setModels] = useState<ModelConfig[]>([])
  // 原始启用 LLM 集合（未做 usage-tags 过滤/全集回退）：DSH 会话模型下拉
  // 按引擎目录的 compatible_model_config_ids 从这里过滤；builtin 用上面的 models
  const [rawLlmModels, setRawLlmModels] = useState<ModelConfig[]>([])
  const [skills, setSkills] = useState<SuperSkill[]>([])
  const [servers, setServers] = useState<SuperMcpServer[]>([])
  const [tools, setTools] = useState<AssistantTool[]>([])
  const [multicaConfig, setMulticaConfig] = useState<MulticaConfig | null>(null)
  // 输入草稿按会话缓存并跨刷新持久化：首渲染同步水合 localStorage 中本用户的
  // 草稿槽（useState 惰性初始化仅执行一次）；未落地新会话视图的 '__new__'
  // 草稿直接作为初始输入，刷新后停在空会话视图时也能恢复（选中具体会话的
  // 恢复由下方切换 effect 承担）。详见 draftCache.ts。
  const [persistedDrafts] = useState(() => readCachedDrafts(user?.id))
  const draftsRef = useRef(persistedDrafts)
  const [input, setInput] = useState(() => persistedDrafts.get(NEW_DRAFT_KEY) ?? '')
  // 流式生成按会话隔离：只有「当前选中会话正在生成」时，输入区才表现为发送中
  const [streamingIds, setStreamingIds] = useState<ReadonlySet<string>>(new Set())
  const [stopping, setStopping] = useState(false)
  const [pendingByConv, setPendingByConv] = useState<Record<string, PendingConfirmation>>({})
  // 本端已提交决定的 toolRun：防止恢复 GET 的迟到响应把用户刚拒绝/批准的卡复活
  const decidedToolRunsRef = useRef(new Set<string>())
  // 审批请求进行中的动作：仅被点击的按钮转圈，两个按钮在请求期间都禁用防重复提交
  const [pendingDecision, setPendingDecision] = useState<'approve' | 'deny' | null>(null)
  const [queuedByConv, setQueuedByConv] = useState<Record<string, string[]>>({})
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [showMessageHistory, setShowMessageHistory] = useState(false)
  // 快捷输入：小卡片（Popover）与设置弹窗互斥打开——从卡片跳设置时先收卡片
  const [quickInputOpen, setQuickInputOpen] = useState(false)
  const [quickInputsSettingsOpen, setQuickInputsSettingsOpen] = useState(false)
  // 会话纪要：聊天区域右键菜单入口的弹窗 + 自动生成落定计数（+1 时若弹窗打开则刷新展示）
  const [summaryOpen, setSummaryOpen] = useState(false)
  const [summaryRefreshKey, setSummaryRefreshKey] = useState(0)
  // 用户级 Hindsight 记忆运行时状态（SSE memory_status 事件更新）：与消息生成、
  // 工具步骤完全独立，记忆故障不作为聊天 error 呈现，仅以独立状态条可见
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatusSnapshot | null>(null)
  const canUseAutoLoop = hasMenuAccess(user, 'super_assistant')
  const decisionId = searchParams.get('decision')
  const decisionRequested = canUseAutoLoop && Boolean(decisionId || searchParams.get('decisions'))
  const requestedRoutingView = canUseAutoLoop && !decisionRequested ? ruleRoutingLocation(searchParams) : null
  const [routingView, setRoutingView] = useState(requestedRoutingView)
  const routingNavigationPending = !!routingView && !sameRuleRoutingLocation(routingView, requestedRoutingView)
  const routingNavigationGuard = useRef<GuardRoutingNavigation | null>(null)
  const routingOpener = useRef<HTMLElement | null>(null)
  // 任务中心（只读 Multica 看板）与规则路由/决策事项同属地址栏驱动的互斥弹层：同一时刻只开一个
  // （地址栏同时带有规则路由/决策参数时它们优先）；脏规则草稿下改走任务中心深链同样要经过放弃确认
  const requestedTasksView = canUseAutoLoop && !requestedRoutingView && !decisionRequested ? multicaTasksLocation(searchParams) : null
  const [tasksView, setTasksView] = useState(requestedTasksView)
  const tasksOpener = useRef<HTMLElement | null>(null)
  const [decisionsOpen, setDecisionsOpen] = useState(decisionRequested)
  const [ruleDraft, setRuleDraft] = useState<{ owner: string | undefined; value: AutoLoopRuleCreate } | null>(null)
  const [decisionSession, setDecisionSession] = useState(createDecisionSession)
  useEffect(() => { setDecisionSession(createDecisionSession()) }, [user?.id])
  const decisionDialogActive = Boolean(canUseAutoLoop && decisionsOpen)
  useEffect(() => {
    noteDecisionDialogState(decisionDialogActive)
    return () => noteDecisionDialogState(false)
  }, [decisionDialogActive])
  const syncAutoLoopLocation = useEffectEvent(() => {
    const adopt = () => {
      if (!sameRuleRoutingLocation(routingView, requestedRoutingView)) setRoutingView(requestedRoutingView)
      if (!requestedRoutingView) setRuleDraft(null)
      setDecisionsOpen(decisionRequested)
      if (!sameMulticaTasksLocation(tasksView, requestedTasksView)) setTasksView(requestedTasksView)
      if (requestedRoutingView || decisionRequested || requestedTasksView) setScheduledOpen(false)
      else if (scheduleId) setScheduledOpen(true)
    }
    // Keep the current dialog mounted while a same-page link asks to leave a draft.
    if (canUseAutoLoop && routingView && routingNavigationPending && routingNavigationGuard.current) {
      routingNavigationGuard.current(adopt, () => setSearchParams(previous => {
        // 留在规则路由：地址栏还原为当前规则路由位置，提醒落点（决策/任务中心）参数不残留——
        // 否则 adopt 会把任务中心叠在规则路由之上
        const next = writeRuleRoutingLocation(previous, routingView)
        next.delete('decision'); next.delete('decisions')
        return writeMulticaTasksLocation(next, null)
      }, { replace: true }))
    } else adopt()
  })
  useEffect(() => { syncAutoLoopLocation() }, [searchParams, navigationKey, canUseAutoLoop])

  function openRoutingView(view: RuleRoutingLocation) {
    if (!canUseAutoLoop) return
    if (!routingView && document.activeElement instanceof HTMLElement) routingOpener.current = document.activeElement
    setRoutingView(view); setDecisionsOpen(false); setScheduledOpen(false)
    setSearchParams(previous => {
      const next = writeRuleRoutingLocation(previous, view)
      next.delete('decision'); next.delete('decisions')
      return writeMulticaTasksLocation(next, null)
    }, { replace: true })
  }
  function closeRoutingView() {
    setRoutingView(null); setRuleDraft(null)
    setSearchParams(previous => {
      const next = writeRuleRoutingLocation(previous, null)
      next.delete('schedule'); next.delete('scheduleRun')
      return writeMulticaTasksLocation(next, null)
    }, { replace: true })
  }
  const openDecisionItems = (id?: string) => {
    if (!canUseAutoLoop) return
    setRoutingView(null); setRuleDraft(null); setDecisionsOpen(true)
    setSearchParams(previous => {
      const next = writeRuleRoutingLocation(previous, null)
      next.delete('decision'); next.delete('decisions'); next.delete('schedule'); next.delete('scheduleRun')
      if (id) next.set('decision', id)
      else next.set('decisions', '1')
      return writeMulticaTasksLocation(next, null)
    }, { replace: true })
  }
  // 任务中心：位置写入地址栏（与其余查询参数并存，关闭时整组清除，不新增历史记录）；
  // 看板/详情切换只经此函数——规则路由若带脏草稿，由上方同步 effect 走放弃确认
  const openTasksView = (location: MulticaTasksLocation = TASKS_BOARD_LOCATION) => {
    if (!canUseAutoLoop) return
    if (!tasksView && document.activeElement instanceof HTMLElement) tasksOpener.current = document.activeElement
    setScheduledOpen(false)
    setSearchParams(previous => {
      const next = writeMulticaTasksLocation(previous, location)
      next.delete('ruleRouting'); next.delete('ruleRoutingTab'); next.delete('autoloopEvent')
      next.delete('decision'); next.delete('decisions')
      return next
    }, { replace: true })
  }
  const closeTasksView = () => {
    setSearchParams(previous => writeMulticaTasksLocation(previous, null), { replace: true })
  }
  const openAutoLoopEvent = (id: string) => openRoutingView({ tab: 'events', eventId: id, scheduledTaskId: scheduleId, scheduledRunId: scheduleRunId })
  const fillRuleDraft = (value: AutoLoopRuleCreate) => {
    if (!canUseAutoLoop) return
    setRuleDraft({ owner: user?.id, value })
    openRoutingView({ tab: 'rules', eventId: null, scheduledTaskId: null, scheduledRunId: null })
  }
  // 知识库（WeKnora）：页面加载只读后端返回的原生 Web URL；入口不依赖 state、
  // 知识库或模型可用性，也不代表知识检索已就绪。聊天区右键菜单「领域知识」点击走
  // 一键免登录（后端签发一次性票据，网关中继在 WeKnora origin 完成登录）。
  const [weknora, setWeknora] = useState<WeKnoraIntegration | null>(null)
  const [weknoraLoading, setWeknoraLoading] = useState(true)
  // 项目管理（Kaneo）：页面加载只读后端返回的原生 Web URL；聊天区右键菜单
  // 「项目管理」点击走一键免登录（后端签发一次性票据，网关中继在 Kaneo origin
  // 完成登录）。
  const [kaneo, setKaneo] = useState<KaneoIntegration | null>(null)
  const [kaneoLoading, setKaneoLoading] = useState(true)
  const [searchOpen, setSearchOpen] = useState(false)
  // 窄屏顶栏溢出菜单：实时浏览器/助手配置收进「⋯」，避免与标题、模型选择器挤出视口
  const [headerOverflowOpen, setHeaderOverflowOpen] = useState(false)
  // 全局搜索选中消息命中后：先切会话，待消息加载完成再滚动定位
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null)
  // 助手配置面板默认收起，由用户点击右上角按钮展开/收起；
  // 按钮保持绿色选中态外观（仅卡片显隐变化），避免进页即展开挤占聊天区
  const [configOpen, setConfigOpen] = useState(false)
  // 会话右键「助手配置」快捷方式的一次性落位 tab：面板打开时消费，
  // 关闭面板即清空，普通开合不重置用户上次所在 tab
  const [configPendingTab, setConfigPendingTab] = useState<AssistantConfigTab | null>(null)
  // 会话右键「重命名会话」行级改名目标（区别于聊天区顶部的选中会话标题编辑）
  const [renamingConversation, setRenamingConversation] = useState<SuperConversation | null>(null)
  // 会话右键「反馈问题」与聊天区右键「提交工单」：复用全站工单提交弹窗（自动携带当前页面地址）
  const [ticketOpen, setTicketOpen] = useState(false)
  // 面板宽度（px）：单一卡片结构下聊天列经 --config-w 让位，宽度状态提升到页面级；
  // 拖拽中禁用 padding 过渡，聊天列跟手移动，松手后才恢复开合动画
  const [configPanelWidth, setConfigPanelWidth] = useState(DEFAULT_CONFIG_PANEL_WIDTH)
  const [configPanelDragging, setConfigPanelDragging] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [savingTitle, setSavingTitle] = useState(false)
  const [loading, setLoading] = useState(true)
  const [modelLoadFailed, setModelLoadFailed] = useState(false)
  const [conversationFiles, setConversationFiles] = useState<SuperConversationFile[]>([])
  const [uploading, setUploading] = useState(false)
  const [deletingConversation, setDeletingConversation] = useState<SuperConversation | null>(null)
  // 实时浏览器面板三态：closed / 大窗口 modal / 画中画 pip（与数据管家同一面板组件）
  const [browserDisplay, setBrowserDisplay] = useState<BrowserDisplayMode>('closed')
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  // 消息滚动容器：切换会话后的瞬时贴底与「回到最新」都直接操作它
  const scrollHostRef = useRef<HTMLDivElement | null>(null)
  // 会话切换后待执行的首帧贴底（值为目标会话 id；消息就位后消费）
  const pendingBottomJumpRef = useRef<string | null>(null)
  // 贴底稳定窗口：内容异步撑高（图片/Mermaid 渲染完）时保持跟随，用户上滚或超时即停
  const settleStopRef = useRef<() => void>(() => {})
  // 离底超过阈值时展示「回到最新」悬浮按钮
  const [showJumpToLatest, setShowJumpToLatest] = useState(false)
  const senderRef = useRef<ElementRef<typeof Sender>>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const queuedByConvRef = useRef<Record<string, string[]>>({})
  // 流式回调闭包固定于发起时刻，需经 ref 读取「当前选中的会话」做渲染守卫
  const selectedIdRef = useRef<string | null>(null)
  selectedIdRef.current = selectedId
  queuedByConvRef.current = queuedByConv
  const streamsRef = useRef(new Map<string, StreamBuffer>())
  // DSH 活跃 Run 订阅控制器：按会话隔离；卸载/删除会话时中止
  const dshControllersRef = useRef(new Map<string, DshRunController>())
  // DSH 提交在途守卫：Run 接受前服务端尚未投影用户消息，轮询不得覆盖乐观行
  const dshSubmittingRef = useRef(new Set<string>())
  // 排队追问派发引用：终态收口与提交互相调用，经 ref 解开循环依赖
  const dispatchDshRef = useRef<(message: string, conversationId: string) => Promise<void>>(async () => {})
  // 轮询在飞守卫：上一次同步未返回时不并发发起下一次
  const syncingRef = useRef(false)
  // 输入草稿按会话缓存：多会话来回切换时未发送的内容不丢失；
  // draftsRef 随上方持久化水合创建，内存槽语义见切换 effect
  const inputRef = useRef(input)
  inputRef.current = input
  const draftPrevIdRef = useRef<string | null>(null)

  const refreshConversations = useCallback(async () => {
    const data = await superAssistantApi.conversations()
    setConversations(data)
    return data
  }, [])
  const refreshSkills = useCallback(async () => setSkills(await superAssistantApi.skills()), [])
  const refreshServers = useCallback(async () => setServers(await superAssistantApi.mcpServers()), [])
  const refreshTools = useCallback(async () => setTools(await superAssistantApi.assistantTools()), [])
  // multica 外部集成：commands 由后端下发；未配置/未启用时不提供任何命令提示。
  // 加载失败不打扰工作台（配置入口在「能力拓展」弹层内，会单独报错）。
  const refreshMulticaConfig = useCallback(async () => {
    try {
      setMulticaConfig(await superAssistantApi.multicaConfig())
    } catch { /* 非关键配置，静默降级为无命令提示 */ }
  }, [])
  useEffect(() => { void refreshMulticaConfig() }, [refreshMulticaConfig])
  /** 能力拓展保存/激活/删除 Multica 配置后的同页回调：除刷新命令目录外，取消并丢弃任务中心的请求与缓存——
   *  下次打开按届时生效的 profile 重新取数，切换前的任务不得经缓存回到界面 */
  const handleIntegrationsSaved = useCallback(async () => {
    void queryClient.cancelQueries({ queryKey: MULTICA_TASKS_QUERY_KEY })
    queryClient.removeQueries({ queryKey: MULTICA_TASKS_QUERY_KEY })
    await refreshMulticaConfig()
  }, [queryClient, refreshMulticaConfig])
  /** 知识图谱入口配置：页面加载即取；失败时保留可重试入口，不在加载期打断工作台 */
  const refreshWeknora = useCallback(async (notifyFailure = false) => {
    setWeknoraLoading(true)
    try {
      setWeknora(await superAssistantApi.getWeKnoraIntegration())
    } catch (error) {
      if (notifyFailure) toast.error('知识图谱入口加载失败', { description: errorText(error) })
    } finally {
      setWeknoraLoading(false)
    }
  }, [])
  useEffect(() => { void refreshWeknora() }, [refreshWeknora])
  // 只接受 http(s) 公网地址（异常协议不跳转）；后端下发回环主机名时改用
  // 当前访问平台的主机名，公网/内网部署都落到同机 WeKnora 网关（weknoraUrl.ts）
  const weknoraUrl = useMemo(
    () => resolveWeKnoraWebUrl(weknora?.web_url, window.location.hostname),
    [weknora],
  )
  /** 领域知识（WeKnora）一键免登录：与 openKaneo 同构——先同步开空白标签
      保住用户手势（await 后再 window.open 会被弹窗拦截），再领取一次性票据
      跳转；跳转地址套用与领域知识入口一致的回环主机改写（weknoraUrl.ts）。
      失败时关闭空白页并如实报错——原生 URL 直开（WeKnora 自己的登录页）
      仍是可用兜底。 */
  const openWeknora = useCallback(async () => {
    const popup = window.open('', '_blank')
    try {
      const { redirect_url } = await superAssistantApi.createWeKnoraEntry()
      const entryUrl = resolveWeKnoraEntryUrl(redirect_url, window.location.hostname)
      if (!entryUrl) throw new Error('跳转地址无效')
      if (!popup) {
        // 弹窗被拦截：当前标签跳转，免登录体验保持完整
        window.location.href = entryUrl
        return
      }
      popup.opener = null
      popup.location.href = entryUrl
    } catch (error) {
      popup?.close()
      toast.error('领域知识入口打开失败', { description: errorText(error) })
    }
  }, [])

  /** 项目管理（Kaneo）入口配置：页面加载即取；失败时保留可重试入口，不在加载期打断工作台 */
  const refreshKaneo = useCallback(async (notifyFailure = false) => {
    setKaneoLoading(true)
    try {
      setKaneo(await superAssistantApi.getKaneoIntegration())
    } catch (error) {
      if (notifyFailure) toast.error('项目管理入口加载失败', { description: errorText(error) })
    } finally {
      setKaneoLoading(false)
    }
  }, [])
  useEffect(() => { void refreshKaneo() }, [refreshKaneo])
  // 与 WeKnora 不同：Kaneo 前端的 API/认证 origin 固定注入自 KANEO_WEB_URL，
  // 回环主机改写会与上游 trustedOrigins/cookie/API 不一致（登录 403）——严格
  // 保留后端 canonical origin，只做 http(s) 协议校验（webEntryUrl.ts）
  const kaneoUrl = useMemo(
    () => resolveNativeWebUrl(kaneo?.web_url),
    [kaneo],
  )
  /** 项目管理（Kaneo）一键免登录：先同步开空白标签保住用户手势（await 后再
      window.open 会被弹窗拦截），再领取一次性票据跳转；失败时关闭空白页并
      如实报错——原生 URL 直开（Kaneo 自己的登录页）仍是可用兜底。 */
  const openKaneo = useCallback(async () => {
    const popup = window.open('', '_blank')
    try {
      const { redirect_url } = await superAssistantApi.createKaneoEntry()
      if (!popup) {
        // 弹窗被拦截：当前标签跳转，免登录体验保持完整
        window.location.href = redirect_url
        return
      }
      popup.opener = null
      popup.location.href = redirect_url
    } catch (error) {
      popup?.close()
      toast.error('项目管理入口打开失败', { description: errorText(error) })
    }
  }, [])

  useEffect(() => {
    let alive = true
    // 会话清单先行落地：不等模型/Skills/MCP/Tools 四路配置接口全部返回，
    // 侧栏「近期会话」与初始会话选中尽早可见（原先被 allSettled 栅栏拖到最慢一路）。
    // 失败提示仍由下方聚合分支统一弹出，这里 catch 吞掉避免重复 toast。
    const conversationsRequest = superAssistantApi.conversations()
    conversationsRequest
      .then(data => {
        if (!alive) return
        setConversations(data)
        const initialId = pickInitialConversationId(data, initialRequestedIdRef.current)
        if (initialId) setSelectedId(initialId)
      })
      .catch(() => { /* 失败聚合与 loading 收口统一走下方 allSettled */ })
    Promise.allSettled([
      conversationsRequest,
      modelApi.list(),
      superAssistantApi.skills(),
      superAssistantApi.mcpServers(),
      superAssistantApi.assistantTools(),
    ]).then(([conversationResult, modelResult, skillResult, serverResult, toolResult]) => {
      if (!alive) return
      const failures: string[] = []

      if (conversationResult.status === 'fulfilled') {
        setConversations(conversationResult.value)
        const initialId = pickInitialConversationId(conversationResult.value, initialRequestedIdRef.current)
        if (initialId) setSelectedId(initialId)
      } else {
        failures.push(`会话：${errorText(conversationResult.reason, '加载失败')}`)
      }
      if (modelResult.status === 'fulfilled') {
        // 流水线专用配置不进会话下拉；全部被排除时回退全集，
        // 避免 tagging 不全的部署直接变成「无可用模型」
        const llmModels = modelResult.value.filter(model => model.config_type === 'llm' && model.enabled !== false)
        setRawLlmModels(llmModels)
        setModels(llmModels.some(isConversationSelectableModel)
          ? llmModels.filter(isConversationSelectableModel)
          : llmModels)
        setModelLoadFailed(false)
      } else {
        setModelLoadFailed(true)
        failures.push(`模型：${errorText(modelResult.reason, '加载失败')}`)
      }
      if (skillResult.status === 'fulfilled') setSkills(skillResult.value)
      else failures.push(`Skills：${errorText(skillResult.reason, '加载失败')}`)
      if (serverResult.status === 'fulfilled') setServers(serverResult.value)
      else failures.push(`MCP：${errorText(serverResult.reason, '加载失败')}`)
      if (toolResult.status === 'fulfilled') setTools(toolResult.value)
      else failures.push(`Tools：${errorText(toolResult.reason, '加载失败')}`)

      if (failures.length) {
        toast.error(failures.length === 5 ? '超级助手加载失败' : '超级助手部分功能加载失败', { description: failures.join('；') })
      }
    })
      .finally(() => alive && setLoading(false))
    return () => { alive = false }
  }, [toast])

  // 会话清单快照写入：新建/改名/归档/删除与 2s 轮询对齐都会更新 conversations，
  // 此处顺势持久化供下次刷新秒开；轮询在内容未变时经 sameConversationList 跳过
  // setState，因此不会高频写 localStorage。写入失败（配额/私有模式）静默放弃。
  useEffect(() => {
    writeCachedConversations(user?.id, conversations)
  }, [user?.id, conversations])

  useEffect(() => {
    setShowMessageHistory(false)
    setEditingTitle(false)
    if (!selectedId) { setMessages([]); setConversationFiles([]); return }
    let alive = true
    superAssistantApi.messages(selectedId).then(data => {
      if (!alive) return
      // 切回正在流式生成的会话：服务端的 streaming 占位消息叠加本地缓冲续看。
      // 无占位消息说明服务端尚未落库本次流式（新建会话首条）——保留本地临时视图，
      // 流结束后 send 的 finally 会重新拉取对齐。
      // DSH 会话：服务端在 Run 完成前只投影用户消息，活跃 Run 的实时文本
      // 以本地 overlay 行追加呈现（控制器存在即活跃）。
      const dshController = dshControllersRef.current.get(selectedId)
      if (dshController) {
        setMessages(mergeDshServerMessages(
          data,
          streamsRef.current.get(selectedId),
          { conversationId: selectedId, createdAt: dshController.createdAt },
        ))
        return
      }
      const buffer = streamsRef.current.get(selectedId)
      const merged = mergeServerMessages(data, buffer)
      if (!merged) return
      if (merged.boundMessageId && buffer) buffer.messageId = merged.boundMessageId
      setMessages(merged.messages)
    })
      .catch(error => toast.error('会话消息加载失败', { description: errorText(error) }))
    superAssistantApi.conversationFiles(selectedId)
      .then(data => { if (alive) setConversationFiles(data) })
      .catch(() => { if (alive) setConversationFiles([]) })
    return () => { alive = false }
  }, [selectedId])

  /** direct 待确认卡的服务端对齐：reload 恢复 + 挂卡期间随轮询同步（跨端决定/TTL 结案）。
   *  服务端返回是权威：null/已决定过的 run → 撤卡；否则以同形载荷（含 ontologyConfirmation）刷新。 */
  const syncPendingConfirmation = useCallback(async (conversationId: string) => {
    const pending = await superAssistantApi.pendingConfirmation(conversationId)
    if (selectedIdRef.current !== conversationId) return
    const serverPending = pending && pending.toolRunId && !decidedToolRunsRef.current.has(pending.toolRunId)
      ? parsePendingConfirmation(pending)
      : null
    setPendingByConv(current => {
      const existing = current[conversationId]
      if (!serverPending) {
        if (!existing) return current
        const next = { ...current }
        delete next[conversationId]
        return next
      }
      if (existing && existing.toolRunId === serverPending.toolRunId
        && (existing.ontologyConfirmation?.state ?? null) === (serverPending.ontologyConfirmation?.state ?? null)) return current
      return { ...current, [conversationId]: serverPending }
    })
  }, [])

  // 切换/进入会话即恢复服务端待确认卡：刷新或跨端进入时确认卡不丢
  useEffect(() => {
    const conversationId = selectedId
    if (!conversationId) return
    let alive = true
    superAssistantApi.pendingConfirmation(conversationId)
      .then(pending => {
        if (!alive || !pending?.toolRunId || decidedToolRunsRef.current.has(pending.toolRunId)) return
        if (selectedIdRef.current !== conversationId) return
        setPendingByConv(current => ({
          ...current,
          // 本地流式事件已给出同会话待确认时以服务端权威对象为准（含持久 display）
          [conversationId]: parsePendingConfirmation(pending),
        }))
      })
      .catch(() => { /* 恢复失败静默：流式事件与轮询会再给机会 */ })
    return () => { alive = false }
  }, [selectedId])

  // 多端完成级同步：周期轮询会话列表与选中会话的消息。对端新建会话、改标题、
  // 发送的消息、生成中的 streaming 占位与完成后的全文都经此对齐到本端；
  // 本页隐藏时暂停，回到前台立即补一次。会话列表同步还承担深链解析职责：
  // 本页打开期间对端新建的会话，经列表刷新后 ?conversation= 参数才能命中。
  // 本页自身正在生成时轮询同样有效：乐观临时行被替换为服务端落库行，
  // 增量渲染始终以本地 streamsRef 缓冲为准（mergeServerMessages 叠加保护）。
  // 轮询失败静默，下个周期自动恢复；内容无变化时复用旧引用，不触发重渲染。
  const syncTick = useCallback(async () => {
    if (syncingRef.current) return
    syncingRef.current = true
    try {
      const conversationId = selectedIdRef.current
      const [serverConversations, serverMessages] = await Promise.all([
        superAssistantApi.conversations(),
        conversationId ? superAssistantApi.messages(conversationId) : Promise.resolve(null),
      ])
      setConversations(current => sameConversationList(current, serverConversations) ? current : serverConversations)
      if (!serverMessages || selectedIdRef.current !== conversationId) return
      if (conversationId && dshSubmittingRef.current.has(conversationId)) {
        // DSH 提交在途：服务端尚未投影用户消息，保留乐观行，下个周期再对齐
        return
      }
      // DSH 会话：活跃 Run 的实时文本以本地 overlay 行追加（服务端完成前不落助手占位）
      if (conversationId && conversationExecutionEngine(
        serverConversations.find(item => item.id === conversationId),
      ) === DSH_ENGINE_KEY) {
        const dshController = dshControllersRef.current.get(conversationId)
        const mergedRows = mergeDshServerMessages(
          serverMessages,
          streamsRef.current.get(conversationId),
          dshController ? { conversationId, createdAt: dshController.createdAt } : null,
        )
        setMessages(current => sameMessageList(current, mergedRows) ? current : mergedRows)
        return
      }
      const buffer = streamsRef.current.get(conversationId as string)
      const merged = mergeServerMessages(serverMessages, buffer)
      if (!merged) return
      if (merged.boundMessageId && buffer) buffer.messageId = merged.boundMessageId
      setMessages(current => sameMessageList(current, merged.messages) ? current : merged.messages)
      // 对端新建的待确认卡也需恢复；对端已决定或过期时撤卡。
      if (conversationId) {
        try { await syncPendingConfirmation(conversationId) } catch { /* 静默：下个周期自愈 */ }
      }
    } catch { /* 静默：网络抖动由下个周期自愈 */ } finally {
      syncingRef.current = false
    }
  }, [syncPendingConfirmation])
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void syncTick()
    }, SYNC_POLL_INTERVAL_MS)
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') void syncTick()
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [syncTick])

  // 已进入页面后，悬浮窗再次跳转携带新的 ?conversation= 时跟随切换。
  // 用 lastAppliedParamRef 记录已消费的参数值：只在参数“变化”时跟随，
  // 避免用户在页面内手动切换会话后被残留参数强制拉回。
  const lastAppliedParamRef = useRef<string | null>(null)
  // 选中会话回写地址栏 ?conversation=：复制 URL 到其它浏览器可直达同一会话。
  // replace 不产生历史记录；装载完成前不回写，避免会话列表未就绪时把深链参数
  // 误清成无参；selectedId 为 null（未落地的新会话视图）时移除参数。
  // writtenParamRef 记录已回写值：setSearchParams 的函数身份随 URL 变化，
  // 外部导航（悬浮窗跳转/深链）也会触发本 effect 重跑，此时不得用旧选中抢写参数。
  // writtenParamRef 记录已回写值：setSearchParams 的函数身份随 URL 变化，
  // 外部导航（悬浮窗跳转/深链）也会触发本 effect 重跑，此时不得用旧选中抢写参数。
  const writtenParamRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (loading || writtenParamRef.current === selectedId) return
    writtenParamRef.current = selectedId
    setSearchParams(previous => {
      const next = new URLSearchParams(previous)
      if (selectedId) next.set('conversation', selectedId)
      else next.delete('conversation')
      return next
    }, { replace: true })
  }, [selectedId, loading, setSearchParams])
  useEffect(() => {
    // 参数已被回写删除（如进入未落地新会话视图）时同样视为已消费并清空记录：
    // 否则外部随后带同值参数跳转（如悬浮窗跳回刚离开的会话）会被旧消费记录
    // 短路，出现「地址栏有参数、界面停在空态」的挂空。不能改在回写 effect 里
    // 同步登记——那会让深链参数尚在 URL 的窗口期绕过消费守卫，把刚手动切换的
    // 选中拉回旧会话。
    if (!requestedConversationId) {
      lastAppliedParamRef.current = null
      return
    }
    if (requestedConversationId === lastAppliedParamRef.current) return
    // 参数与当前选中一致（含页内切换后 URL 回写的滞后到达）：视为已消费
    if (requestedConversationId === selectedIdRef.current) {
      lastAppliedParamRef.current = requestedConversationId
      return
    }
    if (conversations.some(item => item.id === requestedConversationId)) {
      lastAppliedParamRef.current = requestedConversationId
      setSelectedId(requestedConversationId)
    }
  }, [requestedConversationId, conversations])

  // 草稿槽整体落盘：切换/发送/删除等内存槽变更点之后调用，刷新后可恢复
  const persistDrafts = useCallback(() => {
    writeCachedDrafts(user?.id, draftsRef.current)
  }, [user?.id])

  // 选中会话切换时：把当前输入存进上一会话的草稿槽，再恢复目标会话的草稿。
  // 经 inputRef 读取最新输入，避免闭包拿到过期值；切换即落盘。
  useEffect(() => {
    const previousId = draftPrevIdRef.current
    if (previousId === selectedId) return
    draftsRef.current.set(previousId ?? NEW_DRAFT_KEY, inputRef.current)
    persistDrafts()
    draftPrevIdRef.current = selectedId
    setInput(draftsRef.current.get(selectedId ?? NEW_DRAFT_KEY) ?? '')
  }, [selectedId, persistDrafts])

  // 当前会话输入防抖落盘：输入停顿即持久化（不等切换/刷新），
  // 移动端后台被系统回收等 pagehide 不触发的场景下最多丢一个防抖窗口的尾段
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const slot = selectedId ?? NEW_DRAFT_KEY
      if ((draftsRef.current.get(slot) ?? '') === input) return
      draftsRef.current.set(slot, input)
      persistDrafts()
    }, DRAFT_PERSIST_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [input, selectedId, persistDrafts])

  // 兜底冲刷：pagehide 覆盖防抖窗口内的刷新/关标签，卸载覆盖 SPA 路由离开。
  // 经 inputRef/selectedIdRef 读最新值，避免闭包过期
  useEffect(() => {
    const flushCurrentDraft = () => {
      const slot = selectedIdRef.current ?? NEW_DRAFT_KEY
      if ((draftsRef.current.get(slot) ?? '') === inputRef.current) return
      draftsRef.current.set(slot, inputRef.current)
      persistDrafts()
    }
    window.addEventListener('pagehide', flushCurrentDraft)
    return () => {
      window.removeEventListener('pagehide', flushCurrentDraft)
      flushCurrentDraft()
    }
  }, [persistDrafts])

  // 会话纪要自动生成调度器：触点在 dispatchMessage（发送后 / 完全响应结束后），
  // 延迟 1s 单飞生成（详见 summaryScheduler.ts）；卸载时停表，进行中的生成由
  // 服务端幂等覆盖收尾
  const summarySchedulerRef = useRef<ReturnType<typeof createSummaryScheduler> | null>(null)
  useEffect(() => {
    const scheduler = createSummaryScheduler({
      generate: conversationId => superAssistantApi.generateConversationSummary(conversationId),
      onSettled: () => setSummaryRefreshKey(key => key + 1),
    })
    summarySchedulerRef.current = scheduler
    return () => {
      scheduler.dispose()
      summarySchedulerRef.current = null
    }
  }, [])

  const selectedConversation = conversations.find(item => item.id === selectedId) || null
  const selectedEngine = conversationExecutionEngine(selectedConversation)
  const dshEngineSelectable = engines.some(item => item.key === DSH_ENGINE_KEY)
  /** 未落地新会话视图已选 DSH：随懒建请求携带引擎与本体 */
  const dshComposing = selectedId === null && pendingEngine === DSH_ENGINE_KEY
  /** 当前输入域按 DSH 语义呈现：仅文本，模型走 DSH 兼容目录（复用会话模型下拉） */
  const dshInputActive = dshComposing || selectedEngine === DSH_ENGINE_KEY
  const engineLabelFor = (key: string) => engines.find(item => item.key === key)?.label
    ?? (key === DSH_ENGINE_KEY ? 'DeepSeek Harness' : '平台默认')
  const boundOntologyId = dshComposing ? pendingOntologyId : selectedConversation?.execution_ontology_id ?? null
  const boundOntologyName = boundOntologyId
    ? ontologies.find(item => item.id === boundOntologyId)?.name ?? null
    : null

  // ---- DSH 会话模型管理（复用头部「会话模型」下拉）----
  // 可选集 = 原始启用 LLM 集合 ∩ 引擎目录 compatible_model_config_ids：
  // 不做 builtin 的 usage-tags 过滤/全集回退，也没有默认模型回落——DSH 必须
  // 显式选择；目录未就绪/未含 DSH 时集合为空（下拉给出加载中/不可用状态）。
  const dshEngineEntry = engines.find(item => item.key === DSH_ENGINE_KEY) ?? null
  const dshCompatibleModelIds = dshEngineEntry?.compatible_model_config_ids ?? null
  const dshModels = useMemo(
    () => selectDshCompatibleModels(rawLlmModels, dshCompatibleModelIds),
    [rawLlmModels, dshCompatibleModelIds],
  )
  /** 最新合格模型 id 快照：排队追问派发前的本地校验（finishDshController 读取） */
  const dshEligibleModelIdsRef = useRef<ReadonlySet<string>>(new Set())
  dshEligibleModelIdsRef.current = new Set(dshModels.map(model => model.id))
  /** 当前生效的 DSH 模型选择：未落地视图用待生效选择，已落地会话用绑定模型 */
  const dshBoundModelId = dshComposing ? pendingModelId : selectedConversation?.model_config_id ?? null
  const dshModelChoice = dshModelChoiceState(dshBoundModelId, dshModels)
  const dshSelectedModel = dshModelChoice === 'eligible'
    ? dshModels.find(model => model.id === dshBoundModelId)
    : undefined
  /** DSH 发送就绪：模型合格；新建视图还需已绑定本体 */
  const dshSendReady = dshModelChoice === 'eligible' && (!dshComposing || !!pendingOntologyId)
  /** DSH 会话模型下拉的触发器占位：区分「目录加载中 / 已绑定但不可用 /
   *  引擎无兼容模型 / 待选择」四种如实状态 */
  const dshModelPlaceholder = !enginesLoaded
    ? '正在加载模型…'
    : dshModelChoice === 'unavailable'
      ? '模型不可用，请重选'
      : dshModels.length === 0
        ? '暂无兼容模型'
        : '选择模型'

  // ---- DSH（DeepSeek Harness）Run 订阅与派发 ----
  // 与旧聊天流并行：POST /conversations/{id}/runs（幂等键同值入头与体）建立 Run，
  // 服务端按会话选引擎；实时回复经 run 事件流（assistant.delta，快照带累计
  // assistant_text/assistant_text_seq），取消走 run cancel（If-Match + 幂等键），
  // 绝不把输入发进旧 chat 端点。

  /** 把控制器当前投影同步进会话流式缓冲与聊天视图（未选中会话只更新缓冲） */
  const syncDshControllerState = useCallback((controller: DshRunController) => {
    const run = controller.projection.run
    if (!run) return
    const buffer = streamsRef.current.get(controller.conversationId)
    if (!buffer) return
    buffer.content = run.assistant_text ?? ''
    buffer.status = dshRunMessageStatus(run.status)
    if (selectedIdRef.current !== controller.conversationId) return
    const meta: DshOverlayMeta = { conversationId: controller.conversationId, createdAt: controller.createdAt }
    setMessages(current => {
      const cleaned = stripDshTempMessages(current)
      const index = cleaned.findIndex(item => item.id === buffer.messageId)
      if (index < 0) return [...cleaned, dshAssistantRow(buffer, meta)]
      const next = cleaned.slice()
      next[index] = dshAssistantRow(buffer, meta)
      return next
    })
  }, [])

  /** Run 终态收口：撤缓冲与流式态，消息对齐服务端投影；失败且无最终行时保留本地错误行 */
  const finishDshController = useCallback(async (controller: DshRunController, finalRun: {
    status: KernelRunStatus
    wait_reason: string | null
  }) => {
    const conversationId = controller.conversationId
    controller.disposed = true
    controller.abort.abort()
    if (dshControllersRef.current.get(conversationId)?.runId === controller.runId) {
      dshControllersRef.current.delete(conversationId)
    }
    streamsRef.current.delete(conversationId)
    setStreamingIds(current => {
      const next = new Set(current)
      next.delete(conversationId)
      return next
    })
    setStopping(false)
    // DSH 首版不触发会话纪要自动生成（避免 DSH 收发链路引入额外模型调用；
    // builtin 聊天流的触点不变）
    // 引擎失败如实告知（failed 绝不表述为「已停止」；wait_reason 机器码译出）
    if (finalRun.status === 'failed') {
      toast.error('生成失败', { description: dshWaitReasonText(finalRun.wait_reason) ?? '请稍后重试' })
    }
    let freshConversations: SuperConversation[] | null = null
    try {
      const rows = await superAssistantApi.messages(conversationId)
      // 等待期间用户可能已切走：仅当仍选中本会话时才覆盖消息视图
      if (selectedIdRef.current === conversationId) {
        const base = stripDshTempMessages(rows)
        // 服务端终行（与 overlay 同 id）已可见：直接采用
        const serverTerminalVisible = base.some(item => item.id === dshOverlayMessageId(controller.runId))
        // 防御：终行尚未投影时保留本地终态行（failed/expired 如实标注，绝不含成功或已停止），下个轮询周期与服务端对齐
        setMessages(serverTerminalVisible || finalRun.status === 'completed'
          ? base
          : [...base, dshTerminalFallbackRow(
            conversationId,
            controller.runId,
            controller.createdAt,
            finalRun.status,
            finalRun.wait_reason,
          )])
      }
      freshConversations = await refreshConversations()
    } catch { /* optimistic state remains usable */ }
    // 排队追问：终态后派发下一条（与旧聊天流的轮询队列同语义）；派发前核对
    // 会话模型仍在兼容集内（目录可能在排队期间变更）——不合格时退回输入框，
    // 不再把注定被服务端拒绝的输入发成 Run；列表刷新失败时交服务端兜底
    const queued = shiftQueue(queuedByConvRef.current[conversationId] || [])
    const updatedQueue = { ...queuedByConvRef.current, [conversationId]: queued.rest }
    queuedByConvRef.current = updatedQueue
    setQueuedByConv(updatedQueue)
    if (queued.next) {
      const boundModelId = freshConversations?.find(item => item.id === conversationId)?.model_config_id ?? null
      if (freshConversations === null || (boundModelId !== null && dshEligibleModelIdsRef.current.has(boundModelId))) {
        void dispatchDshRef.current(queued.next, conversationId)
        return
      }
      if (selectedIdRef.current === conversationId) {
        setInput(queued.next)
        inputRef.current = queued.next
      }
      draftsRef.current.set(conversationId, queued.next)
      persistDrafts()
    }
    if (selectedIdRef.current === conversationId) window.setTimeout(() => senderRef.current?.focus(), 0)
  }, [persistDrafts, refreshConversations])

  /** 订阅（或重入续订同一）Run：快照对齐 → SSE 增量 → 流关闭后回到快照核对终态 */
  const startDshController = useCallback((conversationId: string, runId: string, createdAt: string) => {
    const existing = dshControllersRef.current.get(conversationId)
    if (existing) {
      if (existing.runId === runId) return
      existing.disposed = true
      existing.abort.abort()
    }
    const controller: DshRunController = {
      runId,
      conversationId,
      createdAt,
      abort: new AbortController(),
      projection: { run: null, lastSeq: null },
      lastEventId: undefined,
      disposed: false,
    }
    dshControllersRef.current.set(conversationId, controller)
    streamsRef.current.set(conversationId, {
      messageId: dshOverlayMessageId(runId),
      content: '',
      steps: [],
      status: 'streaming',
      tokenUsage: {},
      thinkingRound: null,
    })
    setStreamingIds(current => new Set(current).add(conversationId))
    void (async () => {
      // 服务端在 Run 接受时已投影用户消息：先对齐一次持久化事实源
      try {
        if (selectedIdRef.current === conversationId) {
          const rows = await superAssistantApi.messages(conversationId)
          if (!controller.disposed && selectedIdRef.current === conversationId) {
            setMessages(mergeDshServerMessages(rows, streamsRef.current.get(conversationId), {
              conversationId,
              createdAt,
            }))
          }
        }
      } catch { /* 乐观行兜底，终态时再对齐 */ }
      while (!controller.disposed && !controller.abort.signal.aborted) {
        try {
          const snapshot = await superAssistantApi.kernelRun(runId)
          if (controller.disposed || controller.abort.signal.aborted) return
          controller.projection = projectionFromSnapshot(snapshot, controller.lastEventId)
          syncDshControllerState(controller)
          if (KERNEL_RUN_TERMINAL_STATUSES.has(snapshot.status)) {
            await finishDshController(controller, snapshot)
            return
          }
          await superAssistantApi.streamKernelRun(runId, event => {
            if (controller.disposed) return
            controller.projection = reduceKernelRunEvent(controller.projection, event)
            if (event.id) controller.lastEventId = event.id
            syncDshControllerState(controller)
          }, { lastEventId: controller.lastEventId, signal: controller.abort.signal })
          // 流正常结束（服务端关闭回放/心跳窗口）：回到循环顶部刷新权威快照
        } catch (cause) {
          if (controller.disposed || controller.abort.signal.aborted) return
          if ((cause as { status?: number }).status === 410) {
            // 回放窗口已越过持久游标：重置游标，从权威快照尾部重新续订
            controller.lastEventId = undefined
            continue
          }
          await new Promise(resolve => window.setTimeout(resolve, 1000))
        }
      }
    })()
  }, [finishDshController, syncDshControllerState])

  /** 取消 DSH Run：If-Match 携带当前 version，版本冲突时刷新快照重试一次 */
  const cancelDshRun = useCallback(async (controller: DshRunController) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const version = controller.projection.run?.version
      if (typeof version !== 'number') throw new Error('任务状态尚未加载完成，请稍候重试')
      try {
        await superAssistantApi.cancelKernelRun(controller.runId, {
          reason: 'user',
          idempotency_key: `${controller.runId}:cancel:${crypto.randomUUID()}`,
        }, version)
        return
      } catch (error) {
        const detail = typeof error === 'object' && error !== null && 'detail' in error
          ? String((error as { detail?: unknown }).detail)
          : ''
        if (detail === 'version_conflict' && attempt === 0) {
          const fresh = await superAssistantApi.kernelRun(controller.runId)
          controller.projection = projectionFromSnapshot(fresh, controller.lastEventId)
          syncDshControllerState(controller)
          continue
        }
        throw error
      }
    }
  }, [syncDshControllerState])

  /** 发送 DSH 消息：创建 Run（幂等键随本次提交唯一且稳定，网络层重试不重发） */
  const dispatchDshMessage = useCallback(async (message: string, conversationId: string) => {
    const submissionId = crypto.randomUUID()
    const idempotencyKey = `dsh:${conversationId}:run:${submissionId}`
    const now = new Date().toISOString()
    const tempUserId = `dsh-user-${submissionId}`
    const tempAssistantId = `dsh-assistant-${submissionId}`
    setStopping(false)
    setStreamingIds(current => new Set(current).add(conversationId))
    dshSubmittingRef.current.add(conversationId)
    if (selectedIdRef.current === conversationId) {
      setMessages(current => [...current,
        { id: tempUserId, conversation_id: conversationId, role: 'user', content: message, status: 'complete', steps: [], token_usage: {}, created_at: now },
        { id: tempAssistantId, conversation_id: conversationId, role: 'assistant', content: '', status: 'streaming', steps: [], token_usage: {}, created_at: now },
      ])
    }
    // DSH 首版不触发会话纪要自动生成（触点一只保留在 builtin 聊天流）
    try {
      const accepted = await superAssistantApi.createKernelRun(conversationId, {
        goal: message,
        idempotency_key: idempotencyKey,
      })
      dshSubmittingRef.current.delete(conversationId)
      startDshController(conversationId, accepted.run_id, new Date().toISOString())
    } catch (error) {
      dshSubmittingRef.current.delete(conversationId)
      setStreamingIds(current => {
        const next = new Set(current)
        next.delete(conversationId)
        return next
      })
      if ((error as { status?: number }).status === 409 && errorDetailCode(error) !== 'dsh_model_unavailable') {
        // 一会话最多一活跃 Run：本条未建 Run——撤掉乐观行并接管既有活跃 Run 续看
        setMessages(current => current.filter(item => item.id !== tempUserId && item.id !== tempAssistantId))
        let adopted = false
        try {
          const active = findActiveKernelRun(await superAssistantApi.kernelRuns(conversationId))
          if (active) {
            startDshController(conversationId, active.run_id, active.created_at)
            adopted = true
          }
        } catch { /* 采用下方统一提示 */ }
        toast.error('当前会话已有进行中的任务', {
          description: adopted ? '已为你连接到进行中的任务，稍候再发送' : '请稍候再发送',
        })
        return
      }
      // 模型契约失败（dsh_model_unavailable / dsh_requires_model 等）按已知机器码
      // 给出可行动文案；目录可能已变，重取引擎目录让会话模型下拉回到真实状态
      if (errorDetailCode(error) === 'dsh_model_unavailable') {
        superAssistantApi.executionEngines()
          .then(list => setEngines(Array.isArray(list) ? list : []))
          .catch(() => { /* 维持现有目录，下次进入页面再对齐 */ })
      }
      const friendlyText = dshModelErrorText(errorDetailCode(error)) ?? errorText(error, '发送失败')
      setMessages(current => current.map(item => item.id === tempAssistantId
        ? { ...item, content: friendlyText, status: 'error' as const }
        : item))
      toast.error('发送失败', { description: friendlyText })
      // Run 未建立，服务端不会落任何消息：把草稿还给输入框，避免下个轮询周期
      // 对齐服务端时乐观行消失导致用户文本丢失
      if (selectedIdRef.current === conversationId) {
        setInput(message)
        inputRef.current = message
        draftsRef.current.set(conversationId, message)
        persistDrafts()
      }
    }
  }, [persistDrafts, startDshController, toast])
  dispatchDshRef.current = dispatchDshMessage

  // DSH 会话重入（换会话/刷新）：查活跃 Run 并续订同一 Run，实时文本从快照
  // assistant_text 续看；无活跃 Run 时不订阅（历史消息即服务端投影）
  useEffect(() => {
    const conversationId = selectedId
    if (!conversationId || selectedEngine !== DSH_ENGINE_KEY) return
    if (dshControllersRef.current.has(conversationId)) return
    let alive = true
    void (async () => {
      try {
        const active = findActiveKernelRun(await superAssistantApi.kernelRuns(conversationId))
        if (!alive) return
        if (active) startDshController(conversationId, active.run_id, active.created_at)
      } catch { /* 静默：轮询与下次切换会再试 */ }
    })()
    return () => { alive = false }
  }, [selectedId, selectedEngine, startDshController])

  // 卸载清理：中止全部 DSH 订阅（Run 在服务端继续，重进页面可续订）
  useEffect(() => () => {
    for (const controller of dshControllersRef.current.values()) {
      controller.disposed = true
      controller.abort.abort()
    }
    dshControllersRef.current.clear()
  }, [])

  // 执行引擎目录：失败静默降级为仅 builtin（与 DSH 未启用的部署同表现）
  useEffect(() => {
    let alive = true
    superAssistantApi.executionEngines()
      .then(list => { if (alive) { setEngines(Array.isArray(list) ? list : []); setEnginesLoaded(true) } })
      .catch(() => { if (alive) setEnginesLoaded(true) /* 非关键配置：不向加载聚合 toast 传播 */ })
    return () => { alive = false }
  }, [])

  // 可访问本体目录：仅在 DSH 相关视图（新建选择 / 既有 DSH 会话徽标）懒加载；
  // 失败不静默死路——选择器如实报错并给重试入口。在飞守卫用 ref 而非依赖项：
  // loading 进依赖会在置位瞬间清理在飞 effect，导致请求结果被 alive 守卫丢弃、
  // 选择器卡在「正在加载」。
  const needOntologyOptions = dshComposing || selectedEngine === DSH_ENGINE_KEY
  const ontologiesInFlightRef = useRef(false)
  useEffect(() => {
    if (!needOntologyOptions || ontologies.length > 0 || ontologiesInFlightRef.current) return
    ontologiesInFlightRef.current = true
    setOntologiesLoading(true)
    ontologyApi.list({ page: 1, page_size: 100 })
      .then(result => { setOntologies(result.items); setOntologiesFailed(false) })
      .catch(() => { setOntologiesFailed(true) })
      .finally(() => {
        ontologiesInFlightRef.current = false
        setOntologiesLoading(false)
      })
  }, [needOntologyOptions, ontologies.length])

  /** 本体目录加载失败后的手动重试：清结果触发上方 effect 重新拉取 */
  const retryOntologyOptions = () => {
    setOntologies([])
    setOntologiesFailed(false)
  }

  const selectedModelId = selectedConversation?.model_config_id
    || (selectedId === null ? pendingModelId : null)
    || models.find(model => model.is_default)?.id
    || models[0]?.id
    || ''
  const selectedModel = models.find(model => model.id === selectedModelId)
  // 展示层回落：存量会话可能保存着已被 usage_tags 过滤的后台配置（如流水线抽取），
  // 显式 SelectValue children 在「值非空但无匹配项」时会渲染空白——此时按未选择处理，
  // 让触发器回落占位符；发送仍使用会话已保存的 model_config_id，不因展示而切换
  const selectedModelIdForDisplay = models.some(model => model.id === selectedModelId) ? selectedModelId : ''
  const myMessages = useMemo(() => messages.filter(message => message.role === 'user'), [messages])
  // 对话问题导航竖条的刻度：每条用户提问一根，随消息列表（含流式增量）派生
  const turnRailItems = useMemo(() => deriveTurnRailItems(messages), [messages])
  const runningHere = selectedId !== null && streamingIds.has(selectedId)
  const pendingHere = selectedId ? pendingByConv[selectedId] ?? null : null
  const queuedHere = selectedId ? queuedByConv[selectedId] || [] : []

  // 贴底稳定窗口时长：覆盖切回会话后图片/Mermaid 等异步内容撑高
  const SETTLE_FOLLOW_MS = 3000

  /** 内容异步撑高时保持贴底：观察滚动容器内容高度，stick 期间自动补滚，
   *  用户上滚（stick 失效）或窗口到期即停止；下次切换会话时重启 */
  const beginSettleFollow = useCallback(() => {
    settleStopRef.current()
    const host = scrollHostRef.current
    const content = host?.firstElementChild
    if (!host || !(content instanceof HTMLElement) || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) {
        host.scrollTop = host.scrollHeight
        return
      }
      observer.disconnect()
    })
    settleStopRef.current = () => observer.disconnect()
    observer.observe(content)
    window.setTimeout(() => observer.disconnect(), SETTLE_FOLLOW_MS)
  }, [])

  useEffect(() => () => settleStopRef.current(), [])

  useEffect(() => {
    stickToBottomRef.current = true
    // 登记切换后的首次贴底：等目标会话消息就位再瞬时到底（见下方 messages effect）
    pendingBottomJumpRef.current = selectedId
    // 短会话（无溢出）切换后不产生 scroll 事件，按钮残留态须在此重置
    setShowJumpToLatest(false)
  }, [selectedId])
  // 绘制前执行：切回长会话时不闪现旧滚动位置（顶部）一帧
  useLayoutEffect(() => {
    // 会话切换后的首帧贴底：瞬时到底（不走 smooth，长历史平滑滚动耗时且易被
    // 中途 onScroll 判定离底而取消），下一帧再补一次覆盖同帧布局竞争；
    // 之后交给稳定窗口观察器兜底图片/Mermaid 晚到的撑高
    const jumpTarget = pendingBottomJumpRef.current
    if (jumpTarget !== null && messages.length > 0) {
      pendingBottomJumpRef.current = null
      if (jumpTarget === selectedIdRef.current) {
        const jump = () => {
          const host = scrollHostRef.current
          if (host) host.scrollTop = host.scrollHeight
        }
        jump()
        requestAnimationFrame(jump)
        beginSettleFollow()
      }
    }
  }, [messages, beginSettleFollow])
  useEffect(() => {
    if (!stickToBottomRef.current) return
    messagesEndRef.current?.scrollIntoView({ behavior: runningHere ? 'auto' : 'smooth', block: 'end' })
  }, [messages, pendingByConv, runningHere])

  /** 「回到最新」：恢复贴底并平滑滚到最新消息。
   *  平滑滚动的中间 scroll 事件不代表用户上滚——飞行期间不更新贴底判定，
   *  到达（或超时兜底）后才恢复 onScroll 的正常判定 */
  const jumpFlightRef = useRef(false)
  const jumpToLatest = () => {
    const host = scrollHostRef.current
    if (!host) return
    stickToBottomRef.current = true
    setShowJumpToLatest(false)
    jumpFlightRef.current = true
    host.scrollTo({ top: host.scrollHeight, behavior: 'smooth' })
    window.setTimeout(() => {
      jumpFlightRef.current = false
      const atBottom = host.scrollHeight - host.scrollTop - host.clientHeight < 96
      stickToBottomRef.current = atBottom
      setShowJumpToLatest(!atBottom)
    }, 700)
  }

  /** 竖条刻度跳转：定位到该轮提问（顶到滚动区顶缘），并解除贴底跟随；
   *  平滑飞行期间沿用「回到最新」的飞行守卫，避免中间 scroll 事件误判回贴底 */
  const jumpToTurn = (item: TurnRailItem) => {
    const host = scrollHostRef.current
    const anchor = document.getElementById(`super-assistant-msg-${item.userMessageId}`)
    if (!host || !anchor) return
    stickToBottomRef.current = false
    jumpFlightRef.current = true
    host.scrollTo({
      top: host.scrollTop + anchor.getBoundingClientRect().top - host.getBoundingClientRect().top - 12,
      behavior: 'smooth',
    })
    window.setTimeout(() => {
      jumpFlightRef.current = false
      const atBottom = host.scrollHeight - host.scrollTop - host.clientHeight < 96
      stickToBottomRef.current = atBottom
      setShowJumpToLatest(!atBottom)
    }, 700)
  }

  const createConversation = async (options?: { executionEngine?: string; executionOntologyId?: string | null }) => {
    try {
      // DSH 会话显式携带引擎、绑定本体与用户选择的模型（显式选择，无默认回落）；
      // builtin 懒建沿用模型偏好
      const item = await superAssistantApi.createConversation(
        options?.executionEngine === DSH_ENGINE_KEY
          ? {
            execution_engine: DSH_ENGINE_KEY,
            execution_ontology_id: options.executionOntologyId ?? null,
            model_config_id: pendingModelId,
          }
          : { model_config_id: selectedModelId || null },
      )
      selectedIdRef.current = item.id
      setConversations(current => [item, ...current]); setSelectedId(item.id); setMessages([])
      return item
    } catch (error) {
      const known = dshModelErrorText(errorDetailCode(error))
      toast.error('新建会话失败', { description: known ?? errorText(error) })
      return null
    }
  }

  // 实时浏览器：未落地的新会话视图（selectedId 为 null）先复用现有建会话流程
  // 懒建会话，再开大窗口；建会话失败已由 createConversation 提示，这里保持安静
  const openBrowser = async () => {
    if (selectedId) { setBrowserDisplay('modal'); return }
    const created = await createConversation()
    if (created) setBrowserDisplay('modal')
  }

  // 「新建会话」只把工作台切到未落地的新会话视图（selectedId 置 null：聊天区/附件清空、
  // 地址栏会话参数移除、草稿换 '__new__' 槽），不立即向后端建会话——空会话堆积治理的
  // 收口：会话真正落地统一发生在首条消息发送、附件上传或打开实时浏览器的懒建时刻。
  // 当前已在未落地视图、或选中的会话还是空会话（无消息且未在生成）时仅回到输入框。
  const handleNewConversation = () => {
    if (!selectedId || (selectedConversation && messages.length === 0 && !streamingIds.has(selectedConversation.id))) {
      senderRef.current?.focus()
      return
    }
    // 实时浏览器面板跟随会话挂载：进入未落地视图时显式收起，
    // 避免残留的 modal/pip 状态在下次选中任意会话时突然重现
    setBrowserDisplay('closed')
    // 新会话从默认模型开始：丢弃上一轮未落地视图遗留的待生效模型
    setPendingModelId(null)
    // 引擎与绑定本体同样回到默认（builtin）
    setPendingEngine(BUILTIN_ENGINE_KEY)
    setPendingOntologyId(null)
    setSelectedId(null)
  }

  const deleteConversation = async () => {
    const conversation = deletingConversation
    if (!conversation) return
    // DSH 活跃订阅随会话一并撤销（服务端 Run 由删除会话级联处理）
    const dshController = dshControllersRef.current.get(conversation.id)
    if (dshController) {
      dshController.disposed = true
      dshController.abort.abort()
      dshControllersRef.current.delete(conversation.id)
      streamsRef.current.delete(conversation.id)
      setStreamingIds(current => {
        const next = new Set(current)
        next.delete(conversation.id)
        return next
      })
    }
    try {
      await superAssistantApi.deleteConversation(conversation.id)
      const next = conversations.filter(item => item.id !== conversation.id)
      setConversations(next)
      if (selectedId === conversation.id) {
        // 删除的是当前会话：先清输入，避免下方切换 effect 把草稿回存进已删除会话的槽
        setInput('')
        inputRef.current = ''
        setSelectedId(next[0]?.id || null)
        setMessages([])
      }
      if (draftsRef.current.delete(conversation.id)) persistDrafts()
      setDeletingConversation(null)
      toast.success('会话已删除')
    } catch (error) { toast.error('删除失败', { description: errorText(error) }) }
  }

  const setConversationArchived = async (conversationId: string, archived: boolean) => {
    try {
      const updated = await superAssistantApi.updateConversation(conversationId, {
        status: archived ? 'archived' : 'active',
      })
      setConversations(current => current.map(item => item.id === updated.id ? updated : item))
      toast.success(archived ? '会话已归档' : '会话已恢复')
    } catch (error) {
      toast.error(archived ? '归档失败' : '恢复失败', { description: errorText(error) })
    }
  }

  const changeModel = async (modelId: string) => {
    // 未落地新会话视图：会话尚不存在，无 PATCH 可发，暂存待懒建时携带
    if (!selectedId) { setPendingModelId(modelId || null); return }
    // DSH：Run 进行中/提交在途时服务端会以 409 engine_run_in_progress 拒绝改模型，
    // 本地守卫先行拦下（另一端发起的 Run 本地不可见，仍由服务端兜底并给出同义提示）
    if (dshInputActive && (runningHere || dshSubmittingRef.current.has(selectedId))) return
    try {
      const updated = await superAssistantApi.updateConversation(selectedId, { model_config_id: modelId || null })
      setConversations(current => current.map(item => item.id === updated.id ? updated : item))
    } catch (error) {
      const known = dshModelErrorText(errorDetailCode(error))
      toast.error('模型切换失败', { description: known ?? errorText(error) })
    }
  }

  const saveTitle = async () => {
    if (!selectedId || savingTitle) return
    const title = titleDraft.trim()
    if (!title) {
      toast.error('会话名称不能为空')
      return
    }
    if (title === selectedConversation?.title) {
      setEditingTitle(false)
      return
    }
    setSavingTitle(true)
    try {
      const updated = await superAssistantApi.updateConversation(selectedId, { title })
      setConversations(current => current.map(item => item.id === updated.id ? updated : item))
      setEditingTitle(false)
      toast.success('会话名称已保存')
    } catch (error) {
      toast.error('名称保存失败', { description: errorText(error) })
    } finally {
      setSavingTitle(false)
    }
  }

  const jumpToMessage = (messageId: string) => {
    setShowMessageHistory(false)
    requestAnimationFrame(() => {
      document.getElementById(`super-assistant-msg-${messageId}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      })
    })
  }

  // 会话右键「重命名会话」保存回写（弹窗内部负责 PATCH 与提示）
  const handleRenameSaved = (updated: SuperConversation) => {
    setConversations(current => current.map(item => item.id === updated.id ? updated : item))
  }

  // 会话右键「助手配置」快捷方式与头部「长期记忆」入口：打开面板并一次性落位到目标 tab。
  // 待审批 tab 的「完整反思」按当前选中会话执行——右键哪行就切到哪行，
  // 保证审批作用域与所见行一致（其余 tab 是全局配置，不切聊天视图）；
  // 头部入口没有行级上下文，conversationId 省略
  const openAssistantConfigTab = (tab: AssistantConfigTab, conversationId?: string | null) => {
    if (tab === 'approval' && conversationId) setSelectedId(conversationId)
    setConfigPendingTab(tab)
    setConfigOpen(true)
    // 移动端抽屉让位（右键为桌面交互，此行为窄屏菜单兜底）
    setSidebarOpen(false)
  }

  // 会话右键「导出会话」：下载完整审计 JSON（含消息与工具调用轨迹）
  const exportConversation = async (item: SuperConversation) => {
    try {
      const payload = await superAssistantApi.exportConversation(item.id)
      const filename = buildConversationExportFilename(item.title, item.id)
      // 下载方式与 steward 会话导出同款：anchor 先挂 body 再 click，
      // headless 环境下未连接的 anchor 不触发浏览器下载事件
      const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], {
        type: 'application/json;charset=utf-8',
      })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      toast.success('会话已导出', { description: filename })
    } catch (error) {
      toast.error('导出失败', { description: errorText(error) })
    }
  }

  // 全局搜索选中结果：切到目标会话；消息命中时登记待定位消息
  const handleSearchSelect = (conversationId: string, messageId?: string) => {
    setSelectedId(conversationId)
    setSidebarOpen(false)
    if (messageId) setPendingJumpId(messageId)
  }

  // 待定位消息在目标会话加载出现后滚动到位
  useEffect(() => {
    if (!pendingJumpId) return
    if (!messages.some(message => message.id === pendingJumpId)) return
    const timer = window.setTimeout(() => {
      document.getElementById(`super-assistant-msg-${pendingJumpId}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      })
      setPendingJumpId(null)
    }, 60)
    return () => window.clearTimeout(timer)
  }, [pendingJumpId, messages])

  const uploadAttachments = async (fileList: FileList | null) => {
    const files = fileList ? Array.from(fileList) : []
    if (!files.length || uploading) return
    let conversation = selectedConversation
    if (!conversation) conversation = await createConversation()
    if (!conversation) return
    const conversationId = conversation.id
    setUploading(true)
    let uploaded = 0
    try {
      for (const file of files) {
        await superAssistantApi.uploadConversationFile(conversationId, file)
        uploaded += 1
      }
      toast.success('附件已上传', { description: '仅当前会话可见' })
    } catch (error) {
      toast.error('附件上传失败', { description: errorText(error) })
    }
    if (uploaded > 0 && selectedIdRef.current === conversationId) {
      try {
        setConversationFiles(await superAssistantApi.conversationFiles(conversationId))
      } catch { /* 附件列表在下次进入会话时刷新 */ }
    }
    setUploading(false)
  }

  const removeAttachment = async (fileId: string) => {
    if (!selectedId) return
    try {
      await superAssistantApi.deleteConversationFile(selectedId, fileId)
      setConversationFiles(current => current.filter(file => file.id !== fileId))
    } catch (error) {
      toast.error('移除附件失败', { description: errorText(error) })
    }
  }

  const queueMessage = (conversationId: string, message: string) => {
    const next = enqueueMessage(queuedByConvRef.current[conversationId] || [], message)
    const updated = { ...queuedByConvRef.current, [conversationId]: next }
    queuedByConvRef.current = updated
    setQueuedByConv(updated)
  }

  const removeQueued = (index: number) => {
    if (!selectedId) return
    const rest = (queuedByConvRef.current[selectedId] || []).filter((_, current) => current !== index)
    const updated = { ...queuedByConvRef.current, [selectedId]: rest }
    queuedByConvRef.current = updated
    setQueuedByConv(updated)
  }

  const dispatchMessage = async (message: string, conversationId: string, modelConfigId: string | null) => {
    const now = new Date().toISOString()
    const tempUserId = `user-${Date.now()}`
    const tempAssistantId = `assistant-${Date.now()}`
    const clearPending = () => setPendingByConv(current => {
      if (!(conversationId in current)) return current
      const next = { ...current }
      delete next[conversationId]
      return next
    })
    setStopping(false)
    clearPending()
    setStreamingIds(current => new Set(current).add(conversationId))
    const buffer: StreamBuffer = {
      messageId: tempAssistantId,
      content: '',
      steps: [],
      status: 'streaming',
      tokenUsage: {},
      thinkingRound: null,
    }
    streamsRef.current.set(conversationId, buffer)
    const applyBuffer = () => {
      if (selectedIdRef.current !== conversationId) return
      setMessages(current => current.map(item => item.id === buffer.messageId
        ? {
            ...item,
            content: buffer.content,
            steps: buffer.steps,
            status: buffer.status,
            token_usage: buffer.tokenUsage,
            thinking_round: buffer.thinkingRound,
          }
        : item))
    }
    if (selectedIdRef.current === conversationId) {
      setMessages(current => [...current,
        { id: tempUserId, conversation_id: conversationId, role: 'user', content: message, status: 'complete', steps: [], token_usage: {}, created_at: now },
        { id: tempAssistantId, conversation_id: conversationId, role: 'assistant', content: '', status: 'streaming', steps: [], token_usage: {}, created_at: now },
      ])
    }
    // 触点一：用户消息实际发出（约 1s 后生成纪要，此时消息已落库）
    summarySchedulerRef.current?.notify(conversationId)
    try {
      await superAssistantApi.streamChat(conversationId, { message, model_config_id: modelConfigId, agent_mode: true }, ({ event, data }) => {
        // 记忆状态是用户级运行时状态而非 tools step：不触碰消息缓冲，
        // 与 text/message_end 完全独立，正文中断绝不影响记忆状态条
        if (event === 'memory_status') {
          const snapshot = parseMemoryStatusEvent(data)
          if (snapshot) setMemoryStatus(snapshot)
        } else if (event === 'thinking') {
          buffer.thinkingRound = Number(data.round) || null
          applyBuffer()
        } else if (event === 'text_delta') {
          buffer.content += String(data.delta || '')
          applyBuffer()
        } else if (event === 'tool_start') {
          buffer.steps = appendToolStart(buffer.steps, {
            toolName: data.toolName,
            arguments: data.arguments,
            toolRunId: data.toolRunId,
          })
          applyBuffer()
        } else if (event === 'tool_confirmation_required') {
          setPendingByConv(current => ({
            ...current,
            [conversationId]: parsePendingConfirmation(data),
          }))
          buffer.steps = patchToolStep(buffer.steps, { toolRunId: data.toolRunId, status: 'awaiting_confirmation' })
          applyBuffer()
        } else if (event === 'tool_result') {
          if (data.toolRunId && typeof data.toolRunId === 'string') decidedToolRunsRef.current.add(data.toolRunId)
          setPendingByConv(current => {
            if (current[conversationId]?.toolRunId !== data.toolRunId) return current
            const next = { ...current }
            delete next[conversationId]
            return next
          })
          buffer.steps = patchToolStep(buffer.steps, { toolRunId: data.toolRunId, status: data.status, preview: data.preview })
          applyBuffer()
        } else if (event === 'message_end') {
          buffer.content = data.message?.content || buffer.content
          buffer.steps = data.message?.steps || buffer.steps
          buffer.tokenUsage = data.message?.tokenUsage || {}
          buffer.status = 'complete'
          applyBuffer()
        } else if (event === 'cancelled') {
          buffer.status = 'cancelled'
          applyBuffer()
        } else if (event === 'error') {
          buffer.content = data.message || '生成失败'
          buffer.status = 'error'
          applyBuffer()
          toast.error('生成失败', { description: data.message })
        }
      })
    } catch (error) {
      if ((error as { status?: number }).status === 409) {
        // 409 单飞护栏：另一端正在生成，本条消息未落库——撤掉乐观行，
        // 对端的回复经轮询到达本端后再发送
        setMessages(current => current.filter(item => item.id !== tempUserId && item.id !== tempAssistantId))
        toast.error('另一端正在生成回复', { description: '当前会话仍有一条回复正在生成，请稍候再发送' })
      } else {
        buffer.content = errorText(error, '生成失败')
        buffer.status = 'error'
        applyBuffer()
        toast.error('生成失败', { description: errorText(error) })
      }
    } finally {
      streamsRef.current.delete(conversationId)
      setStreamingIds(current => {
        const next = new Set(current)
        next.delete(conversationId)
        return next
      })
      setStopping(false)
      clearPending()
      // 触点二：完全响应结束（仅成功轮次）后约 1s 生成纪要；取消/失败轮次不触发
      if (buffer.status === 'complete') summarySchedulerRef.current?.notify(conversationId)
    }
    const queued = shiftQueue(queuedByConvRef.current[conversationId] || [])
    const updatedQueue = { ...queuedByConvRef.current, [conversationId]: queued.rest }
    queuedByConvRef.current = updatedQueue
    setQueuedByConv(updatedQueue)
    if (queued.next) {
      void dispatchMessage(queued.next, conversationId, modelConfigId)
      return
    }
    try {
      if (selectedIdRef.current === conversationId) {
        const [messageRows] = await Promise.all([superAssistantApi.messages(conversationId), refreshConversations()])
        setMessages(messageRows)
      } else {
        await refreshConversations()
      }
    } catch { /* optimistic state remains usable */ }
    if (selectedIdRef.current === conversationId) window.setTimeout(() => senderRef.current?.focus(), 0)
  }

  const send = async (value?: string) => {
    const message = (value ?? input).trim()
    if (!message) return
    // DSH：模型与本体（新建视图）都就绪才可发送/排队——不合格的模型把新发送
    // 挡在本地（读历史与停止不受影响）；builtin 沿用模型目录就绪判定
    if (dshInputActive ? !dshSendReady : models.length === 0) return
    if (runningHere && selectedId) {
      queueMessage(selectedId, message)
      setInput('')
      inputRef.current = ''
      draftsRef.current.set(selectedId, '')
      persistDrafts()
      return
    }
    let conversation = selectedConversation
    if (!conversation) {
      conversation = await createConversation(dshComposing
        ? { executionEngine: pendingEngine, executionOntologyId: pendingOntologyId }
        : undefined)
      if (!conversation) return
    }
    const conversationId = conversation.id
    setInput('')
    inputRef.current = ''
    draftsRef.current.set(conversationId, '')
    draftsRef.current.set(NEW_DRAFT_KEY, '')
    persistDrafts()
    // DSH 会话：输入只建 Run，绝不发进旧 chat 端点
    if (conversationExecutionEngine(conversation) === DSH_ENGINE_KEY) {
      await dispatchDshMessage(message, conversationId)
      return
    }
    await dispatchMessage(message, conversationId, conversation.model_config_id || selectedModelId || null)
  }

  const stop = async () => {
    if (!selectedId || !runningHere || stopping) return
    const dshController = dshControllersRef.current.get(selectedId)
    if (dshController) {
      // DSH：停止 = run cancel（If-Match + 幂等键），SSE 保持打开等状态事件确认
      setStopping(true)
      try { await cancelDshRun(dshController) }
      catch (error) { setStopping(false); toast.error('停止失败', { description: errorText(error) }) }
      return
    }
    setStopping(true)
    try { await superAssistantApi.cancel(selectedId) }
    catch (error) { setStopping(false); toast.error('停止失败', { description: errorText(error) }) }
  }

  /** 失败重试：以同一句提示词重发。仅提供给「尚未成功执行任何工具」的失败轮——
   *  已经跑过工具的失败可能包含写操作，盲目重跑会把副作用再做一次，
   *  由用户看到原因后自行决定是否重新发送 */
  const retryFailedMessage = (assistantMessage: SuperMessage) => {
    const index = messages.findIndex(item => item.id === assistantMessage.id)
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      if (messages[cursor].role === 'user') {
        void send(messages[cursor].content)
        return
      }
    }
  }

  /** 失败消息是否可安全重试：该轮没有已成功执行的工具步骤 */
  const canRetryFailedMessage = (message: SuperMessage) => message.status === 'error'
    && !(message.steps ?? []).some(step => step.status === 'success' || step.status === 'complete')

  const decide = async (decision: 'approve' | 'deny') => {
    const pending = pendingHere
    if (!pending || !selectedId) return
    setPendingDecision(decision)
    try {
      await superAssistantApi.decideToolRun(pending.toolRunId, decision)
      // 决定已提交：登记 run，撤卡后不再被恢复 GET/轮询的迟到响应复活
      decidedToolRunsRef.current.add(pending.toolRunId)
      setPendingByConv(current => {
        if (current[selectedId]?.toolRunId !== pending.toolRunId) return current
        const next = { ...current }
        delete next[selectedId]
        return next
      })
    }
    catch (error) { toast.error('确认失败', { description: errorText(error) }) }
    finally { setPendingDecision(null) }
  }

  // DSH 输入域：仅文本；模型不合格（未选/不可用）或未落地视图缺本体时新发送被阻止，
  // 读历史与停止不受影响——runningHere 下空输入仍呈现停止按钮
  const hasDraft = input.trim().length > 0 && (dshInputActive ? dshSendReady : models.length > 0)
  const canSend = hasDraft
  const showStop = runningHere && !hasDraft

  // ---- 语音听写（本地 SenseVoice 转写，插入策略见 lib/voice/insertion）----
  const voiceSupported = useMemo(() => voiceCaptureSupported(), [])
  const voiceEnabled = useVoicePreferencesStore(state => state.enabled)
  // 插入锚点：录音开始瞬间的光标位置与草稿 revision；转写回来时据此判断
  // 草稿是否被改过（改过则扣留气泡，绝不覆盖用户正在写的内容）
  const voiceAnchorRef = useRef({ cursor: 0, revision: 0 })
  const voiceCursorLiveRef = useRef(0)
  const voiceRevisionRef = useRef(0)
  const voiceComposingRef = useRef(false)
  const composerInputHostRef = useRef<HTMLDivElement | null>(null)
  const [voiceHold, setVoiceHold] = useState<string | null>(null)
  const [pendingCaret, setPendingCaret] = useState<number | null>(null)

  // 草稿 revision：任何 input 变化（键入/程序化替换/转写插入）都计一次；
  // 录音锚点据此判断转写回来时草稿是否被动过（动过即扣留，绝不覆盖）
  useEffect(() => { voiceRevisionRef.current += 1 }, [input])

  const dictation = useVoiceDictation({
    getLanguage: () => useVoicePreferencesStore.getState().language,
    onTranscript: text => {
      const anchor = voiceAnchorRef.current
      if (shouldHoldInsertion(anchor.revision, voiceRevisionRef.current, voiceComposingRef.current)) {
        // 已有暂存时追加而非覆盖：连续两次扣留不丢前一段
        setVoiceHold(current => (current === null ? text : `${current}\n${text}`))
        return
      }
      const plan = insertAtCursor(inputRef.current, anchor.cursor, text)
      setInput(plan.text)
      // 插入后把光标锚点同步到插入文本末尾：下一次听写从新光标处接入，
      // 而不是停留在过期的旧位置（用户反馈：第二段转写插到了最前面）
      setPendingCaret(plan.nextCursor)
    },
  })

  // 光标锚点唯一权威来源是 DOM textarea 的 selectionStart：select 事件
  // 在受控值提交后异步排队且会把 caret 报成末尾，靠事件维护 ref 必输给
  // 这类竞态（用户反馈：第二段转写插到了最前面）。ref 仅作无 DOM 时兜底。
  const getComposerCursor = () => {
    const textarea = composerInputHostRef.current?.querySelector('textarea')
    return textarea ? (textarea.selectionStart ?? voiceCursorLiveRef.current) : voiceCursorLiveRef.current
  }

  // 插入后的光标落点：setState 批次提交完（effect 阶段）再设置 selection，
  // setTimeout 方案会与 React 受控值提交竞争、caret 总被弹回末尾
  useEffect(() => {
    if (pendingCaret === null) return
    const textarea = composerInputHostRef.current?.querySelector('textarea')
    if (textarea) {
      senderRef.current?.focus()
      textarea.setSelectionRange(pendingCaret, pendingCaret)
    }
    setPendingCaret(null)
  }, [pendingCaret, input])

  const startDictation = async () => {
    voiceAnchorRef.current = { cursor: getComposerCursor(), revision: voiceRevisionRef.current }
    await dictation.start()
  }

  const insertHeldTranscript = () => {
    if (voiceHold === null) return
    const plan = insertAtCursor(inputRef.current, getComposerCursor(), voiceHold)
    setInput(plan.text)
    setVoiceHold(null)
    setPendingCaret(plan.nextCursor)
  }

  // ---- 快捷输入（小卡片 + 设置弹窗共用 useQuickInputs 数据源）----
  const quickInputs = useQuickInputs()
  // 用户是否在输入框放置过光标（select 由点击/键入/方向键触发，autoFocus 不触发）：
  // 从未交互则无用户光标，插入语义退化为「拼接到末尾」而非插到开头
  const composerInteractedRef = useRef(false)

  const insertQuickInput = (content: string) => {
    const cursor = composerInteractedRef.current ? getComposerCursor() : inputRef.current.length
    const plan = insertAtCursor(inputRef.current, cursor, content)
    setInput(plan.text)
    setQuickInputOpen(false)
    // 光标落点/焦点回输入框由 pendingCaret effect 统一处理（与语音插入同机制）
    setPendingCaret(plan.nextCursor)
  }

  const handleQuickInputOpenChange = (open: boolean) => {
    setQuickInputOpen(open)
    // 每次打开即刷新：设置弹窗在其它端改过也能拿到最新顺序与内容
    if (open) void quickInputs.refresh()
  }

  // SenderProps 未显式声明原生透传属性，但库内部会转发到内部 textarea
  const senderNativeProps = { autoFocus: true, 'aria-label': '向超级助手发送消息' }
  const placeholder = loading
    ? '正在加载可用模型…'
    : dshInputActive
      ? dshModelChoice === 'missing'
        ? (dshModels.length === 0 && enginesLoaded ? '暂无该引擎兼容的模型，可到「管理模型」配置' : '请先在右上角选择会话模型')
        : dshModelChoice === 'unavailable'
          ? '当前会话模型不可用，请到右上角重新选择'
          : '输入消息；Shift + Enter 换行'
      : modelLoadFailed
        ? '模型列表加载失败，请刷新页面重试'
        : models.length
          ? '输入消息；Shift + Enter 换行'
          : '请先到“模型配置”启用一个文本 LLM'
  const hasMessages = messages.length > 0

  const renderComposer = (prominent = false) => (
    <div className="w-full">
      {/* DSH 输入仅文本：会话附件上传入口整体不渲染 */}
      {!dshInputActive && (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ATTACH_ACCEPT}
          aria-label="选择会话附件文件"
          className="hidden"
          onChange={event => {
            const inputElement = event.currentTarget
            void uploadAttachments(inputElement.files).finally(() => { inputElement.value = '' })
          }}
        />
      )}
      <div
        data-testid="super-assistant-composer"
        className={`relative overflow-visible rounded-xl border border-border bg-card transition-colors focus-within:border-brand focus-within:ring-2 focus-within:ring-ring ${prominent ? 'shadow-sm' : ''}`}
        // 输入框保留浏览器原生右键（剪切/复制/粘贴）：空会话态下输入框位于聊天区
        // 右键菜单宿主内，这里阻断冒泡让 Radix 触发器收不到事件
        onContextMenu={event => event.stopPropagation()}
      >
        {conversationFiles.length > 0 && (
          <div data-testid="super-assistant-attachments" className="flex flex-wrap items-center gap-1.5 border-b border-border px-2.5 py-2">
            {conversationFiles.map(file => (
              <span
                key={file.id}
                title={`${file.filename} · ${formatFileSize(file.size)} · 仅本会话可见`}
                className="inline-flex items-center gap-1 rounded-lg border border-border bg-[var(--color-bg-base)] px-2 py-1 text-[11px] text-[var(--color-text-secondary)]"
              >
                <Paperclip size={11} className="shrink-0 text-[var(--color-text-tertiary)]" />
                <span className="max-w-40 truncate">{file.filename}</span>
                <button
                  type="button"
                  onClick={() => void removeAttachment(file.id)}
                  aria-label={`移除附件 ${file.filename}`}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-danger-bg)] hover:text-[var(--color-danger)] focus-visible:outline-none"
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        {/* slash 命令提示：目录由已启用的外部集成下发，输入 / 即列出全部可选；
            未配置/未启用时目录为空，不出现任何提示；DSH 输入仅文本，不提示命令 */}
        {(() => {
          const slashHints = multicaConfig?.enabled && !dshInputActive
            ? matchSlashCommands(input, multicaConfig.commands)
            : []
          return slashHints.length > 0 && (
            <div data-testid="multica-command-hints" className="flex flex-wrap items-center gap-1.5 border-b border-border px-2.5 py-2">
              <span className="text-xs text-[var(--color-text-tertiary)]">命令</span>
              {slashHints.map(hint => (
                <button
                  key={hint.command}
                  type="button"
                  data-multica-command={hint.command}
                  onClick={() => {
                    setInput(`${slashCommandToken(hint)}${hint.write ? ' ' : ''}`)
                    senderRef.current?.focus()
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-brand-line bg-brand-soft/70 px-2 py-1 text-[11px] text-brand-ink transition-colors hover:border-brand hover:bg-brand-mist focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <code className="font-mono">{slashCommandToken(hint)}</code>
                  <span className="text-brand-ink">{hint.title}{hint.write ? ' · 需确认' : ''}</span>
                </button>
              ))}
            </div>
          )
        })()}
        {queuedHere.length > 0 && (
          <div data-testid="super-assistant-queued-prompt" className="space-y-1 border-b border-border px-2.5 py-2">
            {queuedHere.map((item, index) => (
              <div key={`${item}-${index}`} className="flex items-center gap-2 text-xs text-[var(--color-text-secondary)]">
                <span className="shrink-0 text-xs text-[var(--color-text-tertiary)]">排队</span>
                <span className="min-w-0 flex-1 truncate">{item}</span>
                <button
                  type="button"
                  aria-label="移除排队消息"
                  onClick={() => removeQueued(index)}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
        {voiceHold !== null && (
          <div data-testid="super-assistant-voice-hold" className="flex items-center gap-2 border-b border-border px-2.5 py-2">
            <Mic size={12} className="shrink-0 text-brand" />
            <span className="shrink-0 text-xs text-[var(--color-text-tertiary)]">转写暂存</span>
            <span className="min-w-0 flex-1 truncate text-xs text-[var(--color-text-secondary)]" title={voiceHold}>{voiceHold}</span>
            <button
              type="button"
              onClick={insertHeldTranscript}
              aria-label="插入暂存的转写文本"
              className="h-6 shrink-0 rounded-md border border-brand-line bg-brand-soft/70 px-2 text-[11px] text-brand-ink transition-colors hover:border-brand hover:bg-brand-mist focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              插入
            </button>
            <button
              type="button"
              onClick={() => setVoiceHold(null)}
              aria-label="丢弃暂存的转写文本"
              className="h-6 shrink-0 rounded-md px-2 text-[11px] text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              丢弃
            </button>
          </div>
        )}
        {/* 输入框在录音期间保留可见（cc-haha 式）：草稿不消失，录音条只
            替换底部按钮行，转写文本按光标锚点插入 */}
        <div
          ref={composerInputHostRef}
          className="px-3 pb-1 pt-2.5"
          onSelect={event => {
            // 光标锚点跟踪：select 事件从内部 textarea 冒泡（含点击/方向键移动）；
            // 同时标记「用户放置过光标」——快捷内容据此区分插入锚点与拼接到末尾
            const target = event.target
            if (target instanceof HTMLTextAreaElement) {
              voiceCursorLiveRef.current = target.selectionStart ?? 0
              composerInteractedRef.current = true
            }
          }}
          onCompositionStart={() => { voiceComposingRef.current = true }}
          onCompositionEnd={() => { voiceComposingRef.current = false }}
        >
          <Sender
            ref={senderRef}
            {...senderNativeProps}
            value={input}
            onChange={value => setInput(value)}
            onSubmit={value => { if (canSend) void send(value) }}
            onKeyDown={event => {
              // 自行处理 Enter 提交（保留平台语义）；输入法组合期间的 Enter 不触发发送
              if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              if (canSend) void send()
              return false
            }}
            onCancel={() => void stop()}
            loading={false}
            // 空态主输入框占位符：只指向当下真实存在的入口——斜杠命令仅在
            // 外部集成已启用时提示（未配置时写了也用不了）；空会话没有「本会话附件」可指；
            // DSH 输入仅文本，不提示命令；DSH 模型未就绪时以阻止提示优先
            placeholder={prominent && !loading && !modelLoadFailed && (dshInputActive ? dshSendReady : models.length > 0)
              ? (multicaConfig?.enabled && !dshInputActive ? '输入消息；Shift + Enter 换行 · 输入 / 调用已接入的命令' : '输入消息；Shift + Enter 换行')
              : placeholder}
            disabled={!dshInputActive && models.length === 0}
            autoSize={{ minRows: 1, maxRows: 6 }}
            suffix={false}
            className="w-full"
            style={{ border: 'none', boxShadow: 'none', background: 'transparent' }}
          />
        </div>
        {dictation.phase === 'idle' ? (
        <div className="flex min-h-12 items-center justify-between gap-2 px-2.5 py-2">
          <div className="flex min-w-0 items-center gap-1">
            {!dshInputActive && (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                title="上传会话附件（仅本会话可见）"
                aria-label="上传会话附件"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-brand-ink active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {uploading ? <Loader2 size={16} className="animate-spin" /> : <Paperclip size={16} />}
              </button>
            )}
            {/* 非安全上下文（普通 HTTP）或偏好关闭时整体隐藏；模型未就绪仍显示，
                点击转写时会收到 503 的明确指引 */}
            {voiceSupported && voiceEnabled && (
              <button
                type="button"
                onClick={() => { void startDictation() }}
                disabled={dictation.phase !== 'idle'}
                title="语音输入：点击开始录音，结束后转成文字插入光标处"
                aria-label="语音输入"
                data-testid="super-assistant-voice-button"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-brand-ink active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Mic size={16} />
              </button>
            )}
            {/* 快捷输入：麦克风右侧，卡片列表点击即插入光标处（无光标拼末尾） */}
            <QuickInputMenu
              open={quickInputOpen}
              onOpenChange={handleQuickInputOpenChange}
              items={quickInputs.items}
              loading={quickInputs.loading}
              error={quickInputs.error}
              onRetry={() => void quickInputs.refresh()}
              onInsert={insertQuickInput}
              onOpenSettings={() => {
                setQuickInputOpen(false)
                setQuickInputsSettingsOpen(true)
              }}
            />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {showStop ? (
              <button type="button" onClick={() => void stop()} disabled={stopping} aria-label="停止生成" title="停止生成"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--color-text-primary)] text-white transition-opacity hover:opacity-90 active:scale-[0.98] disabled:opacity-50">
                {stopping ? <Loader2 size={14} className="animate-spin" /> : <Square size={13} fill="currentColor" />}
              </button>
            ) : (
              <button type="button" onClick={() => void send()} disabled={!canSend} aria-label="发送消息" title={runningHere ? '排队下一条' : '发送消息'}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand text-white transition-all hover:bg-brand-deep active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1">
                <Send size={14} />
              </button>
            )}
            <Popover open={showMessageHistory} onOpenChange={setShowMessageHistory}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  disabled={myMessages.length === 0}
                  title="我发送的消息 · 快速跳转"
                  aria-label="查看我发送的消息"
                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${showMessageHistory
                    ? 'border-brand bg-brand-soft text-brand-ink'
                    : 'border-border text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-secondary)]'}`}
                >
                  <List size={15} />
                </button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="end"
                sideOffset={92}
                data-testid="super-assistant-message-history"
                className="w-72 overflow-hidden rounded-lg border-border p-0"
              >
                <div className="flex items-center justify-between border-b border-border px-3 py-2">
                  <span className="text-[11px] font-medium text-[var(--color-text-secondary)]">我发送的消息</span>
                  <span className="text-xs text-[var(--color-text-tertiary)]">点击跳转 · 共 {myMessages.length} 条</span>
                </div>
                <div className="scrollbar-none max-h-64 overflow-y-auto py-1">
                  {[...myMessages].reverse().map((message, index) => (
                    <button
                      type="button"
                      key={message.id}
                      onClick={() => jumpToMessage(message.id)}
                      title={message.content}
                      className="flex w-full items-start gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--color-bg-hover)] focus-visible:bg-[var(--color-bg-hover)] focus-visible:outline-none"
                    >
                      <span className="mt-0.5 shrink-0 font-mono text-[10px] text-[var(--color-text-tertiary)]">#{myMessages.length - index}</span>
                      <span className="min-w-0 flex-1 truncate text-xs text-[var(--color-text-secondary)]">{message.content}</span>
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>
        ) : (
          <VoiceRecordingBar dictation={dictation} onStop={() => { void dictation.finish() }} onCancel={dictation.cancel} />
        )}
      </div>
    </div>
  )

  return (
    /* AI 原生前台外壳：灰画布全幅铺底，右侧主体成为内嵌圆角内容卡，
       画布从侧栏四周延伸包裹卡片（对齐 DESIGN.md 画布/卡片分层，区别于后台 Layout 贴边结构） */
    <div className="relative flex h-full min-h-0 gap-2 overflow-hidden bg-background p-2">
      <WorkbenchSidebar
        conversations={conversations}
        selectedId={selectedId}
        mobileOpen={sidebarOpen}
        onCloseMobile={() => setSidebarOpen(false)}
        onCreate={handleNewConversation}
        onSelect={id => setSelectedId(id)}
        onDelete={id => {
          const conversation = conversations.find(item => item.id === id)
          if (conversation) setDeletingConversation(conversation)
        }}
        onSetArchived={(id, archived) => void setConversationArchived(id, archived)}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenRuleRouting={() => openRoutingView({ tab: 'events', eventId: null, scheduledTaskId: null, scheduledRunId: null })}
        onOpenTasks={() => openTasksView()}
        onOpenNotifications={() => setNotificationsOpen(true)}
        onRename={setRenamingConversation}
        onExport={item => void exportConversation(item)}
        onOpenConfigTab={openAssistantConfigTab}
        onFeedback={() => setTicketOpen(true)}
      />
      <NotificationsDialog
        open={notificationsOpen}
        onClose={() => setNotificationsOpen(false)}
      />
      <TaskInstancesDialog
        open={taskInstancesOpen}
        initialInstanceId={taskInstanceId}
        onClose={() => { setTaskInstancesOpen(false); setTaskInstanceId(null) }}
      />
      {/* 能力拓展（条件挂载的常开弹层，不做 Dialog/DialogTrigger 包裹）：
          入口已自头部图标行迁至聊天区域右键菜单；保存后刷新 multica 配置以同步命令可用性。
          直接透传 async 函数（内部自捕获不抛错）：面板 await onChanged() 才真正
          等命令目录刷新完成，避免包一层箭头把 promise 丢弃成未等待的后台刷新 */}
      {integrationsOpen && (
        <IntegrationsDialog
          onClose={() => setIntegrationsOpen(false)}
          onSaved={handleIntegrationsSaved}
        />
      )}
      <ScheduledTasksDialog
        open={scheduledOpen && !routingView && !decisionsOpen && !tasksView}
        initialTaskId={scheduleId}
        initialRunId={scheduleRunId}
        onOpenAutoLoopEvent={openAutoLoopEvent}
        onClose={() => {
          setScheduledOpen(false)
          setSearchParams(previous => {
            const next = new URLSearchParams(previous)
            next.delete('schedule')
            next.delete('scheduleRun')
            return next
          }, { replace: true })
        }}
        onOpenConversation={id => {
          setSelectedId(id)
          setScheduledOpen(false)
          setSearchParams(previous => {
            const next = new URLSearchParams(previous)
            next.set('conversation', id)
            next.delete('schedule')
            next.delete('scheduleRun')
            return next
          }, { replace: true })
        }}
        onOpenTaskInstance={id => {
          setTaskInstanceId(id)
          setTaskInstancesOpen(true)
        }}
      />
      <QuickInputsDialog
        open={quickInputsSettingsOpen}
        onClose={() => setQuickInputsSettingsOpen(false)}
        items={quickInputs.items}
        onCreate={quickInputs.create}
        onUpdate={quickInputs.update}
        onDelete={quickInputs.remove}
        onReorder={quickInputs.reorder}
      />
      <ConversationSummaryDialog
        open={summaryOpen}
        onClose={() => setSummaryOpen(false)}
        conversationId={selectedId}
        models={models}
        refreshKey={summaryRefreshKey}
      />
      {canUseAutoLoop && routingView && (
        <RuleRoutingDialog
          key={user?.id}
          location={routingView}
          navigationGuard={routingNavigationGuard}
          navigationPending={routingNavigationPending}
          initialDraft={ruleDraft && ruleDraft.owner === user?.id ? ruleDraft.value : null}
          onLocationChange={openRoutingView}
          onOpenDecision={openDecisionItems}
          onClose={closeRoutingView}
          onCloseAutoFocus={event => {
            event.preventDefault()
            focusDialogOpener(routingOpener.current, '[data-workbench-rule-routing]')
            routingOpener.current = null
          }}
        />
      )}
      {canUseAutoLoop && decisionsOpen && <DecisionItemsDialog initialId={decisionId} session={decisionSession} onSelect={id => {
        setSearchParams(previous => { const next = new URLSearchParams(previous); next.delete('decision'); next.delete('decisions'); if (id) next.set('decision', id); else next.set('decisions', '1'); return next }, { replace: true })
      }} onOpenEvent={openAutoLoopEvent} onClose={() => {
        setDecisionsOpen(false)
        setSearchParams(previous => { const next = new URLSearchParams(previous); next.delete('decision'); next.delete('decisions'); return next }, { replace: true })
      }} />}
      {/* 任务中心：地址栏 ?multicaTasks=1 驱动；按账号重建（切账号不留旧数据）。
          「去配置」同页交接给能力拓展：任务中心先卸载再挂能力拓展，二者不叠层 */}
      {canUseAutoLoop && tasksView && (
        <MulticaTasksDialog
          key={user?.id}
          location={tasksView}
          ownerId={user?.id ?? ''}
          viewerIsAdmin={user?.role === 'admin'}
          viewerCanWrite={user?.role === 'admin' || user?.role === 'editor'}
          onLocationChange={openTasksView}
          onClose={closeTasksView}
          onCloseAutoFocus={event => {
            event.preventDefault()
            focusDialogOpener(tasksOpener.current, '[data-workbench-tasks]')
            tasksOpener.current = null
          }}
          onOpenIntegrations={() => { setTasksView(null); setIntegrationsOpen(true); closeTasksView() }}
        />
      )}
      {/* 单一大卡：左聊天区 + 右助手配置面板同卡，内部 1px 分隔线 + 拖拽手柄相接；
          面板展开时聊天列让出 --config-w 宽度（面板本身绝对定位铺右缘），收起时整卡即聊天区 */}
      <section
        style={{ '--config-w': `${configPanelWidth}px` } as React.CSSProperties}
        className={`relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-[var(--color-border)] bg-card shadow-sm motion-reduce:transition-none ${configPanelDragging ? 'transition-none' : 'transition-[padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]'} ${configOpen ? 'lg:pr-[var(--config-w,26rem)]' : 'lg:pr-0'}`}
      >
        <header className="relative z-10 flex h-[4.3125rem] shrink-0 items-center gap-2 border-b border-[var(--color-border)] px-3 sm:px-4">
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            aria-label="打开工作台导航"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:hidden"
          >
            <Menu size={18} />
          </button>
          <div className="min-w-0 flex-1">
            {editingTitle ? (
              /* 点击表单外任意处自动取消更改：焦点离开 form（relatedTarget 不在表单内）即退出编辑；
                 按钮 onMouseDown preventDefault 兼容 Safari——避免点保存/取消时先触发 blur 导致点击丢失 */
              <form
                className="flex max-w-lg items-center gap-1.5"
                onSubmit={event => { event.preventDefault(); void saveTitle() }}
                onBlur={event => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setEditingTitle(false)
                }}
              >
                <input
                  autoFocus
                  value={titleDraft}
                  maxLength={200}
                  onChange={event => setTitleDraft(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Escape') setEditingTitle(false)
                  }}
                  aria-label="编辑会话名称"
                  className="h-9 min-w-0 flex-1 rounded-lg border border-brand bg-[var(--color-bg-base)] px-2.5 text-sm font-semibold text-[var(--color-text-primary)] outline-none ring-2 ring-brand-mist"
                />
                <button type="submit" disabled={savingTitle} aria-label="保存会话名称"
                  onMouseDown={event => event.preventDefault()}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand text-white transition-colors hover:bg-brand-deep disabled:opacity-50">
                  {savingTitle ? <Loader2 size={14} className="animate-spin" /> : <Check size={15} />}
                </button>
                <button type="button" onClick={() => setEditingTitle(false)} aria-label="取消编辑会话名称"
                  title="取消编辑"
                  onMouseDown={event => event.preventDefault()}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-rose-200 bg-rose-50 text-rose-600 transition-colors hover:border-rose-300 hover:bg-rose-100 hover:text-rose-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <X size={14} />
                </button>
              </form>
            ) : (
              <button
                type="button"
                disabled={!selectedConversation}
                onClick={() => {
                  if (!selectedConversation) return
                  setTitleDraft(selectedConversation.title)
                  setEditingTitle(true)
                }}
                title={selectedConversation ? '点击编辑会话名称' : undefined}
                className="group flex max-w-full items-center gap-1.5 rounded-md py-1 text-left text-sm font-semibold text-[var(--color-text-primary)] outline-none transition-colors hover:text-brand-ink focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:text-[var(--color-text-primary)]"
              >
                <span className="truncate">{selectedConversation?.title || '新的超级助手会话'}</span>
                {selectedConversation && <Pencil size={12} className="shrink-0 opacity-0 transition-opacity group-hover:opacity-70 group-focus-visible:opacity-70" />}
              </button>
            )}
          </div>
          {/* 头部五大功能入口（决策事项/会话纪要/项目管理/领域知识/能力拓展）已整体迁入
              聊天区域右键菜单（见 main 内 ContextMenu），头部保留定时任务、能力地图及其右侧入口 */}
          {/* 定时任务入口自侧栏功能项迁至头部图标行（2026-11 用户反馈）：位于能力地图
              左侧，弹窗本体与 ?schedule= 深链不变，样式与能力地图图标同语言；
              窄屏收进「⋯」溢出菜单（标题优先占位），镜像项见下方 Popover */}
          <button
            type="button"
            onClick={() => setScheduledOpen(true)}
            aria-label="定时任务"
            title="定时任务"
            className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-brand-line bg-[var(--color-context-usage-bg)] text-brand-ink transition-colors hover:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex"
          >
            <Clock size={16} aria-hidden="true" />
          </button>
          <Dialog>
            <DialogTrigger asChild>
              <button
                type="button"
                aria-label="查看能力地图"
                title="能力地图"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-brand-line bg-[var(--color-context-usage-bg)] text-brand-ink transition-colors hover:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Layers3 size={16} aria-hidden="true" />
              </button>
            </DialogTrigger>
            <CapabilityMapDialog />
          </Dialog>
          {/* 面板展开时头部宽度吃紧：上下文胶囊仅在 ≥2xl 视口展示（2xl 以上面板展开仍放得下）；
              窄屏（<md）胶囊整体让位，横向空间优先留给标题与模型选择器 */}
          {!loading && selectedConversation && (
            <div className={configOpen ? 'hidden shrink-0 2xl:block' : 'hidden shrink-0 md:block'}>
              <ContextUsage messages={messages} model={dshInputActive ? dshSelectedModel : selectedModel} />
            </div>
          )}
          {/* 引擎徽标：仅 DSH 会话显示（附带绑定本体名），替代模型选择器的位置常显；
              builtin 会话不新增徽标（首版不为平台默认会话引入额外视觉噪音） */}
          {selectedConversation && selectedEngine === DSH_ENGINE_KEY && (
            <span
              data-testid="super-assistant-engine-badge"
              title={`执行引擎：${engineLabelFor(selectedEngine)}（本体：${boundOntologyName ?? boundOntologyId ?? '未绑定'}）`}
              className="inline-flex h-9 min-w-0 shrink-0 items-center gap-1.5 rounded-lg border border-brand-line bg-[var(--color-context-usage-bg)] px-2.5 text-xs text-brand-ink"
            >
              <Zap size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{engineLabelFor(selectedEngine)}</span>
              {boundOntologyName && (
                <span className="max-w-32 truncate text-[var(--color-text-tertiary)]" title={boundOntologyName}>
                  · {boundOntologyName}
                </span>
              )}
            </span>
          )}
          {/* 会话模型下拉：builtin 与 DSH 共用同一入口与「管理模型」跳转项。
              DSH 选项集 = 引擎目录 compatible_model_config_ids 过滤原始启用 LLM 集合
              （无 usage-tags 回退、无默认回落，必须显式选择）；已绑定模型不在兼容集时
              触发器呈现「模型不可用」而非空白 */}
          <Select
            value={dshInputActive ? (dshModelChoice === 'eligible' ? dshBoundModelId ?? '' : '') : selectedModelIdForDisplay}
            onValueChange={value => {
              // 「管理模型」仅作跳转入口：不切换会话模型，直接进入模型配置页
              if (value === MANAGE_MODELS_VALUE) { navigate('/models'); return }
              void changeModel(value)
            }}
            // 未落地新会话视图（selectedId 为 null）同样可选模型：选择暂存为
            // 待生效状态，随懒建/首发携带；流式生成期间锁定（DSH Run 进行中改模型
            // 会被服务端 409 engine_run_in_progress 拒绝，本地先行禁用）
            disabled={runningHere}
          >
            {/* 与左侧「上下文」框同一语言：1px 绿色细边框、浅绿底、无阴影。
                背景直连胶囊同款 token：brand.soft 是纯 var 映射无 alpha 通道，
                bg-brand-soft/80 这类透明度修饰符不生成规则（历史踩坑），var() 直挂才生效。
                Radix 关闭下拉（选中或取消）都会把焦点程序化还给触发器并命中 :focus-visible，
                基础组件的 2px ring 会叠加 1px 边框显得很粗且常驻——ring-0 显式压掉，
                焦点/悬停统一用 1px brand 细边指示，与胶囊框型始终一致，键盘操作同样可见 */}
            <SelectTrigger
              aria-label="会话模型"
              className="h-9 w-36 border-brand-line bg-[var(--color-context-usage-bg)] text-xs shadow-none hover:border-brand focus-visible:ring-0 focus-visible:border-brand sm:w-48 xl:w-60"
            >
              {/* 触发器只显示配置名；底座模型放在选项第二行，不再拼接撑满一行 */}
              <SelectValue placeholder={dshInputActive ? dshModelPlaceholder : models.length === 0 ? '无可用模型' : '选择模型'}>
                {(dshInputActive ? dshSelectedModel : selectedModel)?.name ?? undefined}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(dshInputActive ? dshModels : models).map(model => (
                <SelectItem key={model.id} value={model.id} className="text-xs">
                  <span className="flex min-w-0 flex-col items-start gap-0.5 py-0.5">
                    <span className="max-w-56 truncate">{model.name}</span>
                    {model.models?.[0] && model.name !== model.models[0] && (
                      <span className="max-w-56 truncate text-[11px] text-[var(--color-text-tertiary)]">底座：{model.models[0]}</span>
                    )}
                  </span>
                </SelectItem>
              ))}
              {hasMenuAccess(user, 'models') && (
                <SelectItem value={MANAGE_MODELS_VALUE} className="mt-1 border-t border-border pt-1.5 text-xs">
                  <span className="flex items-center gap-1.5"><Cpu size={13} className="shrink-0 text-brand-ink" /> 管理模型</span>
                </SelectItem>
              )}
            </SelectContent>
          </Select>
          {/* 实时浏览器由旧聊天流的工具链驱动：DSH 输入域（含未落地 DSH 新视图）不提供入口 */}
          {!dshInputActive && (
          <button
            type="button"
            onClick={() => void openBrowser()}
            aria-label={browserDisplay === 'pip' ? '恢复实时浏览器大窗口' : '打开实时浏览器'}
            title={browserDisplay === 'pip' ? '恢复实时浏览器大窗口' : '打开实时浏览器'}
            className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-brand bg-brand-soft text-brand-ink transition-all active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex"
          >
            <Monitor size={15} />
          </button>
          )}
          {/* 长期记忆入口：直达助手配置面板的「记忆」tab（记忆跨会话共享，不绑定当前会话）；
              与定时任务同一档轻量描边——强调色留给实时浏览器/助手配置两个主入口；
              窄屏收进「⋯」溢出菜单，镜像项见下方 Popover */}
          <button
            type="button"
            onClick={() => openAssistantConfigTab('memory')}
            aria-label="长期记忆"
            title="长期记忆"
            data-workbench-memory
            className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-brand-line bg-[var(--color-context-usage-bg)] text-brand-ink transition-colors hover:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex"
          >
            <Brain size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setConfigOpen(value => !value)}
            aria-label={configOpen ? '关闭助手配置' : '打开助手配置'}
            aria-expanded={configOpen}
            title="助手配置"
            className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-brand bg-brand-soft text-brand-ink transition-all active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex"
          >
            <Settings2 size={15} />
          </button>
          {/* 窄屏溢出菜单：定时任务/实时浏览器/长期记忆/助手配置收进「⋯」，标题与模型选择器优先占位 */}
          <Popover open={headerOverflowOpen} onOpenChange={setHeaderOverflowOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label="更多操作"
                aria-expanded={headerOverflowOpen}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-brand bg-brand-soft text-brand-ink transition-all active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:hidden"
              >
                <MoreHorizontal size={16} />
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" side="bottom" sideOffset={8} className="w-44 p-1">
              {/* 五大功能入口（决策事项/会话纪要/项目管理/领域知识/能力拓展）已迁入聊天区域
                  右键菜单，窄屏溢出菜单不再保留对应项；定时任务头部图标 <md 让位标题，镜像于此 */}
              <button
                type="button"
                onClick={() => { setHeaderOverflowOpen(false); setScheduledOpen(true) }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Clock size={15} className="shrink-0 text-brand-ink" />
                定时任务
              </button>
              {!dshInputActive && (
              <button
                type="button"
                onClick={() => { setHeaderOverflowOpen(false); void openBrowser() }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Monitor size={15} className="shrink-0 text-brand-ink" />
                {browserDisplay === 'pip' ? '恢复实时浏览器' : '打开实时浏览器'}
              </button>
              )}
              <button
                type="button"
                onClick={() => { setHeaderOverflowOpen(false); openAssistantConfigTab('memory') }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Brain size={15} className="shrink-0 text-brand-ink" />
                长期记忆
              </button>
              <button
                type="button"
                onClick={() => { setHeaderOverflowOpen(false); setConfigOpen(value => !value) }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Settings2 size={15} className="shrink-0 text-brand-ink" />
                {configOpen ? '关闭助手配置' : '打开助手配置'}
              </button>
            </PopoverContent>
          </Popover>
        </header>

        <ConfigProvider
          theme={{
            algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
            token: { colorPrimary: '#059669', colorLink: '#059669' },
          }}
        >
          <main className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* 记忆运行时状态条（SSE memory_status）：所有状态均明确可见（含未配置），
                与聊天内容独立、不作为生成错误呈现 */}
            {memoryStatus && (
              <div className="flex shrink-0 justify-center px-4 pt-2 sm:px-8">
                <MemoryStatusNotice status={memoryStatus} />
              </div>
            )}
            {kernelRunId && (
              <div className="mx-auto w-full max-w-4xl px-4 pt-3 sm:px-8">
                <KernelRunTaskCard
                  runId={kernelRunId}
                  onRetry={(newRunId) => {
                    const next = new URLSearchParams(searchParams)
                    next.set('run', newRunId)
                    setSearchParams(next, { replace: true })
                  }}
                  onClose={() => {
                    const next = new URLSearchParams(searchParams)
                    next.delete('run')
                    setSearchParams(next, { replace: true })
                  }}
                />
              </div>
            )}
            {/* kernel 长任务列表仅服务旧聊天流会话：DSH 会话的 Run 只经聊天流呈现，
                避免同一 Run 在任务卡与消息流两个区域重复 */}
            {!kernelRunId && selectedId && selectedEngine !== DSH_ENGINE_KEY && <KernelRunList conversationId={selectedId} />}
            {/* 聊天区域右键菜单：头部五大功能入口（决策事项/会话纪要/项目管理/领域知识/能力拓展）
                迁入此处，会话纪要下方追加「提交工单」（复用全站工单弹窗）。
                仅空白处触发——消息气泡与输入框根节点自行 stopPropagation 放行浏览器
                原生菜单（气泡内文本选择/代码块复制的右键不被吞掉）；modal={false} 对齐会话列表
                右键菜单惯例，避免菜单与弹窗同批开合时 react-remove-scroll 的 body 锁竞态。 */}
            <ContextMenu modal={false}>
            {loading ? (
              <div className="flex flex-1 items-center justify-center"><Loader2 size={22} className="animate-spin text-brand-ink" /></div>
            ) : !hasMessages ? (
              <ContextMenuTrigger asChild>
                <div data-testid="super-assistant-chat-area" className="flex flex-1 items-center justify-center px-4 sm:px-8">
                  <div className="relative w-full max-w-3xl -translate-y-14 sm:-translate-y-20">
                    <p className="super-assistant-hero-shimmer absolute inset-x-0 bottom-full z-10 mb-12 pb-1 text-center text-3xl font-semibold tracking-tight sm:text-4xl">
                      SuperAgent 工作空间 2.0
                    </p>
                    {/* 新建会话的执行引擎选择：仅未落地新会话视图（引擎/本体只在
                        创建时提交，落地后只读展示，已保存的空会话不再出现无生效
                        路径的选择器）；目录含 DSH 时才出现，选 DSH 追加绑定本体
                        （可访问本体目录，最后一道权限由后端核对） */}
                    {selectedId === null && dshEngineSelectable && (
                      <div data-testid="super-assistant-engine-picker" className="relative z-10 mb-3 flex w-full flex-wrap items-center justify-center gap-2">
                        <Select
                          value={pendingEngine}
                          onValueChange={value => {
                            setPendingEngine(value || BUILTIN_ENGINE_KEY)
                            // 引擎切换重置待生效模型：DSH 兼容集与 builtin 过滤集不同，
                            // 跨引擎保留旧选择会把不适用配置带进懒建请求
                            setPendingModelId(null)
                            if (value !== DSH_ENGINE_KEY) setPendingOntologyId(null)
                          }}
                        >
                          <SelectTrigger
                            aria-label="执行引擎"
                            data-testid="super-assistant-engine-select"
                            className="h-9 w-40 border-brand-line bg-[var(--color-context-usage-bg)] text-xs shadow-none hover:border-brand focus-visible:ring-0 focus-visible:border-brand"
                          >
                            <SelectValue>{engineLabelFor(pendingEngine)}</SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            {engines.map(engine => (
                              <SelectItem key={engine.key} value={engine.key} className="text-xs">
                                <span className="flex min-w-0 flex-col items-start gap-0.5 py-0.5">
                                  <span className="max-w-56 truncate">{engine.label}</span>
                                  {engine.requires_ontology && (
                                    <span className="max-w-56 truncate text-[11px] text-[var(--color-text-tertiary)]">需绑定本体</span>
                                  )}
                                </span>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {pendingEngine === DSH_ENGINE_KEY && (
                          <>
                            <Select
                              value={pendingOntologyId ?? ''}
                              onValueChange={value => setPendingOntologyId(value || null)}
                            >
                              <SelectTrigger
                                aria-label="绑定本体"
                                data-testid="super-assistant-ontology-select"
                                className="h-9 w-56 border-brand-line bg-[var(--color-context-usage-bg)] text-xs shadow-none hover:border-brand focus-visible:ring-0 focus-visible:border-brand"
                              >
                                <SelectValue placeholder={ontologiesLoading
                                  ? '正在加载本体…'
                                  : ontologiesFailed
                                    ? '本体列表加载失败'
                                    : ontologies.length
                                      ? '选择绑定的本体'
                                      : '暂无可绑定本体'}
                                >
                                  {boundOntologyName ?? undefined}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                {ontologies.map(item => (
                                  <SelectItem key={item.id} value={item.id} className="text-xs">
                                    <span className="flex min-w-0 flex-col items-start gap-0.5 py-0.5">
                                      <span className="max-w-56 truncate">{item.name}</span>
                                      <span className="max-w-56 truncate text-[11px] text-[var(--color-text-tertiary)]">{item.domain}</span>
                                    </span>
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            {ontologiesFailed && (
                              <button
                                type="button"
                                onClick={retryOntologyOptions}
                                className="h-9 shrink-0 rounded-lg border border-brand-line bg-[var(--color-context-usage-bg)] px-2.5 text-xs text-brand-ink transition-colors hover:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                重试
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                    {renderComposer(true)}
                  </div>
                </div>
              </ContextMenuTrigger>
            ) : (
              <ContextMenuTrigger asChild>
                <div
                  data-testid="super-assistant-chat-area"
                  ref={node => { scrollHostRef.current = node }}
                  className="h-full overflow-y-auto"
                  onScroll={event => {
                    if (jumpFlightRef.current) return
                    const node = event.currentTarget
                    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 96
                    stickToBottomRef.current = atBottom
                    setShowJumpToLatest(!atBottom)
                  }}
                >
                  <div className="mx-auto w-full max-w-4xl space-y-8 px-4 pb-10 pt-8 sm:px-8">
                    {messages.map(message => (
                      <ChatMessage
                        key={message.id}
                        message={message}
                        onFillRuleDraft={canUseAutoLoop ? fillRuleDraft : undefined}
                        onRetry={canRetryFailedMessage(message) ? () => retryFailedMessage(message) : undefined}
                      />
                    ))}
                    {pendingHere && <ConfirmationCard pending={pendingHere} busyDecision={pendingDecision} onDecision={decision => void decide(decision)} />}
                    <div ref={messagesEndRef} />
                  </div>
                </div>
              </ContextMenuTrigger>
            )}
            {/* 六项固定顺序：决策事项、项目管理、领域知识、能力拓展、会话纪要、提交工单；
                决策事项保留 canUseAutoLoop 门控与 ?decisions=1 深链；项目管理/领域知识走
                openKaneo()/openWeknora() 一键免登录新标签（入口配置未就绪时退化为就地重试，
                拉取期间菜单项禁用防重复请求）；提交工单复用会话右键「反馈问题」的
                ticketOpen 状态与全站工单弹窗 */}
            <ContextMenuContent data-ctx-menu="super-assistant-chat" className="w-52">
              {canUseAutoLoop && (
                <ContextMenuItem data-ctx-item="decisions" onSelect={() => openDecisionItems()}>
                  <ListChecks size={14} className="shrink-0" /> 决策事项
                </ContextMenuItem>
              )}
              <ContextMenuItem
                data-ctx-item="kaneo"
                disabled={kaneoLoading}
                onSelect={() => { if (kaneoUrl) void openKaneo(); else void refreshKaneo(true) }}
              >
                <SquareKanban size={14} className="shrink-0" /> 项目管理
              </ContextMenuItem>
              <ContextMenuItem
                data-ctx-item="weknora"
                disabled={weknoraLoading}
                onSelect={() => { if (weknoraUrl) void openWeknora(); else void refreshWeknora(true) }}
              >
                <Network size={14} className="shrink-0" /> 领域知识
              </ContextMenuItem>
              <ContextMenuItem data-ctx-item="integrations" onSelect={() => setIntegrationsOpen(true)}>
                <Plug size={14} className="shrink-0" /> 能力拓展
              </ContextMenuItem>
              <ContextMenuItem data-ctx-item="summary" onSelect={() => setSummaryOpen(true)}>
                <ScrollText size={14} className="shrink-0" /> 会话纪要
              </ContextMenuItem>
              <ContextMenuItem data-ctx-item="ticket" onSelect={() => setTicketOpen(true)}>
                <Megaphone size={14} className="shrink-0" /> 提交工单
              </ContextMenuItem>
            </ContextMenuContent>
            </ContextMenu>
            {/* 待决策提醒卡片：聊天区右上角的常驻入口（有需要处理的事项才出现），与右键菜单「决策事项」
                打开同一弹窗；挂在 main 内而非滚动容器，消息滚动时不被带走 */}
            {canUseAutoLoop && <PendingDecisionCard onOpen={() => openDecisionItems()} />}
            {/* 离底较远时的兜底入口：一键回到最新消息（与贴底判定同一 96px 阈值） */}
            {hasMessages && showJumpToLatest && (
              <button
                type="button"
                onClick={jumpToLatest}
                aria-label="回到最新消息"
                className="absolute bottom-4 left-1/2 z-10 flex h-9 -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--color-border)] bg-card px-3.5 text-xs font-medium text-brand-ink shadow-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowDown size={13} className="shrink-0" /> 回到最新
              </button>
            )}
          </main>

          {hasMessages && (
            <footer className="shrink-0 px-4 pb-6 pt-2 sm:px-8">
              <div className="mx-auto max-w-4xl">
                {renderComposer()}
              </div>
            </footer>
          )}
        </ConfigProvider>

        {/* 对话问题导航竖条（对齐 zcode Turn Navigator）：左缘按提问轮次刻度，
            hover 预览、点击定位；刻度不足 2 根或聊天区过窄时组件自身不渲染。
            作为大卡级覆层挂在 section 而非 main：输入框多行撑高 footer 时 main
            被压缩，挂在 main 内的竖条会随其中点上移；section 高度只随视口变化。
            挂载条件与滚动容器严格同帧（!loading && hasMessages）：竖条挂载时
            初测读 scrollHostRef，若早于滚动容器挂载（消息先于 loading 收口返回）
            会读到 null 且此后无重测时机，竖条将永不渲染 */}
        {!loading && hasMessages && (
          <TurnRail items={turnRailItems} scrollHostRef={scrollHostRef} onJump={jumpToTurn} />
        )}

      {/* 助手配置面板：单一大卡内的右侧栏（移动端为卡内覆盖抽屉）。
          initialTab 为右键快捷方式的一次性落位 tab，关闭面板时清空。 */}
      <ConfigurationPanel
        open={configOpen}
        onClose={() => { setConfigOpen(false); setConfigPendingTab(null) }}
        width={configPanelWidth}
        onWidthResize={setConfigPanelWidth}
        onDraggingChange={setConfigPanelDragging}
        skills={skills}
        servers={servers}
        tools={tools}
        models={models}
        refreshSkills={refreshSkills}
        refreshServers={refreshServers}
        refreshTools={refreshTools}
        conversationId={selectedId}
        initialTab={configPendingTab}
        onInitialTabConsumed={() => setConfigPendingTab(null)}
        onOpenWeKnora={() => { void openWeknora() }}
      />
      </section>

      {browserDisplay !== 'closed' && selectedId && (
        <BrowserModal
          key={selectedId}
          conversationId={selectedId}
          mode={browserDisplay}
          onMinimize={() => setBrowserDisplay('pip')}
          onRestore={() => setBrowserDisplay('modal')}
          onClose={() => setBrowserDisplay('closed')}
          errorText={errorText}
          labels={{ assistantName: '超级助手', shortName: '超级助手' }}
          api={superAssistantBrowserApi}
        />
      )}

      <GlobalSearchPalette
        open={searchOpen}
        onOpenChange={setSearchOpen}
        onSelectConversation={handleSearchSelect}
      />

      <ConfirmDialog
        open={deletingConversation !== null}
        title="删除会话"
        description={deletingConversation
          ? `确定删除会话「${deletingConversation.title}」？会话内消息与附件将一并删除。`
          : ''}
        confirmText="删除"
        variant="danger"
        onConfirm={() => void deleteConversation()}
        onClose={() => setDeletingConversation(null)}
      />

      <ConversationRenameDialog
        open={renamingConversation !== null}
        conversation={renamingConversation}
        onClose={() => setRenamingConversation(null)}
        onSaved={handleRenameSaved}
      />

      <TicketFormModal open={ticketOpen} onClose={() => setTicketOpen(false)} />
    </div>
  )
}
