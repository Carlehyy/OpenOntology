import { Fragment, useEffect, useId, useMemo, useRef, type ReactNode } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { ArrowLeft, ExternalLink } from 'lucide-react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  superAssistantApi,
  type MulticaProfile,
  type MulticaTaskDetail as MulticaTaskDetailData,
} from '@/api/superAssistant'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { formatDate, formatDateTime } from '@/utils/datetime'
import {
  isTaskOverdue, mergeCommentPages, multicaTasksQueryKey, nextCommentCursor, resolveMulticaOpenUrl,
  taskAssigneeText, taskDateOnly, taskFailure, taskPriorityLabel, taskPriorityTone, taskProjectText, taskStatusLabel,
} from '../multicaTaskModel'
import { assistantMarkdownComponents } from './AssistantConversation'
import MulticaTaskProblemAlert, { TASK_TOUCH_BUTTON } from './MulticaTaskProblemAlert'

/** 任务描述与评论的 Markdown：沿用同域排版映射，但收紧为只读安全渲染——
 *  - 不渲染原始 HTML（未接 rehype-raw，并显式 skipHtml）：script/iframe/video 等一律不进 DOM；
 *  - 不自动抓取图片：Markdown 能直接触发网络请求的只有 img，这里降级为文字占位；
 *  - 不走 Mermaid 与代码块操作条；链接固定新标签 + noopener noreferrer（协议由默认 urlTransform 消毒）。 */
const taskMarkdownComponents: Components = {
  ...assistantMarkdownComponents,
  a: ({ className, ...props }) => (
    <a
      className={`break-words [overflow-wrap:anywhere] font-medium text-brand-ink underline decoration-brand-line underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${className || ''}`}
      target="_blank"
      rel="noopener noreferrer"
      {...props}
    />
  ),
  img: ({ alt }) => (
    <span className="rounded bg-[var(--color-bg-hover)] px-1.5 py-0.5 text-xs text-muted-foreground">
      图片未加载{alt ? `：${alt}` : ''}
    </span>
  ),
  pre: ({ children }) => (
    <pre className="my-3 overflow-x-auto rounded-lg border border-border bg-[var(--color-bg-elevated)] p-3 font-mono text-xs leading-6 text-foreground">
      {children}
    </pre>
  ),
  code: ({ className, children, ...props }) => (
    <code
      className={className?.includes('language-')
        ? 'font-mono'
        : 'rounded bg-[var(--color-bg-hover)] px-1 py-0.5 font-mono text-[0.9em] text-foreground'}
      {...props}
    >
      {children}
    </code>
  ),
}

function TaskMarkdown({ content }: { content: string }) {
  return (
    <div className="min-w-0 break-words [overflow-wrap:anywhere]">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={taskMarkdownComponents} skipHtml>
        {content}
      </ReactMarkdown>
    </div>
  )
}

/** 上游负责人/作者类型（member | agent | squad）；未知取值原样显示 */
const AUTHOR_TYPE_LABEL: Record<string, string> = { member: '成员', user: '用户', agent: '智能体', squad: '小队' }
const taskDate = (value: string | null | undefined): string | null =>
  (taskDateOnly(value) || formatDate(value ?? '', { fallback: '' })) || null

// ---------- 评论：首页为最新一段，「加载更早评论」向更早翻页 ----------

function TaskComments({ ownerId, profile, issueId }: { ownerId: string; profile: MulticaProfile; issueId: string }) {
  const headingId = useId()
  const comments = useInfiniteQuery({
    queryKey: multicaTasksQueryKey(ownerId, 'comments', profile.id, profile.revision, issueId),
    queryFn: ({ pageParam, signal }) => superAssistantApi.multicaTaskComments(issueId, {
      profile_id: profile.id,
      revision: profile.revision,
      ...(pageParam ? { before: pageParam.before, before_id: pageParam.before_id } : {}),
    }, { signal }),
    initialPageParam: null as ReturnType<typeof nextCommentCursor> | null,
    getNextPageParam: nextCommentCursor,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  const merged = useMemo(() => mergeCommentPages(comments.data?.pages), [comments.data])
  const problem = comments.error ? taskFailure(comments.error) : null
  const firstPageFailed = comments.isLoadingError && problem !== null
  const morePageFailed = comments.isFetchNextPageError && problem !== null

  let body: ReactNode
  if (comments.isLoading) {
    body = <p role="status" className="text-sm text-muted-foreground">加载评论…</p>
  } else if (firstPageFailed && problem) {
    body = <MulticaTaskProblemAlert problem={problem} action={{ label: '重试', onClick: () => void comments.refetch() }} />
  } else if (merged.items.length === 0) {
    body = (
      <p className="text-sm text-muted-foreground">
        {merged.olderUnavailable ? '部分评论未能加载。' : '暂无评论'}
      </p>
    )
  } else {
    body = (
      <>
        {comments.isRefetchError && problem && (
          <MulticaTaskProblemAlert problem={problem} action={{ label: '重试', onClick: () => void comments.refetch() }} />
        )}
        <ol className="space-y-2" aria-label="评论列表">
          {merged.items.map(comment => (
            <li key={comment.id} className="rounded-lg border border-border bg-[var(--color-bg-elevated)] px-3 py-2" data-multica-task-comment={comment.id}>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs leading-5 text-muted-foreground">
                <span className="font-medium text-foreground">{comment.author_name?.trim() || '未知作者'}</span>
                {comment.author_type?.trim() && <span>· {AUTHOR_TYPE_LABEL[comment.author_type.trim()] ?? comment.author_type.trim()}</span>}
                {comment.created_at && <time dateTime={comment.created_at}>{formatDateTime(comment.created_at)}</time>}
              </div>
              <div className="mt-1"><TaskMarkdown content={comment.content} /></div>
            </li>
          ))}
        </ol>
      </>
    )
  }

  const showOlder = merged.hasMore || merged.olderUnavailable
  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className="mb-2 text-xs font-medium text-muted-foreground">
        评论{comments.data ? <span className="ml-1.5 tabular-nums">{merged.items.length}</span> : null}
      </h3>
      {/* 「加载更早」放在列表上方：更早的页 prepend 到顶部，操作位置与内容落点一致 */}
      {showOlder && (
        <div className="mb-2">
          {merged.hasMore ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={TASK_TOUCH_BUTTON}
              loading={comments.isFetchingNextPage}
              onClick={() => void comments.fetchNextPage()}
            >
              加载更早评论
            </Button>
          ) : (
            <p role="status" className="text-xs leading-5 text-muted-foreground">部分更早的评论未提供。</p>
          )}
          {morePageFailed && problem && (
            <MulticaTaskProblemAlert
              problem={problem}
              className="mt-2"
              action={{ label: '重试', onClick: () => void comments.fetchNextPage() }}
            />
          )}
        </div>
      )}
      {body}
    </section>
  )
}

// ---------- 详情正文 ----------

function TaskDetailBody({ detail, profile, now, ownerId, onOpenTask }: {
  detail: MulticaTaskDetailData
  profile: MulticaProfile
  now: Date
  ownerId: string
  /** 父任务/子任务跳转：同一弹窗内切换详情（只传任务 UUID，位置仍由当前生效 profile 定位） */
  onOpenTask: (issueId: string) => void
}) {
  const descriptionId = useId()
  const childrenId = useId()
  const propertiesId = useId()
  const priority = taskPriorityLabel(detail.priority)
  const due = taskDate(detail.due_date)
  const overdue = isTaskOverdue(detail.due_date, detail.status, now)
  const assigneeType = detail.assignee_type?.trim()
  const assignee = taskAssigneeText(detail)
  const labels = (detail.labels ?? []).map(label => label.trim()).filter(Boolean)
  const parentIssueId = detail.parent_issue_id?.trim() || null
  const properties: Array<{ key: string; label: string; value: ReactNode }> = [
    { key: 'status', label: '状态', value: taskStatusLabel(detail) },
    { key: 'priority', label: '优先级', value: priority ?? '—' },
    // 已分配但姓名未解析显示「已分配」；确实未分配才写「未分配」
    { key: 'assignee', label: '负责人', value: assignee ?? '未分配' },
    ...(assignee && assigneeType ? [{ key: 'assigneeType', label: '负责人类型', value: AUTHOR_TYPE_LABEL[assigneeType] ?? assigneeType }] : []),
    { key: 'project', label: '项目', value: taskProjectText(detail) ?? '—' },
    { key: 'start', label: '开始日期', value: taskDate(detail.start_date) ?? '—' },
    {
      key: 'due', label: '截止日期', value: due ? (
        <span className={overdue ? 'font-medium text-[var(--color-danger)]' : undefined}>{overdue ? `已逾期 · ${due}` : due}</span>
      ) : '—',
    },
    { key: 'created', label: '创建时间', value: detail.created_at ? formatDateTime(detail.created_at) : '—' },
    { key: 'updated', label: '更新时间', value: detail.updated_at ? formatDateTime(detail.updated_at) : '—' },
    { key: 'activity', label: '最近活动', value: detail.last_activity_at ? formatDateTime(detail.last_activity_at) : '—' },
    ...(parentIssueId ? [{
      key: 'parent', label: '父任务', value: (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto justify-start p-0 text-xs"
          data-multica-task-parent={parentIssueId}
          onClick={() => onOpenTask(parentIssueId)}
        >
          查看父任务
        </Button>
      ),
    }] : []),
    {
      key: 'labels', label: '标签', value: labels.length ? (
        <span className="flex flex-wrap gap-1">{labels.map((label, index) => <Badge key={`${index}-${label}`} variant="secondary" className="px-1.5 py-0 text-[10px] leading-4">{label}</Badge>)}</span>
      ) : '—',
    },
    { key: 'id', label: '任务 ID', value: <code className="break-all font-mono text-xs">{detail.id}</code> },
  ]

  return (
    <article className="mx-auto grid max-w-5xl grid-cols-1 gap-5 md:grid-cols-[minmax(0,1fr)_15rem] md:items-start">
      <header className="min-w-0 space-y-2 md:col-span-2">
        {detail.identifier && <p className="font-mono text-xs leading-5 text-muted-foreground">{detail.identifier}</p>}
        <h2 className="break-words text-lg font-semibold leading-7 text-foreground" data-multica-task-title>
          {detail.title?.trim() || '未命名任务'}
        </h2>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{taskStatusLabel(detail)}</Badge>
          {priority && <Badge variant={taskPriorityTone(detail.priority)}>{priority}</Badge>}
          {overdue && <Badge variant="danger">已逾期</Badge>}
        </div>
      </header>
      {/* 手机：属性紧跟标题（紧凑单列），正文在后；桌面：属性固定右栏 */}
      <aside aria-labelledby={propertiesId} className="order-1 min-w-0 md:sticky md:top-0 md:order-2 md:rounded-xl md:border md:border-border md:p-3">
        <h3 id={propertiesId} className="mb-2 text-xs font-medium text-muted-foreground">属性</h3>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs leading-5">
          {properties.map(row => (
            <Fragment key={row.key}>
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="min-w-0 break-words text-foreground" data-multica-task-property={row.key}>{row.value}</dd>
            </Fragment>
          ))}
        </dl>
      </aside>
      <div className="order-2 min-w-0 space-y-6 md:order-1">
        <section aria-labelledby={descriptionId}>
          <h3 id={descriptionId} className="mb-2 text-xs font-medium text-muted-foreground">描述</h3>
          {detail.description?.trim()
            ? <TaskMarkdown content={detail.description} />
            : <p className="text-sm text-muted-foreground">暂无描述</p>}
        </section>
        <section aria-labelledby={childrenId}>
          <h3 id={childrenId} className="mb-2 text-xs font-medium text-muted-foreground">
            子任务<span className="ml-1.5 tabular-nums">{detail.children.length}</span>
          </h3>
          {detail.children.length === 0 ? (
            <p className="text-sm text-muted-foreground">暂无子任务</p>
          ) : (
            <ul className="space-y-1.5">
              {detail.children.map(child => {
                const childPriority = taskPriorityLabel(child.priority)
                return (
                  <li key={child.id}>
                    <button
                      type="button"
                      data-multica-task-child={child.id}
                      onClick={() => onOpenTask(child.id)}
                      className="flex w-full items-start gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-left transition-colors hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="min-w-0 flex-1">
                        {child.identifier && <span className="block truncate font-mono text-[11px] leading-4 text-muted-foreground">{child.identifier}</span>}
                        <span className="block break-words text-sm leading-5 text-foreground">{child.title?.trim() || '未命名任务'}</span>
                      </span>
                      <span className="flex shrink-0 flex-col items-end gap-1">
                        <Badge variant="outline" className="px-1.5 py-0 text-[10px] leading-4">{taskStatusLabel(child)}</Badge>
                        {childPriority && <Badge variant={taskPriorityTone(child.priority)} className="px-1.5 py-0 text-[10px] leading-4">{childPriority}</Badge>}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
        <TaskComments ownerId={ownerId} profile={profile} issueId={detail.id} />
      </div>
    </article>
  )
}

interface MulticaTaskDetailProps {
  ownerId: string
  profile: MulticaProfile
  issueId: string
  onBack: () => void
  /** 父任务/子任务跳转（同一弹窗内切换详情） */
  onOpenTask: (issueId: string) => void
  /** 配置已变化：重新确认生效配置后按新版本取数 */
  onReload: () => void
  reloading: boolean
}

/** 任务详情：占满弹窗内容区的完整阅读面；看板仍挂载在下方（不可见），返回时不丢已加载分页与滚动位置 */
export default function MulticaTaskDetail({ ownerId, profile, issueId, onBack, onOpenTask, onReload, reloading }: MulticaTaskDetailProps) {
  const now = useMemo(() => new Date(), [])
  const scrollRef = useRef<HTMLDivElement>(null)
  // 详情打开（含子任务/父任务切换）时把焦点移到阅读区：打开它的卡片此刻已不可见，
  // 键盘与读屏从新任务标题处继续；返回看板时由弹窗把焦点还给卡片
  useEffect(() => { scrollRef.current?.focus({ preventScroll: true }) }, [])
  const detail = useQuery({
    queryKey: multicaTasksQueryKey(ownerId, 'task', profile.id, profile.revision, issueId),
    queryFn: ({ signal }) => superAssistantApi.multicaTask(issueId, { profile_id: profile.id, revision: profile.revision }, { signal }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const problem = detail.error ? taskFailure(detail.error) : null
  // 详情直达地址未通过校验（或尚未返回）时回退到生效 profile 显式配置的工作台地址
  const openTarget = resolveMulticaOpenUrl(detail.data?.web_url, profile)
  const configChanged = problem?.kind === 'source-changed' || problem?.kind === 'conflict'

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="multica-task-detail">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1.5 sm:px-3">
        <Button type="button" size="sm" variant="ghost" className={`h-10 ${TASK_TOUCH_BUTTON}`} onClick={onBack} data-multica-tasks-back>
          <ArrowLeft size={16} aria-hidden="true" /> 返回看板
        </Button>
        {openTarget && (
          <a
            href={openTarget.url}
            target="_blank"
            rel="noopener noreferrer"
            title={openTarget.target === 'issue' ? '在 Multica 中查看该任务' : '打开 Multica 工作台'}
            data-multica-open-target={openTarget.target}
            className="ml-auto inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium text-foreground transition-colors hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
          >
            在 Multica 打开 <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
      </div>
      <div
        tabIndex={-1}
        data-testid="multica-task-detail-scroll"
        ref={scrollRef}
        role="region"
        aria-label="任务详情"
        className="min-h-0 flex-1 overflow-y-auto p-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:p-5"
      >
        {detail.isLoading ? (
          <p role="status" className="py-10 text-center text-sm text-muted-foreground">加载任务详情…</p>
        ) : detail.data ? (
          <>
            {detail.isRefetchError && problem && (
              <div className="mx-auto mb-4 max-w-xl"><MulticaTaskProblemAlert problem={problem} /></div>
            )}
            <TaskDetailBody detail={detail.data} profile={profile} now={now} ownerId={ownerId} onOpenTask={onOpenTask} />
          </>
        ) : problem ? (
          <div className="mx-auto max-w-xl py-6">
            <MulticaTaskProblemAlert
              problem={problem}
              action={problem.kind === 'not-found'
                ? { label: '返回看板', onClick: onBack }
                : configChanged
                  ? { label: '重新加载', onClick: onReload, loading: reloading }
                  : { label: '重试', onClick: () => void detail.refetch() }}
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}
