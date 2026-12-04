import { expect, test, type Page, type Route } from '@playwright/test'

// DSH（DeepSeek Harness）执行引擎主工作台回归：
// - 新建会话可选 DSH 并绑定本体（可访问本体目录）与显式选择会话模型（复用头部
//   「会话模型」下拉：选项 = 引擎目录 compatible_model_config_ids 过滤原始启用
//   LLM 集合，不做 builtin 的 usage-tags 回退、无默认回落），懒建请求携带引擎、
//   本体与 model_config_id；模型/本体缺一不可发送；
// - DSH 会话发送只建 Run（Idempotency-Key 与 body.idempotency_key 同值、goal），
//   绝不把输入发进旧 chat 端点；引擎徽标如实显示、输入仅文本；
// - 实时回复经 run 事件流 assistant.delta 累加（seq/text_offset 去重，快照领先
//   重放不重复拼接）；终态后服务端以 dsh-run-<runId> 同 id 落最终行，无重复区域；
// - 换会话/刷新重入：查活跃 Run 续订同一 Run，从快照 assistant_text 续看；
// - 停止发 run cancel（If-Match + 幂等键），不发旧会话 cancel；排队追问在
//   终态后作为新 Run 派发；
// - 既有 DSH 会话：模型合格时下拉显示当前选择，绑定模型不在兼容集时呈现
//   「模型不可用」并阻止新发送（读历史/停止不受影响）；静息时可经既有 PATCH
//   重绑模型，Run 进行中下拉本地禁用（服务端 409 engine_run_in_progress 兜底）；
// - 已保存的空 DSH 会话不出现引擎/本体草稿选择器（仅未落地新会话视图出现）；
// - 悬浮窗不上线 DSH：会话列表只含 builtin 会话。
const now = '2026-12-01T08:00:00+00:00'

const json = (route: Route, data: unknown, status = 200) => route.fulfill({
  status,
  contentType: 'application/json',
  body: JSON.stringify({ data }),
})

const sse = (route: Route, blocks: string[]) => route.fulfill({
  status: 200,
  contentType: 'text/event-stream',
  body: `${blocks.join('\n\n')}\n\n`,
})

/** 心跳节流：SSE 立即关闭会让重连循环打转；延迟关闭稳定循环节奏（先例 kernel run 视图 spec） */
const heartbeat = async (route: Route, delayMs = 1200) => {
  await new Promise(resolve => setTimeout(resolve, delayMs))
  return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': heartbeat\n\n' })
}

const deltaBlock = (runId: string, seq: number, offset: number, text: string) => [
  `id: ${runId}:${seq}`,
  'event: assistant.delta',
  `data: ${JSON.stringify({ attempt_id: 'attempt-1', delta_seq: seq, text_offset: offset, delta: text })}`,
].join('\n')

/** 引擎目录：DSH 项必带 compatible_model_config_ids（可为空数组），builtin 项省略 */
const enginesFixture = (compatibleModelIds: string[] = ['model-1', 'model-2']) => [
  { key: 'builtin', label: '平台默认', requires_ontology: false },
  { key: 'dsh', label: 'DeepSeek Harness', requires_ontology: true, compatible_model_config_ids: compatibleModelIds },
]

/** 原始启用 LLM 集合：model-2 带后台用途 usage_tags（builtin 下拉排除、DSH 不过滤），
 *  model-3 不在 DSH 兼容集（证明按服务端 id 过滤） */
const modelFixtures = [
  { id: 'model-1', name: 'DeepSeek', config_type: 'llm', provider: 'deepseek',
    api_base: 'https://api.deepseek.com', has_api_key: true, enabled: true, is_default: true,
    last_test_status: 'success', last_tested_at: now, last_test_message: 'ok',
    models: ['deepseek-v4-pro'], options: {}, created_by: 'admin',
    created_at: now, updated_at: now },
  { id: 'model-2', name: '抽取专用模型', config_type: 'llm', provider: 'openai',
    api_base: 'https://api.openai.com', has_api_key: true, enabled: true, is_default: false,
    last_test_status: 'success', last_tested_at: now, last_test_message: 'ok',
    models: ['qwen-vl-max'], options: { usage_tags: ['vlm_extraction'] }, created_by: 'admin',
    created_at: now, updated_at: now },
  { id: 'model-3', name: 'GLM 备选', config_type: 'llm', provider: 'zhipu',
    api_base: 'https://api.zhipu.ai', has_api_key: true, enabled: true, is_default: false,
    last_test_status: 'success', last_tested_at: now, last_test_message: 'ok',
    models: ['glm-5'], options: {}, created_by: 'admin',
    created_at: now, updated_at: now },
]

const ontologyFixtures = [
  { id: 'onto-1', name: '供应商域', domain: '供应链', status: 'published', entity_count: 3, relation_count: 1, action_count: 2, sentinel_count: 0, created_by: 'admin', created_at: now, updated_at: now },
  { id: 'onto-2', name: '风控域', domain: '金融', status: 'published', entity_count: 2, relation_count: 0, action_count: 1, sentinel_count: 0, created_by: 'admin', created_at: now, updated_at: now },
]

interface ConversationFixture {
  id: string
  title: string
  model_config_id: string | null
  status: string
  created_at: string
  updated_at: string
  execution_engine: string
  execution_ontology_id: string | null
}

const builtinConversation: ConversationFixture = {
  id: 'c-builtin', title: '平台默认会话', model_config_id: 'model-1', status: 'active',
  created_at: now, updated_at: now, execution_engine: 'builtin', execution_ontology_id: null,
}

const dshConversation = (modelConfigId: string | null = 'model-1'): ConversationFixture => ({
  id: 'c-dsh', title: 'DSH 会话', model_config_id: modelConfigId, status: 'active',
  created_at: now, updated_at: now, execution_engine: 'dsh', execution_ontology_id: 'onto-1',
})

const messageOf = (id: string, role: 'user' | 'assistant', content: string, status = 'complete') => ({
  id,
  conversation_id: 'c-dsh',
  role,
  content,
  status,
  steps: [],
  token_usage: {},
  created_at: now,
})

const runSummaryOf = (runId: string, status: string) => ({
  run_id: runId,
  conversation_id: 'c-dsh',
  status,
  wait_reason: null,
  version: 2,
  execution_version: 'kernel.v1',
  goal: '梳理供应商风险',
  deadline: null,
  created_at: now,
  updated_at: now,
})

const runViewOf = (runId: string, status: string, assistantText: string, assistantTextSeq: number | null, version = 2) => ({
  run_id: runId,
  conversation_id: 'c-dsh',
  status,
  wait_reason: null,
  version,
  execution_version: 'kernel.v1',
  goal: '梳理供应商风险',
  deadline: null,
  binding_snapshot: {},
  current_inbox: [],
  calls: [],
  artifacts: [],
  assistant_text: assistantText,
  assistant_text_seq: assistantTextSeq,
})

interface RunState { status: string; text: string; seq: number | null; version: number }

interface DshScenario {
  /** run 权威快照（按 runId） */
  runs: Map<string, RunState>
  /** 每次 SSE 订阅要回放的块（按请求次序消费，耗尽后转心跳） */
  eventScripts: Map<string, string[][]>
  /** 一段回放被消费后的服务端推进（remaining 为该 run 剩余脚本数） */
  onEventsConsumed?: (runId: string, remaining: number) => void
  messages: () => Array<ReturnType<typeof messageOf>>
  conversations: ConversationFixture[]
  createConversationBodies: unknown[]
  /** 会话模型 PATCH（重绑）请求体，按到达次序 */
  modelPatches: Array<{ body: { model_config_id?: string | null } }>
  /** 依次强制返回的 PATCH 状态码（耗尽后走 200 成功），如 409 engine_run_in_progress */
  forcedPatchStatuses: number[]
  runCreates: Array<{ runId: string; idempotencyKeyHeader: string | null; body: { goal?: string; idempotency_key?: string } }>
  cancels: Array<{ runId: string; ifMatch: string | null; idempotencyKeyHeader: string | null; body: { reason?: string; idempotency_key?: string } }>
  chatRequests: string[]
  legacyCancels: number
  runAccepted: boolean
}

async function seedAuth(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'e2e-token')
    localStorage.setItem('auth-store', JSON.stringify({
      state: {
        token: 'e2e-token',
        user: { id: 'u-dsh', username: 'dsh-tester', role: 'admin' },
      },
      version: 0,
    }))
  })
}

/** 主工作台 DSH 路由状态机：v1（模型/本体）+ v2 super-assistant 全量本地 mock */
async function mockDshWorkbench(page: Page, scenario: DshScenario, options?: {
  engines?: ReturnType<typeof enginesFixture>
  models?: typeof modelFixtures
}) {
  const engines = options?.engines ?? enginesFixture()
  const models = options?.models ?? modelFixtures
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/models') return json(route, models)
    if (path === '/api/v1/ontologies') {
      return json(route, { items: ontologyFixtures, total: ontologyFixtures.length, page: 1, page_size: 100 })
    }
    return route.fulfill({ status: 404, body: '{}' })
  })
  await page.route('**/api/v2/super-assistant/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()

    if (path === '/api/v2/super-assistant/execution-engines') return json(route, engines)
    if (path === '/api/v2/super-assistant/conversations' && method === 'GET') {
      return json(route, scenario.conversations)
    }
    if (path === '/api/v2/super-assistant/conversations' && method === 'POST') {
      const body = request.postDataJSON() as {
        model_config_id?: string | null
        execution_engine?: string
        execution_ontology_id?: string | null
      }
      scenario.createConversationBodies.push(body)
      const created: ConversationFixture = {
        ...dshConversation(body.model_config_id ?? null),
        execution_engine: body.execution_engine === 'dsh' ? 'dsh' : 'builtin',
        execution_ontology_id: body.execution_engine === 'dsh' ? body.execution_ontology_id ?? null : null,
      }
      scenario.conversations = [created, ...scenario.conversations]
      return json(route, created, 201)
    }
    if (path === '/api/v2/super-assistant/conversations/c-dsh' && method === 'PATCH') {
      const body = request.postDataJSON() as { model_config_id?: string | null }
      scenario.modelPatches.push({ body })
      const forcedStatus = scenario.forcedPatchStatuses.shift()
      if (forcedStatus != null) {
        return route.fulfill({
          status: forcedStatus,
          contentType: 'application/json',
          body: JSON.stringify({ detail: forcedStatus === 409 ? 'engine_run_in_progress' : 'patch_failed' }),
        })
      }
      const index = scenario.conversations.findIndex(item => item.id === 'c-dsh')
      if (index >= 0) scenario.conversations[index] = { ...scenario.conversations[index], ...body }
      return json(route, scenario.conversations[index] ?? { ...dshConversation(), ...body })
    }
    if (path === '/api/v2/super-assistant/conversations/c-dsh/messages') return json(route, scenario.messages())
    if (path === '/api/v2/super-assistant/conversations/c-dsh/chat' && method === 'POST') {
      scenario.chatRequests.push(JSON.stringify(request.postDataJSON()))
      return sse(route, [
        `event: message_end\ndata: ${JSON.stringify({ message: messageOf('m-assistant-1', 'assistant', '内置回复') })}`,
      ])
    }
    if (path === '/api/v2/super-assistant/conversations/c-dsh/cancel' && method === 'POST') {
      scenario.legacyCancels += 1
      return json(route, {}, 202)
    }
    if (path === '/api/v2/super-assistant/conversations/c-dsh/runs' && method === 'POST') {
      const body = request.postDataJSON() as { goal?: string; idempotency_key?: string }
      const runId = `run-${scenario.runCreates.length + 1}`
      scenario.runCreates.push({ runId, idempotencyKeyHeader: request.headers()['idempotency-key'] ?? null, body })
      scenario.runAccepted = true
      // 未预置状态的 Run（如排队追问派发的新 Run）默认进入活跃静默态
      if (!scenario.runs.has(runId)) {
        scenario.runs.set(runId, { status: 'active', text: '', seq: null, version: 1 })
        scenario.eventScripts.set(runId, [])
      }
      return json(route, { run_id: runId, execution_version: 'kernel.v1', stream_url: `/api/v2/super-assistant/runs/${runId}/events`, request_id: 'req-1' }, 202)
    }
    if (path === '/api/v2/super-assistant/conversations/c-dsh/runs' && method === 'GET') {
      return json(route, [...scenario.runs.entries()].map(([runId, run]) => runSummaryOf(runId, run.status)))
    }
    if (path === '/api/v2/super-assistant/conversations/c-dsh/files') return json(route, [])
    if (path === '/api/v2/super-assistant/conversations/c-dsh/pending-confirmation') return json(route, null)
    if (path === '/api/v2/super-assistant/skills') return json(route, [])
    if (path === '/api/v2/super-assistant/mcp-servers') return json(route, [])
    if (path === '/api/v2/super-assistant/tools') return json(route, [])
    if (path === '/api/v2/super-assistant/multica/config') return json(route, { enabled: false, commands: [] })

    const runMatch = path.match(/^\/api\/v2\/super-assistant\/runs\/(run-\d+)$/)
    if (runMatch && method === 'GET') {
      const run = scenario.runs.get(runMatch[1])
      if (!run) return route.fulfill({ status: 404, body: '{}' })
      return json(route, runViewOf(runMatch[1], run.status, run.text, run.seq, run.version))
    }
    const cancelMatch = path.match(/^\/api\/v2\/super-assistant\/runs\/(run-\d+)\/cancel$/)
    if (cancelMatch && method === 'POST') {
      const run = scenario.runs.get(cancelMatch[1])
      scenario.cancels.push({
        runId: cancelMatch[1],
        ifMatch: request.headers()['if-match'] ?? null,
        idempotencyKeyHeader: request.headers()['idempotency-key'] ?? null,
        body: request.postDataJSON() as { reason?: string; idempotency_key?: string },
      })
      if (run) {
        run.status = 'cancelled'
        run.version += 1
      }
      return json(route, { command_id: 'cmd-1', status: 'cancel_requested', version: (run?.version ?? 2) + 1 })
    }
    const eventsMatch = path.match(/^\/api\/v2\/super-assistant\/runs\/(run-\d+)\/events$/)
    if (eventsMatch) {
      const script = scenario.eventScripts.get(eventsMatch[1])
      const blocks = script?.shift()
      if (blocks?.length) {
        scenario.onEventsConsumed?.(eventsMatch[1], script?.length ?? 0)
        return sse(route, blocks)
      }
      return heartbeat(route)
    }
    return route.fulfill({ status: 404, body: '{}' })
  })
}

test.describe('DSH 执行引擎（主工作台）', () => {
  test('新建可选 DSH 绑定本体并显式选模型：发送只建 Run，delta 去重累加，终态单行呈现', async ({ page }) => {
    await seedAuth(page)
    const scenario: DshScenario = {
      runs: new Map([['run-1', { status: 'active', text: '', seq: null, version: 2 }]]),
      eventScripts: new Map([
        ['run-1', [
          [deltaBlock('run-1', 1, 0, '你好'), deltaBlock('run-1', 2, 2, '，')],
          // 第二次订阅（Last-Event-ID=run-1:2）：重放快照已覆盖的增量 + 新增量
          [deltaBlock('run-1', 1, 0, '你好'), deltaBlock('run-1', 2, 2, '，'), deltaBlock('run-1', 3, 4, '世界')],
        ]],
      ]),
      // 回放结束后推进服务端权威快照（模拟服务端随事件持久化累积）
      onEventsConsumed: (runId, remaining) => {
        if (runId !== 'run-1') return
        if (remaining === 1) scenario.runs.set('run-1', { status: 'active', text: '你好，', seq: 2, version: 2 })
        if (remaining === 0) scenario.runs.set('run-1', { status: 'completed', text: '你好，世界', seq: 3, version: 3 })
      },
      messages: () => scenario.runAccepted
        ? scenario.runs.get('run-1')?.status === 'completed'
          ? [messageOf('m-user-1', 'user', '梳理供应商风险'), messageOf('dsh-run-run-1', 'assistant', '你好，世界')]
          : [messageOf('m-user-1', 'user', '梳理供应商风险')]
        : [],
      conversations: [],
      createConversationBodies: [],
      modelPatches: [],
      forcedPatchStatuses: [],
      runCreates: [],
      cancels: [],
      chatRequests: [],
      legacyCancels: 0,
      runAccepted: false,
    }
    await mockDshWorkbench(page, scenario)

    await page.goto('/#/super-assistant')

    // builtin 新视图先核对共用下拉的既有过滤：后台用途配置不出现（DSH 才放开）
    const modelTrigger = page.getByRole('combobox', { name: '会话模型' })
    await expect(modelTrigger).toBeVisible()
    await modelTrigger.click()
    await expect(page.getByRole('option', { name: /DeepSeek/ })).toBeVisible()
    await expect(page.getByRole('option', { name: /GLM 备选/ })).toBeVisible()
    await expect(page.getByRole('option', { name: /抽取专用模型/ })).toHaveCount(0)
    await page.keyboard.press('Escape')

    // 新建视图：引擎选择（目录含 DSH 才出现）→ 选 DSH → 绑定本体
    const picker = page.getByTestId('super-assistant-engine-picker')
    await expect(picker).toBeVisible()
    await page.getByTestId('super-assistant-engine-select').click()
    await page.getByRole('option', { name: /DeepSeek Harness/ }).click()
    const ontologySelect = page.getByTestId('super-assistant-ontology-select')
    await expect(ontologySelect).toBeVisible()
    await ontologySelect.click()
    await page.getByRole('option', { name: /供应商域/ }).click()

    // DSH 输入域：仅文本——附件入口不出现；会话模型下拉沿用（DSH 选项 =
    // compatible_model_config_ids 过滤：含后台用途的 model-2 保留，model-3 排除）
    await expect(page.getByRole('button', { name: '上传会话附件' })).toHaveCount(0)
    await expect(modelTrigger).toBeVisible()

    // 模型未显式选择：发送被阻止（按钮禁用、Enter 无效、零请求）
    const textbox = page.getByRole('textbox', { name: '向超级助手发送消息' })
    await textbox.fill('梳理供应商风险')
    await expect(page.getByRole('button', { name: '发送消息' })).toBeDisabled()
    await textbox.press('Enter')
    await expect.poll(() => scenario.createConversationBodies.length).toBe(0)
    await expect.poll(() => scenario.runCreates.length).toBe(0)

    await modelTrigger.click()
    await expect(page.getByRole('option', { name: /抽取专用模型/ })).toBeVisible()
    await expect(page.getByRole('option', { name: /GLM 备选/ })).toHaveCount(0)
    await page.getByRole('option', { name: /DeepSeek/ }).click()

    await textbox.press('Enter')

    // 懒建会话携带引擎、本体与显式选择的模型
    await expect.poll(() => scenario.createConversationBodies.length).toBe(1)
    expect(scenario.createConversationBodies[0]).toEqual({
      execution_engine: 'dsh',
      execution_ontology_id: 'onto-1',
      model_config_id: 'model-1',
    })

    // 发送只建 Run：Idempotency-Key 头与 body.idempotency_key 同值，body 带 goal
    await expect.poll(() => scenario.runCreates.length).toBe(1)
    expect(scenario.runCreates[0].body.goal).toBe('梳理供应商风险')
    expect(scenario.runCreates[0].idempotencyKeyHeader).toBe(scenario.runCreates[0].body.idempotency_key)
    expect(scenario.runCreates[0].idempotencyKeyHeader).toBeTruthy()
    // 绝不把输入发进旧 chat 端点
    expect(scenario.chatRequests).toEqual([])

    // delta 去重累加：重放不重复拼接，终态后同 id 服务端行接管且仅一条
    const assistantMessage = page.locator('#super-assistant-msg-dsh-run-run-1')
    await expect(assistantMessage).toBeVisible()
    await expect(assistantMessage).toContainText('你好，世界')
    await expect(page.getByText('你好你好')).toHaveCount(0)
    await expect(assistantMessage).toHaveCount(1)

    // 引擎徽标：显示 DSH 与绑定本体名；会话模型下拉显示当前合格选择
    const badge = page.getByTestId('super-assistant-engine-badge')
    await expect(badge).toBeVisible()
    await expect(badge).toContainText('DeepSeek Harness')
    await expect(badge).toContainText('供应商域')
    await expect(modelTrigger).toContainText('DeepSeek')

    // 追问正常：终态后再次发送作为新 Run 派发（服务端选引擎，Run 请求不带 model）
    await textbox.fill('第二个问题')
    await textbox.press('Enter')
    await expect.poll(() => scenario.runCreates.length).toBe(2)
    expect(scenario.runCreates[1].body.goal).toBe('第二个问题')
    expect(scenario.runCreates[1].body).not.toHaveProperty('model_config_id')
  })

  test('重入续订同一 Run：从快照 assistant_text 续看，重放不重复', async ({ page }) => {
    await seedAuth(page)
    const scenario: DshScenario = {
      runs: new Map([['run-1', { status: 'active', text: '前半', seq: 2, version: 2 }]]),
      eventScripts: new Map([
        ['run-1', [
          // 无 Last-Event-ID 的首次订阅：重放快照已覆盖的 delta1/2（须被丢弃）+ 新增量
          [deltaBlock('run-1', 1, 0, '前'), deltaBlock('run-1', 2, 1, '半'), deltaBlock('run-1', 4, 2, '后半')],
        ]],
      ]),
      onEventsConsumed: (runId, remaining) => {
        if (runId === 'run-1' && remaining === 0) {
          scenario.runs.set('run-1', { status: 'active', text: '前半后半', seq: 4, version: 2 })
        }
      },
      messages: () => [messageOf('m-user-1', 'user', '梳理供应商风险')],
      conversations: [dshConversation(), builtinConversation],
      createConversationBodies: [],
      modelPatches: [],
      forcedPatchStatuses: [],
      runCreates: [],
      cancels: [],
      chatRequests: [],
      legacyCancels: 0,
      runAccepted: true,
    }
    await mockDshWorkbench(page, scenario)

    // 刷新/深链进入 DSH 会话：查活跃 Run 并续订
    await page.goto('/#/super-assistant?conversation=c-dsh')
    const assistantMessage = page.locator('#super-assistant-msg-dsh-run-run-1')
    await expect(assistantMessage).toBeVisible()
    await expect(assistantMessage).toContainText('前半后半')
    await expect(page.getByText('前半前半')).toHaveCount(0)
    // 引擎徽标与用户消息（服务端 acceptance 投影）都在；模型下拉显示当前选择
    await expect(page.getByTestId('super-assistant-engine-badge')).toContainText('DeepSeek Harness')
    await expect(page.getByRole('combobox', { name: '会话模型' })).toContainText('DeepSeek')
    await expect(page.getByText('梳理供应商风险').first()).toBeVisible()
  })

  test('停止发 run cancel（If-Match/幂等键），排队追问在终态后派发新 Run', async ({ page }) => {
    await seedAuth(page)
    const scenario: DshScenario = {
      runs: new Map([['run-1', { status: 'active', text: '生成中', seq: 1, version: 2 }]]),
      eventScripts: new Map([['run-1', []]]),
      messages: () => scenario.runs.get('run-1')?.status === 'cancelled'
        ? [messageOf('m-user-1', 'user', '梳理供应商风险'), messageOf('dsh-run-run-1', 'assistant', '', 'cancelled')]
        : [messageOf('m-user-1', 'user', '梳理供应商风险')],
      conversations: [dshConversation()],
      createConversationBodies: [],
      modelPatches: [],
      forcedPatchStatuses: [],
      runCreates: [],
      cancels: [],
      chatRequests: [],
      legacyCancels: 0,
      runAccepted: true,
    }
    await mockDshWorkbench(page, scenario)

    await page.goto('/#/super-assistant?conversation=c-dsh')
    // 重入订阅后停止按钮可见；先排队一条追问（输入区排队语义与旧聊天流一致）
    await expect(page.locator('#super-assistant-msg-dsh-run-run-1')).toContainText('生成中')
    const textbox = page.getByRole('textbox', { name: '向超级助手发送消息' })
    await textbox.fill('排队的问题')
    await textbox.press('Enter')
    await expect(page.getByTestId('super-assistant-queued-prompt')).toBeVisible()

    await page.getByRole('button', { name: '停止生成' }).click()
    await expect.poll(() => scenario.cancels.length).toBe(1)
    expect(scenario.cancels[0].runId).toBe('run-1')
    expect(scenario.cancels[0].ifMatch).toBe('2')
    expect(scenario.cancels[0].idempotencyKeyHeader).toBe(scenario.cancels[0].body.idempotency_key)
    expect(scenario.cancels[0].idempotencyKeyHeader).toBeTruthy()
    expect(scenario.cancels[0].body.reason).toBe('user')
    // 停止绝不走旧会话 cancel，也不把输入发旧 chat
    expect(scenario.legacyCancels).toBe(0)
    expect(scenario.chatRequests).toEqual([])

    // 终态后排队追问作为新 Run 派发；排队条消失
    await expect.poll(() => scenario.runCreates.length, { timeout: 8000 }).toBe(1)
    expect(scenario.runCreates[0].body.goal).toBe('排队的问题')
    await expect(page.getByTestId('super-assistant-queued-prompt')).toHaveCount(0)
  })

  test('引擎无兼容模型：下拉如实呈现空态，发送与懒建被阻止，「管理模型」可跳转', async ({ page }) => {
    await seedAuth(page)
    const scenario: DshScenario = {
      runs: new Map(),
      eventScripts: new Map(),
      messages: () => [],
      conversations: [],
      createConversationBodies: [],
      modelPatches: [],
      forcedPatchStatuses: [],
      runCreates: [],
      cancels: [],
      chatRequests: [],
      legacyCancels: 0,
      runAccepted: false,
    }
    await mockDshWorkbench(page, scenario, { engines: enginesFixture([]) })

    await page.goto('/#/super-assistant')

    // 选 DSH + 绑定本体：即使目录给了空兼容集，其它前置照常可用
    await page.getByTestId('super-assistant-engine-select').click()
    await page.getByRole('option', { name: /DeepSeek Harness/ }).click()
    const ontologySelect = page.getByTestId('super-assistant-ontology-select')
    await ontologySelect.click()
    await page.getByRole('option', { name: /供应商域/ }).click()

    // 会话模型下拉：触发器呈现空态，选项只剩「管理模型」（菜单守卫沿用 admin）
    const modelTrigger = page.getByRole('combobox', { name: '会话模型' })
    await expect(modelTrigger).toContainText('暂无兼容模型')
    await modelTrigger.click()
    await expect(page.getByRole('option', { name: /DeepSeek/ })).toHaveCount(0)
    await expect(page.getByRole('option', { name: /抽取专用模型/ })).toHaveCount(0)
    await expect(page.getByRole('option', { name: /管理模型/ })).toBeVisible()
    // 收起下拉再操作输入区：Radix Select 打开期间其余内容对可访问树隐藏
    await page.keyboard.press('Escape')

    // 发送被阻止：无模型可选项即不可发送，懒建/Run 均不发生
    const textbox = page.getByRole('textbox', { name: '向超级助手发送消息' })
    await textbox.fill('没有模型也要发')
    await expect(page.getByRole('button', { name: '发送消息' })).toBeDisabled()
    await textbox.press('Enter')
    await expect.poll(() => scenario.createConversationBodies.length).toBe(0)
    await expect.poll(() => scenario.runCreates.length).toBe(0)

    // 「管理模型」仅作跳转入口：不切换会话模型，直接进入模型配置页
    await modelTrigger.click()
    await page.getByRole('option', { name: /管理模型/ }).click()
    await expect(page).toHaveURL(/#\/models/)
    expect(scenario.modelPatches).toEqual([])
  })

  test('绑定模型不在兼容集：可读历史可停止、新发送被阻止，静息重绑后恢复', async ({ page }) => {
    await seedAuth(page)
    const scenario: DshScenario = {
      runs: new Map([['run-1', { status: 'active', text: '生成中', seq: 1, version: 2 }]]),
      eventScripts: new Map([['run-1', []]]),
      messages: () => scenario.runs.get('run-1')?.status === 'cancelled'
        ? [messageOf('m-user-1', 'user', '梳理供应商风险'), messageOf('dsh-run-run-1', 'assistant', '', 'cancelled')]
        : [messageOf('m-user-1', 'user', '梳理供应商风险')],
      // 绑定 model-3：不在 DSH 兼容集（model-1/model-2）内
      conversations: [dshConversation('model-3')],
      createConversationBodies: [],
      modelPatches: [],
      // 第一次 PATCH 模拟另一端 Run 在途时服务端的 409 engine_run_in_progress
      forcedPatchStatuses: [409],
      runCreates: [],
      cancels: [],
      chatRequests: [],
      legacyCancels: 0,
      runAccepted: true,
    }
    await mockDshWorkbench(page, scenario)

    await page.goto('/#/super-assistant?conversation=c-dsh')

    // 历史可读、活跃 Run 可续看；模型下拉如实呈现不可用状态
    await expect(page.getByText('梳理供应商风险').first()).toBeVisible()
    await expect(page.locator('#super-assistant-msg-dsh-run-run-1')).toContainText('生成中')
    const modelTrigger = page.getByRole('combobox', { name: '会话模型' })
    await expect(modelTrigger).toContainText('模型不可用，请重选')

    // 新发送被阻止：输入后仍无发送路径（模型不合格），也绝不入队/懒建
    const textbox = page.getByRole('textbox', { name: '向超级助手发送消息' })
    await textbox.fill('模型不可用时的追问')
    await expect(page.getByRole('button', { name: '发送消息' })).toHaveCount(0)
    await textbox.press('Enter')
    await expect.poll(() => scenario.runCreates.length).toBe(0)
    await expect.poll(() => scenario.createConversationBodies.length).toBe(0)

    // Run 进行中：停止可用（run cancel），模型下拉被本地 running 守卫禁用
    await expect(modelTrigger).toBeDisabled()
    await page.getByRole('button', { name: '停止生成' }).click()
    await expect.poll(() => scenario.cancels.length).toBe(1)
    expect(scenario.cancels[0].runId).toBe('run-1')
    expect(scenario.legacyCancels).toBe(0)
    await expect(page.getByText('生成失败')).toHaveCount(0)

    // 静息后重绑：第一次 PATCH 被 409 engine_run_in_progress 拒绝（服务端兜底
    // 的已知错误码给出可行动文案），触发器回到不可用态
    await expect(modelTrigger).toBeEnabled()
    await modelTrigger.click()
    await page.getByRole('option', { name: /DeepSeek/ }).click()
    await expect.poll(() => scenario.modelPatches.length).toBe(1)
    expect(scenario.modelPatches[0].body).toEqual({ model_config_id: 'model-1' })
    await expect(page.getByText('模型切换失败')).toBeVisible()
    await expect(page.getByText('任务进行中，请稍后再试')).toBeVisible()
    await expect(modelTrigger).toContainText('模型不可用，请重选')

    // 再次选择：PATCH 成功持久化，下拉显示当前合格选择，发送恢复
    await modelTrigger.click()
    await page.getByRole('option', { name: /DeepSeek/ }).click()
    await expect.poll(() => scenario.modelPatches.length).toBe(2)
    await expect(modelTrigger).toContainText('DeepSeek')
    await textbox.fill('重绑后的追问')
    await textbox.press('Enter')
    await expect.poll(() => scenario.runCreates.length).toBe(1)
    expect(scenario.runCreates[0].body.goal).toBe('重绑后的追问')
    expect(scenario.chatRequests).toEqual([])
  })

  test('已保存的空 DSH 会话：引擎/本体草稿选择器不出现，会话模型下拉可用', async ({ page }) => {
    await seedAuth(page)
    const scenario: DshScenario = {
      runs: new Map(),
      eventScripts: new Map(),
      messages: () => [],
      conversations: [dshConversation()],
      createConversationBodies: [],
      modelPatches: [],
      forcedPatchStatuses: [],
      runCreates: [],
      cancels: [],
      chatRequests: [],
      legacyCancels: 0,
      runAccepted: false,
    }
    await mockDshWorkbench(page, scenario)

    await page.goto('/#/super-assistant?conversation=c-dsh')
    // 引擎与本体只在未落地新会话视图选择：已保存会话（含空会话）不再出现
    // 无生效路径的草稿选择器
    await expect(page.getByTestId('super-assistant-engine-picker')).toHaveCount(0)
    await expect(page.getByTestId('super-assistant-ontology-select')).toHaveCount(0)
    // 会话模型下拉保留：既有会话呈现当前合格选择（重绑入口）
    const modelTrigger = page.getByRole('combobox', { name: '会话模型' })
    await expect(modelTrigger).toBeVisible()
    await expect(modelTrigger).toContainText('DeepSeek')
    await expect(page.getByTestId('super-assistant-engine-badge')).toContainText('DeepSeek Harness')
  })

  test('builtin 新会话沿用共用下拉的默认模型回落：懒建带 model_config_id，输入走旧 chat 端点', async ({ page }) => {
    await seedAuth(page)
    const scenario: DshScenario = {
      runs: new Map(),
      eventScripts: new Map(),
      messages: () => [],
      conversations: [],
      createConversationBodies: [],
      modelPatches: [],
      forcedPatchStatuses: [],
      runCreates: [],
      cancels: [],
      chatRequests: [],
      legacyCancels: 0,
      runAccepted: false,
    }
    await mockDshWorkbench(page, scenario)

    await page.goto('/#/super-assistant')

    // 未选 DSH（默认 builtin）：共用下拉显示默认模型（DeepSeek 为 is_default）
    const modelTrigger = page.getByRole('combobox', { name: '会话模型' })
    await expect(modelTrigger).toContainText('DeepSeek')

    const textbox = page.getByRole('textbox', { name: '向超级助手发送消息' })
    await textbox.fill('内置引擎的问题')
    await textbox.press('Enter')

    // 懒建沿用模型偏好（默认回落仅 builtin 保留）；输入发进旧 chat 端点而非 Run
    await expect.poll(() => scenario.createConversationBodies.length).toBe(1)
    expect(scenario.createConversationBodies[0]).toEqual({ model_config_id: 'model-1' })
    await expect.poll(() => scenario.chatRequests.length).toBe(1)
    expect(scenario.chatRequests[0]).toContain('内置引擎的问题')
    expect(scenario.chatRequests[0]).toContain('model-1')
    expect(scenario.runCreates).toEqual([])
  })
})

test.describe('DSH 与悬浮窗隔离', () => {
  test('悬浮窗会话列表只含 builtin 会话，不出现 DSH 会话', async ({ page }) => {
    await seedAuth(page)
    // 平台外壳兜底：未显式声明的接口一律返回空集合，避免触达真实后端
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      if (!path.startsWith('/api/')) return route.continue()
      if (path === '/api/v2/inbox/summary') {
        return json(route, { openAlertCount: 0, actionableCount: 0, unreadCount: 0, resolvedCount: 0 })
      }
      if (path === '/api/v2/inbox') return json(route, { items: [], nextCursor: null, hasMore: false })
      return json(route, [])
    })
    await page.route('**/api/v2/super-assistant/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path === '/api/v2/super-assistant/widget-config') {
        return json(route, { hidden_menu_keys: [], updated_at: now })
      }
      if (path === '/api/v2/super-assistant/conversations') {
        // 后端目录同时含 builtin 与 DSH 会话：悬浮窗必须过滤 DSH
        return json(route, [dshConversation(), builtinConversation])
      }
      if (path === '/api/v2/super-assistant/conversations/c-builtin/messages') {
        return json(route, [{
          id: 'm-1', conversation_id: 'c-builtin', role: 'user', content: '你好',
          status: 'complete', steps: [], token_usage: {}, created_at: now,
        }])
      }
      return json(route, [])
    })
    await page.setViewportSize({ width: 1280, height: 900 })

    await page.goto('/#/overview')
    await page.getByTestId('assistant-widget-fab').click()
    const panel = page.getByTestId('assistant-widget-panel')
    await expect(panel).toBeVisible()
    // 过滤后当前会话落在 builtin（DSH 在原始列表首位，若未过滤会选中它且无消息可载）
    await expect(panel.getByText('你好')).toBeVisible()
    await expect(panel.getByText('DSH 会话')).toHaveCount(0)

    await panel.getByRole('button', { name: '历史会话' }).click()
    const history = page.getByTestId('assistant-widget-history')
    await expect(history.getByText('平台默认会话')).toBeVisible()
    await expect(history.getByText('DSH 会话')).toHaveCount(0)
  })
})
