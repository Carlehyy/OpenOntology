import { expect, test, type Page, type Route } from '@playwright/test'

const now = '2026-08-12T08:00:00+00:00'
/** 比 now 晚 n 秒的时间戳：模拟服务端 updated_at 随状态推进 */
const later = (seconds: number) => new Date(Date.parse(now) + seconds * 1000).toISOString()

const json = (route: Route, data: unknown) => route.fulfill({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify({ data }),
})

const notFound = (route: Route, detail: string) => route.fulfill({
  status: 404,
  contentType: 'application/json',
  body: JSON.stringify({ detail }),
})

/** 层叠场景的层级契约：可见性断言不检测遮挡，用命中检测确认目标没被别的层盖住 */
const hitTestsOwnCenter = (node: Element) => {
  const rect = node.getBoundingClientRect()
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
  return Boolean(hit && node.contains(hit))
}

async function seedAuth(page: Page, role = 'admin') {
  await page.addInitScript(role => {
    localStorage.setItem('token', 'e2e-token')
    localStorage.setItem('auth-store', JSON.stringify({
      state: {
        token: 'e2e-token',
        user: { id: 'u-evolution', username: 'evolution-tester', role },
      },
      version: 0,
    }))
  }, role)
}

async function openConfigPanel(page: Page) {
  const configToggle = page.locator('button[title="助手配置"]')
  if ((await configToggle.getAttribute('aria-expanded')) !== 'true') await configToggle.click()
}

const modelFixture = (id: string, name: string, provider: string) => ({
  id, name, config_type: 'llm', provider,
  api_base: 'https://example.com', has_api_key: true, enabled: true, is_default: id === 'model-1',
  last_test_status: 'success', last_tested_at: now, last_test_message: 'ok',
  models: ['fake-model'], options: {}, created_by: 'admin',
  created_at: now, updated_at: now,
})

/** 超级助手工作台里与记忆无关的基础接口：会话/消息/Skill/MCP/工具/反思 + 模型清单。
 *  用例自有的更具体路由在其后注册（Playwright 后注册者优先）。 */
async function mockSaBasics(page: Page) {
  await page.route('**/api/v1/models', route => json(route, [
    modelFixture('model-1', 'Fake model', 'openai'),
    modelFixture('model-2', '兼容模型', 'compatible'),
  ]))
  await page.route('**/api/v2/super-assistant/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v2/super-assistant/conversations') {
      return json(route, [{
        id: 'conv-1', title: '测试会话', model_config_id: 'model-1', status: 'active',
        created_at: now, updated_at: now,
      }])
    }
    if (path === '/api/v2/super-assistant/conversations/conv-1/messages') return json(route, [])
    if (['mcp-servers', 'tools', 'skills'].some(endpoint => path.endsWith(`/${endpoint}`))) return json(route, [])
    if (path.endsWith('/reflection/settings')) return json(route, { pending_count: 0 })
    if (path.endsWith('/reflection/candidates')) return json(route, [])
    return notFound(route, 'Not Found')
  })
}

// ---------------------------------------------------------------------------
// Hindsight 记忆接口 mock：可变状态 + 可替换的钩子（延迟/断网/挂起/覆盖返回）
// ---------------------------------------------------------------------------

type Fixture = Record<string, unknown>

const memorySourceFixture = (overrides: Fixture = {}): Fixture => ({
  id: 'src-1',
  role: 'user',
  content: '',
  occurred_at: now,
  conversation_id: 'conv-1',
  message_id: 'msg-1',
  explicit: false,
  correction_of: null,
  status: 'synced',
  error: null,
  created_at: now,
  updated_at: now,
  ...overrides,
})

const recallFixture = (id: string, text: string, sourceIds: string[]): Fixture => ({
  id, text, type: 'fact', document_id: `doc-${id}`, occurred_start: now, occurred_end: now, source_ids: sourceIds,
})

interface MemoryMockHooks {
  /** 列表：省略 items 时按 query 筛选、排除 forgotten 并分页 */
  list: (call: number) => { delayMs?: number; items?: Fixture[] }
  /** 按 ID 详情：省略 source 时取请求到达时刻的状态快照（延迟只推迟响应到达） */
  detail: (call: number, id: string) => { delayMs?: number; waitFor?: Promise<void>; abort?: boolean; hang?: boolean; source?: Fixture }
  search: (call: number, query: string) => {
    delayMs?: number
    abort?: boolean
    hang?: boolean
    result?: { items: Fixture[]; state?: string; message?: string | null }
  }
  /** 返回值覆盖保存后的 settings 响应 */
  patch: (body: Fixture) => Fixture | undefined
  /** 返回值覆盖新建来源（可指定 id） */
  create: (body: { content: string; correction_of?: string | null }) => Fixture | undefined
  /** 删除：source 覆盖受理后的来源；hang 模拟事务已提交、响应卡在后台派发等待里 */
  delete: (id: string) => { hang?: boolean; source?: Fixture }
  /** 返回值覆盖重试后的来源 */
  retry: (id: string) => Fixture | undefined
}

interface MemoryMockState {
  sources: Fixture[]
  settings: { enabled: boolean; model_config_id: string | null; automatic_ready: boolean; web_url: string | null }
  status: { state: string; message: string; pending_count: number; failed_count: number; last_synced_at: string | null }
}

async function mockMemoryApi(page: Page, initial: { sources?: Fixture[]; settings?: Fixture; status?: Fixture } = {}) {
  const state: MemoryMockState = {
    sources: (initial.sources ?? []).map(item => ({ ...item })),
    settings: {
      enabled: false, model_config_id: null, automatic_ready: false, web_url: null, ...initial.settings,
    } as MemoryMockState['settings'],
    status: {
      state: 'unconfigured', message: '', pending_count: 0, failed_count: 0, last_synced_at: null, ...initial.status,
    } as MemoryMockState['status'],
  }
  const calls = {
    patches: [] as Fixture[],
    lists: [] as Array<{ query: string; offset: number }>,
    details: [] as string[],
    searches: [] as string[],
    deletes: [] as string[],
    retries: [] as string[],
    creates: [] as Array<{ content: string; correction_of?: string | null }>,
  }
  const hooks: MemoryMockHooks = {
    list: () => ({}),
    detail: () => ({}),
    search: () => ({}),
    patch: () => undefined,
    create: () => undefined,
    delete: () => ({}),
    retry: () => undefined,
  }
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const listed = () => state.sources.filter(item => item.status !== 'forgotten')

  await page.route('**/api/v2/super-assistant/memory/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const method = request.method()
    if (path.endsWith('/memory/settings') && method === 'GET') return json(route, state.settings)
    if (path.endsWith('/memory/settings') && method === 'PATCH') {
      const body = request.postDataJSON() as Fixture
      calls.patches.push(body)
      if (typeof body.enabled === 'boolean') state.settings.enabled = body.enabled
      if ('model_config_id' in body) state.settings.model_config_id = body.model_config_id as string | null
      Object.assign(state.settings, hooks.patch(body) ?? {})
      return json(route, state.settings)
    }
    if (path.endsWith('/memory/console/entry') && method === 'POST') {
      return json(route, { redirect_url: '/api/v2/super-assistant/memory/console/sso?ticket=test-ticket' })
    }
    if (path.endsWith('/memory/status')) return json(route, state.status)

    if (path.endsWith('/memory/sources') && method === 'GET') {
      const query = url.searchParams.get('query') || ''
      const offset = Number(url.searchParams.get('offset') || 0)
      const limit = Number(url.searchParams.get('limit') || 20)
      calls.lists.push({ query, offset })
      const behavior = hooks.list(calls.lists.length)
      const matched = query ? listed().filter(item => String(item.content).includes(query)) : listed()
      const items = behavior.items ?? matched.slice(offset, offset + limit).map(item => ({ ...item }))
      if (behavior.delayMs) await sleep(behavior.delayMs)
      return json(route, { items, total: behavior.items ? behavior.items.length : matched.length })
    }
    if (path.endsWith('/memory/sources') && method === 'POST') {
      const body = request.postDataJSON() as { content: string; correction_of?: string | null }
      calls.creates.push(body)
      const created = memorySourceFixture({
        id: `src-new-${calls.creates.length}`,
        role: 'user',
        content: body.content,
        explicit: true,
        correction_of: body.correction_of ?? null,
        conversation_id: null,
        message_id: null,
        status: 'pending',
        ...hooks.create(body),
      })
      state.sources = [created, ...state.sources]
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ data: created }) })
    }
    if (path.endsWith('/memory/search') && method === 'POST') {
      const body = request.postDataJSON() as { query: string }
      calls.searches.push(body.query)
      const behavior = hooks.search(calls.searches.length, body.query)
      if (behavior.delayMs) await sleep(behavior.delayMs)
      if (behavior.hang) return
      if (behavior.abort) return route.abort('connectionfailed')
      return json(route, behavior.result ?? { items: [], state: 'ready', message: null })
    }

    const sourceMatch = path.match(/\/memory\/sources\/([^/]+)$/)
    if (sourceMatch && method === 'GET') {
      const id = decodeURIComponent(sourceMatch[1])
      calls.details.push(id)
      const behavior = hooks.detail(calls.details.length, id)
      // 快照取自请求到达时刻：延迟返回的正是受理前的旧状态
      const source = behavior.source ? { ...behavior.source } : state.sources.find(item => item.id === id)
      if (behavior.delayMs) await sleep(behavior.delayMs)
      if (behavior.waitFor) await behavior.waitFor
      if (behavior.hang) return
      if (behavior.abort) return route.abort('connectionfailed')
      return source ? json(route, source) : notFound(route, '记忆来源不存在')
    }
    if (sourceMatch && method === 'DELETE') {
      const id = decodeURIComponent(sourceMatch[1])
      calls.deletes.push(id)
      const behavior = hooks.delete(id)
      // 事务先提交（forgetting 落库），响应才去等后台派发：挂起只推迟响应，不改已提交的状态
      state.sources = state.sources.map(item => (item.id === id
        ? { ...item, status: 'forgetting', error: null, updated_at: later(5), ...behavior.source }
        : item))
      if (behavior.hang) return
      return json(route, state.sources.find(item => item.id === id))
    }
    const retryMatch = path.match(/\/memory\/sources\/([^/]+)\/retry$/)
    if (retryMatch && method === 'POST') {
      const id = decodeURIComponent(retryMatch[1])
      calls.retries.push(id)
      state.sources = state.sources.map(item => (item.id === id
        ? { ...item, status: 'pending', error: null, updated_at: later(5), ...hooks.retry(id) }
        : item))
      return json(route, state.sources.find(item => item.id === id))
    }
    return notFound(route, 'Not Found')
  })
  return { state, calls, hooks }
}

/** 经面板 tab 打开「记忆」（头部入口另有专门用例） */
async function openMemoryTab(page: Page) {
  await openConfigPanel(page)
  await page.getByRole('button', { name: '记忆', exact: true }).click()
  await expect(page.getByTestId('memory-panel')).toBeVisible()
}

async function runRecall(page: Page, query: string) {
  await page.getByRole('textbox', { name: '记忆召回查询' }).fill(query)
  await page.getByTestId('memory-recall-run').click()
}

test('超级助手：技能审批保留（旧记忆/冲突卡隐藏）与 Hindsight 记忆面板全链路', async ({ page }) => {
  await seedAuth(page)

  let pendingCount = 1
  const decisions: Array<{ decision: string }> = []

  await mockSaBasics(page)
  await page.route('**/api/v2/super-assistant/reflection/candidates**', route => {
    const method = route.request().method()
    if (method === 'POST') {
      const body = route.request().postDataJSON() as { decision: string }
      decisions.push(body)
      // 人为延迟响应：给 busy 粒度断言留出观察窗口
      return new Promise(resolve => setTimeout(resolve, 600)).then(() => {
        pendingCount = 0
        return json(route, {
          id: 'cand-skill', run_id: 'run-1', conversation_id: 'conv-1',
          kind: 'skill', status: 'accepted', confidence: 'medium',
          payload: {}, decision: body.decision, created_at: now, decided_at: now,
        })
      })
    }
    return json(route, pendingCount > 0 ? [
      {
        id: 'cand-skill', run_id: 'run-1', conversation_id: 'conv-1',
        kind: 'skill', status: 'pending', confidence: 'medium',
        payload: { name: 'weekly-report', description: '按固定结构生成周报', skill_md: '# 周报技能' },
        decision: null, created_at: now, decided_at: null,
      },
      {
        id: 'cand-memory', run_id: 'run-1', conversation_id: 'conv-1',
        kind: 'memory', status: 'pending', confidence: 'medium',
        payload: { content: '旧记忆候选不应再出现', zone: 'work', tags: [], pinned: false, supersedes: [] },
        decision: null, created_at: now, decided_at: null,
      },
      {
        id: 'cand-conflict', run_id: 'run-1', conversation_id: 'conv-1',
        kind: 'conflict', status: 'pending', confidence: 'medium',
        payload: { explain: '旧冲突候选不应再出现', conflict_kind: 'zone' },
        decision: null, created_at: now, decided_at: null,
      },
    ] : [])
  })

  // Hindsight 记忆：设置 / 状态 / 来源 / 召回
  const memory = await mockMemoryApi(page, {
    sources: [
      memorySourceFixture({ id: 'src-1', role: 'user', content: '用户偏好简洁的中文回答' }),
      memorySourceFixture({ id: 'src-2', role: 'assistant', content: '已整理好本周的部署安排' }),
      memorySourceFixture({ id: 'src-3', role: 'user', content: '旧的座机号是 010-1234', status: 'failed', error: '记忆模型超时' }),
      // dead：自动重试已用尽的失败终态，同样给人工重试入口
      memorySourceFixture({ id: 'src-4', role: 'user', content: '上周的临时会议纪要', status: 'dead', error: '重试次数已用尽' }),
    ],
    settings: { web_url: 'https://memory.example.invalid:9443' },
    status: { pending_count: 2, failed_count: 2 },
  })
  memory.hooks.patch = () => {
    memory.state.status = { ...memory.state.status, state: 'ready', last_synced_at: now }
    return { automatic_ready: true }
  }
  memory.hooks.search = () => ({
    result: { items: [recallFixture('recall-1', '部署评审安排在每周四下午', ['src-new-1'])] },
  })

  await page.goto('/#/super-assistant')
  await openConfigPanel(page)

  // 待审批：技能候选保留；旧记忆/冲突候选随 Hindsight 上线隐藏不渲染
  await page.getByRole('button', { name: '待审批' }).click()
  await expect(page.getByTestId('candidate-skill')).toBeVisible()
  await expect(page.getByText('weekly-report')).toBeVisible()
  await expect(page.getByText('旧记忆候选不应再出现')).toHaveCount(0)
  await expect(page.getByText('旧冲突候选不应再出现')).toHaveCount(0)

  await page.getByRole('button', { name: '接受', exact: true }).click()

  // busy 粒度按 `${候选id}:${decision}`：请求进行中仅被点击的按钮转圈，
  // 同卡另一按钮禁用但不转圈
  const rejectButton = page.getByRole('button', { name: '拒绝', exact: true })
  await expect(rejectButton).toBeDisabled()
  await expect(rejectButton.locator('.animate-spin')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '接受', exact: true }).locator('.animate-spin')).toBeVisible()

  await expect(page.getByText('暂无需要你批准的技能')).toBeVisible()
  expect(decisions).toEqual([{ decision: 'accept' }])

  // 记忆面板：未配置状态可见（不静默）；开关关闭时如实说明范围（含手动记住与召回）
  await page.getByRole('button', { name: '记忆', exact: true }).click()
  await expect(page.getByTestId('memory-status-unconfigured')).toBeVisible()
  await expect(page.getByTestId('memory-switch-state')).toContainText('已关闭：不再保存新记忆（含手动记住），也不参与召回')
  await expect(page.getByTestId('memory-switch-state')).toContainText('已保存的记忆保留')

  const consoleLink = page.getByRole('link', { name: '打开 Hindsight' })
  // href 保留原生控制台地址：中键/右键/修饰键直开时落到其自带密钥登录页
  await expect(consoleLink).toHaveAttribute('href', 'https://memory.example.invalid:9443')
  await expect(consoleLink).toHaveAttribute('target', '_blank')
  await expect(consoleLink).toHaveAttribute('rel', 'noopener noreferrer')
  await page.context().route('https://memory.example.invalid:9443/**', route => route.fulfill({
    contentType: 'text/html', body: '<title>Hindsight test console</title><h1>Hindsight</h1>',
  }))
  // 中继导航发生在弹窗里：page.route 不拦截 popup，必须用 context 级路由。
  // 这里直接返回控制台页面（真实后端是 302 到控制面，跳转契约由后端单测
  // 覆盖），断言重点在"左键确实换了票据并经中继进入控制台"。
  await page.context().route('**/api/v2/super-assistant/memory/console/sso*', route => {
    expect(new URL(route.request().url()).searchParams.get('ticket')).toBe('test-ticket')
    return route.fulfill({
      contentType: 'text/html',
      body: '<title>Hindsight test console</title><h1>Hindsight</h1>',
    })
  })
  // 左键：先领一次性票据，经平台中继 302 到控制台（免密，无需输入密钥）
  const entryRequest = page.waitForRequest(request =>
    request.url().includes('/super-assistant/memory/console/entry') && request.method() === 'POST')
  const popupPromise = page.waitForEvent('popup')
  await consoleLink.click()
  const entryCall = await entryRequest
  expect(entryCall.postData() ?? '').toBe('')
  const popup = await popupPromise
  await popup.waitForLoadState('domcontentloaded')
  await expect(popup).toHaveURL(/\/memory\/console\/sso\?ticket=test-ticket$/)
  await expect(popup.getByRole('heading', { name: 'Hindsight', exact: true })).toBeVisible()
  expect(await popup.evaluate(() => window.opener)).toBeNull()
  await popup.close()

  // 设置：管理员在自己的开关之外选择「平台共享模型」（全局生效）并保存；
  // 模型能力由后端在保存时校验
  await expect(page.getByRole('combobox', { name: '平台共享模型' })).toBeVisible()
  await page.getByRole('switch', { name: '启用长期记忆' }).click()
  await page.getByRole('combobox', { name: '平台共享模型' }).click()
  await page.getByRole('option', { name: 'Fake model' }).click()
  const patchRequest = page.waitForRequest(request =>
    request.url().endsWith('/api/v2/super-assistant/memory/settings') && request.method() === 'PATCH')
  await page.getByTestId('memory-settings-save').click()
  expect((await patchRequest).postDataJSON()).toEqual({ enabled: true, model_config_id: 'model-1' })
  await expect(page.getByText('记忆设置已保存')).toBeVisible()
  // 保存后自动提炼可用：说明从用户消息识别什么，且不是每条都记忆
  await expect(page.getByTestId('memory-switch-state')).toContainText('已开启，自动提炼可用：从已提交的用户消息里识别长期偏好、决定与任务进展')

  // 保存后状态轮询刷新为 ready：状态条与计数明确可见
  await expect(page.getByTestId('memory-status-ready')).toBeVisible()
  await expect(page.getByText(/待处理 2 · 失败 2/)).toBeVisible()

  // 来源列表：role / status 可见；普通对话来源 synced 显示「已处理」
  await expect(page.getByTestId('memory-source-item')).toHaveCount(4)
  const failedCard = page.locator('article[data-testid="memory-source-item"]', { hasText: '旧的座机号是 010-1234' })
  await expect(failedCard.getByTestId('memory-source-status-failed')).toBeVisible()
  await expect(failedCard.getByText('记忆模型超时')).toBeVisible()
  await expect(page.getByTestId('memory-source-status-synced').first()).toHaveText('已处理')

  // 失败来源重试：回到待处理
  await failedCard.getByTestId('memory-source-retry').click()
  await expect(failedCard.getByTestId('memory-source-status-pending')).toBeVisible()
  expect(memory.calls.retries).toEqual(['src-3'])

  // dead 来源同样给重试入口（自动重试已用尽 ≠ 不可挽回）
  const deadCard = page.locator('article[data-testid="memory-source-item"]', { hasText: '上周的临时会议纪要' })
  await expect(deadCard.getByTestId('memory-source-status-dead')).toBeVisible()
  await deadCard.getByTestId('memory-source-retry').click()
  await expect(deadCard.getByTestId('memory-source-status-pending')).toBeVisible()
  expect(memory.calls.retries).toEqual(['src-3', 'src-4'])

  // 手动记住：显式来源入列（手动 + pending，等待处理）
  await page.getByTestId('memory-remember-open').click()
  await page.getByRole('textbox', { name: '要记住的内容' }).fill('部署评审安排在每周四下午')
  await page.getByTestId('memory-submit-source').click()
  const manualCard = page.locator('article[data-testid="memory-source-item"]', { hasText: '部署评审安排在每周四下午' })
  await expect(manualCard.getByTestId('memory-source-status-pending')).toBeVisible()
  await expect(manualCard.getByText('手动', { exact: true })).toBeVisible()
  expect(memory.calls.creates).toEqual([{ content: '部署评审安排在每周四下午' }])

  // 追加更正：携带 correction_of
  page.locator('article[data-testid="memory-source-item"]', { hasText: '用户偏好简洁的中文回答' }).getByTestId('memory-source-correct').click()
  await page.getByRole('textbox', { name: '更正内容' }).fill('更正：用户偏好详尽带示例的中文回答')
  await page.getByTestId('memory-submit-source').click()
  const correctionCard = page.locator('article[data-testid="memory-source-item"]', { hasText: '更正：用户偏好详尽带示例的中文回答' })
  await expect(correctionCard.getByTestId('memory-source-status-pending')).toBeVisible()
  await expect(correctionCard.locator('span[title^="更正于来源"]')).toBeVisible()
  expect(memory.calls.creates[1]).toEqual({ content: '更正：用户偏好详尽带示例的中文回答', correction_of: 'src-1' })

  // Hindsight 召回
  await runRecall(page, '部署评审')
  await expect(page.getByTestId('memory-recall-item')).toBeVisible()
  await expect(page.getByTestId('memory-recall-item').getByText('部署评审安排在每周四下午')).toBeVisible()
  expect(memory.calls.searches).toEqual(['部署评审'])

  // 按来源忘记：确认文案说明相关记忆一并清理；提交后仅受理（遗忘中），不宣称已忘记
  const forgetCard = page.locator('article[data-testid="memory-source-item"]', { hasText: '已整理好本周的部署安排' })
  await forgetCard.getByTestId('memory-source-forget').click()
  const confirmDialog = page.getByRole('dialog', { name: '忘记此来源' })
  await expect(confirmDialog.getByText(/一并清理/)).toBeVisible()
  // 确认弹窗盖在配置面板之上：命中检测确认按钮没被面板遮挡
  await expect.poll(() => confirmDialog.getByRole('button', { name: '忘记' }).evaluate(hitTestsOwnCenter)).toBe(true)
  await confirmDialog.getByRole('button', { name: '忘记' }).click()
  await expect(page.getByText('已提交忘记请求')).toBeVisible()
  await expect(forgetCard.getByTestId('memory-source-status-forgetting')).toBeVisible()
  expect(memory.calls.deletes).toEqual(['src-2'])
})

for (const scenario of [
  { role: 'admin', webUrl: null, label: '未配置地址时禁用并说明原因' },
  { role: 'admin', webUrl: 'javascript:alert(1)', label: '非法地址不可跳转' },
  { role: 'editor', webUrl: 'https://memory.example.invalid', label: '普通用户不显示管理入口' },
]) {
  test(`Hindsight Web 入口：${scenario.label}`, async ({ page }) => {
    await seedAuth(page, scenario.role)
    await page.route('**/api/v1/models', route => json(route, []))
    await page.route('**/api/v2/super-assistant/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/memory/settings')) {
        return json(route, { enabled: true, model_config_id: null, automatic_ready: false, web_url: scenario.webUrl })
      }
      if (path.endsWith('/memory/status')) {
        return json(route, {
          state: 'unconfigured', message: '', pending_count: 0,
          failed_count: 0, last_synced_at: null,
        })
      }
      if (path.endsWith('/memory/sources')) return json(route, { items: [], total: 0 })
      if (path.endsWith('/reflection/settings')) return json(route, { pending_count: 0 })
      if (['conversations', 'skills', 'mcp-servers', 'tools', 'reflection/candidates']
        .some(endpoint => path.endsWith(`/${endpoint}`))) return json(route, [])
      return notFound(route, 'Not Found')
    })
    await page.goto('/#/super-assistant')
    await openConfigPanel(page)
    await page.getByRole('button', { name: '记忆', exact: true }).click()
    await expect(page.getByTestId('memory-status-unconfigured')).toBeVisible()
    await expect(page.getByRole('link', { name: '打开 Hindsight' })).toHaveCount(0)
    if (scenario.role === 'admin') {
      await expect(page.getByRole('button', { name: '打开 Hindsight' })).toBeDisabled()
      await expect(page.getByText('尚未配置 Hindsight Web 地址', { exact: false })).toBeVisible()
    } else {
      await expect(page.getByTestId('memory-web-entry')).toHaveCount(0)
    }
  })
}

test('记忆召回：按 ID 查看分页外来源，确认前可取消「忘记此来源」，键盘可达', async ({ page }) => {
  await seedAuth(page)
  await mockSaBasics(page)
  const memory = await mockMemoryApi(page, {
    sources: [
      memorySourceFixture({ id: 'src-1', role: 'user', content: '用户偏好简洁的中文回答' }),
      memorySourceFixture({ id: 'src-2', role: 'assistant', content: '已整理好本周的部署安排' }),
    ],
  })
  // 召回命中引用了一条不在列表里的来源（分页之外），另一条与它同源
  memory.hooks.search = () => ({
    result: {
      items: [
        recallFixture('recall-1', '部署评审安排在每周四下午', ['src-offpage']),
        recallFixture('recall-2', '部署评审由张三主持', ['src-offpage', 'src-2']),
      ],
    },
  })
  memory.hooks.detail = (_call, id) => (id === 'src-offpage'
    ? { source: memorySourceFixture({ id: 'src-offpage', role: 'user', content: '部署评审固定在每周四下午，由张三主持' }) }
    : {})

  await page.goto('/#/super-assistant')
  // 桌面工具栏入口：直达配置面板的「记忆」tab（无需先展开面板再切 tab）
  await page.getByRole('button', { name: '长期记忆', exact: true }).click()
  await expect(page.getByTestId('memory-panel')).toBeVisible()
  await expect(page.getByTestId('memory-source-item')).toHaveCount(2)

  await runRecall(page, '部署评审')
  const first = page.locator('article[data-testid="memory-recall-item"]', { hasText: '部署评审安排在每周四下午' })
  await expect(page.getByTestId('memory-recall-item')).toHaveCount(2)
  // 查看来源前不按 ID 拉详情；来源不在当前页，列表仍是 2 条
  expect(memory.calls.details).toEqual([])
  const chip = first.getByRole('button', { name: '查看来源 1' })
  await expect(chip).toHaveText('来源 1')
  await expect(chip).toHaveAttribute('aria-expanded', 'false')

  await chip.click()
  const detail = page.getByTestId('memory-source-detail')
  await expect(detail.getByTestId('memory-source-detail-content')).toHaveText('部署评审固定在每周四下午，由张三主持')
  expect(memory.calls.details).toEqual(['src-offpage'])
  await expect(detail.getByText('用户', { exact: true })).toBeVisible()
  // 普通对话来源 synced 只说「已处理」
  await expect(detail.getByTestId('memory-source-status-synced')).toHaveText('已处理')
  await expect(chip).toHaveAttribute('aria-expanded', 'true')
  await expect(chip).toHaveText('来源 1 · 用户')
  // 同源多条：另一条召回也引用该来源 → 先保存再忘记的指引 + 现有「记住」表单入口
  const guidance = detail.getByTestId('memory-source-keep-guidance')
  await expect(guidance).toContainText('部署评审由张三主持')
  await expect(guidance).toContainText('先用「记住」')
  await expect(detail.getByTestId('memory-source-keep-open')).toBeVisible()
  // 分页外来源不会混进列表
  await expect(page.getByTestId('memory-source-item')).toHaveCount(2)

  // 键盘：收起后用 Enter 重新展开（每次展开都按 ID 重验）
  await detail.getByRole('button', { name: '收起来源详情' }).click()
  await expect(detail).toHaveCount(0)
  await chip.focus()
  await page.keyboard.press('Enter')
  await expect(detail.getByTestId('memory-source-detail-content')).toBeVisible()
  expect(memory.calls.details).toEqual(['src-offpage', 'src-offpage'])

  // 确认弹窗：引用来源摘要 + 范围说明；Esc 取消不发送删除请求
  await detail.getByTestId('memory-source-detail-forget').click()
  const confirmDialog = page.getByRole('dialog', { name: '忘记此来源' })
  await expect(confirmDialog.getByText(/要忘记的来源：部署评审固定在每周四下午/)).toBeVisible()
  await expect(confirmDialog.getByText(/原会话消息本身保留/)).toBeVisible()
  await expect(confirmDialog.getByText(/其它来源/)).toBeVisible()
  await expect.poll(() => confirmDialog.getByRole('button', { name: '忘记' }).evaluate(hitTestsOwnCenter)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(confirmDialog).toHaveCount(0)
  expect(memory.calls.deletes).toEqual([])
  await expect(detail.getByTestId('memory-source-status-synced')).toBeVisible()

  await detail.getByTestId('memory-source-detail-forget').click()
  await confirmDialog.getByRole('button', { name: '取消' }).click()
  await expect(confirmDialog).toHaveCount(0)
  expect(memory.calls.deletes).toEqual([])
  await expect(detail.getByTestId('memory-source-status-synced')).toBeVisible()
})

test('遗忘受理：立即撤下引用它的旧召回项并重查同一查询，按 ID 跟踪到「已遗忘」；迟到的旧响应不能复活来源', async ({ page }) => {
  await seedAuth(page)
  await mockSaBasics(page)
  const memory = await mockMemoryApi(page, {
    sources: [
      memorySourceFixture({ id: 'src-1', role: 'user', content: '用户偏好简洁的中文回答' }),
      memorySourceFixture({ id: 'src-2', role: 'assistant', content: '已整理好本周的部署安排' }),
    ],
  })
  const items = [
    recallFixture('recall-1', '部署安排已整理', ['src-2']),
    recallFixture('recall-2', '本周部署包含三项变更', ['src-2']),
    recallFixture('recall-3', '用户偏好简洁', ['src-1']),
  ]
  // 受理后的第一次重查：服务端索引尚未更新，仍返回引用该来源的旧命中；
  // 终态之后的重查才不再返回
  memory.hooks.search = call => ({ result: { items: call >= 3 ? [items[2]] : items } })
  let releaseStaleDetail!: () => void
  const staleDetailGate = new Promise<void>(resolve => { releaseStaleDetail = resolve })
  let releaseForgottenDetail!: () => void
  const forgottenDetailGate = new Promise<void>(resolve => { releaseForgottenDetail = resolve })
  let src2DetailCalls = 0
  memory.hooks.detail = (_call, id) => {
    if (id !== 'src-2') return {}
    src2DetailCalls += 1
    if (src2DetailCalls === 1) return { waitFor: staleDetailGate }
    return {
      waitFor: forgottenDetailGate,
      source: memorySourceFixture({ id: 'src-2', status: 'forgotten', content: '', updated_at: later(20) }),
    }
  }

  await page.goto('/#/super-assistant')
  await openMemoryTab(page)
  await runRecall(page, '部署')
  await expect(page.getByTestId('memory-recall-item')).toHaveCount(3)

  const first = page.locator('article[data-testid="memory-recall-item"]', { hasText: '部署安排已整理' })
  const detail = page.getByTestId('memory-source-detail')
  const card = page.locator('article[data-testid="memory-source-item"]', { hasText: '已整理好本周的部署安排' })
  try {
    // 先截住受理前发出的详情请求。列表已带来快照，详情仍立即可见。
    await first.getByRole('button', { name: '查看来源 1' }).click()
    await expect.poll(() => memory.calls.details).toEqual(['src-2'])
    await expect(detail.getByTestId('memory-source-status-synced')).toHaveText('已处理')
    await card.getByTestId('memory-source-forget').click()
    await page.getByRole('dialog', { name: '忘记此来源' }).getByRole('button', { name: '忘记' }).click()
    await expect(page.getByText('已提交忘记请求')).toBeVisible()
    expect(memory.calls.deletes).toEqual(['src-2'])

    // 受理即撤下：两条引用该来源的召回项立刻消失，只剩无关的一条
    await expect(page.getByTestId('memory-recall-item')).toHaveCount(1)
    // 详情脱离召回项单独保留，显示遗忘中与「正在确认」
    await expect(detail.getByTestId('memory-source-status-forgetting')).toBeVisible()
    await expect(detail.getByTestId('memory-source-track-waiting')).toBeVisible()
    await expect(card.getByTestId('memory-source-status-forgetting')).toBeVisible()
    await expect(page.getByText('来源已遗忘')).toHaveCount(0)
    await expect(detail.getByTestId('memory-source-detail-forget')).toHaveCount(0)

    // 重查同一已提交查询（服务端此刻仍返回旧命中，前端按 tombstone 过滤）
    await expect.poll(() => memory.calls.searches).toEqual(['部署', '部署'])
    await expect(page.getByTestId('memory-recall-item')).toHaveCount(1)

    // 等轮询也已发出，再先送达旧快照，最后放行轮询的终态响应。
    await expect.poll(() => memory.calls.details).toEqual(['src-2', 'src-2'])
    const staleResponse = page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/api/v2/super-assistant/memory/sources/src-2')
    releaseStaleDetail()
    expect(await (await staleResponse).json()).toMatchObject({ data: { id: 'src-2', status: 'synced' } })
    await expect(card.getByTestId('memory-source-status-forgetting')).toBeVisible()
    await expect(detail.getByTestId('memory-source-status-forgetting')).toBeVisible()
    await expect(page.getByTestId('memory-recall-item')).toHaveCount(1)
  } finally {
    releaseStaleDetail()
    releaseForgottenDetail()
  }

  // 按 ID 跟踪到后台核实的终态后才提示「已遗忘」：来源移出列表，召回再查一轮
  await expect(page.getByText('来源已遗忘')).toBeVisible({ timeout: 10_000 })
  await expect(card).toHaveCount(0)
  await expect(page.getByTestId('memory-source-item')).toHaveCount(1)
  await expect(detail.getByTestId('memory-source-status-forgotten')).toBeVisible()
  await expect(detail.getByTestId('memory-source-detail-content')).toHaveText('原文已随遗忘清除')
  await expect(detail.getByText('后台已确认：该来源及其沉淀出的相关记忆已清理')).toBeVisible()
  await expect(detail.getByTestId('memory-source-keep-guidance')).toHaveCount(0)
  await expect.poll(() => memory.calls.searches.length).toBe(3)
  expect(memory.calls.details.filter(id => id === 'src-2')).toEqual(['src-2', 'src-2'])
})

test('来源详情：断网/超时如实提示并可重试；同一来源迟到的详情响应不回写', async ({ page }) => {
  await seedAuth(page)
  await mockSaBasics(page)
  const memory = await mockMemoryApi(page, {
    sources: [
      memorySourceFixture({ id: 'src-1', role: 'user', content: '用户偏好简洁的中文回答' }),
      memorySourceFixture({ id: 'src-2', role: 'assistant', content: '已整理好本周的部署安排' }),
    ],
  })
  memory.hooks.search = () => ({
    result: {
      items: [
        // 分页之外的来源：面板里没有它的任何快照
        recallFixture('recall-1', '用户偏好简洁的回答', ['src-offpage']),
        recallFixture('recall-2', '部署安排已整理', ['src-2']),
      ],
    },
  })
  let offpageCalls = 0
  let src2Calls = 0
  memory.hooks.detail = (_call, id) => {
    if (id === 'src-offpage') {
      offpageCalls += 1
      // 首次断网，重试挂起到客户端有界等待到期，再次重试才成功
      if (offpageCalls === 1) return { abort: true }
      if (offpageCalls === 2) return { hang: true }
      return { source: memorySourceFixture({ id: 'src-offpage', role: 'user', content: '用户偏好简洁的中文回答（分页外来源）' }) }
    }
    if (id === 'src-2') {
      src2Calls += 1
      // 列表里已有快照：首次刷新断网 → 保留内容并如实提示这次没刷新成功
      if (src2Calls === 1) return { abort: true }
      if (src2Calls === 2) return { source: memorySourceFixture({ id: 'src-2', content: '重试后的内容' }) }
      // 同一位来源的两个在途请求：先发的慢且内容旧，后发的快且内容新（updated_at 相同）
      if (src2Calls === 3) return { delayMs: 1500, source: memorySourceFixture({ id: 'src-2', content: '迟到的旧内容' }) }
      return { source: memorySourceFixture({ id: 'src-2', content: '最新内容' }) }
    }
    return {}
  }

  await page.goto('/#/super-assistant')
  await openMemoryTab(page)
  await runRecall(page, '偏好')
  await expect(page.getByTestId('memory-recall-item')).toHaveCount(2)

  const detail = page.getByTestId('memory-source-detail')

  // —— 分页外来源：没有任何快照 ——
  const offlineItem = page.locator('article[data-testid="memory-recall-item"]', { hasText: '用户偏好简洁的回答' })
  await offlineItem.getByRole('button', { name: '查看来源 1' }).click()
  // 断网：如实说没拿到详情，不显示空正文，也不能在看不到原文时发起忘记
  const detailAlert = detail.getByRole('alert')
  await expect(detailAlert).toContainText('来源详情加载失败：网络连接失败，请检查网络后重试')
  await expect(detail.getByTestId('memory-source-detail-content')).toHaveCount(0)
  await expect(detail.getByTestId('memory-source-detail-forget')).toHaveCount(0)
  await expect(detailAlert).toBeVisible()

  // 重试 → 请求挂起到客户端有界等待到期：提示超时，仍可重试
  await detailAlert.getByRole('button', { name: '重试' }).click()
  await expect(detailAlert).toContainText('来源详情加载失败：请求超时，未拿到结果', { timeout: 12_000 })
  await expect(detail.getByTestId('memory-source-detail-content')).toHaveCount(0)

  // 再次重试成功：按 ID 拿到分页外来源的原文
  await detailAlert.getByRole('button', { name: '重试' }).click()
  await expect(detail.getByTestId('memory-source-detail-content')).toHaveText('用户偏好简洁的中文回答（分页外来源）')
  await expect(detailAlert).toHaveCount(0)
  await expect(detail.getByTestId('memory-source-detail-forget')).toBeVisible()
  expect(memory.calls.details.filter(id => id === 'src-offpage')).toEqual(['src-offpage', 'src-offpage', 'src-offpage'])

  // —— 列表内来源：已有快照时刷新失败保留内容，但明确提示 ——
  const staleItem = page.locator('article[data-testid="memory-recall-item"]', { hasText: '部署安排已整理' })
  const staleChip = staleItem.getByRole('button', { name: '查看来源 1' })
  await staleChip.click()
  const staleNotice = detail.getByTestId('memory-source-detail-stale')
  await expect(staleNotice).toContainText('来源详情刷新失败，以下为之前获取的内容：网络连接失败，请检查网络后重试')
  await expect(detail.getByTestId('memory-source-detail-content')).toHaveText('已整理好本周的部署安排')
  await staleNotice.getByRole('button', { name: '重试' }).click()
  await expect(detail.getByTestId('memory-source-detail-content')).toHaveText('重试后的内容')
  await expect(staleNotice).toHaveCount(0)

  // 迟到的详情响应：先发慢（旧内容）、后发快（新内容），旧内容永不回写
  await detail.getByRole('button', { name: '收起来源详情' }).click()
  await staleChip.click()
  await detail.getByRole('button', { name: '收起来源详情' }).click()
  await staleChip.click()
  await expect(detail.getByTestId('memory-source-detail-content')).toHaveText('最新内容')
  await page.waitForTimeout(2000)
  await expect(detail.getByTestId('memory-source-detail-content')).toHaveText('最新内容')
  await expect(page.getByText('迟到的旧内容')).toHaveCount(0)
})

test('同源多条：用「记住」独立保存要保留的内容，处理完成后同一查询确认可召回', async ({ page }) => {
  await seedAuth(page)
  await mockSaBasics(page)
  const memory = await mockMemoryApi(page, {
    sources: [memorySourceFixture({ id: 'src-1', role: 'user', content: '部署评审固定在每周四下午，由张三主持' })],
  })
  const shared = [
    recallFixture('recall-1', '部署评审安排在每周四下午', ['src-1']),
    recallFixture('recall-2', '部署评审由张三主持', ['src-1']),
  ]
  // 新来源处理完成后的自动重查（第 2 次）尚未命中——处理完成 ≠ 一定能召回；
  // 手动「重新召回验证」（第 3 次）才出现引用新来源的命中
  memory.hooks.search = call => ({
    result: { items: call >= 3 ? [...shared, recallFixture('recall-3', '部署评审改到周五下午', ['src-keep-1'])] : shared },
  })
  memory.hooks.create = () => ({ id: 'src-keep-1' })
  memory.hooks.detail = (_call, id) => (id === 'src-keep-1'
    ? { source: memorySourceFixture({ id: 'src-keep-1', explicit: true, content: '部署评审改到周五下午', updated_at: later(20) }) }
    : {})

  await page.goto('/#/super-assistant')
  await openMemoryTab(page)
  await runRecall(page, '部署评审')
  await expect(page.getByTestId('memory-recall-item')).toHaveCount(2)

  const first = page.locator('article[data-testid="memory-recall-item"]', { hasText: '部署评审安排在每周四下午' })
  await first.getByRole('button', { name: '查看来源 1' }).click()
  const detail = page.getByTestId('memory-source-detail')
  await expect(detail.getByTestId('memory-source-keep-guidance')).toContainText('先用「记住」')

  // 入口复用现有「记住」表单：带上先保存再忘记的指引；弹窗盖在内联详情之上可点
  await detail.getByTestId('memory-source-keep-open').click()
  const rememberDialog = page.getByRole('dialog', { name: '记住' })
  await expect(rememberDialog.getByTestId('memory-keep-hint')).toContainText('重新召回确认能命中，再回来忘记原来源')
  const keepTextbox = rememberDialog.getByRole('textbox', { name: '要记住的内容' })
  await expect.poll(() => keepTextbox.evaluate(hitTestsOwnCenter)).toBe(true)
  await keepTextbox.fill('部署评审改到周五下午')
  await rememberDialog.getByTestId('memory-submit-source').click()
  await expect(rememberDialog).toHaveCount(0)
  expect(memory.calls.creates).toEqual([{ content: '部署评审改到周五下午' }])

  // 新来源作为独立来源入列待处理；原来源详情里可看到保留进度
  const keepCard = page.locator('article[data-testid="memory-source-item"]', { hasText: '部署评审改到周五下午' })
  await expect(keepCard.getByTestId('memory-source-status-pending')).toBeVisible()
  await expect(detail.getByTestId('memory-source-keeps')).toContainText('已独立保存：「部署评审改到周五下午」· 待处理，处理完成后重新召回验证')
  await expect(detail.getByTestId('memory-source-detail-forget')).toBeVisible()

  // 按 ID 跟踪到处理完成：只说「已处理完成」，不冒称已验证；synced 标签一律「已处理」
  await expect(page.getByText('来源已处理完成')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByText('已验证事实')).toHaveCount(0)
  await expect(keepCard.getByTestId('memory-source-status-synced')).toHaveText('已处理')
  // 自动重查同一查询后仍未命中：如实说未命中——处理完成 ≠ 一定能召回
  await expect(detail.getByTestId('memory-source-keeps')).toContainText('已处理，本轮召回未命中，可重新召回验证')
  await expect(detail.getByTestId('memory-source-keeps')).not.toContainText('本轮召回已命中')
  await expect(page.getByTestId('memory-recall-item')).toHaveCount(2)
  expect(memory.calls.searches).toEqual(['部署评审', '部署评审'])

  // 「本轮召回已命中」只给 source_ids 的实际命中：手动重新召回验证后才出现
  await detail.getByRole('button', { name: '重新召回验证' }).click()
  await expect(detail.getByTestId('memory-source-keeps')).toContainText('已处理，本轮召回已命中')
  await expect(page.getByTestId('memory-recall-item')).toHaveCount(3)
  expect(memory.calls.searches).toEqual(['部署评审', '部署评审', '部署评审'])
  // 指引里列出本轮召回中引用同一来源的其它记忆
  await expect(detail.getByTestId('memory-source-keep-guidance')).toContainText('本轮召回中有 1 条其它记忆也引用该来源')
  await expect(detail.getByTestId('memory-source-keep-guidance')).toContainText('部署评审由张三主持')
})

test('普通用户：只改自己的跨会话记忆开关（请求体仅 enabled），平台共享模型只读', async ({ page }) => {
  await seedAuth(page, 'editor')
  await mockSaBasics(page)
  const memory = await mockMemoryApi(page, {
    settings: { enabled: false, model_config_id: 'model-1', automatic_ready: true, web_url: 'https://memory.example.invalid' },
  })

  await page.goto('/#/super-assistant')
  await openMemoryTab(page)

  // 平台共享模型对普通用户只读：没有模型控件，也不泄露管理入口
  await expect(page.getByRole('combobox', { name: '平台共享模型' })).toHaveCount(0)
  await expect(page.getByTestId('memory-platform-model-value')).toHaveText('Fake model')
  await expect(page.getByTestId('memory-web-entry')).toHaveCount(0)
  await expect(page.getByTestId('memory-switch-state')).toContainText('已关闭：不再保存新记忆')
  await expect(page.getByTestId('memory-settings-save')).toBeDisabled()

  await page.getByRole('switch', { name: '启用长期记忆' }).click()
  const firstPatch = page.waitForRequest(request =>
    request.url().endsWith('/api/v2/super-assistant/memory/settings') && request.method() === 'PATCH')
  await page.getByTestId('memory-settings-save').click()
  // 普通用户请求体不携带 model_config_id（后端对非管理员携带该字段一律 403）
  expect((await firstPatch).postDataJSON()).toEqual({ enabled: true })
  await expect(page.getByText('记忆设置已保存')).toBeVisible()
  await expect(page.getByTestId('memory-switch-state')).toContainText('已开启，自动提炼可用：从已提交的用户消息里识别长期偏好、决定与任务进展')

  // 平台模型失效（automatic_ready=false）：如实说自动提炼暂不可用，且手动记住与召回不受影响
  memory.hooks.patch = () => ({ automatic_ready: false })
  await page.getByRole('switch', { name: '停用长期记忆' }).click()
  await page.getByTestId('memory-settings-save').click()
  await expect(page.getByRole('switch', { name: '启用长期记忆' })).toHaveAttribute('aria-checked', 'false')
  await expect(page.getByTestId('memory-switch-state')).toContainText('已关闭：不再保存新记忆')
  await page.getByRole('switch', { name: '启用长期记忆' }).click()
  await page.getByTestId('memory-settings-save').click()
  await expect(page.getByTestId('memory-switch-state')).toContainText('已开启，但自动提炼暂不可用：平台共享模型尚未就绪')
  await expect(page.getByTestId('memory-switch-state')).toContainText('手动记住与召回不受影响')
  expect(memory.calls.patches).toEqual([{ enabled: true }, { enabled: false }, { enabled: true }])
})

test('忘记接口直接带回终态（幂等重放或后台抢先完成）：不进入等待，直接确认「已遗忘」', async ({ page }) => {
  await seedAuth(page)
  await mockSaBasics(page)
  const memory = await mockMemoryApi(page, {
    sources: [
      memorySourceFixture({ id: 'src-1', role: 'user', content: '用户偏好简洁的中文回答' }),
      memorySourceFixture({ id: 'src-2', role: 'assistant', content: '已整理好本周的部署安排' }),
    ],
  })
  memory.hooks.delete = () => ({ source: { status: 'forgotten', content: '', updated_at: later(30) } })

  await page.goto('/#/super-assistant')
  await openMemoryTab(page)
  const card = page.locator('article[data-testid="memory-source-item"]', { hasText: '已整理好本周的部署安排' })
  await card.getByTestId('memory-source-forget').click()
  await page.getByRole('dialog', { name: '忘记此来源' }).getByRole('button', { name: '忘记' }).click()

  // 终态由接口带回：直接说「已遗忘」，不出现「已提交/正在确认」的中间态
  await expect(page.getByText('来源已遗忘')).toBeVisible()
  await expect(page.getByText('已提交忘记请求')).toHaveCount(0)
  await expect(page.getByTestId('memory-source-track-waiting')).toHaveCount(0)
  await expect(card).toHaveCount(0)
  await expect(page.getByTestId('memory-source-item')).toHaveCount(1)
  expect(memory.calls.deletes).toEqual(['src-2'])
  // 没有登记等待跟踪：不按 ID 轮询
  expect(memory.calls.details).toEqual([])
})

test('忘记请求返回成功但来源状态未变：核对后保留原召回结果', async ({ page }) => {
  await seedAuth(page)
  await mockSaBasics(page)
  const text = '部署评审安排在每周四下午'
  const memory = await mockMemoryApi(page, {
    sources: [memorySourceFixture({ id: 'src-1', content: text, status: 'synced' })],
  })
  memory.hooks.search = () => ({ result: { items: [recallFixture('memory-1', text, ['src-1'])] } })
  memory.hooks.delete = () => ({ source: { status: 'synced' } })

  await page.goto('/#/super-assistant')
  await openMemoryTab(page)
  await runRecall(page, '部署评审')
  const result = page.getByTestId('memory-recall-item')
  await expect(result).toContainText(text)
  await page.getByTestId('memory-source-forget').click()
  await page.getByRole('dialog', { name: '忘记此来源' }).getByRole('button', { name: '忘记' }).click()

  await expect(page.getByText('忘记请求未确认')).toBeVisible()
  await expect(page.getByText('已提交忘记请求')).toHaveCount(0)
  await expect(page.getByTestId('memory-source-status-synced')).toBeVisible()
  await expect(result).toContainText(text)
  expect(memory.calls.details).toEqual(['src-1'])
})

test('写请求有界等待：忘记请求在服务端等待派发期间（最长 15s）不被客户端提前判失败，到期后按 ID 核对', async ({ page }) => {
  // 真实等待客户端 20s 写超时到期，整条用例约 22s
  test.setTimeout(60_000)
  await seedAuth(page)
  await mockSaBasics(page)
  const memory = await mockMemoryApi(page, {
    sources: [
      memorySourceFixture({ id: 'src-1', role: 'user', content: '用户偏好简洁的中文回答' }),
      memorySourceFixture({ id: 'src-2', role: 'assistant', content: '已整理好本周的部署安排' }),
    ],
  })
  // 事务已提交（forgetting 落库），响应卡在后台派发等待里不返回
  memory.hooks.delete = () => ({ hang: true })

  await page.goto('/#/super-assistant')
  await openMemoryTab(page)
  const card = page.locator('article[data-testid="memory-source-item"]', { hasText: '已整理好本周的部署安排' })
  await card.getByTestId('memory-source-forget').click()
  const confirmDialog = page.getByRole('dialog', { name: '忘记此来源' })
  const confirmButton = confirmDialog.getByRole('button', { name: '忘记' })
  await confirmButton.click()

  // 服务端提交后最长等 15s：客户端等待留出余量，期间保持「提交中」，不提前判失败
  await page.waitForTimeout(16_000)
  await expect(confirmButton).toBeDisabled()
  await expect(confirmButton.locator('.animate-spin')).toBeVisible()
  await expect(page.getByText('忘记请求未确认')).toHaveCount(0)
  await expect(page.getByText('忘记请求失败')).toHaveCount(0)
  await expect(card.getByTestId('memory-source-status-synced')).toBeVisible()

  // 20s 有界等待到期：按 ID 核对——来源已进入遗忘 → 按受理继续跟踪，不误报失败
  await expect(page.getByText('已提交忘记请求')).toBeVisible({ timeout: 15_000 })
  await expect(confirmDialog).toHaveCount(0)
  await expect(page.getByText('忘记请求未确认')).toHaveCount(0)
  await expect(page.getByText('忘记请求失败')).toHaveCount(0)
  await expect(card.getByTestId('memory-source-status-forgetting')).toBeVisible()
  await expect(page.getByTestId('memory-source-track-waiting')).toBeVisible()
  expect(memory.calls.deletes).toEqual(['src-2'])
  // 超时后的核对读（按 ID）先于任何轮询发生
  expect(memory.calls.details[0]).toBe('src-2')
})

test('超级助手：记忆故障不影响最终回复 + Skill 常驻', async ({ page }) => {
  await seedAuth(page)

  let alwaysActive = false
  const skillPatches: Array<Record<string, unknown>> = []
  const chatBodies: Array<Record<string, unknown>> = []
  let chatCompleted = false

  const messageOf = (id: string, role: 'user' | 'assistant', content: string) => ({
    id,
    conversation_id: 'conv-1',
    role,
    content,
    status: 'complete',
    steps: [],
    token_usage: {},
    created_at: now,
  })

  const sseBody = [
    'event: meta\ndata: {"conversationId":"conv-1","assistantMessageId":"assistant-live"}',
    // 记忆状态事件穿插在正文流中：syncing → error，但不得影响 text/finish
    'event: memory_status\ndata: {"state":"syncing","pending_count":1,"failed_count":0}',
    'event: text_delta\ndata: {"delta":"记忆故障时依然完整的"}',
    'event: memory_status\ndata: {"state":"error","message":"记忆模型暂不可用","pending_count":1,"failed_count":1}',
    'event: text_delta\ndata: {"delta":"最终答复"}',
    'event: message_end\ndata: {"message":{"id":"assistant-live","content":"记忆故障时依然完整的最终答复","steps":[],"tokenUsage":{"inputTokens":8}}}',
    'event: done\ndata: {}',
    '',
  ].join('\n\n')

  await page.route('**/api/v1/models', route => json(route, [{
    id: 'model-1', name: 'Fake model', config_type: 'llm', provider: 'openai',
    api_base: 'https://example.com', has_api_key: true, enabled: true, is_default: true,
    last_test_status: 'success', last_tested_at: now, last_test_message: 'ok',
    models: ['fake-model'], options: {}, created_by: 'admin',
    created_at: now, updated_at: now,
  }]))

  await page.route('**/api/v2/super-assistant/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    if (path === '/api/v2/super-assistant/conversations' && method === 'GET') {
      return json(route, [{
        id: 'conv-1', title: '测试会话', model_config_id: 'model-1', status: 'active',
        created_at: now, updated_at: now,
      }])
    }
    if (path === '/api/v2/super-assistant/conversations/conv-1/messages') {
      return json(route, chatCompleted
        ? [
            messageOf('user-live', 'user', '介绍一下部署安排'),
            messageOf('assistant-live', 'assistant', '记忆故障时依然完整的最终答复'),
          ]
        : [])
    }
    if (path === '/api/v2/super-assistant/conversations/conv-1/chat' && method === 'POST') {
      chatBodies.push(request.postDataJSON() as Record<string, unknown>)
      chatCompleted = true
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: sseBody,
      })
    }
    if (path === '/api/v2/super-assistant/mcp-servers') return json(route, [])
    if (path === '/api/v2/super-assistant/tools') return json(route, [])
    if (path === '/api/v2/super-assistant/skills' && method === 'GET') {
      return json(route, [{
        id: 'skill-1', name: 'research-helper', description: '检索助手',
        manifest: [{ path: 'SKILL.md', size: 128, editable: true }],
        enabled: true, always_active: alwaysActive, use_count: 0, last_used_at: null,
        revision: 1, created_at: now, updated_at: now,
      }])
    }
    if (path === '/api/v2/super-assistant/skills/skill-1' && method === 'PATCH') {
      const body = request.postDataJSON() as Record<string, unknown>
      skillPatches.push(body)
      if (typeof body.always_active === 'boolean') alwaysActive = body.always_active
      return json(route, {
        id: 'skill-1', name: 'research-helper', description: '检索助手',
        manifest: [{ path: 'SKILL.md', size: 128, editable: true }],
        enabled: true, always_active: alwaysActive, use_count: 0, last_used_at: null,
        revision: 1, created_at: now, updated_at: now,
      })
    }
    if (path === '/api/v2/super-assistant/reflection/candidates') return json(route, [])
    if (path === '/api/v2/super-assistant/reflection/settings') {
      return json(route, { pending_count: 0 })
    }
    return route.fulfill({ status: 404, body: '{}' })
  })

  await page.goto('/#/super-assistant')

  // 发送消息：SSE 中穿插记忆 syncing→error 事件
  const textbox = page.getByRole('textbox', { name: '向超级助手发送消息' })
  await textbox.fill('介绍一下部署安排')
  await textbox.press('Enter')
  await expect.poll(() => chatBodies.length).toBe(1)

  // 最终回复完整呈现：memory_status 与 text/message_end 完全独立
  await expect(page.getByText('记忆故障时依然完整的最终答复').first()).toBeVisible()

  // 记忆故障以独立状态条明确可见，绝不渲染为聊天错误
  await expect(page.getByTestId('memory-status-error')).toBeVisible()
  await expect(page.getByText('记忆同步失败')).toBeVisible()
  await expect(page.getByText('记忆模型暂不可用').first()).toBeVisible()
  await expect(page.getByText('生成失败')).toHaveCount(0)

  // Skill 治理保留：「常驻」开关触发 PATCH 并刷新卡片
  await openConfigPanel(page)
  await expect(page.getByText('未使用')).toBeVisible()
  await page.getByRole('switch', { name: '设为常驻 Skill research-helper' }).click()
  await expect.poll(() => skillPatches).toEqual([{ always_active: true }])
  await expect(page.getByRole('switch', { name: '取消常驻 Skill research-helper' })).toHaveAttribute('aria-checked', 'true')
})

test('MCP 开关按卡片粒度 busy：任一开关保存中不连坐禁用其它卡片', async ({ page }) => {
  await seedAuth(page)

  const server = (id: string, name: string) => ({
    id, name, builtin_key: null, transport: 'streamable_http',
    url: `https://${id}.example.com/mcp`, command: null, args: [],
    headers: {}, header_names: [], env: {}, env_names: [],
    tool_manifest: [], enabled: true, require_confirmation: true,
    last_test_status: 'success', last_test_message: 'ok',
    created_at: now, updated_at: now,
  })
  const alpha = server('alpha', 'alpha')
  const beta = server('beta', 'beta')
  const patches: Array<{ id: string; body: Record<string, unknown> }> = []

  await page.route('**/api/v1/models', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/models') return json(route, [{
      id: 'model-1', name: 'Fake model', config_type: 'llm', provider: 'openai',
      api_base: 'https://example.com', has_api_key: true, enabled: true, is_default: true,
      last_test_status: 'success', last_tested_at: now, last_test_message: 'ok',
      models: ['fake-model'], options: {}, created_by: 'admin',
      created_at: now, updated_at: now,
    }])
    return route.continue()
  })

  await page.route('**/api/v2/super-assistant/**', async route => {
    const path = new URL(route.request().url()).pathname
    const method = route.request().method()
    if (path === '/api/v2/super-assistant/conversations') return json(route, [])
    if (path === '/api/v2/super-assistant/mcp-servers' && method === 'GET') return json(route, [alpha, beta])
    if (path === '/api/v2/super-assistant/tools') return json(route, [])
    if (path === '/api/v2/super-assistant/mcp-servers/alpha' && method === 'PATCH') {
      // alpha 的保存悬挂 800ms：期间 beta 的开关必须保持可点
      await new Promise(resolve => setTimeout(resolve, 800))
      const body = route.request().postDataJSON() as Record<string, unknown>
      patches.push({ id: 'alpha', body })
      if (typeof body.enabled === 'boolean') alpha.enabled = body.enabled
      return json(route, alpha)
    }
    if (path === '/api/v2/super-assistant/mcp-servers/beta' && method === 'PATCH') {
      const body = route.request().postDataJSON() as Record<string, unknown>
      patches.push({ id: 'beta', body })
      if (typeof body.enabled === 'boolean') beta.enabled = body.enabled
      return json(route, beta)
    }
    if (path === '/api/v2/super-assistant/skills') return json(route, [])
    if (path === '/api/v2/super-assistant/reflection/candidates') return json(route, [])
    if (path === '/api/v2/super-assistant/reflection/settings') {
      return json(route, { pending_count: 0 })
    }
    return route.fulfill({ status: 404, body: '{}' })
  })

  await page.goto('/#/super-assistant')
  // 配置面板默认收起：点击展开
  const configToggle = page.locator('button[title="助手配置"]')
  if ((await configToggle.getAttribute('aria-expanded')) !== 'true') await configToggle.click()
  await page.getByRole('button', { name: /^MCP/ }).click()

  const betaSwitch = page.getByRole('switch', { name: '停用 MCP beta' })
  await expect(betaSwitch).toBeVisible()

  // 点击 alpha 启用开关（进入 800ms 保存中）：beta 开关不禁用、不忙碌，且可立即点击
  await page.getByRole('switch', { name: '停用 MCP alpha' }).click()
  await expect(betaSwitch).not.toBeDisabled()
  await expect(betaSwitch).not.toHaveAttribute('aria-busy', 'true')
  await betaSwitch.click()

  // 两个 PATCH 都到达（beta 未被吞掉；beta 无延迟先返回），刷新后两卡开关同步为停用态
  await expect.poll(() => patches.map(item => item.id).sort()).toEqual(['alpha', 'beta'])
  expect(patches[0].body).toMatchObject({ enabled: false })
  expect(patches[1].body).toMatchObject({ enabled: false })
  await expect(page.getByRole('switch', { name: '启用 MCP beta' })).toBeVisible()
})
