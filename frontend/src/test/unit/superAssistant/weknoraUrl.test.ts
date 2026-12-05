import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resolveWebUrl } from '../../../pages/super-assistant/webEntryUrl.ts'
import { resolveWeKnoraEntryUrl, resolveWeKnoraWebUrl } from '../../../pages/super-assistant/weknoraUrl.ts'

// resolveWeKnoraWebUrl 只是共用解析器 resolveWebUrl 的兼容包装：回环改写、
// 公网保留与协议校验的完整行为矩阵由 webEntryUrl.test.ts 直接锁定，这里只
// 验证包装与共用 helper 的等值接线（重构不得改变原入口行为）。
// resolveWeKnoraEntryUrl 的精确 /sso/entry 路径与票据语义是 WeKnora 独有
// 契约，仍在本文件锁定。
describe('resolveWeKnoraWebUrl (兼容包装)', () => {
  it('与共用 resolveWebUrl 同输入同输出', () => {
    const samples: Array<string | null | undefined> = [
      'https://weknora.example.com:8443',
      'http://127.0.0.1:8089',
      'javascript:x',
      'not a url',
      '',
      undefined,
      null,
    ]
    for (const raw of samples) {
      assert.equal(resolveWeKnoraWebUrl(raw, '10.96.12.56'), resolveWebUrl(raw, '10.96.12.56'))
    }
  })
})

describe('resolveWeKnoraEntryUrl', () => {
  it('公网跳转地址原样保留，ticket 查询串完整透传', () => {
    assert.equal(
      resolveWeKnoraEntryUrl(
        'https://64.83.14.139:8444/sso/entry?ticket=abc.def123',
        '10.96.12.56',
      ),
      'https://64.83.14.139:8444/sso/entry?ticket=abc.def123',
    )
  })

  it('回环主机改写为当前访问主机，路径与票据保留（与领域知识入口同规则）', () => {
    assert.equal(
      resolveWeKnoraEntryUrl(
        'http://localhost:8089/sso/entry?ticket=abc.def123',
        '10.96.12.56',
      ),
      'http://10.96.12.56:8089/sso/entry?ticket=abc.def123',
    )
  })

  it('路径不是精确的 /sso/entry 时拒绝，防止跳去任意地址', () => {
    assert.equal(
      resolveWeKnoraEntryUrl('https://weknora.example.com/other?ticket=x', '10.96.12.56'),
      null,
    )
    assert.equal(
      resolveWeKnoraEntryUrl('https://weknora.example.com/sso/entry/extra?ticket=x', '10.96.12.56'),
      null,
    )
  })

  it('非 http(s) 协议或非法 URL 返回 null（调用方按打开失败兜底）', () => {
    assert.equal(resolveWeKnoraEntryUrl('javascript:alert(1)', '10.96.12.56'), null)
    assert.equal(resolveWeKnoraEntryUrl('not a url', '10.96.12.56'), null)
    assert.equal(resolveWeKnoraEntryUrl('', '10.96.12.56'), null)
    assert.equal(resolveWeKnoraEntryUrl(undefined, '10.96.12.56'), null)
    assert.equal(resolveWeKnoraEntryUrl(null, '10.96.12.56'), null)
  })
})
