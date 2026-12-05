import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ListChecks, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { v4 as uuidv4 } from 'uuid'
import { autoloopApi, type DecisionItem } from '@/api/autoloop'
import { Alert } from '@/components/ui/Alert'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { EmptyState, LoadingState } from '@/components/ui/LoadingState'
import { formatDateTime } from '@/utils/datetime'
import { useAuthStore } from '@/stores/authStore'
import { refreshDecisionAlerts, useDecisionAlertStore } from '../decisionAlerts'
import { waitingLabel } from '../decisionAlertModel'
import { DialogShell } from './AssistantConfiguration'
import { errorText } from './assistantPanelUtils'
import { acceptDecision, isPendingDecision, isRecommendedLabel, sortDecisions, type DecisionRequest, type DecisionSession } from './autoloopLogic'
import { IssueReference, textAreaClass, UntrustedOriginal } from './AutoLoopDetails'
import { AssistantMarkdown } from './AssistantConversation'
import {
  DECISION_SOURCE_CLAUSE,
  HIGH_PRIORITY_LABEL,
  autoSelectTarget,
  contentUpdatedNotice,
  decisionAnswer,
  decisionWaitingLabel,
  dialogDescription,
  hasUnsentDraft,
  reconcileDraft,
  resolutionOutcome,
  sourceEventId,
  sourceTitleOf,
  submissionSummary,
} from '../decisionDialogModel'

const UPDATED_NOTICE = '事项内容已更新。请重新阅读问题并确认答复。'
const MINUTE_MS = 60_000
/** 选中项里的高优先级徽章改用实色底：半透明浅底叠在品牌浅底上，深色主题下对比度不足。 */
const SOLID_BADGE = 'bg-[var(--color-warning)] text-background'

/** 等待时长按分钟推进：挂载期间每分钟重算一次「已等待」。 */
function useMinuteClock() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE_MS)
    return () => window.clearInterval(timer)
  }, [])
  return now
}

/** 背景区默认露出三行，超出时渐隐并提供展开：先让人看到方案，再按需读背景。 */
function DecisionBackground({ content, version }: { content: string; version: number }) {
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const region = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = region.current
    if (!element || expanded) return
    // 只在折叠时测量；展开后按钮保留为「收起」，不再改回。
    const measure = () => { if (element.scrollHeight > element.clientHeight + 1) setOverflowing(true) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [expanded, version])
  return (
    <section aria-label="背景与详情" className="space-y-2 border-t border-border pt-4">
      <h3 className="text-xs font-medium text-muted-foreground">背景与详情</h3>
      <div className="relative">
        <div ref={region} className={`overflow-hidden [&_li]:leading-6 [&_p]:leading-6 ${expanded ? '' : 'max-h-[4.5rem]'}`}><AssistantMarkdown content={content} /></div>
        {!expanded && overflowing && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-popover to-transparent" />}
      </div>
      {overflowing && <Button variant="link" size="sm" className="h-auto px-0 py-1 text-xs" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '展开'}</Button>}
    </section>
  )
}

export default function DecisionItemsDialog({ initialId, session, onSelect, onOpenEvent, onClose }: {
  initialId?: string | null
  session: DecisionSession
  onSelect: (id: string | null) => void
  onOpenEvent: (id: string) => void
  onClose: () => void
}) {
  const selected = initialId ?? null
  const now = useMinuteClock()
  const currentUserId = useAuthStore(state => state.user?.id)
  const openCount = useDecisionAlertStore(state => state.primed ? state.openCount : null)
  const alertItems = useDecisionAlertStore(state => state.items)
  const [items, setItems] = useState<DecisionItem[]>([])
  const [detail, setDetail] = useState<DecisionItem | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [previous, setPrevious] = useState<(string | null)[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [listLoading, setListLoading] = useState(true)
  const [listPending, setListPending] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [operationError, setOperationError] = useState('')
  const [notice, setNotice] = useState('')
  const [updateNotice, setUpdateNotice] = useState('')
  const [sourceTitle, setSourceTitle] = useState('')
  const [optionId, setOptionId] = useState('')
  const [freeText, setFreeText] = useState('')
  const [confirmHandled, setConfirmHandled] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const active = useRef(true)
  const listRequest = useRef(0)
  const detailRequest = useRef(0)
  const selectedRef = useRef(selected)
  const detailRef = useRef(detail)
  const optionIdRef = useRef(optionId)
  const freeTextRef = useRef(freeText)
  const handledTrigger = useRef<HTMLButtonElement>(null)
  const detailRegion = useRef<HTMLDivElement>(null)
  const listHeading = useRef<HTMLHeadingElement>(null)
  const focusListOnReturn = useRef(false)
  const focusDetailOnEnter = useRef(false)
  const autoSelected = useRef(false)
  const discardReturnFocus = useRef<HTMLElement | null>(null)
  const listKey = useRef<string | null | undefined>(undefined)
  selectedRef.current = selected
  detailRef.current = detail
  optionIdRef.current = optionId
  freeTextRef.current = freeText

  const current = detail?.id === selected ? detail : null
  const actionable = !!current && isPendingDecision(current)
  const request = selected ? session.requests.get(selected) : undefined
  const busy = submitting || session.inFlight.size > 0
  // 提交结果未确认时草稿已经交出去（可在「未核实的提交」里找回），关闭不算丢稿。
  const hasDraft = actionable && !request && hasUnsentDraft(optionId, freeText)
  const sourceEvent = current ? sourceEventId(current.eventIds) : null
  const firstItem = items[0]
  // 请求可能已落库但浏览器未收到回执，因此不能从待办列表反推是否还有待核实的提交。
  const recoveries = [...session.requests.values()].filter(entry => entry.id !== selected && !items.some(item => item.id === entry.id))
  const split = !!selected || items.length > 0 || recoveries.length > 0
  // 详情加载期间保留操作栏的高度，避免加载完成后整块内容上跳。
  const loadingFooter = !!selected && !current && detailLoading && !request
  const replacesOption = !!current && optionId !== '' && freeText.trim() !== ''
  const replacedLabel = current?.options.find(option => option.id === optionId)?.label ?? ''
  const itemWaiting = current ? decisionWaitingLabel(current.createdAt, now) : null
  const summary = submissionSummary(optionId, freeText, current?.options ?? [])
  const outcome = current ? resolutionOutcome(current.resolution, { currentUserId, formatTime: formatDateTime }) : null

  const merge = useCallback((value: DecisionItem) => {
    const result = acceptDecision(session.items.get(value.id) ?? null, value)
    session.items.set(value.id, result)
    return result
  }, [session])

  function returnToList() {
    focusListOnReturn.current = true
    onSelect(null)
  }

  function chooseOption(id: string) {
    setOptionId(id)
    setUpdateNotice('')
  }

  function editFreeText(text: string) {
    setFreeText(text)
    setUpdateNotice('')
  }

  useEffect(() => { active.current = true; return () => { active.current = false; detailRequest.current++ } }, [])
  // 标题计数来自提醒轮询（15 秒一轮）；弹窗每次打开都重新拉列表，计数同步刷新一次才不会与列表条数对不上。
  useEffect(() => { void refreshDecisionAlerts() }, [])
  useEffect(() => {
    if (!selected && focusListOnReturn.current) {
      focusListOnReturn.current = false
      listHeading.current?.focus()
    }
    if (selected && focusDetailOnEnter.current) {
      focusDetailOnEnter.current = false
      detailRegion.current?.focus()
    }
  }, [selected])
  // 打开弹窗且未指定事项时，待办恰好一项就直接进入；只在首轮列表加载成功后判定一次。
  useEffect(() => {
    if (autoSelected.current || listLoading || error) return
    autoSelected.current = true
    const target = autoSelectTarget(selectedRef.current, items)
    if (!target) return
    focusDetailOnEnter.current = true
    onSelect(target)
  }, [listLoading, error, items, onSelect])
  useEffect(() => {
    const generation = ++listRequest.current
    if (listKey.current !== cursor) {
      setListLoading(true)
      setListPending(true)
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
    }).catch(err => { if (generation === listRequest.current) setError(errorText(err, '待决策加载失败')) })
      .finally(() => { if (generation === listRequest.current) { setListLoading(false); setListPending(false) } })
    return () => { listRequest.current++ }
  }, [cursor, revision, merge])
  useEffect(() => {
    if (refreshing && !listPending && !detailLoading) setRefreshing(false)
  }, [refreshing, listPending, detailLoading])

  const loadDetail = useCallback(async (id: string, background = false, silent = false) => {
    const generation = ++detailRequest.current
    if (!background) { setDetailLoading(true); setDetailError('') }
    try {
      const value = await autoloopApi.getDecision(id)
      if (!active.current || generation !== detailRequest.current || selectedRef.current !== id) return
      const before = detailRef.current?.id === id ? detailRef.current : null
      const merged = merge(value)
      // 内容在填写期间被更新：保留草稿并提示，所选方案已不存在时才作废。
      // 提交冲突后的重读不走这里——那条路径已清空草稿并要求重新阅读。
      if (!silent && before && isPendingDecision(before) && isPendingDecision(merged) && merged.contentVersion > before.contentVersion) {
        const reconciled = reconcileDraft(optionIdRef.current, merged.options)
        setUpdateNotice(contentUpdatedNotice({ optionDropped: reconciled.dropped, hasDraft: hasUnsentDraft(optionIdRef.current, freeTextRef.current) }))
        setOptionId(reconciled.optionId)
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
    setDetailError(''); setOperationError(''); setNotice(''); setUpdateNotice(''); setSourceTitle('')
    setOptionId(''); setFreeText(''); setConfirmHandled(false); setConfirmDiscard(false)
    if (selected) void loadDetail(selected)
    else setDetailLoading(false)
    return () => { detailRequest.current++ }
  }, [selected, loadDetail, session])
  // 草稿只随事项重置；同一事项的内容版本变化由 loadDetail 按上面的规则处理。
  useEffect(() => { setOptionId(''); setFreeText(''); setConfirmHandled(false) }, [current?.id])
  // 来源通知的标题只是补充信息：取不到时保留链接即可。
  useEffect(() => {
    setSourceTitle('')
    if (!sourceEvent) return
    let pending = true
    void autoloopApi.getEventTrace(sourceEvent)
      .then(trace => { if (pending) setSourceTitle(sourceTitleOf(trace) ?? '') })
      .catch(() => { /* 标题取不到不影响打开来源通知 */ })
    return () => { pending = false }
  }, [sourceEvent])
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (session.inFlight.size || confirmHandled || confirmDiscard || document.visibilityState !== 'visible') return
      if (selected && (actionable || !current)) void loadDetail(selected, true)
      setRevision(value => value + 1)
    }, 10000)
    return () => window.clearInterval(timer)
  }, [selected, actionable, current, loadDetail, session, confirmHandled, confirmDiscard])

  useEffect(() => {
    if (notice || operationError) detailRegion.current?.scrollTo({ top: 0 })
  }, [notice, operationError])

  function refresh() {
    if (busy || refreshing) return
    setRefreshing(true)
    setListPending(true)
    setRevision(value => value + 1)
    if (selected) void loadDetail(selected)
    void refreshDecisionAlerts()
  }

  function askBeforeDiscard() {
    discardReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setConfirmDiscard(true)
  }

  function requestClose() {
    if (hasDraft) askBeforeDiscard()
    else onClose()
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
    setConfirmDiscard(false)
    setDetailLoading(false)
    setSubmitting(true)
    setDetailError('')
    setOperationError('')
    setNotice('')
    setUpdateNotice('')
    let acceptedId: string | undefined
    try {
      const value = submission.kind === 'decide'
        ? await autoloopApi.decide(submission.id, submission.body)
        : await autoloopApi.markHandled(submission.id, submission.body)
      merge(value)
      session.requests.delete(submission.id)
      acceptedId = submission.id
      if (submission.kind === 'decide') {
        const answer = decisionAnswer(submission.body.optionId, submission.body.freeText, current?.options ?? [])
        toast.success('已提交决定', answer ? { description: answer } : undefined)
      } else {
        toast.success('已关闭此事项')
      }
    } catch (err) {
      const status = (err as { status?: number })?.status
      const definitive = !!status && status >= 400 && status < 500 && status !== 408
      if (definitive) session.requests.delete(submission.id)
      if (!active.current || selectedRef.current !== submission.id) return
      if (status === 409 || status === 412) {
        setOptionId(''); setFreeText('')
        if (status === 412) setNotice(UPDATED_NOTICE)
        else setOperationError('这次操作未被接受，请查看最新事项内容。')
        await loadDetail(submission.id, false, true)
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

  const refreshButton = <Button size="icon-sm" variant="ghost" className="h-10 w-10 shrink-0" aria-label="刷新决策事项" title="刷新决策事项" aria-busy={refreshing || undefined} aria-disabled={refreshing || undefined} disabled={busy} onClick={refresh}><RefreshCw size={16} className={refreshing ? 'animate-spin' : undefined} /></Button>

  return <>
    <DialogShell
      title="决策事项"
      description={dialogDescription(openCount, waitingLabel(alertItems, now))}
      size="wide"
      icon={<ListChecks size={18} />}
      onClose={requestClose}
      // 初始焦点离开刷新按钮：未选事项时落在左栏标题，深链进入时直接落在详情区。
      onOpenAutoFocus={event => { event.preventDefault(); (selected ? detailRegion.current : listHeading.current)?.focus() }}
      onEscapeKeyDown={event => {
        if (confirmHandled || confirmDiscard) { event.preventDefault(); setConfirmHandled(false); setConfirmDiscard(false) }
        else if (hasDraft) { event.preventDefault(); askBeforeDiscard() }
      }}
      onInteractOutside={event => {
        if (confirmHandled || confirmDiscard) event.preventDefault()
        else if (hasDraft) { event.preventDefault(); askBeforeDiscard() }
      }}
      contentClassName="h-[min(90dvh,52rem)] sm:h-[min(88dvh,52rem)]"
    >
      <div className="flex min-h-0 flex-1">
        <div className={`${selected ? 'hidden md:flex' : 'flex'} min-h-0 w-full shrink-0 flex-col bg-background ${split ? 'md:w-72 md:border-r md:border-border lg:w-80' : ''}`}>
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border py-1 pl-4 pr-2">
            <h2 ref={listHeading} tabIndex={-1} className="flex items-center gap-2 rounded-sm text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              待决策{openCount !== null && <Badge variant="secondary" className="tabular-nums">{openCount}</Badge>}
            </h2>
            {refreshButton}
          </div>
          {error && <Alert role="alert" variant="danger" className="m-3">{error}</Alert>}
          <section aria-label="事项列表" className="min-h-0 flex-1 overflow-y-auto p-3">
            {recoveries.length > 0 && <section aria-label="未核实的提交" className="mb-3 space-y-1 border-b border-border pb-3">
              <h3 className="px-2 text-xs font-medium text-muted-foreground">未核实的提交</h3>
              {recoveries.map(entry => <Button key={entry.id} type="button" variant="ghost" size="sm" disabled={busy} className="h-auto min-h-10 w-full justify-start whitespace-normal break-words px-2 text-left" onClick={() => onSelect(entry.id)}>{session.items.get(entry.id)?.title ?? '核实上次提交'}</Button>)}
            </section>}
            {listLoading ? <p role="status" className="p-3 text-sm text-muted-foreground">加载事项…</p> : items.length === 0 ? !error && <EmptyState title="当前没有需要你决定的事项。" /> : items.map(item => {
              const checked = selected === item.id
              const waiting = decisionWaitingLabel(item.createdAt, now)
              return (
                <button key={item.id} type="button" data-testid={`decision-item-${item.id}`} disabled={busy} onClick={() => onSelect(item.id)} aria-pressed={checked} title={item.title} className={`mb-2 w-full rounded-xl border p-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${checked ? 'border-brand bg-brand-soft' : 'border-border bg-card hover:bg-muted'}`}>
                  <span className="block line-clamp-2 break-words text-sm font-medium leading-5">{item.title}</span>
                  <span className="sr-only">，</span>
                  <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-muted-foreground">
                    {item.priority === 'high' && <><Badge variant="warning" className={checked ? SOLID_BADGE : undefined}>{HIGH_PRIORITY_LABEL}</Badge><span className="sr-only">，</span></>}
                    {waiting && <time dateTime={item.createdAt} title={formatDateTime(item.createdAt)}>{waiting}</time>}
                  </span>
                </button>
              )
            })}
          </section>
          {(previous.length > 0 || next) && <div className="flex shrink-0 justify-between border-t border-border p-2"><Button size="sm" variant="ghost" disabled={busy || listLoading || !previous.length} onClick={() => { setCursor(previous[previous.length - 1]); setPrevious(value => value.slice(0, -1)) }}><ArrowLeft size={14} />上一页</Button><Button size="sm" variant="ghost" disabled={busy || listLoading || !next} onClick={() => { setPrevious(value => [...value, cursor]); setCursor(next) }}>下一页<ArrowRight size={14} /></Button></div>}
        </div>
        {split && <div className={`${selected ? 'flex' : 'hidden md:flex'} min-h-0 min-w-0 flex-1 flex-col`}>
          {selected && <div className="flex shrink-0 items-center justify-between border-b border-border px-2 py-1 md:hidden"><Button size="sm" variant="ghost" disabled={busy} className="h-10" onClick={returnToList}><ArrowLeft size={16} />返回事项列表</Button>{refreshButton}</div>}
          <div ref={detailRegion} tabIndex={-1} data-testid="decision-detail-scroll" className="min-h-0 flex-1 overflow-y-auto p-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:p-6">
            {notice && actionable && <Alert role="status" className="mb-4">{notice}</Alert>}
            {operationError && (actionable || !current) && <Alert role="alert" variant="danger" className="mb-4">{operationError}</Alert>}
            {detailError && <Alert role="alert" variant="danger" className="mb-4">{detailError}</Alert>}
            {!selected ? <EmptyState title="选择一个事项" action={firstItem && <Button size="sm" variant="outline" onClick={() => onSelect(firstItem.id)}>处理最紧急的事项</Button>} />
              : !current ? !detailError && <div role="status" className="py-8"><LoadingState message="加载决策详情…" /></div>
              : !actionable ? request ? <h2 className="break-words text-base font-semibold leading-7">{current.title}</h2> : (
                <div className="space-y-3">
                  <h2 className="break-words text-base font-semibold leading-7">{current.title}</h2>
                  <div className="rounded-lg border border-border p-3 text-sm leading-6">
                    <p role="status" className="text-muted-foreground">此事项已无需你决定。</p>
                    {outcome && <p className="mt-1 break-words">{outcome}</p>}
                  </div>
                  <Button size="sm" variant="ghost" className="hidden md:inline-flex" onClick={returnToList}><ArrowLeft size={16} />返回事项列表</Button>
                </div>
              ) : <div key={current.id} className="space-y-5">
                <header className="space-y-1">
                  <h2 className="break-words text-base font-semibold leading-7">{current.title}</h2>
                  <p className="text-xs leading-5 text-muted-foreground">{DECISION_SOURCE_CLAUSE[current.source]} · {formatDateTime(current.createdAt)}{itemWaiting ? ` · ${itemWaiting}` : ''}</p>
                </header>
                <section aria-label="待决定问题" className="space-y-3">
                  <div className="space-y-2"><h3 className="text-xs font-medium text-muted-foreground">待你决定</h3><p className="whitespace-pre-wrap break-words text-sm font-medium leading-6">{current.question}</p></div>
                  <fieldset disabled={busy || !!request || detailLoading || !!detailError} className="space-y-3">
                    <legend className="sr-only">{current.options.length ? '选择决定' : '填写答复'}</legend>
                    {current.options.map(option => {
                      const checked = optionId === option.id
                      const recommended = current.recommendedOptionId === option.id && !isRecommendedLabel(option.label)
                      return (
                        <label key={option.id} className={`flex min-h-14 cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${checked ? 'border-brand bg-brand-soft [box-shadow:inset_0_0_0_1px_var(--color-nav-bg)]' : 'border-border hover:bg-muted'}`}>
                          {/* 16px 单选框包在一行高的盒子里：与首行文字居中对齐，多行时不跟着居中下沉。 */}
                          <span className="flex h-6 shrink-0 items-center self-start">
                            <input type="radio" name={`decision-${current.id}`} value={option.id} checked={checked} onChange={() => chooseOption(option.id)} className="h-4 w-4 accent-[var(--color-primary)] focus-visible:outline-none" />
                          </span>
                          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-6">
                            {recommended && <Badge variant="info" className="mr-2 align-[-0.125em]">助手推荐</Badge>}
                            {option.label}
                          </span>
                        </label>
                      )
                    })}
                    {current.freeTextAllowed && <div className="space-y-2">
                      <label htmlFor="decision-reply" className="block text-sm font-medium">{current.options.length ? '其他答复（可选）' : '你的答复'}</label>
                      <textarea id="decision-reply" aria-describedby={current.options.length ? 'decision-reply-help' : undefined} rows={3} value={freeText} onChange={event => editFreeText(event.target.value)} placeholder={current.options.length ? '以上方案都不合适时，写下你的答复' : '写下你的答复'} className={textAreaClass} />
                      {replacesOption
                        ? <Alert id="decision-reply-help" variant="info">提交的是这段文字，不会带上已选的「{replacedLabel}」。</Alert>
                        : current.options.length > 0 && <p id="decision-reply-help" className="text-xs leading-5 text-muted-foreground">填写后将以此文字作为答复，替代上方所选方案。</p>}
                    </div>}
                  </fieldset>
                </section>
                <DecisionBackground content={current.factsSummary} version={current.contentVersion} />
                <section aria-label="关联信息" className="space-y-2 border-t border-border pt-4 text-xs leading-6">
                  {current.issueRef && <p className="text-muted-foreground">关联任务：<IssueReference issueRef={current.issueRef} issueUrl={current.issueUrl} /></p>}
                  {sourceEvent && <p className="flex items-center gap-2">
                    <Button variant="link" size="sm" className="h-auto shrink-0 whitespace-normal py-1 text-left" onClick={() => onOpenEvent(sourceEvent)}>查看来源通知</Button>
                    {sourceTitle && <span className="min-w-0 truncate text-muted-foreground" title={sourceTitle}>{sourceTitle}</span>}
                  </p>}
                  {current.untrustedOriginal != null && <details className="rounded-lg border border-border">
                    <summary className="cursor-pointer rounded-lg px-3 py-3 font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">原始内容</summary>
                    <div className="px-3 pb-3"><UntrustedOriginal value={current.untrustedOriginal} unclamped /></div>
                  </details>}
                </section>
              </div>}
          </div>
          {(actionable || request || loadingFooter) && <section aria-label="决策操作" className="shrink-0 border-t border-border bg-popover px-4 py-3 sm:px-6">
            {loadingFooter ? <div aria-hidden="true" className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3"><div className="h-5 min-w-0 flex-1" /><div className="h-11" /></div>
              : request && !busy ? <Alert variant="warning"><p>上次操作是否收到尚未确认。</p><Button variant="outline" size="sm" className="mt-2" onClick={() => void submit(request.kind, request)}>核实上次提交</Button></Alert>
              : !actionable ? <p role="status" className="text-sm text-muted-foreground">正在确认提交…</p>
              : <>
                {updateNotice && <Alert role="status" variant="warning" className="mb-3">{updateNotice}</Alert>}
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                  <p id="decision-submit-summary" title={summary} className="min-w-0 truncate text-[13px] leading-5 text-muted-foreground">{summary}</p>
                  <div className="flex shrink-0 items-center justify-end gap-2">
                    <Button ref={handledTrigger} variant="outline" className="h-11 px-3" loading={busy && request?.kind === 'handled'} disabled={busy || detailLoading || !!detailError} onClick={() => setConfirmHandled(true)}>关闭此事项</Button>
                    <Button className="h-11 min-w-28" aria-describedby="decision-submit-summary" loading={busy && request?.kind === 'decide'} disabled={busy || detailLoading || !!detailError || (!optionId && !freeText.trim())} onClick={() => void submit('decide')}>提交决定</Button>
                  </div>
                </div>
              </>}
          </section>}
        </div>}
      </div>
    </DialogShell>
    <ConfirmDialog open={confirmHandled} layer="nested" onCloseAutoFocus={event => { event.preventDefault(); const trigger = handledTrigger.current; (trigger && !trigger.disabled ? trigger : detailRegion.current)?.focus() }} title="关闭此事项？" variant="default" description="关闭后，它将从待决策中移除，且无法在这里恢复。这不代表关联任务已完成。" confirmText="确认关闭" onClose={() => setConfirmHandled(false)} onConfirm={() => void submit('handled')} />
    <ConfirmDialog open={confirmDiscard} layer="nested" title="还有未提交的决定" variant="default" description="关闭后，刚才的选择和答复不会保存。" cancelText="继续编辑" confirmText="放弃并关闭"
      onCloseAutoFocus={event => { event.preventDefault(); const target = discardReturnFocus.current; (target && target.isConnected ? target : detailRegion.current)?.focus() }}
      onClose={() => setConfirmDiscard(false)} onConfirm={() => { setConfirmDiscard(false); onClose() }} />
  </>
}
