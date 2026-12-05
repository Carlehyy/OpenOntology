import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  createStreamWatchdog,
  StreamIdleTimeoutError,
} from '../../../api/streamWatchdog.ts'

// createStreamWatchdog 的轮询步长 = clamp(floor(idleTimeoutMs / 20), 50, 1000)，
// 小阈值（<1000ms）下步长恒为 50ms。用 node:test MockTimers 虚拟
// Date + setInterval，按 50ms 一轮显式推进时钟，不依赖真实时间等待。
const POLL_STEP_MS = 50

describe('createStreamWatchdog', () => {
  it('静默超过阈值后 abort 且 timedOut 为真', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const watchdog = createStreamWatchdog(60)
    try {
      // 第一轮轮询（t=50）：静默 50ms 未过 60ms 阈值，尚未触发
      t.mock.timers.tick(POLL_STEP_MS)
      assert.equal(watchdog.timedOut(), false)
      assert.equal(watchdog.signal.aborted, false)
      // 第二轮轮询（t=100）：静默 100ms 超过阈值，触发 abort
      t.mock.timers.tick(POLL_STEP_MS)
      assert.equal(watchdog.timedOut(), true)
      assert.equal(watchdog.signal.aborted, true)
    } finally {
      watchdog.dispose()
    }
  })

  it('任意活性会重置计时：持续 activity 不误伤', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const watchdog = createStreamWatchdog(100)
    try {
      // 每轮轮询前注入活性：单轮静默窗口 50ms 始终小于阈值 100ms
      for (let round = 0; round < 5; round++) {
        watchdog.activity()
        t.mock.timers.tick(POLL_STEP_MS)
        assert.equal(watchdog.timedOut(), false)
        assert.equal(watchdog.signal.aborted, false)
      }
      // 累计虚拟时间 250ms，只要活性不断就永不超时
    } finally {
      watchdog.dispose()
    }
  })

  it('停止活性后仍会在阈值后触发', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const watchdog = createStreamWatchdog(70)
    try {
      watchdog.activity()
      t.mock.timers.tick(POLL_STEP_MS)
      watchdog.activity() // 最后一次活性落在 t=50
      assert.equal(watchdog.timedOut(), false)
      t.mock.timers.tick(POLL_STEP_MS) // t=100：距上次活性 50ms < 70ms
      assert.equal(watchdog.timedOut(), false)
      assert.equal(watchdog.signal.aborted, false)
      t.mock.timers.tick(POLL_STEP_MS) // t=150：距上次活性 100ms >= 70ms
      assert.equal(watchdog.timedOut(), true)
      assert.equal(watchdog.signal.aborted, true)
    } finally {
      watchdog.dispose()
    }
  })

  it('dispose 后不再触发；父 signal 取消会级联 abort 但不算超时', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const disposed = createStreamWatchdog(60)
    disposed.dispose()
    t.mock.timers.tick(150) // 推进虚拟时间越过阈值：定时器已清，不触发
    assert.equal(disposed.timedOut(), false)
    assert.equal(disposed.signal.aborted, false)

    const parent = new AbortController()
    const child = createStreamWatchdog(1000, parent.signal)
    try {
      parent.abort()
      assert.equal(child.signal.aborted, true)
      assert.equal(child.timedOut(), false)
    } finally {
      child.dispose()
    }
  })

  it('父 signal 已取消时创建即级联', () => {
    const parent = new AbortController()
    parent.abort()
    const watchdog = createStreamWatchdog(1000, parent.signal)
    watchdog.dispose()
    assert.equal(watchdog.signal.aborted, true)
  })
})

describe('StreamIdleTimeoutError', () => {
  it('携带可读中文信息与超时毫秒数', () => {
    const error = new StreamIdleTimeoutError(180_000)
    assert.equal(error.name, 'StreamIdleTimeoutError')
    assert.equal(error.idleTimeoutMs, 180_000)
    assert.match(error.message, /180 秒/)
    assert.match(error.message, /请重新发送/)
  })
})
