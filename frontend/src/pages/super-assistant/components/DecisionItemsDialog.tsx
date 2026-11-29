import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ListChecks, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { v4 as uuidv4 } from 'uuid'
import { autoloopApi, type DecisionItem } from '@/api/autoloop'
import { Alert } from '@/components/ui/Alert'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { formatDateTime } from '@/utils/datetime'
import { refreshDecisionAlerts, useDecisionAlertStore } from '../decisionAlerts'
import { DialogShell } from './AssistantConfiguration'
import { errorText } from './assistantPanelUtils'
import { acceptDecision, isPendingDecision, isRecommendedLabel, PRIORITY_LABEL, sortDecisions, SOURCE_LABEL, type DecisionRequest, type DecisionSession } from './autoloopLogic'
import { IssueReference, textAreaClass, UntrustedOriginal } from './AutoLoopDetails'
import { AssistantMarkdown } from './AssistantConversation'

const UPDATED_NOTICE = '事项内容已更新。请重新阅读问题并确认答复。'

export default function DecisionItemsDialog({ initialId, session, onSelect, onOpenEvent, onClose }: {
  initialId?: string | null
  session: DecisionSession
  onSelect: (id: string | null) => void
  onOpenEvent: (id: string) => void
  onClose: () => void
}) {
  const selected = initialId ?? null
  const openCount = useDecisionAlertStore(state => state.primed ? state.openCount : null)
  const [items, setItems] = useState<DecisionItem[]>([])
  const [detail, setDetail] = useState<DecisionItem | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [previous, setPrevious] = useState<(string | null)[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [listLoading, setListLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [operationError, setOperationError] = useState('')
  const [notice, setNotice] = useState('')
  const [optionId, setOptionId] = useState('')
  const [freeText, setFreeText] = useState('')
  const [confirmHandled, setConfirmHandled] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const active = useRef(true)
  const listRequest = useRef(0)
  const detailRequest = useRef(0)
  const selectedRef = useRef(selected)
  const detailRef = useRef(detail)
  const handledTrigger = useRef<HTMLButtonElement>(null)
  const detailRegion = useRef<HTMLDivElement>(null)
  const listHeading = useRef<HTMLHeadingElement>(null)
  const focusListOnReturn = useRef(false)
  const listKey = useRef<string | null | undefined>(undefined)
  selectedRef.current = selected
  detailRef.current = detail

  const current = detail?.id === selected ? detail : null
  const actionable = !!current && isPendingDecision(current)
  const request = selected ? session.requests.get(selected) : undefined
  const busy = submitting || session.inFlight.size > 0
  // 请求可能已落库但浏览器未收到回执，因此不能从待办列表反推是否还有待核实的提交。
  const recoveries = [...session.requests.values()].filter(entry => entry.id !== selected && !items.some(item => item.id === entry.id))
  const split = !!selected || items.length > 0 || recoveries.length > 0

  const merge = useCallback((value: DecisionItem) => {
    const result = acceptDecision(session.items.get(value.id) ?? null, value)
    session.items.set(value.id, result)
    return result
  }, [session])

  function returnToList() {
    focusListOnReturn.current = true
    onSelect(null)
  }

  useEffect(() => { active.current = true; return () => { active.current = false; detailRequest.current++ } }, [])
  useEffect(() => {
    if (!selected && focusListOnReturn.current) {
      focusListOnReturn.current = false
      listHeading.current?.focus()
    }
  }, [selected])
  useEffect(() => {
    const generation = ++listRequest.current
    if (listKey.current !== cursor) {
      setListLoading(true)
      setError('')
      listKey.current = cursor
    }
    void autoloopApi.listDecisions('open', cursor).then(result => {
      if (generation !== listRequest.current) return
      const pending = sortDecisions(result.items.map(merge).filter(isPendingDecision))
      setItems(pending)
      setNext(result.hasMore ? result.nextCursor : null)
      setError('')
      if (cursor && !pending.length && !result.hasMore) {
        setCursor(null)
        setPrevious([])
      }
    }).catch(err => { if (generation === listRequest.current) setError(errorText(err, '待办事项加载失败')) })
      .finally(() => { if (generation === listRequest.current) setListLoading(false) })
    return () => { listRequest.current++ }
  }, [cursor, revision, merge])

  const loadDetail = useCallback(async (id: string, background = false) => {
    const generation = ++detailRequest.current
    if (!background) { setDetailLoading(true); setDetailError('') }
    try {
      const value = await autoloopApi.getDecision(id)
      if (!active.current || generation !== detailRequest.current || selectedRef.current !== id) return
      const before = detailRef.current?.id === id ? detailRef.current : null
      const merged = merge(value)
      if (background && before && isPendingDecision(before) && isPendingDecision(merged) && merged.contentVersion > before.contentVersion) {
        setNotice(UPDATED_NOTICE)
      }
      setDetail(merged)
      setDetailError('')
      if (!isPendingDecision(merged)) {
        setItems(list => list.some(item => item.id === id) ? list.filter(item => item.id !== id) : list)
        if (before && isPendingDecision(before)) void refreshDecisionAlerts()
      }
    } catch (err) {
      if (active.current && generation === detailRequest.current && selectedRef.current === id) setDetailError(errorText(err, '决策详情加载失败'))
    } finally {
      if (active.current && generation === detailRequest.current) setDetailLoading(false)
    }
  }, [merge, session])

  // 弹窗关闭后请求仍可完成；重开的弹窗也要清掉已确认的事项，不让旧列表响应复活它。
  const syncAfterRequest = useEffectEvent((acceptedId?: string) => {
    if (acceptedId) setItems(list => list.filter(item => item.id !== acceptedId))
    setRevision(value => value + 1)
    if (acceptedId && acceptedId === selected) {
      setDetail(session.items.get(acceptedId) ?? null)
      returnToList()
    } else if (selected) void loadDetail(selected, true)
  })
  useEffect(() => {
    const sync = (acceptedId?: string) => syncAfterRequest(acceptedId)
    session.listeners.add(sync)
    return () => { session.listeners.delete(sync) }
  }, [session])

  useEffect(() => {
    detailRegion.current?.scrollTo({ top: 0 })
    setDetail(selected ? session.items.get(selected) ?? null : null)
    setDetailError(''); setOperationError(''); setNotice(''); setOptionId(''); setFreeText(''); setConfirmHandled(false)
    if (selected) void loadDetail(selected)
    else setDetailLoading(false)
    return () => { detailRequest.current++ }
  }, [selected, loadDetail, session])
  useEffect(() => { setOptionId(''); setFreeText(''); setConfirmHandled(false) }, [current?.id, current?.contentVersion])
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (session.inFlight.size || confirmHandled || document.visibilityState !== 'visible') return
      if (selected && (actionable || !current)) void loadDetail(selected, true)
      setRevision(value => value + 1)
    }, 10000)
    return () => window.clearInterval(timer)
  }, [selected, actionable, current, loadDetail, session, confirmHandled])

  useEffect(() => {
    if (notice || operationError) detailRegion.current?.scrollTo({ top: 0 })
  }, [notice, operationError])

  function refresh() {
    setRevision(value => value + 1)
    if (selected) void loadDetail(selected)
    void refreshDecisionAlerts()
  }

  async function submit(kind: DecisionRequest['kind'], retry?: DecisionRequest) {
    if (!selected || session.inFlight.size) return
    let submission: DecisionRequest
    if (retry) {
      if (retry.id !== selected || session.requests.get(selected) !== retry) return
      submission = retry
    } else {
      if (!current || !isPendingDecision(current) || detailError || detailLoading || session.requests.has(selected)) return
      submission = {
        id: selected,
        kind,
        body: {
          expectedContentVersion: current.contentVersion,
          idempotencyKey: uuidv4(),
          ...(kind === 'decide' ? { optionId: optionId || undefined, freeText: freeText.trim() || undefined } : {}),
        },
      }
    }
    session.requests.set(submission.id, submission)
    session.inFlight.add(submission.id)
    detailRequest.current++
    setConfirmHandled(false)
    setDetailLoading(false)
    setSubmitting(true)
    setDetailError('')
    setOperationError('')
    setNotice('')
    let acceptedId: string | undefined
    try {
      const value = submission.kind === 'decide'
        ? await autoloopApi.decide(submission.id, submission.body)
        : await autoloopApi.markHandled(submission.id, submission.body)
      merge(value)
      session.requests.delete(submission.id)
      acceptedId = submission.id
      toast.success(submission.kind === 'decide' ? '已收到你的决定' : '已关闭本地事项')
    } catch (err) {
      const status = (err as { status?: number })?.status
      const definitive = !!status && status >= 400 && status < 500 && status !== 408
      if (definitive) session.requests.delete(submission.id)
      if (!active.current || selectedRef.current !== submission.id) return
      if (status === 409 || status === 412) {
        setOptionId(''); setFreeText('')
        if (status === 412) setNotice(UPDATED_NOTICE)
        else setOperationError('这次操作未被接受，请查看最新事项内容。')
        await loadDetail(submission.id)
      } else if (definitive) {
        setOperationError(errorText(err, '提交未被接受'))
      }
    } finally {
      session.inFlight.delete(submission.id)
      if (active.current) setSubmitting(false)
      for (const listener of session.listeners) listener(acceptedId)
      void refreshDecisionAlerts()
    }
  }

  const refreshButton = <Button size="icon-sm" variant="ghost" className="h-10 w-10 shrink-0" aria-label="刷新决策事项" title="刷新决策事项" disabled={busy} onClick={refresh}><RefreshCw size={16} /></Button>

  return <>
    <DialogShell
      title="决策事项"
      description="选择一个方案或填写答复。"
      size="wide"
      icon={<ListChecks size={18} />}
      onClose={onClose}
      onEscapeKeyDown={event => { if (confirmHandled) { event.preventDefault(); setConfirmHandled(false) } }}
      onInteractOutside={event => { if (confirmHandled) event.preventDefault() }}
      contentClassName="h-[min(90dvh,44rem)] sm:h-[min(88dvh,44rem)]"
    >
      <div className="flex min-h-0 flex-1">
        <div className={`${selected ? 'hidden md:flex' : 'flex'} min-h-0 w-full shrink-0 flex-col bg-background ${split ? 'md:w-72 md:border-r md:border-border lg:w-80' : ''}`}>
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border py-1 pl-4 pr-2">
            <h2 ref={listHeading} tabIndex={-1} className="flex items-center gap-2 rounded-sm text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              待办事项{openCount !== null && <Badge variant="secondary" className="tabular-nums">{openCount}</Badge>}
            </h2>
            {refreshButton}
          </div>
          {error && <Alert role="alert" variant="danger" className="m-3">{error}</Alert>}
          <section aria-label="事项列表" className="min-h-0 flex-1 overflow-y-auto p-3">
            {recoveries.length > 0 && <section aria-label="未核实的提交" className="mb-3 space-y-1 border-b border-border pb-3">
              <h3 className="px-2 text-xs font-medium text-muted-foreground">未核实的提交</h3>
              {recoveries.map(entry => <Button key={entry.id} type="button" variant="ghost" size="sm" disabled={busy} className="h-auto min-h-10 w-full justify-start whitespace-normal break-words px-2 text-left" onClick={() => onSelect(entry.id)}>{session.items.get(entry.id)?.title ?? '核实上次提交'}</Button>)}
            </section>}
            {listLoading ? <p role="status" className="p-3 text-sm text-muted-foreground">加载事项…</p> : items.length === 0 ? !error && <p className="px-3 py-12 text-center text-sm leading-6 text-muted-foreground">当前没有需要你决定的事项。</p> : items.map(item => (
              <button key={item.id} type="button" data-testid={`decision-item-${item.id}`} disabled={busy} onClick={() => onSelect(item.id)} aria-pressed={selected === item.id} className={`mb-2 w-full rounded-xl border p-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${selected === item.id ? 'border-brand bg-brand-soft' : 'border-border bg-card hover:bg-muted'}`}>
                <span className="block break-words text-sm font-medium leading-6">{item.title}</span>
                <span className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-muted-foreground"><Badge variant={item.priority === 'high' ? 'warning' : 'secondary'}>{PRIORITY_LABEL[item.priority]}优先</Badge><time dateTime={item.createdAt}>{formatDateTime(item.createdAt)}</time></span>
              </button>
            ))}
          </section>
          {(previous.length > 0 || next) && <div className="flex shrink-0 justify-between border-t border-border p-2"><Button size="sm" variant="ghost" disabled={busy || listLoading || !previous.length} onClick={() => { setCursor(previous[previous.length - 1]); setPrevious(value => value.slice(0, -1)) }}><ArrowLeft size={14} />上一页</Button><Button size="sm" variant="ghost" disabled={busy || listLoading || !next} onClick={() => { setPrevious(value => [...value, cursor]); setCursor(next) }}>下一页<ArrowRight size={14} /></Button></div>}
        </div>
        {split && <div className={`${selected ? 'flex' : 'hidden md:flex'} min-h-0 min-w-0 flex-1 flex-col`}>
          {selected && <div className="flex shrink-0 items-center justify-between border-b border-border px-2 py-1 md:hidden"><Button size="sm" variant="ghost" disabled={busy} className="h-10" onClick={returnToList}><ArrowLeft size={16} />返回事项列表</Button>{refreshButton}</div>}
          <div ref={detailRegion} tabIndex={-1} data-testid="decision-detail-scroll" className="min-h-0 flex-1 overflow-y-auto p-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:p-6">
            {notice && actionable && <Alert role="status" className="mb-4">{notice}</Alert>}
            {operationError && (actionable || !current) && <Alert role="alert" variant="danger" className="mb-4">{operationError}</Alert>}
            {detailError && <Alert role="alert" variant="danger" className="mb-4">{detailError}</Alert>}
            {!selected ? <p className="py-12 text-center text-sm text-muted-foreground">未选择事项</p>
              : !current ? !detailError && <p role="status" className="text-sm text-muted-foreground">加载决策详情…</p>
              : !actionable ? request ? <h2 className="break-words text-base font-semibold leading-7">{current.title}</h2> : (
                <div className="space-y-3 py-10 text-center">
                  <p role="status" className="text-sm text-muted-foreground">此事项已无需你决定。</p>
                  <Button size="sm" variant="ghost" className="hidden md:inline-flex" onClick={returnToList}><ArrowLeft size={16} />返回事项列表</Button>
                </div>
              ) : <div key={current.id} className="space-y-5">
                <header className="space-y-2">
                  <h2 className="break-words text-base font-semibold leading-7">{current.title}</h2>
                  <Badge variant="outline">{SOURCE_LABEL[current.source]}</Badge>
                </header>
                <section aria-label="发生了什么" className="space-y-2"><h3 className="text-xs font-medium text-muted-foreground">发生了什么</h3><AssistantMarkdown content={current.factsSummary} /></section>
                <section aria-label="待决定问题" className="space-y-3 border-t border-border pt-4">
                  <div className="space-y-2"><h3 className="text-xs font-medium text-muted-foreground">待你决定</h3><p className="whitespace-pre-wrap break-words text-sm font-medium leading-6">{current.question}</p></div>
                  <fieldset disabled={busy || !!request || detailLoading || !!detailError} className="space-y-3">
                    <legend className="sr-only">{current.options.length ? '选择决定' : '填写答复'}</legend>
                    {current.options.map(option => <label key={option.id} className={`flex min-h-12 cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm transition-colors ${optionId === option.id ? 'border-brand bg-brand-soft' : 'border-border hover:bg-muted'}`}><input type="radio" name={`decision-${current.id}`} value={option.id} checked={optionId === option.id} onChange={() => setOptionId(option.id)} className="mt-1 accent-[var(--color-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" /><span className="min-w-0 whitespace-pre-wrap break-words leading-6">{option.label}{current.recommendedOptionId === option.id && !isRecommendedLabel(option.label) && <Badge variant="secondary" className="ml-2">推荐</Badge>}</span></label>)}
                    {current.freeTextAllowed && <div className="space-y-2">
                      <label htmlFor="decision-reply" className="block text-sm font-medium">{current.options.length ? '补充答复' : '你的答复'}</label>
                      <textarea id="decision-reply" aria-describedby={current.options.length ? 'decision-reply-help' : undefined} rows={3} value={freeText} onChange={event => setFreeText(event.target.value)} className={textAreaClass} />
                      {current.options.length > 0 && <p id="decision-reply-help" className="text-xs leading-5 text-muted-foreground">填写后，将以这段文字作为答复。</p>}
                    </div>}
                  </fieldset>
                </section>
                {current.issueRef && <p className="text-xs leading-6 text-muted-foreground">关联任务：<IssueReference issueRef={current.issueRef} issueUrl={current.issueUrl} /></p>}
                {current.eventIds.length > 0 && <section aria-label="关联事件" className="flex flex-wrap items-center gap-2 text-xs"><span className="text-muted-foreground">关联事件</span>{current.eventIds.map(id => <Button key={id} variant="link" size="sm" className="h-auto whitespace-normal break-all py-1 text-left" onClick={() => onOpenEvent(id)}>查看事件 {id}</Button>)}</section>}
                {current.untrustedOriginal != null && <details className="rounded-lg border border-border">
                  <summary className="cursor-pointer rounded-lg px-3 py-3 text-xs font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">参考资料 / 技术详情</summary>
                  <div className="px-3 pb-3"><UntrustedOriginal value={current.untrustedOriginal} /></div>
                </details>}
              </div>}
          </div>
          {(actionable || request) && <section aria-label="决策操作" className="shrink-0 border-t border-border bg-popover px-4 py-3 sm:px-6">
            {request && !busy ? <Alert variant="warning"><p>上次操作是否收到尚未确认。</p><Button variant="outline" size="sm" className="mt-2" onClick={() => void submit(request.kind, request)}>核实上次提交</Button></Alert> : !actionable ? <p role="status" className="text-sm text-muted-foreground">正在确认提交…</p> : (
              <div className="flex items-center justify-between gap-3">
                <Button ref={handledTrigger} variant="ghost" className="h-11 px-2" loading={busy && request?.kind === 'handled'} disabled={busy || detailLoading || !!detailError} onClick={() => setConfirmHandled(true)}>关闭本地事项</Button>
                <Button className="h-11 min-w-28" loading={busy && request?.kind === 'decide'} disabled={busy || detailLoading || !!detailError || (!optionId && !freeText.trim())} onClick={() => void submit('decide')}>提交决定</Button>
              </div>
            )}
          </section>}
        </div>}
      </div>
    </DialogShell>
    <ConfirmDialog open={confirmHandled} layer="nested" onCloseAutoFocus={event => { event.preventDefault(); const trigger = handledTrigger.current; (trigger && !trigger.disabled ? trigger : detailRegion.current)?.focus() }} title="关闭本地事项？" variant="warning" description="关闭后，该事项会从待办中移除。此操作不代表关联任务已完成。" confirmText="确认关闭" onClose={() => setConfirmHandled(false)} onConfirm={() => void submit('handled')} />
  </>
}
