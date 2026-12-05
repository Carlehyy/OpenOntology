// 事件流水的纯展示逻辑：无 DOM、无 React 依赖，供 node --experimental-strip-types
// 单测直接加载（同目录 autoloopDisplay.ts 同例）。

export interface PageSummary {
  page: number
  itemCount: number
  loading: boolean
  error: boolean
  /** 是否还有下一页：与「下一页」按钮的禁用口径一致，判断本页是否是唯一一页 */
  hasMore: boolean
}

/** 分页区的当前页说明：只有一页时「本页」没有信息量，直接报总数；
 *  加载中或出错时行数不可信，只报页码。 */
export function pageSummaryText({ page, itemCount, loading, error, hasMore }: PageSummary): string {
  if (loading || error) return `第 ${page} 页`
  if (page === 1 && !hasMore) return `共 ${itemCount} 条`
  return `第 ${page} 页 · 本页 ${itemCount} 条`
}
