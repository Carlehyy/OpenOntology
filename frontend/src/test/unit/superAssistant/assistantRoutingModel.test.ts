import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AutoLoopOutcome } from '../../../api/autoloop.ts'
import { EVENT_OUTCOME } from '../../../pages/super-assistant/components/autoloopDisplay.ts'
import {
  assessmentBadge, countAttention, humanizeReason, isTruncatedSummary,
  needsAttention, orderAssessments, type AttentionItem,
} from '../../../pages/super-assistant/components/assistantRoutingModel.ts'

/** 线上研判依据的典型形态：列表接口最长 200 字，可能截断在标识符中间（以「…」结尾）。 */
const truncatedReason = '集成数据集修复已上线，线上验证「登记成功」还差一张可登记的源表，trustedIssue 为 null，不能 create_task 或 append_task，事件原文关联 run 45351544670 的表 event_d…'

describe('humanizeReason：错误码转中文，LLM 文本原样保留', () => {
  it('已知错误码映射为中文说明', () => {
    assert.equal(humanizeReason('model_unavailable'), '尚未配置可用的研判模型。')
    assert.equal(humanizeReason('decision_answered_without_rule'), '已记录人工决定，没有匹配的启用规则。')
  })

  it('未知错误码与 LLM 生成的研判理由原样返回', () => {
    assert.equal(humanizeReason('some_future_code'), 'some_future_code')
    assert.equal(humanizeReason(truncatedReason), truncatedReason)
  })

  it('空值统一返回空串，调用方据此不渲染依据区', () => {
    for (const value of [null, undefined, '']) assert.equal(humanizeReason(value), '')
  })
})

describe('isTruncatedSummary：列表摘要是否被服务端截断', () => {
  it('以「…」结尾即截断的摘要，句号结尾或省略号在开头不算', () => {
    assert.equal(isTruncatedSummary(truncatedReason), true)
    assert.equal(isTruncatedSummary('事件已忽略，不再继续处理。'), false)
    assert.equal(isTruncatedSummary('…开头的不算'), false)
    assert.equal(isTruncatedSummary('摘要…\n'), true)
  })

  it('不足 3 行的短摘要尾部被截断时同样要提供展开：全文只在详情接口里', () => {
    assert.equal(isTruncatedSummary('短摘要…'), true)
  })
})

describe('assessmentBadge：研判卡徽标', () => {
  it('内核兜底覆盖为「研判异常」警告色，与其余处理状态无关', () => {
    assert.deepEqual(assessmentBadge('ignored', 'kernel_fallback'), { label: '研判异常', variant: 'warning' })
    assert.deepEqual(assessmentBadge('failed', 'kernel_fallback'), { label: '研判异常', variant: 'warning' })
  })

  it('无覆盖时沿用处理状态徽标的文案与配色', () => {
    for (const outcome of Object.keys(EVENT_OUTCOME) as AutoLoopOutcome[]) {
      assert.deepEqual(assessmentBadge(outcome, undefined), {
        label: EVENT_OUTCOME[outcome].label, variant: EVENT_OUTCOME[outcome].variant,
      }, outcome)
    }
    assert.deepEqual(assessmentBadge('review', 'create_decision'), { label: '待人工处理', variant: 'warning' })
  })
})

const trace = (id: string, outcome: AutoLoopOutcome, action?: string | null): AttentionItem & { id: string } => ({ id, outcome, action })

describe('needsAttention / countAttention：待你处理的判定与计数', () => {
  it('待你处理族（review / unknown）与内核兜底算需要人处理，其余状态不算', () => {
    assert.equal(needsAttention(trace('a', 'review')), true)
    assert.equal(needsAttention(trace('a', 'unknown')), true)
    assert.equal(needsAttention(trace('a', 'ignored', 'kernel_fallback')), true)
    for (const outcome of ['pending', 'queued', 'sending', 'confirmed', 'recorded', 'handled', 'ignored', 'cancelled', 'failed'] as const) {
      assert.equal(needsAttention(trace('a', outcome)), false, outcome)
    }
  })

  it('计数只统计需要人处理的条目', () => {
    assert.equal(countAttention([trace('a', 'ignored'), trace('b', 'review'), trace('c', 'unknown'), trace('d', 'failed')]), 2)
    assert.equal(countAttention([]), 0)
  })
})

describe('orderAssessments：待你处理置顶的稳定排序', () => {
  it('需要人处理的排前面且保持相对顺序，其余保持服务端顺序', () => {
    const items = [trace('a', 'ignored'), trace('b', 'review'), trace('c', 'confirmed'), trace('d', 'unknown'), trace('e', 'failed')]
    assert.deepEqual(orderAssessments(items).map(item => item.id), ['b', 'd', 'a', 'c', 'e'])
  })

  it('不修改入参数组，返回新数组', () => {
    const items = [trace('a', 'ignored'), trace('b', 'review'), trace('c', 'confirmed')]
    const snapshot = items.map(item => item.id)
    const ordered = orderAssessments(items)
    assert.deepEqual(items.map(item => item.id), snapshot)
    assert.notEqual(ordered, items)
    // 全部需要处理或全不需要处理时，顺序原样保留
    assert.deepEqual(orderAssessments([trace('a', 'review'), trace('b', 'unknown')]).map(item => item.id), ['a', 'b'])
    assert.deepEqual(orderAssessments([trace('a', 'ignored'), trace('b', 'failed')]).map(item => item.id), ['a', 'b'])
  })
})
