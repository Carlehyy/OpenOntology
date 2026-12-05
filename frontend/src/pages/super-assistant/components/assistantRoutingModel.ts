import type { AutoLoopEventTrace, AutoLoopOutcome } from '@/api/autoloop'
import type { BadgeProps } from '@/components/ui/Badge'
// 相对路径 + .ts 扩展名（与同目录 autoloopDisplay.ts 同例）：本模块是无 DOM 纯函数层，
// 供 node --experimental-strip-types 单测直接加载；@/ 别名在 node 下不可解析。
import { EVENT_ERROR_LABEL, EVENT_OUTCOME } from './autoloopDisplay.ts'

/** 研判卡排序与计数需要的最小条目结构，单测可直接构造字面量。 */
export type AttentionItem = Pick<AutoLoopEventTrace, 'outcome'> & { action?: string | null }

/** 错误码转用户可读文案；LLM 生成的研判理由不是错误码，原样返回，空值统一成空串。 */
export function humanizeReason(reason: string | null | undefined): string {
  if (!reason) return ''
  return EVENT_ERROR_LABEL[reason] ?? reason
}

/**
 * 列表接口把研判依据硬截到 200 字：以「…」结尾即是摘要，全文只在详情接口里。
 * 收起后是否放不下由界面按实际排版测量，这里只判定内容本身是否被截断。
 */
export function isTruncatedSummary(reason: string): boolean {
  return reason.trimEnd().endsWith('…')
}

/** 研判卡徽标：内核兜底沿用「研判异常」覆盖，其余沿用处理状态徽标。 */
export function assessmentBadge(outcome: AutoLoopOutcome, action?: string | null): { label: string; variant: BadgeProps['variant'] } {
  if (action === 'kernel_fallback') return { label: '研判异常', variant: 'warning' }
  return { label: EVENT_OUTCOME[outcome].label, variant: EVENT_OUTCOME[outcome].variant }
}

/** 「需要人处理」= 处理状态属于待你处理族，或内核兜底转人工核查的异常研判。 */
export function needsAttention(item: AttentionItem): boolean {
  return item.action === 'kernel_fallback' || EVENT_OUTCOME[item.outcome].group === 'attention'
}

export function countAttention<T extends AttentionItem>(items: readonly T[]): number {
  return items.filter(needsAttention).length
}

/** 稳定排序：需要人处理的排前面，其余保持服务端顺序；返回新数组，不修改入参。 */
export function orderAssessments<T extends AttentionItem>(items: readonly T[]): T[] {
  const attention: T[] = []
  const rest: T[] = []
  for (const item of items) (needsAttention(item) ? attention : rest).push(item)
  return [...attention, ...rest]
}
