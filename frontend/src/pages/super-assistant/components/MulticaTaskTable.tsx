import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ConfigProvider, Table } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { superAssistantApi, type MulticaProfile, type MulticaTaskCard, type MulticaTaskStatus } from '@/api/superAssistant'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { formatDateTime } from '@/utils/datetime'
import { useDebouncedValue } from '@/utils/useDebouncedValue'
import {
  SCOPE_TASK_FAILURES, TASK_PAGE_SIZE, TASK_STATUSES, TASK_STATUS_LABEL, isMulticaTaskStatus,
  multicaTasksQueryKey, taskCardAssigneeText, taskFailure, taskStatusLabel, type TaskExecutionState,
} from '../multicaTaskModel'
import MulticaTaskExecutionBadge from './MulticaTaskExecutionBadge'
import MulticaTaskProblemAlert from './MulticaTaskProblemAlert'

interface MulticaTaskTableProps {
  ownerId: string
  profile: MulticaProfile
  active: boolean
  executionState: (issueId: string) => TaskExecutionState
  onOpenTask: (card: MulticaTaskCard, opener: HTMLButtonElement) => void
  onRevalidateScope: () => void
}

export default function MulticaTaskTable({ ownerId, profile, active, executionState, onOpenTask, onRevalidateScope }: MulticaTaskTableProps) {
  const [status, setStatus] = useState<MulticaTaskStatus | 'all'>('all')
  const [search, setSearch] = useState('')
  // 以原生 next_offset 前进。被过滤的上游行不在表中，不能用显示条数推算上一页。
  const [offsets, setOffsets] = useState([0])
  const offset = offsets[offsets.length - 1]
  const keyword = useDebouncedValue(search.trim())
  const searchPending = search.trim() !== keyword
  const scrollRef = useRef<HTMLDivElement>(null)
  const query = useQuery({
    queryKey: multicaTasksQueryKey(ownerId, 'table', profile.id, profile.revision, status, keyword, offset),
    queryFn: ({ signal }) => superAssistantApi.multicaTasks({
      profile_id: profile.id, revision: profile.revision,
      status: status === 'all' ? undefined : status, q: keyword,
      offset, limit: TASK_PAGE_SIZE,
    }, { signal }),
    enabled: active && !searchPending,
    staleTime: 30_000,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const problem = !searchPending && query.error ? taskFailure(query.error) : null
  const scopeFailed = problem !== null && problem.kind !== 'cancelled' && SCOPE_TASK_FAILURES.has(problem.kind)
  const page = searchPending || scopeFailed ? undefined : query.data
  const next = page?.next_offset
  const nextOffset = page && typeof next === 'number' && Number.isSafeInteger(next) && next > offset && next < page.total ? next : null

  useEffect(() => { scrollRef.current?.scrollTo({ top: 0 }) }, [offset, status, keyword])

  const columns: ColumnsType<MulticaTaskCard> = [
    {
      key: 'task', title: '任务',
      render: (_, card) => {
        const title = card.title.trim() || '未命名任务'
        return (
          <div className="min-w-0">
            {card.identifier && <div className="truncate font-mono text-[11px] text-muted-foreground" title={card.identifier}>{card.identifier}</div>}
            <button type="button" title={title} data-multica-task-row={card.id}
              className="line-clamp-2 min-w-0 rounded-sm text-left font-medium text-foreground [overflow-wrap:anywhere] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
              onClick={event => onOpenTask(card, event.currentTarget)}>{title}</button>
            <div className="truncate text-xs text-muted-foreground md:hidden" title={taskCardAssigneeText(card)}>{taskCardAssigneeText(card)}</div>
          </div>
        )
      },
    },
    {
      key: 'status', title: '任务状态', width: 84,
      render: (_, card) => <span className="block truncate" title={taskStatusLabel(card)}>{taskStatusLabel(card)}</span>,
    },
    {
      key: 'assignee', title: '负责人', width: '22%', responsive: ['md'],
      render: (_, card) => <span className="block truncate" title={taskCardAssigneeText(card)}>{taskCardAssigneeText(card)}</span>,
    },
    {
      key: 'execution', title: '智能体执行', width: 120,
      render: (_, card) => <MulticaTaskExecutionBadge state={executionState(card.id)} />,
    },
    {
      key: 'updated', title: '更新时间', width: 152, responsive: ['lg'],
      render: (_, card) => <span className="whitespace-nowrap tabular-nums text-muted-foreground">{formatDateTime(card.updated_at, { fallback: '未知' })}</span>,
    },
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="multica-tasks-table">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2.5 sm:px-4">
        <div className="relative min-w-[8rem] max-w-sm flex-1">
          <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" aria-label="搜索任务" placeholder="搜索标题或编号" value={search} maxLength={200} autoComplete="off"
            className="pl-9 max-md:h-11" onChange={event => { setSearch(event.currentTarget.value); setOffsets([0]) }} />
        </div>
        <Select value={status} onValueChange={value => {
          if (value !== 'all' && !isMulticaTaskStatus(value)) return
          setStatus(value)
          setOffsets([0])
        }}>
          <SelectTrigger aria-label="筛选任务状态" className="w-28 shrink-0 max-md:h-11"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部状态</SelectItem>
            {TASK_STATUSES.map(value => <SelectItem key={value} value={value}>{TASK_STATUS_LABEL[value]}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <div ref={scrollRef} role="region" aria-label="任务表格" tabIndex={0} data-testid="multica-tasks-table-scroll"
        className="min-h-0 flex-1 overflow-auto p-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:p-4">
        {problem && problem.kind !== 'cancelled' && (
          <MulticaTaskProblemAlert problem={problem} action={{
            label: '重试', loading: query.isFetching,
            onClick: SCOPE_TASK_FAILURES.has(problem.kind) ? onRevalidateScope : () => void query.refetch(),
          }} />
        )}
        {(page || !problem) && (
          <div aria-busy={searchPending || query.isFetching}>
            <ConfigProvider theme={{ components: { Table: {
              colorBgContainer: 'var(--card)',
              colorText: 'var(--foreground)',
              borderColor: 'var(--border)',
              headerBg: 'var(--muted)',
              headerColor: 'var(--foreground)',
              headerSplitColor: 'var(--border)',
              rowHoverBg: 'var(--color-bg-hover)',
            } } }}>
              <Table<MulticaTaskCard> size="small" tableLayout="fixed" rowKey="id" pagination={false}
                columns={columns} dataSource={page?.items ?? []} locale={{ emptyText: !page ? '正在读取任务…'
                  : page.total > 0 ? '此页没有可显示的任务。' : keyword || status !== 'all' ? '没有符合条件的任务' : '暂无任务' }} />
            </ConfigProvider>
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3 py-2 sm:px-4">
        <p role="status" className="text-xs tabular-nums text-muted-foreground">
          {page ? `共 ${page.total} 项 · ` : ''}第 {offsets.length} 页
        </p>
        <div role="group" aria-label="任务表格分页" className="flex items-center gap-1">
          <Button type="button" size="icon-sm" variant="outline" className="max-md:size-11" aria-label="上一页" title="上一页"
            disabled={offsets.length < 2 || query.isFetching} onClick={() => setOffsets(previous => previous.slice(0, -1))}>
            <ChevronLeft size={16} aria-hidden="true" />
          </Button>
          <Button type="button" size="icon-sm" variant="outline" className="max-md:size-11" aria-label="下一页" title="下一页"
            disabled={nextOffset === null || query.isFetching} onClick={() => {
              if (nextOffset !== null) setOffsets(previous => [...previous, nextOffset])
            }}>
            <ChevronRight size={16} aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  )
}
