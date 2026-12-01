import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { CalendarDays, FolderKanban, OctagonAlert, PlugZap, ShieldAlert, UserRound } from 'lucide-react'
import { superAssistantApi, type MulticaProfile, type MulticaTaskCard, type MulticaTaskStatus } from '@/api/superAssistant'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { formatDate } from '@/utils/datetime'
import {
  SCOPE_TASK_FAILURES, TASK_FAILURE_TEXT, TASK_PAGE_SIZE, TASK_STATUSES, TASK_STATUS_LABEL, taskFailureText,
  isTaskOverdue, mergeTaskPages, multicaTasksQueryKey, nextTaskPageParam, taskAssigneeText, taskDateOnly, taskFailure,
  taskPriorityLabel, taskPriorityTone, taskProjectText, type MulticaTaskProblem,
} from '../multicaTaskModel'
import MulticaTaskProblemAlert, { TASK_TOUCH_BUTTON } from './MulticaTaskProblemAlert'

interface TaskColumnProps {
  ownerId: string
  profile: MulticaProfile
  status: MulticaTaskStatus
  now: Date
  onOpenTask: (card: MulticaTaskCard, opener: HTMLButtonElement) => void
  /** 首屏失败且属于数据源整体不可读（未配置/无权限/配置已变化）：上抛为看板级状态面，六列不各报一次 */
  onScopeProblem: (problem: MulticaTaskProblem) => void
}

/** 单个状态列：独立分页、独立计数、独立失败重试；按 id 与 revision 取数，配置变化即换键重取 */
function TaskColumn({ ownerId, profile, status, now, onOpenTask, onScopeProblem }: TaskColumnProps) {
  const headingId = useId()
  const query = useInfiniteQuery({
    queryKey: multicaTasksQueryKey(ownerId, 'tasks', profile.id, profile.revision, status),
    queryFn: ({ pageParam, signal }) => superAssistantApi.multicaTasks(
      { profile_id: profile.id, revision: profile.revision, status, offset: pageParam, limit: TASK_PAGE_SIZE },
      { signal },
    ),
    initialPageParam: 0,
    getNextPageParam: nextTaskPageParam,
    // 4xx 重试无意义、429 立即重试会加倍限流：失败一律交给用户显式重试
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  const merged = useMemo(() => mergeTaskPages(query.data?.pages), [query.data])
  const problem = query.error ? taskFailure(query.error) : null
  const firstPageFailed = query.isLoadingError && problem !== null
  const morePageFailed = query.isFetchNextPageError && problem !== null

  useEffect(() => {
    if (firstPageFailed && problem && problem.kind !== 'cancelled' && SCOPE_TASK_FAILURES.has(problem.kind)) {
      onScopeProblem(problem)
    }
  }, [firstPageFailed, problem, onScopeProblem])

  let body: ReactNode
  if (query.isLoading) {
    body = <p className="px-1 py-3 text-xs leading-5 text-muted-foreground">加载中…</p>
  } else if (firstPageFailed && problem) {
    body = <MulticaTaskProblemAlert problem={problem} action={{ label: '重试', onClick: () => void query.refetch() }} />
  } else if (merged.items.length === 0) {
    // 六列同时就绪：空态与加载中不做实时播报（读屏逐列阅读即可），避免开屏连报六次
    body = (
      <p className="px-1 py-6 text-center text-xs leading-5 text-muted-foreground">
        {merged.hasNext ? '本页没有可显示的任务。' : merged.incomplete ? '有任务未能加载。' : '暂无任务'}
      </p>
    )
  } else {
    body = merged.items.map(card => <TaskCard key={card.id} card={card} now={now} onOpen={onOpenTask} />)
  }

  const changed = merged.duplicateCount > 0 || merged.shifted
  const showFooter = merged.hasNext || changed || merged.incomplete
    || (merged.total !== null && merged.total !== merged.items.length)

  return (
    <section
      aria-labelledby={headingId}
      data-multica-task-column={status}
      className="flex min-h-0 min-w-0 flex-col rounded-xl border border-border bg-[var(--color-bg-base)]"
    >
      <header className="flex shrink-0 items-baseline gap-2 border-b border-border px-2.5 py-2">
        <h3 id={headingId} className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">{TASK_STATUS_LABEL[status]}</h3>
        <span data-multica-task-count={status} className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {merged.total === null ? (query.isLoading ? '…' : '—') : `共 ${merged.total}`}
        </span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {query.isRefetchError && problem && (
          <MulticaTaskProblemAlert
            problem={problem}
            action={{ label: '重试', onClick: () => void query.refetch() }}
          />
        )}
        {body}
      </div>
      {showFooter && (
        <footer className="shrink-0 space-y-1.5 border-t border-border px-2 py-1.5">
          {morePageFailed && problem && (
            <MulticaTaskProblemAlert problem={problem} action={{ label: '重试', onClick: () => void query.fetchNextPage() }} />
          )}
          {(merged.hasNext || merged.incomplete) && (
            <p className="text-[11px] leading-4 text-muted-foreground">
              已加载 {merged.items.length} / {merged.total}{merged.incomplete ? '，未能加载全部' : ''}
            </p>
          )}
          {changed && (
            <p role="status" className="text-[11px] leading-4 text-muted-foreground">
              加载期间列表有变化{merged.duplicateCount > 0 ? `，已合并 ${merged.duplicateCount} 条重复任务` : ''}，可能与最新状态不一致。
            </p>
          )}
          {merged.hasNext ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={`w-full ${TASK_TOUCH_BUTTON}`}
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              加载更多
            </Button>
          ) : (changed || merged.incomplete) ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={`w-full ${TASK_TOUCH_BUTTON}`}
              loading={query.isFetching}
              onClick={() => void query.refetch()}
            >
              刷新
            </Button>
          ) : null}
        </footer>
      )}
    </section>
  )
}

function TaskCard({ card, now, onOpen }: { card: MulticaTaskCard; now: Date; onOpen: TaskColumnProps['onOpenTask'] }) {
  const priority = taskPriorityLabel(card.priority)
  const dueRaw = card.due_date?.trim() ?? ''
  const due = (taskDateOnly(dueRaw) || formatDate(dueRaw, { fallback: '' })) || null
  const overdue = isTaskOverdue(dueRaw, card.status, now)
  // 「已分配」是已分配但姓名未解析，「名称未知的项目」是归属未解析：都不与未分配/无项目混同
  const assignee = taskAssigneeText(card)
  const project = taskProjectText(card)
  const meta = priority || assignee || due || project
  return (
    <button
      type="button"
      data-multica-task-card={card.id}
      onClick={event => onOpen(card, event.currentTarget)}
      className="mb-2 w-full rounded-lg border border-border bg-card p-2.5 text-left transition-colors hover:border-[var(--color-border-hover)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {card.identifier && (
        <span className="block truncate font-mono text-[11px] leading-4 text-muted-foreground">{card.identifier}</span>
      )}
      <span className="mt-0.5 line-clamp-3 break-words text-sm font-medium leading-5 text-foreground">
        {card.title?.trim() || '未命名任务'}
      </span>
      {meta && (
        <span className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4 text-muted-foreground">
          {priority && (
            <Badge variant={taskPriorityTone(card.priority)} className="px-1.5 py-0 text-[10px] leading-4">
              {priority}
            </Badge>
          )}
          {assignee && (
            <span className="inline-flex max-w-full items-center gap-1">
              <UserRound size={11} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{assignee}</span>
            </span>
          )}
          {due && (
            <span className={`inline-flex items-center gap-1 ${overdue ? 'font-medium text-[var(--color-danger)]' : ''}`}>
              <CalendarDays size={11} className="shrink-0" aria-hidden="true" />
              {overdue ? `逾期 ${due}` : due}
            </span>
          )}
          {project && (
            <span className="inline-flex max-w-full items-center gap-1">
              <FolderKanban size={11} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{project}</span>
            </span>
          )}
        </span>
      )}
    </button>
  )
}

/** 数据源整体不可读：一个状态面取代六列（各列会以同样理由失败，不重复报六次） */
function ScopeProblemPanel({ problem, viewerIsAdmin, defaultProfile, retrying, onRetry, onOpenIntegrations }: {
  problem: MulticaTaskProblem
  viewerIsAdmin: boolean
  defaultProfile: boolean
  retrying: boolean
  onRetry: () => void
  onOpenIntegrations: () => void
}) {
  const Icon = problem.kind === 'forbidden' ? ShieldAlert : problem.kind === 'unconfigured' ? PlugZap : OctagonAlert
  const configChanged = problem.kind === 'source-changed' || problem.kind === 'conflict'
  const title = problem.kind === 'forbidden'
    ? '无权查看任务'
    : problem.kind === 'unconfigured' ? 'Multica 配置不可用' : 'Multica 配置已变化'
  const ownProfileOnly = problem.kind === 'forbidden' && defaultProfile && !viewerIsAdmin
  const showConfigure = problem.kind === 'unconfigured' || ownProfileOnly
  // 只陈述事实：下一步由按钮承担（重试 / 重新加载 / 去配置），不写操作说明
  const text = ownProfileOnly
    ? '平台默认配置的任务仅管理员可查看。'
    : problem.kind === 'unconfigured'
      ? TASK_FAILURE_TEXT.unconfigured
      : configChanged ? taskFailureText(problem) : TASK_FAILURE_TEXT.forbidden
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-6" data-testid="multica-tasks-scope-problem" data-scope-problem={problem.kind}>
      <div role="alert" className="mx-auto flex max-w-md flex-col items-center gap-3 text-center">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--color-warning-bg)] text-[var(--color-warning)]">
          <Icon size={20} aria-hidden="true" />
        </span>
        <h3 className="text-base font-semibold leading-6 text-foreground">{title}</h3>
        <p className="text-sm leading-6 text-muted-foreground">{text}</p>
        {problem.message && problem.message !== text && (
          <p className="break-words text-xs leading-5 text-muted-foreground">{problem.message}</p>
        )}
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" size="sm" variant="outline" className={TASK_TOUCH_BUTTON} loading={retrying} onClick={onRetry}>
            {configChanged ? '重新加载' : '重试'}
          </Button>
          {showConfigure && (
            <Button type="button" size="sm" variant="ghost" className={TASK_TOUCH_BUTTON} onClick={onOpenIntegrations}>
              去配置
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

interface MulticaTaskBoardProps {
  ownerId: string
  profile: MulticaProfile
  viewerIsAdmin: boolean
  /** 看板顶部的持久提示（如深链过期说明） */
  notice?: ReactNode
  onOpenTask: (card: MulticaTaskCard, opener: HTMLButtonElement) => void
  /** 重新确认生效配置；完成后列按届时生效的 profile/版本取数 */
  onRevalidateScope: () => Promise<unknown>
  onOpenIntegrations: () => void
}

/** 六列看板：只读、无拖拽；每列独立纵向滚动，窄屏整体横向滚动。 */
export default function MulticaTaskBoard({
  ownerId, profile, viewerIsAdmin, notice, onOpenTask, onRevalidateScope, onOpenIntegrations,
}: MulticaTaskBoardProps) {
  // 失败只对当时的 profile/版本成立：账号或配置刷新后键变化，旧数据源的报错不再显示，
  // 列直接按新键取数（不残留上一数据源的「无权限」状态面）
  const scopeKey = `${profile.id}:${profile.revision}`
  const [scopeFailure, setScopeFailure] = useState<{ scopeKey: string; problem: MulticaTaskProblem } | null>(null)
  const [retrying, setRetrying] = useState(false)
  const scopeProblem = scopeFailure?.scopeKey === scopeKey ? scopeFailure.problem : null
  const now = useMemo(() => new Date(), [])

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="multica-tasks-board">
      {notice}
      {scopeProblem ? (
        <ScopeProblemPanel
          problem={scopeProblem}
          viewerIsAdmin={viewerIsAdmin}
          defaultProfile={profile.kind === 'platform_default'}
          retrying={retrying}
          onRetry={() => {
            // 先复核生效配置再重试：配置若已切换，列直接按新 profile 取数，不再对旧 profile 重试
            setRetrying(true)
            void onRevalidateScope().finally(() => { setRetrying(false); setScopeFailure(null) })
          }}
          onOpenIntegrations={onOpenIntegrations}
        />
      ) : (
        <>
          <div
            role="region"
            aria-label="任务看板"
            tabIndex={0}
            data-testid="multica-tasks-scroller"
            className="min-h-0 flex-1 snap-x snap-proximity overflow-x-auto overflow-y-auto p-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:p-4"
          >
            {/* auto-rows-fr：隐式行占满容器高度，列才能撑到弹窗底部并在列内纵向滚动；
                列宽下限：xwide 弹窗内六列恰好同屏，更窄的视口/弹窗下横向滚动（手机一列余半列提示可滑） */}
            <div className="grid h-full auto-rows-fr grid-flow-col auto-cols-[minmax(16rem,1fr)] gap-2 sm:auto-cols-[minmax(11.9rem,1fr)]">
              {TASK_STATUSES.map(status => (
                <TaskColumn
                  key={status}
                  ownerId={ownerId}
                  profile={profile}
                  status={status}
                  now={now}
                  onOpenTask={onOpenTask}
                  onScopeProblem={problem => setScopeFailure({ scopeKey, problem })}
                />
              ))}
            </div>
          </div>
          </>
      )}
    </div>
  )
}
