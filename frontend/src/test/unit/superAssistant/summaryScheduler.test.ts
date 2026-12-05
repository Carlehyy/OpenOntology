import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createSummaryScheduler } from '../../../pages/super-assistant/summaryScheduler.ts'

// tick 同步运行计时器，setImmediate 等待其后的 Promise 链，不等墙钟时间。
const flushMicrotasks = () => new Promise<void>(resolve => setImmediate(resolve))

describe('createSummaryScheduler', () => {
  it('延迟到期后调用 generate，失败静默且仍通知已结束', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const calls: string[] = []
    const settled: string[] = []
    const scheduler = createSummaryScheduler({
      generate: async id => {
        calls.push(id)
        throw new Error('network down')
      },
      delayMs: 5,
      onSettled: id => { settled.push(id) },
    })
    t.after(() => scheduler.dispose())
    scheduler.notify('c-1')
    t.mock.timers.tick(4)
    assert.deepEqual(calls, [])
    assert.deepEqual(settled, [])
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.deepEqual(calls, ['c-1'])
    assert.deepEqual(settled, ['c-1'])
  })

  it('延迟窗口内的密集触发合并为一次生成（定时器重置）', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const calls: string[] = []
    const scheduler = createSummaryScheduler({
      generate: async id => { calls.push(id) },
      delayMs: 20,
    })
    scheduler.notify('c-1')
    t.mock.timers.tick(10) // 10ms < 20ms，未到期
    assert.deepEqual(calls, [])
    scheduler.notify('c-1') // 重置定时器，重新计 20ms
    t.mock.timers.tick(10) // 距上次 notify 仅 10ms，仍未到期
    assert.deepEqual(calls, [])
    scheduler.notify('c-1')
    t.mock.timers.tick(20) // 到期，三次触发合并为一次生成
    assert.deepEqual(calls, ['c-1'])
    scheduler.dispose()
  })

  it('生成中到达的触发不丢弃：完成后用最新会话补跑一次', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const calls: string[] = []
    const settled: string[] = []
    const scheduler = createSummaryScheduler({
      generate: async id => {
        calls.push(id)
        if (calls.length === 1) await gate
      },
      delayMs: 5,
      onSettled: id => { settled.push(id) },
    })
    t.after(() => scheduler.dispose())
    scheduler.notify('c-1')
    t.mock.timers.tick(5)
    scheduler.notify('c-2')
    t.mock.timers.tick(5)
    scheduler.notify('c-3')
    t.mock.timers.tick(5)
    assert.deepEqual(calls, ['c-1'])
    assert.deepEqual(settled, [])

    release()
    await flushMicrotasks()
    assert.deepEqual(calls, ['c-1', 'c-3'])
    assert.deepEqual(settled, ['c-1', 'c-3'])
  })

  it('dispose 停掉未到期的定时器且后续 notify 不再生效', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const calls: string[] = []
    const scheduler = createSummaryScheduler({
      generate: async id => { calls.push(id) },
      delayMs: 10,
    })
    scheduler.notify('c-1')
    scheduler.dispose()
    scheduler.notify('c-2')
    t.mock.timers.tick(40) // 推进虚拟时间越过原延迟：不应有任何生成
    await flushMicrotasks()
    assert.deepEqual(calls, [])
  })
})
