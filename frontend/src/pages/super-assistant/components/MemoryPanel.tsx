import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Brain, Check, ExternalLink, Loader2, Plus, RefreshCw, Search, Trash2 } from 'lucide-react'

import {
  superAssistantApi,
  type MemoryRecallItem,
  type MemorySettings,
  type MemorySource,
  type MemoryStatus,
} from '@/api/superAssistant'
import type { ModelConfig } from '@/types/ontology'
import { toast } from 'sonner'
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Button, buttonVariants } from '@/components/ui/Button'
import { useAuthStore } from '@/stores/authStore'
import {
  memoryStatusPresentation,
  memoryStatusSnapshot,
} from '@/components/assistant-widget/logic'
import { MemoryStatusNotice } from '@/components/assistant-widget/MemoryStatusNotice'
import { useDebouncedValue } from '@/utils/useDebouncedValue'
import { formatDateTime } from '@/utils/datetime'
import { errorText } from './assistantPanelUtils'
import { SettingSwitch } from './SettingSwitch'
import {
  MemorySourceDetail,
  MemorySourceStatusTag,
  MemoryTrackNotice,
  type MemoryKeepReference,
} from './MemorySourceDetail'
import {
  FORGET_SOURCE_DESCRIPTION,
  MEMORY_NETWORK_ERROR_TEXT,
  MEMORY_REQUEST_TIMEOUT_TEXT,
  MEMORY_TRACK_INTERVAL_MS,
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
  memorySourceDraftValid,
  memorySourceInProgress,
  memorySourceRoleLabel,
  memoryTrackSettled,
  memoryWebUrl,
  mergeMemorySources,
  recallItemsForSource,
  recallItemsWithoutSources,
  trackedAfterPoll,
  type MemoryTrackKind,
  type MemoryTrackedSource,
} from './memoryPanelLogic'

/** 状态轮询：仅面板打开时进行，每 5s 一拍、最多 12 拍（有界）；
 *  仍处理中可手动刷新（手动刷新会重置轮询预算）；关闭/卸载面板即清理 */
const STATUS_POLL_INTERVAL_MS = 5000
const MAX_STATUS_POLLS = 12
/** 按 ID 跟踪：每 3s 检查一次用户刚新增/刚请求遗忘的来源，次数上限见 memoryPanelLogic */
const SOURCE_PAGE_SIZE = 20
/** 有界请求：来源详情/列表/状态检查是轻量读，到期即按「没拿到结果」处理，不让转圈无限挂着 */
const REQUEST_TIMEOUT_MS = 8000
/** 召回：后端全链预算约 5s，客户端留出网络余量 */
const RECALL_TIMEOUT_MS = 12000
/** 写请求（记住/忘记/重试）：后端在事务提交后同步等待后台派发，最长 15s 才返回；
 *  客户端等待须留出余量。到期不代表未受理——忘记/重试按 ID 核对，新建去看刷新后的列表。 */
const WRITE_TIMEOUT_MS = 20000
/** Radix Select 不接受空串 value：未指定模型用哨兵值映射 */
const NO_MODEL_VALUE = '__none__'

interface MemoryDetailRequest {
  loading: boolean
  error: string | null
}

/** 有界请求失败的统一文案：超时/断网与业务错误分开陈述，不把「没拿到结果」说成空结果 */
function requestErrorText(error: unknown, fallback: string): string {
  if (isTimeoutRequest(error)) return MEMORY_REQUEST_TIMEOUT_TEXT
  if (isNetworkRequest(error)) return MEMORY_NETWORK_ERROR_TEXT
  return errorText(error, fallback)
}

/** 确认弹窗里引用的来源摘要：让用户在遮罩下仍能核对要忘记的是哪一条 */
function sourceExcerpt(content: string, maxLength = 80): string {
  const text = content.trim()
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

/** 详情/跟踪轮询响应的形态校验：不符按请求失败处理，异常负载不进入来源 overlay */
function requireMemorySource(source: MemorySource | null | undefined): MemorySource {
  if (!source || typeof source.id !== 'string' || typeof source.status !== 'string') {
    throw new Error('来源详情响应异常')
  }
  return source
}

/**
 * Hindsight 长期记忆面板（配置面板「记忆」tab，替换旧 MemoryTab）：
 * - 设置：用户级启用开关（人人可改）+ 平台共享的自动提炼模型（仅管理员可改）；
 *   手动记住与召回不依赖该模型；
 * - 状态：SSE 之外的兜底轮询（有界），pending/failed/最近同步时间可见；
 * - 来源：从已提交用户消息自动提炼的候选 + 手动记住/追加更正/按来源忘记
 *   （异步，绝不提示已忘记）/重试；用户刚新增或刚请求遗忘的来源按 ID 有界跟踪到终态；
 * - 召回：Hindsight 检索命中展示，每条命中可按 ID「查看来源」（含分页之外的来源），
 *   在内联详情里确认「忘记此来源」。
 * 记忆用户级共享：删除会话不影响已沉淀记忆；旧 auto-accept/palace/distill 主 UI 已退役。
 */
export default function MemoryPanel({ active, models }: { active: boolean; models: ModelConfig[] }) {
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')
  const [settings, setSettings] = useState<MemorySettings | null>(null)
  const [draftEnabled, setDraftEnabled] = useState(false)
  const [draftModelId, setDraftModelId] = useState<string | null>(null)
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)

  const [status, setStatus] = useState<MemoryStatus | null>(null)
  const statusPollRoundRef = useRef(0)
  const [statusRefreshing, setStatusRefreshing] = useState(false)

  // 来源：分页列表保存顺序与页内快照；overlay 保存每个 ID 的最新快照——列表页、
  // 详情、变更响应与跟踪轮询都经 mergeMemorySources 合入，旧响应无法复活已遗忘来源
  const [sources, setSources] = useState<MemorySource[]>([])
  const [sourceOverlay, setSourceOverlay] = useState<Record<string, MemorySource>>({})
  const sourcesSeqRef = useRef(0)
  const [totalSources, setTotalSources] = useState(0)
  const [sourcesLoading, setSourcesLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [sourcesError, setSourcesError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const debouncedQuery = useDebouncedValue(query, 400)
  const debouncedQueryRef = useRef('')
  const [busyAction, setBusyAction] = useState<string | null>(null)

  // 召回项「查看来源」：按 ID 加载详情，内联展开在所点的召回项下
  const [detailTarget, setDetailTarget] = useState<{ itemId: string; sourceId: string } | null>(null)
  const [detailRequests, setDetailRequests] = useState<Record<string, MemoryDetailRequest>>({})
  const detailSeqRef = useRef(new Map<string, number>())

  // 按 ID 跟踪：用户刚新建/刚请求遗忘的来源，有界检查到终态
  const [tracked, setTracked] = useState<Record<string, MemoryTrackedSource>>({})
  const trackedRef = useRef(tracked)
  const pollingRef = useRef(new Set<string>())

  const [rememberOpen, setRememberOpen] = useState(false)
  const [correctionTarget, setCorrectionTarget] = useState<MemorySource | null>(null)
  /** 从某来源详情点「记住要保留的内容」时的原来源：保存结果挂到它名下做保留验证 */
  const [keepOriginId, setKeepOriginId] = useState<string | null>(null)
  const [keepsByOrigin, setKeepsByOrigin] = useState<Record<string, string[]>>({})
  const [draftContent, setDraftContent] = useState('')
  const [submittingSource, setSubmittingSource] = useState(false)
  const [forgetTarget, setForgetTarget] = useState<MemorySource | null>(null)

  // 召回：请求序号拒绝旧请求回写；已提交查询供受理/落定后的同一查询重查
  const [recallQuery, setRecallQuery] = useState('')
  const [recallItems, setRecallItems] = useState<MemoryRecallItem[] | null>(null)
  /** 召回失败提示：响应 state 非 ready 时保留 message，不把空 items 当成功空结果 */
  const [recallError, setRecallError] = useState<string | null>(null)
  const [recallLoading, setRecallLoading] = useState(false)
  const recallSeqRef = useRef(0)
  const recallAbortRef = useRef<AbortController | null>(null)
  const committedRecallQueryRef = useRef<string | null>(null)

  const capableModels = useMemo(() => memoryCapableModels(models), [models])
  const settingsDirty = settings !== null
    && (settings.enabled !== draftEnabled || (isAdmin && settings.model_config_id !== draftModelId))
  const automaticReady = settings?.automatic_ready ?? false
  const platformModelLabel = memoryModelLabel(models, settings?.model_config_id)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const [loadedSettings, loadedStatus] = await Promise.all([
          superAssistantApi.memorySettings(),
          superAssistantApi.memoryStatus(),
        ])
        if (!alive) return
        // 宽容解析（与会话纪要字段同规）：响应体形态不符时保持未加载态，
        // 不让记忆面板的异常负载击穿整个工作台渲染
        if (loadedSettings && typeof loadedSettings.enabled === 'boolean') {
          setSettings(loadedSettings)
          setDraftEnabled(loadedSettings.enabled)
          setDraftModelId(loadedSettings.model_config_id ?? null)
        }
        if (loadedStatus && typeof loadedStatus.state === 'string') setStatus(loadedStatus)
      } catch (error) {
        toast.error('记忆设置加载失败', { description: requestErrorText(error, '操作失败') })
      } finally {
        if (alive) setSettingsLoaded(true)
      }
    })()
    return () => { alive = false }
  }, [])

  const mergeSources = useCallback((incoming: readonly MemorySource[]) => {
    setSourceOverlay(current => mergeMemorySources(current, incoming))
  }, [])

  /** 写入结果不明确时按 ID 核对；未拿到对应来源的快照则返回 null */
  const readSourceQuietly = async (sourceId: string): Promise<MemorySource | null> => {
    try {
      const source = requireMemorySource(await superAssistantApi.memorySource(sourceId, { timeout: REQUEST_TIMEOUT_MS }))
      return source.id === sourceId ? source : null
    } catch {
      return null
    }
  }

  const refreshStatus = useCallback(async (manual = false) => {
    if (manual) setStatusRefreshing(true)
    try {
      const next = await superAssistantApi.memoryStatus()
      if (next && typeof next.state === 'string') setStatus(next)
      if (manual) statusPollRoundRef.current = 0
    } catch { /* 轮询失败静默：下一拍或手动刷新自愈 */ }
    finally {
      if (manual) setStatusRefreshing(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    statusPollRoundRef.current = 0
    const timer = window.setInterval(() => {
      if (statusPollRoundRef.current >= MAX_STATUS_POLLS) return
      statusPollRoundRef.current += 1
      void refreshStatus()
    }, STATUS_POLL_INTERVAL_MS)
    return () => {
      window.clearInterval(timer)
      statusPollRoundRef.current = 0
    }
  }, [active, refreshStatus])

  const loadSources = useCallback(async (offset: number, searchQuery: string) => {
    const seq = ++sourcesSeqRef.current
    if (offset === 0) setSourcesLoading(true)
    else setLoadingMore(true)
    try {
      const page = await superAssistantApi.memorySources({
        limit: SOURCE_PAGE_SIZE,
        offset,
        ...(searchQuery ? { query: searchQuery } : {}),
      }, { timeout: REQUEST_TIMEOUT_MS })
      // 过期响应：已被更新的一轮加载取代，不回写
      if (seq !== sourcesSeqRef.current) return
      // 宽容解析：items/total 缺失时按空页处理，异常负载不击穿渲染
      const items = Array.isArray(page?.items) ? page.items : []
      mergeSources(items)
      setSources(current => (offset === 0 ? items : [...current, ...items]))
      setTotalSources(typeof page?.total === 'number' ? page.total : (offset === 0 ? items.length : 0))
      setSourcesError(null)
    } catch (error) {
      if (seq !== sourcesSeqRef.current) return
      if (offset === 0) setSourcesError(requestErrorText(error, '记忆来源加载失败'))
    } finally {
      if (seq === sourcesSeqRef.current) {
        setSourcesLoading(false)
        setLoadingMore(false)
      }
    }
  }, [mergeSources])

  useEffect(() => {
    debouncedQueryRef.current = debouncedQuery
    void loadSources(0, debouncedQuery.trim())
  }, [loadSources, debouncedQuery])

  const requestRecall = useCallback(async (rawQuery: string, options: { background?: boolean } = {}) => {
    const trimmed = rawQuery.trim()
    if (!trimmed) return
    recallAbortRef.current?.abort()
    const controller = new AbortController()
    recallAbortRef.current = controller
    const seq = ++recallSeqRef.current
    if (!options.background) committedRecallQueryRef.current = trimmed
    setRecallLoading(true)
    setRecallError(null)
    try {
      const result = await superAssistantApi.searchMemory(trimmed, {
        signal: controller.signal,
        timeout: RECALL_TIMEOUT_MS,
      })
      // 过期响应：已被更新的召回取代，旧结果绝不回写
      if (seq !== recallSeqRef.current) return
      setRecallItems(Array.isArray(result?.items) ? result.items : [])
      // 响应携带召回链路状态：非 ready 时保留失败信息，空 items 不是成功空结果
      if (result && typeof result.state === 'string' && result.state !== 'ready') {
        setRecallError(typeof result.message === 'string' && result.message
          ? result.message
          : `记忆召回暂不可用（${result.state}）`)
      }
    } catch (error) {
      if (seq !== recallSeqRef.current || controller.signal.aborted) return
      const text = requestErrorText(error, '记忆召回失败')
      setRecallError(text)
      // 后台重查失败只内联提示（已展示的结果仍有效）；用户主动召回失败再弹提示
      if (!options.background) toast.error('记忆召回失败', { description: text })
    } finally {
      if (seq === recallSeqRef.current) setRecallLoading(false)
    }
  }, [])

  /** 一轮来源异步刷新：同步列表与「同一已提交查询」的召回结果。遗忘受理与跟踪落定后调用，
   *  引用该来源的旧召回项由 tombstone 过滤当场撤下；重查走请求序号，迟到的旧响应被丢弃。 */
  const refreshRound = useCallback(() => {
    void loadSources(0, debouncedQueryRef.current.trim())
    const committed = committedRecallQueryRef.current
    if (committed) void requestRecall(committed, { background: true })
  }, [loadSources, requestRecall])

  const runRecall = () => {
    if (!recallQuery.trim() || recallLoading) return
    // 新查询与旧来源详情无关：收起详情，避免它脱离召回项单独滞留
    setDetailTarget(null)
    void requestRecall(recallQuery)
  }

  const loadSourceDetail = useCallback(async (sourceId: string) => {
    const seq = (detailSeqRef.current.get(sourceId) ?? 0) + 1
    detailSeqRef.current.set(sourceId, seq)
    setDetailRequests(current => ({ ...current, [sourceId]: { loading: true, error: null } }))
    try {
      const source = requireMemorySource(await superAssistantApi.memorySource(sourceId, { timeout: REQUEST_TIMEOUT_MS }))
      // 过期响应：同一位来源已有更新的请求，不回写
      if (detailSeqRef.current.get(sourceId) !== seq) return
      mergeSources([source])
      setDetailRequests(current => ({ ...current, [sourceId]: { loading: false, error: null } }))
    } catch (error) {
      if (detailSeqRef.current.get(sourceId) !== seq) return
      setDetailRequests(current => ({
        ...current,
        [sourceId]: { loading: false, error: requestErrorText(error, '来源详情加载失败') },
      }))
    }
  }, [mergeSources])

  const toggleSourceDetail = (itemId: string, sourceId: string) => {
    // 同一召回项内的同一来源再点一次即收起；换项/换来源则把详情移过去
    const collapsing = detailTarget?.itemId === itemId && detailTarget.sourceId === sourceId
    setDetailTarget(collapsing ? null : { itemId, sourceId })
    // 每次展开都按 ID 重验：拿到最新状态，也用于确认遗忘终态
    if (!collapsing) void loadSourceDetail(sourceId)
  }

  /** 跟踪落定后的提示：遗忘只认后台核实的「已遗忘」；新建只说处理完成——能否召回
   *  以「记忆召回」里 source_ids 的实际命中为准，不冒称已验证。 */
  const settleTracked = useCallback((kind: MemoryTrackKind, source: MemorySource) => {
    if (kind === 'forget') {
      toast.success('来源已遗忘', { description: '后台已确认该来源及其沉淀出的相关记忆已清理' })
    } else if (source.status === 'dead') {
      toast.error('记忆来源处理失败', { description: source.error || '自动重试已用尽，可在来源卡片上人工重试' })
    } else if (source.status === 'synced') {
      toast.success('来源已处理完成', { description: '能否召回以「记忆召回」的实际命中为准' })
    }
    // 落定后再查一轮：遗忘终态反映到召回与列表；新建来源则用于确认它能否被召回
    refreshRound()
  }, [refreshRound])

  const pollTracked = useCallback(async (item: MemoryTrackedSource) => {
    if (pollingRef.current.has(item.id)) return
    pollingRef.current.add(item.id)
    let settledSource: MemorySource | null = null
    let failure: string | null = null
    try {
      const source = requireMemorySource(await superAssistantApi.memorySource(item.id, { timeout: REQUEST_TIMEOUT_MS }))
      mergeSources([source])
      if (memoryTrackSettled(item.kind, source)) settledSource = source
    } catch (error) {
      failure = requestErrorText(error, '来源状态刷新失败')
    } finally {
      pollingRef.current.delete(item.id)
    }
    const outcome = { settled: settledSource !== null, error: failure }
    setTracked(current => {
      const latest = current[item.id]
      // 已不再等待（落定，或检查次数用尽后转 unconfirmed）的条目不回写本轮结果
      if (!latest || latest.state !== 'waiting') return current
      return { ...current, [item.id]: trackedAfterPoll(latest, outcome) }
    })
    if (settledSource) settleTracked(item.kind, settledSource)
  }, [mergeSources, settleTracked])

  useEffect(() => { trackedRef.current = tracked }, [tracked])

  // 按 ID 跟踪轮询：仅面板打开时进行，每拍检查所有等待中的来源；次数用尽即停（有界）
  useEffect(() => {
    if (!active) return
    let stopped = false
    let inFlight = false
    const tick = async () => {
      if (inFlight || stopped) return
      const pending = Object.values(trackedRef.current).filter(item => item.state === 'waiting')
      if (pending.length === 0) return
      inFlight = true
      try {
        await Promise.all(pending.map(item => pollTracked(item)))
      } finally {
        inFlight = false
      }
    }
    const timer = window.setInterval(() => { void tick() }, MEMORY_TRACK_INTERVAL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [active, pollTracked])

  /** 登记跟踪。settled 用于写接口直接带回终态的情况（幂等重放，或后台在响应
   *  返回前已完成处理）：不必再等，直接记为已落定。 */
  const startTracking = useCallback((id: string, kind: MemoryTrackKind, settled = false) => {
    setTracked(current => {
      const next = addTrackedSource(current, { id, kind })
      return settled ? { ...next, [id]: { ...next[id], state: 'settled' } } : next
    })
  }, [])

  /** 写入结果不明确时按 ID 核对；只有来源状态确认受理后才执行 onAccepted。 */
  const confirmWriteResult = async (
    sourceId: string,
    options: {
      title: string
      isAccepted: (snapshot: MemorySource) => boolean
      onAccepted: (snapshot: MemorySource) => void
      notAcceptedText: string
    },
  ) => {
    const confirmed = await readSourceQuietly(sourceId)
    if (confirmed && options.isAccepted(confirmed)) {
      options.onAccepted(confirmed)
      return
    }
    toast.error(options.title, {
      description: confirmed
        ? options.notAcceptedText
        : '暂时无法核对来源状态，请稍后刷新确认后再操作',
    })
  }

  /** 手动重新检查：重置计数并立刻查一次，之后仍由轮询接手 */
  const recheckTracked = (id: string) => {
    const kind = tracked[id]?.kind ?? 'create'
    startTracking(id, kind)
    void pollTracked({ id, kind, polls: 0, state: 'waiting', error: null })
  }

  const saveSettings = async () => {
    if (!settingsDirty || savingSettings) return
    setSavingSettings(true)
    try {
      const saved = await superAssistantApi.updateMemorySettings(memorySettingsPatchBody({
        enabled: draftEnabled,
        modelConfigId: draftModelId,
        isAdmin,
      }))
      setSettings(saved)
      setDraftEnabled(saved.enabled)
      if (isAdmin) setDraftModelId(saved.model_config_id ?? null)
      toast.success('记忆设置已保存', {
        description: isAdmin ? '模型能力由后端在保存时校验' : '跨会话记忆开关已更新',
      })
      void refreshStatus(true)
    } catch (error) {
      toast.error('记忆设置保存失败', { description: requestErrorText(error, '操作失败') })
    } finally {
      setSavingSettings(false)
    }
  }

  const openRemember = (originId: string | null = null) => {
    setCorrectionTarget(null)
    setKeepOriginId(originId)
    setDraftContent('')
    setRememberOpen(true)
  }

  const openCorrection = (source: MemorySource) => {
    setCorrectionTarget(source)
    setKeepOriginId(null)
    setDraftContent('')
    setRememberOpen(true)
  }

  const submitSource = async () => {
    if (!memorySourceDraftValid(draftContent) || submittingSource) return
    const originId = keepOriginId
    setSubmittingSource(true)
    try {
      const body = correctionTarget
        ? { content: draftContent.trim(), correction_of: correctionTarget.id }
        : { content: draftContent.trim() }
      const created = await superAssistantApi.createMemorySource(body, { timeout: WRITE_TIMEOUT_MS })
      mergeSources([created])
      setSources(current => (current.some(item => item.id === created.id) ? current : [created, ...current]))
      // 新来源刚入队：按 ID 跟踪到处理完成/失败，终态由后台给出
      startTracking(created.id, 'create')
      if (originId && !correctionTarget) {
        setKeepsByOrigin(current => ({ ...current, [originId]: [...(current[originId] ?? []), created.id] }))
      }
      toast.success(correctionTarget ? '更正已提交' : '已加入记忆来源', {
        description: correctionTarget
          ? '更正内容会作为新来源沉淀，并关联原来源'
          : originId
            ? '内容将作为独立来源处理；处理完成后重新召回，确认能命中再忘记原来源'
            : '内容将随后台处理为长期记忆，完成前状态显示「待处理」',
      })
      setRememberOpen(false)
      setCorrectionTarget(null)
      setKeepOriginId(null)
      setDraftContent('')
    } catch (error) {
      if (isTimeoutRequest(error)) {
        // 新建没有 ID 可核对：刷新列表让已落库的来源（若有）自己出现。草稿保留，
        // 但提醒先确认再重试，避免重复保存
        void loadSources(0, debouncedQueryRef.current.trim())
        toast.error(correctionTarget ? '更正结果未确认' : '记住结果未确认', {
          description: '请求超时。来源列表已刷新：请先确认其中是否已有这条内容，再决定是否重试，避免重复保存',
        })
        return
      }
      toast.error(correctionTarget ? '更正提交失败' : '记住失败', {
        description: requestErrorText(error, '操作失败'),
      })
    } finally {
      setSubmittingSource(false)
    }
  }

  /** 遗忘受理后的统一落点：写接口响应、或超时后按 ID 核对拿到的，都是变更后的权威快照。
   *  forgetting → 登记跟踪，立即撤下引用它的旧召回项并重查同一已提交查询；
   *  forgotten（幂等重放，或后台在响应前已完成清理）→ 直接按终态落定。 */
  const acceptForget = (accepted: MemorySource) => {
    mergeSources([accepted])
    const settled = accepted.status === 'forgotten'
    startTracking(accepted.id, 'forget', settled)
    if (settled) {
      settleTracked('forget', accepted)
      return
    }
    toast.success('已提交忘记请求', {
      description: '该来源产生的相关记忆将在后台一并清理，后台核实后状态变为「已遗忘」',
    })
    refreshRound()
  }

  const forgetSource = async () => {
    const target = forgetTarget
    // 以 overlay 里的最新快照为准：受理前若已进入遗忘，不再重复提交
    const latest = target ? (sourceOverlay[target.id] ?? target) : null
    if (!target || !latest || busyAction) return
    if (!canForgetMemorySource(latest)) {
      setForgetTarget(null)
      return
    }
    setBusyAction(`${target.id}:forget`)
    try {
      let next: MemorySource | null = null
      try {
        next = await superAssistantApi.deleteMemorySource(target.id, { timeout: WRITE_TIMEOUT_MS })
      } catch (error) {
        if (!isTimeoutRequest(error)) {
          toast.error('忘记请求失败', { description: requestErrorText(error, '操作失败') })
          return
        }
      }
      if (next?.id === target.id && isMemorySourceTombstone(next.status)) {
        acceptForget(next)
      } else {
        await confirmWriteResult(target.id, {
          title: '忘记请求未确认',
          isAccepted: snapshot => isMemorySourceTombstone(snapshot.status),
          onAccepted: acceptForget,
          notAcceptedText: '该来源尚未进入遗忘，可重试',
        })
      }
    } finally {
      setBusyAction(null)
      setForgetTarget(null)
    }
  }

  const retrySource = async (source: MemorySource) => {
    if (busyAction) return
    const acceptRetry = (next: MemorySource) => {
      mergeSources([next])
      startTracking(next.id, 'create')
      toast.success('已重新提交处理', { description: '等待后台处理，完成后状态更新' })
    }
    setBusyAction(`${source.id}:retry`)
    try {
      acceptRetry(await superAssistantApi.retryMemorySource(source.id, { timeout: WRITE_TIMEOUT_MS }))
    } catch (error) {
      if (!isTimeoutRequest(error)) {
        toast.error('重试失败', { description: requestErrorText(error, '操作失败') })
        return
      }
      await confirmWriteResult(source.id, {
        title: '重试未确认',
        isAccepted: snapshot => memorySourceInProgress(snapshot.status),
        onAccepted: acceptRetry,
        notAcceptedText: '请求超时，该来源尚未重新入队，可重试',
      })
    } finally {
      setBusyAction(null)
    }
  }

  const statusPresentation = status ? memoryStatusPresentation(status.state) : null
  const consoleUrl = isAdmin ? memoryWebUrl(settings?.web_url) : null

  /** 一键免密进入控制台：先同步开空白标签保住用户手势（await 后再
      window.open 会被弹窗拦截），再领一次性票据导航到平台中继；中继在
      服务端登录控制面并把会话 cookie 透传给浏览器。失败时关闭空白页并
      如实提示——原生地址直开（控制台自带密钥登录）仍是可用兜底。 */
  const openConsole = useCallback(async () => {
    const popup = window.open('', '_blank')
    try {
      const { redirect_url } = await superAssistantApi.createMemoryConsoleEntry()
      const entryUrl = new URL(redirect_url, window.location.origin).toString()
      if (!popup) {
        // 弹窗被拦截：当前标签跳转，免密体验保持完整
        window.location.href = entryUrl
        return
      }
      popup.opener = null
      popup.location.href = entryUrl
    } catch (error) {
      popup?.close()
      toast.error('记忆控制台免密进入失败，可右键新标签打开后手工输入密钥', {
        description: errorText(error),
      })
    }
  }, [])
  const handleConsoleClick = useCallback((event: React.MouseEvent) => {
    // 中键/修饰键/右键保留 <a> 原生行为，落到控制台密钥登录页作手动兜底
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    void openConsole()
  }, [openConsole])

  const listSources = useMemo(
    () => sources
      .map(source => sourceOverlay[source.id] ?? source)
      // 已遗忘来源不再列出（与后端列表一致）；终态由跟踪确认后经 toast 告知
      .filter(source => source.status !== 'forgotten'),
    [sources, sourceOverlay],
  )
  // 已进入遗忘的来源 ID：引用它们的召回项当场撤下（渲染期过滤，状态落盘即生效）
  const tombstonedIds = useMemo(() => {
    const ids = new Set<string>()
    for (const source of Object.values(sourceOverlay)) {
      if (isMemorySourceTombstone(source.status)) ids.add(source.id)
    }
    return ids
  }, [sourceOverlay])
  const visibleRecallItems = useMemo(
    () => (recallItems === null ? null : recallItemsWithoutSources(recallItems, tombstonedIds)),
    [recallItems, tombstonedIds],
  )
  const anchoredItemVisible = detailTarget !== null
    && (visibleRecallItems?.some(item => item.id === detailTarget.itemId) ?? false)

  /** 来源详情（内联于召回项下；召回项撤下后脱离它单独展示，用于确认遗忘终态） */
  const renderSourceDetail = (sourceId: string, standalone: boolean) => {
    const request = detailRequests[sourceId]
    const keeps: MemoryKeepReference[] = (keepsByOrigin[sourceId] ?? [])
      .map(id => sourceOverlay[id])
      .filter((keep): keep is MemorySource => Boolean(keep))
      .map(keep => ({
        source: keep,
        recalled: visibleRecallItems?.some(item => item.source_ids.includes(keep.id)) ?? false,
      }))
    return (
      <MemorySourceDetail
        source={sourceOverlay[sourceId] ?? null}
        loading={request?.loading ?? false}
        error={request?.error ?? null}
        tracked={tracked[sourceId] ?? null}
        siblingItems={recallItemsForSource(visibleRecallItems, sourceId, detailTarget?.itemId ?? null)}
        keeps={keeps}
        standalone={standalone}
        busy={busyAction !== null}
        onRetryLoad={() => void loadSourceDetail(sourceId)}
        onClose={() => setDetailTarget(null)}
        onForget={source => setForgetTarget(source)}
        onCorrect={source => openCorrection(source)}
        onRememberKeep={() => openRemember(sourceId)}
        onRecheck={() => recheckTracked(sourceId)}
        onRequery={() => {
          const committed = committedRecallQueryRef.current
          if (committed) void requestRecall(committed, { background: true })
        }}
      />
    )
  }

  const recallItemsShown = visibleRecallItems?.length ?? 0

  // 保存按钮只渲染一处：管理员在「平台共享模型」行（一并保存开关与模型），
  // 普通用户在「自动提炼」行（只保存自己的开关）
  const saveSettingsButton = (
    <button
      type="button"
      onClick={() => void saveSettings()}
      disabled={!settingsDirty || savingSettings}
      data-testid="memory-settings-save"
      className="flex min-h-9 shrink-0 items-center gap-1 rounded-lg bg-brand px-3 text-xs font-medium text-white hover:bg-brand-deep disabled:opacity-50"
    >
      {savingSettings ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
      保存
    </button>
  )

  return (
    <div className="grid gap-3" data-testid="memory-panel">
      {/* 设置：用户级开关 + 平台共享模型（仅管理员可改）+ 自动提炼可用性，三者分开陈述 */}
      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-4" data-testid="memory-settings">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-medium text-[var(--color-text-primary)]">长期记忆（Hindsight）</p>
            <p className="mt-0.5 text-[10px] leading-4 text-[var(--color-text-tertiary)]">
              当前用户全部超级助手对话共享；记忆独立于会话，删除会话不会清除已沉淀内容
            </p>
          </div>
          {!settingsLoaded ? (
            <Loader2 size={16} className="shrink-0 animate-spin text-[var(--color-text-tertiary)]" />
          ) : (
            <SettingSwitch
              ariaLabel={draftEnabled ? '停用长期记忆' : '启用长期记忆'}
              checked={draftEnabled}
              busy={false}
              onToggle={() => setDraftEnabled(value => !value)}
            />
          )}
        </div>
        <dl className="mt-3 grid gap-2.5 text-[11px] leading-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <dt className="font-medium text-[var(--color-text-primary)]">跨会话记忆（我的开关）</dt>
              <dd className="mt-0.5 text-[var(--color-text-tertiary)]" data-testid="memory-switch-state">
                {!settings
                  ? '正在加载…'
                  : !settings.enabled
                    ? '已关闭：不再保存新记忆（含手动记住），也不参与召回；已保存的记忆保留'
                    : automaticReady
                      ? '已开启，自动提炼可用：从已提交的用户消息里识别长期偏好、决定与任务进展，并非每条消息都会记忆'
                      : '已开启，但自动提炼暂不可用：平台共享模型尚未就绪，待管理员配置；手动记住与召回不受影响'}
              </dd>
            </div>
            {!isAdmin && saveSettingsButton}
          </div>
          <div className="border-t border-[var(--color-border)] pt-2.5">
            <dt className="font-medium text-[var(--color-text-primary)]">平台共享模型（管理员配置）</dt>
            {isAdmin ? (
              <>
                <dd>
                  <div className="mt-1.5 flex items-center gap-2">
                    <Select
                      value={draftModelId ?? NO_MODEL_VALUE}
                      onValueChange={value => setDraftModelId(value === NO_MODEL_VALUE ? null : value)}
                    >
                      <SelectTrigger aria-label="平台共享模型" className="min-h-9 min-w-0 flex-1 px-2 text-xs">
                        <SelectValue placeholder={capableModels.length ? '选择平台共享模型' : '暂无可用模型'} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NO_MODEL_VALUE}>未指定</SelectItem>
                        {capableModels.map(model => (
                          <SelectItem key={model.id} value={model.id}>
                            <span className="max-w-56 truncate">{model.name}</span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {saveSettingsButton}
                  </div>
                </dd>
                <dd className="mt-1.5 text-[var(--color-text-tertiary)]">
                  {capableModels.length === 0
                    ? '暂无 openai / compatible 提供方的启用 LLM，请先在「模型配置」准备模型'
                    : '全局生效：所有用户的自动提炼都使用该模型。手动记住与召回不依赖它，保存时由后端校验模型能力'}
                </dd>
              </>
            ) : (
              <dd className="mt-0.5 flex items-center gap-1.5">
                <span className="text-[var(--color-text-primary)]" data-testid="memory-platform-model-value">
                  {settings ? (platformModelLabel ?? '尚未指定') : '正在加载…'}
                </span>
                <span className="text-[var(--color-text-tertiary)]">· 只用于自动提炼，手动记住与召回不依赖它</span>
              </dd>
            )}
          </div>
        </dl>
        {isAdmin && (
          <div className="mt-3 border-t border-[var(--color-border)] pt-3">
            {consoleUrl ? (
              <a
                href={consoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
                data-testid="memory-web-entry"
                onClick={handleConsoleClick}
              >
                <ExternalLink size={12} aria-hidden="true" />
                打开 Hindsight
              </a>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled
                data-testid="memory-web-entry"
              >
                <ExternalLink size={12} aria-hidden="true" />
                打开 Hindsight
              </Button>
            )}
            <p className="mt-1.5 text-[10px] leading-4 text-[var(--color-text-tertiary)]">
              {consoleUrl
                ? '在新标签页免密打开原生管理控制台，仅管理员可见；中键/右键可直开并手工登录'
                : settingsLoaded
                  ? '尚未配置 Hindsight Web 地址，请在部署配置中设置 HINDSIGHT_WEB_URL'
                  : '正在加载 Hindsight Web 地址…'}
            </p>
          </div>
        )}
      </section>

      {/* 状态：SSE 之外的兜底轮询（有界），手动刷新始终可用 */}
      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-4" data-testid="memory-status-card">
        <div className="flex items-center justify-between gap-2">
          {status ? (
            <MemoryStatusNotice status={memoryStatusSnapshot(status)} />
          ) : (
            <span className="text-xs text-[var(--color-text-tertiary)]">记忆状态加载中…</span>
          )}
          <button
            type="button"
            onClick={() => void refreshStatus(true)}
            disabled={statusRefreshing}
            aria-label="刷新记忆状态"
            title="刷新记忆状态"
            data-testid="memory-status-refresh"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-secondary)] disabled:opacity-50"
          >
            {statusRefreshing ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
          </button>
        </div>
        {status && (
          <p className="mt-2 text-[10px] leading-4 text-[var(--color-text-tertiary)]">
            待处理 {status.pending_count} · 失败 {status.failed_count} · 最近同步 {formatDateTime(status.last_synced_at)}
          </p>
        )}
        {status && status.state === 'unconfigured' && (
          <p className="mt-1 text-[10px] leading-4 text-[var(--color-text-tertiary)]">
            {status.message || '开启长期记忆后即可手动记住与召回；自动提炼另需管理员指定平台共享模型'}
          </p>
        )}
        {status && statusPresentation?.tone === 'warn' && status.message && (
          <p className="mt-1 text-[10px] leading-4 text-[var(--color-warning)]" title={status.message}>
            {status.message}
          </p>
        )}
      </section>

      {/* 来源：自动提炼候选 + 手动记住 */}
      <section className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-[11px] font-semibold text-[var(--color-text-primary)]">
            记忆来源
            <span className="ml-1 text-[10px] font-normal tabular-nums text-[var(--color-text-tertiary)]">共 {totalSources} 条</span>
          </h4>
          <button
            type="button"
            onClick={() => openRemember()}
            aria-label="手动记住"
            data-testid="memory-remember-open"
            className="flex min-h-8 items-center gap-1 rounded-lg bg-brand px-2.5 text-xs font-medium text-white hover:bg-brand-deep"
          >
            <Plus size={12} /> 记住
          </button>
        </div>
        <input
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder="筛选来源内容…"
          aria-label="筛选记忆来源"
          className="min-h-9 w-full rounded-lg border border-[var(--color-border)] bg-transparent px-3 text-xs outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        {sourcesLoading && (
          <div className="p-8 text-center text-xs text-[var(--color-text-tertiary)]"><Loader2 size={16} className="mx-auto animate-spin" /></div>
        )}
        {sourcesError && (
          <div className="rounded-xl border border-dashed border-[var(--color-border)] p-6 text-center text-xs text-[var(--color-text-tertiary)]">
            {sourcesError}
            <button type="button" onClick={() => void loadSources(0, debouncedQuery.trim())} className="ml-2 text-brand-ink hover:underline">重试</button>
          </div>
        )}
        {!sourcesLoading && !sourcesError && listSources.length === 0 && (
          <div className="rounded-xl border border-dashed border-[var(--color-border)] p-8 text-center text-xs text-[var(--color-text-tertiary)]">
            <Brain size={20} className="mx-auto mb-2" />
            {debouncedQuery.trim()
              ? '没有匹配的来源'
              : '暂无记忆来源。开启自动提炼后，会从已提交的用户消息里识别长期偏好、决定与任务进展；也可以点「记住」手动添加'}
          </div>
        )}
        {listSources.map(source => (
          <article key={source.id} data-testid="memory-source-item" className="rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="rounded bg-brand-soft px-1.5 py-0.5 text-[10px] text-brand-ink">{memorySourceRoleLabel(source)}</span>
              <MemorySourceStatusTag source={source} />
              {source.correction_of && (
                <span className="rounded bg-[var(--color-bg-base)] px-1.5 py-0.5 text-[10px] text-[var(--color-text-tertiary)]" title={`更正于来源 ${source.correction_of}`}>
                  更正
                </span>
              )}
              <span className="ml-auto text-[10px] text-[var(--color-text-tertiary)]" title={`发生时间 ${formatDateTime(source.occurred_at)}`}>
                {formatDateTime(source.occurred_at ?? source.created_at)}
              </span>
            </div>
            <p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-[var(--color-text-primary)]">{source.content}</p>
            {source.error && (
              <p className="mt-1 text-[10px] leading-4 text-[var(--color-danger)]" title={source.error}>{source.error}</p>
            )}
            <MemoryTrackNotice tracked={tracked[source.id]} onRecheck={() => recheckTracked(source.id)} />
            <div className="mt-2 flex flex-wrap justify-end gap-1">
              {canRetryMemorySource(source) && (
                <button
                  type="button"
                  onClick={() => void retrySource(source)}
                  disabled={busyAction !== null}
                  data-testid="memory-source-retry"
                  className="flex min-h-7 items-center gap-1 rounded-md border border-[var(--color-border)] px-2 text-[11px] text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] disabled:opacity-50"
                >
                  {busyAction === `${source.id}:retry` ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
                  重试
                </button>
              )}
              <button
                type="button"
                onClick={() => openCorrection(source)}
                data-testid="memory-source-correct"
                className="flex min-h-7 items-center gap-1 rounded-md border border-[var(--color-border)] px-2 text-[11px] text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)]"
              >
                更正
              </button>
              {canForgetMemorySource(source) && (
                <button
                  type="button"
                  onClick={() => setForgetTarget(source)}
                  aria-label="按来源忘记"
                  data-testid="memory-source-forget"
                  className="flex min-h-7 items-center gap-1 rounded-md px-2 text-[11px] text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-danger-bg)] hover:text-[var(--color-danger)]"
                >
                  {busyAction === `${source.id}:forget` ? <Loader2 size={11} className="animate-spin" /> : <Trash2 size={11} />}
                  忘记
                </button>
              )}
            </div>
          </article>
        ))}
        {!sourcesLoading && hasMoreSources(listSources.length, totalSources) && (
          <button
            type="button"
            onClick={() => void loadSources(listSources.length, debouncedQuery.trim())}
            disabled={loadingMore}
            data-testid="memory-load-more"
            className="min-h-9 rounded-lg border border-[var(--color-border)] text-xs text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] disabled:opacity-50"
          >
            {loadingMore ? '加载中…' : `加载更多（还有 ${Math.max(0, totalSources - listSources.length)} 条）`}
          </button>
        )}
      </section>

      {/* 召回：Hindsight 检索；每条命中可按 ID 查看来源并从详情发起忘记 */}
      <section className="grid gap-2">
        <h4 className="text-[11px] font-semibold text-[var(--color-text-primary)]">记忆召回</h4>
        <div className="flex gap-2">
          <input
            value={recallQuery}
            onChange={event => setRecallQuery(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') runRecall() }}
            placeholder="输入问题，查看会召回哪些记忆…"
            aria-label="记忆召回查询"
            className="min-h-9 min-w-0 flex-1 rounded-lg border border-[var(--color-border)] bg-transparent px-3 text-xs outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <button
            type="button"
            onClick={runRecall}
            disabled={!recallQuery.trim() || recallLoading}
            aria-label="召回记忆"
            data-testid="memory-recall-run"
            className="flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-[var(--color-border)] px-3 text-xs text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] disabled:opacity-50"
          >
            {recallLoading ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
            召回
          </button>
        </div>
        {recallError && recallItemsShown === 0 && (
          <p role="status" className="rounded-lg border border-[var(--color-warning)] bg-[var(--color-warning-bg)] p-3 text-[11px] leading-5 text-[var(--color-warning)]">
            {recallError}
          </p>
        )}
        {recallItemsShown > 0 && recallError && (
          <p role="status" className="text-[10px] leading-4 text-[var(--color-warning)]" title={recallError}>{recallError}</p>
        )}
        {recallItemsShown > 0 && (
          <p className="text-[11px] leading-4 text-[var(--color-text-secondary)]">候选结果按相关性排列，可打开来源核对。</p>
        )}
        {visibleRecallItems !== null && recallItemsShown === 0 && !recallError && (
          <p className="rounded-lg border border-dashed border-[var(--color-border)] p-4 text-center text-[11px] text-[var(--color-text-tertiary)]">
            {(recallItems?.length ?? 0) > 0 ? '引用的来源均已进入遗忘，相关结果已撤下' : '没有命中的记忆'}
          </p>
        )}
        {/* 所挂靠的召回项已撤下（遗忘受理）：详情脱离召回项单独保留，用于确认遗忘终态 */}
        {detailTarget && !anchoredItemVisible && (
          <div className="mt-1">{renderSourceDetail(detailTarget.sourceId, true)}</div>
        )}
        {visibleRecallItems?.map(item => {
          const expandedSourceId = detailTarget?.itemId === item.id ? detailTarget.sourceId : null
          return (
            <article key={item.id} data-testid="memory-recall-item" className="rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-3">
              <p className="whitespace-pre-wrap text-xs leading-5 text-[var(--color-text-primary)]">{item.text}</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-[var(--color-text-tertiary)]">
                <span>
                  {item.type} · 来源 {item.source_ids.length} 条
                  {item.occurred_start ? ` · ${formatDateTime(item.occurred_start)}` : ''}
                </span>
                {item.source_ids.map((sourceId, index) => {
                  const snapshot = sourceOverlay[sourceId]
                  const expanded = expandedSourceId === sourceId
                  return (
                    <button
                      key={sourceId}
                      type="button"
                      onClick={() => toggleSourceDetail(item.id, sourceId)}
                      aria-expanded={expanded}
                      aria-label={`查看来源 ${index + 1}`}
                      title={sourceId}
                      data-testid="memory-recall-source"
                      data-state={expanded ? 'open' : 'closed'}
                      className="rounded border border-[var(--color-border)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      来源 {index + 1}{snapshot ? ` · ${memorySourceRoleLabel(snapshot)}` : ''}
                    </button>
                  )
                })}
              </div>
              {expandedSourceId && (
                <div className="mt-2">{renderSourceDetail(expandedSourceId, false)}</div>
              )}
            </article>
          )
        })}
      </section>

      {/* 手动记住 / 追加更正 / 保留同源有用内容共用弹窗 */}
      <Dialog open={rememberOpen} onOpenChange={value => { if (!value) { setRememberOpen(false); setCorrectionTarget(null); setKeepOriginId(null) } }}>
        <DialogContent className="w-[min(92vw,28rem)]">
          <DialogHeader className="mb-0">
            <DialogTitle className="text-sm">{correctionTarget ? '追加更正' : '记住'}</DialogTitle>
            {correctionTarget && (
              <DialogDescription className="mt-0.5 text-[10px] leading-4">
                更正会作为新来源沉淀并关联原来源；原来源产生的记忆在被清理前继续生效
              </DialogDescription>
            )}
            {!correctionTarget && keepOriginId && (
              <DialogDescription className="mt-0.5 text-[10px] leading-4" data-testid="memory-keep-hint">
                把需要保留的内容写成独立来源。保存并等它处理完成后，重新召回确认能命中，再回来忘记原来源。
              </DialogDescription>
            )}
          </DialogHeader>
          <textarea
            value={draftContent}
            onChange={event => setDraftContent(event.target.value)}
            rows={4}
            aria-label={correctionTarget ? '更正内容' : '要记住的内容'}
            placeholder={correctionTarget ? '写出更正后的内容…' : '要记住的内容，例如：部署评审安排在每周四下午'}
            className="mt-3 w-full rounded-lg border border-[var(--color-border)] bg-transparent p-3 text-xs leading-5 outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <button
            type="button"
            onClick={() => void submitSource()}
            disabled={!memorySourceDraftValid(draftContent) || submittingSource}
            data-testid="memory-submit-source"
            className="mt-4 flex min-h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-brand text-xs font-medium text-white hover:bg-brand-deep disabled:opacity-50"
          >
            {submittingSource ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            {correctionTarget ? '提交更正' : '保存'}
          </button>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={forgetTarget !== null}
        title="忘记此来源"
        description={forgetTarget && (
          <>
            <span className="mb-2 block break-words font-medium text-[var(--color-text-primary)]">
              要忘记的来源：{sourceExcerpt(forgetTarget.content) || '（原文已清除）'}
            </span>
            {FORGET_SOURCE_DESCRIPTION}
          </>
        )}
        confirmText="忘记"
        variant="danger"
        loading={busyAction?.endsWith(':forget') ?? false}
        onConfirm={() => { void forgetSource() }}
        onClose={() => setForgetTarget(null)}
      />
    </div>
  )
}
