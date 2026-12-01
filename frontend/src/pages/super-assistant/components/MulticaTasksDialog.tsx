import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient, type QueryFilters } from '@tanstack/react-query'
import { Kanban, RefreshCw } from 'lucide-react'
import { superAssistantApi } from '@/api/superAssistant'
import { Alert } from '@/components/ui/Alert'
import { Button } from '@/components/ui/Button'
import { EmptyState, LoadingState } from '@/components/ui/LoadingState'
import { DialogShell } from './AssistantConfiguration'
import MulticaTaskBoard from './MulticaTaskBoard'
import MulticaTaskDetail from './MulticaTaskDetail'
import MulticaTaskProblemAlert, { TASK_TOUCH_BUTTON } from './MulticaTaskProblemAlert'
import {
  STALE_ISSUE_NOTICE, TASKS_BOARD_LOCATION, multicaTasksOwnerKey, multicaTasksQueryKey,
  resolveRequestedIssue, resolveTaskScope, taskFailure, type MulticaTasksLocation,
} from '../multicaTaskModel'

/** 窄屏全屏铺满（与规则路由弹窗同规格）：安全区留白、关闭钮触控尺寸；桌面固定高度，
 *  看板列与详情在内容区内各自滚动 */
const CONTENT_CLASS = 'h-[min(90dvh,52rem)] max-md:left-0 max-md:top-0 max-md:h-dvh max-md:max-h-none max-md:w-full max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none max-md:border-0 max-md:pb-[env(safe-area-inset-bottom)] max-md:pt-[env(safe-area-inset-top)] max-md:[&>button:last-child]:size-11'

interface MulticaTasksDialogProps {
  /** 地址栏请求的位置（弹窗挂载期间非 null）；详情只有在与当前生效 profile/版本一致时才会打开 */
  location: MulticaTasksLocation
  ownerId: string
  viewerIsAdmin: boolean
  onLocationChange: (location: MulticaTasksLocation) => void
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
  /** 未配置/无权限态的「去配置」：同页切到能力拓展弹窗（任务中心先让位，不叠层） */
  onOpenIntegrations: () => void
}

export default function MulticaTasksDialog({
  location, ownerId, viewerIsAdmin, onLocationChange, onClose, onCloseAutoFocus, onOpenIntegrations,
}: MulticaTasksDialogProps) {
  const queryClient = useQueryClient()
  const surfaceRef = useRef<HTMLDivElement>(null)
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
  const workspace = profile?.workspace_name?.trim() || profile?.workspace_id?.trim() || ''

  const requested = useMemo(() => profile ? resolveRequestedIssue(location, profile) : null, [location, profile])
  const detailIssueId = requested?.kind === 'detail' ? requested.issueId : null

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
    setRefreshing(true)
    try {
      // 先重新确认生效配置，再按当前键重置任务数据：各列回到首页重读，已加载的后续页作废
      await refetchProfiles()
      await Promise.all([
        queryClient.resetQueries({ queryKey: multicaTasksQueryKey(ownerId, 'tasks') }),
        queryClient.resetQueries({ queryKey: multicaTasksQueryKey(ownerId, 'task') }),
        queryClient.resetQueries({ queryKey: multicaTasksQueryKey(ownerId, 'comments') }),
      ])
    } finally {
      setRefreshing(false)
    }
  }, [refetchProfiles, queryClient, ownerId])

  const openTask = (issueId: string, opener: HTMLButtonElement | null) => {
    if (!profile) return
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
              ownerId={ownerId}
              profile={profile}
              viewerIsAdmin={viewerIsAdmin}
              notice={notice}
              onOpenTask={(card, opener) => openTask(card.id, opener)}
              onRevalidateScope={() => refetchProfiles().then(() => undefined)}
              onOpenIntegrations={onOpenIntegrations}
            />
          </div>
          {detailIssueId && (
            <div className="absolute inset-0 flex flex-col">
              <MulticaTaskDetail
                key={detailIssueId}
                ownerId={ownerId}
                profile={profile}
                issueId={detailIssueId}
                onBack={() => onLocationChange(TASKS_BOARD_LOCATION)}
                onOpenTask={issueId => openTask(issueId, null)}
                onReload={() => void refresh()}
                reloading={refreshing}
              />
            </div>
          )}
        </div>
      </>
    )
  }

  return (
    <DialogShell
      title="任务中心"
      description="只读查看当前生效 Multica 配置下的任务。"
      size="xwide"
      icon={<Kanban size={18} />}
      onClose={onClose}
      onOpenAutoFocus={event => { event.preventDefault(); surfaceRef.current?.focus() }}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={event => {
        // 详情内 Esc 先回到看板（保留已加载分页），不直接关弹窗
        if (!detailIssueId) return
        event.preventDefault()
        onLocationChange(TASKS_BOARD_LOCATION)
      }}
      contentClassName={CONTENT_CLASS}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2 sm:px-5">
        <span className="flex min-w-0 items-center gap-1.5 text-xs leading-5 text-muted-foreground" data-multica-tasks-profile={profile?.id}>
          <span className="shrink-0">当前配置</span>
          {profile ? (
            <>
              <span className="max-w-[16rem] truncate font-medium text-foreground" title={profile.name}>{profile.name}</span>
              {workspace && <span className="max-w-[16rem] truncate" title={workspace}>· {workspace}</span>}
            </>
          ) : <span>{profiles.isLoading ? '读取中…' : '不可用'}</span>}
        </span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={`ml-auto h-9 ${TASK_TOUCH_BUTTON}`}
          loading={refreshing}
          onClick={() => void refresh()}
          data-multica-tasks-refresh
        >
          <RefreshCw size={14} aria-hidden="true" /> 刷新
        </Button>
      </div>
      <div
        ref={surfaceRef}
        tabIndex={-1}
        data-testid="multica-tasks-surface"
        className="flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {content}
      </div>
    </DialogShell>
  )
}
