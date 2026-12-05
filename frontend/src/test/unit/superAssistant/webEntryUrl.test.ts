import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resolveWebUrl, resolveNativeWebUrl } from '../../../pages/super-assistant/webEntryUrl.ts'

// 同机网关的 URL 解析规则由 resolveWebUrl 直接验证，WeKnora 包装的接线
// 见 weknoraUrl.test.ts。Kaneo 等原生应用用 resolveNativeWebUrl 保留配置的 origin。
describe('resolveWebUrl', () => {
  it('非回环地址（公网 IP / 自定义域名）原样保留协议、主机与端口', () => {
    assert.equal(
      resolveWebUrl('https://weknora.example.com:8443', '10.96.12.56'),
      'https://weknora.example.com:8443',
    )
    assert.equal(
      resolveWebUrl('https://192.0.2.139:8444', '10.96.12.56'),
      'https://192.0.2.139:8444',
    )
  })

  it('localhost 回环主机替换为当前访问主机，协议与端口保留', () => {
    assert.equal(
      resolveWebUrl('http://localhost:8089', '10.96.12.56'),
      'http://10.96.12.56:8089',
    )
    // HTTPS 回环入口同样只换主机，保留协议和端口。
    assert.equal(
      resolveWebUrl('https://localhost:8445', '10.96.12.56'),
      'https://10.96.12.56:8445',
    )
  })

  it('127.0.0.1 与 127 网段回环地址同样改写', () => {
    assert.equal(
      resolveWebUrl('http://127.0.0.1:8089', 'example.internal'),
      'http://example.internal:8089',
    )
    assert.equal(
      resolveWebUrl('http://127.8.8.8:8089', 'example.internal'),
      'http://example.internal:8089',
    )
  })

  it('IPv6 回环与未指定地址（[::1]、0.0.0.0）同样改写', () => {
    assert.equal(
      resolveWebUrl('http://[::1]:8089', '10.96.12.56'),
      'http://10.96.12.56:8089',
    )
    assert.equal(
      resolveWebUrl('http://0.0.0.0:8089', '10.96.12.56'),
      'http://10.96.12.56:8089',
    )
  })

  it('本机开发场景：浏览器就在本机时改写结果仍是 localhost', () => {
    assert.equal(
      resolveWebUrl('http://localhost:8089', 'localhost'),
      'http://localhost:8089',
    )
  })

  it('前后空白被裁剪，纯 origin 返回不补尾部斜杠', () => {
    assert.equal(
      resolveWebUrl('  https://weknora.example.com:8443/  ', '10.96.12.56'),
      'https://weknora.example.com:8443',
    )
  })

  it('非 http(s) 协议或非法 URL 返回 null，不提供跳转', () => {
    assert.equal(resolveWebUrl('javascript:alert(1)', '10.96.12.56'), null)
    assert.equal(resolveWebUrl('file:///opt/kaneo-entry.html', '10.96.12.56'), null)
    assert.equal(resolveWebUrl('ftp://weknora.example.com', '10.96.12.56'), null)
    assert.equal(resolveWebUrl('not a url', '10.96.12.56'), null)
    assert.equal(resolveWebUrl('', '10.96.12.56'), null)
    assert.equal(resolveWebUrl(undefined, '10.96.12.56'), null)
    assert.equal(resolveWebUrl(null, '10.96.12.56'), null)
  })
})

describe('resolveNativeWebUrl', () => {
  it('Kaneo 路径：回环主机不改写，严格保留后端 canonical origin（含默认 https://localhost:8445）', () => {
    assert.equal(resolveNativeWebUrl('https://localhost:8445'), 'https://localhost:8445')
    assert.equal(resolveNativeWebUrl('https://127.0.0.1:8445'), 'https://127.0.0.1:8445')
    assert.equal(resolveNativeWebUrl('http://kaneo.internal:8090'), 'http://kaneo.internal:8090')
  })

  it('公网地址与非 http(s) 协议行为与 resolveWebUrl 一致', () => {
    assert.equal(resolveNativeWebUrl('https://kaneo.example.com:8445'), 'https://kaneo.example.com:8445')
    assert.equal(resolveNativeWebUrl('javascript:alert(1)'), null)
    assert.equal(resolveNativeWebUrl('ftp://kaneo.example.com'), null)
    assert.equal(resolveNativeWebUrl(''), null)
    assert.equal(resolveNativeWebUrl(undefined), null)
  })
})
