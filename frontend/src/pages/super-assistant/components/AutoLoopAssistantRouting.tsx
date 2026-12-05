import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ArrowLeft, ArrowRight, Pencil, RefreshCw } from 'lucide-react'
import { autoloopApi, type AutoLoopEventTrace, type AutoLoopPage, type AutoLoopRoutingPolicy } from '@/api/autoloop'
import { Alert } from '@/components/ui/Alert'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/LoadingState'
import { formatDateTime } from '@/utils/datetime'
import { errorText } from './assistantPanelUtils'
import { eventConclusion, outcomeBadgeClass, promptProvenance, routingPromptLabel } from './autoloopDisplay'
import { assessmentBadge, countAttention, humanizeReason, isTruncatedSummary, orderAssessments } from './assistantRoutingModel'

/** 展开被截断的依据时向详情接口补全全文的结果，按事件 id 缓存，重复展开不重复请求。 */
type FullReasonState = { status: 'loading' } | { status: 'done'; text: string } | { status: 'failed' }

/** 收起态下是否真的放不下：按实际排版测量，列宽随弹窗宽度变化，按字数估算会在部分宽度下失准。 */
function useClipped(ref: RefObject<HTMLElement | null>, active: boolean, text: string) {
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    setClipped(false)
    const element = ref.current
    if (!active || !element) return
    // 只在收起态置位；展开后保持原值，「收起依据」按钮才不会消失
    const measure = () => { if (element.scrollHeight > element.clientHeight + 1) setClipped(true) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, active, text])
  return clipped
}

function AssessmentRow({ item, fullReason, onExpand, onOpenEvent, onOpenDecision }: {
  item: AutoLoopEventTrace
  fullReason: FullReasonState | undefined
  onExpand: (item: AutoLoopEventTrace) => void
  onOpenEvent: (id: string) => void
  onOpenDecision: (id: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const reasonRef = useRef<HTMLParagraphElement>(null)
  const { label, variant } = assessmentBadge(item.outcome, item.action)
  // 结论行已说明处理结果，依据区只放研判理由；没有理由的历史事件不渲染这一区
  const reason = humanizeReason(item.reason)
  const provenance = promptProvenance(item.routingPromptVersion)
  const reasonText = expanded && fullReason?.status === 'done' ? fullReason.text : reason
  const clipped = useClipped(reasonRef, !!reason && !expanded, reasonText)
  // 「展开依据」只在真有内容看不到时出现：排版放不下，或列表摘要本身被服务端截断（全文要向详情接口补全）
  const expandable = clipped || isTruncatedSummary(reason)
  return (
    <li className="grid grid-cols-1 gap-x-3 gap-y-2 py-3 lg:grid-cols-[7.5rem_minmax(0,1fr)_auto] lg:items-start">
      <div className="min-w-0">
        <Badge variant={variant} className={`whitespace-nowrap ${outcomeBadgeClass(item.outcome)}`}>{label}</Badge>
      </div>
      <div className="min-w-0 space-y-1.5">
        <p className="text-sm font-medium leading-6 text-foreground">{eventConclusion(item)}</p>
        <p className="line-clamp-2 break-words text-xs leading-5 text-muted-foreground">{item.title?.trim() || '未命名事件'}</p>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <time dateTime={item.receivedAt} className="tabular-nums">{formatDateTime(item.receivedAt, { fallback: '时间未知' })}</time>
          {/* 本列表只放助手研判的事件：研判完成后标注来源「助手」，处理中的不标 */}
          {item.outcome !== 'pending' && <><span>·</span><Badge variant="outline">助手</Badge></>}
        </div>
        {reason && (
          <div className="space-y-1" aria-busy={expanded && fullReason?.status === 'loading'}>
            {/* 收起态按 3 行（3 × leading-6）裁切，不用 line-clamp：被裁掉的行要参与排版，才能据此判断是否提供展开 */}
            <p ref={reasonRef} className={`max-w-[38rem] overflow-hidden whitespace-pre-wrap break-words text-sm leading-6 text-muted-foreground ${expanded ? '' : 'max-h-[4.5rem]'}`}>{reasonText}</p>
            {(expandable || expanded) && <Button type="button" variant="link" size="sm" className="px-0 text-brand-ink max-md:h-11" aria-expanded={expanded} onClick={() => { setExpanded(!expanded); if (!expanded) onExpand(item) }}>{expanded ? '收起依据' : '展开依据'}</Button>}
            {expanded && fullReason?.status === 'loading' && <span role="status" className="sr-only">完整依据加载中…</span>}
            {expanded && fullReason?.status === 'failed' && <p className="text-xs text-muted-foreground">完整依据加载失败，可在详情中查看</p>}
            {expanded && provenance && <p className="text-xs text-muted-foreground">研判提示词：{provenance}</p>}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {item.decisionItemId && <Button type="button" size="sm" variant="outline" className="max-md:h-11" onClick={() => onOpenDecision(item.decisionItemId!)}>查看决策事项</Button>}
        <Button type="button" size="sm" variant="ghost" className="text-brand-ink max-md:h-11" onClick={() => onOpenEvent(item.id)}>查看详情</Button>
      </div>
    </li>
  )
}

export default function AutoLoopAssistantRouting({ onOpenEvent, onOpenDecision, onViewAll, policy, policyLoading, policyError, onEditPolicy, onRetryPolicy }: {
  onOpenEvent: (id: string) => void
  onOpenDecision: (id: string) => void
  onViewAll: () => void
  policy: AutoLoopRoutingPolicy | null
  policyLoading: boolean
  policyError: string
  onEditPolicy: () => void
  onRetryPolicy: () => void
}) {
  const [cursors, setCursors] = useState<(string | null)[]>([null])
  const [result, setResult] = useState<AutoLoopPage<AutoLoopEventTrace> | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [fullReasons, setFullReasons] = useState<Record<string, FullReasonState>>({})
  const cursor = cursors[cursors.length - 1]
  const reload = () => setRevision(value => value + 1)

  useEffect(() => {
    let current = true
    setLoading(true)
    setError('')
    void autoloopApi.listEventTraces({ route: 'assistant' }, cursor, 10).then(data => {
      if (current) setResult(data)
    }).catch(err => {
      if (current) setError(errorText(err, '研判记录加载失败。'))
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [cursor, revision])

  const items = result?.items ?? []
  // 列表按游标分页：置顶与计数只作用于已加载的这一页，不是全量口径
  const orderedItems = orderAssessments(items)
  const attentionCount = countAttention(items)

  // 列表接口把研判依据硬截到 200 字：只有以「…」结尾的摘要才需要补全，未截断的展开即是全文
  function ensureFullReason(item: AutoLoopEventTrace) {
    const reason = humanizeReason(item.reason)
    if (!isTruncatedSummary(reason) || fullReasons[item.id]) return
    setFullReasons(current => ({ ...current, [item.id]: { status: 'loading' } }))
    void autoloopApi.getEventTrace(item.id).then(detail => {
      setFullReasons(current => ({ ...current, [item.id]: { status: 'done', text: detail?.reason ? humanizeReason(detail.reason) : reason } }))
    }).catch(() => {
      setFullReasons(current => ({ ...current, [item.id]: { status: 'failed' } }))
    })
  }

  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4 sm:p-5" aria-label="未命中事件研判">
      <div className="space-y-3 border-b border-border pb-4" aria-busy={policyLoading}>
        <div className="flex min-h-12 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h2 className="text-sm font-semibold">研判提示词</h2>
            <p className="text-xs leading-5 text-muted-foreground">未命中任何启用规则的事件由助手只读研判：需要你决定的转人工，其余忽略，不会写入外部系统</p>
          </div>
          <Button type="button" className="max-md:h-11" data-rule-routing-edit-policy disabled={!policy || !!policyError || policyLoading} onClick={onEditPolicy}><Pencil size={16} aria-hidden="true" />编辑研判提示词</Button>
        </div>
        {policyError ? <Alert role="alert" variant="danger">
          {policyError} <Button type="button" size="sm" variant="outline" onClick={onRetryPolicy}>重试加载提示词</Button>
        </Alert> : policy ? <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{routingPromptLabel(policy.version, policy.promptText)}</Badge>
          {policy.updatedAt && <span className="text-xs text-muted-foreground">更新于 <time dateTime={policy.updatedAt}>{formatDateTime(policy.updatedAt)}</time></span>}
        </div> : <p className="text-xs text-muted-foreground" role="status">正在读取生效版本…</p>}
      </div>
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold">未命中事件研判</h2>
          {attentionCount > 0 && <Badge variant="warning" className="tabular-nums" title="当前列表里需要你处理的条数">待你处理 {attentionCount}</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button type="button" size="icon" variant="ghost" className="max-md:size-11" disabled={loading} aria-label="刷新研判记录" title="刷新研判记录" onClick={reload}><RefreshCw size={16} aria-hidden="true" /></Button>
          <Button type="button" variant="outline" className="max-md:h-11" onClick={onViewAll}>查看未命中流水</Button>
        </div>
      </div>
      <div aria-busy={loading}>
        {error ? <Alert role="alert" variant="danger">{error} <Button type="button" size="sm" variant="outline" onClick={reload}>重试加载研判记录</Button></Alert>
          : loading ? <div className="space-y-2" role="status"><span className="sr-only">加载研判记录…</span>{[0, 1, 2].map(row => <div key={row} className="h-14 rounded-md bg-muted" aria-hidden="true" />)}</div>
            : items.length ? (
              <ul className="divide-y divide-border border-t border-border">
                {orderedItems.map(item => <AssessmentRow key={item.id} item={item} fullReason={fullReasons[item.id]} onExpand={ensureFullReason} onOpenEvent={onOpenEvent} onOpenDecision={onOpenDecision} />)}
              </ul>
            ) : <EmptyState title="暂无研判记录" description="未命中启用规则的事件，助手完成研判后会出现在这里" />}
      </div>
      {((result?.hasMore ?? false) || cursors.length > 1) && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-2" aria-label="研判记录分页">
          <span className="mr-1 text-xs tabular-nums text-muted-foreground" aria-live="polite">第 {cursors.length} 页</span>
          <Button type="button" size="sm" variant="ghost" className="max-md:h-11" disabled={loading || cursors.length === 1} onClick={() => setCursors(value => value.slice(0, -1))}><ArrowLeft size={14} aria-hidden="true" />上一页</Button>
          <Button type="button" size="sm" variant="ghost" className="max-md:h-11" disabled={loading || Boolean(error) || !result?.nextCursor} onClick={() => setCursors(value => [...value, result!.nextCursor])}>下一页<ArrowRight size={14} aria-hidden="true" /></Button>
        </div>
      )}
    </section>
  )
}
