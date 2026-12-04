import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { Active, DragStartEvent } from '@dnd-kit/core'
import {
  Bot, CalendarDays, FolderKanban, GripVertical, OctagonAlert, PlugZap, ShieldAlert, UserRound, Users,
} from 'lucide-react'
import { superAssistantApi, type MulticaProfile, type MulticaTaskCard, type MulticaTaskStatus } from '@/api/superAssistant'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import {
  Kanban, KanbanColumn, KanbanItem, KanbanItemHandle, KanbanOverlay,
  type KanbanMoveEvent, type KanbanProps,
} from '@/components/ui/kanban'
import { cn } from '@/lib/utils'
import { formatDate } from '@/utils/datetime'
import {
  SCOPE_TASK_FAILURES, TASK_FAILURE_TEXT, TASK_PAGE_SIZE, TASK_STATUSES, TASK_STATUS_LABEL, taskFailureText,
  isMulticaTaskStatus, isTaskOverdue, mergeTaskPages, multicaTasksQueryKey, nextTaskPageParam, taskCardAssigneeText, taskDateOnly,
  taskFailure, taskIssueRevision, taskPriorityLabel, taskPriorityTone, taskProjectText, type MulticaTaskProblem,
  taskStatusLabel, type TaskExecutionState,
} from '../multicaTaskModel'
import MulticaTaskExecutionBadge from './MulticaTaskExecutionBadge'
import MulticaTaskProblemAlert, { TASK_TOUCH_BUTTON } from './MulticaTaskProblemAlert'

/** 卡片的移动能力：hidden 不渲染手柄（只读看板与原先一致）；其余渲染手柄，仅 ready 可用 */
type MoveState = 'hidden' | 'no-revision' | 'busy' | 'ready'

const MOVE_BLOCKED_TEXT: Record<Exclude<MoveState, 'hidden' | 'ready'>, string> = {
  'no-revision': '缺少任务版本，无法移动；请刷新后重试',
  busy: '任务移动暂不可用，请稍后再试',
}

/** 移动手柄：桌面 28px、窄屏 44px 视觉尺寸；触屏落点一律够到 44px——尺寸不足时用
 *  ::before 向外扩 8px 命中区（平板宽度下仍是触控），不改变紧凑外观 */
const GRIP_SIZE = 'h-7 w-7 max-md:h-11 max-md:w-11'
const GRIP_HIT_AREA = 'relative before:absolute before:-inset-2 before:content-[""] max-md:before:inset-0'

const COLUMN_CLASS = 'min-h-0 min-w-0 rounded-xl border border-border bg-[var(--color-bg-base)]'

interface TaskColumnProps {
  ownerId: string
  profile: MulticaProfile
  status: MulticaTaskStatus
  now: Date
  executionState: (issueId: string) => TaskExecutionState
  moveState: (card: MulticaTaskCard) => MoveState
  onOpenTask: (card: MulticaTaskCard, opener: HTMLButtonElement) => void
  onRequestMove: (card: MulticaTaskCard, target: MulticaTaskStatus | null, trigger: HTMLElement | null) => void
  /** 首屏失败且属于数据源整体不可读（未配置/无权限/配置已变化）：上抛为看板级状态面，六列不各报一次 */
  onScopeProblem: (problem: MulticaTaskProblem) => void
}

/** 单个状态列：独立分页、独立计数、独立失败重试；按 id 与 revision 取数，配置变化即换键重取。
 *  列同时是拖放落点（空列、加载中、失败的列同样可落） */
function TaskColumn({ ownerId, profile, status, now, executionState, moveState, onOpenTask, onRequestMove, onScopeProblem }: TaskColumnProps) {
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
    body = merged.items.map(card => {
      const move = moveState(card)
      return (
        <KanbanItem key={card.id} value={`${status}:${card.id}`} className="mb-2" disabled={move !== 'ready'} data={{ card }}>
          <TaskCard card={card} now={now} execution={executionState(card.id)} move={move} onOpen={onOpenTask} onRequestMove={onRequestMove} />
        </KanbanItem>
      )
    })
  }

  const changed = merged.duplicateCount > 0 || merged.shifted
  const showFooter = merged.hasNext || changed || merged.incomplete
    || (merged.total !== null && merged.total !== merged.items.length)

  return (
    <KanbanColumn
      value={status}
      role="region"
      aria-labelledby={headingId}
      data-multica-task-column={status}
      className={COLUMN_CLASS}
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
    </KanbanColumn>
  )
}

function taskTitle(card: Pick<MulticaTaskCard, 'title'>): string {
  return card.title?.trim() || '未命名任务'
}

/** 负责人类型图标：只按原生指派类型取，不从项目或状态推断 */
function AssigneeIcon({ type }: { type?: string | null }) {
  const Icon = type === 'squad' ? Users : type === 'agent' ? Bot : UserRound
  return <Icon size={11} className="shrink-0" aria-hidden="true" />
}

function TaskCardBody({ card, now, execution }: { card: MulticaTaskCard; now: Date; execution: TaskExecutionState }) {
  const priority = taskPriorityLabel(card.priority)
  const dueRaw = card.due_date?.trim() ?? ''
  const due = (taskDateOnly(dueRaw) || formatDate(dueRaw, { fallback: '' })) || null
  const overdue = isTaskOverdue(dueRaw, card.status, now)
  // 负责人文案由模型按原生指派给出（成员/小队/智能体 + 名称，已指派但名称不可用，或「未分配」）；
  // 不从项目或状态推断。「名称未知的项目」是归属未解析，与无项目分开
  const assignee = taskCardAssigneeText(card)
  const project = taskProjectText(card)
  return (
    <>
      {card.identifier && (
        <span className="block truncate font-mono text-[11px] leading-4 text-muted-foreground">{card.identifier}</span>
      )}
      <span className="mt-0.5 line-clamp-3 break-words text-sm font-medium leading-5 text-foreground">{taskTitle(card)}</span>
      <span className="mt-2 flex flex-wrap items-center gap-1.5">
        <Badge variant="secondary" className="max-w-full break-words px-1.5 py-0 text-[11px] leading-5">{taskStatusLabel(card)}</Badge>
        <MulticaTaskExecutionBadge state={execution} />
      </span>
      <span className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4 text-muted-foreground">
        {priority && (
          <Badge variant={taskPriorityTone(card.priority)} className="px-1.5 py-0 text-[10px] leading-4">
            {priority}
          </Badge>
        )}
        <span className="inline-flex max-w-full items-center gap-1">
          <AssigneeIcon type={card.assignee_type} />
          <span className="truncate">{assignee}</span>
        </span>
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
    </>
  )
}

interface TaskCardProps {
  card: MulticaTaskCard
  now: Date
  execution: TaskExecutionState
  move: MoveState
  onOpen: (card: MulticaTaskCard, opener: HTMLButtonElement) => void
  onRequestMove: (card: MulticaTaskCard, target: MulticaTaskStatus | null, trigger: HTMLElement | null) => void
}

/** 卡片 = 打开详情的按钮 + 移动手柄两个平级控件（不嵌套交互元素）；卡片外观由外层容器承担 */
function TaskCard({ card, now, execution, move, onOpen, onRequestMove }: TaskCardProps) {
  const blocked = move === 'ready' || move === 'hidden' ? null : MOVE_BLOCKED_TEXT[move]
  return (
    <div className="flex items-start rounded-lg border border-border bg-card transition-colors hover:border-[var(--color-border-hover)]">
      <button
        type="button"
        data-multica-task-card={card.id}
        onClick={event => onOpen(card, event.currentTarget)}
        className="min-w-0 flex-1 rounded-lg p-2.5 text-left transition-colors hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <TaskCardBody card={card} now={now} execution={execution} />
      </button>
      {move !== 'hidden' && (
        <KanbanItemHandle
          data-multica-task-move={card.id}
          aria-label={`移动任务「${taskTitle(card)}」`}
          aria-description={blocked ?? undefined}
          title={blocked ?? '拖到目标列，或点击选择「移至」'}
          disabled={blocked !== null}
          className={cn(
            GRIP_SIZE,
            GRIP_HIT_AREA,
            'mt-1 mr-1 inline-flex shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors',
            'hover:bg-[var(--color-bg-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-muted-foreground',
          )}
          onClick={event => onRequestMove(card, null, event.currentTarget)}
        >
          <GripVertical size={16} aria-hidden="true" />
        </KanbanItemHandle>
      )}
    </div>
  )
}

/** 拖动预览：与卡片同宽同排版，不含任何可交互元素（外层已对辅助技术隐藏） */
function TaskCardPreview({ card, now, width, execution }: { card: MulticaTaskCard; now: Date; width: number | null; execution: TaskExecutionState }) {
  return (
    <div
      className="flex items-start rounded-lg border border-border bg-card [box-shadow:var(--shadow-md)]"
      style={width !== null ? { width } : undefined}
    >
      <div className="min-w-0 flex-1 p-2.5">
        <TaskCardBody card={card} now={now} execution={execution} />
      </div>
      <span aria-hidden="true" className={cn(GRIP_SIZE, 'mt-1 mr-1 shrink-0')} />
    </div>
  )
}

const columnName = (id: unknown): string => {
  const value = String(id)
  return isMulticaTaskStatus(value) ? TASK_STATUS_LABEL[value] : value
}

const taskName = (active: Active): string => {
  const card = (active.data.current as { card?: MulticaTaskCard } | undefined)?.card
  return `「${card ? taskTitle(card) : String(active.id)}」`
}

/** 读屏播报：以任务标题和列名代替内部 id；键盘移动走手柄菜单，故说明里不提方向键 */
const KANBAN_ACCESSIBILITY: KanbanProps['accessibility'] = {
  screenReaderInstructions: {
    draggable: '按住移动手柄，把任务拖到目标列后松开；按 Esc 取消拖动。键盘移动请激活手柄按钮，从「移至」中选择目标状态。',
  },
  announcements: {
    onDragStart: ({ active }) => `已拿起任务${taskName(active)}`,
    onDragOver: ({ active, over }) => (over
      ? `任务${taskName(active)}移到「${columnName(over.id)}」列上方`
      : `任务${taskName(active)}不在任何列上方`),
    onDragEnd: ({ active, over }) => (over
      ? `任务${taskName(active)}已放到「${columnName(over.id)}」列`
      : `任务${taskName(active)}已放下`),
    onDragCancel: ({ active }) => `已取消移动，任务${taskName(active)}留在原列`,
  },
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
  executionState: (issueId: string) => TaskExecutionState
  /** 让任务中心先处理拖拽的 Esc，而不是退出全屏。 */
  onDraggingChange: (dragging: boolean) => void
  /** 能否移动任务（菜单权限、平台角色与本人生效配置由父级判定）；false 时不渲染手柄，看板与只读时一致 */
  canWrite: boolean
  /** 暂时禁止移动（提交中、确认框打开期间）：手柄保留但禁用，避免布局跳动 */
  moveDisabled?: boolean
  onOpenTask: (card: MulticaTaskCard, opener: HTMLButtonElement) => void
  /** 重新确认生效配置；完成后列按届时生效的 profile/版本取数 */
  onRevalidateScope: () => Promise<unknown>
  onOpenIntegrations: () => void
  /** 请求移动，确认与提交由父级完成，看板不做本地改序。targetStatus 为 null（点手柄）时由父级
   *  以 trigger 为锚点打开「移至」选择；有具体目标时来自拖放，trigger 为被拖卡片的手柄 */
  onRequestMove: (task: MulticaTaskCard, targetStatus: MulticaTaskStatus | null, trigger: HTMLElement | null) => void
}

/** 六列看板：每列独立纵向滚动，窄屏整体横向滚动。有写权限时经手柄拖到其他列，或点手柄从
 *  「移至」选择目标；落点只认列（空列同样可落），同列落点与取消拖动不触发请求。 */
export default function MulticaTaskBoard({
  ownerId, profile, viewerIsAdmin, executionState, onDraggingChange, canWrite, moveDisabled = false,
  onOpenTask, onRevalidateScope, onOpenIntegrations, onRequestMove,
}: MulticaTaskBoardProps) {
  // 失败只对当时的 profile/版本成立：账号或配置刷新后键变化，旧数据源的报错不再显示，
  // 列直接按新键取数（不残留上一数据源的「无权限」状态面）
  const scopeKey = `${profile.id}:${profile.revision}`
  const [scopeFailure, setScopeFailure] = useState<{ scopeKey: string; problem: MulticaTaskProblem } | null>(null)
  const [retrying, setRetrying] = useState(false)
  const scopeProblem = scopeFailure?.scopeKey === scopeKey ? scopeFailure.problem : null
  const now = useMemo(() => new Date(), [])
  // 拿起时固定卡片版本；查询刷新不会把拖动中所见的版本换成较新的版本。
  type DraggedCard = { id: string; card: MulticaTaskCard; width: number | null }
  const dragSnapshot = useRef<DraggedCard | null>(null)
  const [drag, setDrag] = useState<DraggedCard | null>(null)

  const moveState = useCallback((card: MulticaTaskCard): MoveState => {
    if (!canWrite) return 'hidden'
    // 版本缺失的写请求必然过不了并发校验：先于暂时性禁用判定，提示原因也更具体
    if (taskIssueRevision(card) === null) return 'no-revision'
    return moveDisabled ? 'busy' : 'ready'
  }, [canWrite, moveDisabled])

  const handleDragStart = useCallback((event: DragStartEvent) => {
    const card = (event.active.data.current as { card?: MulticaTaskCard } | undefined)?.card
    if (!card) return
    const snapshot = { id: String(event.active.id), card, width: event.active.rect.current.initial?.width ?? null }
    dragSnapshot.current = snapshot
    setDrag(snapshot)
    onDraggingChange(true)
  }, [onDraggingChange])

  const handleDragEnd = useCallback(() => {
    dragSnapshot.current = null
    setDrag(null)
    onDraggingChange(false)
  }, [onDraggingChange])

  useEffect(() => () => onDraggingChange(false), [onDraggingChange])

  const handleMove = useCallback(({ event, activeId, activeContainer, overContainer }: KanbanMoveEvent) => {
    const snapshot = dragSnapshot.current
    // 同列、已卸载的原卡片或拖动期间失去移动权限，都不能触发移动。
    if (!snapshot || snapshot.id !== activeId || snapshot.card.status !== activeContainer
      || activeContainer === overContainer || !isMulticaTaskStatus(overContainer) || moveState(snapshot.card) !== 'ready') return
    const origin = event.activatorEvent?.target
    const grip = origin instanceof Element ? origin.closest<HTMLElement>('[data-multica-task-move]') : null
    onRequestMove(snapshot.card, overContainer, grip)
  }, [moveState, onRequestMove])

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="multica-tasks-board"
      data-multica-task-dragging={drag ? 'true' : undefined}
    >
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
        <div
          role="region"
          aria-label="任务看板"
          tabIndex={0}
          data-testid="multica-tasks-scroller"
          className="min-h-0 flex-1 snap-x snap-proximity overflow-x-auto overflow-y-auto p-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:p-4"
        >
          {/* auto-rows-fr：隐式行占满容器高度，列才能撑到弹窗底部并在列内纵向滚动；
              列宽下限：xwide 弹窗内六列恰好同屏，更窄的视口/弹窗下横向滚动（手机一列余半列提示可滑）。
              Kanban 根节点即网格：列是落点，卡片经手柄拖动；拖到视口边缘时由其自动滚动横向遍历各列 */}
          <Kanban
            className="grid h-full auto-rows-fr grid-flow-col auto-cols-[minmax(16rem,1fr)] gap-2 sm:auto-cols-[minmax(11.9rem,1fr)]"
            accessibility={KANBAN_ACCESSIBILITY}
            onMove={handleMove}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragEnd}
          >
            {TASK_STATUSES.map(status => (
              <TaskColumn
                key={status}
                ownerId={ownerId}
                profile={profile}
                status={status}
                now={now}
                executionState={executionState}
                moveState={moveState}
                onOpenTask={onOpenTask}
                onRequestMove={onRequestMove}
                onScopeProblem={problem => setScopeFailure({ scopeKey, problem })}
              />
            ))}
            <KanbanOverlay>
              {({ value }) => drag && drag.id === value
                ? <TaskCardPreview card={drag.card} now={now} width={drag.width} execution={executionState(drag.card.id)} />
                : null}
            </KanbanOverlay>
          </Kanban>
        </div>
      )}
    </div>
  )
}
