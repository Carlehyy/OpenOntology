import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { pageSummaryText, type PageSummary } from '../../../pages/super-assistant/components/eventHistoryModel.ts'

const summary = (patch: Partial<PageSummary>): PageSummary => ({
  page: 1, itemCount: 7, loading: false, error: false, hasMore: false, ...patch,
})

describe('pageSummaryText：分页区当前页说明', () => {
  it('只有一页时直接报总数，「本页」没有信息量', () => {
    assert.equal(pageSummaryText(summary({ itemCount: 7 })), '共 7 条')
    assert.equal(pageSummaryText(summary({ itemCount: 0 })), '共 0 条')
  })

  it('多页时保持「第 N 页 · 本页 X 条」：首页有下一页、或已翻到第 2 页及以后', () => {
    assert.equal(pageSummaryText(summary({ itemCount: 20, hasMore: true })), '第 1 页 · 本页 20 条')
    assert.equal(pageSummaryText(summary({ page: 2, itemCount: 5 })), '第 2 页 · 本页 5 条')
  })

  it('加载中或出错时行数不可信，只报页码；且优先于仅一页的判断', () => {
    assert.equal(pageSummaryText(summary({ page: 2, loading: true })), '第 2 页')
    assert.equal(pageSummaryText(summary({ error: true })), '第 1 页')
    // 首页加载中虽然此刻只有一页，但刷新期间数字在变，不宣称总数
    assert.equal(pageSummaryText(summary({ loading: true })), '第 1 页')
  })
})
