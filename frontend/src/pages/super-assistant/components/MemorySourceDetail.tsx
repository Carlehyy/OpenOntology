import { Check, ChevronUp, Loader2, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'

import type { MemoryRecallItem, MemorySource } from '@/api/superAssistant'
import { Alert } from '@/components/ui/Alert'
import { Button } from '@/components/ui/Button'
import { formatDateTime } from '@/utils/datetime'
import {
  MEMORY_TRACK_MAX_POLLS,
  SAME_SOURCE_KEEP_GUIDANCE,
  canForgetMemorySource,
  memorySourceRoleLabel,
  memorySourceStatusPresentation,
  type MemorySourceTone,
  type MemoryTrackedSource,
} from './memoryPanelLogic'

const SOURCE_TONE_CLASS: Record<MemorySourceTone, string> = {
  ok: 'bg-success-bg text-success',
  busy: 'bg-[var(--color-bg-hover)] text-[var(--color-text-secondary)]',
  warn: 'bg-[var(--color-danger-bg)] text-[var(--color-danger)]',
  muted: 'bg-[var(--color-bg-base)] text-[var(--color-text-tertiary)]',
}

/** 来源状态标签：列表卡与内联详情共用（synced 一律显示「已处理」） */
export function MemorySourceStatusTag({ source }: { source: Pick<MemorySource, 'status'> }) {
  const presentation = memorySourceStatusPresentation(source.status)
  return (
    <span
      data-testid={`memory-source-status-${source.status}`}
      className={`rounded px-1.5 py-0.5 text-[10px] ${SOURCE_TONE_CLASS[presentation.tone]}`}
    >
      {presentation.label}
    </span>
  )
}

/** 从本详情用「记住」独立保存的来源，以及它是否被本轮召回命中 */
export interface MemoryKeepReference {
  source: MemorySource
  recalled: boolean
}

export interface MemorySourceDetailProps {
  source: MemorySource | null
  /** 详情请求进行中（尚无快照时展示占位，已有快照时静默重验） */
  loading: boolean
  error: string | null
  /** 按 ID 跟踪状态：用户新建/刚请求遗忘的来源，等待后台终态 */
  tracked: MemoryTrackedSource | null
  /** 本轮召回中引用该来源的其它记忆（同源多条时给出先保存再忘记指引） */
  siblingItems: MemoryRecallItem[]
  keeps: MemoryKeepReference[]
  /** 引用它的召回项已撤下时脱离召回项单独展示，不再内嵌其下 */
  standalone: boolean
  busy: boolean
  onRetryLoad: () => void
  onClose: () => void
  onForget: (source: MemorySource) => void
  onCorrect: (source: MemorySource) => void
  onRememberKeep: () => void
  onRecheck: () => void
  onRequery: () => void
}

/** Alert 内部是单个 flex 子容器：多条内容须自带块级排布 */
const ALERT_BODY_CLASS = 'grid gap-1.5'

/** 按 ID 跟踪的非终态提示（列表卡与内联详情共用）：等待中如实说「正在确认」；
 *  检查失败或次数用尽时停止自动检查并给手动出口，绝不把未确认说成已完成。 */
export function MemoryTrackNotice({ tracked, onRecheck }: {
  tracked: MemoryTrackedSource | null | undefined
  onRecheck: () => void
}) {
  if (!tracked || tracked.state === 'settled') return null
  if (tracked.state === 'waiting') {
    return (
      <div role="status" data-testid="memory-source-track-waiting" className="mt-2 flex items-center gap-1.5 text-[11px] leading-4 text-[var(--color-text-secondary)]">
        <Loader2 size={12} className="animate-spin" aria-hidden="true" />
        正在确认后台处理结果…
      </div>
    )
  }
  return (
    <Alert variant="warning" role="status" data-testid="memory-source-track-unconfirmed" className="mt-2 text-[11px] leading-4">
      <div className={ALERT_BODY_CLASS}>
        <span>
          {tracked.error
            ? `状态检查失败：${tracked.error}。已停止自动检查。`
            : `后台仍在处理，已自动检查 ${MEMORY_TRACK_MAX_POLLS} 次后停止。`}
        </span>
        <div>
          <Button variant="outline" size="sm" onClick={onRecheck}>
            <RefreshCw size={12} aria-hidden="true" /> 重新检查
          </Button>
        </div>
      </div>
    </Alert>
  )
}

/** 召回项「查看来源」的内联详情：先给原文、角色和状态，再提供「忘记此来源」。
 *  内联而非弹窗——确认只走唯一的 ConfirmDialog，避免双层弹窗。 */
export function MemorySourceDetail({
  source, loading, error, tracked, siblingItems, keeps, standalone, busy,
  onRetryLoad, onClose, onForget, onCorrect, onRememberKeep, onRecheck, onRequery,
}: MemorySourceDetailProps) {
  const forgotten = source?.status === 'forgotten'
  const showKeepGuidance = !forgotten && (siblingItems.length > 0 || keeps.length > 0)

  return (
    <div
      data-testid="memory-source-detail"
      className="rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-3"
    >
      <div className="flex items-center gap-2">
        <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--color-text-tertiary)]">来源原文</span>
        {source && (
          <span className="truncate font-mono text-[10px] text-[var(--color-text-tertiary)]" title={source.id}>
            {source.id.slice(0, 8)}
          </span>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="收起来源详情"
          title="收起来源详情"
          className="ml-auto flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronUp size={14} aria-hidden="true" />
        </button>
      </div>

      {source && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="rounded bg-brand-soft px-1.5 py-0.5 text-[10px] text-brand-ink">{memorySourceRoleLabel(source)}</span>
          <MemorySourceStatusTag source={source} />
          {source.correction_of && (
            <span
              className="rounded bg-[var(--color-bg-base)] px-1.5 py-0.5 text-[10px] text-[var(--color-text-tertiary)]"
              title={`更正于来源 ${source.correction_of}`}
            >
              更正
            </span>
          )}
          <span
            className="ml-auto text-[10px] text-[var(--color-text-tertiary)]"
            title={`发生时间 ${formatDateTime(source.occurred_at)}`}
          >
            {formatDateTime(source.occurred_at ?? source.created_at)}
          </span>
        </div>
      )}

      {!source && loading && (
        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--color-text-tertiary)]" role="status">
          <Loader2 size={12} className="animate-spin" aria-hidden="true" /> 正在加载来源详情…
        </div>
      )}
      {/* 请求失败如实提示：没有快照时给完整错误态（不能在看不到原文时发起忘记）；
          已有列表带来的快照时保留内容，但明确说明这次没刷新成功 */}
      {error && (source ? (
        <Alert variant="warning" role="status" data-testid="memory-source-detail-stale" className="mt-2 text-[11px] leading-4">
          <div className={ALERT_BODY_CLASS}>
            <span>来源详情刷新失败，以下为之前获取的内容：{error}</span>
            <div><Button variant="outline" size="sm" onClick={onRetryLoad}>重试</Button></div>
          </div>
        </Alert>
      ) : !loading && (
        <Alert variant="warning" role="alert" className="mt-2 text-[11px] leading-4">
          <div className={ALERT_BODY_CLASS}>
            <span>来源详情加载失败：{error}</span>
            <div><Button variant="outline" size="sm" onClick={onRetryLoad}>重试</Button></div>
          </div>
        </Alert>
      ))}
      {source && (
        <p
          data-testid="memory-source-detail-content"
          className={`mt-2 whitespace-pre-wrap break-words rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-base)] p-2.5 text-xs leading-5 ${
            forgotten ? 'text-[var(--color-text-tertiary)]' : 'text-[var(--color-text-primary)]'}`}
        >
          {forgotten ? '原文已随遗忘清除' : source.content}
        </p>
      )}
      {source?.error && (
        <p className="mt-1 text-[10px] leading-4 text-[var(--color-danger)]" title={source.error}>{source.error}</p>
      )}

      {/* 按 ID 跟踪：等待 / 检查失败 / 次数用尽，三种非终态都如实说明并给手动出口 */}
      <MemoryTrackNotice tracked={tracked} onRecheck={onRecheck} />
      {tracked?.state === 'settled' && forgotten && (
        <p className="mt-2 text-[11px] leading-4 text-[var(--color-text-secondary)]">
          后台已确认：该来源及其沉淀出的相关记忆已清理
        </p>
      )}

      {/* 同源多条：先把要保留的内容用「记住」独立保存，确认可召回后再忘记 */}
      {showKeepGuidance && (
        <Alert variant="info" data-testid="memory-source-keep-guidance" className="mt-2 text-[11px] leading-4">
          <div className={ALERT_BODY_CLASS}>
            {siblingItems.length > 0 && (
              <div>
                <p>本轮召回中有 {siblingItems.length} 条其它记忆也引用该来源：</p>
                {siblingItems.map(item => (
                  <p key={item.id} className="mt-1 break-words text-[var(--color-text-primary)]">· {item.text}</p>
                ))}
              </div>
            )}
            <p>{SAME_SOURCE_KEEP_GUIDANCE}</p>
            {keeps.length > 0 && (
              <div data-testid="memory-source-keeps" className="grid gap-1">
                {keeps.map(({ source: keep, recalled }) => {
                  // 「本轮召回已命中」只给 source_ids 的实际命中；处理完成 ≠ 一定能召回
                  const settledHit = keep.status === 'synced' && recalled
                  return (
                    <div key={keep.id} className="flex items-start gap-1.5">
                      {settledHit
                        ? <Check size={12} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
                        : <Loader2 size={12} className="mt-0.5 shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />}
                      <span className="min-w-0 flex-1 break-words text-[var(--color-text-secondary)]">
                        已独立保存：「{keep.content}」· {memorySourceStatusPresentation(keep.status).label}
                        {keep.status === 'synced'
                          ? (recalled ? '，本轮召回已命中' : '，本轮召回未命中，可重新召回验证')
                          : '，处理完成后重新召回验证'}
                      </span>
                    </div>
                  )
                })}
                <div>
                  <Button variant="outline" size="sm" onClick={onRequery} disabled={busy}>
                    <RefreshCw size={12} aria-hidden="true" /> 重新召回验证
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Alert>
      )}

      {source && canForgetMemorySource(source) && (
        <div className="mt-2.5 flex flex-wrap justify-end gap-1.5">
          <Button variant="outline" size="sm" data-testid="memory-source-keep-open" onClick={onRememberKeep}>
            <Plus size={12} aria-hidden="true" /> 记住要保留的内容
          </Button>
          <Button variant="outline" size="sm" onClick={() => onCorrect(source)}>
            <Pencil size={12} aria-hidden="true" /> 更正
          </Button>
          <Button
            variant="danger"
            size="sm"
            onClick={() => onForget(source)}
            disabled={busy}
            data-testid="memory-source-detail-forget"
          >
            <Trash2 size={12} aria-hidden="true" /> 忘记此来源
          </Button>
        </div>
      )}
      {standalone && forgotten && (
        <p className="mt-1.5 text-[10px] leading-4 text-[var(--color-text-tertiary)]">
          引用该来源的召回结果已撤下
        </p>
      )}
    </div>
  )
}
