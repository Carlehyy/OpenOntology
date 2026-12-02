import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient, type QueryFilters } from '@tanstack/react-query'
import { Kanban, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { superAssistantApi, type MulticaProfilesResult, type MulticaTaskCard, type MulticaTaskStatus } from '@/api/superAssistant'
import { Alert } from '@/components/ui/Alert'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { EmptyState, LoadingState } from '@/components/ui/LoadingState'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DialogShell } from './AssistantConfiguration'
import MulticaTaskBoard from './MulticaTaskBoard'
import MulticaTaskDetail from './MulticaTaskDetail'
import MulticaTaskProblemAlert, { TASK_TOUCH_BUTTON } from './MulticaTaskProblemAlert'
import {
  STALE_ISSUE_NOTICE, TASKS_BOARD_LOCATION, TASK_STATUSES, TASK_STATUS_LABEL,
  isMulticaTaskStatus, multicaTasksOwnerKey, multicaTasksQueryKey, resolveRequestedIssue, resolveTaskScope,
  taskFailure, taskIssueRevision, taskWriteFailure, taskWriteProblem, type MulticaTasksLocation,
} from '../multicaTaskModel'

interface TaskMove {
  profileId: string
  revision: number
  issueId: string
  issueRevision: number
  title: string
  from: MulticaTaskStatus
  target: MulticaTaskStatus | null
}

/** 窄屏全屏铺满（与规则路由弹窗同规格）：安全区留白、关闭钮触控尺寸；桌面固定高度，
 *  看板列与详情在内容区内各自滚动 */
const CONTENT_CLASS = 'h-[min(90dvh,52rem)] max-md:left-0 max-md:top-0 max-md:h-dvh max-md:max-h-none max-md:w-full max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none max-md:border-0 max-md:pb-[env(safe-area-inset-bottom)] max-md:pt-[env(safe-area-inset-top)] max-md:[&>button:last-child]:size-11'

interface MulticaTasksDialogProps {
  /** 地址栏请求的位置（弹窗挂载期间非 null）；详情只有在与当前生效 profile/版本一致时才会打开 */
  location: MulticaTasksLocation
  ownerId: string
  viewerIsAdmin: boolean
  viewerCanWrite: boolean
  onLocationChange: (location: MulticaTasksLocation) => void
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
  /** 未配置/无权限态的「去配置」：同页切到能力拓展弹窗（任务中心先让位，不叠层） */
  onOpenIntegrations: () => void
}

export default function MulticaTasksDialog({
  location, ownerId, viewerIsAdmin, viewerCanWrite, onLocationChange, onClose, onCloseAutoFocus, onOpenIntegrations,
}: MulticaTasksDialogProps) {
  const queryClient = useQueryClient()
  const surfaceRef = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  const writeInFlight = useRef(false)
  const [writing, setWriting] = useState(false)
  const [move, setMove] = useState<TaskMove | null>(null)
  const moveOpener = useRef<HTMLElement | null>(null)
  const [writeProblem, setWriteProblem] = useState<ReturnType<typeof taskWriteFailure> | null>(null)
  const [moveNeedsRefresh, setMoveNeedsRefresh] = useState(false)

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  // 打开详情的卡片：返回看板时焦点回到它
  const returnFocusRef = useRef<HTMLButtonElement | null>(null)
  const previousIssueRef = useRef<string | null>(null)
  const staleHandledRef = useRef<string | null>(null)
  const [staleNotice, setStaleNotice] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  // 关闭 / 切换账号：取消在飞请求并丢弃缓存。下次打开按当时生效的 profile 重新取数，
  // 旧 profile 或旧账号的任务不得经缓存复活（查询均消费 signal，卸载即中止请求）。
  // 处理推迟到微任务，且只动「此刻已无观察者」的旧键查询：React 严格模式会在同一提交内
  // 模拟一次卸载再同步重挂，重挂后的查询仍带观察者，清出缓存会让观察者落到孤儿查询上，
  // 后续刷新/取消都找不到它；真实卸载或切账号时旧键下已无观察者，才会被清掉。
  useEffect(() => {
    const inactive: QueryFilters = { queryKey: multicaTasksOwnerKey(ownerId), predicate: query => query.getObserversCount() === 0 }
    return () => {
      queueMicrotask(() => {
        void queryClient.cancelQueries(inactive)
        queryClient.removeQueries(inactive)
      })
    }
  }, [queryClient, ownerId])

  // 每次打开都重新读取 profile 目录：按当下的生效 profile 定位任务，不沿用上次的缓存。
  // 窗口重新获得焦点时一并复核——配置在别处被切换/修改后，旧详情不得继续按旧数据源展示。
  const profiles = useQuery({
    queryKey: multicaTasksQueryKey(ownerId, 'profiles'),
    queryFn: ({ signal }) => superAssistantApi.multicaProfiles({ signal }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnMount: 'always',
  })
  const { refetch: refetchProfiles } = profiles
  const profilesProblem = profiles.error ? taskFailure(profiles.error) : null
  const scope = useMemo(() => profiles.data ? resolveTaskScope(profiles.data) : null, [profiles.data])
  const profile = scope?.kind === 'ready' ? scope.profile : null

  const requested = useMemo(() => profile ? resolveRequestedIssue(location, profile) : null, [location, profile])
  const detailIssueId = requested?.kind === 'detail' ? requested.issueId : null
  const canWrite = viewerCanWrite && profile?.kind === 'custom' && profile.enabled && profile.token_set && !profiles.isError
  const activeMove = canWrite && !detailIssueId && move?.profileId === profile?.id && move?.revision === profile?.revision ? move : null
  // 切换来源或离开看板后舍弃提议，回到原配置时也须重新选中任务。
  if (move && (!profile || move.profileId !== profile.id || move.revision !== profile.revision || detailIssueId || !canWrite)) setMove(null)

  const isCurrentSource = useCallback((profileId: string, revision: number) => {
    if (!mounted.current) return false
    const data = queryClient.getQueryData<MulticaProfilesResult>(multicaTasksQueryKey(ownerId, 'profiles'))
    const current = data && resolveTaskScope(data)
    return current?.kind === 'ready' && current.profile.id === profileId && current.profile.revision === revision
  }, [queryClient, ownerId])

  // Ref 拦截同一帧的重复提交，状态用于刷新按钮、表单及弹窗的交互反馈。
  const beginWrite = () => {
    if (!canWrite || !profile || refreshing || profiles.isFetching || writeInFlight.current || !isCurrentSource(profile.id, profile.revision)) return false
    writeInFlight.current = true
    setWriting(true)
    return true
  }
  const endWrite = () => {
    writeInFlight.current = false
    if (mounted.current) setWriting(false)
  }
  const reportSourceChange = (problem: ReturnType<typeof taskWriteFailure>) => {
    if (!mounted.current) return
    setWriteProblem(problem)
    setMoveNeedsRefresh(true)
    void refetchProfiles()
  }

  const requestMove = (card: MulticaTaskCard, target: MulticaTaskStatus | null, trigger: HTMLElement | null) => {
    if (!canWrite || !profile || !isMulticaTaskStatus(card.status) || !isCurrentSource(profile.id, profile.revision)) return
    const issueRevision = taskIssueRevision(card)
    if (issueRevision === null || writeInFlight.current || moveNeedsRefresh || refreshing || profiles.isFetching) return
    if (target !== null && (!isMulticaTaskStatus(target) || target === card.status)) return
    moveOpener.current = trigger
    setWriteProblem(null)
    setMoveNeedsRefresh(false)
    setMove({ profileId: profile.id, revision: profile.revision, issueId: card.id, issueRevision, title: card.title, from: card.status, target })
  }

  const submitMove = async () => {
    const target = activeMove?.target
    if (!activeMove || !target || target === activeMove.from || !beginWrite()) return
    const submitted = activeMove
    try {
      const result = await superAssistantApi.updateMulticaTaskStatus(submitted.issueId, {
        profile_id: submitted.profileId,
        revision: submitted.revision,
      }, { status: target, expected_revision: submitted.issueRevision })
      if (!isCurrentSource(submitted.profileId, submitted.revision)) {
        reportSourceChange(taskWriteProblem('source-changed-after-write'))
        return
      }
      if (typeof result?.id !== 'string' || result.id.toLowerCase() !== submitted.issueId.toLowerCase()
        || result.status !== target || (taskIssueRevision(result) ?? 0) <= submitted.issueRevision) {
        setWriteProblem(taskWriteProblem('unknown'))
        setMoveNeedsRefresh(true)
        return
      }
      // 只刷新受影响的两列，不假设任务会落在当前已加载的页内。
      await Promise.all([submitted.from, target].map(status => queryClient.resetQueries({
        queryKey: multicaTasksQueryKey(ownerId, 'tasks', submitted.profileId, submitted.revision, status),
        exact: true,
      })))
      if (isCurrentSource(submitted.profileId, submitted.revision)) toast.success('任务状态已在 Multica 保存')
    } catch (error) {
      if (!mounted.current) return
      const problem = taskWriteFailure(error)
      if (problem.kind === 'source-changed' || problem.kind === 'source-changed-after-write') reportSourceChange(problem)
      else if (!isCurrentSource(submitted.profileId, submitted.revision)) reportSourceChange(taskWriteProblem('source-changed-after-write'))
      else {
        setWriteProblem(problem)
        setMoveNeedsRefresh(problem.kind === 'unknown' || problem.kind === 'issue-conflict')
      }
    } finally {
      if (mounted.current) setMove(null)
      endWrite()
    }
  }

  // 深链任务与当前生效 profile/版本不符（或只带 UUID）：不打开详情、不发详情请求，回到看板并说明。
  // 同一条过期链接只处理一次；地址栏清理后位置变为看板，记录随之清空。
  useEffect(() => {
    if (requested?.kind !== 'stale') {
      staleHandledRef.current = null
      return
    }
    const key = `${location.issueId}|${location.profileId}|${location.revision}`
    if (staleHandledRef.current === key) return
    staleHandledRef.current = key
    setStaleNotice(STALE_ISSUE_NOTICE[requested.reason])
    onLocationChange(TASKS_BOARD_LOCATION)
  }, [requested, location, onLocationChange])

  // 从详情回到看板：焦点回到打开它的卡片；卡片已不在看板（子任务链路/列表变化）时落内容区
  useEffect(() => {
    const previous = previousIssueRef.current
    previousIssueRef.current = detailIssueId
    if (!previous || detailIssueId) return
    const opener = returnFocusRef.current
    returnFocusRef.current = null
    if (opener?.isConnected) opener.focus()
    else surfaceRef.current?.focus()
  }, [detailIssueId])

  const refresh = useCallback(async () => {
    if (writeInFlight.current) return
    setRefreshing(true)
    try {
      // 核对配置之后再刷新；详情保留现有内容，不能因重新读取而丢失评论草稿。
      const refreshed = await refetchProfiles()
      if (refreshed.isError || !mounted.current) return
      await Promise.all([
        queryClient.resetQueries({ queryKey: multicaTasksQueryKey(ownerId, 'tasks') }, { throwOnError: true }),
        queryClient.refetchQueries({ queryKey: multicaTasksQueryKey(ownerId, 'task'), type: 'active' }),
        queryClient.resetQueries({ queryKey: multicaTasksQueryKey(ownerId, 'comments') }),
      ])
      if (mounted.current) setMoveNeedsRefresh(false)
    } catch {
      // 具体的读取错误由各列显示；有不确定的写入结果时继续锁定移动。
    } finally {
      if (mounted.current) setRefreshing(false)
    }
  }, [refetchProfiles, queryClient, ownerId])

  const openTask = (issueId: string, opener: HTMLButtonElement | null) => {
    if (!profile || writeInFlight.current) return
    if (opener) returnFocusRef.current = opener
    setStaleNotice(null)
    onLocationChange({ issueId, profileId: profile.id, revision: profile.revision })
  }

  const notice = staleNotice ? (
    <div className="shrink-0 px-4 pt-3 sm:px-5">
      <Alert
        role="status"
        variant="warning"
        onDismiss={() => setStaleNotice(null)}
        dismissLabel="关闭提示"
        data-testid="multica-tasks-stale-notice"
      >
        {staleNotice}
      </Alert>
    </div>
  ) : null

  let content
  if (profiles.isLoading) {
    content = (
      <div role="status" className="flex min-h-0 flex-1 flex-col">
        <LoadingState className="flex-1" message="正在读取当前 Multica 配置…" />
      </div>
    )
  } else if (scope?.kind === 'unconfigured') {
    content = (
      <div role="status" className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6" data-testid="multica-tasks-unconfigured">
        <EmptyState
          className="w-full max-w-md py-6"
          title="尚未启用 Multica 配置"
          description={scope.reason === 'missing' ? '此前生效的配置已不存在。' : undefined}
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Button type="button" size="sm" variant="outline" className={TASK_TOUCH_BUTTON} onClick={() => void refetchProfiles()}>
                重新检查
              </Button>
              <Button type="button" size="sm" className={TASK_TOUCH_BUTTON} onClick={onOpenIntegrations}>去配置</Button>
            </div>
          }
        />
      </div>
    )
  } else if (!profile || !scope) {
    content = (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
        <div className="w-full max-w-xl">
          {profilesProblem && (
            <MulticaTaskProblemAlert
              problem={profilesProblem}
              action={{ label: '重试', onClick: () => void refetchProfiles(), loading: profiles.isFetching }}
            />
          )}
        </div>
      </div>
    )
  } else {
    content = (
      <>
        {profilesProblem && profiles.isRefetchError && (
          <div className="shrink-0 px-4 pt-3 sm:px-5">
            <MulticaTaskProblemAlert
              problem={profilesProblem}
              action={{ label: '重试', onClick: () => void refetchProfiles(), loading: profiles.isFetching }}
            />
          </div>
        )}
        <div className="relative min-h-0 flex-1">
          {/* 看板保持挂载（不可见、不可聚焦）：详情返回时已加载分页与横向/纵向滚动位置原样保留 */}
          <div
            aria-hidden={!!detailIssueId}
            inert={!!detailIssueId}
            className={`absolute inset-0 flex flex-col ${detailIssueId ? 'invisible' : ''}`}
          >
            <MulticaTaskBoard
              key={`${profile.id}:${profile.revision}`}
              ownerId={ownerId}
              profile={profile}
              viewerIsAdmin={viewerIsAdmin}
              canWrite={canWrite}
              moveDisabled={!!activeMove || writing || refreshing || profiles.isFetching || moveNeedsRefresh}
              onRequestMove={requestMove}
              notice={notice}
              onOpenTask={(card, opener) => openTask(card.id, opener)}
              onRevalidateScope={() => refetchProfiles().then(() => undefined)}
              onOpenIntegrations={onOpenIntegrations}
            />
          </div>
          {detailIssueId && (
            <div className="absolute inset-0 flex flex-col">
              <MulticaTaskDetail
                key={`${profile.id}:${profile.revision}:${detailIssueId}`}
                ownerId={ownerId}
                profile={profile}
                issueId={detailIssueId}
                onBack={() => { if (!writeInFlight.current) onLocationChange(TASKS_BOARD_LOCATION) }}
                onOpenTask={issueId => openTask(issueId, null)}
                onReload={() => void refresh()}
                reloading={refreshing}
                writing={writing}
                commentActions={canWrite ? {
                  beginWrite,
                  endWrite,
                  isCurrentSource: () => isCurrentSource(profile.id, profile.revision),
                  reportSourceChange,
                  writing,
                  disabled: refreshing || profiles.isFetching,
                } : undefined}
              />
            </div>
          )}
        </div>
      </>
    )
  }

  return (
    <>
      <DialogShell
        title="任务中心"
        size="xwide"
        icon={<Kanban size={18} />}
        dismissible={!writing}
        headerAction={(
          <Button type="button" size="icon" variant="ghost" className={TASK_TOUCH_BUTTON}
            aria-label="刷新" title="刷新" loading={refreshing} disabled={writing || profiles.isLoading}
            onClick={() => void refresh()} data-multica-tasks-refresh>
            {!refreshing && <RefreshCw size={16} aria-hidden="true" />}
          </Button>
        )}
        onClose={() => { if (!writeInFlight.current) onClose() }}
        onOpenAutoFocus={event => { event.preventDefault(); surfaceRef.current?.focus() }}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={event => {
          if (writeInFlight.current) { event.preventDefault(); return }
          // 详情内 Esc 先回到看板（保留已加载分页），不直接关弹窗
          if (!detailIssueId) return
          event.preventDefault()
          onLocationChange(TASKS_BOARD_LOCATION)
        }}
        contentClassName={CONTENT_CLASS}
      >
        <div
          ref={surfaceRef}
          tabIndex={-1}
          data-testid="multica-tasks-surface"
          className="flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {writeProblem && (
            <div className="shrink-0 px-4 pt-3 sm:px-5">
              <Alert variant="warning" role="alert" onDismiss={moveNeedsRefresh ? undefined : () => setWriteProblem(null)}>
                <p>{writeProblem.text}</p>
                {moveNeedsRefresh && <Button type="button" size="sm" variant="outline" className={`mt-2 ${TASK_TOUCH_BUTTON}`} loading={refreshing} disabled={writing} onClick={() => void refresh()}>重新读取任务</Button>}
              </Alert>
            </div>
          )}
          {content}
        </div>
      </DialogShell>
      {activeMove && (
        <ConfirmDialog
          open
          layer="nested"
          title="移动任务"
          description={(
            <>
              <p className="break-words [overflow-wrap:anywhere]">{activeMove.title.trim() || '未命名任务'}{activeMove.target && `：${TASK_STATUS_LABEL[activeMove.from]} → ${TASK_STATUS_LABEL[activeMove.target]}`}</p>
              <p className="mt-1">改状态可能触发 Multica 的项目交接或启动智能体。</p>
            </>
          )}
          variant="warning"
          confirmText="确认移动"
          confirmDisabled={!activeMove.target || refreshing || profiles.isFetching}
          dismissible={!writing}
          loading={writing}
          onConfirm={() => void submitMove()}
          onClose={() => { if (!writeInFlight.current) setMove(null) }}
          onCloseAutoFocus={event => {
            event.preventDefault()
            const opener = moveOpener.current
            moveOpener.current = null
            if (opener?.isConnected && !opener.matches(':disabled')) opener.focus({ preventScroll: true })
            else surfaceRef.current?.focus({ preventScroll: true })
          }}
        >
          <Select value={activeMove.target ?? ''} disabled={writing} onValueChange={target => {
            if (isMulticaTaskStatus(target) && target !== activeMove.from) setMove({ ...activeMove, target })
          }}>
            <SelectTrigger aria-label="移至" className={`mt-3 ${TASK_TOUCH_BUTTON}`}><SelectValue placeholder="移至…" /></SelectTrigger>
            <SelectContent className="z-[calc(var(--z-modal)+11)]">
              {TASK_STATUSES.filter(status => status !== activeMove.from).map(status => (
                <SelectItem key={status} value={status}>{TASK_STATUS_LABEL[status]}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </ConfirmDialog>
      )}
    </>
  )
}
