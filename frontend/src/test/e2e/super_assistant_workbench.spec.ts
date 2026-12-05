import { expect, test, type Locator, type Page, type Route } from '@playwright/test'

import { expectSameBoundingBox } from './support/geometry'
import type {
  AutoLoopEventDetail, AutoLoopEventTrace, AutoLoopRoutingPolicy, AutoLoopRoutingStats, AutoLoopRule, AutoLoopRuleCreate, AutoLoopRuleMatch,
  AutoLoopRulePatch, AutoLoopTraceDetail, DecisionItem,
} from '../../api/autoloop'

// AI 原生工作台（前台）：登录默认落地、功能入口、近期会话单列表、归档流转、
// 本体治理跳后台并返回。全部接口本地 mock，不触真实后端。
// 本 spec 另覆盖：分组限量展开、naive UTC 时区显示、行悬停不抖动、
// 会话附件上传/移除/位于输入框上方与跨会话隔离、流式生成跨会话隔离、ReUI 模型选择器、
// 删除确认弹窗、新建会话不落库（点击仅清空聊天区、发送首条消息才建会话）、
// 空态品牌文案与占位符、配置面板白底、
// 输入草稿按会话缓存及刷新后从 localStorage 恢复（发送后清空落盘）、
// 重命名 blur 取消、知识图谱头部入口（WeKnora 受信 URL、一键免登录领票跳转、
// 修饰键原生兜底、回环改写当前访问主机、失败重试）、
// 项目管理头部入口（Kaneo 受信 URL、一键免登录领票跳转、修饰键原生兜底、
// 回环保留 canonical origin、失败重试）、
// 能力拓展（multica 配置弹窗 + /multica: 命令提示的配置门控）、规则路由与决策事项、消息通知弹窗
// （未读徽章、tab 筛选、Markdown 详情与附件、标记/归档/全部已读/发送消息）、
// ⌘K/Ctrl+K 唤起全局搜索、输入草稿按会话缓存、全局搜索 Command 面板检索与跳转、
// 历史分组 shadcn Sidebar 原语、空态品牌字号、
// 左下角头像个人资料弹窗（固定尺寸、分区 tab 与后台同一弹窗）。
// 任务中心：六列分页、表格视图（服务端分页/组合筛选/搜索）、执行状态原生投影、
// 头部动作与全屏、安全 Markdown、深链、权限与版本校验、跨列移动及评论。

const json = (route: Route, data: unknown, status = 200) => route.fulfill({
  status,
  contentType: 'application/json',
  body: JSON.stringify({ data }),
})

/** 相对当前时刻的本地日期 ISO 串：daysAgo=0 今天、1 昨天……保证分组断言与环境无关 */
const at = (daysAgo: number, hour: number) => {
  const date = new Date()
  date.setDate(date.getDate() - daysAgo)
  date.setHours(hour, 0, 0, 0)
  return date.toISOString()
}

const sseBody = (text: string) => [
  'event: meta\ndata: {"conversationId":"c-today","model":"deepseek-v4-pro"}',
  `event: text_delta\ndata: ${JSON.stringify({ delta: text })}`,
  `event: message_end\ndata: ${JSON.stringify({ message: { content: text, steps: [], tokenUsage: {} } })}`,
  'event: done\ndata: {}',
  '',
].join('\n\n')

/** 会话纪要夹具：与后端 ConversationSummaryOut 同构（structured 五维微卡片） */
const summaryFixture = {
  structured: {
    title: '查询平台Skill列表',
    status: '已完成',
    tags: ['Skill', '查询'],
    goal: '确认平台当前可用的 Skill 清单',
    actions: '① 查询技能目录 ② 过滤启用项 ③ 汇总回复',
    pitfalls: '首次查询超时 → 重试一次成功',
    outcome: '确认 web-access 等技能可用',
    todos: '无',
  },
  markdown: null,
  model_config_id: 'model-1',
  message_count: 4,
  generated_at: at(0, 9),
}

/** 远程助手邀请函夹具：与后端 build_invite_prompt 同构的截断版 */
const remoteInvitePromptFixture = [
  '你是即将接入 OpenOntology 平台「超级助手」的外部 AI 助手。请阅读本函并自行完成接入。',
  '【第一步：判断你的网络，二选一】',
  '- 平台服务器能直接访问你的 HTTP 端点 → 选「方式 A：直连」；',
  '- 你在局域网 / NAT 后，平台访问不到你，但你能访问公网 → 选「方式 B：回连」。',
  '【本函邀请码】',
  'rai_e2e_fixture_invite_token_1234',
].join('\n')

const conversationsFixture = [
  { id: 'c-today', title: '今日需求梳理', model_config_id: 'model-1', status: 'active', created_at: at(0, 9), updated_at: at(0, 9) },
  { id: 'c-yesterday', title: '昨日方案讨论', model_config_id: 'model-1', status: 'active', created_at: at(1, 20), updated_at: at(1, 20) },
  { id: 'c-earlier', title: '上周数据摸底', model_config_id: 'model-1', status: 'active', created_at: at(5, 10), updated_at: at(5, 10) },
  { id: 'c-archived', title: '旧会话存档', model_config_id: 'model-1', status: 'archived', created_at: at(2, 8), updated_at: at(2, 8) },
]

// 消息通知夹具：内部告警（带附件）、外部投递（已标记未读）、已归档噪音各一条
interface NotificationFixtureRow {
  id: string
  eventId: string | null
  sourceSystem: string
  sourceType: string
  title: string
  priority: string
  isRead: boolean
  isStarred: boolean
  isArchived: boolean
  readAt: string | null
  starredAt: string | null
  archivedAt: string | null
  createdAt: string
  updatedAt: string
  bodyPreview: string
  attachmentCount: number
}
const notificationsFixture: NotificationFixtureRow[] = [
  { id: 'n-1', eventId: null, sourceSystem: 'platform', sourceType: 'internal', title: '数据任务失败：供应商每日同步', priority: 'high', isRead: false, isStarred: false, isArchived: false, readAt: null, starredAt: null, archivedAt: null, createdAt: at(0, 9), updatedAt: at(0, 9), bodyPreview: '# 数据任务失败报告\n\n数据库连接超时，重试 3 次后放弃。', attachmentCount: 1 },
  { id: 'n-2', eventId: 'billing:inc-1', sourceSystem: 'billing', sourceType: 'ingest', title: '账单系统异常告警', priority: 'urgent', isRead: false, isStarred: true, isArchived: false, readAt: null, starredAt: at(1, 9), archivedAt: null, createdAt: at(1, 9), updatedAt: at(1, 9), bodyPreview: '本月账单金额环比上涨 300%', attachmentCount: 0 },
  { id: 'n-3', eventId: null, sourceSystem: 'platform', sourceType: 'internal', title: '历史巡检完成', priority: 'low', isRead: true, isStarred: false, isArchived: true, readAt: at(2, 8), starredAt: null, archivedAt: at(2, 8), createdAt: at(2, 8), updatedAt: at(2, 8), bodyPreview: '例行巡检完成', attachmentCount: 0 },
]

const notificationDetailBodies: Record<string, string> = {
  'n-1': '# 数据任务失败报告\n\n数据库连接超时，重试 3 次后放弃。\n\n| 任务 | 状态 |\n| --- | --- |\n| 供应商每日同步 | 失败 |\n\n```json\n{"code": "ETIMEDOUT"}\n```\n',
  'n-2': '## 账单异常\n\n本月金额环比上涨 **300%**，请关注。',
  'n-new': '# 今日巡检\n一切正常',
}

const notificationDetailAttachments: Record<string, Array<Record<string, unknown>>> = {
  'n-1': [{ id: 'na-1', filename: '错误日志.txt', fileSize: 2048, mimeType: 'text/plain', sha256: 'ab', createdAt: at(0, 9) }],
}

const multicaCommandsFixture = [
  { command: 'list_agents', title: '查看智能体', description: '列出 multica 工作台的全部智能体及其运行时绑定状态。', usage: '/multica:list_agents', write: false },
  { command: 'list_tasks', title: '查看任务清单', description: '查看当前工作台的任务清单，可按状态或负责人过滤。', usage: '/multica:list_tasks [过滤条件]', write: false },
  { command: 'create_task', title: '下发任务', description: '在 multica 创建任务并指派给指定智能体（写操作，需用户确认）。', usage: '/multica:create_task 任务描述…', write: true },
]

const multicaUnconfiguredFixture = {
  configured: false, enabled: false, base_url: '', workspace_id: '', web_url: null, token_set: false,
  commands: [], last_test_status: null, last_test_message: null, last_tested_at: null,
}

const multicaEnabledFixture = {
  configured: true, enabled: true, base_url: 'http://127.0.0.1:8080', workspace_id: 'ws-1', web_url: 'http://127.0.0.1:18100',
  workspace_name: 'My Workspace', token_set: true, commands: multicaCommandsFixture,
  last_test_status: 'success', last_test_message: '连接成功', last_tested_at: at(0, 8),
}

const multicaWorkspacesFixture = [
  { id: 'ws-1', name: 'My Workspace', slug: 'my-workspace' },
  { id: 'ws-2', name: 'E2E 工作区', slug: 'e2e' },
]

/** 平台默认 profile：只读（后端维护），kind=platform_default（builtin_key 与后端
 *  PLATFORM_DEFAULT_BUILTIN_KEY 同值）；web_url 仅部署显式配置时携带（契约：
 *  custom 恒 null，前端不从 base_url 推测 Web 入口） */
const multicaDefaultProfileFixture = (overrides: Record<string, unknown> = {}) => ({
  id: 'mp-default', name: '平台默认', kind: 'platform_default', builtin_key: 'default',
  web_url: null,
  is_active: true, enabled: true, base_url: '', workspace_id: '', workspace_name: '',
  token_set: false, revision: 0, last_test_status: null, last_test_message: null, last_tested_at: null,
  ...overrides,
})

/** 自定义 profile：用户自建，可增删改/激活 */
const multicaCustomProfileFixture = (overrides: Record<string, unknown> = {}) => ({
  id: 'mp-custom-1', name: '客户支持', kind: 'custom', builtin_key: null,
  web_url: 'http://127.0.0.1:18100',
  is_active: false, enabled: true, base_url: 'http://127.0.0.1:8080',
  workspace_id: 'ws-1', workspace_name: 'My Workspace', token_set: true,
  revision: 1, last_test_status: 'success', last_test_message: '连接成功：admin', last_tested_at: at(0, 8),
  ...overrides,
})

/** GET /multica/profiles 的返回（默认仅平台默认行 + 未配置 effective） */
const multicaProfilesResultFixture = (
  profiles: Array<Record<string, unknown>>,
  effective: Record<string, unknown>,
) => ({
  profiles,
  active_profile_id: profiles.find(profile => profile.is_active)?.id ?? null,
  default_profile_id: profiles.find(profile => profile.kind === 'platform_default')?.id ?? null,
  effective,
})

// 内置工具目录夹具：覆盖三个分类 + 一条条件不可用（web_search 平台未配后端）
const assistantToolsFixture = [
  {
    name: 'memory_search', description: '按相关性搜索跨会话记忆，返回最匹配的若干条（含 id）。',
    parameters: { type: 'object', properties: { query: { type: 'string', description: '检索词' } }, required: ['query'] },
    category: 'read_only', available: true, unavailable_reason: null, enabled: true,
  },
  {
    name: 'web_search', description: '搜索互联网，返回标题/链接/摘要列表。',
    parameters: { type: 'object', properties: { query: { type: 'string', description: '搜索词' } }, required: ['query'] },
    category: 'read_only', available: false, unavailable_reason: '平台未配置搜索后端', enabled: true,
  },
  {
    name: 'multica_create_task', description: '在 multica 创建任务并指派给指定智能体。',
    parameters: { type: 'object', properties: { title: { type: 'string', description: '任务标题' } }, required: ['title'] },
    category: 'confirmation_required', available: true, unavailable_reason: null, enabled: true,
  },
]

/** 登录态种子；theme 省略为平台默认浅色，传入 dark 时按主题 store 的持久化形状预置深色。 */
async function seedAuth(page: Page, role: 'admin' | 'editor' | 'viewer' | 'custom' = 'admin', menuPermissions?: string[], theme?: 'light' | 'dark') {
  await page.addInitScript((seed) => {
    localStorage.setItem('token', 'e2e-token')
    localStorage.setItem('auth-store', JSON.stringify({
      state: {
        token: 'e2e-token',
        user: { id: 'u-1', username: 'workbench-tester', role: seed.role, ...(seed.menuPermissions === undefined ? {} : { menu_permissions: seed.menuPermissions }) },
      },
      version: 0,
    }))
    if (seed.theme) localStorage.setItem('theme', JSON.stringify({ state: { theme: seed.theme }, version: 0 }))
  }, { role, menuPermissions, theme })
}

/** 聊天区域右键菜单：右键聊天空白处弹出五大功能入口（决策事项/项目管理/领域知识/能力拓展/会话纪要）。
    空会话态与消息滚动区两个互斥宿主共用 data-testid（同一时刻仅其一在 DOM）；
    点击点固定在宿主左上内边距的空白处，避开居中的消息气泡与空态输入框。 */
async function openChatActionsMenu(page: Page) {
  await page.getByTestId('super-assistant-chat-area').click({ button: 'right', position: { x: 12, y: 12 } })
  const menu = page.locator('[data-ctx-menu="super-assistant-chat"]')
  await expect(menu).toBeVisible()
  return menu
}

const mcpServerFixture = (
  id: string,
  overrides: Record<string, unknown> = {},
) => ({
  id,
  name: id,
  display_name: id,
  description: 'E2E MCP fixture',
  builtin_key: null,
  dev_project_id: null,
  transport: 'streamable_http',
  url: `http://weknora-app:8080/mcp/${id}`,
  header_names: ['Authorization'],
  command: null,
  args: [],
  env_names: [],
  enabled: true,
  require_confirmation: true,
  constrained: false,
  tool_manifest: [],
  last_test_status: null,
  last_test_message: null,
  last_tested_at: null,
  created_at: at(0, 9),
  updated_at: at(0, 9),
  ...overrides,
})

interface MockOptions {
  /** chat SSE 响应的延迟毫秒数：用于模拟「生成中」窗口期 */
  chatDelayMs?: number
  /** 消息通知列表启用游标分页（每页 2 条）：验证「加载更多」链路 */
  notificationsPagination?: boolean
  /** 全部消息置为已读：制造「无未读 + 站内有历史」场景（默认全部消息视图收纳历史、「全部已读」禁用） */
  notificationsAllRead?: boolean
  /** 完全无消息：制造中转站冷启动空态 */
  notificationsNone?: boolean
  /** GET /super-assistant/multica/config 的返回（默认未配置态；同时作为 profiles 的 effective） */
  multicaConfig?: Record<string, unknown>
  /** GET /super-assistant/multica/profiles 的 profile 目录（默认仅平台默认行）；POST 创建的行会 unshift 进该可变数组 */
  multicaProfiles?: Array<Record<string, unknown>>
  /** GET /super-assistant/multica/profiles 强制 500：断言 multica tab 内 API 失败可见（role=alert），不静默 */
  multicaProfilesGetError?: boolean
  /** 覆盖远程助手目录；传入空数组即空目录 */
  remoteAgents?: Array<Record<string, unknown>>
  /** GET /remote-agents 延迟，用于断言加载完成前不展示空态 CTA */
  remoteAgentsDelayMs?: number
  /** MCP Server 夹具；省略即空列表 */
  mcpServers?: Array<Record<string, unknown>>
  /** 覆盖 WeKnora 入口 web_url（默认公网 https 地址）；回环值用于验证同主机改写 */
  weknoraWebUrl?: string
  /** 覆盖 Kaneo 项目管理入口 web_url（默认公网 https 地址）；回环值用于验证保留 canonical origin（不改写） */
  kaneoWebUrl?: string
}

async function mockApis(page: Page, options: MockOptions = {}) {
  const patchBodies: string[] = []
  const chatBodies: string[] = []
  const deleteCalls: string[] = []
  const createCalls: string[] = []
  const fileUploads: string[] = []
  const fileDeletes: string[] = []
  const chatCalls: string[] = []
  const exportCalls: string[] = []
  const ticketCreates: string[] = []
  // 懒建会话（c-new-*）的消息落库：真实后端在 chat 事务里持久化 user/assistant 两条，
  // 流结束后前端会用服务端列表整体替换乐观行——mock 需同样保真，否则懒建路径的
  // 渲染收尾会被空列表抹掉（c-today 的落库由下方 chatDone 分支单独承载）。
  const chatPersisted = new Map<string, Array<Record<string, unknown>>>()
  const searchQueries: string[] = []
  const createdConvs: Array<Record<string, unknown>> = []
  const multicaProfileRows: Array<Record<string, unknown>> = options.multicaProfiles
    ? options.multicaProfiles.map(row => ({ ...row }))
    : [multicaDefaultProfileFixture()]
  const multicaProfileCreates: Array<Record<string, unknown>> = []
  const multicaProfilePatches: Array<Record<string, unknown>> = []
  const multicaProfileDeletes: string[] = []
  const multicaProfileActivates: string[] = []
  const multicaProfileTests: Array<Record<string, unknown>> = []
  const multicaProfileWorkspaceCalls: string[] = []
  const remoteAgentCreates: Array<Record<string, unknown>> = []
  const remoteInviteCreates: string[] = []
  const notifStatePatches: string[] = []
  const notifCreates: string[] = []
  const notifReadAllCalls: string[] = []
  const notifStatsDays: number[] = []
  const notifDeletes: string[] = []
  const notifKeyCreates: string[] = []
  const notifKeyRevokes: string[] = []
  const notifChannelCreates: string[] = []
  const notifSmtpPuts: string[] = []
  const notifSmtpTests: string[] = []
  const notifForwards: string[] = []
  const notifKeyTests: string[] = []
  const notifChannelUpdates: string[] = []
  const notifChannelTests: string[] = []
  const notifChannelDeletes: string[] = []
  // MCP 受约束登记：记录 PATCH 原文（断言只发 constrained 单字段）与测试调用
  const mcpPatches: Array<{ id: string; body: Record<string, unknown> }> = []
  const mcpTests: string[] = []
  const mcpServersState = (options.mcpServers ?? []).map(item => ({ ...item }))
  // 会话纪要：generate 调用按会话记录；summaryState 模拟每会话最新一份
  // （c-today 预置夹具，generate 后覆盖）；settings 为用户级全局配置（默认 null）
  const summaryGenerateCalls: string[] = []
  const summarySettingPuts: Array<{ model_config_id: string | null }> = []
  let summarySettingsState: { model_config_id: string | null; updated_at: string } | null = null
  const summaryState: Record<string, Record<string, unknown>> = {
    'c-today': { ...summaryFixture, conversation_id: 'c-today' },
  }
  // 会话夹具 per-test 克隆：PATCH 写回只落在本次 mock 的副本上（归档/改名
  // 持久化、2s 轮询不洗回，与真实后端一致）；模块级常量保持原样，用例间
  // 零污染——同 worker 顺序执行下直接改 conversationsFixture 会把改名/
  // 归档泄漏给后续用例的 aria-label 断言（retries=1 的全新 worker 掩盖它）
  const conversations = conversationsFixture.map(item => ({ ...item }))
  const notificationsState = options.notificationsNone
    ? []
    : notificationsFixture.map(item => ({
        ...item,
        // 可选变体：全部置为已读，只留星标/归档维度的差异（未读空态引导场景）
        ...(options.notificationsAllRead ? { isRead: true, readAt: item.readAt ?? at(0, 10) } : {}),
      }))
  if (options.notificationsPagination) {
    notificationsState.push(
      { id: 'n-4', eventId: null, sourceSystem: 'platform', sourceType: 'internal', title: '分页样例一', priority: 'normal', isRead: true, isStarred: false, isArchived: false, readAt: at(3, 8), starredAt: null, archivedAt: null, createdAt: at(3, 8), updatedAt: at(3, 8), bodyPreview: '第 4 条', attachmentCount: 0 },
      { id: 'n-5', eventId: null, sourceSystem: 'platform', sourceType: 'internal', title: '分页样例二', priority: 'normal', isRead: true, isStarred: false, isArchived: false, readAt: at(4, 8), starredAt: null, archivedAt: null, createdAt: at(4, 8), updatedAt: at(4, 8), bodyPreview: '第 5 条', attachmentCount: 0 },
    )
  }
  // 远程助手目录夹具：直连（带端点）+ 回连（在线，仅邀请函路径接入的形态）
  const remoteAgents: Array<Record<string, unknown>> = options.remoteAgents
    ? [...options.remoteAgents]
    : [
      { id: 'ra-direct', key: 'remote.kb', label: '客服知识库助手', description: '擅长客服问答', endpoint: 'https://kb.example.com/turn', token_set: true, enabled: true, timeout_seconds: 120, mode: 'direct', last_seen_at: null, last_turn_at: new Date(Date.now() - 3 * 3600 * 1000).toISOString() },
      { id: 'ra-pull', key: 'remote.lan-helper', label: '内网文档助手', description: '内网文档检索', endpoint: '', token_set: false, enabled: true, timeout_seconds: 60, mode: 'pull', last_seen_at: new Date().toISOString(), last_turn_at: null },
    ]
  const remoteInvites: Array<Record<string, unknown>> = []
  const scheduledTasks: Array<Record<string, unknown>> = [
    {
      id: 'st-daily', title: '每日站会纪要', instruction: '根据昨天的会话整理站会纪要。',
      target_kind: 'super_assistant', target_template_id: null, target_template_name: null,
      schedule_kind: 'daily', timezone: 'Asia/Shanghai', run_at: null, hour: 9, minute: 0, weekday: null,
      enabled: true, next_run_at: at(0, 9), last_dispatched_at: at(1, 9),
      last_run_id: 'sr-1', last_run_status: 'completed', last_run_at: at(1, 9),
      created_at: at(5, 9), updated_at: at(1, 9),
    },
    {
      id: 'st-tpl', title: '变更评审例会', instruction: '例行跑一遍代码变更评审流程。',
      target_kind: 'task_template', target_template_id: 'tpl-1', target_template_name: '代码变更评审',
      schedule_kind: 'weekly', timezone: 'Asia/Shanghai', run_at: null, hour: 10, minute: 30, weekday: 0,
      enabled: true, next_run_at: at(1, 10), last_dispatched_at: at(0, 10),
      last_run_id: 'sr-2', last_run_status: 'completed', last_run_at: at(0, 10),
      created_at: at(5, 10), updated_at: at(0, 10),
    },
  ]
  const scheduledRuns: Array<Record<string, unknown>> = [
    {
      id: 'sr-1', task_id: 'st-daily', conversation_id: 'c-today', instance_id: null,
      scheduled_for: at(1, 9),
      status: 'completed', error: null, result_summary: '昨日三项待办均已推进。',
      started_at: at(1, 9), finished_at: at(1, 9), created_at: at(1, 9),
    },
    {
      id: 'sr-2', task_id: 'st-tpl', conversation_id: null, instance_id: 'ins-1',
      scheduled_for: at(0, 10),
      status: 'completed', error: null,
      result_summary: '已按模板「代码变更评审」创建实例「变更评审例会 · 10-13 10:30」，进度与结果请在任务实例中查看',
      started_at: at(0, 10), finished_at: at(0, 10), created_at: at(0, 10),
    },
  ]
  const multicaTests: Array<Record<string, unknown>> = []
  const toolPatchCalls: Array<{ name: string; body: { enabled: boolean } }> = []
  const toolsState = assistantToolsFixture.map(item => ({ ...item }))
  let chatDone = false
  const filesByConv: Record<string, Array<Record<string, unknown>>> = {
    'c-today': [{
      id: 'f-1', filename: '需求清单.md', mimeType: 'text/markdown', size: 1204,
      extractedChars: 100, extractError: null, createdAt: at(0, 9),
    }],
  }
  // 知识图谱（WeKnora）：页面加载读取受信入口配置；记录请求次数供断言
  const weknoraCalls: string[] = []
  const weknoraFixture = {
    web_url: options.weknoraWebUrl ?? 'https://weknora.example.com:8443',
  }
  // 领域知识（WeKnora）一键免登录：点击时领取一次性跳转票据；记录请求供断言
  const weknoraEntryCalls: string[] = []
  // 项目管理（Kaneo）：同 WeKnora 模式读取入口配置；记录请求次数供断言
  const kaneoCalls: string[] = []
  const kaneoFixture = {
    web_url: options.kaneoWebUrl ?? 'https://kaneo.example.com:8445',
  }
  // 一键免登录：点击时领取一次性跳转票据；记录请求供断言
  const kaneoEntryCalls: string[] = []
  // Multica 平台默认 profile 的一键直达：同样领一次性票据；记录请求供断言
  const multicaEntryCalls: string[] = []
  await page.route('**/api/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (!path.startsWith('/api/')) return route.continue()

    if (path === '/api/v1/models') {
      return json(route, [{
        id: 'model-1', name: 'DeepSeek', config_type: 'llm', provider: 'deepseek',
        api_base: 'https://api.deepseek.com', has_api_key: true, enabled: true, is_default: true,
        last_test_status: 'success', last_tested_at: at(0, 8), last_test_message: 'ok',
        models: ['deepseek-v4-pro'], options: {}, created_by: 'admin',
        created_at: at(0, 8), updated_at: at(0, 8),
      }, {
        id: 'model-2', name: 'Qwen', config_type: 'llm', provider: 'qwen',
        api_base: 'https://dashscope.aliyuncs.com', has_api_key: true, enabled: true, is_default: false,
        last_test_status: 'success', last_tested_at: at(0, 8), last_test_message: 'ok',
        models: ['qwen-max'], options: {}, created_by: 'admin',
        created_at: at(0, 8), updated_at: at(0, 8),
      }, {
        // 后台管线配置：会话下拉不应出现
        id: 'model-3', name: 'MiniMax-后台抽取', config_type: 'llm', provider: 'minimax',
        api_base: 'https://api.minimax.io', has_api_key: true, enabled: true, is_default: false,
        last_test_status: 'success', last_tested_at: at(0, 8), last_test_message: 'ok',
        models: ['MiniMax-M3'], options: { usage_tags: ['super_assistant_palace'] }, created_by: 'admin',
        created_at: at(0, 8), updated_at: at(0, 8),
      }, {
        // 仅带 super_assistant 偏好标记的配置仍是可选对话模型
        id: 'model-4', name: 'GLM 对话专用', config_type: 'llm', provider: 'zhipu',
        api_base: 'https://open.bigmodel.cn', has_api_key: true, enabled: true, is_default: false,
        last_test_status: 'success', last_tested_at: at(0, 8), last_test_message: 'ok',
        models: ['glm-5'], options: { usage_tags: ['super_assistant'] }, created_by: 'admin',
        created_at: at(0, 8), updated_at: at(0, 8),
      }])
    }
    // 会话附件：list / upload / delete（仅按会话隔离）
    const filesMatch = path.match(/^\/api\/v2\/super-assistant\/conversations\/([^/]+)\/files(?:\/([^/]+))?$/)
    if (filesMatch) {
      const [, conversationId, artifactId] = filesMatch
      if (request.method() === 'GET' && !artifactId) return json(route, filesByConv[conversationId] || [])
      if (request.method() === 'POST' && !artifactId) {
        const filename = /filename="([^"]+)"/.exec(request.postData() || '')?.[1] || 'upload.bin'
        fileUploads.push(filename)
        const row = {
          id: `f-${fileUploads.length + 1}`, filename, mimeType: 'text/markdown', size: 64,
          extractedChars: 10, extractError: null, createdAt: at(0, 10),
        }
        filesByConv[conversationId] = [...(filesByConv[conversationId] || []), row]
        return json(route, row, 201)
      }
      if (request.method() === 'DELETE' && artifactId) {
        fileDeletes.push(artifactId)
        filesByConv[conversationId] = (filesByConv[conversationId] || []).filter(row => row.id !== artifactId)
        return route.fulfill({ status: 204 })
      }
    }
    // 知识图谱（WeKnora）：页面加载读受信入口配置，前端不接收 token/密码
    if (path === '/api/v2/super-assistant/weknora' && request.method() === 'GET') {
      weknoraCalls.push(request.url())
      return json(route, weknoraFixture)
    }
    // 领域知识（WeKnora）一键免登录：签发带一次性票据的 WeKnora origin 入口地址
    if (path === '/api/v2/super-assistant/weknora/entry' && request.method() === 'POST') {
      weknoraEntryCalls.push(request.url())
      return json(route, { redirect_url: `${weknoraFixture.web_url}/sso/entry?ticket=ticket-1.signature` })
    }
    // 项目管理（Kaneo）：页面加载读入口配置（供右键菜单跳转/重试判定）
    if (path === '/api/v2/super-assistant/kaneo' && request.method() === 'GET') {
      kaneoCalls.push(request.url())
      return json(route, kaneoFixture)
    }
    // 项目管理（Kaneo）一键免登录：签发带一次性票据的 Kaneo origin 入口地址
    if (path === '/api/v2/super-assistant/kaneo/entry' && request.method() === 'POST') {
      kaneoEntryCalls.push(request.url())
      return json(route, { redirect_url: `${kaneoFixture.web_url}/sso/entry?ticket=ticket-1.signature` })
    }
    // 会话流式对话：可控延迟的 SSE
    const chatMatch = path.match(/^\/api\/v2\/super-assistant\/conversations\/([^/]+)\/chat$/)
    if (chatMatch && request.method() === 'POST') {
      chatCalls.push(chatMatch[1])
      chatBodies.push(request.postData() || '')
      const convId = chatMatch[1]
      const chatBody = JSON.parse(request.postData() || '{}')
      const reply = '你好，我是超级助手'
      const fulfill = () => {
        chatDone = true
        if (convId !== 'c-today') {
          chatPersisted.set(convId, [
            { id: `m-${convId}-u`, conversation_id: convId, role: 'user', content: String(chatBody.message ?? ''), status: 'complete', steps: [], token_usage: {}, created_at: at(0, 12) },
            { id: `m-${convId}-a`, conversation_id: convId, role: 'assistant', content: reply, status: 'complete', steps: [], token_usage: {}, created_at: at(0, 12) },
          ])
        }
        return route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: sseBody(reply),
        })
      }
      if (options.chatDelayMs) {
        return new Promise(resolve => setTimeout(() => resolve(fulfill()), options.chatDelayMs))
      }
      return fulfill()
    }
    // —— 手动转发 + 入口测试（admin JWT）——
    const notifForwardMatch = path.match(/^\/api\/v2\/notifications\/([^/]+)\/forward$/)
    if (notifForwardMatch && request.method() === 'POST') {
      notifForwards.push(notifForwardMatch[1] + ':' + (request.postData() || ''))
      const body = JSON.parse(request.postData() || '{}')
      return json(route, (body.channelIds || []).map((id: string) => ({ channelId: id, ok: true, message: '已转发' })))
    }
    const notifKeyTestMatch = path.match(/^\/api\/v2\/notifications\/ingest-keys\/([^/]+)\/test$/)
    if (notifKeyTestMatch && request.method() === 'POST') {
      notifKeyTests.push(notifKeyTestMatch[1])
      return json(route, { ok: true, message: '测试消息已投递（来源 billing），出口即时投递：成功 1 条', messageId: 'n-lt' })
    }
    // —— 渠道模板与 SMTP（admin JWT）——
    if (path === '/api/v2/notifications/channel-templates') {
      return json(route, [
        { id: 'dingtalk', name: '钉钉机器人', description: '钉钉群', fields: [
          { key: 'token', label: 'access_token', hint: '钉钉群 → 设置 → 机器人', required: true, secret: true, placeholder: '' },
          { key: 'secret', label: '加签密钥（可选）', hint: '', required: false, secret: true, placeholder: '' },
        ] },
        { id: 'custom', name: '自定义 apprise（高级）', description: '裸 URL', fields: [
          { key: 'url', label: 'apprise URL', hint: '', required: true, secret: true, placeholder: '' },
        ] },
        { id: 'email', name: '邮件', description: '邮件', fields: [
          { key: 'recipients', label: '收件邮箱', hint: '多个逗号分隔', required: true, secret: false, placeholder: '' },
        ] },
      ])
    }
    if (path === '/api/v2/notifications/smtp') {
      if (request.method() === 'PUT') {
        notifSmtpPuts.push(request.postData() || '')
        return json(route, { host: 'smtp.test.com', port: 465, username: 'noreply@test.com', sender: '', useTls: true, configured: true, hasPassword: true })
      }
      return json(route, { host: '', port: 465, username: '', sender: '', useTls: true, configured: false, hasPassword: false })
    }
    if (path === '/api/v2/notifications/smtp/test') {
      notifSmtpTests.push(request.postData() || '')
      return json(route, { ok: true, message: '测试邮件已发送至 e2e@test.com' })
    }
    // —— 转发渠道管理（admin JWT）——
    if (path === '/api/v2/notifications/channels') {
      if (request.method() === 'POST') {
        notifChannelCreates.push(request.postData() || '')
        const body = JSON.parse(request.postData() || '{}')
        return json(route, {
          id: 'ch-2', name: String(body.name ?? ''), urlMasked: 'dingtalk://…demo',
          template: String(body.template ?? 'custom'), templateName: '钉钉机器人',
          display: 'toke…demo', fields: [],
          enabled: true, note: body.note ?? null, lastStatus: null, lastError: '',
          lastSentAt: null, createdAt: at(0, 10), updatedAt: at(0, 10),
        }, 201)
      }
      return json(route, [
        { id: 'ch-1', name: '钉钉运维群', urlMasked: 'dingtalk://…abcd',
          template: 'dingtalk', templateName: '钉钉机器人',
          display: 'toke…abcd · SEC…wxyz',
          fields: [
            { key: 'token', label: 'access_token', hint: '', required: true, secret: true, placeholder: '', value: 'toke…abcd' },
            { key: 'secret', label: '加签密钥（可选）', hint: '', required: false, secret: true, placeholder: '', value: 'SEC…wxyz' },
          ],
          enabled: true, note: '值班告警', lastStatus: 'sent', lastError: '', lastSentAt: at(0, 9),
          createdAt: at(1, 8), updatedAt: at(0, 9) },
        { id: 'ch-2', name: '双端收件邮箱', urlMasked: 'mailtos://…2925.com',
          template: 'email', templateName: '邮件',
          display: 'ops@example.com',
          fields: [
            { key: 'recipients', label: '收件邮箱', hint: '', required: true, secret: false, placeholder: '', value: 'ops@example.com' },
          ],
          enabled: true, note: null, lastStatus: null, lastError: '', lastSentAt: null,
          createdAt: at(1, 8), updatedAt: at(1, 8) },
      ])
    }
    const notifChannelTestMatch = path.match(/^\/api\/v2\/notifications\/channels\/([^/]+)\/test$/)
    if (notifChannelTestMatch && request.method() === 'POST') {
      notifChannelTests.push(notifChannelTestMatch[1])
      return json(route, { ok: true, message: '测试消息已发送' })
    }
    const notifChannelMatch = path.match(/^\/api\/v2\/notifications\/channels\/([^/]+)$/)
    if (notifChannelMatch) {
      if (request.method() === 'PATCH') {
        notifChannelUpdates.push(request.postData() || '')
        return json(route, {
          id: notifChannelMatch[1], name: '钉钉运维群', urlMasked: 'dingtalk://…abcd',
          enabled: !JSON.parse(request.postData() || '{}').enabled === false
            ? Boolean(JSON.parse(request.postData() || '{}').enabled)
            : false,
          note: '值班告警', lastStatus: 'sent', lastError: '', lastSentAt: at(0, 9),
          createdAt: at(1, 8), updatedAt: at(0, 10),
        })
      }
      if (request.method() === 'DELETE') {
        notifChannelDeletes.push(notifChannelMatch[1])
        return json(route, { deleted: notifChannelMatch[1] })
      }
    }
    // —— 对外投递密钥管理（admin JWT）——
    if (path === '/api/v2/notifications/ingest-keys') {
      if (request.method() === 'POST') {
        notifKeyCreates.push(request.postData() || '')
        const body = JSON.parse(request.postData() || '{}')
        return json(route, {
          id: 'nk-2', name: String(body.name ?? ''), keyPrefix: 'ob_notif_e2e',
          enabled: true, allowedSourceSystem: body.allowedSourceSystem ?? null,
          createdAt: at(0, 10), lastUsedAt: null, revokedAt: null,
          plaintextKey: 'ob_notif_e2e_demo_plaintext_secret',
        }, 201)
      }
      return json(route, [
        { id: 'nk-1', name: 'billing', keyPrefix: 'ob_notif_abc123', enabled: true,
          allowedSourceSystem: null, createdAt: at(1, 8), lastUsedAt: at(0, 9), revokedAt: null },
        { id: 'nk-0', name: 'legacy-portal', keyPrefix: 'ob_notif_old', enabled: false,
          allowedSourceSystem: null, createdAt: at(3, 8), lastUsedAt: at(2, 8), revokedAt: at(2, 9) },
      ])
    }
    const notifKeyMatch = path.match(/^\/api\/v2\/notifications\/ingest-keys\/([^/]+)$/)
    if (notifKeyMatch && request.method() === 'DELETE') {
      notifKeyRevokes.push(notifKeyMatch[1])
      return json(route, { id: notifKeyMatch[1], revoked: true })
    }
    // —— 消息通知（管理员消息总线；静态路由先于 /{id} 动态段）——
    if (path === '/api/v2/notifications/summary') {
      return json(route, {
        unreadCount: notificationsState.filter(item => !item.isRead && !item.isArchived).length,
        starredCount: notificationsState.filter(item => item.isStarred && !item.isArchived).length,
        archivedCount: notificationsState.filter(item => item.isArchived).length,
        // totalCount = 真全量（= 全部消息未归档 + 已归档，对账锚点）
        totalCount: notificationsState.length,
      })
    }
    if (path === '/api/v2/notifications/stats') {
      const days = Number(new URL(request.url()).searchParams.get('days') || 30)
      notifStatsDays.push(days)
      // 与真实 API 同序：升序补零，今天在末位
      const trend = Array.from({ length: days }, (_, i) => ({
        date: `2026-09-${String(30 - days + 1 + i).padStart(2, '0')}`,
        count: i === days - 1 ? 1 : i === days - 2 ? 2 : 0,
      }))
      return json(route, {
        overview: { totalCount: 5, unreadCount: 2, todayInbound: 1, forwardSuccessRate: 0.8 },
        trend,
        sources: [
          { source: 'platform', count: 3 },
          { source: 'warehouse', count: 1 },
          { source: 'billing', count: 1 },
        ],
        channels: [
          { channelId: 'ch-1', name: '钉钉运维群', sent: 4, failed: 1, pending: 0 },
          { channelId: 'ch-2', name: '双端收件邮箱', sent: 2, failed: 0, pending: 1 },
        ],
      })
    }
    if (path === '/api/v2/notifications/read-all' && request.method() === 'POST') {
      notifReadAllCalls.push('read-all')
      let updated = 0
      for (const item of notificationsState) {
        if (!item.isRead) { item.isRead = true; item.readAt = at(0, 10); updated += 1 }
      }
      return json(route, { updated })
    }
    if (path === '/api/v2/notifications' && request.method() === 'GET') {
      const searchParams = new URL(request.url()).searchParams
      const tab = searchParams.get('tab') ?? 'all'
      let items = notificationsState.filter(item => {
        if (tab === 'unread') return !item.isRead && !item.isArchived
        if (tab === 'starred') return item.isStarred && !item.isArchived
        if (tab === 'archived') return item.isArchived
        return !item.isArchived // all = 未归档收件箱（与已归档互补）
      })
      let nextCursor: string | null = null
      if (options.notificationsPagination) {
        // 数值游标按 2 条/页翻到底（作用于 tab 过滤后的条数；all 视图=未归档）
        const cursor = searchParams.get('cursor')
        const start = cursor ? Number(cursor) : 0
        nextCursor = start + 2 < items.length ? String(start + 2) : null
        items = items.slice(start, start + 2)
      }
      return json(route, { items, nextCursor, hasMore: nextCursor !== null })
    }
    if (path === '/api/v2/notifications' && request.method() === 'POST') {
      notifCreates.push(request.postData() || '')
      const body = JSON.parse(request.postData() || '{}')
      const created: NotificationFixtureRow = {
        id: 'n-new', eventId: null, sourceSystem: 'platform', sourceType: 'manual',
        title: String(body.title ?? '巡检通知'), priority: String(body.priority ?? 'normal'),
        isRead: true, isStarred: false, isArchived: false,
        readAt: at(0, 10), starredAt: null, archivedAt: null,
        createdAt: at(0, 10), updatedAt: at(0, 10), bodyPreview: '', attachmentCount: 0,
      }
      notificationsState.unshift(created)
      return json(route, { ...created, body: notificationDetailBodies['n-new'] ?? '', attachments: [] }, 201)
    }
    const notificationMatch = path.match(/^\/api\/v2\/notifications\/([^/]+)$/)
    if (notificationMatch && !['summary', 'read-all'].includes(notificationMatch[1])) {
      const id = notificationMatch[1]
      const source = notificationsState.find(item => item.id === id)
        ?? { id, eventId: null, sourceSystem: 'platform', sourceType: 'manual', title: '巡检通知', priority: 'normal', isRead: false, isStarred: false, isArchived: false, readAt: null, starredAt: null, archivedAt: null, createdAt: at(0, 10), updatedAt: at(0, 10), bodyPreview: '', attachmentCount: 0 }
      if (request.method() === 'GET') {
        // 服务端语义：查看详情即自动标为已读
        source.isRead = true
        source.readAt = at(0, 10)
        return json(route, { ...source, body: notificationDetailBodies[id] ?? '', attachments: notificationDetailAttachments[id] ?? [] })
      }
      if (request.method() === 'PATCH') {
        notifStatePatches.push(request.postData() || '')
        const patchBody = JSON.parse(request.postData() || '{}')
        Object.assign(source, patchBody)
        return json(route, { ...source, body: notificationDetailBodies[id] ?? '', attachments: notificationDetailAttachments[id] ?? [] })
      }
      if (request.method() === 'DELETE') {
        notifDeletes.push(id)
        const index = notificationsState.findIndex(item => item.id === id)
        if (index >= 0) notificationsState.splice(index, 1)
        return json(route, { deleted: id })
      }
    }
    if (path.startsWith('/api/v2/super-assistant/conversations/') && request.method() === 'PATCH') {
      const id = path.split('/')[5]
      const body = JSON.parse(request.postData() || '{}')
      patchBodies.push(request.postData() || '')
      const source = conversations.find(item => item.id === id)
      // 写回本用例副本：归档/改名持久化，2s 轮询不再洗回（与真实后端语义一致）
      if (source) Object.assign(source, body)
      return json(route, { ...source, ...body })
    }
    const conversationMatch = path.match(/^\/api\/v2\/super-assistant\/conversations\/([^/]+)$/)
    if (conversationMatch && request.method() === 'DELETE') {
      deleteCalls.push(conversationMatch[1])
      return route.fulfill({ status: 204 })
    }
    if (path === '/api/v2/super-assistant/conversations') {
      if (request.method() === 'POST') {
        createCalls.push(request.postData() || '')
        // 与真实后端一致：create 持久化并回显请求携带的 model_config_id
        //（未落地新会话视图选定的待生效模型由此生效）
        const row = {
          id: `c-new-${createCalls.length}`, title: '新会话',
          model_config_id: JSON.parse(request.postData() || '{}').model_config_id ?? 'model-1',
          status: 'active', created_at: at(0, 12), updated_at: at(0, 12),
        }
        createdConvs.unshift(row)
        return json(route, row, 201)
      }
      return json(route, [...createdConvs, ...conversations])
    }
    if (/^\/api\/v2\/super-assistant\/conversations\/[^/]+\/messages$/.test(path)) {
      const id = path.split('/')[5]
      if (id === 'c-today' && chatDone) {
        return json(route, [
          { id: 'm-1', conversation_id: 'c-today', role: 'user', content: '你好', status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9) },
          { id: 'm-2', conversation_id: 'c-today', role: 'assistant', content: '你好，我是超级助手', status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9) },
        ])
      }
      // c-earlier 是「有消息的历史会话」：新建会话去重、底部输入框等场景以此为夹具
      if (id === 'c-earlier') {
        return json(route, [
          { id: 'm-e1', conversation_id: 'c-earlier', role: 'user', content: '上周的问题', status: 'complete', steps: [], token_usage: {}, created_at: at(5, 10) },
          { id: 'm-e2', conversation_id: 'c-earlier', role: 'assistant', content: '上周的答复', status: 'complete', steps: [], token_usage: {}, created_at: at(5, 10) },
        ])
      }
      // 懒建会话的消息在 chat 完成后随 chatPersisted 落库可见，流式期间仍返回空列表
      const persisted = chatPersisted.get(id)
      if (persisted) return json(route, persisted)
      return json(route, [])
    }
    // 会话审计导出：完整审计 JSON（与后端 export_conversation 同构，含会话审计字段）
    const exportMatch = path.match(/^\/api\/v2\/super-assistant\/conversations\/([^/]+)\/export$/)
    if (exportMatch && request.method() === 'GET') {
      exportCalls.push(exportMatch[1])
      const source = conversations.find(item => item.id === exportMatch[1])
      return json(route, {
        format: 'openontology.super-assistant.conversation',
        version: 1,
        exportedAt: at(0, 10),
        conversation: {
          ...(source ?? {}),
          browser_source_id: null,
          summary: null,
          summary_message_count: 0,
          messageCount: 2,
          messages: [
            { id: 'm-x1', conversation_id: exportMatch[1], role: 'user', content: '统计一下订单量', status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9) },
            { id: 'm-x2', conversation_id: exportMatch[1], role: 'assistant', content: '本月订单量 1200', status: 'complete', steps: [{ tool: 'query', arguments: {}, summary: '查库' }], token_usage: { inputTokens: 30, outputTokens: 12 }, created_at: at(0, 9) },
          ],
        },
        summary: { messageCount: 2, toolStepCount: 1, totalTokens: 42 },
      })
    }
    // 工单提交（会话右键「反馈问题」复用全站工单弹窗）；
    // 形状与后端 ticket_out 对齐（camelCase、无 submitter 对象）
    if (path === '/api/v2/tickets' && request.method() === 'POST') {
      ticketCreates.push(request.postData() || '')
      const body = JSON.parse(request.postData() || '{}')
      return json(route, {
        id: 'tk-e2e-1', ticketNo: 'OB-20261011-0001', title: body.title ?? '',
        category: body.category ?? 'other', content: body.content ?? '',
        status: 'pending', pageUrl: body.page_url ?? null,
        submitterId: 'u-1', submitterName: 'workbench-tester',
        attachmentCount: 0, progressLogs: [],
        createdAt: at(0, 10), updatedAt: at(0, 10),
      }, 201)
    }
    // 远程助手：列表/新增（邀请接入的助手在真实后端经公开兑换端点落库，
    // mock 里直接由列表夹具承载；手动配置走 POST）
    if (path === '/api/v2/super-assistant/remote-agents') {
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>
        remoteAgentCreates.push(body)
        const created = {
          id: `ra-${remoteAgents.length + 1}`, key: body.key || 'remote.auto',
          label: body.label, description: body.description || '', endpoint: body.endpoint || '',
          token_set: !!body.token, enabled: body.enabled !== false,
          timeout_seconds: body.timeout_seconds || 120, mode: 'direct',
          last_seen_at: null, last_turn_at: null,
        }
        remoteAgents.push(created)
        return json(route, created)
      }
      if (options.remoteAgentsDelayMs) {
        return new Promise(resolve => setTimeout(() => resolve(json(route, remoteAgents)), options.remoteAgentsDelayMs))
      }
      return json(route, remoteAgents)
    }
    if (path === '/api/v2/super-assistant/remote-agents/ra-direct/test') {
      return json(route, { ok: true, message: 'pong' })
    }
    if (path === '/api/v2/super-assistant/remote-agent-invites') {
      if (request.method() === 'POST') {
        remoteInvites.push({
          id: `inv-${remoteInvites.length + 1}`, status: 'pending',
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
          redeemed_agent_key: null, redeemed_agent_label: null,
        })
        remoteInviteCreates.push('created')
        return json(route, { ...remoteInvites[remoteInvites.length - 1], prompt_text: remoteInvitePromptFixture })
      }
      return json(route, remoteInvites)
    }
    if (path.startsWith('/api/v2/super-assistant/remote-agent-invites/') && path.endsWith('/prompt')) {
      return route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: remoteInvitePromptFixture })
    }
    if (path.startsWith('/api/v2/super-assistant/remote-agent-invites/') && request.method() === 'DELETE') {
      const target = remoteInvites.find(invite => path.endsWith(`/${invite.id}`))
      if (target) (target as Record<string, unknown>).status = 'revoked'
      return route.fulfill({ status: 204, body: '' })
    }
    if (path === '/api/v2/super-assistant/skills') return json(route, [])
    if (path === '/api/v2/super-assistant/mcp-servers') return json(route, mcpServersState)
    const mcpServerMatch = path.match(/^\/api\/v2\/super-assistant\/mcp-servers\/([^/]+)$/)
    if (mcpServerMatch && request.method() === 'PATCH') {
      const id = mcpServerMatch[1]
      const body = request.postDataJSON() as Record<string, unknown>
      mcpPatches.push({ id, body })
      const source = mcpServersState.find(item => item.id === id)
      if (source) {
        Object.assign(source, body)
        // 与后端一致：连接/凭据变更会清空工具清单并撤销受约束登记
        if ('url' in body || 'headers' in body || 'env' in body || 'transport' in body) {
          source.tool_manifest = []
          source.last_test_status = null
          source.constrained = false
        }
      }
      return json(route, source)
    }
    const mcpTestMatch = path.match(/^\/api\/v2\/super-assistant\/mcp-servers\/([^/]+)\/test$/)
    if (mcpTestMatch && request.method() === 'POST') {
      const id = mcpTestMatch[1]
      mcpTests.push(id)
      const source = mcpServersState.find(item => item.id === id)
      const tools = [{ name: 'search_knowledge', description: '检索知识库', input_schema: { type: 'object' } }]
      if (source) {
        source.last_test_status = 'success'
        source.last_test_message = '连接成功，发现 1 个工具'
        source.tool_manifest = tools
      }
      return json(route, { ok: true, message: '连接成功，发现 1 个工具', tools })
    }
    // 内置工具目录与启停（PATCH 后按提交值刷新目录，驱动开关/徽章回显）
    if (path === '/api/v2/super-assistant/tools') return json(route, toolsState)
    const toolMatch = path.match(/^\/api\/v2\/super-assistant\/tools\/([^/]+)$/)
    if (toolMatch && request.method() === 'PATCH') {
      const name = decodeURIComponent(toolMatch[1])
      const body = request.postDataJSON() as { enabled: boolean }
      toolPatchCalls.push({ name, body })
      const target = toolsState.find(item => item.name === name)
      if (!target) return route.fulfill({ status: 404, body: '{"detail":"未知内置工具"}' })
      target.enabled = body.enabled
      return json(route, target)
    }
    // multica 旧单配置契约保留：页面级 /multica: 命令门控仍 GET /multica/config
    // （写入已迁至 /multica/profiles；新建 profile 的测试连接走旧 /multica/test）
    // Multica 平台默认 profile 一键直达：签发带一次性票据的 Multica origin 入口地址
    if (path === '/api/v2/super-assistant/multica/entry' && request.method() === 'POST') {
      multicaEntryCalls.push(request.url())
      return json(route, {
        redirect_url: 'https://multica.example.com:8446/sso/entry?ticket=ticket-1.signature',
      })
    }
    if (path === '/api/v2/super-assistant/multica/config') {
      return json(route, options.multicaConfig ?? multicaUnconfiguredFixture)
    }
    if (path === '/api/v2/super-assistant/multica/test') {
      multicaTests.push(request.postDataJSON() as Record<string, unknown>)
      return json(route, {
        ok: true,
        message: '连接成功：admin，可见 2 个工作区',
        account_name: 'admin',
        workspaces: multicaWorkspacesFixture,
      })
    }
    // multica 多 profile 目录：列表/创建（行目录可变，创建后 unshift 供后续 GET 断言）
    if (path === '/api/v2/super-assistant/multica/profiles') {
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>
        multicaProfileCreates.push(body)
        // 契约对齐：token 加密存储、永不回显——行目录与响应体不得携带 token 明文
        const { token: submittedToken, ...persisted } = body
        const created = {
          id: `mp-custom-${multicaProfileCreates.length}`,
          kind: 'custom',
          builtin_key: null,
          // web_url 是浏览器入口，custom 与 platform_default 都可携带
          web_url: (body.web_url as string) || null,
          is_active: false,
          revision: 1,
          token_set: Boolean(submittedToken),
          workspace_name: (body.workspace_name as string) || '',
          last_test_status: null,
          last_test_message: null,
          last_tested_at: null,
          ...persisted,
        }
        multicaProfileRows.unshift(created)
        return json(route, created, 201)
      }
      if (options.multicaProfilesGetError) {
        // 错误体不走 {data} 成功信封：真实 FastAPI 错误是裸 {detail}，
        // apiClient 的 handleApiError/前端 errorText 均按顶层 detail 提取
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'multica 配置目录暂时不可用' }),
        })
      }
      return json(route, multicaProfilesResultFixture(multicaProfileRows, options.multicaConfig ?? multicaUnconfiguredFixture))
    }
    const multicaProfileMatch = path.match(/^\/api\/v2\/super-assistant\/multica\/profiles\/([^/]+)(?:\/(activate|test|workspaces))?$/)
    if (multicaProfileMatch) {
      const [, profileId, profileAction] = multicaProfileMatch
      const profileRow = multicaProfileRows.find(row => row.id === profileId)
      if (profileAction === 'activate' && request.method() === 'POST') {
        multicaProfileActivates.push(profileId)
        multicaProfileRows.forEach(row => { row.is_active = row.id === profileId })
        return json(route, profileRow ?? null)
      }
      if (profileAction === 'test' && request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>
        multicaProfileTests.push({ id: profileId, ...body })
        if (profileRow) {
          profileRow.last_test_status = 'success'
          profileRow.last_test_message = '连接成功：admin'
          profileRow.last_tested_at = at(0, 12)
          if (body.token) profileRow.token_set = true
        }
        return json(route, {
          ok: true,
          message: '连接成功：admin，可见 2 个工作区',
          account_name: 'admin',
          workspaces: multicaWorkspacesFixture,
        })
      }
      if (profileAction === 'workspaces') {
        multicaProfileWorkspaceCalls.push(request.url())
        return json(route, { workspaces: multicaWorkspacesFixture })
      }
      if (!profileRow) return json(route, { detail: 'Multica 配置不存在' }, 404)
      if (request.method() === 'PATCH') {
        const body = request.postDataJSON() as Record<string, unknown>
        multicaProfilePatches.push(body)
        // 同 POST：token 只换算 token_set 标志，明文不进行目录/响应体
        const { token: rotatedToken, ...persisted } = body
        if (rotatedToken) profileRow.token_set = true
        return json(route, Object.assign(profileRow, persisted))
      }
      if (request.method() === 'DELETE') {
        const index = multicaProfileRows.findIndex(row => row.id === profileId)
        if (index >= 0) multicaProfileRows.splice(index, 1)
        multicaProfileDeletes.push(profileId)
        return route.fulfill({ status: 204 })
      }
      return json(route, profileRow)
    }
    // 全局搜索：会话标题 + 消息内容（查询词含「需求」时命中 c-today 的标题与一条消息）
    if (path === '/api/v2/super-assistant/search/conversations') {
      const q = new URL(request.url()).searchParams.get('q') || ''
      searchQueries.push(q)
      return json(route, {
        query: q,
        conversations: q.includes('需求') ? [{
          id: 'c-today', title: '今日需求梳理', status: 'active', updatedAt: at(0, 9),
          titleMatched: true,
          messageHits: [{
            messageId: 'm-1', role: 'user',
            snippet: '……这是需求梳理的上下文片段……', createdAt: at(0, 9),
          }],
        }] : [],
      })
    }
    if (path === '/api/v2/super-assistant/scheduled-tasks') {
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>
        const targetKind = body.target_kind ?? 'super_assistant'
        const targetTemplateId = (body.target_template_id ?? null) as string | null
        const created = {
          id: `st-${Date.now()}`,
          title: body.title || String(body.instruction || '定时任务').slice(0, 40),
          instruction: body.instruction,
          target_kind: targetKind,
          target_template_id: targetTemplateId,
          target_template_name: targetTemplateId
            ? tiTemplatesFixture.find(item => item.id === targetTemplateId)?.name ?? null
            : null,
          schedule_kind: body.schedule_kind,
          timezone: 'Asia/Shanghai',
          run_at: body.run_at || null,
          hour: body.hour ?? null,
          minute: body.minute ?? null,
          weekday: body.weekday ?? null,
          enabled: body.enabled !== false,
          next_run_at: body.run_at || at(0, 10),
          last_dispatched_at: null,
          last_run_id: null,
          last_run_status: null,
          last_run_at: null,
          created_at: at(0, 10),
          updated_at: at(0, 10),
        }
        scheduledTasks.unshift(created)
        return json(route, created, 201)
      }
      return json(route, scheduledTasks)
    }
    const scheduledRunMatch = path.match(/^\/api\/v2\/super-assistant\/scheduled-tasks\/([^/]+)\/runs(?:\/([^/]+))?$/)
    if (scheduledRunMatch) {
      const taskId = scheduledRunMatch[1]
      const runId = scheduledRunMatch[2]
      const taskRuns = scheduledRuns.filter(item => item.task_id === taskId)
      if (runId) {
        const row = taskRuns.find(item => item.id === runId)
        return row ? json(route, row) : json(route, { detail: '执行记录不存在' }, 404)
      }
      return json(route, taskRuns)
    }
    const scheduledTaskMatch = path.match(/^\/api\/v2\/super-assistant\/scheduled-tasks\/([^/]+)$/)
    if (scheduledTaskMatch) {
      const row = scheduledTasks.find(item => item.id === scheduledTaskMatch[1])
      if (!row) return json(route, { detail: '定时任务不存在' }, 404)
      if (request.method() === 'DELETE') {
        const index = scheduledTasks.findIndex(item => item.id === row.id)
        if (index >= 0) scheduledTasks.splice(index, 1)
        return route.fulfill({ status: 204 })
      }
      if (request.method() === 'PATCH') {
        Object.assign(row, request.postDataJSON())
        return json(route, row)
      }
      return json(route, row)
    }
    // 会话纪要：GET 每会话最新一份；generate 记录调用并写入 summaryState；
    // settings 用户级全局配置（PUT 保存后 GET 回读）
    const summaryMatch = path.match(/^\/api\/v2\/super-assistant\/conversations\/([^/]+)\/summary$/)
    if (summaryMatch && request.method() === 'GET') {
      return json(route, summaryState[summaryMatch[1]] ?? null)
    }
    const summaryGenerateMatch = path.match(/^\/api\/v2\/super-assistant\/conversations\/([^/]+)\/summary\/generate$/)
    if (summaryGenerateMatch && request.method() === 'POST') {
      const conversationId = summaryGenerateMatch[1]
      summaryGenerateCalls.push(conversationId)
      const row = { ...summaryFixture, conversation_id: conversationId, generated_at: at(0, 10) }
      summaryState[conversationId] = row
      return json(route, row)
    }
    if (path === '/api/v2/super-assistant/summary/settings') {
      if (request.method() === 'PUT') {
        const body = request.postDataJSON() as { model_config_id: string | null }
        summarySettingPuts.push(body)
        summarySettingsState = { model_config_id: body.model_config_id ?? null, updated_at: at(0, 10) }
      }
      return json(route, summarySettingsState ?? { model_config_id: null, updated_at: null })
    }
    if (path === '/api/v2/super-assistant/autoloop/decision-items/summary') {
      return json(route, { openCount: 0, pendingDispatchCount: 0, sendingCount: 0, unknownCount: 0, failedCount: 0, unfinishedTotal: 0 })
    }
    // 研判策略（助手研判区）：真实前缀 /api/v2/super-assistant/autoloop/routing-policy，
    // 默认平台默认 v0；需要可变状态或故障注入的用例改用下方 mockAutoLoop。
    if (path === '/api/v2/super-assistant/autoloop/routing-policy' && request.method() === 'GET') return json(route, platformPolicyFixture)
    if (path === '/api/v2/super-assistant/autoloop/routing-policy/preview' && request.method() === 'POST') {
      return json(route, { action: 'ignore', reason: '常规结果回报，无需人工介入。', modelConfigId: 'model-1', routingPromptVersion: 0, isDraft: true })
    }
    if (path === '/api/v2/super-assistant/autoloop/rules') return json(route, [])
    if (['/api/v2/super-assistant/autoloop/events', '/api/v2/super-assistant/autoloop/event-traces', '/api/v2/super-assistant/autoloop/decision-items'].includes(path)) {
      return json(route, { items: [], nextCursor: null, hasMore: false })
    }
    if (path === '/api/v2/super-assistant/autoloop/routing-stats') {
      return json(route, { days: 7, since: at(7, 0), until: at(0, 0), received: 0, matched: 0, unmatched: 0, pendingRoute: 0, outcomes: {}, rules: [] })
    }
    if (path === '/api/v2/inbox/summary') {
      return json(route, { openAlertCount: 0, actionableCount: 0, unreadCount: 0, resolvedCount: 0 })
    }
    if (path === '/api/v1/overview/stats') {
      return json(route, {
        ontology_count: 1, entity_count: 2, relation_count: 3, logic_count: 4, action_count: 5,
        rule_hits: 6, recent_ontologies: [], domain_counts: {}, status_counts: {},
      })
    }
    return json(route, [])
  })
  return {
    patchBodies,
    chatBodies,
    deleteCalls,
    createCalls,
    fileUploads,
    fileDeletes,
    chatCalls,
    exportCalls,
    summaryGenerateCalls,
    summarySettingPuts,
    ticketCreates,
    searchQueries,
    multicaTests,
    multicaProfileCreates,
    multicaProfilePatches,
    multicaProfileDeletes,
    multicaProfileActivates,
    multicaProfileTests,
    multicaProfileWorkspaceCalls,
    remoteAgentCreates,
    remoteInviteCreates,
    notifStatePatches,
    notifCreates,
    notifReadAllCalls,
    notifStatsDays,
    notifDeletes,
    notifKeyCreates,
    notifKeyRevokes,
    notifChannelCreates,
    notifSmtpPuts,
    notifSmtpTests,
    notifForwards,
    notifKeyTests,
    notifChannelUpdates,
    notifChannelTests,
    notifChannelDeletes,
    toolPatchCalls,
    weknoraCalls,
    weknoraEntryCalls,
    kaneoCalls,
    kaneoEntryCalls,
    multicaEntryCalls,
    mcpPatches,
    mcpTests,
    isChatDone: () => chatDone,
  }
}

test('工作台骨架：功能入口齐备，近期会话单列表，归档折叠', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  await expect(page.getByRole('button', { name: '新建会话' })).toBeVisible()
  await expect(page.getByRole('button', { name: /全局搜索/ })).toBeVisible()
  // 消息通知可点击；任务实例、能力拓展与定时任务入口已移出工作台功能区（2026-11 确认）：
  // 任务实例弹窗保留「定时任务 → 查看实例」触发链，五大功能入口迁入聊天区域右键菜单，
  // 定时任务入口迁至头部图标行（能力地图左侧）
  const notificationsEntry = page.getByRole('button', { name: /消息通知/ })
  await expect(notificationsEntry).toBeVisible()
  await expect(notificationsEntry).toBeEnabled()
  await expect(notificationsEntry).toContainText('2')
  // 定时任务入口自侧栏迁至头部图标行：按钮仍在页面（头部），侧栏功能项不再渲染
  await expect(page.getByRole('button', { name: '定时任务' })).toBeVisible()
  const workbenchNav = page.locator('nav[aria-label="工作台功能"]')
  await expect(workbenchNav.getByRole('button', { name: '任务实例', exact: true })).toHaveCount(0)
  await expect(workbenchNav.getByRole('button', { name: '能力拓展', exact: true })).toHaveCount(0)
  await expect(workbenchNav.getByRole('button', { name: '定时任务', exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: '本体治理' })).toBeVisible()
  // 五大功能入口已迁入聊天区域右键菜单：头部不再保留对应按钮/链接
  await expect(page.getByRole('button', { name: '能力拓展' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /退出登录/ })).toBeVisible()
  await expect(page.getByRole('link', { name: '知识库（WeKnora）' })).toHaveCount(0)
  await expect(page.locator('[data-workbench-palace]')).toHaveCount(0)

  // 功能项顺序契约：规则路由紧邻消息通知（定时任务已迁至头部图标行）。
  const navEntries = page.locator('nav[aria-label="工作台功能"] > *')
  // 任务中心（只读 Multica 看板）位于规则路由与本体治理之间，且是唯一入口
  const expectedOrder = ['全局搜索', '消息通知', '规则路由', '任务中心', '本体治理']
  await expect(navEntries).toHaveCount(expectedOrder.length)
  for (let index = 0; index < expectedOrder.length; index += 1) {
    await expect(navEntries.nth(index)).toContainText(expectedOrder[index])
  }
  await expect(workbenchNav.getByRole('button', { name: '任务中心', exact: true })).toHaveCount(1)

  // 近期会话合并为单列表（不再有今日/昨日/历史分组标签）
  await expect(page.locator('[data-workbench-group="recent"] [data-workbench-conversation="c-today"]')).toHaveCount(1)
  await expect(page.locator('[data-workbench-group="recent"] [data-workbench-conversation="c-yesterday"]')).toHaveCount(1)
  await expect(page.locator('[data-workbench-group="recent"] [data-workbench-conversation="c-earlier"]')).toHaveCount(1)
  await expect(page.locator('[data-slot="sidebar-group-label"]')).toHaveCount(0)
  // 归档区默认折叠：标题不再带计数，条目不可见
  await expect(page.getByRole('button', { name: '归档会话', exact: true })).toBeVisible()
  await expect(page.locator('[data-workbench-group="archived"] [data-workbench-conversation="c-archived"]')).toHaveCount(0)

  // 聊天区就绪（输入框占位符来自模型加载成功分支）
  await expect(page.getByTestId('super-assistant-composer')).toBeVisible()
})

test('规则路由：侧栏入口默认停在事件流水区，路由规则区可达，头部五按钮已迁入聊天右键菜单', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  await expect(page.getByRole('button', { name: '事件路由', exact: true })).toHaveCount(0)
  // 头部五颗功能按钮（决策事项/会话纪要/项目管理/领域知识/能力拓展）已迁入
  // 聊天区域右键菜单，头部不再保留
  await expect(page.getByRole('button', { name: /决策事项，\d+ 项未完成/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '查看会话纪要' })).toHaveCount(0)
  await page.getByRole('button', { name: '规则路由', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: '规则路由', exact: true })).toBeVisible()
  // 四区契约：事件流水为默认区，空态文案区分「无事件」与「无匹配」
  const eventsTab = dialog.getByRole('tab', { name: '事件流水', exact: true })
  await expect(eventsTab).toHaveAttribute('aria-selected', 'true')
  await expect(dialog.getByText('暂无事件', { exact: true })).toBeVisible()
  // 分区改名：规则模板 → 路由规则、助手路由 → 助手研判，旧名称不再出现
  await expect(dialog.getByRole('tab', { name: '规则模板', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('tab', { name: '助手路由', exact: true })).toHaveCount(0)
  // 通用「新建规则」只保留在路由规则区：事件流水工具栏不再提供，须先进路由规则分区
  await expect(dialog.getByRole('tabpanel', { name: '事件流水' }).getByRole('button', { name: '新建规则', exact: true })).toHaveCount(0)
  await dialog.getByRole('tab', { name: '路由规则', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '新建规则' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

// AutoLoop 场景只模拟冻结 API；实际连接器/事务与远端结果由 stack 验收。
const autoloopAt = '2026-11-14T08:00:00Z'
const ruleFixture = (id: string, name: string, position: number): AutoLoopRule => ({
  id, name, position, enabled: true, version: 3,
  match: { sourceKind: 'notification', ingestKeyId: 'key-fixture' },
  titleTemplate: '{{title}}', descriptionTemplate: '{{body}}', priority: 'high',
  assignee: 'assistant-fixture', binding: { mode: 'extract', targetIssue: 'ISS-42' },
  createdAt: autoloopAt, updatedAt: autoloopAt,
})
const decisionFixture = (id: string, overrides: Partial<DecisionItem> = {}): DecisionItem => ({
  id, source: 'watchdog', status: 'open', title: `决策 ${id}`, question: '是否按当前方案继续？',
  factsSummary: '任务等待决定，已保留两条事实。', eventIds: ['event-new'],
  untrustedOriginal: '<img src=x onerror="window.__autoloopRawExecuted=true">',
  options: [{ id: 'continue', label: '继续当前方案' }, { id: 'revise', label: '修改方案' }],
  recommendedOptionId: null, freeTextAllowed: true, priority: 'high', contentVersion: 2,
  issueRef: 'ISS-42', issueUrl: 'https://issues.example.test/work/ISS-42',
  createdAt: autoloopAt, updatedAt: autoloopAt, writebackSteps: [], ...overrides,
})
const eventFixture = (id: string, seq: number): AutoLoopEventDetail => ({
  id, seq, type: `通知事件 ${seq}`, source: { kind: 'notification', system: 'fixture-source', ref: 'fixture-ref' },
  causality: { parentEventId: null, hops: 0 }, happenedAt: autoloopAt,
  ruleVersion: 3, action: 'create_task', issueRef: 'ISS-42', issueUrl: 'javascript:alert(1)',
  decisionItemId: 'event-decision', error: '连接器结果未知，等待对账',
  dedup: { key: 'fixture-dedup', duplicateOf: null },
  actionSteps: [
    { id: 'step-create', kind: 'create_task', state: 'confirmed' },
    { id: 'step-comment', kind: 'issue.comment', state: 'unknown', error: '评论待确认' },
  ],
  untrustedOriginal: '<script>window.__autoloopRawExecuted=true</script>',
})
const traceFixture = (id: string, seq: number, overrides: Partial<AutoLoopEventTrace> = {}): AutoLoopEventTrace => ({
  id, receivedAt: autoloopAt, title: `通知事件 ${seq}`,
  source: { kind: 'notification', system: 'fixture-source', ref: 'fixture-ref' },
  route: 'rule', outcome: 'unknown', rule: { id: 'r-a', name: '规则甲', version: 3 },
  action: 'create_task', decisionItemId: 'event-decision', issueRef: 'ISS-42',
  scheduledTaskId: null, scheduledRunId: null, reason: 'first_matching_rule', ...overrides,
})
const traceDetailFixture = (trace: AutoLoopEventTrace, overrides: Partial<AutoLoopTraceDetail> = {}): AutoLoopTraceDetail => ({
  ...trace,
  untrustedOriginal: '<script>window.__autoloopRawExecuted=true</script>',
  error: null, issueUrl: null,
  actionSteps: [
    { id: 'step-create', kind: 'issue.create', state: 'confirmed', remoteObjectId: 'ISS-42' },
    { id: 'step-comment', kind: 'issue.comment', state: 'unknown', error: '评论待确认' },
  ],
  auditEvents: [{ id: `audit-${trace.id}`, type: 'notification.received', happenedAt: autoloopAt, action: 'create_task', error: null }],
  ...overrides,
})
const routingStatsFixture = (days: 7 | 30): AutoLoopRoutingStats => ({
  days, since: at(days, 0), until: at(0, 0), received: 6, matched: 3, unmatched: 2, pendingRoute: 1,
  outcomes: { confirmed: 2, recorded: 1, unknown: 1 }, rules: [{ ruleId: 'r-a', ruleName: '规则甲', hits: 3 }],
})
// 与后端 routing_policy.DEFAULT_SUMMARY / CUSTOM_SUMMARY 同构
const DEFAULT_POLICY_SUMMARY = '默认研判策略：未命中任何已启用规则的事件由超级助手只读研判，只能生成待确认决策卡或忽略，不会写入外部系统。'
const policySummaryFor = (policy: Pick<AutoLoopRoutingPolicy, 'version' | 'promptText'>) => policy.promptText == null
  ? DEFAULT_POLICY_SUMMARY
  : `自定义研判策略 v${policy.version}：未命中任何已启用规则的事件按自定义提示只读研判，只能生成待确认决策卡或忽略，不会写入外部系统。`
/** 平台默认研判策略：version 0 表示从未写入，promptText 为 null。 */
const platformPolicyFixture: AutoLoopRoutingPolicy = {
  version: 0, promptText: null, updatedAt: null, updatedBy: null, modelConfigId: 'model-1', policySummary: DEFAULT_POLICY_SUMMARY,
}
/** 与后端 matching.is_universal 同构：精确键非 null 即收窄（空串同样收窄），包含键与等值数组为空不收窄。 */
const EXACT_TERMS = ['sourceKind', 'ingestKeyId', 'sourceSystem', 'channel'] as const
const SUBSTRING_TERMS = ['titleContains', 'bodyContains'] as const
const matchesEveryEvent = (match: AutoLoopRuleMatch | undefined): boolean =>
  EXACT_TERMS.every(key => !match || match[key] == null) && SUBSTRING_TERMS.every(key => !match || !match[key]) && !match?.fieldEquals?.length
/** 与后端 _errors 同构的裸错误体：{detail:{code,current}}，不走 {data} 成功信封。 */
const apiProblem = (route: Route, status: number, code: string, current: unknown = undefined) => route.fulfill({
  status, contentType: 'application/json', body: JSON.stringify({ detail: { code, ...(current === undefined ? {} : { current }) } }),
})
/** 试运行失败体：后端 _preview_failures 只给 HTTP status + detail.reason（429 daily_limit_reached、503 model_*、502 invalid_*、422 sample_*）。 */
const previewProblem = (route: Route, status: number, reason: string) => route.fulfill({
  status, contentType: 'application/json', body: JSON.stringify({ detail: { code: 'routing_preview_failed', reason } }),
})

interface AutoLoopMockOptions {
  rules?: AutoLoopRule[]
  decisions?: DecisionItem[]
  /** 审计事件详情（GET /events/:id）：仅作为无回执 trace 的回落数据源 */
  events?: AutoLoopEventDetail[]
  /** 事件流水列表行（GET /event-traces）：一行对应一条回执 */
  traces?: AutoLoopEventTrace[]
  /** 列表每页行数：夹具默认每页一行以驱动游标分页契约，需要同页多行（排序、计数）的用例显式调大 */
  tracePageSize?: number
  /** 按事件 ID 覆盖 trace 详情；null 表示无回执（客户端应回落 GET /events/:id） */
  traceDetails?: Record<string, Partial<AutoLoopTraceDetail> | null>
  ruleMutation?: (path: string, body: Record<string, unknown>, call: number) => { status?: number; detail?: string; delay?: Promise<void> }
  mutation?: (item: DecisionItem, kind: 'decide' | 'mark-handled', body: Record<string, unknown>, call: number) => { status?: number; item?: DecisionItem; detail?: string; delay?: Promise<void>; disconnect?: boolean }
  /** 生效研判策略（GET /routing-policy）的初始状态；省略为平台默认 v0。用例可直接改写 api.policy 模拟并发写入。 */
  policy?: Partial<AutoLoopRoutingPolicy>
  /** 试运行（POST /routing-policy/preview）返回的建议动作；默认建议转人工 */
  previewAction?: 'create_decision' | 'ignore'
  /** 研判策略写入（patch）的故障注入：按调用序号返回状态码 */
  policyMutation?: (kind: 'patch', body: Record<string, unknown>, call: number) => { status?: number; code?: string; delay?: Promise<void> }
  /** 试运行（POST /routing-policy/preview）的故障注入：HTTP status + detail.reason，与后端 _preview_failures 同构 */
  previewFailure?: { status: number; reason: string }
}
async function mockAutoLoop(page: Page, options: AutoLoopMockOptions = {}) {
  const rules = structuredClone(options.rules ?? [])
  const decisions = structuredClone(options.decisions ?? [])
  const events = structuredClone(options.events ?? [])
  const traces = structuredClone(options.traces ?? [])
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = []
  const eventQueries: URLSearchParams[] = []
  const decisionQueries: URLSearchParams[] = []
  const statsDays: number[] = []
  // 分类计数：断言「只读、零写入」时直接读计数，不必再从 calls 里按路径反推
  const ruleCreates: Record<string, unknown>[] = []
  const rulePatches: { path: string; body: Record<string, unknown> }[] = []
  const ruleDeletes: string[] = []
  const policyPatches: Record<string, unknown>[] = []
  const policyPreviews: Record<string, unknown>[] = []
  const policy: AutoLoopRoutingPolicy = { ...platformPolicyFixture, ...structuredClone(options.policy ?? {}) }
  const effectivePolicy = (): AutoLoopRoutingPolicy => ({ ...policy, policySummary: policySummaryFor(policy) })
  let mutationCalls = 0
  let ruleMutationCalls = 0
  let createdRules = 0
  await page.route('**/api/v2/super-assistant/autoloop/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace('/api/v2/super-assistant/autoloop', '')
    const method = request.method()
    const body = request.postDataJSON() as Record<string, unknown> | null
    if (method !== 'GET') calls.push({ method, path, body: body ?? {} })
    // —— 研判策略：真实前缀 /routing-policy（GET 读、PATCH 写）与 /routing-policy/preview（POST，只读不落库）——
    if (path === '/routing-policy/preview' && method === 'POST') {
      policyPreviews.push(body ?? {})
      // 试运行只读：任何结果都不改变策略、规则、决策或事件
      if (options.previewFailure) return previewProblem(route, options.previewFailure.status, options.previewFailure.reason)
      const draft = (body?.promptText ?? null) !== policy.promptText
      return json(route, {
        action: options.previewAction ?? 'create_decision',
        reason: options.previewAction === 'ignore' ? '常规结果回报，无需人工介入。' : '事件明确要求人工确认处置方式，需转人工处理。',
        modelConfigId: 'model-judge', routingPromptVersion: draft ? Number(body?.expectedVersion) : policy.version, isDraft: draft,
      })
    }
    if (path === '/routing-policy' && method === 'PATCH') {
      policyPatches.push(body ?? {})
      const result = options.policyMutation?.('patch', body ?? {}, policyPatches.length)
      if (result?.delay) await result.delay
      if (result?.status && result.status >= 400) return apiProblem(route, result.status, result.code ?? 'routing_policy_update_failed')
      const text = (typeof body?.promptText === 'string' ? body.promptText.trim() : '') || null
      // 与后端 routing_policy.update 同构：同版本且内容不同才追加一版；旧版本且内容不同 412 并带回当前生效版本
      if (body?.expectedVersion !== policy.version && text !== policy.promptText) return apiProblem(route, 412, 'routing_policy_version_conflict', effectivePolicy())
      if (body?.expectedVersion === policy.version && text !== policy.promptText) {
        Object.assign(policy, { version: policy.version + 1, promptText: text, updatedAt: autoloopAt, updatedBy: 'u-1' })
      }
      return json(route, effectivePolicy())
    }
    if (path === '/routing-policy') return json(route, effectivePolicy())
    if (path === '/rules/preview' || /^\/rules\/[^/]+\/preview$/.test(path)) return json(route, {
      renderedTitle: '预览标题', renderedDescription: '预览描述', ruleVersion: path === '/rules/preview' ? 0 : rules.find(rule => path === `/rules/${rule.id}/preview`)!.version,
      priority: 'high', assignee: 'assistant-fixture', bindingTarget: 'ISS-42', warnings: ['仅试渲染，不会创建任务'],
      untrustedOriginal: '<img src=x onerror="window.__autoloopRawExecuted=true">',
    })
    const isCreate = path === '/rules' && method === 'POST'
    const isPatch = /^\/rules\/[^/]+$/.test(path) && method === 'PATCH'
    if (isCreate || isPatch) {
      // 先登记再注入延迟 / 故障：用例在延迟释放前就要能断言「请求已发出」
      if (isCreate) ruleCreates.push(body ?? {})
      else rulePatches.push({ path, body: body ?? {} })
      const result = options.ruleMutation?.(path, body ?? {}, ++ruleMutationCalls)
      if (result?.delay) await result.delay
      if (result?.status && result.status >= 400) return route.fulfill({ status: result.status, contentType: 'application/json', body: JSON.stringify({ detail: result.detail ?? '模拟规则保存失败' }) })
    }
    if (path === '/rules') {
      if (method === 'POST') {
        // confirmAllMatch 是仅请求字段：不落库、不回显（与 RuleCreateRequest 同构）。
        // 已启用且匹配全部入站事件的规则必须显式确认，否则 422（与 create_rule 同构）。
        const { confirmAllMatch, ...rule } = (body ?? {}) as unknown as AutoLoopRuleCreate & { confirmAllMatch?: boolean }
        if (rule.enabled && matchesEveryEvent(rule.match) && !confirmAllMatch) return apiProblem(route, 422, 'all_match_requires_confirmation')
        const item: AutoLoopRule = { ...rule, id: `rule-created-${createdRules++}`, version: 1, createdAt: autoloopAt, updatedAt: autoloopAt }
        rules.push(item)
        return json(route, item, 201)
      }
      return json(route, [...rules].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)))
    }
    const ruleMatch = path.match(/^\/rules\/([^/]+)$/)
    if (ruleMatch) {
      const index = rules.findIndex(item => item.id === ruleMatch[1])
      const stored = rules[index]
      if (method === 'DELETE') { ruleDeletes.push(stored.id); rules.splice(index, 1); return route.fulfill({ status: 204 }) }
      if (method === 'PATCH') {
        // 与后端 patch_rule 同构：expectedVersion / confirmAllMatch 仅请求字段，不落库不回显；
        // 旧版本一律 412 并带回当前规则；进入「已启用且匹配全部入站事件」须带 confirmAllMatch，否则 422。
        const { expectedVersion, confirmAllMatch, ...patch } = (body ?? {}) as unknown as AutoLoopRulePatch
        const current = structuredClone(stored)
        if (expectedVersion != null && expectedVersion !== stored.version) return apiProblem(route, 412, 'rule_version_conflict', current)
        const merged: AutoLoopRule = { ...current, ...patch }
        const entersUniversal = merged.enabled && matchesEveryEvent(merged.match) && !(current.enabled && matchesEveryEvent(current.match))
        if (entersUniversal && !confirmAllMatch) return apiProblem(route, 422, 'all_match_requires_confirmation', current)
        // 每次成功的 PATCH 版本 +1：后续编辑/启停/撤销必须携带新版本
        rules[index] = { ...merged, version: stored.version + 1 }
        return json(route, rules[index])
      }
      return json(route, stored)
    }
    if (path === '/event-traces') {
      eventQueries.push(url.searchParams)
      // 夹具默认固定每页一行：用两行数据即可驱动游标分页契约（limit 仍按客户端原样记录）。
      const size = options.tracePageSize ?? 1
      const page = Number(url.searchParams.get('cursor')?.match(/^event-page-(\d+)$/)?.[1] ?? 1)
      const filtered = traces.filter(item => (!url.searchParams.get('source') || item.source.kind === url.searchParams.get('source'))
        && (!url.searchParams.get('sourceSystem') || item.source.system === url.searchParams.get('sourceSystem'))
        && (!url.searchParams.get('route') || item.route === url.searchParams.get('route'))
        && (!url.searchParams.get('outcome') || item.outcome === url.searchParams.get('outcome'))
        && (!url.searchParams.get('ruleId') || item.rule?.id === url.searchParams.get('ruleId'))
        && (!url.searchParams.get('scheduledTaskId') || item.scheduledTaskId === url.searchParams.get('scheduledTaskId'))
        && (!url.searchParams.get('scheduledRunId') || item.scheduledRunId === url.searchParams.get('scheduledRunId')))
      const hasMore = page * size < filtered.length
      return json(route, { items: filtered.slice((page - 1) * size, page * size), nextCursor: hasMore ? `event-page-${page + 1}` : null, hasMore })
    }
    const traceMatch = path.match(/^\/event-traces\/([^/]+)$/)
    if (traceMatch) {
      const override = options.traceDetails?.[traceMatch[1]]
      const base = traces.find(item => item.id === traceMatch[1])
      if (override === null || !base) return json(route, null)
      return json(route, traceDetailFixture(base, override ?? {}))
    }
    if (path === '/routing-stats') {
      const days = Number(url.searchParams.get('days') ?? 7) === 30 ? 30 : 7
      statsDays.push(days)
      return json(route, routingStatsFixture(days))
    }
    const eventMatch = path.match(/^\/events\/([^/]+)$/)
    if (eventMatch) return json(route, events.find(item => item.id === eventMatch[1]))
    if (path === '/decision-items/summary') {
      const count = (status: DecisionItem['status']) => decisions.filter(item => item.status === status).length
      const counts = { openCount: count('open'), pendingDispatchCount: count('pending_dispatch'), sendingCount: count('sending'), unknownCount: count('writeback_unknown'), failedCount: count('writeback_failed') }
      return json(route, { ...counts, unfinishedTotal: Object.values(counts).reduce((a, b) => a + b, 0) })
    }
    if (path === '/decision-items') {
      decisionQueries.push(url.searchParams)
      return json(route, { items: decisions.filter(item => (url.searchParams.get('status') ?? '').split(',').includes(item.status)), hasMore: false, nextCursor: null })
    }
    const decisionMatch = path.match(/^\/decision-items\/([^/]+)(?:\/(decide|mark-handled))?$/)
    if (decisionMatch) {
      const index = decisions.findIndex(item => item.id === decisionMatch[1])
      const item = decisions[index]
      if (decisionMatch[2]) {
        const kind = decisionMatch[2] as 'decide' | 'mark-handled'
        const result = options.mutation?.(structuredClone(item), kind, body ?? {}, ++mutationCalls)
        if (result?.item) decisions[index] = result.item
        if (result?.delay) await result.delay
        if (result?.disconnect) return route.abort('connectionreset')
        if (result?.status && result.status >= 400) return route.fulfill({ status: result.status, contentType: 'application/json', body: JSON.stringify({ detail: result.detail ?? '模拟服务端冲突' }) })
        if (!result?.item) {
          const updatedAt = new Date(new Date(item.updatedAt).getTime() + 60000).toISOString()
          decisions[index] = { ...item, contentVersion: item.contentVersion + 1, status: kind === 'decide' ? 'pending_dispatch' : 'handled', updatedAt, ...(kind === 'mark-handled' ? { resolution: { kind: 'handled', actor: 'fixture-user', at: updatedAt } } : {}) }
        }
        return json(route, decisions[index], result?.status ?? (kind === 'decide' ? 202 : 200))
      }
      return json(route, item)
    }
    return route.fulfill({ status: 404 })
  })
  return {
    rules, decisions, calls, eventQueries, decisionQueries, statsDays,
    ruleCreates, rulePatches, ruleDeletes, policy, policyPatches, policyPreviews,
  }
}

/** 规则列表停用态徽标：按状态取（已停用 / 未启用 均表示未参与匹配），启用态固定为「已启用」。 */
const DISABLED_RULE = /^(已停用|未启用)$/
/** 编辑器「启用状态」只读说明：表单没有启用开关，默认不启用（新建）或保持停用。 */
const ruleEnableNote = (dialog: Locator) => dialog.locator('dt', { hasText: /^启用状态$/ }).locator('xpath=following-sibling::dd[1]')
async function expectRuleNotEnabledInForm(dialog: Locator) {
  await expect(dialog.getByRole('checkbox', { name: '保存后启用' })).toHaveCount(0)
  await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(0)
  await expect(ruleEnableNote(dialog)).toHaveText(/(不启用|停用)/)
  await expect(ruleEnableNote(dialog)).not.toHaveText(/已启用/)
  // 匹配顺序由规则列表管理：表单内没有顺序输入，只有只读的匹配位置说明
  await expect(dialog.getByRole('spinbutton', { name: '匹配顺序', exact: true })).toHaveCount(0)
  await expect(dialog.locator('dt', { hasText: /^匹配位置$/ })).toBeVisible()
}
/** 行级「更多」菜单经 Portal 渲染在规则路由弹窗 DOM 之外：从页面根定位菜单容器，既有 up/down/toggle/delete 钩子保留在菜单内。 */
async function openRuleMenu(page: Page, dialog: Locator, ruleId: string) {
  const trigger = dialog.locator(`[data-rule-routing-rule-more="${ruleId}"]`)
  await trigger.click()
  const menu = page.locator(`[data-rule-routing-rule-menu="${ruleId}"]`)
  await expect(menu).toBeVisible()
  return { menu, trigger }
}
/** 低频字段分组（默认折叠，点 summary 开合，字段出错时自动展开）。 */
const disclosure = (dialog: Locator, key: 'advanced' | 'equals' | 'binding') => dialog.locator(`details[data-rule-routing-disclosure="${key}"]`)
/** 事件流水「更多筛选」展开后的表单（内联渲染在筛选头下方，处理方 / 路由规则下拉与文本条件都在其中）。 */
const advancedFilterForm = (dialog: Locator) => dialog.getByRole('form', { name: '高级筛选' })
/** 已应用条件列表：每条条件带「移除筛选：{条件名}」按钮，末尾是「清除筛选」。 */
const appliedConditions = (dialog: Locator) => dialog.getByRole('list', { name: '已应用条件' })
const removeCondition = (dialog: Locator, label: string) => appliedConditions(dialog).getByRole('button', { name: `移除筛选：${label}`, exact: true })
/** 命中检测：控件中心点的最上层元素属于控件自身（未被遮挡、裁切或盖在弹窗之下）。toBeVisible 不检测遮挡。 */
const receivesPointer = (control: Locator) => control.evaluate(element => {
  const box = element.getBoundingClientRect()
  const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
  return !!top && (top === element || element.contains(top))
})
/** 元素中心点的纵 / 横坐标（同一行 / 同一列的对齐断言用，比较时带容差）。 */
const centerY = (control: Locator) => control.evaluate(element => { const box = element.getBoundingClientRect(); return box.top + box.height / 2 })
const centerX = (control: Locator) => control.evaluate(element => { const box = element.getBoundingClientRect(); return box.left + box.width / 2 })

async function confirmDecisionClosure(page: Page) {
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  await dialog.getByRole('button', { name: '关闭此事项', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '关闭此事项？', exact: true })
  // 关闭不可恢复：确认框必须如实说明后果，并交代这不等于关联任务已完成
  await expect(confirmation).toContainText('无法在这里恢复')
  await expect(confirmation).toContainText('这不代表关联任务已完成')
  const confirm = confirmation.getByRole('button', { name: '确认关闭', exact: true })
  await expect.poll(() => confirm.evaluate(element => {
    const box = element.getBoundingClientRect()
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return !!top && element.contains(top)
  })).toBe(true)
  await confirm.click()
}

for (const role of ['admin', 'editor', 'viewer', 'custom'] as const) {
  test(`AutoLoop 模拟：${role} 菜单授权下规则与决策入口、深链和刷新`, async ({ page }) => {
    await seedAuth(page, role, ['super_assistant'])
    await mockApis(page)
    const api = await mockAutoLoop(page, { rules: [ruleFixture('role-rule', '已授权规则', 0)], decisions: [decisionFixture('authorized')] })
    await page.goto('/#/super-assistant?ruleRouting=1')
    const rules = page.getByRole('dialog', { name: '规则路由', exact: true })
    await expect(rules).toBeVisible()
    // 默认区为事件流水；路由规则区需显式切换。分区写入地址栏（ruleRoutingTab），
    // 刷新后停留在原分区，而不是一律回到默认区
    await expect(rules.getByRole('tab', { name: '事件流水', exact: true })).toHaveAttribute('aria-selected', 'true')
    await rules.getByRole('tab', { name: '路由规则', exact: true }).click()
    await expect(rules.getByRole('row').filter({ hasText: '已授权规则' })).toBeVisible()
    await expect(page).toHaveURL(/ruleRouting=1/)
    await expect(page).toHaveURL(/ruleRoutingTab=rules/)
    await page.reload()
    await expect(rules).toBeVisible()
    await expect(rules.getByRole('tab', { name: '路由规则', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(rules.getByRole('row').filter({ hasText: '已授权规则' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '规则路由', exact: true })).toBeVisible()
    // 决策事项入口已迁入聊天区域右键菜单
    const menu = await openChatActionsMenu(page)
    await menu.locator('[data-ctx-item="decisions"]').click()
    const decisions = page.getByRole('dialog', { name: '决策事项', exact: true })
    await decisions.getByRole('button', { name: /决策 authorized/ }).click()
    await expect(page).toHaveURL(/decision=authorized/)
    await page.reload()
    await expect(decisions.getByRole('heading', { name: '决策 authorized', exact: true })).toBeVisible()
    expect(api.calls).toHaveLength(0)
  })
}

for (const role of ['editor', 'viewer', 'custom'] as const) {
  test(`AutoLoop 模拟：${role} 无菜单授权时拒绝全部直达 URL 且不请求 AutoLoop`, async ({ page }) => {
    await seedAuth(page, role, ['overview'])
    await mockApis(page)
    const requests: string[] = []
    await page.route('**/api/v2/super-assistant/autoloop/**', async route => {
      requests.push(route.request().url())
      return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ detail: '菜单未授权' }) })
    })
    // 新增的分区参数与事件参数同样受菜单授权约束，不因参数组合绕过
    for (const search of ['ruleRouting=1', 'decisions=1', 'decision=denied', 'autoloopEvent=denied', 'schedule=st-tpl&scheduleRun=sr-2', 'ruleRouting=1&ruleRoutingTab=assistant&autoloopEvent=denied']) {
      await page.goto(`/#/super-assistant?${search}`)
      await expect(page.getByRole('heading', { name: '当前页面无法访问', exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: '规则路由', exact: true })).toHaveCount(0)
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(page.locator('[data-ctx-item="decisions"]')).toHaveCount(0)
    }
    await page.reload()
    await expect(page.getByRole('heading', { name: '当前页面无法访问', exact: true })).toBeVisible()
    expect(requests).toEqual([])
  })
}

test('AutoLoop 模拟：规则路由与决策事项弹窗遮罩空白点击关闭', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockAutoLoop(page, {})

  // 规则路由：干净状态遮罩点击与右上关闭/ Esc 同路，直接关闭并清理深链参数
  await page.goto('/#/super-assistant?ruleRouting=1')
  const rules = page.getByRole('dialog', { name: '规则路由', exact: true })
  await expect(rules).toBeVisible()
  await page.mouse.click(5, 400)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).not.toHaveURL(/ruleRouting=1/)

  // 规则路由：脏稿遮罩点击先确认，「放弃草稿」后才关闭。重开走侧栏入口
  // （真实用户路径）：同页 hash goto 重开深链在 hash history 下存在间歇性
  // 丢失更新（存量行为，与弹窗关闭改动无关），不作为本用例的打开方式
  await page.getByRole('button', { name: '规则路由', exact: true }).click()
  await expect(rules).toBeVisible()
  await rules.getByRole('tab', { name: '路由规则', exact: true }).click()
  await rules.getByRole('button', { name: '新建规则', exact: true }).click()
  await rules.getByRole('textbox', { name: '规则名称', exact: true }).fill('遮罩关闭前的草稿')
  await page.mouse.click(5, 400)
  const guard = page.getByRole('dialog', { name: '放弃未保存的规则草稿？' })
  await expect(guard).toBeVisible()
  await expect(rules).toBeVisible()
  await guard.getByRole('button', { name: '放弃草稿', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).not.toHaveURL(/ruleRouting=1/)

  // 决策事项（聊天区右键入口打开）：遮罩点击直接关闭并清理深链参数
  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="decisions"]').click()
  const decisions = page.getByRole('dialog', { name: '决策事项', exact: true })
  await expect(decisions).toBeVisible()
  await expect(page).toHaveURL(/decisions=1/)
  await page.mouse.click(5, 400)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).not.toHaveURL(/decisions=1/)
})

test('AutoLoop 模拟：未登录决策深链与错误密码保留 returnTo，登录后恢复详情', async ({ page }) => {
  await mockApis(page)
  await mockAutoLoop(page, { decisions: [decisionFixture('login-return')] })
  let attempts = 0
  await page.route('**/api/v1/auth/login', async route => {
    attempts++
    const body = route.request().postDataJSON() as { password: string }
    if (body.password !== 'fixture-correct-password') return route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ detail: '模拟密码不匹配' }) })
    return json(route, { access_token: 'e2e-token', token_type: 'bearer' })
  })
  await page.route('**/api/v1/auth/profile', route => json(route, { id: 'u-1', username: 'workbench-tester', role: 'custom', menu_permissions: ['super_assistant'] }))
  await page.goto('/#/super-assistant?decision=login-return')
  await expect(page).toHaveURL(/#\/login\?returnTo=%2Fsuper-assistant%3Fdecision%3Dlogin-return/)
  await page.getByLabel('用户名', { exact: true }).fill('fixture-user')
  await page.getByLabel('密码', { exact: true }).fill('fixture-wrong-password')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('alert').last()).toContainText('模拟密码不匹配')
  await expect(page).toHaveURL(/returnTo=%2Fsuper-assistant%3Fdecision%3Dlogin-return/)
  await page.getByLabel('密码', { exact: true }).fill('fixture-correct-password')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page).toHaveURL(/#\/super-assistant\?decision=login-return/)
  await expect(page.getByRole('dialog', { name: '决策事项', exact: true }).getByRole('heading', { name: '决策 login-return', exact: true })).toBeVisible()
  expect(attempts).toBe(2)
})

test('AutoLoop 模拟：规则与详情错误可恢复，失败保存保留表单且无成功结果', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { decisions: [decisionFixture('recover')] })
  let failRuleReads = true
  await page.route('**/api/v2/super-assistant/autoloop/rules', route => failRuleReads
    ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: '模拟规则读取中断' }) })
    : route.fallback())
  await page.goto('/#/super-assistant?ruleRouting=1')
  const rules = page.getByRole('dialog', { name: '规则路由', exact: true })
  await rules.getByRole('tab', { name: '路由规则', exact: true }).click()
  await expect(rules.getByRole('alert')).toContainText('模拟规则读取中断')
  failRuleReads = false
  await rules.getByRole('button', { name: '刷新规则列表', exact: true }).click()
  await expect(rules.getByRole('alert')).toHaveCount(0)
  await rules.getByRole('button', { name: '新建规则', exact: true }).click()
  await rules.getByRole('textbox', { name: '规则名称', exact: true }).fill('失败后保留的规则')
  await page.route('**/api/v2/super-assistant/autoloop/rules', route => route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ detail: '模拟模板变量无效' }) }), { times: 1 })
  await rules.getByRole('button', { name: '保存规则', exact: true }).click()
  await expect(rules.getByRole('alert').filter({ hasText: '保存失败' })).toContainText('模拟模板变量无效')
  await expect(rules.getByRole('textbox', { name: '规则名称', exact: true })).toHaveValue('失败后保留的规则')
  expect(api.rules).toEqual([])
  await page.keyboard.press('Escape')
  await page.getByRole('dialog', { name: '放弃未保存的规则草稿？' }).getByRole('button', { name: '放弃草稿', exact: true }).click()
  let failDecisionReads = true
  await page.route('**/api/v2/super-assistant/autoloop/decision-items/recover', route => failDecisionReads
    ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: '模拟决策详情中断' }) })
    : route.fallback())
  await page.goto('/#/super-assistant?decision=recover')
  const decisions = page.getByRole('dialog', { name: '决策事项', exact: true })
  await expect(decisions.getByRole('alert')).toContainText('模拟决策详情中断')
  failDecisionReads = false
  await decisions.getByRole('button', { name: '刷新决策事项' }).click()
  await expect(decisions.getByRole('heading', { name: '决策 recover', exact: true })).toBeVisible()
  await expect(decisions.getByRole('alert')).toHaveCount(0)
  expect(api.calls).toHaveLength(0)
})

test('AutoLoop 模拟：规则创建编辑、预览隔离、排序启停删除及严格草稿审阅', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0), ruleFixture('r-b', '规则乙', 1)] })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const ruleRow = (name: string) => dialog.getByRole('row').filter({ hasText: name })
  await dialog.getByRole('tab', { name: '路由规则', exact: true }).click()
  // 调序、启停、删除收进行级「更多」菜单（Portal 渲染在弹窗之外）：须先进菜单再操作
  const { menu: menuB } = await openRuleMenu(page, dialog, 'r-b')
  await menuB.getByRole('button', { name: '上移 规则乙' }).click()
  // 等两条调序 PATCH 都返回、列表按服务端顺序重排（换序前的首行本来就是规则甲，不能拿它当完成信号）
  const bodyRows = dialog.getByRole('table').getByRole('row').filter({ hasText: /规则[甲乙]/ })
  await expect(bodyRows.nth(0)).toContainText('规则乙')
  await expect(bodyRows.nth(1)).toContainText('规则甲')
  // 调序 PATCH 绑定读取到的版本
  expect(api.rulePatches.map(call => [call.path, call.body])).toEqual([['/rules/r-b', { position: 0, expectedVersion: 3 }], ['/rules/r-a', { position: 1, expectedVersion: 3 }]])
  const { menu: stopped } = await openRuleMenu(page, dialog, 'r-b')
  await stopped.getByRole('button', { name: '停用', exact: true }).click()
  await expect(ruleRow('规则乙').first().getByText(DISABLED_RULE)).toBeVisible()
  // 调序后版本已 +1：停用携带当前版本的 expectedVersion
  expect(api.rulePatches.at(-1)).toMatchObject({ path: '/rules/r-b', body: { enabled: false, expectedVersion: 4 } })
  await ruleRow('规则乙').first().getByRole('button', { name: '编辑', exact: true }).click()
  await dialog.getByRole('textbox', { name: '规则名称', exact: true }).fill('规则乙修订')
  await dialog.getByRole('button', { name: '保存规则', exact: true }).click()
  await expect(ruleRow('规则乙修订')).toBeVisible()
  expect(api.rulePatches.at(-1)).toMatchObject({ path: '/rules/r-b', body: { name: '规则乙修订', expectedVersion: 5 } })
  await dialog.getByRole('button', { name: '新建规则', exact: true }).click()
  await dialog.getByRole('textbox', { name: '规则名称', exact: true }).fill('草稿规则')
  // 来源身份属低频条件，收在默认折叠的分组内：点 summary 展开后才可填写
  await disclosure(dialog, 'advanced').locator('summary').click()
  await dialog.getByRole('textbox', { name: '来源身份（已验证）', exact: true }).fill('key-fixture')
  await dialog.getByRole('textbox', { name: '任务标题', exact: true }).fill('{{title}}')
  await dialog.getByRole('textbox', { name: '任务描述', exact: true }).fill('{{body}}')
  await dialog.getByRole('button', { name: '预览效果', exact: true }).click()
  const preview = dialog.getByRole('region', { name: '模板预览结果' })
  await expect(preview).toContainText('模板预览结果（未保存草稿）')
  await expect(preview).toContainText('指派：assistant-fixture · 绑定：ISS-42')
  await expect(preview.locator('pre').last()).toContainText('<img src=x')
  await expect(preview.locator('img')).toHaveCount(0)
  expect(api.ruleCreates).toHaveLength(0)
  await dialog.getByRole('button', { name: '保存规则', exact: true }).click()
  // 新建默认停用：表单没有启用开关，保存后由用户在列表显式启用
  await expect(ruleRow('草稿规则').getByText(DISABLED_RULE)).toBeVisible()
  expect(api.ruleCreates).toHaveLength(1)
  expect(api.ruleCreates[0].enabled).toBe(false)
  const draftId = api.rules.find(rule => rule.name === '草稿规则')!.id
  const deleteConfirm = page.getByRole('dialog', { name: '删除规则？', exact: true })
  const { menu: draftMenu } = await openRuleMenu(page, dialog, draftId)
  await draftMenu.getByRole('button', { name: '删除 草稿规则', exact: true }).click()
  await deleteConfirm.getByRole('button', { name: '取消', exact: true }).click()
  await expect(ruleRow('草稿规则').getByRole('button', { name: '编辑', exact: true })).toBeFocused()
  expect(api.ruleDeletes).toHaveLength(0)
  const { menu: deleteMenu } = await openRuleMenu(page, dialog, draftId)
  await deleteMenu.getByRole('button', { name: '删除 草稿规则', exact: true }).click()
  await deleteConfirm.getByRole('button', { name: '删除', exact: true }).click()
  await expect(ruleRow('草稿规则')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '新建规则', exact: true })).toBeFocused()
  expect(api.ruleDeletes).toEqual([draftId])
  await dialog.getByRole('button', { name: '导入规则草稿', exact: true }).click()
  await dialog.getByRole('textbox', { name: '规则草稿 JSON' }).fill('{"name":"不完整"}')
  await dialog.getByRole('button', { name: '导入并审阅' }).click()
  await expect(dialog.getByRole('alert').filter({ hasText: '草稿须包含' })).toBeVisible()
  // 规则草稿即便声明 enabled:true，导入审阅同样默认停用（空条件会接管全部入站事件）
  const draft: AutoLoopRuleCreate = { name: '助手建议规则', enabled: true, position: 2, match: {}, titleTemplate: '{{title}}', descriptionTemplate: '{{body}}' }
  await dialog.getByRole('textbox', { name: '规则草稿 JSON' }).fill(JSON.stringify(draft))
  await dialog.getByRole('button', { name: '导入并审阅' }).click()
  const imported = dialog.getByRole('textbox', { name: '规则名称', exact: true })
  await expect(imported).toHaveValue('助手建议规则')
  await expectRuleNotEnabledInForm(dialog)
  expect(api.ruleCreates).toHaveLength(1)
  await page.keyboard.press('Escape')
  const guard = page.getByRole('dialog', { name: '放弃未保存的规则草稿？' })
  await expect(guard).toBeVisible()
  await guard.getByRole('button', { name: '继续编辑' }).click()
  await expect(imported).toHaveValue('助手建议规则')
  await dialog.getByRole('button', { name: '保存规则', exact: true }).click()
  await expect(ruleRow('助手建议规则').getByText(DISABLED_RULE)).toBeVisible()
  expect(api.ruleCreates).toHaveLength(2)
  expect(api.ruleCreates[1].enabled).toBe(false)
})

test('规则路由：字段校验定位、中文 JSON 错误与草稿错误隔离', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page)
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await dialog.getByRole('tab', { name: '路由规则', exact: true }).click()
  await dialog.getByRole('button', { name: '新建规则', exact: true }).click()
  const name = dialog.getByRole('textbox', { name: '规则名称', exact: true })
  const save = dialog.getByRole('button', { name: '保存规则', exact: true })
  // 低频字段分组默认折叠（高级条件 / 字段精确匹配 / 显式关联），summary 可达
  for (const key of ['advanced', 'equals', 'binding'] as const) {
    await expect(disclosure(dialog, key)).toHaveJSProperty('open', false)
    await expect(disclosure(dialog, key).locator('summary')).toBeVisible()
  }
  await save.click()
  await expect(name).toBeFocused()
  await expect(name).toHaveAttribute('aria-invalid', 'true')
  await expect(name).toHaveAccessibleDescription('请输入规则名称')
  await name.fill('校验草稿')
  // 匹配顺序由规则列表管理：表单内不再提供顺序输入
  await expect(dialog.getByRole('spinbutton', { name: '匹配顺序', exact: true })).toHaveCount(0)
  // 长度上限直接落在输入框上：超长内容进不了输入框，不再等到保存才报超长
  await disclosure(dialog, 'advanced').locator('summary').click()
  const ingestKey = dialog.getByRole('textbox', { name: '来源身份（已验证）', exact: true })
  await expect(ingestKey).toHaveJSProperty('maxLength', 36)
  await ingestKey.fill('k'.repeat(37))
  await expect(ingestKey).toHaveValue('k'.repeat(36))
  await ingestKey.fill('key-fixture')
  // 字段精确匹配为结构化行编辑：添加空字段路径行后折叠分组，保存时分组自动展开并定位到出错输入，给出中文行号文案
  await disclosure(dialog, 'equals').locator('summary').click()
  await dialog.getByRole('button', { name: '添加精确匹配条件', exact: true }).click()
  const fieldCell = dialog.getByRole('textbox', { name: '字段精确匹配第 1 行的字段路径', exact: true })
  await disclosure(dialog, 'equals').locator('summary').click()
  await expect(disclosure(dialog, 'equals')).toHaveJSProperty('open', false)
  await save.click()
  await expect(disclosure(dialog, 'equals')).toHaveJSProperty('open', true)
  await expect(fieldCell).toBeFocused()
  await expect(fieldCell).toHaveAttribute('aria-invalid', 'true')
  await expect(fieldCell).toHaveAccessibleDescription('字段精确匹配第 1 行的字段路径不能为空')
  await dialog.getByRole('button', { name: '移除字段精确匹配第 1 行', exact: true }).click()
  // 样例事件收纳为折叠区：展开后非对象样例定位回样例框
  await dialog.getByText('样例事件（选填，JSON）').click()
  const sample = dialog.locator('details').filter({ hasText: '样例事件（' }).locator('textarea')
  await sample.fill('null')
  await dialog.getByRole('button', { name: '预览效果', exact: true }).click()
  await expect(sample).toBeFocused()
  await expect(sample).toHaveAccessibleDescription('样例事件 JSON 须为对象')
  expect(api.calls).toHaveLength(0)
  await dialog.getByRole('tab', { name: '事件流水' }).click()
  const guard = page.getByRole('dialog', { name: '放弃未保存的规则草稿？' })
  await guard.getByRole('button', { name: '继续编辑' }).click()
  await expect(name).toHaveValue('校验草稿')
  await dialog.getByRole('tab', { name: '事件流水' }).click()
  await guard.getByRole('button', { name: '放弃草稿' }).click()
  await expect(dialog.getByRole('tabpanel', { name: '事件流水' })).toBeVisible()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await dialog.getByRole('tab', { name: '路由规则', exact: true }).click()
  await dialog.getByRole('button', { name: '新建规则', exact: true }).click()
  await expect(dialog.locator('[aria-invalid="true"]')).toHaveCount(0)
  await expect(name).toHaveValue('')
  await dialog.getByRole('button', { name: '返回路由规则' }).click()
  await dialog.getByRole('button', { name: '导入规则草稿', exact: true }).click()
  const imported = dialog.getByRole('textbox', { name: '规则草稿 JSON' })
  await imported.fill('{\n "name": }')
  await dialog.getByRole('button', { name: '导入并审阅' }).click()
  await expect(imported).toBeFocused()
  await expect(imported).toHaveAccessibleDescription(/规则草稿 JSON 格式不正确：第 2 行第 \d+ 列/)
  await dialog.getByRole('tab', { name: '事件流水' }).click()
  await guard.getByRole('button', { name: '放弃草稿' }).click()
  await expect(dialog.getByText(/JSON 格式不正确/)).toHaveCount(0)
})

test('规则路由：清空已有指派持久化为 null，预览区分已存版本与草稿', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { rules: [ruleFixture('assigned', '已指派规则', 0)] })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await dialog.getByRole('tab', { name: '路由规则', exact: true }).click()
  await dialog.getByRole('row').filter({ hasText: '已指派规则' }).getByRole('button', { name: '编辑', exact: true }).click()
  const assignee = dialog.getByRole('textbox', { name: '指派对象', exact: true })
  await assignee.fill('')
  await dialog.getByRole('button', { name: '保存规则', exact: true }).click()
  await expect(dialog.getByRole('row').filter({ hasText: '已指派规则' })).toBeVisible()
  expect(api.calls.find(call => call.method === 'PATCH')?.body.assignee).toBeNull()
  expect(api.rules[0].assignee).toBeNull()
  await dialog.getByRole('row').filter({ hasText: '已指派规则' }).getByRole('button', { name: '编辑', exact: true }).click()
  await expect(assignee).toHaveValue('')
  const render = dialog.getByRole('button', { name: '预览效果' })
  await render.click()
  await expect(dialog.getByRole('heading', { name: '模板预览结果（已存规则 v4）' })).toBeFocused()
  expect(api.calls.at(-1)?.path).toBe('/rules/assigned/preview')
  await dialog.getByRole('textbox', { name: '任务标题', exact: true }).fill('修改后的 {{title}}')
  await expect(dialog.getByRole('region', { name: '模板预览结果' })).toHaveCount(0)
  await render.click()
  const preview = dialog.getByRole('region', { name: '模板预览结果' })
  await expect(preview).toContainText('模板预览结果（未保存草稿）')
  // 预览边界说明只出现一次（「预览任务内容」标题下）：只检查任务内容与关联提取，不创建任务；顺序与权限留到实际执行时校验
  await expect(dialog.getByText('仅检查任务内容与关联提取，不创建任务；匹配顺序和目标权限在实际执行时校验', { exact: true })).toHaveCount(1)
  await expect(preview).not.toContainText('仅检查任务内容')
  expect(api.calls.at(-1)?.path).toBe('/rules/preview')
  await dialog.getByText('样例事件（选填，JSON）').click()
  await dialog.locator('details').filter({ hasText: '样例事件（' }).locator('textarea').fill('{"title":"新的样例"}')
  await expect(preview).toHaveCount(0)
  expect(api.calls.filter(call => call.path === '/rules' && call.method === 'POST')).toHaveLength(0)
})

test('规则路由：保存期间继续输入保留新草稿，再保存更新同一规则', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const api = await mockAutoLoop(page, { ruleMutation: (_path, _body, call) => call === 1 ? { delay: pending } : {} })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await dialog.getByRole('tab', { name: '路由规则', exact: true }).click()
  await dialog.getByRole('button', { name: '新建规则', exact: true }).click()
  const name = dialog.getByRole('textbox', { name: '规则名称', exact: true })
  await name.fill('提交快照')
  // 新建与编辑统一为「保存规则」
  const save = dialog.getByRole('button', { name: '保存规则', exact: true })
  try {
    await save.click()
    await expect.poll(() => api.ruleCreates.length).toBe(1)
    await name.fill('请求期间的修改')
    await expect(dialog.getByRole('button', { name: '预览效果' })).toBeDisabled()
  } finally { release() }
  await expect(save).toBeEnabled()
  await expect(name).toHaveValue('请求期间的修改')
  await expect(dialog.getByText('未保存草稿', { exact: true })).toBeVisible()
  expect(api.rules.map(rule => rule.name)).toEqual(['提交快照'])
  let releaseReload!: () => void
  const reloading = new Promise<void>(resolve => { releaseReload = resolve })
  await page.route('**/api/v2/super-assistant/autoloop/rules', async route => {
    if (route.request().method() === 'GET') await reloading
    await route.fallback()
  }, { times: 1 })
  try {
    await save.click()
    const oldEdit = dialog.getByRole('row').filter({ hasText: '提交快照' }).getByRole('button', { name: '编辑', exact: true })
    await expect(oldEdit).toBeDisabled()
    await expect(oldEdit).not.toBeFocused()
  } finally { releaseReload() }
  const savedRow = dialog.getByRole('row').filter({ hasText: '请求期间的修改' })
  await expect(savedRow).toBeVisible()
  // 刷新结果落地后，焦点交给已启用的编辑按钮。
  const edit = savedRow.getByRole('button', { name: '编辑', exact: true })
  await expect(edit).toBeEnabled()
  await expect(edit).toBeFocused()
  expect(api.calls.map(call => [call.method, call.path])).toEqual([['POST', '/rules'], ['PATCH', '/rules/rule-created-0']])
  expect(api.rulePatches[0].body.expectedVersion).toBe(1)
  expect(api.rules.map(rule => rule.name)).toEqual(['请求期间的修改'])
})

test('规则路由：迟到预览不覆盖编辑状态，失败可重试且不污染事件页', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let requested = false
  await page.route('**/api/v2/super-assistant/autoloop/rules/preview', async route => { requested = true; await pending; await route.fallback() }, { times: 1 })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await dialog.getByRole('tab', { name: '路由规则', exact: true }).click()
  await dialog.getByRole('button', { name: '新建规则', exact: true }).click()
  await dialog.getByRole('textbox', { name: '规则名称', exact: true }).fill('预览草稿')
  const render = dialog.getByRole('button', { name: '预览效果' })
  try {
    await render.click()
    await expect.poll(() => requested).toBe(true)
    await dialog.getByRole('textbox', { name: '任务标题', exact: true }).fill('新 {{title}}')
  } finally { release() }
  await expect(render).toBeEnabled()
  await expect(dialog.getByRole('region', { name: '模板预览结果' })).toHaveCount(0)
  await page.route('**/api/v2/super-assistant/autoloop/rules/preview', route => route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ detail: '模拟模板变量无效' }) }), { times: 1 })
  await render.click()
  await expect(dialog.getByRole('alert').filter({ hasText: '模拟模板变量无效' })).toBeVisible()
  await expect(dialog.getByRole('textbox', { name: '任务标题', exact: true })).toHaveValue('新 {{title}}')
  await render.click()
  await expect(dialog.getByRole('heading', { name: '模板预览结果（未保存草稿）' })).toBeFocused()
  await expect(dialog.getByText('模拟模板变量无效')).toHaveCount(0)
  await dialog.getByRole('tab', { name: '事件流水' }).click()
  await page.getByRole('dialog', { name: '放弃未保存的规则草稿？' }).getByRole('button', { name: '放弃草稿' }).click()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  expect(api.calls.every(call => call.path.endsWith('/preview'))).toBe(true)
})

test('规则路由：排序第二次 PATCH 失败保留警告并展示服务器真实顺序', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, {
    rules: [ruleFixture('r-a', '规则甲', 0), ruleFixture('r-b', '规则乙', 1), ruleFixture('r-c', '规则丙', 2)],
    ruleMutation: (_path, _body, call) => call === 2 ? { status: 503, detail: '模拟第二次排序失败' } : {},
  })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await dialog.getByRole('tab', { name: '路由规则', exact: true }).click()
  const bodyRows = dialog.getByRole('table').getByRole('row').filter({ hasText: /规则[甲乙丙]/ })
  // 调序入口在行级「更多」菜单内
  const moveDown = async (ruleName: string) => {
    const { menu } = await openRuleMenu(page, dialog, api.rules.find(rule => rule.name === ruleName)!.id)
    await menu.getByRole('button', { name: `下移 ${ruleName}`, exact: true }).click()
  }
  await moveDown('规则甲')
  await expect(dialog.getByRole('alert')).toContainText('顺序可能只保存了部分，请重新核对：模拟第二次排序失败')
  await expect(bodyRows.nth(0)).toContainText('规则甲')
  await expect(bodyRows.nth(1)).toContainText('规则乙')
  // 顺序列按服务端事实给出 1 起的序位（两条规则位置值同为 0 时按 id 定序）
  await expect(bodyRows.nth(1).getByRole('cell').first()).toHaveText('2', { useInnerText: true })
  expect(api.rules.map(rule => [rule.id, rule.position])).toEqual([['r-a', 0], ['r-b', 0], ['r-c', 2]])
  expect(api.calls.map(call => call.path)).toEqual(['/rules/r-b', '/rules/r-a'])
  await moveDown('规则甲')
  await expect(bodyRows.nth(0)).toContainText('规则乙')
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  expect(api.rules.find(rule => rule.id === 'r-a')?.position).toBe(1)
})

test('规则路由：来源枚举、未知历史值与清除筛选重置游标', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { traces: [traceFixture('first', 20), traceFixture('second', 19, {
    source: { kind: 'legacy_source', system: 'fixture-source', ref: '' }, rule: null, route: 'assistant', action: 'legacy_action',
  })] })
  let emptyFiltered = false
  await page.route('**/api/v2/super-assistant/autoloop/event-traces?**', route => emptyFiltered && new URL(route.request().url()).searchParams.get('source') === 'schedule'
    ? json(route, { items: [], nextCursor: null, hasMore: false }) : route.fallback())
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  // 默认区即事件流水：翻到第二页核对未知历史值的回落显示
  await dialog.getByRole('button', { name: '下一页' }).click()
  const legacyRow = dialog.getByRole('row').filter({ hasText: '通知事件 19' })
  await expect(legacyRow).toContainText('legacy_source')
  await expect(legacyRow).toContainText('助手研判')
  // 左侧下拉即筛选：选择「定时任务」立即请求且游标重置
  await dialog.getByRole('combobox', { name: '来源类型', exact: true }).click()
  await page.getByRole('option', { name: '定时任务', exact: true }).click()
  await expect.poll(() => api.eventQueries.at(-1)?.get('source')).toBe('schedule')
  expect(api.eventQueries.at(-1)?.has('cursor')).toBe(false)
  emptyFiltered = true
  await dialog.getByRole('button', { name: '刷新事件流水' }).click()
  await expect(dialog.getByText('没有符合条件的事件', { exact: true })).toBeVisible()
  // 空态里的「清除筛选」与顶部已应用条件列表末尾的按钮同名同动作：动作就在视线落点，不必回到顶部去找
  const emptyState = dialog.getByRole('heading', { name: '没有符合条件的事件', exact: true }).locator('..')
  await expect(emptyState.getByText('当前筛选条件下没有事件', { exact: true })).toBeVisible()
  await emptyState.getByRole('button', { name: '清除筛选', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '上一页' })).toBeDisabled()
  expect(api.eventQueries.at(-1)?.has('source')).toBe(false)
  expect(api.eventQueries.at(-1)?.has('cursor')).toBe(false)
})

for (const viewport of [{ width: 1366, height: 768 }, { width: 390, height: 844 }]) {
  test(`规则路由：${viewport.width} 屏幕下 Tab 键盘、常驻操作栏与预览命中`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    await seedAuth(page)
    await mockApis(page)
    await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0)] })
    await page.goto('/#/super-assistant?ruleRouting=1')
    const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
    const eventsTab = dialog.getByRole('tab', { name: '事件流水', exact: true })
    const rulesTab = dialog.getByRole('tab', { name: '路由规则', exact: true })
    const assistantTab = dialog.getByRole('tab', { name: '助手研判', exact: true })
    const statsTab = dialog.getByRole('tab', { name: '事件统计', exact: true })
    const narrow = viewport.width < 768
    const nav = dialog.getByRole('tablist', { name: '规则路由分区' })
    if (narrow) {
      // 窄屏分区栏单行横向排列并允许横向滚动（选中项自动进入可视区），不要求四个标签同时完整可见
      await expect.poll(() => nav.evaluate(element => {
        const tops = Array.from(element.querySelectorAll('[role="tab"]'), tab => tab.getBoundingClientRect().top)
        return element.getBoundingClientRect().height <= 64 && Math.max(...tops) - Math.min(...tops) <= 1
      })).toBe(true)
      const filters = dialog.getByRole('group', { name: '筛选事件流水' }).getByRole('combobox')
      // 处理方与路由规则收进「更多筛选」：首行只保留来源与处理状态
      await expect(filters).toHaveText(['全部来源', '全部处理状态'])
      await expect.poll(() => filters.evaluateAll(elements => elements.every(element => {
        const value = element.querySelector('span')
        return value !== null && value.scrollWidth <= value.clientWidth + 1
      }))).toBe(true)
    }
    // 分区方向与方向键一致：桌面纵向（上下键），窄屏横向（左右键）
    await expect(nav).toHaveAttribute('aria-orientation', narrow ? 'horizontal' : 'vertical')
    const nextKey = narrow ? 'ArrowRight' : 'ArrowDown'
    const previousKey = narrow ? 'ArrowLeft' : 'ArrowUp'
    // 四区键盘漫游：事件流水 → 路由规则 → 助手研判 → 事件统计
    await rulesTab.focus()
    await page.keyboard.press(nextKey)
    await expect(assistantTab).toBeFocused()
    await expect(assistantTab).toHaveAttribute('aria-selected', 'true')
    await expect(rulesTab).toHaveAttribute('tabindex', '-1')
    await expect(dialog.getByRole('tabpanel', { name: '助手研判' })).toHaveAttribute('id', (await assistantTab.getAttribute('aria-controls'))!)
    await page.keyboard.press('Home')
    await expect(eventsTab).toBeFocused()
    await page.keyboard.press('End')
    await expect(statsTab).toBeFocused()
    // 选中项自动滚入可视区（窄屏分区栏可横向滚动），反方向键回到上一分区
    await expect.poll(() => receivesPointer(statsTab)).toBe(true)
    await page.keyboard.press(previousKey)
    await expect(assistantTab).toBeFocused()
    await rulesTab.click()
    if (narrow) {
      const rulesTable = dialog.locator('[data-rule-routing-rules]')
      const edit = rulesTable.getByRole('button', { name: '编辑', exact: true })
      await rulesTable.hover()
      await page.mouse.wheel(720, 0)
      await expect.poll(() => receivesPointer(edit)).toBe(true)
    }
    await dialog.getByRole('button', { name: '新建规则', exact: true }).click()
    await dialog.getByRole('textbox', { name: '规则名称', exact: true }).fill('可达性草稿')
    // 表单没有「保存后启用」开关：新建默认不启用，空条件也不再触发已启用规则的接管警告
    await expectRuleNotEnabledInForm(dialog)
    // 空白的新建表单不显示全量匹配提示：加过条件又清空后才提示
    await expect(dialog.getByText('这条规则没有匹配条件')).toHaveCount(0)
    const save = dialog.getByRole('button', { name: '保存规则', exact: true })
    const render = dialog.getByRole('button', { name: '预览效果' })
    for (const button of [save, render]) {
      await expect.poll(() => button.evaluate(element => {
        const box = element.getBoundingClientRect()
        return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth && element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      })).toBe(true)
    }
    await render.click()
    const heading = dialog.getByRole('heading', { name: '模板预览结果（未保存草稿）' })
    await expect(heading).toBeFocused()
    for (const result of [heading, dialog.getByText('预览标题', { exact: true }), dialog.getByText('预览描述', { exact: true })]) {
      await expect.poll(() => result.evaluate(element => {
        const box = element.getBoundingClientRect()
        return box.top >= 0 && box.bottom <= innerHeight && element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      })).toBe(true)
    }
    await expect(dialog.getByRole('status')).toHaveText('模板预览已更新')
    await page.screenshot({ path: testInfo.outputPath(`rule-routing-${viewport.width}.png`) })
    await rulesTab.focus()
    await page.keyboard.press('End')
    const guard = page.getByRole('dialog', { name: '放弃未保存的规则草稿？' })
    const keepEditing = guard.getByRole('button', { name: '继续编辑' })
    await expect(guard).toBeVisible()
    // Finish the entry animation without scrolling the buttons into view before the hit check.
    await guard.evaluate(async element => {
      await Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished))
    })
    await expect.poll(() => keepEditing.evaluate(element => {
      const box = element.getBoundingClientRect()
      return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth && element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    })).toBe(true)
    await keepEditing.click()
    await expect(rulesTab).toHaveAttribute('aria-selected', 'true')
    await assistantTab.click()
    await guard.getByRole('button', { name: '放弃草稿' }).click()
    await expect(guard).toHaveCount(0)
    await expect(assistantTab).toBeFocused()
    await expect(dialog.getByRole('tabpanel', { name: '助手研判' })).toBeVisible()
    await page.keyboard.press(nextKey)
    await expect(statsTab).toBeFocused()
    await expect(dialog.getByRole('tabpanel', { name: '事件统计' })).toBeVisible()
  })
}

test('AutoLoop 模拟：流水筛选游标、外部原文、可信链接与事件决策深链', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, {
    rules: [ruleFixture('r-a', '规则甲', 0)],
    traces: [traceFixture('event-new', 20), traceFixture('event-old', 19)],
    // event-audit 无回执：/event-traces/:id 返回 null，客户端须回落旧 /events/:id 审计详情
    traceDetails: { 'event-audit': null },
    events: [eventFixture('event-audit', 18)],
    decisions: [decisionFixture('event-decision', { eventIds: ['event-new', 'event-audit'] })],
  })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  // 首行两个高频下拉即筛选：来源类型 / 处理状态选中后立即请求且游标重置
  await dialog.getByRole('combobox', { name: '来源类型', exact: true }).click()
  await page.getByRole('option', { name: '外部通知', exact: true }).click()
  await expect.poll(() => api.eventQueries.at(-1)?.get('source')).toBe('notification')
  await dialog.getByRole('combobox', { name: '处理状态', exact: true }).click()
  await page.getByRole('option', { name: '写入结果未知', exact: true }).click()
  await expect.poll(() => api.eventQueries.at(-1)?.get('outcome')).toBe('unknown')
  // 处理方 / 路由规则收进「更多筛选」（默认折叠）：展开后下拉即时生效，文本项经「筛选流水」提交
  const routeFilter = dialog.getByRole('combobox', { name: '处理方', exact: true })
  const ruleFilter = dialog.getByRole('combobox', { name: '路由规则', exact: true })
  await expect(routeFilter).toHaveCount(0)
  await expect(ruleFilter).toHaveCount(0)
  await dialog.getByRole('button', { name: /更多筛选/ }).click()
  await expect(advancedFilterForm(dialog)).toBeVisible()
  await routeFilter.click()
  await page.getByRole('option', { name: '命中规则', exact: true }).click()
  await expect.poll(() => api.eventQueries.at(-1)?.get('route')).toBe('rule')
  await ruleFilter.click()
  await page.getByRole('option', { name: '规则甲', exact: true }).click()
  await expect.poll(() => api.eventQueries.at(-1)?.get('ruleId')).toBe('r-a')
  await advancedFilterForm(dialog).getByRole('textbox', { name: '来源系统', exact: true }).fill('fixture-source')
  await advancedFilterForm(dialog).getByRole('button', { name: '筛选流水', exact: true }).click()
  const params = api.eventQueries.at(-1)!
  expect(Object.fromEntries(params)).toMatchObject({ source: 'notification', sourceSystem: 'fixture-source', route: 'rule', outcome: 'unknown', ruleId: 'r-a', limit: '20' })
  expect(params.has('cursor')).toBe(false)
  await dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: '通知事件 20', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '返回事件流水', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '按此事件建规则', exact: true })).toBeVisible()
  // 命中的规则与版本在详情结论里（列表仍挂载在 DOM 中，按详情区限定避免命中列表行）
  await expect(dialog.getByRole('region', { name: '事件详情', exact: true }).getByText('规则甲 v3')).toBeVisible()
  const steps = dialog.getByRole('region', { name: '动作步骤' })
  await expect(steps.getByText('已确认', { exact: true })).toBeVisible()
  await expect(steps.getByText('结果未知', { exact: true })).toBeVisible()
  await expect(steps).toContainText('任务中心的任务编号 ISS-42')
  await expect(steps.getByText('评论待确认', { exact: true })).toBeVisible()
  // 详情原文折叠在「原始记录」内：展开后才渲染外部原始内容，脚本不执行
  await expect(dialog.getByRole('region', { name: '外部原始内容' })).toHaveCount(0)
  await dialog.getByText('原始记录', { exact: true }).click()
  const original = dialog.getByRole('region', { name: '外部原始内容' })
  await expect(original.locator('pre')).toHaveText('<script>window.__autoloopRawExecuted=true</script>')
  await expect(original.locator('script')).toHaveCount(0)
  await expect(dialog.getByRole('region', { name: '处理记录' })).toContainText('notification.received')
  await expect(dialog.getByRole('link', { name: 'ISS-42' })).toHaveCount(0)
  // 分页保持筛选状态：翻页请求仍携带 ruleId 等条件
  await dialog.getByRole('button', { name: '返回事件流水', exact: true }).click()
  await dialog.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 19', exact: true })).toBeVisible()
  expect(api.eventQueries.at(-1)?.get('cursor')).toBe('event-page-2')
  expect(api.eventQueries.at(-1)?.get('ruleId')).toBe('r-a')
  await dialog.getByRole('button', { name: '上一页', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true })).toBeVisible()
  // 决策事项入口在事件详情内
  await dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true }).click()
  await dialog.getByRole('button', { name: '查看决策事项', exact: true }).click()
  const decisions = page.getByRole('dialog', { name: '决策事项', exact: true })
  await expect(decisions.getByRole('heading', { name: '决策 event-decision', exact: true })).toBeVisible()
  await expect(decisions.getByRole('link', { name: 'ISS-42' })).toHaveAttribute('href', 'https://issues.example.test/work/ISS-42')
  await expect(page).toHaveURL(/decision=event-decision/)
  await page.reload()
  await expect(decisions.getByRole('heading', { name: '决策 event-decision', exact: true })).toBeVisible()
  // 关联事件合并为一个「查看来源通知」链接，指向来源事件（eventIds[0]）；
  // 标题懒加载后跟在链接后，UUID 不再直接暴露
  await expect(decisions.getByRole('button', { name: /^查看事件/ })).toHaveCount(0)
  await expect(decisions.getByText('通知事件 20', { exact: true })).toBeVisible()
  await decisions.getByRole('button', { name: '查看来源通知', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: '通知事件 20' })).toBeVisible()
  await expect(page).toHaveURL(/autoloopEvent=event-new/)
  // 无回执事件回落审计详情：保留去重标识与序号展示，原文不折叠
  await page.goto('/#/super-assistant?autoloopEvent=event-audit')
  await expect(dialog.getByText('event-audit / 18', { exact: true })).toBeVisible()
  await expect(dialog.getByText('fixture-dedup', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('region', { name: '外部原始内容' }).locator('pre')).toHaveText('<script>window.__autoloopRawExecuted=true</script>')
})

test('规则路由四区：默认事件流水，标签精确有序且切换互斥', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, {
    rules: [ruleFixture('r-a', '规则甲', 0)],
    traces: [
      traceFixture('event-new', 20),
      traceFixture('assistant-event', 19, {
        route: 'assistant', outcome: 'ignored', rule: null, action: 'ignore',
        decisionItemId: null, issueRef: null, reason: '无需人工处理',
      }),
    ],
  })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const tabs = dialog.getByRole('tablist', { name: '规则路由分区' }).getByRole('tab')
  await expect(tabs).toHaveCount(4)
  // 四区标签精确契约与顺序：事件流水（默认）/ 路由规则 / 助手研判 / 事件统计
  for (const [index, label] of ['事件流水', '路由规则', '助手研判', '事件统计'].entries()) {
    await expect(tabs.nth(index)).toHaveText(label)
  }
  await expect(dialog.getByRole('tab', { name: '事件流水', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(dialog.getByRole('tabpanel', { name: '事件流水' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true })).toBeVisible()
  // 通用「新建规则」不在事件流水工具栏（只保留事件详情内的「按此事件建规则」）
  await expect(dialog.getByRole('tabpanel', { name: '事件流水' }).getByRole('button', { name: '新建规则', exact: true })).toHaveCount(0)
  // 助手研判区：未命中事件研判列表以 route=assistant 拉取（每页 10 条）
  await dialog.getByRole('tab', { name: '助手研判', exact: true }).click()
  await expect(dialog.getByRole('region', { name: '未命中事件研判' })).toBeVisible()
  await expect(dialog.getByRole('heading', { name: '未命中事件研判', exact: true })).toBeVisible()
  await expect.poll(() => api.eventQueries.at(-1)?.get('route')).toBe('assistant')
  expect(api.eventQueries.at(-1)?.get('limit')).toBe('10')
  const traceCalls = api.eventQueries.length
  // 事件统计区：不重复请求流水；统计在弹窗挂载时已按 7 天窗口加载
  await dialog.getByRole('tab', { name: '事件统计', exact: true }).click()
  await expect(dialog.getByRole('tabpanel', { name: '事件统计' })).toBeVisible()
  expect(api.eventQueries.length).toBe(traceCalls)
  await expect.poll(() => api.statsDays.at(-1) ?? 0).toBe(7)
  // 路由规则区内容可见且与事件流水面板互斥；回到事件流水按保留状态重新拉取
  await dialog.getByRole('tab', { name: '路由规则', exact: true }).click()
  await expect(dialog.getByRole('row').filter({ hasText: '规则甲' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true })).toBeHidden()
  await dialog.getByRole('tab', { name: '事件流水', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true })).toBeVisible()
  await expect.poll(() => api.eventQueries.length).toBeGreaterThan(traceCalls)
  // 助手区「查看未命中流水」下钻：同窗口回到事件流水并带 route=assistant 过滤
  await dialog.getByRole('tab', { name: '助手研判', exact: true }).click()
  await dialog.getByRole('button', { name: '查看未命中流水' }).click()
  await expect(dialog.getByRole('tab', { name: '事件流水', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => api.eventQueries.at(-1)?.get('route')).toBe('assistant')

  // 返回列表后，再从研判列表打开同一个事件也应重进详情。
  const assistantPanel = dialog.getByRole('tabpanel', { name: '助手研判' })
  const eventPanel = dialog.getByRole('tabpanel', { name: '事件流水' })
  for (let visit = 0; visit < 2; visit++) {
    await dialog.getByRole('tab', { name: '助手研判', exact: true }).click()
    await assistantPanel.getByRole('button', { name: '查看详情', exact: true }).click()
    await expect(eventPanel.getByRole('heading', { name: '通知事件 19', exact: true })).toBeVisible()
    await eventPanel.getByRole('button', { name: '返回事件流水', exact: true }).click()
    await expect(eventPanel.getByRole('region', { name: '事件详情', exact: true })).toBeHidden()
  }
})

test('AutoLoop 模拟：统计下钻同窗口打开事件流水并保留筛选状态', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0)], traces: [traceFixture('event-new', 20), traceFixture('event-old', 19)] })
  let popupOpened = false
  page.on('popup', () => { popupOpened = true })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await dialog.getByRole('tab', { name: '事件统计', exact: true }).click()
  const statsPanel = dialog.getByRole('tabpanel', { name: '事件统计' })
  await expect(statsPanel).toBeVisible()
  await expect(statsPanel.getByRole('heading', { name: '事件统计', exact: true })).toBeVisible()
  await expect(statsPanel.getByRole('region', { name: '命中规则排行' }).getByRole('row').filter({ hasText: '规则甲' })).toBeVisible()
  await expect.poll(() => api.statsDays.at(-1) ?? 0).toBe(7)
  // 时间窗切换：原生按钮「近 30 天」触发第二次请求（days 枚举仅 7/30），选中态切换
  await statsPanel.getByRole('button', { name: '近 30 天' }).click()
  await expect(statsPanel.getByRole('button', { name: '近 30 天' })).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => api.statsDays.at(-1) ?? 0).toBe(30)
  expect(api.statsDays.every(days => days === 7 || days === 30)).toBe(true)
  // 命中规则排行下钻：同窗口切到事件流水，原样携带统计响应里的 since / until 与 ruleId，不开新窗口
  const statsWindow = routingStatsFixture(30)
  await statsPanel.getByRole('button', { name: '查看 规则甲 的命中事件' }).click()
  await expect(dialog.getByRole('tab', { name: '事件流水', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => api.eventQueries.at(-1)?.get('ruleId')).toBe('r-a')
  // 时间窗必须是统计响应的精确值（ISO 串逐字符一致），不能重新按「近 30 天」估算
  expect(Object.fromEntries(api.eventQueries.at(-1)!)).toMatchObject({ ruleId: 'r-a', since: statsWindow.since, until: statsWindow.until })
  expect(popupOpened).toBe(false)
  // 下钻筛选状态保存：翻页继续携带 ruleId 与同一时间窗；「更多筛选」内的路由规则下拉回显规则甲
  await dialog.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 19', exact: true })).toBeVisible()
  expect(api.eventQueries.at(-1)?.get('cursor')).toBe('event-page-2')
  expect(Object.fromEntries(api.eventQueries.at(-1)!)).toMatchObject({ ruleId: 'r-a', since: statsWindow.since, until: statsWindow.until })
  await dialog.getByRole('button', { name: /更多筛选/ }).click()
  const ruleFilter = advancedFilterForm(dialog).getByRole('combobox', { name: '路由规则', exact: true })
  await expect(ruleFilter).toHaveText('规则甲')
  await ruleFilter.click()
  await expect(page.getByRole('option', { name: '规则甲', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
})

test('AutoLoop 模拟：按此事件建规则预填草稿默认停用，确认前不创建', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0)], traces: [traceFixture('event-new', 20)] })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true }).click()
  await dialog.getByRole('button', { name: '按此事件建规则', exact: true }).click()
  // 预填落进路由规则区且草稿默认停用：表单没有启用开关，启用状态只读说明为不启用，
  // 未经人工审阅启用不会立即匹配后续事件
  await expect(dialog.getByRole('tab', { name: '路由规则', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expectRuleNotEnabledInForm(dialog)
  // 白名单预填：仅来源身份进条件（名称留空须人工补写），原始载荷进样例且标注需复核
  await expect(dialog.getByRole('textbox', { name: '规则名称', exact: true })).toHaveValue('')
  // 来源系统属低频条件，收在默认折叠的分组内：展开后核对预填值
  await disclosure(dialog, 'advanced').locator('summary').click()
  await expect(dialog.getByRole('textbox', { name: '来源系统', exact: true })).toHaveValue('fixture-source')
  await expect(dialog.getByText('样例事件（已从事件预填，请检查后再预览）')).toBeVisible()
  expect(api.ruleCreates).toHaveLength(0)
  // 显式保存：提交体保持 enabled=false
  await dialog.getByRole('textbox', { name: '规则名称', exact: true }).fill('按事件预填的规则')
  await dialog.getByRole('button', { name: '保存规则', exact: true }).click()
  expect(api.ruleCreates).toHaveLength(1)
  expect(api.ruleCreates[0].enabled).toBe(false)
  expect(api.rules.some(rule => !rule.enabled)).toBe(true)
})

test('AutoLoop 模拟：规则空状态内联新建与导入入口，内容垂直居中且不与面板头按钮重名', async ({ page }, testInfo) => {
  await seedAuth(page)
  await mockApis(page)
  await mockAutoLoop(page)
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=rules')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const empty = dialog.locator('[data-rule-routing-empty]')
  await expect(empty.getByRole('heading', { name: '还没有路由规则', exact: true })).toBeVisible()
  await expect(empty.getByText('把固定来源的事件自动转成任务中心的任务或追加评论；还没有规则时，所有事件都会交给助手研判', { exact: true })).toBeVisible()
  // 0 条规则时空态就是本分区的默认首屏：新建与导入入口放在视线落点
  await expect(empty.getByRole('button', { name: '新建第一条规则', exact: true })).toBeVisible()
  await expect(empty.getByRole('button', { name: '从草稿导入', exact: true })).toBeVisible()
  // 与面板头按钮不同名：按可访问名称定位面板头的「新建规则」「导入规则草稿」不会产生歧义
  await expect(dialog.getByRole('button', { name: '新建规则', exact: true })).toHaveCount(1)
  await expect(dialog.getByRole('button', { name: '导入规则草稿', exact: true })).toHaveCount(1)
  // 空态内容（图标到按钮）在内容区垂直居中，不再悬在顶部
  expect(await empty.evaluate(element => {
    const box = element.getBoundingClientRect()
    const content = Array.from((element.firstElementChild as HTMLElement).children) as HTMLElement[]
    const top = Math.min(...content.map(child => child.getBoundingClientRect().top))
    const bottom = Math.max(...content.map(child => child.getBoundingClientRect().bottom))
    return Math.abs((top + bottom) / 2 - (box.top + box.bottom) / 2)
  })).toBeLessThan(2)
  await page.screenshot({ path: testInfo.outputPath('rules-empty-state.png') })
  await empty.getByRole('button', { name: '新建第一条规则', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: '新建规则', exact: true })).toBeVisible()
  // 空白表单一打开不算修改：直接返回不弹放弃确认
  await dialog.getByRole('button', { name: '返回路由规则', exact: true }).click()
  await expect(empty.getByRole('heading', { name: '还没有路由规则', exact: true })).toBeVisible()
  await expect(page.getByRole('dialog', { name: '放弃未保存的规则草稿？' })).toHaveCount(0)
  await empty.getByRole('button', { name: '从草稿导入', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: '规则草稿 JSON', exact: true })).toBeVisible()
})

test('AutoLoop 模拟：按事件预填的草稿未改动时不算修改，改动后返回才确认并说明会丢什么', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0)], traces: [traceFixture('event-new', 20)] })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const guard = page.getByRole('dialog', { name: '放弃未保存的规则草稿？' })
  const rulesList = dialog.getByRole('row').filter({ hasText: '规则甲' })
  const openPrefilled = async () => {
    const eventPanel = dialog.getByRole('tabpanel', { name: '事件流水' })
    await dialog.getByRole('tab', { name: '事件流水', exact: true }).click()
    await expect(eventPanel).toBeVisible()
    // 上一次返回后详情已收起时，从列表行重新打开
    if (!await eventPanel.getByRole('region', { name: '事件详情', exact: true }).isVisible()) {
      await dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true }).click()
    }
    await dialog.getByRole('button', { name: '按此事件建规则', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: '新建规则', exact: true })).toBeVisible()
  }
  // 预填值来自事件本身：一个字没改不构成修改，不显示「未保存草稿」，返回也不弹放弃确认
  await openPrefilled()
  await expect(dialog.getByText('未保存草稿', { exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: '返回路由规则', exact: true }).click()
  await expect(rulesList).toBeVisible()
  await expect(guard).toHaveCount(0)
  // 手动改动后才需要确认，并说明会丢什么
  await openPrefilled()
  await dialog.getByRole('textbox', { name: '规则名称', exact: true }).fill('预填后手改的规则')
  await expect(dialog.getByText('未保存草稿', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '返回路由规则', exact: true }).click()
  await expect(guard).toContainText('离开后将丢失本次填写的全部内容')
  await guard.getByRole('button', { name: '放弃草稿', exact: true }).click()
  await expect(rulesList).toBeVisible()
  expect(api.ruleCreates).toHaveLength(0)
})

test('AutoLoop 模拟：研判列表结论先行——待你处理置顶并计数、依据折叠可展开补全、提示词版本收起', async ({ page }, testInfo) => {
  await seedAuth(page)
  await mockApis(page)
  // 依据列限宽 38rem、收起只显示 3 行（约 129 个汉字），放不下才提供展开；
  // 列表接口把研判依据截到 200 字并以「…」收尾，全文只在详情接口里
  const longReason = '集成数据集修复已上线，线上验证「登记成功」还差一张可登记的源表；该表在两个来源中的登记口径不一致，直接创建任务可能重复建单，建议先由负责人确认以哪个来源为准，再决定是否转人工处理。'
    + '核对记录：来源甲的登记时间为昨日下午，来源乙的登记时间为今日上午，两边的校验规则版本不同；事件原文里的运行编号与提交编号仅用于排障，已保留在原始事件中，不影响这次判断。'
  const summary = '常规结果回报，无需人工介入，详见…'
  const fullReason = '常规结果回报，无需人工介入，详见附带的核对记录，不需要再处理。'
  await mockAutoLoop(page, {
    tracePageSize: 10,
    traces: [
      traceFixture('a-ignored', 15, { route: 'assistant', outcome: 'ignored', rule: null, action: 'ignore', decisionItemId: null, issueRef: null, reason: '常规结果回报，无需人工介入。', routingPromptVersion: 0 }),
      traceFixture('b-review', 16, { route: 'assistant', outcome: 'review', rule: null, action: 'create_decision', issueRef: null, reason: longReason, routingPromptVersion: 2 }),
      traceFixture('c-pending', 17, { route: 'assistant', outcome: 'pending', rule: null, action: null, decisionItemId: null, issueRef: null, reason: null }),
      traceFixture('d-anomaly', 18, { route: 'assistant', outcome: 'failed', rule: null, action: 'kernel_fallback', decisionItemId: 'd-anomaly', issueRef: null, reason: 'invalid_readonly_action' }),
      traceFixture('e-truncated', 19, { route: 'assistant', outcome: 'ignored', rule: null, action: 'ignore', decisionItemId: null, issueRef: null, reason: summary }),
    ],
    traceDetails: { 'e-truncated': { reason: fullReason } },
  })
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=assistant')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const panel = dialog.getByRole('tabpanel', { name: '助手研判' })
  const cards = panel.locator('ul > li')
  await expect(cards).toHaveCount(5)
  // 第一行是结论（与状态徽标同源的一句话），不是整段研判理由
  const conclusion = (index: number) => cards.nth(index).locator('p').first()
  await expect(conclusion(0)).toHaveText('需要人工处理，有待决定的事项。')
  await expect(conclusion(1)).toHaveText('处理失败，可在详情中查看原因。')
  await expect(conclusion(2)).toHaveText('事件已忽略，不再继续处理。')
  await expect(conclusion(3)).toHaveText('未命中已启用的规则，等待助手研判。')
  await expect(conclusion(4)).toHaveText('事件已忽略，不再继续处理。')
  // 需要人处理的（待人工处理、研判异常）置顶并显示计数；其余保持服务端顺序
  await expect(cards.nth(1).getByText('研判异常', { exact: true })).toBeVisible()
  await expect(panel.getByText('待你处理 2', { exact: true })).toBeVisible()
  // 徽标固定在最左一列：各卡徽标横向起点一致，不再随标题长度漂移
  const badgeLefts = await cards.evaluateAll(items => items.map(item => (item.firstElementChild!.firstElementChild as HTMLElement).getBoundingClientRect().left))
  expect(Math.max(...badgeLefts) - Math.min(...badgeLefts)).toBeLessThan(1)

  const reviewCard = cards.nth(0)
  // 来源标识；提示词版本不逐条显示，只在展开依据后出现
  await expect(reviewCard.getByText('助手', { exact: true })).toBeVisible()
  await expect(reviewCard.getByText('研判提示词：自定义提示词 v2', { exact: true })).toHaveCount(0)
  // 两个操作入口同款按钮尺寸（sm），不再一个描边、一个无边框灰字
  const decisionButton = reviewCard.getByRole('button', { name: '查看决策事项', exact: true })
  const detailButton = reviewCard.getByRole('button', { name: '查看详情', exact: true })
  await expect(decisionButton).toBeVisible()
  await expect(detailButton).toBeVisible()
  expect(Math.abs((await decisionButton.boundingBox())!.height - (await detailButton.boundingBox())!.height)).toBeLessThan(1)
  // 依据限宽（不超过 38rem）并折叠 3 行：确实放不下才出现「展开依据」，展开后全文可见
  const clippedReason = reviewCard.getByText(longReason, { exact: true })
  await expect(clippedReason).toBeVisible()
  await expect.poll(() => clippedReason.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  expect((await clippedReason.boundingBox())!.width).toBeLessThanOrEqual(38 * 16 + 1)
  await expect.poll(() => clippedReason.evaluate(element => element.scrollHeight > element.clientHeight + 1)).toBe(true)
  await reviewCard.getByRole('button', { name: '展开依据', exact: true }).click()
  await expect(reviewCard.getByRole('button', { name: '收起依据', exact: true })).toHaveAttribute('aria-expanded', 'true')
  await expect.poll(() => clippedReason.evaluate(element => element.scrollHeight <= element.clientHeight + 1)).toBe(true)
  await expect(reviewCard.getByText('研判提示词：自定义提示词 v2', { exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('assistant-list.png') })
  // 错误码转成用户能读懂的说明
  await expect(cards.nth(1).getByText('助手提出了超出只读研判范围的操作，请人工核查。', { exact: true })).toBeVisible()
  // 短依据与没有依据的卡片不出现展开按钮，也不再有「等待助手研判」之类的占位正文
  await expect(cards.nth(2).getByText('常规结果回报，无需人工介入。', { exact: true })).toBeVisible()
  await expect(cards.nth(2).getByRole('button', { name: '展开依据', exact: true })).toHaveCount(0)
  await expect(cards.nth(3).getByText('等待助手研判。', { exact: true })).toHaveCount(0)
  await expect(cards.nth(3).getByText('查看事件详情了解处理记录。', { exact: true })).toHaveCount(0)
  await expect(cards.nth(3).getByRole('button', { name: '查看决策事项', exact: true })).toHaveCount(0)
  // 摘要不足 3 行、但尾部被服务端截断：同样提供展开，全文向详情接口补全
  const truncatedCard = cards.nth(4)
  await expect(truncatedCard.getByText(summary, { exact: true })).toBeVisible()
  await truncatedCard.getByRole('button', { name: '展开依据', exact: true }).click()
  await expect(truncatedCard.getByText(fullReason, { exact: true })).toBeVisible()
  await expect(truncatedCard.getByText(summary, { exact: true })).toHaveCount(0)
  // 历史事件没有提示词版本信息：展开后也不渲染这一行
  await expect(truncatedCard.getByText('研判提示词：')).toHaveCount(0)
})

test('AutoLoop 模拟：事件流水的处理方列为次要信息，处理状态下拉按五族分组，单页直接报总数', async ({ page }, testInfo) => {
  await seedAuth(page)
  await mockApis(page)
  await mockAutoLoop(page, { tracePageSize: 10, traces: [
    traceFixture('event-rule', 20),
    traceFixture('event-assistant', 19, { route: 'assistant', outcome: 'ignored', rule: null, action: 'ignore', decisionItemId: null, issueRef: null, reason: '常规结果回报，无需人工介入。' }),
  ] })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await expect(dialog.getByRole('columnheader', { name: '处理方', exact: true })).toBeVisible()
  const hitRow = dialog.getByRole('row').filter({ hasText: '通知事件 20' })
  await expect(hitRow).toContainText('规则甲')
  await expect(hitRow).toContainText('命中规则 · v3')
  // 处理方取值降为 12px，不再与行标题同为 14px 深色
  // 行内（窄屏）与表格单元格各有一份同名标签，只断言当前视口可见的那个
  const assistantCell = dialog.getByRole('row').filter({ hasText: '通知事件 19' }).getByText('助手研判', { exact: true }).filter({ visible: true })
  await expect(assistantCell).toBeVisible()
  await expect(assistantCell).toHaveCSS('font-size', '12px')
  // 只有一页时「本页」没有信息量，直接报总数
  await expect(dialog.getByLabel('事件分页')).toContainText('共 2 条')
  await page.screenshot({ path: testInfo.outputPath('events-table.png') })
  // 处理状态按「下一步谁来动」五族分组，不再 11 项平铺
  await dialog.getByRole('combobox', { name: '处理状态', exact: true }).click()
  await expect(page.getByRole('option', { name: '全部处理状态', exact: true })).toBeVisible()
  await expect(page.getByRole('group', { name: '进行中' }).getByRole('option')).toHaveText(['处理中', '排队中', '执行中'])
  await expect(page.getByRole('group', { name: '待你处理' }).getByRole('option')).toHaveText(['待人工处理', '写入结果未知'])
  await expect(page.getByRole('group', { name: '已完成' }).getByRole('option')).toHaveText(['已同步到任务中心', '决定已记录', '已人工处理'])
  await expect(page.getByRole('group', { name: '未执行' }).getByRole('option')).toHaveText(['已忽略', '已取消'])
  await expect(page.getByRole('group', { name: '失败' }).getByRole('option')).toHaveText(['处理失败'])
  await page.keyboard.press('Escape')
})

for (const theme of ['light', 'dark'] as const) {
  test(`AutoLoop 模拟：${theme === 'dark' ? '深色' : '浅色'}主题下行悬停时「未执行」徽标保持衬底，不与行底色融没`, async ({ page }) => {
    await seedAuth(page, 'admin', undefined, theme)
    await mockApis(page)
    await mockAutoLoop(page, { traces: [
      traceFixture('event-skipped', 20, { route: 'assistant', outcome: 'ignored', rule: null, action: 'ignore', decisionItemId: null, issueRef: null, reason: '常规结果回报，无需人工介入。' }),
    ] })
    await page.goto('/#/super-assistant?ruleRouting=1')
    const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
    const row = dialog.getByRole('row').filter({ hasText: '通知事件 20' })
    const badge = row.getByText('已忽略', { exact: true }).filter({ visible: true })
    const colors = async () => ({
      row: await row.evaluate(element => getComputedStyle(element).backgroundColor),
      badge: await badge.evaluate(element => getComputedStyle(element).backgroundColor),
    })
    const atRest = await colors()
    // 行 hover 后底色变化，徽标的衬底保持原样：不再与行底色同色而被「融没」
    await row.hover()
    await expect.poll(async () => (await colors()).row).not.toBe(atRest.row)
    const hovered = await colors()
    expect(hovered.badge).toBe(atRest.badge)
    expect(hovered.badge).not.toBe(hovered.row)
  })
}

test('AutoLoop 模拟：事件详情的来源编号有标签，事件 ID 可一键复制且剪贴板内容一致', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await seedAuth(page)
  await mockApis(page)
  await mockAutoLoop(page, { traces: [traceFixture('event-copy', 20, { source: { kind: 'notification', system: 'fixture-source', ref: 'notice-ref-77' } })] })
  await page.goto('/#/super-assistant?ruleRouting=1&autoloopEvent=event-copy')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const detail = dialog.getByRole('region', { name: '事件详情', exact: true })
  // 「来源」下的编号是来源系统的引用编号而不是事件 ID：加标签区分
  await expect(detail.getByText(/来源编号/)).toContainText('notice-ref-77')
  await expect(detail.getByText('notice-ref-77', { exact: true })).toHaveClass(/select-all/)
  // 「研判依据」名不副实（值是提示词版本）：改名，且路由结果统一叫处理方
  await expect(detail.getByText('研判依据', { exact: true })).toHaveCount(0)
  await expect(detail.getByText('处理方', { exact: true })).toBeVisible()
  await detail.getByText('原始记录', { exact: true }).click()
  const eventId = detail.getByText('event-copy', { exact: true })
  await expect(eventId).toBeVisible()
  await expect(eventId).toHaveClass(/select-all/)
  await detail.getByRole('button', { name: '复制事件 ID', exact: true }).click()
  // 验收作用在最终结果上：读回系统剪贴板，与事件 ID 逐字一致；提示也如实说「已复制」
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('event-copy')
  await expect(page.getByText('事件 ID 已复制', { exact: true })).toBeVisible()
})

test('AutoLoop 模拟：统计指标卡等高并带口径说明，统计范围一行精简、悬停可看完整值', async ({ page }, testInfo) => {
  await seedAuth(page)
  await mockApis(page)
  await mockAutoLoop(page)
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=stats')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const statsPanel = dialog.getByRole('tabpanel', { name: '事件统计' })
  const card = (label: string) => statsPanel.getByRole('button', { name: new RegExp(`^${label}`) })
  // 四张卡各有一行口径说明，与事件流水同一套叫法
  await expect(card('收到事件')).toContainText('全部事件，含被忽略的')
  await expect(card('命中规则')).toContainText('命中后失败也计入')
  await expect(card('助手研判')).toContainText('无规则命中，已交助手')
  await expect(card('等待路由')).toContainText('尚未完成路由判定')
  // 口径说明在按钮内：四张卡等高，不再只有一张卡的可点区域被压矮
  const heights = await statsPanel.locator('div.grid > button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height))
  expect(heights).toHaveLength(4)
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1)
  // 统计范围：同年省略年份、时区只写一次；起止各是一个 <time>，完整值（到秒）放悬停提示
  const range = statsPanel.getByText(/^统计范围：/)
  await expect(range).toHaveText(/^统计范围：(\d{4}-)?\d{2}-\d{2} \d{2}:\d{2} ～ \d{2}-\d{2} \d{2}:\d{2}（UTC[+-]\d{2}:\d{2}）$/)
  await expect(range.locator('time')).toHaveCount(2)
  await expect(range).toHaveAttribute('title', /^统计范围：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}（UTC[+-]\d{2}:\d{2}） 至 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}（UTC[+-]\d{2}:\d{2}）$/)
  await expect(statsPanel.getByRole('region', { name: '命中规则排行', exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('routing-stats.png') })
})

test('规则路由：深链只认 ruleRouting=1，0 或仅有分区参数不打开弹窗', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0)] })
  // 此前入口只判断参数有没有值，ruleRouting=0 也会打开弹窗；分区参数同样不能单独打开
  for (const search of ['ruleRouting=0', 'ruleRouting=', 'ruleRouting=true', 'ruleRoutingTab=rules', 'ruleRouting=0&ruleRoutingTab=rules']) {
    await page.goto(`/#/super-assistant?${search}`)
    await page.reload({ waitUntil: 'domcontentloaded' })
    // 先等工作台挂载完成：弹窗若被误打开，会与侧栏入口在同一次渲染出现
    await expect(page.getByRole('button', { name: '规则路由', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '新建会话', exact: true })).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
  // 侧栏入口写入 ruleRouting=1 后正常打开，默认停在事件流水
  await page.getByRole('button', { name: '规则路由', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('tab', { name: '事件流水', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(/ruleRouting=1/)
})

test('规则路由：分区与选中事件写入地址栏，刷新后停留原位', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0)], traces: [traceFixture('event-new', 20)] })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  // 默认分区是事件流水：地址栏不写分区参数
  await expect(dialog).toBeVisible()
  await expect(page).toHaveURL(/ruleRouting=1/)
  await expect(page).not.toHaveURL(/ruleRoutingTab/)
  // 分区写入地址栏：刷新后停留在原分区，而不是回到默认区
  await dialog.getByRole('tab', { name: '助手研判', exact: true }).click()
  await expect(page).toHaveURL(/ruleRoutingTab=assistant/)
  await page.reload()
  await expect(dialog.getByRole('tab', { name: '助手研判', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(dialog.getByRole('heading', { name: '研判提示词', exact: true })).toBeVisible()
  await expect(dialog.getByText('内置提示词', { exact: true })).toBeVisible()
  // 事件详情：autoloopEvent 与分区同在地址栏；刷新后直接回到该事件详情，且仍在事件流水分区
  await dialog.getByRole('tab', { name: '事件流水', exact: true }).click()
  await expect(page).not.toHaveURL(/ruleRoutingTab/)
  await dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true }).click()
  await expect(page).toHaveURL(/ruleRouting=1/)
  await expect(page).toHaveURL(/autoloopEvent=event-new/)
  await page.reload()
  await expect(dialog.getByRole('tab', { name: '事件流水', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(dialog.getByRole('heading', { name: '通知事件 20', exact: true })).toBeVisible()
  // 返回列表清除事件参数；关闭弹窗清理全部深链参数
  await dialog.getByRole('button', { name: '返回事件流水', exact: true }).click()
  await expect(page).not.toHaveURL(/autoloopEvent/)
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  // 关闭只清理规则路由深链参数；工作台自己回写的 ?conversation= 保留
  await expect(page).toHaveURL(/#\/super-assistant\?/)
  await expect(page).not.toHaveURL(/ruleRouting|autoloopEvent|ruleRoutingTab/)
  await expect(page).toHaveURL(/conversation=/)
})

test('规则路由：同页提醒改写地址栏时脏草稿仍需确认，继续编辑还原地址', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { decisions: [decisionFixture('note-link')] })
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=rules')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const nameInput = dialog.getByRole('textbox', { name: '规则名称', exact: true })
  await dialog.getByRole('button', { name: '新建规则', exact: true }).click()
  await nameInput.fill('未保存的规则草稿')
  // 站内提醒（决策事项深链）在编辑期间改写同页地址栏：不得绕过草稿确认直接关闭弹窗
  const followNote = () => page.evaluate(() => { window.location.hash = '#/super-assistant?decision=note-link' })
  const guard = page.getByRole('dialog', { name: '放弃未保存的规则草稿？' })
  await followNote()
  await expect(guard).toBeVisible()
  await guard.getByRole('button', { name: '继续编辑', exact: true }).click()
  await expect(guard).toHaveCount(0)
  // 地址栏还原为当前规则路由位置，提醒落点参数不残留，草稿原样保留
  await expect(page).toHaveURL(/ruleRouting=1/)
  await expect(page).toHaveURL(/ruleRoutingTab=rules/)
  await expect(page).not.toHaveURL(/decision=/)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('tab', { name: '路由规则', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(nameInput).toHaveValue('未保存的规则草稿')
  await expect(page.getByRole('dialog', { name: '决策事项', exact: true })).toHaveCount(0)
  // 「放弃草稿」才让位给提醒落点
  await followNote()
  await expect(guard).toBeVisible()
  await guard.getByRole('button', { name: '放弃草稿', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '决策事项', exact: true }).getByRole('heading', { name: '决策 note-link', exact: true })).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL(/decision=note-link/)
  expect(api.ruleCreates).toHaveLength(0)
  // 无草稿时地址栏移除规则路由位置：弹窗直接关闭，不再询问
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '规则路由', exact: true }).click()
  await expect(dialog).toBeVisible()
  await page.evaluate(() => { window.location.hash = '#/super-assistant' })
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('AutoLoop 模拟：未登录规则路由深链经 returnTo 登录后恢复到原分区与事件', async ({ page }) => {
  await mockApis(page)
  await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0)], traces: [traceFixture('event-new', 20)] })
  await page.route('**/api/v1/auth/login', route => json(route, { access_token: 'e2e-token', token_type: 'bearer' }))
  await page.route('**/api/v1/auth/profile', route => json(route, { id: 'u-1', username: 'workbench-tester', role: 'custom', menu_permissions: ['super_assistant'] }))
  // 每轮都从全新文档进入：清掉登录态后内存里的 auth store 不再残留
  const signIn = async (target: string) => {
    await page.goto('about:blank')
    await page.goto(`/#${target}`)
    await expect(page).toHaveURL(new RegExp(`#/login\\?returnTo=${encodeURIComponent(target)}$`))
    await page.getByLabel('用户名', { exact: true }).fill('fixture-user')
    await page.getByLabel('密码', { exact: true }).fill('fixture-password')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForURL((url: URL) => url.hash === `#${target}`)
  }
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await signIn('/super-assistant?ruleRouting=1&ruleRoutingTab=rules')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('tab', { name: '路由规则', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(dialog.getByRole('row').filter({ hasText: '规则甲' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  // 事件详情深链同样原样恢复：登录后直接进入该事件详情
  await page.evaluate(() => localStorage.clear())
  await signIn('/super-assistant?ruleRouting=1&autoloopEvent=event-new')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('tab', { name: '事件流水', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(dialog.getByRole('heading', { name: '通知事件 20', exact: true })).toBeVisible()
})

test('规则路由：行级更多菜单经 Portal 渲染，Esc 只关菜单并回焦，层级在弹窗之上', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0), ruleFixture('r-b', '规则乙', 1)] })
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=rules')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const row = dialog.getByRole('row').filter({ hasText: '规则甲' })
  const trigger = row.locator('[data-rule-routing-rule-more="r-a"]')
  await expect(row.getByRole('button', { name: '编辑', exact: true })).toBeVisible()
  await trigger.click()
  // Portal 菜单挂在弹窗 DOM 之外：从页面根定位
  const menu = page.locator('[data-rule-routing-rule-menu="r-a"]')
  await expect(menu).toBeVisible()
  // 层叠契约：菜单及其菜单项中心点的最上层元素属于菜单自身（盖在弹窗与遮罩之上，不被遮挡）
  expect(await receivesPointer(menu)).toBe(true)
  expect(await receivesPointer(menu.getByRole('button', { name: '下移 规则甲', exact: true }))).toBe(true)
  // 行面只留「编辑」和一个入口；调序 / 启停 / 删除的既有钩子保留在菜单内
  for (const hook of ['up', 'down', 'toggle', 'delete']) {
    await expect(row.locator(`[data-rule-routing-rule-${hook}="r-a"]`)).toHaveCount(0)
    await expect(menu.locator(`[data-rule-routing-rule-${hook}="r-a"]`)).toBeVisible()
  }
  await expect(menu.getByRole('button', { name: '上移 规则甲', exact: true })).toBeDisabled()
  await expect(menu.getByRole('button', { name: '下移 规则甲', exact: true })).toBeEnabled()
  // Esc 优先关闭最内层控件：只关菜单，弹窗保持，焦点回到触发按钮
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await expect(trigger).toBeFocused()
  // 键盘也能打开；点菜单外只收起菜单，不关闭弹窗
  await trigger.focus()
  await page.keyboard.press('Enter')
  await expect(menu).toBeVisible()
  await page.mouse.click(5, 400)
  await expect(menu).toHaveCount(0)
  await expect(dialog).toBeVisible()
  // 菜单内操作照常生效，并绑定读取到的版本
  await trigger.click()
  await menu.getByRole('button', { name: '停用', exact: true }).click()
  await expect(row.getByText(DISABLED_RULE)).toBeVisible()
  expect(api.rulePatches).toEqual([{ path: '/rules/r-a', body: { enabled: false, expectedVersion: 3 } }])
})

test('规则路由：新建默认停用；列表启用全量匹配规则须确认并携带 confirmAllMatch', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { rules: [{ ...ruleFixture('r-all', '全量兜底规则', 0), enabled: false, match: {} }] })
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=rules')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const row = (name: string) => dialog.getByRole('row').filter({ hasText: name })
  const confirm = page.getByRole('dialog', { name: '启用全量匹配规则？', exact: true })
  await expect(row('全量兜底规则').getByText(DISABLED_RULE)).toBeVisible()
  // 新建：即使没有填任何条件也默认停用，保存不弹确认
  await dialog.getByRole('button', { name: '新建规则', exact: true }).click()
  await dialog.getByRole('textbox', { name: '规则名称', exact: true }).fill('空条件新规则')
  await expectRuleNotEnabledInForm(dialog)
  await dialog.getByRole('button', { name: '保存规则', exact: true }).click()
  await expect(confirm).toHaveCount(0)
  await expect(row('空条件新规则').getByText(DISABLED_RULE)).toBeVisible()
  expect(api.ruleCreates).toEqual([expect.objectContaining({ name: '空条件新规则', enabled: false })])
  const created = api.rules.find(rule => rule.name === '空条件新规则')!
  // 保存后焦点回到刚保存那一行的「编辑」
  await expect(row('空条件新规则').getByRole('button', { name: '编辑', exact: true })).toBeFocused()
  // 列表启用全量匹配规则：先说明会接管哪些事件，取消按钮默认获焦，取消不发请求
  const { menu } = await openRuleMenu(page, dialog, created.id)
  await menu.getByRole('button', { name: '启用', exact: true }).click()
  await expect(confirm).toBeVisible()
  await expect(confirm).toContainText('空条件新规则')
  await expect(confirm.getByText(/会处理前面规则未匹配的所有事件/)).toBeVisible()
  await expect(confirm.getByRole('button', { name: '取消', exact: true })).toBeFocused()
  expect(await receivesPointer(confirm.getByRole('button', { name: '取消', exact: true }))).toBe(true)
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  await expect(confirm).toHaveCount(0)
  expect(api.rulePatches).toHaveLength(0)
  await expect(row('空条件新规则').getByText(DISABLED_RULE)).toBeVisible()
  await expect(row('空条件新规则').getByRole('button', { name: '编辑', exact: true })).toBeFocused()
  // 确认后携带 confirmAllMatch 与读取到的版本；同意标记只在请求里，不回显到规则
  const { menu: again } = await openRuleMenu(page, dialog, created.id)
  await again.getByRole('button', { name: '启用', exact: true }).click()
  await confirm.getByRole('button', { name: '确认启用', exact: true }).click()
  await expect(row('空条件新规则').getByText('已启用', { exact: true })).toBeVisible()
  await expect(row('空条件新规则').getByRole('button', { name: '编辑', exact: true })).toBeFocused()
  expect(api.rulePatches).toEqual([{ path: `/rules/${created.id}`, body: { enabled: true, expectedVersion: 1, confirmAllMatch: true } }])
  expect(api.rules.find(rule => rule.id === created.id)).not.toHaveProperty('confirmAllMatch')
})

test('规则路由：停用携带 expectedVersion 并可在弹窗内撤销；编辑放宽为全量匹配须确认', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, {
    rules: [ruleFixture('r-a', '规则甲', 0), { ...ruleFixture('r-b', '收窄规则', 1), match: { titleContains: '告警' } }],
  })
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=rules')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const row = (name: string) => dialog.getByRole('row').filter({ hasText: name })
  // 停用即时生效并携带读取到的版本；成功通知写明是哪条规则
  const { menu } = await openRuleMenu(page, dialog, 'r-a')
  await menu.getByRole('button', { name: '停用', exact: true }).click()
  await expect(row('规则甲').getByText(DISABLED_RULE)).toBeVisible()
  expect(api.rulePatches).toEqual([{ path: '/rules/r-a', body: { enabled: false, expectedVersion: 3 } }])
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '已停用「规则甲」' })).toBeVisible()
  await expect(row('规则甲').getByRole('button', { name: '编辑', exact: true })).toBeFocused()
  // 「撤销」是规则列表面板里的内联按钮（在弹窗焦点陷阱内，键盘可达），提示写明被停用的规则
  const undo = dialog.getByRole('button', { name: '撤销', exact: true })
  await expect(dialog.getByText('已停用「规则甲」', { exact: true })).toBeVisible()
  expect(await receivesPointer(undo)).toBe(true)
  await undo.click()
  await expect(row('规则甲').getByText('已启用', { exact: true })).toBeVisible()
  // 撤销绑定停用后的新版本
  expect(api.rulePatches.at(-1)).toEqual({ path: '/rules/r-a', body: { enabled: true, expectedVersion: 4 } })
  await expect(undo).toHaveCount(0)
  await expect(row('规则甲').getByRole('button', { name: '编辑', exact: true })).toBeFocused()
  // 编辑已启用的窄规则并清空条件 → 放宽为全量匹配：保存前确认；取消则保留草稿且不发请求
  await row('收窄规则').getByRole('button', { name: '编辑', exact: true }).click()
  const ruleName = dialog.getByRole('textbox', { name: '规则名称', exact: true })
  await expect(ruleName).toBeFocused()
  const titleContains = dialog.getByRole('textbox', { name: '标题包含', exact: true })
  await titleContains.fill('')
  await expect(dialog.getByText('这条规则没有匹配条件，会处理前面规则未匹配的所有事件', { exact: true })).toBeVisible()
  const confirm = page.getByRole('dialog', { name: '启用全量匹配规则？', exact: true })
  const patches = api.rulePatches.length
  await dialog.getByRole('button', { name: '保存规则', exact: true }).click()
  await expect(confirm).toBeVisible()
  await expect(confirm).toContainText('收窄规则')
  await expect(confirm.getByRole('button', { name: '取消', exact: true })).toBeFocused()
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  await expect(confirm).toHaveCount(0)
  expect(api.rulePatches).toHaveLength(patches)
  await expect(titleContains).toHaveValue('')
  await expect(ruleName).toHaveValue('收窄规则')
  await expect(ruleName).toBeFocused()
  await dialog.getByRole('button', { name: '保存规则', exact: true }).click()
  await confirm.getByRole('button', { name: '确认启用', exact: true }).click()
  await expect(row('收窄规则').getByText('已启用', { exact: true })).toBeVisible()
  await expect(row('收窄规则').getByRole('button', { name: '编辑', exact: true })).toBeFocused()
  const widened = api.rulePatches.at(-1)!
  expect(widened.path).toBe('/rules/r-b')
  expect(widened.body).toMatchObject({ name: '收窄规则', enabled: true, expectedVersion: 3, confirmAllMatch: true })
  // 条件确已清空：这条规则现在匹配全部入站事件
  expect(widened.body.match).toEqual({ fieldEquals: [] })
})

test('规则路由：保存与停用遇到版本冲突 412 不覆盖他人修改，保留输入并刷新列表', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0)] })
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=rules')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const row = (name: string) => dialog.getByRole('row').filter({ hasText: name })
  await row('规则甲').getByRole('button', { name: '编辑', exact: true }).click()
  const nameInput = dialog.getByRole('textbox', { name: '规则名称', exact: true })
  await nameInput.fill('基于旧版本的修改')
  // 编辑期间另一会话先保存了这条规则：版本 3 → 5
  Object.assign(api.rules[0], { name: '他人修改后的规则', version: 5 })
  await dialog.getByRole('button', { name: '保存规则', exact: true }).click()
  await expect(dialog.getByRole('alert').filter({ hasText: '规则已被更新' })).toBeVisible()
  // 输入不被覆盖；服务端保留他人的修改；提交绑定的是读取到的旧版本
  await expect(nameInput).toHaveValue('基于旧版本的修改')
  expect(api.rulePatches).toEqual([{ path: '/rules/r-a', body: expect.objectContaining({ name: '基于旧版本的修改', expectedVersion: 3 }) }])
  await expect(api.rules[0].name).toBe('他人修改后的规则')
  await dialog.getByRole('button', { name: '返回路由规则' }).click()
  await page.getByRole('dialog', { name: '放弃未保存的规则草稿？' }).getByRole('button', { name: '放弃草稿', exact: true }).click()
  await expect(row('他人修改后的规则')).toBeVisible()
  // 列表操作同样受版本保护：列表持有的版本落后时停用被拒，提示并刷新，不出现「撤销」
  Object.assign(api.rules[0], { version: 6 })
  const { menu } = await openRuleMenu(page, dialog, 'r-a')
  await menu.getByRole('button', { name: '停用', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('规则已变化')
  expect(api.rules[0].enabled).toBe(true)
  await expect(row('他人修改后的规则').getByText('已启用', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '撤销', exact: true })).toHaveCount(0)
})

test('助手研判：生效版本、试运行只读零写入、保存与恢复默认', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, {
    previewAction: 'ignore', decisions: [decisionFixture('untouched')],
    traces: [traceFixture('default-assessment', 20, {
      route: 'assistant', outcome: 'ignored', rule: null, action: 'ignore', decisionItemId: null,
      issueRef: null, reason: '常规结果回报，无需人工介入。', routingPromptVersion: 0,
    })],
  })
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=assistant')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  await expect(dialog.getByRole('heading', { name: '研判提示词', exact: true })).toBeVisible()
  await expect(dialog.getByText('内置提示词', { exact: true })).toBeVisible()
  // 提示词版本不再逐条显示在研判卡上：收进展开后的依据区，避免一排版本说明读起来像告警
  await expect(dialog.getByText('研判提示词：内置提示词')).toHaveCount(0)
  await dialog.locator('[data-rule-routing-edit-policy]').click()
  await expect(dialog.getByRole('heading', { name: '编辑研判提示词', exact: true })).toBeVisible()
  const prompt = dialog.getByRole('textbox', { name: '我的研判要求', exact: true })
  const sample = dialog.getByRole('textbox', { name: '脱敏样例 JSON', exact: true })
  const run = dialog.getByRole('button', { name: '试运行', exact: true })
  const submit = dialog.getByRole('button', { name: '保存并生效', exact: true })
  await expect(prompt).toBeFocused()
  await expect(submit).toBeDisabled()
  await prompt.fill('常规结果回报建议忽略并说明依据。')
  await expect(dialog.getByText('未保存更改', { exact: true })).toBeVisible()
  // 样例不是 JSON 对象：不发请求，定位回样例框
  await sample.fill('null')
  await run.click()
  await expect(sample).toBeFocused()
  await expect(dialog.getByRole('alert').filter({ hasText: '样例必须是 JSON 对象' })).toBeVisible()
  expect(api.policyPreviews).toHaveLength(0)
  const sampleEvent = { title: '每日巡检完成', body: '所有检查项通过。' }
  await sample.fill(JSON.stringify(sampleEvent))
  await run.click()
  const result = dialog.getByRole('status', { name: '试运行结果' })
  await expect(result).toContainText('建议忽略')
  await expect(result).toContainText('未保存草稿，基于v0；模型：model-judge')
  expect(api.policyPreviews).toEqual([{ expectedVersion: 0, promptText: '常规结果回报建议忽略并说明依据。', eventType: 'notification', sampleEvent }])
  // 定时任务样例按 eventType=schedule 试运行
  await dialog.getByRole('combobox', { name: '样例来源' }).click()
  await page.getByRole('option', { name: '定时任务', exact: true }).click()
  await expect(result).toHaveCount(0)
  await run.click()
  await expect(result).toContainText('建议忽略')
  expect(api.policyPreviews.at(-1)).toMatchObject({ expectedVersion: 0, eventType: 'schedule', sampleEvent })
  // 试运行只读：策略、规则、决策均未被写入，也不出现「已更新」的成功结果
  expect(api.policyPatches).toHaveLength(0)
  expect(api.ruleCreates).toHaveLength(0)
  expect(api.rulePatches).toHaveLength(0)
  expect(api.ruleDeletes).toHaveLength(0)
  expect(api.calls.filter(call => call.path !== '/routing-policy/preview')).toHaveLength(0)
  expect(api.policy).toMatchObject({ version: 0, promptText: null })
  await expect(page.getByText('研判提示词已更新', { exact: true })).toHaveCount(0)
  // 保存：带版本的条件更新，返回后生效版本显示为自定义提示词 v1，焦点回到「编辑研判提示词」
  await submit.click()
  await expect(page.getByText('研判提示词已更新', { exact: true })).toBeVisible()
  expect(api.policyPatches).toEqual([{ expectedVersion: 0, promptText: '常规结果回报建议忽略并说明依据。' }])
  expect(api.policy).toMatchObject({ version: 1, promptText: '常规结果回报建议忽略并说明依据。' })
  await expect(dialog.getByText('自定义提示词 v1', { exact: true })).toBeVisible()
  await expect(dialog.locator('[data-rule-routing-edit-policy]')).toBeFocused()
  // 恢复默认：说明影响范围，确认后以当前版本提交 promptText=null
  await dialog.locator('[data-rule-routing-edit-policy]').click()
  await dialog.getByRole('button', { name: '恢复默认', exact: true }).click()
  const restore = page.getByRole('dialog', { name: '恢复内置提示词？', exact: true })
  await expect(restore).toContainText('已开始的研判和历史记录不变')
  await restore.getByRole('button', { name: '恢复默认', exact: true }).click()
  await expect(page.getByText('已恢复内置提示词', { exact: true })).toBeVisible()
  expect(api.policyPatches.at(-1)).toEqual({ expectedVersion: 1, promptText: null })
  expect(api.policy).toMatchObject({ version: 2, promptText: null })
  await expect(dialog.getByText('内置提示词（v2）', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '恢复默认', exact: true })).toHaveCount(0)
  expect(api.policyPatches).toHaveLength(2)
})

test('助手研判：保存冲突 412 保留草稿可继续编辑；写入失败保留输入可重试；读取失败可重试', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { policyMutation: (_kind, _body, call) => call === 1 ? { status: 503 } : {} })
  let failPolicyRead = true
  await page.route('**/api/v2/super-assistant/autoloop/routing-policy', route => failPolicyRead && route.request().method() === 'GET'
    ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: '模拟策略读取中断' }) })
    : route.fallback())
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=assistant')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const edit = dialog.locator('[data-rule-routing-edit-policy]')
  // 读取失败：不把失败渲染成「内置提示词」，编辑入口禁用，可重试
  await expect(dialog.getByRole('alert').filter({ hasText: '研判提示词加载失败' })).toBeVisible()
  await expect(dialog.getByText('内置提示词', { exact: true })).toHaveCount(0)
  await expect(edit).toBeDisabled()
  failPolicyRead = false
  await dialog.getByRole('button', { name: '重试加载提示词' }).click()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await expect(dialog.getByText('内置提示词', { exact: true })).toBeVisible()
  await edit.click()
  const prompt = dialog.getByRole('textbox', { name: '我的研判要求', exact: true })
  const submit = dialog.getByRole('button', { name: '保存并生效', exact: true })
  const conflictAlert = dialog.getByRole('alert').filter({ hasText: /生效版本已变为/ })
  const draft = '关键信息缺失时，用具体问题提示核查。'
  await prompt.fill(draft)
  // 写入失败：输入保留，可直接重试
  await submit.click()
  await expect(dialog.getByRole('alert').filter({ hasText: '保存失败，输入已保留' })).toBeVisible()
  await expect(prompt).toHaveValue(draft)
  expect(api.policy).toMatchObject({ version: 0, promptText: null })
  // 重试前另一会话已保存新版本：按旧版本提交返回 412 并带回当前生效版本，草稿不被覆盖
  Object.assign(api.policy, { version: 1, promptText: '另一标签页保存的研判要求', updatedAt: autoloopAt, updatedBy: 'u-1' })
  await submit.click()
  await expect(conflictAlert).toContainText('你的输入未被覆盖')
  await expect(prompt).toHaveValue(draft)
  await expect(submit).toBeDisabled()
  expect(api.policyPatches.map(body => body.expectedVersion)).toEqual([0, 0])
  expect(api.policy.promptText).toBe('另一标签页保存的研判要求')
  // 保留草稿继续编辑：以当前版本重新提交
  await conflictAlert.getByRole('button', { name: '保留草稿继续编辑', exact: true }).click()
  await expect(conflictAlert).toHaveCount(0)
  await expect(prompt).toHaveValue(draft)
  await submit.click()
  await expect(page.getByText('研判提示词已更新', { exact: true })).toBeVisible()
  expect(api.policyPatches.at(-1)).toEqual({ expectedVersion: 1, promptText: draft })
  expect(api.policy).toMatchObject({ version: 2, promptText: draft })
  // 载入生效文本：放弃草稿，改用当前生效的文本
  await edit.click()
  await prompt.fill('这份草稿将被放弃。')
  Object.assign(api.policy, { version: 3, promptText: '再次被他人更新的研判要求' })
  await submit.click()
  await expect(conflictAlert).toContainText('自定义提示词 v3')
  await conflictAlert.getByRole('button', { name: '载入生效文本', exact: true }).click()
  await expect(conflictAlert).toHaveCount(0)
  await expect(prompt).toHaveValue('再次被他人更新的研判要求')
  expect(api.policyPatches.map(body => body.expectedVersion)).toEqual([0, 0, 1, 2])
})

// 试运行失败只按 HTTP status + detail.reason 映射原因（后端不回传模型原文）；任何失败都不产生写入。
// 今日额度用尽属于当天不会恢复的硬限制，提示不得让用户「稍后重试」。
for (const failure of [
  { status: 429, reason: 'daily_limit_reached', shows: /今日|今天|当日|本日|额度|次数|上限|用完/, never: /稍后重试/ },
  { status: 503, reason: 'model_unavailable', shows: /模型/, never: null },
  { status: 503, reason: 'model_call_failed', shows: /模型|调用/, never: null },
  { status: 502, reason: 'invalid_model_output', shows: /研判|结果/, never: null },
  { status: 422, reason: 'sample_event_too_large', shows: /样例/, never: null },
] as const) {
  test(`助手研判：试运行失败 ${failure.reason}（HTTP ${failure.status}）按原因提示且不写入`, async ({ page }) => {
    await seedAuth(page)
    await mockApis(page)
    const api = await mockAutoLoop(page, { previewFailure: { status: failure.status, reason: failure.reason } })
    await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=assistant')
    const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
    await dialog.locator('[data-rule-routing-edit-policy]').click()
    const prompt = dialog.getByRole('textbox', { name: '我的研判要求', exact: true })
    const draft = '事件明确要求人工确认时，建议转人工并写明待决定的问题。'
    await prompt.fill(draft)
    await dialog.getByRole('button', { name: '试运行', exact: true }).click()
    const error = dialog.getByRole('alert').filter({ hasText: failure.shows })
    await expect(error).toBeVisible()
    if (failure.never) await expect(error).not.toContainText(failure.never)
    // 不残留试运行结果，输入保留，服务端没有任何 provider 原文可回显
    await expect(dialog.getByRole('status', { name: '试运行结果' })).toHaveCount(0)
    await expect(prompt).toHaveValue(draft)
    expect(api.policyPreviews).toHaveLength(1)
    expect(api.policyPatches).toHaveLength(0)
    expect(api.ruleCreates).toHaveLength(0)
    expect(api.rulePatches).toHaveLength(0)
  })
}

test('规则路由：已应用条件逐项移除，并与查询及统计窗口保持一致', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0)], traces: [traceFixture('event-new', 20), traceFixture('event-old', 19)] })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const applied = appliedConditions(dialog)
  const lastQuery = () => Object.fromEntries(api.eventQueries.at(-1) ?? [])
  /** 等最近一次流水查询变为指定条件集：点击后的请求异步发出，不能在点击后立即读最后一次查询。 */
  const querySettles = (expected: Record<string, string>, absent: string[]) => expect.poll(() => {
    const query = lastQuery()
    return Object.entries(expected).every(([key, value]) => query[key] === value) && absent.every(key => !(key in query))
  }).toBe(true)
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true })).toBeVisible()
  await expect(applied).toHaveCount(0)
  // 首行下拉即时生效，并显示为可移除条件
  await dialog.getByRole('combobox', { name: '来源类型', exact: true }).click()
  await page.getByRole('option', { name: '外部通知', exact: true }).click()
  await expect(applied).toContainText('来源类型：外部通知')
  // 更多筛选：处理方下拉即时生效，来源系统经「筛选流水」提交
  await dialog.getByRole('button', { name: /更多筛选/ }).click()
  const advanced = advancedFilterForm(dialog)
  await advanced.getByRole('combobox', { name: '处理方', exact: true }).click()
  await page.getByRole('option', { name: '命中规则', exact: true }).click()
  await advanced.getByRole('textbox', { name: '来源系统', exact: true }).fill('fixture-source')
  await advanced.getByRole('button', { name: '筛选流水', exact: true }).click()
  await querySettles({ source: 'notification', route: 'rule', sourceSystem: 'fixture-source', limit: '20' }, ['cursor'])
  await expect(applied).toContainText('处理方：命中规则')
  await expect(applied).toContainText('来源系统：fixture-source')
  // 「更多筛选」旁的数量 = 首行两个下拉之外已应用的条件数
  await expect(dialog.getByRole('button', { name: /更多筛选/ })).toContainText('· 2')
  // 逐项移除：只清掉对应字段，其余条件与查询保持
  await removeCondition(dialog, '来源系统').click()
  await querySettles({ source: 'notification', route: 'rule', limit: '20' }, ['sourceSystem', 'cursor'])
  await expect(applied).not.toContainText('fixture-source')
  await expect(applied).toContainText('来源类型：外部通知')
  await expect(applied).toContainText('处理方：命中规则')
  await expect(dialog.getByRole('button', { name: /更多筛选/ })).toContainText('· 1')
  // 统计下钻带入原始时间窗与命中规则，均显示为可移除条件；时间窗原样进入查询
  const statsWindow = routingStatsFixture(7)
  await dialog.getByRole('tab', { name: '事件统计', exact: true }).click()
  await dialog.getByRole('button', { name: '查看 规则甲 的命中事件', exact: true }).click()
  await expect(dialog.getByRole('tab', { name: '事件流水', exact: true })).toHaveAttribute('aria-selected', 'true')
  await querySettles({ ruleId: 'r-a', since: statsWindow.since, until: statsWindow.until }, ['source', 'route', 'sourceSystem', 'cursor'])
  await expect(applied).toContainText('路由规则：规则甲')
  await expect(applied).toContainText('接收时间：')
  await expect(applied).not.toContainText('来源类型')
  // 移除命中规则：时间窗逐字符保持不变
  await removeCondition(dialog, '路由规则').click()
  await querySettles({ since: statsWindow.since, until: statsWindow.until }, ['ruleId', 'cursor'])
  await expect(applied).not.toContainText('规则甲')
  // 移除时间窗：起止一起清除；条件清空后列表回到未筛选
  await removeCondition(dialog, '接收时间').click()
  await expect(applied).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '查看详情 通知事件 20', exact: true })).toBeVisible()
  await querySettles({ limit: '20' }, ['since', 'until', 'ruleId', 'cursor'])
})

// 尺寸 × 主题：评审验收清单的 5 档宽度在明暗两种主题下核对筛选头排布、分区方向键、层叠命中与横向溢出。
for (const theme of ['light', 'dark'] as const) {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1024, height: 768 }, { width: 768, height: 1024 }, { width: 390, height: 844 }, { width: 320, height: 568 }]) {
    const desktop = viewport.width >= 768
    test(`规则路由：${viewport.width} 屏${theme === 'dark' ? '深色' : '浅色'}主题下筛选头${desktop ? '同排' : '折成 2×2'}、分区方向键与层级命中`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport)
      await seedAuth(page, 'admin', undefined, theme)
      await mockApis(page)
      await mockAutoLoop(page, { rules: [ruleFixture('r-a', '规则甲', 0), ruleFixture('r-b', '规则乙', 1)], traces: [traceFixture('event-new', 20), traceFixture('event-old', 19)] })
      await page.goto('/#/super-assistant?ruleRouting=1')
      const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
      const group = dialog.getByRole('group', { name: '筛选事件流水' })
      const source = group.getByRole('combobox', { name: '来源类型', exact: true })
      const outcome = group.getByRole('combobox', { name: '处理状态', exact: true })
      const more = group.getByRole('button', { name: /更多筛选/ })
      const refresh = group.getByRole('button', { name: '刷新事件流水', exact: true })
      const controls = [source, outcome, more, refresh]
      // 主题令牌生效：深色类名与主题一致，弹窗背景取自 var(--popover)
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark')
      expect(await dialog.evaluate(element => {
        const probe = document.createElement('span')
        probe.style.backgroundColor = 'var(--popover)'
        element.appendChild(probe)
        const expected = getComputedStyle(probe).backgroundColor
        probe.remove()
        return getComputedStyle(element).backgroundColor === expected
      })).toBe(true)
      // 首行只保留来源 / 处理状态：处理方与路由规则不在「筛选事件流水」组内，工具栏没有「新建规则」
      await expect(group.getByRole('combobox')).toHaveText(['全部来源', '全部处理状态'])
      await expect(group.getByRole('combobox', { name: '处理方', exact: true })).toHaveCount(0)
      await expect(group.getByRole('combobox', { name: '路由规则', exact: true })).toHaveCount(0)
      await expect(dialog.getByRole('tabpanel', { name: '事件流水' }).getByRole('button', { name: '新建规则', exact: true })).toHaveCount(0)
      if (desktop) {
        // ≥768：四个控件同一排（中心线对齐，容差 2px），筛选头高 48px（容差 4px）
        const centers = await Promise.all(controls.map(centerY))
        for (const center of centers) expect(Math.abs(center - centers[0])).toBeLessThanOrEqual(2)
        const header = (await group.boundingBox())!
        expect(Math.abs(header.height - 48)).toBeLessThanOrEqual(4)
        // 展开高级筛选不改变筛选头自身高度（展开内容在其下方通栏显示）
        await more.click()
        await expect(advancedFilterForm(dialog)).toBeVisible()
        expect(Math.abs((await group.boundingBox())!.height - header.height)).toBeLessThanOrEqual(2)
        await more.click()
        await expect(advancedFilterForm(dialog)).toHaveCount(0)
      } else {
        // <768：有意折成 2×2 触控栅格：控件高 ≥44px、互不重叠、完整落在弹窗内
        const boxes = await Promise.all(controls.map(control => control.boundingBox()))
        expect(boxes.every(Boolean)).toBe(true)
        const [sourceBox, outcomeBox, moreBox, refreshBox] = boxes as NonNullable<(typeof boxes)[number]>[]
        const dialogBox = (await dialog.boundingBox())!
        for (const box of boxes as NonNullable<(typeof boxes)[number]>[]) {
          expect(box.height, '触控目标高度').toBeGreaterThanOrEqual(43)
          expect(box.x).toBeGreaterThanOrEqual(dialogBox.x - 1)
          expect(box.x + box.width).toBeLessThanOrEqual(dialogBox.x + dialogBox.width + 1)
        }
        expect(Math.abs(sourceBox.y + sourceBox.height / 2 - (outcomeBox.y + outcomeBox.height / 2))).toBeLessThanOrEqual(2)
        expect(Math.abs(moreBox.y + moreBox.height / 2 - (refreshBox.y + refreshBox.height / 2))).toBeLessThanOrEqual(2)
        expect(outcomeBox.x).toBeGreaterThanOrEqual(sourceBox.x + sourceBox.width)
        expect(refreshBox.x).toBeGreaterThanOrEqual(moreBox.x + moreBox.width)
        expect(moreBox.y).toBeGreaterThanOrEqual(sourceBox.y + sourceBox.height)
      }
      // 四个控件与关闭按钮都可命中（未被遮挡或裁切）；弹窗、页面与筛选组均无整体横向滚动
      for (const control of [...controls, dialog.getByRole('button', { name: '关闭', exact: true })]) {
        expect(await receivesPointer(control)).toBe(true)
      }
      expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      expect(await group.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      await page.screenshot({ path: testInfo.outputPath(`rule-routing-${viewport.width}-${theme}.png`) })
      // 分区方向与方向键一致：桌面纵向用上下键，窄屏横向用左右键；分区栏单列（桌面）或单行可滚动（窄屏）
      const nav = dialog.getByRole('tablist', { name: '规则路由分区' })
      const eventsTab = dialog.getByRole('tab', { name: '事件流水', exact: true })
      const rulesTab = dialog.getByRole('tab', { name: '路由规则', exact: true })
      const statsTab = dialog.getByRole('tab', { name: '事件统计', exact: true })
      await expect(nav).toHaveAttribute('aria-orientation', desktop ? 'vertical' : 'horizontal')
      const offsets = await Promise.all([eventsTab, rulesTab, dialog.getByRole('tab', { name: '助手研判', exact: true }), statsTab].map(desktop ? centerX : centerY))
      for (const offset of offsets) expect(Math.abs(offset - offsets[0])).toBeLessThanOrEqual(1)
      await eventsTab.focus()
      await page.keyboard.press(desktop ? 'ArrowDown' : 'ArrowRight')
      await expect(rulesTab).toBeFocused()
      await page.keyboard.press(desktop ? 'ArrowUp' : 'ArrowLeft')
      await expect(eventsTab).toBeFocused()
      await page.keyboard.press('End')
      await expect(statsTab).toBeFocused()
      // 窄屏分区栏可横向滚动：选中项自动进入可视区
      expect(await receivesPointer(statsTab)).toBe(true)
      await page.keyboard.press('Home')
      await expect(eventsTab).toBeFocused()
      // 行级「更多」菜单经 Portal 渲染，两种主题下都盖在弹窗之上
      await rulesTab.click()
      const { menu, trigger } = await openRuleMenu(page, dialog, 'r-a')
      expect(await receivesPointer(menu)).toBe(true)
      expect(await receivesPointer(menu.getByRole('button', { name: '下移 规则甲', exact: true }))).toBe(true)
      await page.keyboard.press('Escape')
      await expect(menu).toHaveCount(0)
      await expect(trigger).toBeFocused()
      expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    })
  }
}

test('AutoLoop 模拟：重复通知去重后事件流水仅一条', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  // 同一 eventId 二次入站被服务端去重：回执仅一条，流水按服务端事实渲染单行
  // （真实去重行为由 autoloop_stack 真实 DB 用例验证，此处锁定前端不重复渲染契约）
  const api = await mockAutoLoop(page, { traces: [traceFixture('dedup-trace', 20, {
    title: '重复通知只留一条', source: { kind: 'notification', system: 'fixture-source', ref: 'dup-ref' },
  })] })
  await page.goto('/#/super-assistant?ruleRouting=1')
  const dialog = page.getByRole('dialog', { name: '规则路由', exact: true })
  const table = dialog.getByRole('table', { name: '事件流水' })
  await expect(table).toBeVisible()
  await expect(table.getByRole('row')).toHaveCount(2)
  await expect(table.getByRole('button', { name: '查看详情 重复通知只留一条', exact: true })).toHaveCount(1)
  await expect(dialog.getByRole('button', { name: '下一页', exact: true })).toBeDisabled()
  expect(api.eventQueries.every(query => !query.has('cursor'))).toBe(true)
})

test('AutoLoop 模拟：仅显示待决策、按优先级排序，提交或关闭后移出待办', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.addInitScript(() => { Object.defineProperty(window.crypto, 'randomUUID', { value: undefined, configurable: true }) })
  const api = await mockAutoLoop(page, { decisions: [
    decisionFixture('low', { priority: 'low', createdAt: '2026-11-13T08:00:00Z' }),
    decisionFixture('high-new', { createdAt: '2026-11-14T09:00:00Z' }), decisionFixture('high-old'),
    decisionFixture('pending', { status: 'pending_dispatch', writebackSteps: [{ id: 'queued-comment', kind: 'comment', state: 'never_sent' }] }), decisionFixture('sending', { status: 'sending' }),
    decisionFixture('unknown', { status: 'writeback_unknown' }), decisionFixture('failed', { status: 'writeback_failed' }),
    decisionFixture('history', { status: 'completed', resolution: { kind: 'completed', optionId: 'continue', optionLabel: '继续当前方案', freeText: '历史补充', actor: 'fixture-user', at: autoloopAt } }),
  ] })
  await page.goto('/#/super-assistant')
  const menu7 = await openChatActionsMenu(page)
  await menu7.locator('[data-ctx-item="decisions"]').click()
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  const cards = dialog.getByRole('region', { name: '事项列表' }).getByRole('button')
  await expect(cards).toHaveCount(3)
  await expect(cards.nth(0)).toContainText('决策 high-old')
  await expect(cards.nth(1)).toContainText('决策 high-new')
  await expect(cards.nth(2)).toContainText('决策 low')
  // 列表项用等待时长代替绝对时间；优先级只给高优先级加标识
  await expect(cards.nth(0)).toContainText(/已等待 \d+ 天/)
  await expect(cards.nth(0)).toContainText('高优先级')
  await expect(cards.nth(2)).not.toContainText('优先级')
  await cards.first().click()
  await expect(dialog.getByRole('heading', { name: '待你决定', exact: true })).toBeVisible()
  const reply = dialog.getByRole('textbox', { name: '其他答复（可选）', exact: true })
  await expect(reply).toBeVisible()
  await expect(dialog.getByText('推荐', { exact: true })).toHaveCount(0)
  // 底栏如实说明将提交什么：未选、只选方案、文字替代方案三种状态
  await expect(dialog.getByText('请选择一个方案，或写下答复', { exact: true })).toBeVisible()
  await dialog.getByRole('radio', { name: '继续当前方案', exact: true }).check()
  await expect(dialog.getByText('将提交：继续当前方案', { exact: true })).toBeVisible()
  await reply.fill('确认继续，保留对账')
  await expect(dialog.getByText('将提交：你的答复（替代所选方案）', { exact: true })).toBeVisible()
  await expect(dialog.getByText('提交的是这段文字，不会带上已选的「继续当前方案」。', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '提交决定', exact: true }).click()
  // 提交结果写明提交的内容，而不是系统口吻的「已收到」
  await expect(page.getByText('已提交决定', { exact: true })).toBeVisible()
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '确认继续，保留对账' })).toHaveCount(1)
  await expect(page).toHaveURL(/decisions=1/)
  await expect(cards).toHaveCount(2)
  await expect(cards.filter({ hasText: '决策 high-old' })).toHaveCount(0)
  const heading = dialog.getByRole('heading', { name: /^待决策/ })
  await expect(heading).toHaveText(/待决策\s*2/)
  await expect(heading).toBeFocused()
  await expect(dialog.getByRole('tablist')).toHaveCount(0)
  await expect(dialog.getByText(/需关注|处理记录/)).toHaveCount(0)
  expect(api.calls.filter(call => call.path.endsWith('/decide'))).toHaveLength(1)
  const submitted = api.calls.find(call => call.path.endsWith('/decide'))!.body
  expect(submitted).toMatchObject({ expectedContentVersion: 2, optionId: 'continue', freeText: '确认继续，保留对账' })
  expect(submitted.idempotencyKey).toEqual(expect.any(String))

  await cards.filter({ hasText: '决策 high-new' }).click()
  await confirmDecisionClosure(page)
  await expect(page.getByText('已关闭此事项', { exact: true })).toBeVisible()
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText('决策 low')
  await expect(heading).toHaveText(/待决策\s*1/)
  await expect(page.getByRole('dialog')).toHaveCount(1)
  expect(api.calls.filter(call => call.path.endsWith('/mark-handled'))).toHaveLength(1)
  const handled = api.calls.find(call => call.path.endsWith('/mark-handled'))!
  expect(handled.path).toBe('/decision-items/high-new/mark-handled')
  expect(Object.keys(handled.body).sort()).toEqual(['expectedContentVersion', 'idempotencyKey'])

  await cards.first().click()
  await confirmDecisionClosure(page)
  await expect(cards).toHaveCount(0)
  await expect(dialog.getByText('当前没有需要你决定的事项。', { exact: true })).toBeVisible()
  await expect(heading).toHaveText(/待决策\s*0/)
  expect(new Set(api.decisionQueries.map(query => query.get('status')))).toEqual(new Set(['open']))
})

for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
  test(`AutoLoop 模拟：${viewport.width}px 首屏决策、固定操作栏与关闭确认焦点`, async ({ page }) => {
    await seedAuth(page)
    await mockApis(page)
    const api = await mockAutoLoop(page, { decisions: [decisionFixture('layout', {
      options: [{ id: 'continue', label: '继续当前方案（推荐）' }, { id: 'revise', label: '修改方案' }],
      recommendedOptionId: 'continue', untrustedOriginal: { content: '仅供参考的长原文。'.repeat(400) },
    })] })
    await page.setViewportSize(viewport)
    await page.goto('/#/super-assistant?decision=layout')
    const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
    const submit = dialog.getByRole('button', { name: '提交决定', exact: true })
    // 方案须完整落在视口内：默认的 toBeInViewport() 只要 1px 相交就算通过
    await expect(dialog.getByRole('radio', { name: '继续当前方案（推荐）', exact: true })).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByText('推荐', { exact: true })).toHaveCount(0)
    await expect(dialog.getByRole('region', { name: '外部原始内容' })).toHaveCount(0)
    await expect(submit).toBeInViewport()
    const pointerHits = () => submit.evaluate(element => {
      const box = element.getBoundingClientRect()
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      return !!top && element.contains(top)
    })
    const reply = dialog.getByRole('textbox', { name: '其他答复（可选）', exact: true })
    await reply.fill('请保留此答复')
    await expect(submit).toBeEnabled()
    await expect.poll(pointerHits).toBe(true)
    const close = dialog.getByRole('button', { name: '关闭此事项', exact: true })
    await close.click()
    const confirmation = page.getByRole('dialog', { name: '关闭此事项？', exact: true })
    await expect(confirmation.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await expect.poll(() => confirmation.evaluate(element => getComputedStyle(element).opacity)).toBe('1')
    await expect(confirmation).toContainText('无法在这里恢复')
    expect(api.calls).toHaveLength(0)
    await confirmation.getByRole('button', { name: '取消', exact: true }).click()
    await expect(close).toBeFocused()
    await expect(reply).toHaveValue('请保留此答复')
    await close.click()
    await expect(confirmation).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(confirmation).toHaveCount(0)
    await expect(dialog).toBeVisible()
    await expect(close).toBeFocused()
    await close.click()
    await expect(confirmation.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await expect.poll(() => confirmation.evaluate(element => getComputedStyle(element).opacity)).toBe('1')
    const backdropPoint = { x: 5, y: viewport.height / 2 }
    await expect.poll(() => confirmation.evaluate((element, { x, y }) => {
      const hit = document.elementFromPoint(x, y)
      return !!hit && !element.contains(hit) && getComputedStyle(hit).zIndex === getComputedStyle(element).zIndex
    }, backdropPoint)).toBe(true)
    await page.mouse.click(backdropPoint.x, backdropPoint.y)
    await expect(confirmation).toHaveCount(0)
    await expect(close).toBeFocused()
    await expect(reply).toHaveValue('请保留此答复')
    expect(api.calls).toHaveLength(0)
    await dialog.getByTestId('decision-detail-scroll').evaluate(element => { element.scrollTop = element.scrollHeight })
    await expect(submit).toBeInViewport()
    await expect.poll(pointerHits).toBe(true)
    await dialog.getByText('原始内容', { exact: true }).click()
    const original = dialog.getByRole('region', { name: '外部原始内容' })
    await expect(original).toContainText('仅供参考的长原文')
    // 原文不再限高：跟随外层滚动，而不是在框内再滚一次
    expect(await original.locator('pre').evaluate(element => getComputedStyle(element).maxHeight)).toBe('none')
  })
}

// 真实长度的事项：背景 400 字以上、问题 200 字以上、三个各 60 字以上的方案。
// 上面的「首屏决策」用例夹具很短，发现不了方案被挤出首屏的问题。
const longDecision = (id: string): DecisionItem => decisionFixture(id, {
  title: '选择线上验证「登记成功 201」的验收方式',
  factsSummary: '修复已部署，但公网唯一的 MySQL 源连接只发现一张已被登记的表，走不到被修复的「登记成功 201」代码路径，因此需要人工选择验收方式。'.repeat(7),
  question: '修复已上线但缺少可新登记的源表，导致「登记成功 201」路径无法线上验证，请选择本次验收方式：是在公网源新建一张带主键的探针表并由助手用内置浏览器登记验证，还是提供一组服务器可达的 MySQL/PostgreSQL 源凭据用于完整走通登记成功路径，或者直接以修复前后各一次请求的真实 A/B 结果作为验收证据，不再新增任何公网变更。请结合当前风险与可用的环境条件作出选择，所选方式将作为本次修复的最终验收结论；如需补充说明，可在下方填写。',
  options: [
    { id: 'evidence', label: '以现有证据验收：采用真实 PostgreSQL 16 + 生产会话配置的 A/B 结果（修复前 500、修复后 201），不再新增公网变更' },
    { id: 'probe', label: '在公网 MySQL 源新建一张带主键的探针表（如 e2e_probe），由助手用内置浏览器登记验证，验证完成后立即清理这张探针表' },
    { id: 'credentials', label: '提供一组服务器可达的 MySQL/PostgreSQL 源凭据，用于完整走通「登记成功 201」这条代码路径，并逐一核对接口返回结果' },
  ],
  recommendedOptionId: 'evidence',
})

for (const viewport of [{ width: 1366, height: 768 }, { width: 1280, height: 720 }]) {
  test(`AutoLoop 模拟：${viewport.width}px 真实长度的事项首屏即可选择方案，背景截断可展开`, async ({ page }) => {
    await seedAuth(page)
    await mockApis(page)
    const item = longDecision('long')
    expect(item.factsSummary.length).toBeGreaterThanOrEqual(400)
    expect(item.question.length).toBeGreaterThanOrEqual(200)
    expect(item.options.every(option => option.label.length >= 60)).toBe(true)
    await mockAutoLoop(page, { decisions: [item] })
    await page.setViewportSize(viewport)
    await page.goto('/#/super-assistant?decision=long')
    const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
    // 推荐是醒目的徽章，固定在方案行首，不随正文折行漂移
    const recommended = dialog.getByRole('radio', { name: /^助手推荐/ })
    await expect(recommended).toHaveCount(1)
    // 首个方案完整落在视口内且可点击，而不是只有 1px 相交
    await expect(recommended).toBeInViewport({ ratio: 1 })
    await expect.poll(() => receivesPointer(recommended)).toBe(true)
    // 方案排在背景之前；背景默认露出三行，可展开
    const question = dialog.getByRole('region', { name: '待决定问题' })
    const background = dialog.getByRole('region', { name: '背景与详情' })
    expect((await question.boundingBox())!.y).toBeLessThan((await background.boundingBox())!.y)
    await background.getByRole('button', { name: '展开', exact: true }).click()
    await expect(background.getByRole('button', { name: '收起', exact: true })).toBeVisible()
  })
}

test('AutoLoop 模拟：待办恰好一项时自动进入并把焦点放到详情区，多项时保留总览', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { decisions: [decisionFixture('solo')] })
  await page.goto('/#/super-assistant')
  let menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="decisions"]').click()
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  // 单项：不必再点一次，直接进入详情；地址栏随之可回溯
  await expect(dialog.getByRole('heading', { name: '决策 solo', exact: true })).toBeVisible()
  await expect(page).toHaveURL(/decision=solo/)
  // 初始焦点离开刷新按钮，落在详情区
  await expect(dialog.getByTestId('decision-detail-scroll')).toBeFocused()
  await expect(dialog.getByRole('button', { name: '刷新决策事项', exact: true })).not.toBeFocused()
  expect(api.calls).toHaveLength(0)

  // 多项：桌面端保留总览；右栏空态给出下一步，而不是一行「未选择事项」
  api.decisions.push(decisionFixture('second'))
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="decisions"]').click()
  await expect(dialog.getByRole('heading', { name: /^待决策/ })).toHaveText(/待决策\s*2/)
  await expect(page).toHaveURL(/decisions=1/)
  await expect(dialog.getByRole('heading', { name: '选择一个事项', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '刷新决策事项', exact: true })).not.toBeFocused()
  await dialog.getByRole('button', { name: '处理最紧急的事项', exact: true }).click()
  // 同优先级、同创建时间按 id 稳定排序：second 排在 solo 之前
  await expect(page).toHaveURL(/decision=second/)
})

test('AutoLoop 模拟：有未提交内容时三条关闭路径都先确认，确认前不写入', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { decisions: [decisionFixture('draft')] })
  await page.goto('/#/super-assistant?decision=draft')
  // 嵌套确认框打开期间，外层弹窗被标为 aria-hidden（读屏只读最上层）；这里要在外层仍可见时继续断言草稿
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true, includeHidden: true })
  await dialog.getByRole('radio', { name: '继续当前方案', exact: true }).check()
  const reply = dialog.getByRole('textbox', { name: '其他答复（可选）', exact: true })
  await reply.fill('先按方案二执行')
  const confirmation = page.getByRole('dialog', { name: '还有未提交的决定', exact: true })
  const keepEditing = confirmation.getByRole('button', { name: '继续编辑', exact: true })

  // Esc：先确认；初始焦点在「继续编辑」，避免误按回车就丢稿
  await page.keyboard.press('Escape')
  await expect(confirmation).toContainText('关闭后，刚才的选择和答复不会保存。')
  await expect(keepEditing).toBeFocused()
  await expect(dialog).toBeVisible()
  // 再按 Esc 只关确认框：草稿与焦点都回到原处
  await page.keyboard.press('Escape')
  await expect(confirmation).toHaveCount(0)
  await expect(reply).toBeFocused()
  await expect(reply).toHaveValue('先按方案二执行')
  await expect(dialog.getByRole('radio', { name: '继续当前方案', exact: true })).toBeChecked()

  // 遮罩：同样先确认；「继续编辑」保留草稿
  await page.mouse.click(5, 300)
  await expect(confirmation).toBeVisible()
  await keepEditing.click()
  await expect(confirmation).toHaveCount(0)
  await expect(reply).toHaveValue('先按方案二执行')

  // 右上角关闭：点了「放弃并关闭」才真正关闭
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(confirmation).toBeVisible()
  expect(api.calls).toHaveLength(0)
  await confirmation.getByRole('button', { name: '放弃并关闭', exact: true }).click()
  await expect(confirmation).toHaveCount(0)
  await expect(dialog).toHaveCount(0)
  expect(api.calls).toHaveLength(0)
})

test('AutoLoop 模拟：手动刷新期间按钮转圈并声明忙碌，请求返回后恢复', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockAutoLoop(page, { decisions: [decisionFixture('refresh')] })
  let release = () => {}
  const waiting = new Promise<void>(resolve => { release = resolve })
  let delayed = false
  await page.route(/\/autoloop\/decision-items\?/, async route => {
    if (delayed) await waiting
    await route.fallback()
  })
  await page.goto('/#/super-assistant?decision=refresh')
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  const refresh = dialog.getByRole('button', { name: '刷新决策事项', exact: true })
  await expect(dialog.getByRole('heading', { name: '决策 refresh', exact: true })).toBeVisible()
  delayed = true
  await refresh.click()
  await expect(refresh).toHaveAttribute('aria-busy', 'true')
  await expect(refresh.locator('svg')).toHaveClass(/animate-spin/)
  release()
  await expect(refresh).not.toHaveAttribute('aria-busy', 'true')
  await expect(refresh.locator('svg')).not.toHaveClass(/animate-spin/)
})

test('AutoLoop 模拟：静默轮询发现内容更新时保留草稿，所选方案被移除时才作废该选择', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { decisions: [decisionFixture('polling-options')] })
  await page.clock.install()
  await page.goto('/#/super-assistant?decision=polling-options')
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  const kept = dialog.getByRole('radio', { name: '继续当前方案', exact: true })
  const reply = dialog.getByRole('textbox', { name: '其他答复（可选）', exact: true })
  await kept.check()
  await reply.fill('保留这份补充')
  // 方案仍在：选择与文字都保留，只在固定的操作栏提示确认
  api.decisions[0] = { ...api.decisions[0], contentVersion: 3, question: '补充新的决定信息', updatedAt: '2026-11-14T08:03:00Z' }
  await page.clock.fastForward(10000)
  await expect(dialog.getByRole('region', { name: '待决定问题' })).toContainText('补充新的决定信息')
  await expect(kept).toBeChecked()
  await expect(reply).toHaveValue('保留这份补充')
  await expect(dialog.getByRole('status')).toContainText('事项内容已更新，请确认你的答复仍然适用')
  // 用户改过草稿后提示退场
  await reply.fill('保留这份补充。')
  await expect(dialog.getByRole('status')).toHaveCount(0)
  // 所选方案被移除：选择作废并说明原因，文字答复仍可提交
  api.decisions[0] = { ...api.decisions[0], contentVersion: 4, options: [{ id: 'revise', label: '修改方案' }], updatedAt: '2026-11-14T08:04:00Z' }
  await page.clock.fastForward(10000)
  await expect(dialog.getByRole('radio', { name: '继续当前方案', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('radio', { name: '修改方案', exact: true })).not.toBeChecked()
  await expect(reply).toHaveValue('保留这份补充。')
  await expect(dialog.getByRole('status')).toContainText('之前选择的方案已不存在，请重新选择')
  await expect(dialog.getByRole('button', { name: '提交决定', exact: true })).toBeEnabled()
  expect(api.calls).toHaveLength(0)
})

test('AutoLoop 模拟：深色主题下选中项里的高优先级徽章保持可读', async ({ page }) => {
  await seedAuth(page, 'admin', undefined, 'dark')
  await mockApis(page)
  await mockAutoLoop(page, { decisions: [decisionFixture('dark-badge')] })
  await page.goto('/#/super-assistant?decision=dark-badge')
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  const badge = dialog.getByRole('region', { name: '事项列表' }).getByText('高优先级', { exact: true })
  await expect(badge).toBeVisible()
  // 徽章文字与自身底色的对比度（无障碍 AA 要求正文 ≥ 4.5:1）
  const contrast = await badge.evaluate(element => {
    const luminance = (color: string) => {
      const [r, g, b] = color.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(channel => {
        const s = channel / 255
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const style = getComputedStyle(element)
    const [light, dark] = [luminance(style.color), luminance(style.backgroundColor)].sort((a, b) => b - a)
    return (light + 0.05) / (dark + 0.05)
  })
  expect(contrast).toBeGreaterThanOrEqual(4.5)
})

test('AutoLoop 模拟：静默轮询保留答复、焦点和提交资格，内容更新时保留草稿并提示确认', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { decisions: [decisionFixture('polling', { options: [] })] })
  await page.clock.install()
  await page.goto('/#/super-assistant?decision=polling')
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  const reply = dialog.getByRole('textbox', { name: '你的答复', exact: true })
  const submit = dialog.getByRole('button', { name: '提交决定', exact: true })
  await reply.fill('继续处理所需信息')
  let release = () => {}
  const waiting = new Promise<void>(resolve => { release = resolve })
  let requested = false
  await page.route('**/api/v2/super-assistant/autoloop/decision-items/polling', async route => {
    requested = true
    await waiting
    await route.fallback()
  })
  await page.clock.fastForward(10000)
  await expect.poll(() => requested).toBe(true)
  await expect(reply).toBeFocused()
  await expect(reply).toHaveValue('继续处理所需信息')
  await expect(submit).toBeEnabled()
  release()
  await expect(reply).toHaveValue('继续处理所需信息')
  await expect(reply).toBeFocused()
  api.decisions[0] = { ...api.decisions[0], contentVersion: 3, question: '补充新的决定信息', updatedAt: '2026-11-14T08:03:00Z' }
  await page.clock.fastForward(10000)
  await expect(dialog.getByRole('region', { name: '待决定问题' })).toContainText('补充新的决定信息')
  // 后台更新不再清空正在填写的内容：提示放在固定的操作栏里，由用户确认答复是否仍适用
  await expect(reply).toHaveValue('继续处理所需信息')
  await expect(reply).toBeFocused()
  await expect(submit).toBeEnabled()
  await expect(dialog.getByRole('status')).toContainText('事项内容已更新，请确认你的答复仍然适用')
  expect(api.calls).toHaveLength(0)
})

test('AutoLoop 模拟：412 内容更新清空选择，重新阅读后以新版本提交', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, {
    decisions: [decisionFixture('versioned')],
    mutation: (item, _kind, _body, call) => call === 1
      ? { status: 412, detail: '内容版本已变化', item: { ...item, contentVersion: 3, question: '更新后的待决定问题', updatedAt: '2026-11-14T08:02:00Z' } }
      : {},
  })
  await page.goto('/#/super-assistant?decision=versioned')
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  await dialog.getByRole('radio', { name: '继续当前方案', exact: true }).check()
  await dialog.getByRole('textbox', { name: '其他答复（可选）' }).fill('旧版补充')
  await dialog.getByRole('button', { name: '提交决定', exact: true }).click()
  await expect(dialog.getByText('更新后的待决定问题', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('status').filter({ hasText: '事项内容已更新' })).toContainText('请重新阅读问题并确认答复')
  await expect(dialog.getByRole('radio', { name: '继续当前方案', exact: true })).not.toBeChecked()
  await expect(dialog.getByRole('textbox', { name: '其他答复（可选）' })).toHaveValue('')
  await expect(dialog.getByRole('button', { name: '提交决定', exact: true })).toBeDisabled()
  expect(api.calls).toHaveLength(1)
  await dialog.getByRole('textbox', { name: '其他答复（可选）' }).fill('重新阅读后的补充')
  await dialog.getByRole('button', { name: '提交决定', exact: true }).click()
  await expect(page.getByText('已提交决定', { exact: true })).toBeVisible()
  await expect(dialog.getByText('当前没有需要你决定的事项。', { exact: true })).toBeVisible()
  expect(api.calls).toHaveLength(2)
  expect(api.calls[0].body.expectedContentVersion).toBe(2)
  expect(api.calls[1].body).toMatchObject({ expectedContentVersion: 3, freeText: '重新阅读后的补充' })
  expect(api.calls[1].body).not.toHaveProperty('optionId')
  expect(api.calls[1].body.idempotencyKey).not.toBe(api.calls[0].body.idempotencyKey)
})

test('AutoLoop 模拟：断线关闭重开后核实原提交，核实中不重复发送', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  let release = () => {}
  const pending = new Promise<void>(resolve => { release = resolve })
  const api = await mockAutoLoop(page, {
    decisions: [decisionFixture('retry')],
    mutation: (item, _kind, _body, call) => call === 1
      ? { disconnect: true, item: { ...item, contentVersion: 3, status: 'pending_dispatch', updatedAt: '2026-11-14T08:01:00Z' } }
      : { status: 200, delay: pending, item: { ...item, contentVersion: 4, status: 'completed', alreadyProcessed: true, updatedAt: '2026-11-14T08:02:00Z' } },
  })
  await page.goto('/#/super-assistant?decision=retry')
  const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  const verify = dialog.getByRole('button', { name: '核实上次提交', exact: true })
  await dialog.getByRole('radio', { name: '继续当前方案', exact: true }).check()
  await dialog.getByRole('textbox', { name: '其他答复（可选）' }).fill('保留这份原答复')
  await dialog.getByRole('button', { name: '提交决定', exact: true }).click()
  await expect(verify).toBeEnabled()
  await expect(page.getByText('已提交决定', { exact: true })).toHaveCount(0)
  // 提交结果未确认时草稿已交出去：关闭弹窗直接放行，不弹「未提交」确认
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  const retryMenu = await openChatActionsMenu(page)
  await retryMenu.locator('[data-ctx-item="decisions"]').click()
  await expect(dialog.getByRole('heading', { name: /^待决策/ })).toHaveText(/待决策\s*0/)
  await dialog.getByRole('region', { name: '未核实的提交' }).getByRole('button', { name: '决策 retry', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '关闭此事项', exact: true })).toHaveCount(0)
  try {
    await verify.click()
    await expect.poll(() => api.calls.length).toBe(2)
    await expect(dialog.getByRole('status').filter({ hasText: '正在确认提交' })).toBeVisible()
    await expect(verify).toHaveCount(0)
    await page.keyboard.press('Enter')
    expect(api.calls).toHaveLength(2)
    expect(api.calls[1]).toEqual(api.calls[0])
    expect(api.calls[1].body).toMatchObject({ expectedContentVersion: 2, optionId: 'continue', freeText: '保留这份原答复', idempotencyKey: expect.any(String) })
  } finally {
    release()
  }
  await expect(page.getByText('已提交决定', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(/decisions=1/)
  await expect(dialog.getByRole('region', { name: '未核实的提交' })).toHaveCount(0)
  await expect(dialog.getByText('当前没有需要你决定的事项。', { exact: true })).toBeVisible()
  expect(api.decisions[0].contentVersion).toBe(4)
  expect(api.calls).toHaveLength(2)
})

for (const { status, resultingStatus } of [
  { status: 412, resultingStatus: 'pending_dispatch' },
  { status: 409, resultingStatus: 'sending' },
] as const) {
  test(`AutoLoop 模拟：关闭遇到 ${status} 时不取消先赢决定，也不再提供关闭入口`, async ({ page }) => {
    await seedAuth(page)
    await mockApis(page)
    const original = decisionFixture('closing')
    const api = await mockAutoLoop(page, {
      decisions: [original],
      mutation: item => ({
        status, detail: '决定已受理，版本已变化',
        item: { ...item, contentVersion: 3, status: resultingStatus, writebackSteps: [{ id: 'write-comment', kind: 'comment', state: resultingStatus === 'sending' ? 'sending' : 'never_sent' }], updatedAt: '2026-11-14T08:01:00Z' },
      }),
    })
    await page.goto('/#/super-assistant?decision=closing')
    const dialog = page.getByRole('dialog', { name: '决策事项', exact: true })
    await confirmDecisionClosure(page)
    const noDecision = dialog.getByText('此事项已无需你决定。', { exact: true })
    await expect(noDecision).toBeVisible()
    await expect(dialog.getByRole('region', { name: '决策操作' })).toHaveCount(0)
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(dialog.getByRole('region', { name: '动作步骤' })).toHaveCount(0)
    await expect(page.getByText('已关闭此事项', { exact: true })).toHaveCount(0)
    expect(api.decisions[0].status).toBe(resultingStatus)
    expect(api.decisions[0].contentVersion).toBe(3)
    expect(api.calls).toHaveLength(1)
    expect(api.calls[0].path).toBe('/decision-items/closing/mark-handled')
    expect(api.calls[0].body.expectedContentVersion).toBe(2)

    // 迟到的旧版本不得重新提供决策或关闭入口。
    api.decisions[0] = { ...original, updatedAt: '2026-11-14T08:09:00Z' }
    const stale = page.waitForResponse(response => response.url().endsWith('/decision-items/closing'))
    await dialog.getByRole('button', { name: '刷新决策事项' }).click()
    expect((await stale).ok()).toBe(true)
    await expect(dialog.getByRole('region', { name: '事项列表' }).getByRole('button')).toHaveCount(0)
    await expect(noDecision).toBeVisible()
    await expect(dialog.getByRole('region', { name: '决策操作' })).toHaveCount(0)
    await dialog.getByRole('button', { name: '返回事项列表', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: /^待决策/ })).toBeFocused()
    expect(api.calls).toHaveLength(1)
  })
}

test('AutoLoop 模拟：窄屏菜单顺序、规则入口与决策详情可返回，存量日程稀疏编辑', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockAutoLoop(page, { decisions: [decisionFixture('mobile')] })
  const patches: Record<string, unknown>[] = []
  await page.route('**/api/v2/super-assistant/scheduled-tasks/st-tpl', async route => {
    if (route.request().method() === 'PATCH') patches.push(route.request().postDataJSON() as Record<string, unknown>)
    await route.fallback()
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/#/super-assistant?decision=mobile')
  const decisions = page.getByRole('dialog', { name: '决策事项', exact: true })
  await expect(decisions.getByRole('heading', { name: '决策 mobile', exact: true })).toBeVisible()
  await decisions.getByRole('button', { name: '返回事项列表' }).click()
  await expect(decisions.getByRole('button', { name: /决策 mobile/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '更多操作', exact: true }).click()
  const menu = page.getByRole('dialog')
  // 五大功能入口已迁入聊天区域右键菜单：溢出菜单保留定时任务（头部图标窄屏让位标题的
  // 镜像项）/实时浏览器/长期记忆/助手配置
  await expect(menu.getByRole('button')).toHaveCount(4)
  await expect(menu.getByRole('button').nth(0)).toHaveText(/定时任务/)
  await expect(menu.getByRole('button').nth(1)).toHaveText(/实时浏览器/)
  await expect(menu.getByRole('button').nth(2)).toHaveText(/长期记忆/)
  await expect(menu.getByRole('button').nth(3)).toHaveText(/助手配置/)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '打开工作台导航' }).click()
  await page.getByRole('button', { name: '规则路由', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '规则路由', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.goto('/#/super-assistant?schedule=st-tpl&scheduleRun=sr-2')
  const schedules = page.getByRole('dialog', { name: '定时任务', exact: true })
  await expect(schedules.getByRole('button', { name: '查看实例', exact: true })).toBeVisible()
  await schedules.getByRole('button', { name: '变更评审例会', exact: true }).click()
  await expect(schedules).toContainText('原始目标：流程模板 · 代码变更评审')
  await schedules.getByRole('button', { name: '编辑', exact: true }).click()
  await schedules.getByRole('textbox', { name: '任务内容' }).fill('仅修改事件内容')
  await schedules.getByRole('button', { name: '保存修改', exact: true }).click()
  await expect.poll(() => patches.length).toBe(1)
  expect(patches[0]).toEqual({ instruction: '仅修改事件内容' })
  expect(api.calls).toHaveLength(0)
})

test('消息通知：徽章弹窗、tab 顺序与筛选、Markdown 详情与附件、标记/归档/全部已读/定向发送', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant')

  // 侧栏入口带未读徽章，点击打开弹窗
  const entry = page.getByRole('button', { name: /消息通知/ })
  await expect(entry).toBeVisible()
  await expect(entry).toContainText('2')
  await entry.click()

  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('消息通知')

  // 遮罩空白点击与右上关闭等效：直接关闭弹窗（不再必须点关闭符）；
  //（Esc 分层回退不受影响，下文的 Esc 关闭契约仍生效。重开后内部状态复位，后续按初始态断言）
  await page.mouse.click(5, 400)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await entry.click()
  await expect(dialog).toBeVisible()

  // 分区导航四区：消息列表 / 发送消息 / 渠道配置 / 消息统计
  const navKeys = await dialog.locator('[data-notifications-nav]').evaluateAll(
    els => els.map(el => (el as HTMLElement).dataset.notificationsNav),
  )
  expect(navKeys).toEqual(['messages', 'compose', 'config', 'stats'])

  // tab 顺序契约：全部消息(默认) → 已标记 → 已归档
  const tabKeys = await dialog.locator('[data-notifications-tab]').evaluateAll(
    els => els.map(el => (el as HTMLElement).dataset.notificationsTab),
  )
  expect(tabKeys).toEqual(['all', 'starred', 'archived'])
  await expect(dialog.locator('[data-notifications-tab="all"]')).toHaveAttribute('aria-pressed', 'true')
  await expect(dialog.locator('[data-notifications-tab="all"]')).toContainText('全部消息')

  // 默认「全部消息」tab：未归档消息可见（n-1 平台告警、n-2 外部告警），已归档不可见
  await expect(page.locator('[data-notifications-item="n-1"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-2"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-3"]')).toHaveCount(0)

  // urgent 带左缘色条锚点（优先级不止 6px 圆点的颜色编码，有无色条是二值信号）
  await expect(page.locator('[data-notifications-item="n-2"]')).toHaveAttribute('data-notifications-priority', 'urgent')
  // 列表预览按行首锚定剥离 Markdown 语法：预览从正文派生（含标题行与换行），剥离由前端完成
  const preview = page.locator('[data-notifications-item="n-1"] [data-notifications-preview]')
  await expect(preview).toContainText('数据任务失败报告 数据库连接超时')
  await expect(preview).not.toContainText('#')

  // tab 筛选语义：已标记仅 n-2；已归档仅 n-3；全部消息 = 未归档收件箱（n-3 不可见，与已归档互补）
  await page.locator('[data-notifications-tab="starred"]').click()
  await expect(page.locator('[data-notifications-item="n-2"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-1"]')).toHaveCount(0)
  await page.locator('[data-notifications-tab="archived"]').click()
  await expect(page.locator('[data-notifications-item="n-3"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-1"]')).toHaveCount(0)
  await page.locator('[data-notifications-tab="all"]').click()
  await expect(page.locator('[data-notifications-item="n-1"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-3"]')).toHaveCount(0)

  // 详情：标题、Markdown 表格/代码块、附件行
  await page.locator('[data-notifications-item="n-1"]').click()
  await expect(page.locator('[data-notifications-detail]')).toContainText('数据任务失败报告')
  // 详情头无删除入口：处置只保留标记/归档/转发/标为未读（详情已渲染，此时计数才有守护力）
  await expect(page.locator('[data-notifications-delete]')).toHaveCount(0)
  // 详情头单行化：lg+ 宽度下来源/时间与优先级章、标题、操作图标同排（<lg 标题退居第二行保可读）
  await expect(page.locator('[data-notifications-detail-meta]')).toBeVisible()
  await expect(page.locator('[data-notifications-detail-meta]')).toContainText('platform')
  await expect(page.locator('[data-notifications-detail] table')).toBeVisible()
  await expect(page.locator('[data-notifications-detail] pre')).toBeVisible()
  await expect(page.locator('[data-notifications-attachment="na-1"]')).toBeVisible()
  await expect(page.locator('[data-notifications-attachment="na-1"]')).toContainText('错误日志.txt')

  // 图标操作钮带 Tooltip（与 aria-label 同源文案，鼠标悬停可见）
  await page.locator('[data-notifications-star]').hover()
  await expect(page.getByRole('tooltip')).toContainText('标记为重要')

  // 标记（星标）触发状态 PATCH
  await page.locator('[data-notifications-star]').click()
  await expect.poll(() => mocks.notifStatePatches.length).toBe(1)
  await expect.poll(() => mocks.notifStatePatches[0] ?? '').toContain('isStarred')

  // 全部已读（须在归档前：下文归档推进选中会自动查阅下一条，未读清零后按钮禁用）
  await page.locator('[data-notifications-read-all]').click()
  await expect.poll(() => mocks.notifReadAllCalls.length).toBe(1)

  // 归档推进选中：n-1 离开「全部消息」后详情自动切到下一条 n-2，
  // 左侧高亮同步跟随（active → bg-brand-soft），被归档项从列表消失
  await page.locator('[data-notifications-archive]').click()
  await expect.poll(() => mocks.notifStatePatches.length).toBe(2)
  await expect.poll(() => mocks.notifStatePatches[1] ?? '').toContain('isArchived')
  await expect(page.locator('[data-notifications-item="n-1"]')).toHaveCount(0)
  await expect(page.locator('[data-notifications-detail]')).toContainText('账单系统异常告警')
  await expect(page.locator('[data-notifications-item="n-2"]')).toHaveClass(/bg-brand-soft/)

  // 归档列表仅剩的 n-2：无下一条可推进，选中清空回详情空态
  await page.locator('[data-notifications-archive]').click()
  await expect.poll(() => mocks.notifStatePatches.length).toBe(3)
  await expect(page.locator('[data-notifications-item="n-2"]')).toHaveCount(0)
  await expect(page.locator('[data-notifications-detail]')).toContainText('选择左侧消息查看详情')

  // 发送消息（独立分区）：转发渠道为下拉多选（触发器常显已选去向），默认全选，取消其一后定向转发
  await page.locator('[data-notifications-nav="compose"]').click()
  await expect(page.locator('[data-notifications-compose-panel]')).toBeVisible()
  const chipCh1 = page.locator('[data-notifications-compose-channel="ch-1"]')
  const chipCh2 = page.locator('[data-notifications-compose-channel="ch-2"]')
  const openChannelPicker = async () => {
    await page.locator('[data-notifications-compose-multiselect]').click()
    // toggle 语义防翻转：以 Radix 自带的 aria-expanded 断言真的打开了
    await expect(page.locator('[data-notifications-compose-multiselect]')).toHaveAttribute('aria-expanded', 'true')
  }
  await openChannelPicker() // 打开下拉勾选列表（列表常开，可连续多选）
  await expect(chipCh1).toHaveAttribute('aria-checked', 'true')
  await expect(chipCh2).toHaveAttribute('aria-checked', 'true')
  await chipCh2.click() // 取消邮件渠道 → 仅转发钉钉
  await expect(chipCh2).toHaveAttribute('aria-checked', 'false')
  await expect(page.getByText('已选 1 / 2')).toBeVisible()
  // 全不选：计数红化为 0 + 行内警示，发送被拦截——后端缺省=广播全部启用渠道，
  // 不能把「仅站内」的直觉发成全渠道扇出（2026-10-15 二次审查定稿）
  await chipCh1.click()
  await expect(page.getByText('已选 0 / 2')).toBeVisible()
  await expect(page.getByText('未选择转发渠道，发送前请至少选择一个')).toBeVisible()
  await page.keyboard.press('Escape') // Esc 分层：先关下拉弹层再走发送路径
  await page.locator('[data-notifications-compose-title]').fill('不应发出')
  await page.locator('[data-notifications-compose-send]').click()
  await expect(page.getByText('请至少选择一个转发渠道')).toBeVisible()
  await expect(page.locator('[data-notifications-compose-panel]')).toBeVisible()
  await expect.poll(() => mocks.notifCreates.length).toBe(0)
  await openChannelPicker()
  await chipCh1.click() // 恢复仅钉钉
  await expect(chipCh1).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await expect(page.getByText('已选 1 / 2')).toBeVisible()
  await page.locator('[data-notifications-compose-title]').fill('巡检通知')
  await page.locator('[data-notifications-compose-body]').fill('# 今日巡检\n一切正常')
  await page.locator('[data-notifications-compose-send]').click()
  await expect.poll(() => mocks.notifCreates.length).toBe(1)
  const createPayload = JSON.parse(mocks.notifCreates[0])
  expect(createPayload.title).toBe('巡检通知')
  expect(createPayload.channelIds).toEqual(['ch-1'])
  // 发送成功自动回到消息列表并选中新消息（全部消息视图，列表与详情同屏）
  await expect(page.locator('[data-notifications-detail]')).toContainText('今日巡检')
  await expect(page.locator('[data-notifications-tab="all"]')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('[data-notifications-compose-panel]')).toHaveCount(0)

  // 再发一条不动选择：默认全选 = 省略 channelIds（后端缺省语义，无渠道数上限）
  await page.locator('[data-notifications-nav="compose"]').click()
  await openChannelPicker()
  await expect(chipCh1).toHaveAttribute('aria-checked', 'true')
  await expect(chipCh2).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await page.locator('[data-notifications-compose-title]').fill('全渠道广播')
  await page.locator('[data-notifications-compose-send]').click()
  await expect.poll(() => mocks.notifCreates.length).toBe(2)
  const broadcastPayload = JSON.parse(mocks.notifCreates[1])
  expect(broadcastPayload.title).toBe('全渠道广播')
  expect(broadcastPayload.channelIds).toBeUndefined()

  // 弹窗关闭重开：compose 表单与渠道选择状态复位
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await entry.click()
  await page.locator('[data-notifications-nav="compose"]').click()
  await expect(page.locator('[data-notifications-compose-title]')).toHaveValue('')
  await openChannelPicker()
  await expect(chipCh1).toHaveAttribute('aria-checked', 'true')
  await expect(chipCh2).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await expect(page.getByText('已选 2 / 2')).toBeVisible()

  // 手动转发：回消息列表（重开后详情仍选中），详情操作 → 渠道多选 → 确认
  await page.locator('[data-notifications-nav="messages"]').click()
  await expect(page.locator('[data-notifications-detail]')).toContainText('全渠道广播')
  await page.locator('[data-notifications-forward]').click()
  await expect(page.locator('[data-notifications-forward-panel]')).toBeVisible()
  // 未选渠道时禁用并明示「先选择」，避免「转发（0）」被误读为 0 条成功
  await expect(page.locator('[data-notifications-forward-confirm]')).toBeDisabled()
  await expect(page.locator('[data-notifications-forward-confirm]')).toContainText('选择渠道后转发')
  await page.locator('[data-notifications-forward-channel="ch-1"]').check()
  await expect(page.locator('[data-notifications-forward-confirm]')).toContainText('转发（1 个渠道）')
  await page.locator('[data-notifications-forward-confirm]').click()
  await expect.poll(() => mocks.notifForwards.length).toBe(1)
  await expect(page.getByText('已转发到 1 个渠道')).toBeVisible()

  // 渠道配置分区：密钥旁内嵌「入口测试」（真实投递全链路，二次确认后才发请求）
  await page.locator('[data-notifications-nav="config"]').click()
  await expect(page.locator('[data-notifications-key-item="nk-1"]')).toBeVisible()
  await page.locator('[data-notifications-key-test]').first().click()
  const keyTestConfirm = page.getByRole('dialog').filter({ hasText: '发起入口链路测试' })
  await expect(keyTestConfirm).toBeVisible()
  await keyTestConfirm.getByRole('button', { name: '开始测试' }).click()
  await expect.poll(() => mocks.notifKeyTests.length).toBe(1)
  await expect(page.getByText('出口即时投递：成功 1 条')).toBeVisible()
})

test('消息通知：归档列表末条后选中回退到第一条并高亮', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  await expect(page.getByRole('dialog')).toBeVisible()

  // 「全部消息」末条 n-2：打开详情后归档，无下一条可推进 → 选中回退到第一条 n-1
  await page.locator('[data-notifications-item="n-2"]').click()
  await expect(page.locator('[data-notifications-detail]')).toContainText('账单系统异常告警')
  await page.locator('[data-notifications-archive]').click()
  await expect.poll(() => mocks.notifStatePatches.length).toBe(1)
  await expect(page.locator('[data-notifications-item="n-2"]')).toHaveCount(0)
  await expect(page.locator('[data-notifications-detail]')).toContainText('数据任务失败报告')
  await expect(page.locator('[data-notifications-item="n-1"]')).toHaveClass(/bg-brand-soft/)
})

test('消息通知：标为未读后重新查阅即时回已读（staleTime 不吞查阅动作）', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  // 未读数断言用弹窗内「消息列表」导航徽章（与侧栏角标同源 summary）——
  // 弹窗打开后 Radix 会把背景置 aria-hidden，getByRole 定位不到侧栏按钮
  const entry = page.getByRole('button', { name: /消息通知/ })
  const navBadge = page.locator('[data-notifications-nav="messages"]')
  await expect(entry).toContainText('2') // n-1、n-2 未读
  await entry.click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(navBadge).toContainText('2')

  // 打开未读 n-1：GET 落已读，「标为未读」钮出现、徽章降为 1
  await page.locator('[data-notifications-item="n-1"]').click()
  await expect(page.locator('[data-notifications-unread]')).toBeVisible()
  await expect(navBadge).toContainText('1')

  // 标为未读：钮消失、徽章回 2（详情缓存此时在 30s staleTime 内且为未读）
  await page.locator('[data-notifications-unread]').click()
  await expect(page.locator('[data-notifications-unread]')).toHaveCount(0)
  await expect(navBadge).toContainText('2')

  // 切到 n-2 再点回 n-1：主动查阅必须穿透 staleTime 强制 GET——
  // 服务端落已读后「标为未读」钮重现（未修时钮不回来，未读态最长滞留 30s+15s 轮询）
  await page.locator('[data-notifications-item="n-2"]').click()
  await expect(page.locator('[data-notifications-detail]')).toContainText('账单系统异常告警')
  await page.locator('[data-notifications-item="n-1"]').click()
  await expect(page.locator('[data-notifications-unread]')).toBeVisible({ timeout: 10_000 })
  await expect(navBadge).not.toContainText(/\d/) // n-1、n-2 均已读，无未读徽章
})

test('消息通知：游标分页——首页两条，加载更多补齐后续', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page, { notificationsPagination: true })
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  await expect(page.getByRole('dialog')).toBeVisible()

  // 分页夹具的追加行均为已读；「全部消息」= 未归档 4 条（归档 n-3 不在本视图），2 条/页共两页
  await page.locator('[data-notifications-tab="all"]').click()

  // 首页：最新两条可见，其余未加载
  await expect(page.locator('[data-notifications-item="n-1"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-2"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-4"]')).toHaveCount(0)
  await expect(page.locator('[data-notifications-load-more]')).toBeVisible()

  await page.locator('[data-notifications-load-more]').click()
  await expect(page.locator('[data-notifications-item="n-4"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-5"]')).toBeVisible()
  // 归档项 n-3 永不出现在「全部消息」分页里
  await expect(page.locator('[data-notifications-item="n-3"]')).toHaveCount(0)
  // 全部加载完毕后「加载更多」消失
  await expect(page.locator('[data-notifications-load-more]')).toHaveCount(0)
})

test('消息通知：无未读时——默认全部消息视图收纳未归档历史，「全部已读」禁用', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page, { notificationsAllRead: true })
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()

  // 默认「全部消息」tab：未归档历史可见（n-1、n-2），已归档 n-3 不在本视图（在「已归档」里）
  await expect(page.locator('[data-notifications-tab="all"]')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('[data-notifications-item="n-1"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-2"]')).toBeVisible()
  await expect(page.locator('[data-notifications-item="n-3"]')).toHaveCount(0)
  // 「全部已读」在无未读时禁用（图标化按钮仍可定位）；禁用态不派发 pointer 事件、
  // tooltip 悬停不出，用原生 title 提示禁用原因
  await expect(page.locator('[data-notifications-read-all]')).toBeDisabled()
  await expect(page.locator('[data-notifications-read-all]')).toHaveAttribute('title', '暂无未读消息')

  // 已标记 tab 有内容（n-2 已读但已标记仍可见）；已归档 tab 显示归档项 n-3
  // （已标记/已归档的空态文案语义由 notificationsFormat 单测覆盖）
  await page.locator('[data-notifications-tab="starred"]').click()
  await expect(page.locator('[data-notifications-item="n-2"]')).toBeVisible()
  await page.locator('[data-notifications-tab="archived"]').click()
  await expect(page.locator('[data-notifications-item="n-3"]')).toBeVisible()

  // 已归档 = 处置终态：详情只保留恢复/转发，标记与标为未读不出现
  await page.locator('[data-notifications-item="n-3"]').click()
  await expect(page.locator('[data-notifications-detail]')).toContainText('历史巡检完成')
  await expect(page.locator('[data-notifications-archive]')).toHaveAttribute('aria-label', '恢复消息')
  await expect(page.locator('[data-notifications-forward]')).toBeVisible()
  await expect(page.locator('[data-notifications-star]')).toHaveCount(0)
  await expect(page.locator('[data-notifications-unread]')).toHaveCount(0)
})

test('消息通知：冷启动空态——站内无任何消息时引导去发送', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page, { notificationsNone: true })
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()

  // 默认「全部消息」空态 = 中转站冷启动：引导去发送，直达发送分区
  await expect(page.locator('[data-notifications-tab="all"]')).toHaveAttribute('aria-pressed', 'true')
  const allEmpty = page.locator('[data-notifications-list-empty="all"]')
  await expect(allEmpty).toBeVisible()
  await expect(allEmpty).toContainText('还没有消息')
  await page.locator('[data-notifications-empty-compose]').click()
  await expect(page.locator('[data-notifications-compose-panel]')).toBeVisible()
})

test('消息通知：三渠道时「全选」恢复默认广播——部分选后一键回到省略 channelIds 语义', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  // 本用例专属三渠道列表（后注册的 route 先匹配，覆盖共享 handler）；
  // 不动共享 fixture，避免波及渠道配置/消息统计对 ch-1/ch-2 数量的断言
  await page.route('**/api/v2/notifications/channels', async route => {
    if (route.request().method() === 'POST') return route.fallback()
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(
        ['ch-1', 'ch-2', 'ch-3'].map((id, index) => ({
          id,
          name: `渠道${index + 1}`,
          template: 'email',
          templateName: '邮件',
          enabled: true,
        })),
      ),
    })
  })
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  await page.locator('[data-notifications-nav="compose"]').click()
  await expect(page.locator('[data-notifications-compose-panel]')).toBeVisible()
  // 打开下拉勾选列表；默认全选时不渲染「全选」行，取消一个后出现（计数 3/3 → 2/3）
  await page.locator('[data-notifications-compose-multiselect]').click()
  await expect(page.locator('[data-notifications-compose-select-all]')).toHaveCount(0)
  await expect(page.getByText('已选 3 / 3')).toBeVisible()
  await page.locator('[data-notifications-compose-channel="ch-3"]').click()
  await expect(page.getByText('已选 2 / 3')).toBeVisible()
  await expect(page.locator('[data-notifications-compose-select-all]')).toBeVisible()
  // 全选 = 恢复默认态（null），发送省略 channelIds（后端缺省=全部启用渠道）
  await page.locator('[data-notifications-compose-select-all]').click()
  await expect(page.getByText('已选 3 / 3')).toBeVisible()
  await expect(page.locator('[data-notifications-compose-select-all]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.locator('[data-notifications-compose-title]').fill('三渠道广播')
  await page.locator('[data-notifications-compose-send]').click()
  await expect.poll(() => mocks.notifCreates.length).toBe(1)
  expect(JSON.parse(mocks.notifCreates[0]).channelIds).toBeUndefined()
})

test('消息通知：渠道列表加载失败——行内报错可重试，发送钮禁用到列表就绪', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  let failChannels = true
  await page.route('**/api/v2/notifications/channels', async route => {
    if (route.request().method() === 'POST') return route.fallback()
    if (failChannels) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Internal Server Error' }) })
    }
    return route.fallback()
  })
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  await page.locator('[data-notifications-nav="compose"]').click()
  const composePanel = page.locator('[data-notifications-compose-panel]')
  await expect(composePanel).toBeVisible()
  // 失败态：行内 role=alert + 重试入口；发送钮视觉禁用（拒绝从点击后提前到禁用态）。
  // 渠道配置分区常挂载（隐藏不卸载）也渲染同款错误文案，断言须限定 compose 面板作用域
  await expect(composePanel.getByText('渠道列表加载失败：Internal Server Error')).toBeVisible()
  const send = page.locator('[data-notifications-compose-send]')
  await expect(send).toBeDisabled()
  // 重试成功后恢复：chips 回来（默认全选），按钮可用
  failChannels = false
  await composePanel.getByRole('button', { name: '重试' }).click()
  await page.locator('[data-notifications-compose-multiselect]').click()
  await expect(page.locator('[data-notifications-compose-channel="ch-1"]')).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await expect(send).toBeEnabled()
})

test('消息通知：无启用渠道空态——「渠道配置」直达跳转且焦点落在分区 tab 上', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.route('**/api/v2/notifications/channels', async route => {
    if (route.request().method() === 'POST') return route.fallback()
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify([]) })
  })
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  await page.locator('[data-notifications-nav="compose"]').click()
  await expect(page.locator('[data-notifications-compose-panel]')).toBeVisible()
  await expect(page.getByText(/暂无启用的渠道，消息将仅保存到站内列表/)).toBeVisible()
  await page.locator('[data-notifications-compose-goto-config]').click()
  // 同弹窗切到渠道配置分区：tab 选中态同步 + 焦点送上新 tab（不逃出弹窗）
  await expect(page.getByRole('tab', { name: '渠道配置' })).toBeFocused()
  await expect(page.getByRole('tab', { name: '渠道配置' })).toHaveAttribute('aria-selected', 'true')
  const focusInDialog = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    return !!dialog && dialog.contains(document.activeElement)
  })
  expect(focusInDialog).toBe(true)
})

test('消息通知（窄屏390px）：发送分区单列冒烟——下拉多选可点选、计数即时', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  // 窄屏下工作台侧栏是抽屉态：先打开导航抽屉，再进入消息通知
  await page.getByRole('button', { name: '打开工作台导航' }).click()
  await page.getByRole('button', { name: /消息通知/ }).click()
  await page.locator('[data-notifications-nav="compose"]').click()
  await expect(page.locator('[data-notifications-compose-panel]')).toBeVisible()
  // <xl 单列：转发渠道多选框位于正文之后；下拉宽度跟随触发器（不横向溢出），点选反馈即时
  await page.locator('[data-notifications-compose-multiselect]').click()
  await page.locator('[data-notifications-compose-channel="ch-1"]').click()
  await expect(page.locator('[data-notifications-compose-channel="ch-1"]')).toHaveAttribute('aria-checked', 'false')
  await expect(page.getByText('已选 1 / 2')).toBeVisible()
})

test('消息通知：接入密钥——签发交付卡、明文仅一次展示、列表与吊销', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  // 布局契约：渠道配置按「消息入口 / 消息出口」两大分组组织（入口=投递接入，出口=发件邮箱+转发渠道）
  await page.locator('[data-notifications-nav="config"]').click()
  await expect(page.locator('[data-notifications-group="inbound"]')).toBeVisible()
  await expect(page.locator('[data-notifications-group="outbound"]')).toBeVisible()
  await expect(page.locator('[data-notifications-keys-panel]')).toBeVisible()
  await expect(page.locator('[data-notifications-channels-panel]')).toBeVisible()

  // 有效密钥平铺可见（不携带明文）；已吊销密钥默认折叠留痕
  await expect(page.locator('[data-notifications-key-item="nk-1"]')).toBeVisible()
  await expect(page.locator('[data-notifications-key-item="nk-1"]')).toContainText('billing')
  await expect(page.locator('[data-notifications-revoked-keys]')).toContainText('已吊销密钥（1）')
  await expect(page.locator('[data-notifications-key-item="nk-0"]')).toBeHidden()
  await page.locator('[data-notifications-revoked-keys] summary').click()
  await expect(page.locator('[data-notifications-key-item="nk-0"]')).toBeVisible()
  await expect(page.locator('[data-notifications-key-item="nk-0"]')).toContainText('legacy-portal')

  // 签发表单默认收起：展开后填写
  await expect(page.locator('[data-notifications-key-name]')).toBeHidden()
  await page.locator('[data-notifications-key-mint-toggle]').click()
  await expect(page.locator('[data-notifications-key-name]')).toBeVisible()
  await page.locator('[data-notifications-key-name]').fill('crm')
  await page.locator('[data-notifications-key-mint]').click()
  await expect(page.locator('[data-notifications-key-plaintext]')).toBeVisible()
  await expect(page.locator('[data-notifications-key-plaintext]')).toContainText('ob_notif_e2e_demo_plaintext_secret')
  await expect.poll(() => mocks.notifKeyCreates.length).toBe(1)

  // 一次性交付卡：脚本注入真实密钥（复制即可用），消灭「复制密钥→复制示例→手改占位符」三步拼接
  const delivery = page.locator('[data-notifications-key-delivery]')
  await expect(delivery).toBeVisible()
  await expect(page.locator('[data-notifications-key-script]')).toContainText('ob_notif_e2e_demo_plaintext_secret')
  await expect(page.locator('[data-notifications-key-script]')).toContainText('/api/v2/notifications/ingest')
  // 副作用类交互按验收标准断言最终结果：真实剪贴板内容含密钥（不以 toast 出现代替）
  await page.locator('[data-notifications-copy-fullscript]').click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('X-API-Key: ob_notif_e2e_demo_plaintext_secret')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('/api/v2/notifications/ingest')
  // 「我已妥善保存」主动关闭：明文与交付卡一起消失
  await page.locator('[data-notifications-key-dismiss]').click()
  await expect(delivery).toBeHidden()

  // P0 回归（对抗审查修复）：明文随父组件持有——切到消息列表再切回，交付卡与明文不丢
  await page.locator('[data-notifications-key-mint-toggle]').click()
  await page.locator('[data-notifications-key-name]').fill('keep-alive')
  await page.locator('[data-notifications-key-mint]').last().click()
  await expect(page.locator('[data-notifications-key-delivery]')).toBeVisible()
  await page.locator('[data-notifications-nav="messages"]').click()
  await page.waitForTimeout(200)
  await page.locator('[data-notifications-nav="config"]').click()
  await expect(page.locator('[data-notifications-key-delivery]')).toBeVisible()
  await expect(page.locator('[data-notifications-key-plaintext]')).toContainText('ob_notif_e2e_demo_plaintext_secret')
  await page.locator('[data-notifications-key-dismiss]').click()

  // 端点独立复制：剪贴板拿到端点地址（副作用真实验收）
  await page.locator('[data-notifications-copy-endpoint]').click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('/api/v2/notifications/ingest')

  // 存量密钥行复制脚本：明文不可再取（安全设计），复制的是占位符版
  await page.locator('[data-notifications-key-copy-script]').first().click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('<你的密钥>')

  // 吊销：二次确认后生效
  await page.locator('[data-notifications-key-revoke]').first().click()
  const confirmDialog = page.getByRole('dialog').filter({ hasText: '吊销这枚投递密钥' })
  await expect(confirmDialog).toBeVisible()
  await confirmDialog.getByRole('button', { name: '吊销' }).click()
  await expect.poll(() => mocks.notifKeyRevokes.length).toBe(1)
})

test('消息通知：转发渠道——新建/启停开关/测试直发/删除确认', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  await page.locator('[data-notifications-nav="config"]').click()
  await expect(page.locator('[data-notifications-channels-panel]')).toBeVisible()

  // 既有渠道：名称/掩码地址/最近投递状态可见，地址明文不出现在界面
  // 出口主次重排：转发渠道（主面板）位于发件邮箱（依赖配置）之前
  await expect(page.locator('[data-notifications-channels-panel]')).toBeVisible()
  const channelsPanel = await page.locator('[data-notifications-channels-panel]').evaluate(el => el.getBoundingClientRect().top)
  const smtpCard = await page.locator('[data-notifications-smtp-card]').evaluate(el => el.getBoundingClientRect().top)
  expect(channelsPanel).toBeLessThan(smtpCard)
  // 邮件渠道依赖显性化：SMTP 未配置（GET mock）→ 渠道卡直接给「去配置」引导，
  // 点击后展开发件邮箱卡（不再等用户点进新建表单才发现依赖）
  const smtpDep = page.locator('[data-notifications-channel-item="ch-2"] [data-notifications-channel-smtp-dep="missing"]')
  await expect(smtpDep).toContainText('需先配置「发件邮箱」')
  await smtpDep.click()
  await expect(page.locator('[data-notifications-smtp-card]')).toHaveAttribute('open', '')
  // 收回展开态，让下方既有 SMTP 流程仍从 summary 点击开始
  await page.locator('[data-notifications-smtp-card] summary').click()
  await expect(page.locator('[data-notifications-smtp-card]')).not.toHaveAttribute('open', '')
  // 渠道卡状态行：最近成功渠道显示投递成功；非失败行是纯文本（不伪装成可展开按钮）
  await expect(page.locator('[data-notifications-channel-item="ch-1"] [data-notifications-channel-status]')).toContainText('投递成功')
  await expect(page.locator('[data-notifications-channel-item="ch-1"] [data-notifications-channel-status]')).not.toHaveRole('button')
  await expect(page.locator('[data-notifications-channel-failure-detail]')).toHaveCount(0)

  const existing = page.locator('[data-notifications-channel-item="ch-1"]')
  await expect(existing).toBeVisible()
  await expect(existing).toContainText('钉钉运维群')
  await expect(existing).toContainText('钉钉机器人')
  await expect(existing).toContainText('toke…abcd')
  await expect(existing).toContainText('投递成功')

  // 新建渠道（模板网格起手）：打开向导 → 选钉钉类型卡 → 填关键字段（含指引文案可见）
  await page.locator('[data-notifications-channel-create-open]').click()
  await expect(page.locator('[data-notifications-template-grid]')).toBeVisible()
  await expect(page.locator('[data-notifications-template-card="dingtalk"]')).toBeVisible()
  await page.locator('[data-notifications-template-card="dingtalk"]').click()
  await expect(page.locator('[data-notifications-channel-form]')).toBeVisible()
  await page.locator('[data-notifications-channel-name]').fill('钉钉值班')
  await expect(page.getByText('钉钉群 → 设置 → 机器人')).toBeVisible()
  await page.locator('[data-notifications-channel-param="token"]').fill('6fb1fa7c2b-demo')
  await page.locator('[data-notifications-channel-create]').click()
  await expect.poll(() => mocks.notifChannelCreates.length).toBe(1)
  const createPayload = JSON.parse(mocks.notifChannelCreates[0])
  expect(createPayload.template).toBe('dingtalk')
  expect(createPayload.params.token).toBe('6fb1fa7c2b-demo')

  // SMTP 在线配置：展开卡片保存 + 测试邮件
  await page.locator('[data-notifications-smtp-card] summary').click()
  await page.locator('[data-notifications-smtp-host]').fill('smtp.test.com')
  await page.locator('[data-notifications-smtp-username]').fill('noreply@test.com')
  await page.locator('[data-notifications-smtp-password]').fill('pass-e2e')
  await page.locator('[data-notifications-smtp-save]').click()
  await expect.poll(() => mocks.notifSmtpPuts.length).toBe(1)
  await page.locator('[data-notifications-smtp-test-to]').fill('e2e@test.com')
  await page.locator('[data-notifications-smtp-test]').click()
  await expect.poll(() => mocks.notifSmtpTests.length).toBe(1)
  await expect(page.getByText('测试邮件已发送至 e2e@test.com')).toBeVisible()

  // 测试直发（渠道行内嵌测试按钮）：结果 toast 即时反馈
  await expect(page.locator('[data-notifications-channel-item="ch-1"] [data-notifications-channel-test]')).toBeVisible()
  await page.locator('[data-notifications-channel-test]').first().click()
  await expect.poll(() => mocks.notifChannelTests.length).toBe(1)
  await expect(page.getByText('测试消息已发送')).toBeVisible()

  // 启停开关触发 PATCH（仍在渠道配置分区）
  await page.locator('[data-notifications-channel-toggle]').first().click()
  await expect.poll(() => mocks.notifChannelUpdates.length).toBe(1)

  // 删除：二次确认后生效
  await page.locator('[data-notifications-channel-delete]').first().click()
  const confirm = page.getByRole('dialog').filter({ hasText: '删除这个转发渠道' })
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: '删除' }).click()
  await expect.poll(() => mocks.notifChannelDeletes.length).toBe(1)
})

test('消息统计：第四分区图表可视化——概览/趋势/来源/渠道与时间窗切换', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: /消息通知/ }).click()
  await page.locator('[data-notifications-nav="stats"]').click()

  const panel = page.locator('[data-notifications-stats-panel]')
  await expect(panel).toBeVisible()

  // 概览四卡：数值与空值语义
  const overview = page.locator('[data-notifications-stats-overview]')
  await expect(overview).toContainText('消息总量')
  await expect(page.locator('[data-notifications-stats-card="消息总量"]')).toContainText('5')
  await expect(page.locator('[data-notifications-stats-card="未读"]')).toContainText('2')
  await expect(page.locator('[data-notifications-stats-card="今日入站"]')).toContainText('1')
  await expect(page.locator('[data-notifications-stats-card="转发成功率"]')).toContainText('80%')

  // 入站趋势：recharts 柱状图渲染出 SVG，默认近 30 天
  await expect(page.locator('[data-notifications-stats-trend-chart] svg')).toBeVisible()
  await expect.poll(() => mocks.notifStatsDays.at(-1) ?? 0).toBe(30)

  // 时间窗切到 7 天：重新请求且按钮选中态切换
  await page.locator('[data-notifications-stats-range="7"]').click()
  await expect(page.locator('[data-notifications-stats-range="7"]')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => mocks.notifStatsDays.at(-1) ?? 0).toBe(7)

  // 来源分布：三个来源占比条与计数
  const sources = page.locator('[data-notifications-stats-sources-list]')
  await expect(sources.locator('[data-notifications-stats-source="platform"]')).toContainText('3')
  await expect(sources.locator('[data-notifications-stats-source="warehouse"]')).toContainText('1')

  // 渠道投递结果：成功/失败计数与堆叠占比条
  const channels = page.locator('[data-notifications-stats-channels-list]')
  await expect(channels.locator('[data-notifications-stats-channel="ch-1"]')).toContainText('成功 4')
  await expect(channels.locator('[data-notifications-stats-channel="ch-1"]')).toContainText('失败 1')
  await expect(channels.locator('[data-notifications-stats-channel="ch-2"]')).toContainText('待发 1')
})

test('消息通知（窄屏390px）：列表⇄详情单栏切换与管理态全宽', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  // 窄屏下工作台侧栏是抽屉态：先打开导航抽屉，再进入消息通知
  await page.getByRole('button', { name: '打开工作台导航' }).click()
  await page.getByRole('button', { name: /消息通知/ }).click()
  await expect(page.getByRole('dialog')).toBeVisible()

  // 列表态：列表可见、详情隐藏；无横向溢出破坏（工具栏可横滚）
  await expect(page.locator('[data-notifications-list]')).toBeVisible()
  await expect(page.locator('[data-notifications-detail]')).toBeHidden()

  // 选中消息 → 单栏切到详情，统一返回条可回列表
  await page.locator('[data-notifications-item="n-1"]').click()
  await expect(page.locator('[data-notifications-detail]')).toBeVisible()
  await expect(page.locator('[data-notifications-list]')).toBeHidden()
  await expect(page.locator('[data-notifications-back-detail]')).toBeVisible()
  await expect(page.locator('[data-notifications-detail]')).toContainText('数据任务失败报告')
  await page.locator('[data-notifications-back-detail]').click()
  await expect(page.locator('[data-notifications-list]')).toBeVisible()
  await expect(page.locator('[data-notifications-detail]')).toBeHidden()

  // Esc 分层回退：窄屏详情态按 Esc 先回列表，而不是关掉整个弹窗
  // （n-1 首次查看详情时已被「GET 即已读」从未读列表移除，这里用仍未读的 n-2）
  await page.locator('[data-notifications-item="n-2"]').click()
  await expect(page.locator('[data-notifications-detail]')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-notifications-list]')).toBeVisible()
  await expect(page.getByRole('dialog')).toBeVisible()

  // 分区导航在窄屏同样可达：切渠道配置再回消息列表
  await page.locator('[data-notifications-nav="config"]').click()
  await expect(page.locator('[data-notifications-keys-panel]')).toBeVisible()
  await page.locator('[data-notifications-nav="messages"]').click()
  await expect(page.locator('[data-notifications-list]')).toBeVisible()
})

test('会话选中回写地址栏：切会话 URL 跟随，深链直达指定会话', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  // 会话列表就绪后，默认选中的最新会话回写为 ?conversation=c-today
  await expect(page).toHaveURL(/#\/super-assistant\?conversation=c-today$/)

  // 页内切换会话 → 地址栏跟随（复制链接即可在其它浏览器打开同一会话）
  await page.locator('[data-workbench-conversation="c-earlier"] button').first().click()
  await expect(page).toHaveURL(/#\/super-assistant\?conversation=c-earlier$/)
  await expect(page.locator('[data-workbench-conversation="c-earlier"]')).toHaveClass(/bg-brand-soft/)

  // 深链直达：携带 ?conversation= 打开即选中该会话，参数不被清除
  await page.goto('/#/super-assistant?conversation=c-yesterday')
  await expect(page).toHaveURL(/#\/super-assistant\?conversation=c-yesterday$/)
  await expect(page.locator('[data-workbench-conversation="c-yesterday"]')).toHaveClass(/bg-brand-soft/)
})

test('归档流转：会话移入归档区且 PATCH 携带 status', async ({ page }) => {
  await seedAuth(page)
  const { patchBodies } = await mockApis(page)
  await page.goto('/#/super-assistant')

  const row = page.locator('[data-workbench-conversation="c-today"]')
  await row.hover()
  await row.getByRole('button', { name: '归档会话 今日需求梳理' }).click()

  await expect.poll(() => patchBodies.length).toBe(1)
  expect(JSON.parse(patchBodies[0])).toMatchObject({ status: 'archived' })
  await expect(page.locator('[data-workbench-group="recent"] [data-workbench-conversation="c-today"]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '归档会话', exact: true })).toBeVisible()

  // 展开归档区后可恢复
  await page.getByRole('button', { name: '归档会话', exact: true }).click()
  const archivedRow = page.locator('[data-workbench-group="archived"] [data-workbench-conversation="c-today"]')
  await expect(archivedRow).toHaveCount(1)
  await archivedRow.hover()
  await archivedRow.getByRole('button', { name: '恢复会话 今日需求梳理' }).click()
  await expect.poll(() => patchBodies.length).toBe(2)
  expect(JSON.parse(patchBodies[1])).toMatchObject({ status: 'active' })
  await expect(page.locator('[data-workbench-group="recent"] [data-workbench-conversation="c-today"]')).toHaveCount(1)
})

test('左下角头像打开个人资料弹窗：分区 tab 与固定尺寸', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  await page.locator('[data-workbench-profile]').click()
  const dialog = page.getByRole('dialog', { name: '个人资料' })
  await expect(dialog).toBeVisible()

  // 与后台 Layout 头像入口同一弹窗：默认账号信息 tab，用户名只读回显
  await expect(dialog.getByRole('tab', { name: '账号信息' })).toHaveAttribute('aria-selected', 'true')
  await expect(dialog.getByLabel('用户名')).toBeDisabled()
  await expect(dialog.getByLabel('用户名')).toHaveValue('workbench-tester')
  await expect(dialog.getByRole('tab', { name: '环境变量' })).toBeVisible()
  await expect(dialog.getByRole('tab', { name: '隐私变量' })).toBeVisible()

  // 固定尺寸：切 tab 弹窗宽高不变，面板内容在弹窗内滚动
  // （expectSameBoundingBox 内置亚像素容差，见 support/geometry.ts）
  const before = await dialog.boundingBox()
  await dialog.getByRole('tab', { name: '隐私变量' }).click()
  await expect(dialog.getByRole('tabpanel', { name: '隐私变量' })).toBeVisible()
  const after = await dialog.boundingBox()
  expectSameBoundingBox(before, after, '个人资料弹窗')
})

test('本体治理跳转本体管理：落地 #/ontologies，可经左栏超级助手或悬浮助手返回工作台', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  await page.getByRole('link', { name: '本体治理' }).click()
  await page.waitForURL('**/#/ontologies')

  // 后台左侧平台导航提供「超级助手」入口；三维场景已暂时隐藏出导航
  const assistantLink = page.getByRole('link', { name: '超级助手', exact: true })
  await expect(assistantLink).toBeVisible()
  await expect(page.getByRole('link', { name: '三维场景', exact: true })).toHaveCount(0)

  // 经左栏「超级助手」返回工作台
  await assistantLink.click()
  await page.waitForURL(/#\/super-assistant/)
  await expect(page.getByRole('button', { name: '新建会话' })).toBeVisible()

  // 右下角悬浮助手仍是第二条返回路径
  await page.getByRole('link', { name: '本体治理' }).click()
  await page.waitForURL('**/#/ontologies')
  await page.getByTestId('assistant-widget-fab').click()
  await page.getByTestId('assistant-widget-open-full').click()
  await page.waitForURL(/#\/super-assistant/)
  await expect(page.getByRole('button', { name: '新建会话' })).toBeVisible()
})

test('定时任务弹窗：查看已有计划、创建、点进某次执行', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: '全局搜索' }).click()
  await expect(page.getByPlaceholder('搜索会话标题与消息内容…')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('button', { name: '定时任务' }).click()
  const dialog = page.getByTestId('scheduled-tasks-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByRole('heading', { name: '定时任务' })).toBeVisible()
  await expect(dialog.getByText('每日站会纪要')).toBeVisible()

  await dialog.getByRole('button', { name: /每日站会纪要/ }).click()
  await expect(dialog.getByText('执行记录')).toBeVisible()
  await dialog.getByRole('button', { name: /\d{4}-\d{2}-\d{2}.*已完成/ }).click()
  await expect(dialog.getByText('昨日三项待办均已推进。')).toBeVisible()
  await expect(dialog.getByRole('button', { name: '在会话中继续' })).toBeVisible()

  await page.getByRole('button', { name: '创建定时任务' }).click()
  await expect(dialog.getByText('规则路由统一处理到期事件，需要你决定的内容会进入决策事项。')).toBeVisible()
  await dialog.getByRole('textbox', { name: '任务内容', exact: true }).fill('明早汇总待办')
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await expect(dialog.getByText('明早汇总待办')).toBeVisible()
  // once 类型详情不重复展示「下次」（P1-3：下次即触发时间本身）
  await expect(dialog.getByText(/· 下次/)).toHaveCount(0)
})

test('定时任务弹窗：脏表单关闭需二次确认，继续编辑保留、放弃后清空', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: '定时任务' }).click()
  const dialog = page.getByTestId('scheduled-tasks-dialog')
  await expect(dialog).toBeVisible()
  await page.getByRole('button', { name: '创建定时任务' }).click()
  const titleInput = dialog.getByPlaceholder('可留空，将用任务内容前几字作为标题')
  const instructionInput = dialog.getByRole('textbox', { name: '任务内容', exact: true })
  await titleInput.fill('脏数据保护验证')
  await instructionInput.fill('汇总昨天的待办')
  // SelectTrigger 的 aria-label（对抗审查 a11y 修补）
  await expect(dialog.getByRole('combobox', { name: '触发方式' })).toBeVisible()
  const discard = page.getByRole('dialog').filter({ hasText: '放弃创建？' })

  // 遮罩点击（全新状态、无前置确认交互）：脏表单应弹确认，「继续编辑」保留草稿
  await page.mouse.click(5, 400)
  await expect(discard).toBeVisible()
  await discard.getByRole('button', { name: '继续编辑' }).click()
  await expect(discard).toHaveCount(0)
  await expect(titleInput).toHaveValue('脏数据保护验证')

  // Esc：脏表单不直接关闭，确认后「继续编辑」保留草稿
  await page.keyboard.press('Escape')
  await expect(discard).toBeVisible()
  await expect(dialog).toBeVisible()
  await discard.getByRole('button', { name: '继续编辑' }).click()
  await expect(discard).toHaveCount(0)
  await expect(titleInput).toHaveValue('脏数据保护验证')

  // 左栏任务切换：同样确认，「放弃」后落在该任务详情
  await dialog.getByRole('button', { name: /每日站会纪要/ }).click()
  await expect(discard).toBeVisible()
  await expect(titleInput).toHaveValue('脏数据保护验证')
  await discard.getByRole('button', { name: '继续编辑' }).click()
  await expect(discard).toHaveCount(0)
  await dialog.getByRole('button', { name: /每日站会纪要/ }).click()
  await discard.getByRole('button', { name: '放弃' }).click()
  await expect(discard).toHaveCount(0)
  await expect(dialog.getByText('执行记录')).toBeVisible()
  await expect(dialog.getByRole('heading', { name: '每日站会纪要' })).toBeVisible()

  // 关闭符路径同样确认；放弃后弹窗关闭
  await page.getByRole('button', { name: '创建定时任务' }).click()
  await titleInput.fill('脏数据保护验证')
  await page.getByRole('button', { name: '关闭' }).click()
  await expect(discard).toBeVisible()
  await discard.getByRole('button', { name: '放弃' }).click()
  await expect(dialog).toHaveCount(0)

  // 重开不残留创建态：先断言再点「创建定时任务」（其自带重置，先点会掩蔽残留缺陷）
  await page.getByRole('button', { name: '定时任务' }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('执行记录')).toBeVisible()
  await expect(dialog.getByText('请输入任务内容')).toHaveCount(0)
  await page.getByRole('button', { name: '创建定时任务' }).click()
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await expect(dialog.getByText('请输入任务内容')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  await page.getByRole('button', { name: '定时任务' }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('执行记录')).toBeVisible()
  await expect(dialog.getByText('请输入任务内容')).toHaveCount(0)
  await page.getByRole('button', { name: '创建定时任务' }).click()
  await expect(titleInput).toHaveValue('')
  await expect(instructionInput).toHaveValue('')

  // saving 中不静默锁死：悬挂 POST 期间创建按钮禁用、Esc 给 toast 反馈且弹窗保留
  await page.route('**/api/v2/super-assistant/scheduled-tasks', async route => {
    if (route.request().method() === 'POST') return
    return route.fallback()
  })
  await instructionInput.fill('慢创建验证')
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await expect(page.getByRole('button', { name: '创建', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: '创建定时任务' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(page.getByText('正在创建定时任务，请稍候…')).toBeVisible()
  await expect(dialog).toBeVisible()
})

test('定时任务弹窗：存量模板记录保留实例关联，新建任务仅产生事件', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: '定时任务' }).click()
  const dialog = page.getByTestId('scheduled-tasks-dialog')
  await expect(dialog).toBeVisible()

  // 历史目标只作为记录展示，已产生的实例继续可达。
  await dialog.getByRole('button', { name: /变更评审例会/ }).click()
  await expect(dialog.getByText(/原始目标：流程模板 · 代码变更评审/)).toBeVisible()
  await dialog.getByRole('button', { name: /\d{4}-\d{2}-\d{2}.*已完成/ }).click()
  await expect(dialog.getByText(/已按模板「代码变更评审」创建实例/)).toBeVisible()
  await expect(dialog.getByRole('button', { name: '在会话中继续' })).toHaveCount(0)
  await dialog.getByRole('button', { name: '查看实例' }).click()
  // 查看实例：定时任务弹窗关闭，任务实例弹窗深链选中该实例
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('task-instances-dialog')).toBeVisible()
  await expect(page.getByTestId('task-instance-lite')).toBeVisible()
  // 关闭后重开仍走「查看实例」深链（侧栏入口已隐藏）：每次打开重新落位实例详情，
  // 弹窗内状态随关闭重置、不残留上一次的视图；看板经弹窗内导航可达
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('task-instances-dialog')).toHaveCount(0)
  await openTaskInstancesDialog(page)
  await expect(page.getByTestId('task-instance-lite')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('task-instances-dialog')).toHaveCount(0)

  // 新日程不选择执行对象，只提交事件内容和时间设置。
  await page.getByRole('button', { name: '定时任务' }).click()
  await expect(dialog).toBeVisible()
  await page.getByRole('button', { name: '创建定时任务' }).click()
  await dialog.getByRole('combobox', { name: '触发方式' }).click()
  await page.getByRole('option', { name: '每天' }).click()
  await expect(dialog.getByRole('combobox', { name: '触发对象' })).toHaveCount(0)
  await expect(dialog.getByRole('combobox', { name: '流程模板' })).toHaveCount(0)
  await dialog.getByRole('textbox', { name: '任务内容' }).fill('产生每日评审提醒事件')
  await expect(dialog.getByText('规则路由统一处理到期事件，需要你决定的内容会进入决策事项。')).toBeVisible()

  const posted: Array<Record<string, unknown>> = []
  await page.route('**/api/v2/super-assistant/scheduled-tasks', route => {
    if (route.request().method() === 'POST') posted.push(route.request().postDataJSON())
    return route.fallback()
  })
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: '产生每日评审提醒事件' })).toBeVisible()
  expect(posted).toHaveLength(1)
  expect(posted[0]).not.toHaveProperty('target_kind')
  expect(posted[0]).not.toHaveProperty('target_template_id')
  expect(posted[0]).not.toHaveProperty('timezone')
  expect(posted[0].instruction).toBe('产生每日评审提醒事件')
})

test('multica 命令提示：未配置/未启用时输入 / 也不提供任何命令', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  const composer = page.getByRole('textbox', { name: '向超级助手发送消息' })
  await composer.fill('/')
  await expect(page.getByTestId('multica-command-hints')).toHaveCount(0)
  await composer.fill('/multica')
  await expect(page.getByTestId('multica-command-hints')).toHaveCount(0)
  await composer.fill('/multica:list_agents')
  await expect(page.getByTestId('multica-command-hints')).toHaveCount(0)
})

test('multica 命令提示：输入 / 即列出全部，前缀收窄、点选填充、参数区收起', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page, { multicaConfig: multicaEnabledFixture })
  await page.goto('/#/super-assistant')

  const composer = page.getByRole('textbox', { name: '向超级助手发送消息' })
  const hints = page.getByTestId('multica-command-hints')

  // 仅输入 / 即列出全部可用命令（由已启用集成的命令目录驱动）
  await composer.fill('/')
  await expect(hints).toBeVisible()
  await expect(hints.getByRole('button')).toHaveCount(3)
  await expect(hints.getByText('需确认')).toBeVisible()

  await composer.fill('/multica:l')
  await expect(hints.getByRole('button')).toHaveCount(2)
  await composer.fill('/multica:list_a')
  await expect(hints.getByRole('button')).toHaveCount(1)
  await hints.getByRole('button', { name: /list_agents/ }).click()
  await expect(composer).toHaveValue('/multica:list_agents')

  // 选中进入参数输入（出现空白）后提示收起；未知前缀同样收起
  await composer.fill('/multica:list_agents 进行中的')
  await expect(page.getByTestId('multica-command-hints')).toHaveCount(0)
  await composer.fill('/multica:warp')
  await expect(page.getByTestId('multica-command-hints')).toHaveCount(0)
})

test('近期会话默认限量 10 条，展开全部后显示完整列表且可收起', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const many = Array.from({ length: 13 }, (_, index) => ({
    id: `c-cap-${index}`, title: `批量会话 ${index + 1}`, model_config_id: 'model-1',
    status: 'active', created_at: at(0, 8), updated_at: at(0, 8),
  }))
  // 后注册的精确路由优先于 mockApis 的通用 /** 路由
  await page.route('**/api/v2/super-assistant/conversations', route => {
    if (route.request().method() === 'GET') return json(route, many)
    return route.fallback()
  })
  await page.goto('/#/super-assistant')

  const recent = page.locator('[data-workbench-group="recent"]')
  await expect(recent.locator('[data-workbench-conversation]')).toHaveCount(10)
  const toggle = page.locator('[data-workbench-group-toggle="recent"]')
  await expect(toggle).toHaveText('显示全部 13 个会话')

  await toggle.click()
  await expect(recent.locator('[data-workbench-conversation]')).toHaveCount(13)
  await expect(toggle).toHaveText('收起')

  await toggle.click()
  await expect(recent.locator('[data-workbench-conversation]')).toHaveCount(10)
})

test('会话时间按本地时区显示：naive UTC 串按 UTC 解析', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  // 后端实际返回形态：UTC 瞬间、无 Z 后缀；误按本地解析会慢 8 小时（上海）
  const naive = '2026-08-20T08:30:00'
  await page.route('**/api/v2/super-assistant/conversations', route => {
    if (route.request().method() === 'GET') {
      return json(route, [{
        id: 'c-naive', title: '时差验证', model_config_id: 'model-1',
        status: 'active', created_at: naive, updated_at: naive,
      }])
    }
    return route.fallback()
  })
  await page.goto('/#/super-assistant')

  const d = new Date(`${naive}Z`)
  const p2 = (n: number) => String(n).padStart(2, '0')
  // 窄列展示紧凑 MM-DD HH:mm，完整时间挂在时间戳 span 的 title 上
  const compact = `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
  const full = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${compact.slice(6)}`
  const row = page.locator('[data-workbench-conversation="c-naive"]')
  await expect(row).toContainText(compact)
  await expect(row.locator('span[title]')).toHaveAttribute('title', full)
})

test('会话行悬停时行高与相邻组位置不变（无抖动）', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  const row = page.locator('[data-workbench-conversation="c-today"]')
  const nextGroup = page.locator('[data-workbench-group="archived"]')
  const beforeBox = await row.boundingBox()
  const beforeY = (await nextGroup.boundingBox())?.y

  await row.hover()
  // 悬停后动作按钮可见（归档/删除浮出）
  await expect(row.getByRole('button', { name: '删除会话 今日需求梳理' })).toBeVisible()
  const hoverBox = await row.boundingBox()

  expectSameBoundingBox(beforeBox, hoverBox, '会话行')
  expect((await nextGroup.boundingBox())?.y).toBeCloseTo(beforeY ?? 0, 1)
})

test('会话附件：上传/展示/移除，且跨会话不可见', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  // c-today 预置 1 个附件 chip
  await expect(page.getByTestId('super-assistant-attachments')).toBeVisible()
  await expect(page.getByText('需求清单.md')).toBeVisible()

  // 附件 chips 展示在输入框上方
  const chipsBox = await page.getByTestId('super-assistant-attachments').boundingBox()
  const inputBox = await page.getByRole('textbox', { name: '向超级助手发送消息' }).boundingBox()
  expect(chipsBox && inputBox && chipsBox.y + chipsBox.height <= inputBox.y + 1).toBe(true)

  // 切到昨日会话：附件区不可见（跨会话隔离）
  await page.locator('[data-workbench-conversation="c-yesterday"] button').first().click()
  await expect(page.getByTestId('super-assistant-attachments')).toHaveCount(0)

  // 切回后重新出现
  await page.locator('[data-workbench-conversation="c-today"] button').first().click()
  await expect(page.getByTestId('super-assistant-attachments')).toBeVisible()

  // 上传新附件（隐藏 file input 驱动）
  await page.getByLabel('选择会话附件文件').setInputFiles({
    name: '会议纪要.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# 纪要'),
  })
  await expect.poll(() => mocks.fileUploads).toEqual(['会议纪要.md'])
  await expect(page.getByText('会议纪要.md')).toBeVisible()

  // 移除附件
  await page.getByRole('button', { name: '移除附件 会议纪要.md' }).click()
  await expect.poll(() => mocks.fileDeletes.length).toBe(1)
  await expect(page.getByText('会议纪要.md')).toHaveCount(0)
})

test('流式生成跨会话隔离：A 生成中切到 B，B 输入区不受影响且不串内容', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page, { chatDelayMs: 1500 })
  await page.goto('/#/super-assistant?conversation=c-today')

  await page.getByRole('textbox', { name: '向超级助手发送消息' }).fill('你好')
  await page.getByRole('button', { name: '发送消息' }).click()
  await expect(page.getByRole('button', { name: '停止生成' })).toBeVisible()

  // 生成中切到昨日会话：输入区不表现为发送中，可以正常输入与发送
  await page.locator('[data-workbench-conversation="c-yesterday"] button').first().click()
  await expect(page.getByRole('button', { name: '停止生成' })).toHaveCount(0)
  await page.getByRole('textbox', { name: '向超级助手发送消息' }).fill('B 会话消息')
  await expect(page.getByRole('button', { name: '发送消息' })).toBeEnabled()
  // A 会话的流式内容不得串到 B
  await expect(page.getByText('你好，我是超级助手')).toHaveCount(0)

  // A 完成后切回：消息从服务端刷新，内容完整可见
  await expect.poll(mocks.isChatDone).toBe(true)
  await page.locator('[data-workbench-conversation="c-today"] button').first().click()
  await expect(page.getByText('你好，我是超级助手')).toBeVisible()
})

test('生成中可继续输入并将下一条排队', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page, { chatDelayMs: 1500 })
  await page.goto('/#/super-assistant?conversation=c-today')

  await page.getByRole('textbox', { name: '向超级助手发送消息' }).fill('你好')
  await page.getByRole('button', { name: '发送消息' }).click()
  await expect(page.getByRole('button', { name: '停止生成' })).toBeVisible()

  await page.getByRole('textbox', { name: '向超级助手发送消息' }).fill('继续补充')
  await page.getByRole('button', { name: '发送消息' }).click()
  await expect(page.getByTestId('super-assistant-queued-prompt')).toContainText('继续补充')
  await expect(page.getByRole('button', { name: '停止生成' })).toBeVisible()
  await expect.poll(() => mocks.chatCalls.length).toBe(2)
})

test('会话模型选择器为 ReUI Select，选择后 PATCH 持久化', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  // 触发器背景与左侧「上下文」胶囊同 token（浅色 rgba(240,253,250,0.8)），
  // 锁死以防 bg-brand-soft/80 这类 alpha 死类回潮（该写法不生成 CSS，视觉无背景）
  const trigger = page.getByRole('combobox', { name: '会话模型' })
  await expect(trigger).toHaveCSS('background-color', 'rgba(240, 253, 250, 0.8)')

  // 取消选择（Escape）后 Radix 把焦点程序化还给触发器并命中 :focus-visible：
  // 只允许 1px brand 细边（#059669）作焦点指示，基础组件的 2px 粗环必须被 ring-0 压掉
  //（ring-0 的 box-shadow 是 0 宽多段阴影而非字面量 none，故断言"不含 2px 环"）
  await trigger.click()
  await page.keyboard.press('Escape')
  await expect(trigger).not.toHaveCSS('box-shadow', /2px/)
  await expect(trigger).toHaveCSS('border-color', 'rgb(5, 150, 105)')

  // c-today 当前为 model-1（DeepSeek）；Radix Select 选中相同值不触发 onValueChange，切到 Qwen
  await trigger.click()
  await page.getByRole('option', { name: /Qwen/ }).click()
  await expect.poll(() => mocks.patchBodies.length).toBe(1)
  expect(JSON.parse(mocks.patchBodies[0])).toMatchObject({ model_config_id: 'model-2' })
})

test('模型下拉底部「管理模型」为跳转入口：进入模型配置页且不切换会话模型', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  await page.getByRole('combobox', { name: '会话模型' }).click()
  await page.getByRole('option', { name: '管理模型' }).click()
  await page.waitForURL('**/#/models')
  // 哨兵项只做跳转：不发起会话模型切换 PATCH
  expect(mocks.patchBodies).toHaveLength(0)
})

test('未落地新会话视图模型选择器可用：选择暂存不发 PATCH，懒建与首发携带所选模型', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-earlier')

  // 有消息会话中点击新建会话：切到未落地视图，模型选择器仍可用并显示默认模型
  await page.getByRole('button', { name: '新建会话' }).click()
  await page.waitForTimeout(300)
  const trigger = page.getByRole('combobox', { name: '会话模型' })
  await expect(trigger).toBeEnabled()
  await expect(trigger).toContainText('DeepSeek')

  // 会话尚未落库：切换模型只暂存待生效值，不发 PATCH、也不提前建会话
  await trigger.click()
  await page.getByRole('option', { name: /Qwen/ }).click()
  await expect(trigger).toContainText('Qwen')
  await page.waitForTimeout(300)
  expect(mocks.patchBodies).toHaveLength(0)
  expect(mocks.createCalls).toHaveLength(0)

  // 发送首条消息触发懒建：create 与首轮 chat 均携带所选 model-2
  await page.getByRole('textbox', { name: '向超级助手发送消息' }).fill('第一条消息')
  await page.getByRole('button', { name: '发送消息' }).click()
  await expect.poll(() => mocks.createCalls.length).toBe(1)
  expect(JSON.parse(mocks.createCalls[0])).toMatchObject({ model_config_id: 'model-2' })
  await expect.poll(() => mocks.chatBodies.length).toBe(1)
  expect(JSON.parse(mocks.chatBodies[0])).toMatchObject({ model_config_id: 'model-2' })
  await expect(page.getByText('你好，我是超级助手')).toBeVisible()
})

test('删除会话走 ReUI 确认弹窗（非 window.confirm）', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant')

  const row = page.locator('[data-workbench-conversation="c-earlier"]')
  await row.hover()
  await row.getByRole('button', { name: '删除会话 上周数据摸底' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText(/确定删除会话「上周数据摸底」/)).toBeVisible()

  // 取消：弹窗关闭、会话仍在
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('[data-workbench-conversation="c-earlier"]')).toHaveCount(1)

  // 确认：DELETE 发出、会话移除
  await row.hover()
  await row.getByRole('button', { name: '删除会话 上周数据摸底' }).click()
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click()
  await expect.poll(() => mocks.deleteCalls).toEqual(['c-earlier'])
  await expect(page.locator('[data-workbench-conversation="c-earlier"]')).toHaveCount(0)
})

test('新建会话不落库：有消息会话中点击仅清空聊天区，发送首条消息才建会话', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  // c-today 是空会话：点击新建会话不创建
  await expect(page.getByTestId('super-assistant-composer')).toBeVisible()
  await page.getByRole('button', { name: '新建会话' }).click()
  await page.waitForTimeout(300)
  expect(mocks.createCalls).toHaveLength(0)

  // 切到有消息的 c-earlier：点击新建会话仅切到未落地的新会话视图，不建会话
  await page.locator('[data-workbench-conversation="c-earlier"] button').first().click()
  await expect(page.getByText('上周的答复')).toBeVisible()
  await page.getByRole('button', { name: '新建会话' }).click()
  await page.waitForTimeout(300)
  expect(mocks.createCalls).toHaveLength(0)
  await expect(page.locator('[data-workbench-conversation="c-new-1"]')).toHaveCount(0)
  // 聊天区已清空：历史消息不可见，回到品牌空态与标题占位，地址栏会话参数移除
  await expect(page.getByText('上周的答复')).toHaveCount(0)
  await expect(page.getByText('SuperAgent 工作空间 2.0', { exact: true })).toBeVisible()
  await expect(page.getByText('新的超级助手会话')).toBeVisible()
  await expect(page).not.toHaveURL(/conversation=/)

  // 未落地视图下再次点击：仍不创建
  await page.getByRole('button', { name: '新建会话' }).click()
  await page.waitForTimeout(300)
  expect(mocks.createCalls).toHaveLength(0)

  // 未落地视图下外部带同值深链（如悬浮窗跳回刚离开的会话）：不被已消费标记短路，正确切回
  await page.goto('/#/super-assistant?conversation=c-earlier')
  await expect(page.getByText('上周的答复')).toBeVisible()
  // 再次进入未落地视图，随后走发送路径
  await page.getByRole('button', { name: '新建会话' }).click()
  await page.waitForTimeout(300)
  expect(mocks.createCalls).toHaveLength(0)

  // 真正创建会话的时机是发送首条消息：懒建后消息投递进新会话并收到回复
  await page.getByRole('textbox', { name: '向超级助手发送消息' }).fill('第一条消息')
  await page.getByRole('button', { name: '发送消息' }).click()
  await expect.poll(() => mocks.createCalls.length).toBe(1)
  await expect.poll(() => mocks.chatCalls).toEqual(['c-new-1'])
  await expect(page.getByText('你好，我是超级助手')).toBeVisible()
})

test('空态只保留品牌一句话，输入框占位符不混入用户输入', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  const hero = page.getByText('SuperAgent 工作空间 2.0', { exact: true })
  await expect(hero).toBeVisible()
  await expect(page.getByRole('heading', { name: '超级助手', exact: true })).toHaveCount(0)
  await expect(page.getByText('查资料、写文档、操作平台工具，或委派专业助手完成特定领域的任务')).toHaveCount(0)
  await expect(page.getByText('试试这样问')).toHaveCount(0)
  // 品牌一句话是页面视觉主角：字号不小于 text-3xl（30px）
  const heroFontSize = await hero.evaluate(el => parseFloat(getComputedStyle(el).fontSize))
  expect(heroFontSize).toBeGreaterThanOrEqual(30)

  const textbox = page.getByRole('textbox', { name: '向超级助手发送消息' })
  await expect(textbox).toHaveAttribute('placeholder', '输入消息；Shift + Enter 换行')
  await textbox.fill('帮我梳理需求')
  await expect(textbox).toHaveValue('帮我梳理需求')
})

test('助手配置面板为白色背景', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  // 配置面板默认收起：点击展开
  const configToggle = page.locator('button[title="助手配置"]')
  if ((await configToggle.getAttribute('aria-expanded')) !== 'true') await configToggle.click()
  const panel = page.locator('section[aria-label="助手配置"]')
  await expect(panel).toBeVisible()
  await expect.poll(() => panel.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 255, 255)')
})

test('工具标签页：查看内置工具目录、可用性标注与启停切换', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  const configToggle = page.locator('button[title="助手配置"]')
  if ((await configToggle.getAttribute('aria-expanded')) !== 'true') await configToggle.click()
  // 分段控件第 3 个标签：工具（含计数后缀，用正则消歧）
  await page.getByRole('button', { name: /^工具/ }).click()
  const toolsTab = page.getByTestId('tools-tab')
  await expect(toolsTab).toBeVisible()
  await expect(page.getByTestId('tool-card-memory_search')).toBeVisible()
  await expect(page.getByTestId('tool-card-multica_create_task')).toContainText('写操作 · 执行前审批')
  // 条件不可用如实标注，与用户启停是两个维度
  await expect(page.getByTestId('tool-card-web_search')).toContainText('平台未配置搜索后端')
  // 业务域分组：组头带数量（mock 夹具 memory 组仅 1 个），卡片归属正确组
  await expect(page.getByTestId('tool-group-memory')).toContainText('记忆')
  await expect(page.getByTestId('tool-group-memory')).toContainText('1 个')
  await expect(page.getByTestId('tool-group-web')).toContainText('web_search')
  await expect(page.getByTestId('tool-group-multica')).toContainText('multica_create_task')

  // 查看参数：展开后可见参数名与必填标记
  await page.getByTestId('tool-card-memory_search').getByText('查看参数').click()
  await expect(page.getByTestId('tool-card-memory_search').getByText('query')).toBeVisible()

  // 启停切换：PATCH 落库后目录刷新，「已禁用」徽章出现；组头禁用计数联动
  await page.getByRole('switch', { name: '禁用工具 memory_search' }).click()
  await expect.poll(() => mocks.toolPatchCalls).toEqual([
    { name: 'memory_search', body: { enabled: false } },
  ])
  await expect(page.getByTestId('tool-card-memory_search')).toContainText('已禁用')
  await expect(page.getByTestId('tool-group-memory')).toContainText('已禁用 1')
  // 再启用：徽章消失
  await page.getByRole('switch', { name: '启用工具 memory_search' }).click()
  await expect.poll(() => mocks.toolPatchCalls).toHaveLength(2)
  await expect(page.getByTestId('tool-card-memory_search')).not.toContainText('已禁用')
  await expect(page.getByTestId('tool-group-memory')).not.toContainText('已禁用')
})

test('MCP 受约束登记：仅管理员可见，成功测试且清单非空后可登记，且只 PATCH constrained', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page, {
    mcpServers: [
      mcpServerFixture('mcp-ready', {
        last_test_status: 'success',
        last_test_message: '连接成功，发现 1 个工具',
        tool_manifest: [{ name: 'search_knowledge', description: '检索', input_schema: { type: 'object' } }],
      }),
      mcpServerFixture('mcp-untested'),
    ],
  })
  await page.goto('/#/super-assistant?conversation=c-today')

  const configToggle = page.locator('button[title="助手配置"]')
  if ((await configToggle.getAttribute('aria-expanded')) !== 'true') await configToggle.click()
  await page.getByRole('button', { name: /^MCP/ }).click()

  const card = (name: string) => page.locator('article').filter({ hasText: name })
  // 已测试且清单非空：登记开关可点
  await expect(page.getByRole('switch', { name: '登记受约束 MCP mcp-ready' })).toBeEnabled()
  // 未测试：按钮禁用并说明前置条件
  const untestedSwitch = page.getByRole('switch', { name: '登记受约束 MCP mcp-untested' })
  await expect(untestedSwitch).toBeDisabled()
  await expect(card('mcp-untested')).toContainText('先测试连接成功')

  // 测试成功只刷新工具清单，不自动登记
  await card('mcp-untested').getByRole('button', { name: '测试', exact: true }).click()
  await expect.poll(() => mocks.mcpTests).toEqual(['mcp-untested'])
  await expect(page.getByRole('switch', { name: '登记受约束 MCP mcp-untested' })).toBeEnabled()
  expect(mocks.mcpPatches).toHaveLength(0)

  // 管理员手工登记：PATCH 只带 constrained，不与连接/凭据变更同批
  await page.getByRole('switch', { name: '登记受约束 MCP mcp-untested' }).click()
  await expect.poll(() => mocks.mcpPatches).toEqual([
    { id: 'mcp-untested', body: { constrained: true } },
  ])
  await expect(page.getByRole('switch', { name: '撤销受约束 MCP mcp-untested' })).toHaveAttribute('aria-checked', 'true')
  await expect(card('mcp-untested')).toContainText('受约束')

  // 撤销同样只发 constrained 单字段
  await page.getByRole('switch', { name: '撤销受约束 MCP mcp-untested' }).click()
  await expect.poll(() => mocks.mcpPatches).toHaveLength(2)
  expect(mocks.mcpPatches[1]).toEqual({ id: 'mcp-untested', body: { constrained: false } })
})

test('MCP 受约束登记：非管理员不显示登记开关', async ({ page }) => {
  await seedAuth(page, 'viewer')
  await mockApis(page, {
    mcpServers: [mcpServerFixture('mcp-ready', {
      last_test_status: 'success',
      tool_manifest: [{ name: 'search_knowledge', description: '检索', input_schema: { type: 'object' } }],
    })],
  })
  await page.goto('/#/super-assistant?conversation=c-today')

  const configToggle = page.locator('button[title="助手配置"]')
  if ((await configToggle.getAttribute('aria-expanded')) !== 'true') await configToggle.click()
  await page.getByRole('button', { name: /^MCP/ }).click()
  await expect(page.getByText('mcp-ready', { exact: true })).toBeVisible()
  await expect(page.getByRole('switch', { name: /受约束 MCP/ })).toHaveCount(0)
})

test('重命名会话：点击其它处自动取消，Enter 仍可保存', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  // 点击表单外（聊天输入框）→ 自动取消编辑，不发 PATCH
  const titleButton = page.locator('section header').getByRole('button', { name: '今日需求梳理' })
  await titleButton.click()
  const renameInput = page.getByRole('textbox', { name: '编辑会话名称' })
  await expect(renameInput).toBeVisible()
  await renameInput.fill('改名尝试')
  await page.getByRole('textbox', { name: '向超级助手发送消息' }).click()
  await expect(renameInput).toHaveCount(0)
  expect(mocks.patchBodies).toHaveLength(0)
  await expect(page.locator('section header').getByRole('button', { name: '今日需求梳理' })).toBeVisible()

  // Enter 保存路径不受影响
  await page.locator('section header').getByRole('button', { name: '今日需求梳理' }).click()
  await page.getByRole('textbox', { name: '编辑会话名称' }).fill('新名称')
  await page.getByRole('textbox', { name: '编辑会话名称' }).press('Enter')
  await expect.poll(() => mocks.patchBodies.length).toBe(1)
  expect(JSON.parse(mocks.patchBodies[0])).toMatchObject({ title: '新名称' })
})

test('聊天区域右键菜单：空白处弹出六项入口，气泡与输入框放行原生菜单', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  // 有消息会话：消息滚动区空白处右键弹菜单，六项齐备且顺序固定（提交工单紧随会话纪要）
  await page.goto('/#/super-assistant?conversation=c-earlier')
  await expect(page.getByText('上周的答复')).toBeVisible()
  const menu = await openChatActionsMenu(page)
  const itemKeys = await menu.locator('[data-ctx-item]').evaluateAll(
    els => els.map(el => (el as HTMLElement).dataset.ctxItem),
  )
  expect(itemKeys).toEqual(['decisions', 'kaneo', 'weknora', 'integrations', 'summary', 'ticket'])
  for (const label of ['决策事项', '项目管理', '领域知识', '能力拓展', '会话纪要', '提交工单']) {
    await expect(menu.getByText(label, { exact: true })).toBeVisible()
  }
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)

  // 消息气泡（用户/助手消息内容）上右键：放行浏览器原生菜单，不弹自研菜单
  await page.locator('#super-assistant-msg-m-e1').click({ button: 'right' })
  await expect(page.locator('[data-ctx-menu="super-assistant-chat"]')).toHaveCount(0)
  await page.locator('#super-assistant-msg-m-e2').click({ button: 'right' })
  await expect(page.locator('[data-ctx-menu="super-assistant-chat"]')).toHaveCount(0)

  // 空会话态（新会话，未落地视图）空白处同样弹出六项
  await page.getByRole('button', { name: '新建会话' }).click()
  await expect(page).not.toHaveURL(/conversation=/)
  await expect(page.getByTestId('super-assistant-composer')).toBeVisible()
  const emptyMenu = await openChatActionsMenu(page)
  await expect(emptyMenu.locator('[data-ctx-item]')).toHaveCount(6)
  await page.keyboard.press('Escape')

  // 输入框（空会话态下位于聊天区菜单宿主内）右键保留浏览器原生菜单
  await page.getByRole('textbox', { name: '向超级助手发送消息' }).click({ button: 'right' })
  await expect(page.locator('[data-ctx-menu="super-assistant-chat"]')).toHaveCount(0)
})

test('知识库（WeKnora）：入口配置异常协议时不领票不跳转，右键菜单退化为就地重试', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  // 入口配置下发非法协议：右键菜单不提供跳转（不领票），退化为重新拉取入口配置
  let weknoraServed = 0
  await page.route('**/api/v2/super-assistant/weknora', route => {
    weknoraServed += 1
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: { web_url: 'javascript:alert(1)' } }),
    })
  })
  await page.goto('/#/super-assistant')

  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="weknora"]').click()
  // StrictMode 挂载期双发（2 次）+ 菜单项触发的重拉（1 次）
  await expect.poll(() => weknoraServed).toBeGreaterThanOrEqual(3)
  expect(mocks.weknoraEntryCalls).toHaveLength(0)
  expect(await page.locator('a[href^="javascript:"]').count()).toBe(0)
})

test('知识库（WeKnora）：免登录跳转地址回环时改写为当前访问主机，票据保留', async ({ page, baseURL }) => {
  await seedAuth(page)
  await mockApis(page)
  const hostname = new URL(baseURL!).hostname
  const backendHost = hostname === 'localhost' ? '127.0.0.1' : 'localhost'
  const expectedUrl = `http://${hostname}:8089/sso/entry?ticket=ticket-1.signature`
  // 后端 entry 下发回环 origin（内网部署未显式配置 WEKNORA_WEB_URL）时，
  // 跳转地址与领域知识入口套用同一回环改写：主机换成当前访问主机、协议/
  // 端口/票据保留——与 Kaneo（严格保留 canonical origin）的差异有此用例钉住。
  // 覆盖式 route 接管了 mockApis 的通用处理器，请求计数在本地自行维护。
  let entryCalls = 0
  await page.route('**/api/v2/super-assistant/weknora/entry', route => {
    entryCalls += 1
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: { redirect_url: `http://${backendHost}:8089/sso/entry?ticket=ticket-1.signature` } }),
    })
  })
  // 拦截实际页面主机的落点，弹窗不接触本机其他服务。
  await page.context().route(url => url.origin === new URL(expectedUrl).origin, route => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: '<!doctype html><title>WeKnora</title><p>WeKnora 原生登录</p>',
  }))
  await page.goto('/#/super-assistant')

  // 聊天区域右键菜单「领域知识」点击：领一次性票据新标签进入改写后的入口地址
  const menu = await openChatActionsMenu(page)
  const popupPromise = page.waitForEvent('popup')
  await menu.locator('[data-ctx-item="weknora"]').click()
  const popup = await popupPromise
  await popup.waitForURL(expectedUrl)
  expect(entryCalls).toBe(1)
  await popup.close()
})

test('知识库（WeKnora）：免登录票据领取失败时如实报错，空白标签被关闭，入口保留', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  // 后端 fail-closed（如部署未配置中继凭据）：领取票据 503
  await page.route('**/api/v2/super-assistant/weknora/entry', route => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ detail: '领域知识单点登录未配置' }),
  }))
  await page.goto('/#/super-assistant')

  // 聊天区域右键菜单「领域知识」点击：同步打开的空白标签在票据失败后被关闭
  const menu = await openChatActionsMenu(page)
  const popupPromise = page.waitForEvent('popup')
  await menu.locator('[data-ctx-item="weknora"]').click()
  const popup = await popupPromise
  await expect(page.getByText('领域知识入口打开失败')).toBeVisible()
  await expect.poll(() => popup.isClosed()).toBe(true)
  // 入口保留：右键菜单再次弹出且领域知识项仍在（原生 Web 直开仍是可用兜底）
  const menuAgain = await openChatActionsMenu(page)
  await expect(menuAgain.locator('[data-ctx-item="weknora"]')).toBeVisible()
})

test('聊天区域右键菜单：各入口点击行为正确（含提交工单弹全站工单弹窗）', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  // Kaneo/WeKnora 原生页面在测试网络外：本地兜底响应只验证新标签跳转与 opener 隔离
  await page.context().route(/^https:\/\/kaneo\.example\.com:8445(?:\/.*)?$/, route => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: '<!doctype html><title>Kaneo</title><p>Kaneo 项目管理</p>',
  }))
  await page.context().route(/^https:\/\/weknora\.example\.com:8443(?:\/.*)?$/, route => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: '<!doctype html><title>WeKnora</title><p>WeKnora 原生登录</p>',
  }))
  await page.goto('/#/super-assistant')

  await expect.poll(() => mocks.kaneoCalls.length).toBeGreaterThanOrEqual(1)
  expect(mocks.kaneoCalls[0]).toContain('/api/v2/super-assistant/kaneo')
  // 页面加载不领票：票据只在点击时签发（90s 一次性）
  expect(mocks.kaneoEntryCalls).toHaveLength(0)

  // 决策事项：打开弹窗并回写 ?decisions=1 深链（canUseAutoLoop 门控与原按钮一致）
  let menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="decisions"]').click()
  const decisionsDialog = page.getByRole('dialog', { name: '决策事项', exact: true })
  await expect(decisionsDialog).toBeVisible()
  await expect(page).toHaveURL(/decisions=1/)
  // 菜单项点击后菜单层可能仍在卸载（动画/清理竞态）：先等菜单完全卸载再按 Esc，
  // 否则 Esc 被菜单层吞掉、弹窗保持打开（高负载下曾复现）
  await expect(page.locator('[data-ctx-menu="super-assistant-chat"]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(decisionsDialog).toHaveCount(0)

  // 能力拓展：打开条件挂载的常开弹层
  menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="integrations"]').click()
  const integrationsDialog = page.getByRole('dialog')
  await expect(integrationsDialog.getByRole('heading', { name: '能力拓展' })).toBeVisible()
  await expect(page.locator('[data-ctx-menu="super-assistant-chat"]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(integrationsDialog).toHaveCount(0)

  // 会话纪要：打开纪要弹窗
  menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="summary"]').click()
  const summaryDialog = page.getByRole('dialog', { name: '会话纪要' })
  await expect(summaryDialog).toBeVisible()
  await expect(page.locator('[data-ctx-menu="super-assistant-chat"]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(summaryDialog).toHaveCount(0)

  // 提交工单：打开全站工单提交弹窗（与侧栏会话右键「反馈问题」同一弹窗，提交链路由 tickets.spec 覆盖）
  menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="ticket"]').click()
  const ticketDialog = page.getByRole('dialog').filter({ hasText: '反馈内容' })
  await expect(ticketDialog).toBeVisible()
  await expect(page.locator('[data-ctx-menu="super-assistant-chat"]')).toHaveCount(0)
  await ticketDialog.getByRole('button', { name: /关闭|取消/ }).first().click()
  await expect(ticketDialog).toHaveCount(0)

  // 项目管理（Kaneo）：领一次性票据后新标签进入 Kaneo origin 的免登录入口
  // （登录由网关中继完成），window.opener 已被隔离
  menu = await openChatActionsMenu(page)
  const kaneoPopupPromise = page.waitForEvent('popup')
  await menu.locator('[data-ctx-item="kaneo"]').click()
  const kaneoPopup = await kaneoPopupPromise
  await kaneoPopup.waitForURL('https://kaneo.example.com:8445/sso/entry?ticket=ticket-1.signature')
  expect(mocks.kaneoEntryCalls).toHaveLength(1)
  expect(mocks.kaneoEntryCalls[0]).toContain('/api/v2/super-assistant/kaneo/entry')
  expect(await kaneoPopup.evaluate(() => window.opener)).toBeNull()
  await kaneoPopup.close()

  // 领域知识（WeKnora）：同样领一次性票据新标签进入免登录入口
  menu = await openChatActionsMenu(page)
  const weknoraPopupPromise = page.waitForEvent('popup')
  await menu.locator('[data-ctx-item="weknora"]').click()
  const weknoraPopup = await weknoraPopupPromise
  await weknoraPopup.waitForURL('https://weknora.example.com:8443/sso/entry?ticket=ticket-1.signature')
  expect(mocks.weknoraEntryCalls).toHaveLength(1)
  expect(mocks.weknoraEntryCalls[0]).toContain('/api/v2/super-assistant/weknora/entry')
  expect(await weknoraPopup.evaluate(() => window.opener)).toBeNull()
  await weknoraPopup.close()
})

test('窄屏：溢出菜单移除五大入口仅留实时浏览器/长期记忆/助手配置，聊天右键菜单同样可用', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/#/super-assistant?conversation=c-earlier')

  // 窄屏「更多操作」溢出菜单：五大功能入口已迁入聊天区域右键菜单，保留定时任务
  // （头部图标窄屏让位标题的镜像项）/实时浏览器/长期记忆/助手配置四项
  await page.getByRole('button', { name: '更多操作' }).click()
  const menu = page.getByRole('dialog')
  await expect(menu.getByRole('button')).toHaveCount(4)
  await expect(menu.getByRole('button').nth(0)).toHaveText(/定时任务/)
  await expect(menu.getByRole('button').nth(1)).toHaveText(/实时浏览器/)
  await expect(menu.getByRole('button').nth(2)).toHaveText(/长期记忆/)
  await expect(menu.getByRole('button').nth(3)).toHaveText(/助手配置/)
  await page.keyboard.press('Escape')

  // 聊天区域右键菜单在窄屏同样弹出且六项齐备
  const chatMenu = await openChatActionsMenu(page)
  await expect(chatMenu.locator('[data-ctx-item]')).toHaveCount(6)
})

test('项目管理（Kaneo）：加载失败与非法协议不领票不跳转，恢复后免登录新标签可达', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  // Kaneo 原生页面在测试网络外：本地兜底响应只验证新标签跳转
  await page.context().route(/^https:\/\/kaneo\.example\.com:8445(?:\/.*)?$/, route => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: '<!doctype html><title>Kaneo</title><p>Kaneo 项目管理</p>',
  }))
  // 依次制造三种后端态：500（加载失败）→ javascript:（异常协议）→ 公网地址（恢复）；
  // 用 phase 而非调用序号取值，兼容 StrictMode 挂载期 effect 双发
  let phase = 0
  let kaneoServed = 0
  await page.route('**/api/v2/super-assistant/kaneo', route => {
    kaneoServed += 1
    if (phase === 0) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'kaneo down' }) })
    }
    const webUrl = phase === 1 ? 'javascript:alert(1)' : 'https://kaneo.example.com:8445'
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { web_url: webUrl } }) })
  })
  await page.goto('/#/super-assistant')

  // 初次加载失败：右键菜单点击「项目管理」→ 就地重试并如实报错（不领票、不跳转）
  let menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="kaneo"]').click()
  await expect(page.getByText('项目管理入口加载失败')).toBeVisible()
  expect(mocks.kaneoEntryCalls).toHaveLength(0)

  // 重试落到非法协议：仍不提供跳转（不领票），页面不出现 javascript: 链接
  phase = 1
  menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="kaneo"]').click()
  await expect.poll(() => kaneoServed).toBeGreaterThanOrEqual(4)
  expect(mocks.kaneoEntryCalls).toHaveLength(0)
  expect(await page.locator('a[href^="javascript:"]').count()).toBe(0)

  // 再次重试拿到公网地址：入口恢复，再次点击即免登录新标签跳转
  // （拉取期间菜单项禁用，点击自动等待恢复；跳转 URL 来自 entry 票据）
  phase = 2
  menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="kaneo"]').click()
  await expect.poll(() => kaneoServed).toBeGreaterThanOrEqual(5)
  menu = await openChatActionsMenu(page)
  const popupPromise = page.waitForEvent('popup')
  await menu.locator('[data-ctx-item="kaneo"]').click()
  const popup = await popupPromise
  await popup.waitForURL('https://kaneo.example.com:8445/sso/entry?ticket=ticket-1.signature')
  expect(mocks.kaneoEntryCalls).toHaveLength(1)
  await popup.close()
})

test('项目管理（Kaneo）：免登录票据领取失败时如实报错，空白标签被关闭，入口保留', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  // 后端 fail-closed（如部署未配置中继凭据）：领取票据 503
  await page.route('**/api/v2/super-assistant/kaneo/entry', route => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ detail: '项目任务单点登录未配置' }),
  }))
  await page.goto('/#/super-assistant')

  // 聊天区域右键菜单「项目管理」点击：同步打开的空白标签在票据失败后被关闭
  const menu = await openChatActionsMenu(page)
  const popupPromise = page.waitForEvent('popup')
  await menu.locator('[data-ctx-item="kaneo"]').click()
  const popup = await popupPromise
  await expect(page.getByText('项目管理入口打开失败')).toBeVisible()
  await expect.poll(() => popup.isClosed()).toBe(true)
  // 入口保留：右键菜单再次弹出且项目管理项仍在（原生 Web 直开仍是可用兜底）
  const menuAgain = await openChatActionsMenu(page)
  await expect(menuAgain.locator('[data-ctx-item="kaneo"]')).toBeVisible()
})

test('能力拓展：multica 多 profile——添加、测试连接、选工作区与保存', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  // 契约断言采集：/multica/profiles* 的任何响应体都不得回显 token 明文
  // （后端加密存储、永不回显；mock 行目录/响应同样遵守）
  const profileReplies: Array<Record<string, unknown>> = []
  page.on('response', async response => {
    if (!response.url().includes('/super-assistant/multica/profiles')) return
    try {
      profileReplies.push(await response.json())
    } catch { /* 204 等空响应体忽略 */ }
  })
  await page.goto('/#/super-assistant')

  // 能力拓展已是真实功能：入口已迁入聊天区域右键菜单（原头部按钮移除），
  // 打开左侧集成类型 tabs（multica / 远程助手），multica 默认选中：
  // 平台默认只读卡 + 空「自定义配置」目录
  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="integrations"]').click()
  const integrationsDialog = page.getByRole('dialog')
  await expect(integrationsDialog.getByRole('heading', { name: '能力拓展' })).toBeVisible()
  const multicaTab = integrationsDialog.locator('[data-integrations-tab="multica"]')
  await expect(multicaTab).toHaveAttribute('aria-selected', 'true')
  await expect(integrationsDialog.getByTestId('multica-config-card')).toBeVisible()
  await expect(integrationsDialog.getByTestId('multica-default-card')).toContainText('平台默认')
  await expect(integrationsDialog.getByTestId('multica-default-card')).toContainText('当前使用')
  await expect(integrationsDialog.getByTestId('multica-default-card')).toContainText('未配置服务地址')
  // 部署未下发 web_url 时不显示「打开 Multica」外链。
  await expect(integrationsDialog.getByTestId('multica-open-web')).toHaveCount(0)
  // 左栏仅两类集成，旧「文件夹同步」不再提供
  await expect(integrationsDialog.locator('[data-integrations-tab]')).toHaveCount(2)
  await expect(integrationsDialog.locator('[data-integrations-tab="folder-sync"]')).toHaveCount(0)
  // 等入场缩放动画结束再量尺寸，避免动画中的包围盒参与比较
  await page.waitForTimeout(300)

  // 切到远程助手 tab 面板替换，切回 multica 目录仍在；弹窗固定宽高：切 tab 前后尺寸不变
  const shellBefore = await integrationsDialog.boundingBox()
  await integrationsDialog.locator('[data-integrations-tab="remote-agents"]').click()
  await expect(integrationsDialog.getByTestId('multica-config-card')).toHaveCount(0)
  const shellAfter = await integrationsDialog.boundingBox()
  expect(Math.abs(shellBefore!.height - shellAfter!.height)).toBeLessThanOrEqual(1)
  expect(Math.abs(shellBefore!.width - shellAfter!.width)).toBeLessThanOrEqual(1)
  const remoteAgentsLabel = integrationsDialog.locator('[data-integrations-tab="remote-agents"]').locator('span').first()
  expect(await remoteAgentsLabel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await multicaTab.click()
  await expect(integrationsDialog.getByTestId('multica-config-card')).toBeVisible()

  // 添加自定义配置：名称/服务地址/token → 测试连接（无 id 走旧 /multica/test 契约）→ 选工作区 → 保存
  await integrationsDialog.getByTestId('multica-profile-add-button').click()
  await expect(integrationsDialog.getByTestId('multica-profile-form')).toBeVisible()
  await integrationsDialog.getByTestId('multica-profile-name').fill('客户支持')
  await integrationsDialog.getByTestId('multica-base-url').fill('http://127.0.0.1:8080')
  await integrationsDialog.getByTestId('multica-web-url').fill('http://127.0.0.1:18100')
  await integrationsDialog.getByTestId('multica-token').fill('mul-e2e-token')
  await integrationsDialog.getByTestId('multica-test-button').click()
  await expect(integrationsDialog.getByTestId('multica-test-result')).toContainText('连接成功')
  await expect.poll(() => mocks.multicaTests.length).toBe(1)
  expect(mocks.multicaTests[0]).toEqual({ base_url: 'http://127.0.0.1:8080', token: 'mul-e2e-token' })

  await integrationsDialog.getByRole('combobox', { name: 'Multica 工作区' }).click()
  await page.getByRole('option', { name: 'E2E 工作区' }).click()
  await integrationsDialog.getByRole('checkbox', { name: '启用集成' }).check()
  await integrationsDialog.getByTestId('multica-profile-save-button').click()
  await expect.poll(() => mocks.multicaProfileCreates.length).toBe(1)
  expect(mocks.multicaProfileCreates[0]).toMatchObject({
    name: '客户支持',
    base_url: 'http://127.0.0.1:8080',
    web_url: 'http://127.0.0.1:18100',
    token: 'mul-e2e-token',
    workspace_id: 'ws-2',
    // 选中工作区的显示名随保存持久化（下拉兜底显示名称而非裸 UUID）
    workspace_name: 'E2E 工作区',
    enabled: true,
  })
  // mock 行目录收录新建行：列表出现该行（非激活态带「激活」按钮），表单收起
  const profileList = integrationsDialog.getByTestId('multica-profile-list')
  await expect(profileList.getByTestId('multica-profile-row')).toHaveCount(1)
  await expect(profileList.getByTestId('multica-profile-row')).toContainText('客户支持')
  await expect(profileList.getByTestId('multica-profile-activate')).toBeVisible()
  await expect(integrationsDialog.getByTestId('multica-profile-form')).toHaveCount(0)

  // token 永不回显：至少「初始目录 + 创建 + 创建后刷新」三轮响应均已到达，
  // 逐一检查所有 /multica/profiles* 响应体不含 token 字段，界面也不出现明文
  await expect.poll(() => profileReplies.length).toBeGreaterThanOrEqual(3)
  for (const reply of profileReplies) {
    const rows = Array.isArray(reply.profiles)
      ? reply.profiles as Array<Record<string, unknown>>
      : [reply]
    for (const row of rows) expect(row).not.toHaveProperty('token')
  }
  await expect(integrationsDialog).not.toContainText('mul-e2e-token')

  // 窄屏（<md）：头部五按钮已迁入聊天区域右键菜单，弹窗能力不变（先关弹窗腾出聊天区）
  await page.keyboard.press('Escape')
  await expect(integrationsDialog).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 844 })
  const narrowMenu = await openChatActionsMenu(page)
  await narrowMenu.locator('[data-ctx-item="integrations"]').click()
  await expect(page.getByRole('dialog').getByRole('heading', { name: '能力拓展' })).toBeVisible()
})

test('能力拓展：长配置与操作在桌面和窄屏均不被裁切', async ({ page }) => {
  const profileName = '客户支持与交付协作工作台'.repeat(4)
  const serviceUrl = `https://multica.example.com/${'workspace-api-'.repeat(6)}`
  const agentName = '客户知识库与工单处理助手'.repeat(4)
  await seedAuth(page)
  await mockApis(page, {
    multicaConfig: multicaEnabledFixture,
    multicaProfiles: [
      multicaDefaultProfileFixture({ is_active: false, token_set: true, web_url: 'https://multica.example.com:8446' }),
      multicaCustomProfileFixture({ name: profileName, base_url: serviceUrl, is_active: true, last_test_status: 'error' }),
    ],
    remoteAgents: [{
      id: 'ra-layout', key: 'remote.customer-support-and-delivery-knowledge', label: agentName,
      endpoint: 'https://agent.example.com/turn', description: '检索客服知识库',
      mode: 'direct', enabled: false, token_set: true, timeout_seconds: 120, last_turn_at: null, last_seen_at: null,
    }],
  })

  async function expectReachable(control: Locator) {
    await control.scrollIntoViewIfNeeded()
    await expect.poll(() => control.evaluate(el => {
      const bounds = el.getBoundingClientRect()
      const panel = el.closest('[role="tabpanel"]')!.getBoundingClientRect()
      const dialog = el.closest('[role="dialog"]')!
      const shell = dialog.getBoundingClientRect()
      const y = (bounds.top + bounds.bottom) / 2
      return dialog.scrollWidth <= dialog.clientWidth + 1 &&
        bounds.left >= Math.max(0, panel.left, shell.left) &&
        bounds.right <= Math.min(innerWidth, panel.right, shell.right) &&
        [bounds.left + 2, (bounds.left + bounds.right) / 2, bounds.right - 2].every(x =>
          el.contains(document.elementFromPoint(x, y)),
        )
    }), { message: `检查控件左右两侧和中心的点击命中：${control}` }).toBe(true)
  }

  for (const width of [1280, 390]) {
    await test.step(`${width}px 视口`, async () => {
      await page.setViewportSize({ width, height: 720 })
      await page.goto('/#/super-assistant')
      const menu = await openChatActionsMenu(page)
      await menu.locator('[data-ctx-item="integrations"]').click()
      const dialog = page.getByRole('dialog', { name: '能力拓展' })
      const row = dialog.getByTestId('multica-profile-row')
      await expect(row).toContainText('测试失败')
      for (const text of [profileName, serviceUrl]) {
        await expect.poll(() => row.getByText(text).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      }
      await expectReachable(dialog.getByTestId('multica-open-web'))
      await expectReachable(row.getByTestId('multica-profile-open-web'))
      await expectReachable(row.getByTestId('multica-profile-delete'))
      await expectReachable(dialog.getByTestId('multica-profile-add-button'))

      await row.getByRole('button', { name: '编辑' }).click()
      await expectReachable(dialog.getByRole('combobox', { name: 'Multica 工作区' }))
      await expectReachable(dialog.getByTestId('multica-profile-save-button'))
      await dialog.getByRole('tab', { name: '远程助手' }).click()
      await expectReachable(dialog.getByRole('button', { name: `删除 ${agentName}` }))
      await expectReachable(dialog.getByTestId('remote-agent-invite-create'))
      await dialog.getByRole('button', { name: '手动配置' }).click()
      await expectReachable(dialog.getByRole('spinbutton', { name: '超时（秒）' }))
      await expectReachable(dialog.getByTestId('remote-agent-save-button'))
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
    })
  }
})

test('multica 多 profile：激活自定义配置与停用回默认', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page, {
    multicaConfig: multicaEnabledFixture,
    multicaProfiles: [
      // 部署显式配置了原生入口：默认卡提供「打开 Multica」外链
      multicaDefaultProfileFixture({ is_active: false, web_url: 'http://localhost:18100' }),
      multicaCustomProfileFixture({ is_active: true }),
    ],
  })
  await page.goto('/#/super-assistant')

  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="integrations"]').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByTestId('multica-config-card')).toBeVisible()

  // 激活行：当前使用徽章 + 「停用并回默认」；默认卡非激活；可用命令由 effective 驱动
  const row = dialog.getByTestId('multica-profile-row')
  await expect(row).toContainText('客户支持')
  await expect(row).toContainText('当前使用')
  await expect(dialog.getByTestId('multica-default-card')).not.toContainText('当前使用')
  await expect(dialog.getByTestId('multica-effective-commands')).toContainText('/multica:list_agents')

  // 入口均使用后端下发的 web_url，新窗口隔离；默认卡与自定义行互不串用
  const openWebLink = dialog.getByTestId('multica-default-card').getByTestId('multica-open-web')
  await expect(openWebLink).toBeVisible()
  await expect(openWebLink).toHaveAttribute('href', 'http://localhost:18100')
  await expect(openWebLink).toHaveAttribute('target', '_blank')
  await expect(openWebLink).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(row.getByTestId('multica-open-web')).toHaveCount(0)

  // custom 行的「打开工作台」使用 profile 显式保存的 Web origin，新窗口隔离打开
  const customOpenWeb = row.getByTestId('multica-profile-open-web')
  await expect(customOpenWeb).toBeVisible()
  await expect(customOpenWeb).toHaveAttribute('href', 'http://127.0.0.1:18100')
  await expect(customOpenWeb).toHaveAttribute('target', '_blank')
  await expect(customOpenWeb).toHaveAttribute('rel', 'noopener noreferrer')

  // 从真实点击产生的窗口验证不同入口；路由在 context 层拦截新标签的首次请求。
  const targets = [
    { link: openWebLink, url: 'http://localhost:18100/', heading: '捆绑 Multica' },
    { link: customOpenWeb, url: 'http://127.0.0.1:18100/', heading: '客户支持 Multica' },
  ]
  for (const { link, url, heading } of targets) {
    await page.context().route(url, route => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: `<h1>${heading}</h1>`,
    }))
    const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()])
    await expect(popup).toHaveURL(url)
    await expect(popup.getByRole('heading', { name: heading })).toBeVisible()
    await popup.close()
  }

  // 停用并回默认 = 激活平台默认 profile（POST /profiles/{default_id}/activate）
  await dialog.getByTestId('multica-profile-deactivate').click()
  await expect.poll(() => mocks.multicaProfileActivates).toEqual(['mp-default'])
  await expect(dialog.getByTestId('multica-default-card')).toContainText('当前使用')
  await expect(row).not.toContainText('当前使用')
  await expect(row.getByTestId('multica-profile-activate')).toBeVisible()

  // 再激活自定义配置
  await row.getByTestId('multica-profile-activate').click()
  await expect.poll(() => mocks.multicaProfileActivates).toEqual(['mp-default', 'mp-custom-1'])
  await expect(row).toContainText('当前使用')
})

test('multica 平台默认：部署了一键直达时「打开 Multica」领票进入免登录入口', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page, {
    multicaConfig: multicaEnabledFixture,
    multicaProfiles: [
      multicaDefaultProfileFixture({
        is_active: true, web_url: 'https://multica.example.com:8446', sso_entry: true,
      }),
    ],
  })
  await page.goto('/#/super-assistant')

  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="integrations"]').click()
  const entry = page.getByRole('dialog').getByTestId('multica-open-web')
  await expect(entry).toHaveAttribute('data-sso-entry', 'true')
  // 原生直开兜底仍在：href 仍是部署下发的 web_url（修饰键/中键点击走它）
  await expect(entry).toHaveAttribute('href', 'https://multica.example.com:8446')

  // 普通左键：领一次性票据后新标签进入 Multica origin 的免登录入口
  // （登录由 multica-gateway 中继完成），window.opener 已被隔离。外部 origin
  // 在测试里就地应答，用例不依赖外网解析。
  await page.context().route('https://multica.example.com:8446/**',
    route => route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>multica</body></html>' }))
  const popupPromise = page.waitForEvent('popup')
  await entry.click()
  const popup = await popupPromise
  await popup.waitForURL('https://multica.example.com:8446/sso/entry?ticket=ticket-1.signature')
  expect(mocks.multicaEntryCalls).toHaveLength(1)
  expect(mocks.multicaEntryCalls[0]).toContain('/api/v2/super-assistant/multica/entry')
  expect(await popup.evaluate(() => window.opener)).toBeNull()
  await popup.close()
})

test('multica 平台默认：未部署一键直达时保持原生链接、点击不领票', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page, {
    multicaConfig: multicaEnabledFixture,
    multicaProfiles: [
      multicaDefaultProfileFixture({ is_active: true, web_url: 'https://multica.example.com:8446' }),
    ],
  })
  await page.goto('/#/super-assistant')

  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="integrations"]').click()
  const entry = page.getByRole('dialog').getByTestId('multica-open-web')
  await expect(entry).toHaveAttribute('href', 'https://multica.example.com:8446')
  await expect(entry).not.toHaveAttribute('data-sso-entry', /.+/)

  // 原生 target=_blank 直开（Multica 自带的验证码登录页），不经票据接口。
  // 链接带 rel=noopener：新页面与打开方没有 opener 关系，按上下文的页面事件捕获。
  await page.context().route('https://multica.example.com:8446/**',
    route => route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>multica login</body></html>' }))
  const nativePagePromise = page.context().waitForEvent('page')
  await entry.click()
  const nativePage = await nativePagePromise
  await nativePage.waitForURL('https://multica.example.com:8446/')
  expect(await nativePage.evaluate(() => window.opener)).toBeNull()
  await nativePage.close()
  expect(mocks.multicaEntryCalls).toHaveLength(0)
})

test('multica 多 profile：编辑保存（PATCH 不回传 token）与删除确认', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page, {
    multicaProfiles: [
      multicaDefaultProfileFixture(),
      multicaCustomProfileFixture(),
    ],
  })
  await page.goto('/#/super-assistant')

  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="integrations"]').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByTestId('multica-config-card')).toBeVisible()

  // 编辑：打开表单即实时拉取该 profile 的全量工作区（StrictMode 开发态 effect
  // 双触发，调用数按 ≥1 断言）；表单回显已存字段但 token 永不回显
  await dialog.getByTestId('multica-profile-row').getByRole('button', { name: '编辑' }).click()
  const form = dialog.getByTestId('multica-profile-form')
  await expect(form).toBeVisible()
  await expect(form.getByTestId('multica-profile-name')).toHaveValue('客户支持')
  await expect(form.getByTestId('multica-base-url')).toHaveValue('http://127.0.0.1:8080')
  const webUrl = form.getByTestId('multica-web-url')
  await expect(webUrl).toHaveValue('http://127.0.0.1:18100')
  await expect(form.getByTestId('multica-token')).toHaveValue('')
  await expect(form.getByTestId('multica-token')).toHaveAttribute('placeholder', /已保存（留空保留）/)
  await expect.poll(() => mocks.multicaProfileWorkspaceCalls.length).toBeGreaterThanOrEqual(1)
  await expect(mocks.multicaProfileTests.length).toBe(0)
  await form.getByRole('combobox', { name: 'Multica 工作区' }).click()
  await expect(page.getByRole('option', { name: 'My Workspace' })).toBeVisible()
  await page.getByRole('option', { name: 'My Workspace' }).click()

  // 非 origin 阻止保存，清空则移除工作台入口。空 token 不发送。
  const saveButton = dialog.getByTestId('multica-profile-save-button')
  await webUrl.fill('https://multica.example.com/login')
  await saveButton.click()
  await expect(dialog.getByRole('alert')).toHaveText('工作台地址须包含 HTTP(S) 协议、主机和可选端口')
  expect(mocks.multicaProfilePatches).toHaveLength(0)

  await webUrl.clear()
  await form.getByTestId('multica-profile-name').fill('客户支持 v2')
  await saveButton.click()
  await expect.poll(() => mocks.multicaProfilePatches.length).toBe(1)
  expect(mocks.multicaProfilePatches[0]).toMatchObject({
    name: '客户支持 v2',
    base_url: 'http://127.0.0.1:8080',
    web_url: null,
    workspace_id: 'ws-1',
    enabled: true,
  })
  expect(Object.keys(mocks.multicaProfilePatches[0])).not.toContain('token')
  const row = dialog.getByTestId('multica-profile-row')
  await expect(row).toContainText('客户支持 v2')
  await expect(row.getByTestId('multica-profile-open-web')).toHaveCount(0)

  // 删除走 ConfirmDialog（不做静默直删）；删除正在生效的配置时提示回落默认
  await dialog.getByTestId('multica-profile-delete').click()
  const confirmDialog = page.getByRole('dialog', { name: /删除配置「客户支持 v2」/ })
  await expect(confirmDialog).toBeVisible()
  await confirmDialog.getByRole('button', { name: '删除' }).click()
  await expect.poll(() => mocks.multicaProfileDeletes).toEqual(['mp-custom-1'])
  await expect(dialog.getByTestId('multica-profile-row')).toHaveCount(0)
  await expect(dialog.getByTestId('multica-profile-form')).toHaveCount(0)
})

test('multica 多 profile：目录加载失败时弹窗内可见报错（不静默）', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page, { multicaProfilesGetError: true })
  await page.goto('/#/super-assistant')

  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="integrations"]').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByTestId('multica-config-card')).toBeVisible()
  // 回归护栏：面板 onError 不再被 tab 条件吞掉，multica tab 内 role=alert 可见
  // 且报错文案透传后端 detail（errorText 对字符串 detail 原样返回）
  await expect(dialog.getByRole('alert')).toContainText('multica 配置目录暂时不可用')
})

test('⌘K / Ctrl+K 唤起全局搜索面板', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant')

  await page.keyboard.press('Control+k')
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.getByPlaceholder('搜索会话标题与消息内容…')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('全局搜索：检索会话标题与消息内容，命中消息可跳转会话', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant')

  await page.getByRole('button', { name: '全局搜索' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()

  // 检索请求悬挂 500ms：断言检索中只有一个「正在搜索…」且在列表区垂直居中（输入框 44px + 行 min-h 264px）
  await page.route('**/api/v2/super-assistant/search/conversations**', async route => {
    await new Promise(resolve => setTimeout(resolve, 500))
    return route.fallback()
  })

  // 输入关键词（防抖 300ms 后发出检索请求）
  await page.getByPlaceholder('搜索会话标题与消息内容…').fill('需求')
  const searching = page.getByText('正在搜索…')
  await expect(searching).toBeVisible()
  // 夹具把检索响应挂起 500ms：并行 worker 拖慢时，断言到取几何之间元素可能已卸载，
  // 句柄先行 + 空值跳过几何断言，消除竞态（几何检查存在时仍精确到 ±8px）
  const searchingBox = await searching.boundingBox()
  const dialogBox = await dialog.boundingBox()
  if (searchingBox && dialogBox) {
    expect(Math.abs((searchingBox.y + searchingBox.height / 2) - (dialogBox.y + 44 + 132))).toBeLessThan(8)
  }

  await expect.poll(() => mocks.searchQueries.length).toBeGreaterThan(0)
  await expect.poll(() => mocks.searchQueries.at(-1)).toBe('需求')

  // 标题命中与消息命中分组展示，关键词高亮
  await expect(page.getByTestId('global-search-title-hit')).toHaveCount(1)
  await expect(dialog.locator('mark').first()).toHaveText('需求')
  await expect(page.getByTestId('global-search-message-hit')).toHaveCount(1)

  // 选中消息命中：面板关闭并切到该会话
  await page.getByTestId('global-search-message-hit').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('[data-workbench-conversation="c-today"]')).toHaveClass(/bg-brand-soft/)

  // 无结果文案
  await page.keyboard.press('Control+k')
  await page.getByPlaceholder('搜索会话标题与消息内容…').fill('不存在的词')
  await expect(page.getByText('没有匹配的会话或消息')).toBeVisible()
})

test('输入草稿按会话缓存：切换会话不丢内容，发送后清空', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  const textbox = page.getByRole('textbox', { name: '向超级助手发送消息' })
  await textbox.fill('A 会话的草稿')

  await page.locator('[data-workbench-conversation="c-yesterday"] button').first().click()
  await expect(textbox).toHaveValue('')
  await textbox.fill('B 会话的草稿')

  await page.locator('[data-workbench-conversation="c-today"] button').first().click()
  await expect(textbox).toHaveValue('A 会话的草稿')
  await page.locator('[data-workbench-conversation="c-yesterday"] button').first().click()
  await expect(textbox).toHaveValue('B 会话的草稿')

  // A 发送后其草稿清空，且不影响 B 的草稿
  await page.locator('[data-workbench-conversation="c-today"] button').first().click()
  await expect(textbox).toHaveValue('A 会话的草稿')
  await page.getByRole('button', { name: '发送消息' }).click()
  await expect.poll(mocks.isChatDone).toBe(true)
  await expect(textbox).toHaveValue('')
  await page.locator('[data-workbench-conversation="c-yesterday"] button').first().click()
  await expect(textbox).toHaveValue('B 会话的草稿')
  await page.locator('[data-workbench-conversation="c-today"] button').first().click()
  await expect(textbox).toHaveValue('')
})

test('输入草稿刷新后保留：localStorage 持久化多会话未发送内容', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  const textbox = page.getByRole('textbox', { name: '向超级助手发送消息' })
  await textbox.fill('A 会话的待发送草稿')
  await page.locator('[data-workbench-conversation="c-yesterday"] button').first().click()
  await textbox.fill('B 会话的待发送草稿')

  // 防抖落盘窗口过后整页刷新：两个会话的草稿都从 localStorage 恢复
  await page.waitForTimeout(700)
  await page.reload()
  await expect(page.locator('[data-workbench-conversation="c-yesterday"]')).toHaveClass(/bg-brand-soft/)
  await expect(textbox).toHaveValue('B 会话的待发送草稿')
  await page.locator('[data-workbench-conversation="c-today"] button').first().click()
  await expect(textbox).toHaveValue('A 会话的待发送草稿')

  // localStorage 中的持久化载荷：仅含非空草稿，键按登录用户隔离
  const stored = await page.evaluate(() => localStorage.getItem('ob:super-assistant-draft:v1:u-1'))
  expect(JSON.parse(stored ?? '{}')).toEqual({
    'c-today': 'A 会话的待发送草稿',
    'c-yesterday': 'B 会话的待发送草稿',
  })

  // 发送后草稿清空并落盘：再次刷新不再恢复，localStorage 中空槽被移除
  await page.getByRole('button', { name: '发送消息' }).click()
  await expect.poll(mocks.isChatDone).toBe(true)
  await expect(textbox).toHaveValue('')
  await page.reload()
  await expect(page.locator('[data-workbench-conversation="c-today"]')).toHaveClass(/bg-brand-soft/)
  await expect(textbox).toHaveValue('')
  const storedAfterSend = await page.evaluate(() => localStorage.getItem('ob:super-assistant-draft:v1:u-1'))
  expect(JSON.parse(storedAfterSend ?? '{}')).toEqual({ 'c-yesterday': 'B 会话的待发送草稿' })
})

test('远程助手：邀请函自助接入主路径，手动配置为高级路径，双模式展示', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant')

  const remoteMenu = await openChatActionsMenu(page)
  await remoteMenu.locator('[data-ctx-item="integrations"]').click()
  const integrationsDialog = page.getByRole('dialog')
  await expect(integrationsDialog.getByRole('heading', { name: '能力拓展' })).toBeVisible()
  await integrationsDialog.locator('[data-integrations-tab="remote-agents"]').click()

  // 目录：直连行展示端点，回连行展示模式徽标与在线状态；已有助手时仍可再邀请
  const list = integrationsDialog.getByTestId('remote-agent-list')
  await expect(integrationsDialog.getByText('可同时接入多个远程助手')).toBeVisible()
  await expect(integrationsDialog.getByTestId('remote-agent-count')).toHaveText('已接入 2 个')
  await expect(integrationsDialog.getByRole('button', { name: '再邀请一个' })).toBeVisible()
  await expect(list.getByText('客服知识库助手')).toBeVisible()
  await expect(list.getByText('https://kb.example.com/turn')).toBeVisible()
  await expect(list.getByText('内网文档助手')).toBeVisible()
  await expect(list.getByText('回连', { exact: true })).toBeVisible()
  await expect(list.getByText('直连', { exact: true })).toBeVisible()
  await expect(list.getByText('在线').first()).toBeVisible()
  await expect(list.getByText('上次委派 3 小时前')).toBeVisible()

  // 主路径：已有助手时再邀请 → 邀请函弹层常驻全文（复制失败也有手动复制/下载兜底）
  await integrationsDialog.getByTestId('remote-agent-invite-create').click()
  const promptBox = integrationsDialog.getByTestId('remote-agent-invite-prompt')
  await expect(promptBox).toBeVisible()
  await expect(promptBox).toHaveValue(/rai_e2e_fixture_invite_token_1234/)
  await expect(promptBox).toHaveValue(/方式 B：回连/)
  await integrationsDialog.getByTestId('remote-agent-invite-copy').click()
  await expect(
    page.getByText('已尝试写入剪贴板').or(page.getByText('自动复制不可用')),
  ).toBeVisible()
  await page.keyboard.press('Escape')

  // 邀请卡：待使用状态 + 撤销流转
  const invites = integrationsDialog.getByTestId('remote-agent-invite-list')
  await expect(invites.getByText('待使用')).toBeVisible()
  await invites.getByRole('button', { name: '撤销' }).click()
  await expect(invites.getByText('已撤销', { exact: true })).toBeVisible()

  // 高级路径：手动配置（key 留空自动生成）仍可用
  await integrationsDialog.getByRole('button', { name: '手动配置' }).click()
  const form = integrationsDialog.getByTestId('remote-agent-form')
  await expect(form).toBeVisible()
  await form.getByTestId('remote-agent-label').fill('数据查询助手')
  await form.getByTestId('remote-agent-endpoint').fill('https://data.example.com/turn')
  await integrationsDialog.getByTestId('remote-agent-save-button').click()
  await expect.poll(() => mocks.remoteAgentCreates.length).toBe(1)
  expect(mocks.remoteAgentCreates[0].endpoint).toBe('https://data.example.com/turn')
  expect(mocks.remoteAgentCreates[0].key).toBeUndefined()
  await expect(list.getByText('客服知识库助手')).toBeVisible()
  await expect(list.getByText('内网文档助手')).toBeVisible()
  await expect(list.getByText('数据查询助手')).toBeVisible()
  await expect(integrationsDialog.getByTestId('remote-agent-count')).toHaveText('已接入 3 个')
})

test('远程助手：空目录展示首次邀请文案，加载完成前不闪成单槽 CTA', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page, {
    remoteAgents: [],
    remoteAgentsDelayMs: 1200,
  })
  await page.goto('/#/super-assistant')
  const emptyDirMenu = await openChatActionsMenu(page)
  await emptyDirMenu.locator('[data-ctx-item="integrations"]').click()
  const integrationsDialog = page.getByRole('dialog')
  await integrationsDialog.locator('[data-integrations-tab="remote-agents"]').click()

  await expect(integrationsDialog.getByRole('button', { name: '邀请 AI 助手接入' })).toHaveCount(0)
  await expect(integrationsDialog.getByRole('button', { name: '再邀请一个' })).toHaveCount(0)
  await expect(integrationsDialog.getByRole('button', { name: '正在加载远程助手' })).toBeVisible()

  await expect(integrationsDialog.getByRole('button', { name: '邀请 AI 助手接入' })).toBeVisible()
  await expect(integrationsDialog.getByText('还没有接入远程助手')).toBeVisible()
  await expect(integrationsDialog.getByText('之后还能继续添加')).toBeVisible()
  await expect(integrationsDialog.getByTestId('remote-agent-count')).toHaveCount(0)
})

test('会话模型下拉过滤后台用途配置：usage_tags 标记不出现，偏好标记保留', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  await page.getByRole('combobox', { name: '会话模型' }).click()
  // 无标记与仅 super_assistant 偏好标记的对话模型可选
  await expect(page.getByRole('option', { name: /Qwen/ })).toBeVisible()
  await expect(page.getByRole('option', { name: /GLM 对话专用/ })).toBeVisible()
  // 带后台用途标记的配置不出现在会话模型列表
  await expect(page.getByRole('option', { name: /后台抽取/ })).toHaveCount(0)
})

test('长会话进入即贴底，上滚出现「回到最新」，点击回到底部', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const longMessages = Array.from({ length: 30 }, (_, index) => ({
    id: `m-long-${index}`, conversation_id: 'c-long',
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `第 ${index + 1} 条消息：${'内容'.repeat(30)}`,
    status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9),
  }))
  await page.route('**/api/v2/super-assistant/conversations', route => {
    if (route.request().method() === 'GET') {
      return json(route, [{
        id: 'c-long', title: '长会话', model_config_id: 'model-1',
        status: 'active', created_at: at(0, 9), updated_at: at(0, 9),
      }])
    }
    return route.fallback()
  })
  await page.route('**/api/v2/super-assistant/conversations/c-long/messages', route => json(route, longMessages))

  await page.goto('/#/super-assistant?conversation=c-long')
  const scroller = page.locator('main div.h-full.overflow-y-auto')
  await expect(scroller.getByText('第 30 条消息')).toBeVisible()

  // 用户消息气泡：绿底白字（--color-bubble-accent / --color-text-inverse），
  // 用同主题探针比对计算值，明暗两态通用（probe 模式同能力地图暗色令牌测试）
  const userBubble = page.locator('#super-assistant-msg-m-long-0 > div')
  await expect(userBubble).toBeVisible()
  const bubbleColors = await userBubble.evaluate(el => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = 'var(--color-bubble-accent)'
    probe.style.color = 'var(--color-text-inverse)'
    document.body.appendChild(probe)
    const probeStyle = getComputedStyle(probe)
    const result = {
      bgOk: getComputedStyle(el).backgroundColor === probeStyle.backgroundColor,
      colorOk: getComputedStyle(el).color === probeStyle.color,
    }
    probe.remove()
    return result
  })
  expect(bubbleColors).toEqual({ bgOk: true, colorOk: true })

  // 进入长会话直接看到最新消息：滚动位置贴近底部
  await expect.poll(async () => {
    const distance = await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)
    return Math.round(distance)
  }).toBeLessThan(16)

  // 上滚离开底部后出现「回到最新」
  await scroller.evaluate(el => { el.scrollTop = 0 })
  const jumpButton = page.getByRole('button', { name: '回到最新消息' })
  await expect(jumpButton).toBeVisible()
  // 「回到最新」默认即品牌强调文字色（原为悬停态），不再走次要灰
  expect(await jumpButton.evaluate(el => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--color-accent-ink)'
    document.body.appendChild(probe)
    const expected = getComputedStyle(probe).color
    probe.remove()
    return getComputedStyle(el).color === expected
  })).toBe(true)

  await jumpButton.click()
  await expect.poll(async () => {
    const distance = await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)
    return Math.round(distance)
  }).toBeLessThan(16)
  await expect(jumpButton).toBeHidden()
})

test('会话模型下拉空回退：全部配置带流水线标签时仍显示全集', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  // 后注册的路由优先：把全部 llm 配置都打上流水线专用标签（且都非默认）
  await page.route('**/api/v1/models', route => json(route, [{
    id: 'model-p1', name: 'Pipeline-A', config_type: 'llm', provider: 'a',
    api_base: '', has_api_key: true, enabled: true, is_default: false,
    last_test_status: 'success', last_tested_at: at(0, 8), last_test_message: 'ok',
    models: ['a-1'], options: { usage_tags: ['super_assistant_palace'] }, created_by: 'admin',
    created_at: at(0, 8), updated_at: at(0, 8),
  }, {
    id: 'model-p2', name: 'VLM-B', config_type: 'llm', provider: 'b',
    api_base: '', has_api_key: true, enabled: true, is_default: false,
    last_test_status: 'success', last_tested_at: at(0, 8), last_test_message: 'ok',
    models: ['b-1'], options: { usage_tags: ['VLM提取'] }, created_by: 'admin',
    created_at: at(0, 8), updated_at: at(0, 8),
  }]))
  await page.goto('/#/super-assistant?conversation=c-today')

  // 会话保存的 model-1 不在（回退后的）模型集内：触发器按未选择处理、回落占位符，不渲染空白
  const trigger = page.getByRole('combobox', { name: '会话模型' })
  await expect(trigger).toHaveText(/选择模型/)

  // 回退全集：不能因为 tagging 不全而变成「无可用模型」
  await trigger.click()
  await expect(page.getByRole('option', { name: /Pipeline-A/ })).toBeVisible()
  await expect(page.getByRole('option', { name: /VLM-B/ })).toBeVisible()
})

test('过程卡连续同名工具折叠为 ×N，展开可见逐条子步骤', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.route('**/api/v2/super-assistant/conversations/c-earlier/messages', route => json(route, [{
    id: 'm-s1', conversation_id: 'c-earlier', role: 'user', content: '查接口来源', status: 'complete', steps: [], token_usage: {}, created_at: at(5, 10),
  }, {
    id: 'm-s2', conversation_id: 'c-earlier', role: 'assistant', status: 'complete',
    content: '# 结论\n\n正文答复',
    steps: [
      { toolName: 'todo_write', status: 'success', preview: '计划' },
      { toolName: 'browser_network_requests', status: 'success', preview: '请求 1' },
      { toolName: 'browser_network_requests', status: 'success', preview: '请求 2' },
      { toolName: 'browser_network_requests', status: 'error', preview: '请求 3' },
    ],
    token_usage: {}, created_at: at(5, 11),
  }]))
  await page.goto('/#/super-assistant?conversation=c-earlier')

  const process = page.getByTestId('super-assistant-turn-process')
  await process.getByRole('button', { name: '4 个工具' }).click()
  // 连续三条同名折叠为一行 ×3，聚合状态取失败（断言收在 summary 行，
  // 折叠态下子步骤的「失败」也命中 getByText，严格模式会判多元素）
  const group = process.locator('details', { hasText: 'browser_network_requests' })
  await expect(group.locator('summary')).toContainText('browser_network_requests')
  await expect(group.locator('summary')).toContainText('×3')
  // 内置工具在等宽原名旁渲染中文友好名（MCP/未知名不翻译）
  await expect(group.locator('summary')).toContainText('查看网络请求')
  await expect(group.locator('summary')).toContainText('失败')
  // 展开组：三条子步骤逐条可见
  await group.locator('summary').click()
  await expect(process.getByText('#1')).toBeVisible()
  await expect(process.getByText('#2')).toBeVisible()
  await expect(process.getByText('#3')).toBeVisible()
  await expect(process.getByText('请求 3')).toBeVisible()
})

test('助手消息元信息行：显示时间与输出 tokens，缺 outputTokens 时仍显示时间', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.route('**/api/v2/super-assistant/conversations/c-earlier/messages', route => json(route, [{
    id: 'm-t1', conversation_id: 'c-earlier', role: 'user', content: '问', status: 'complete', steps: [], token_usage: {}, created_at: at(5, 10),
  }, {
    id: 'm-t2', conversation_id: 'c-earlier', role: 'assistant', content: '带用量的答复', status: 'complete',
    steps: [], token_usage: { inputTokens: 1000, outputTokens: 1234 }, created_at: at(5, 11),
  }, {
    id: 'm-t3', conversation_id: 'c-earlier', role: 'user', content: '再问', status: 'complete', steps: [], token_usage: {}, created_at: at(5, 12),
  }, {
    id: 'm-t4', conversation_id: 'c-earlier', role: 'assistant', content: '无输出用量的旧答复', status: 'complete',
    steps: [], token_usage: {}, created_at: at(5, 13),
  }]))
  await page.goto('/#/super-assistant?conversation=c-earlier')

  const metas = page.getByTestId('super-assistant-message-meta')
  await expect(metas).toHaveCount(2)
  await expect(metas.first()).toContainText('输出 1.2k tokens')
  await expect(metas.first()).toContainText(/-/) // 时间存在（MM-DD HH:mm）
  // 旧记录缺 outputTokens：时间仍在，token 段不显示
  await expect(metas.nth(1)).not.toContainText('tokens')
})

test('失败消息提供重试：无已成功工具的轮次以同一提示词重发', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.route('**/api/v2/super-assistant/conversations', route => {
    if (route.request().method() === 'GET') {
      return json(route, [{
        id: 'c-err', title: '失败会话', model_config_id: 'model-1',
        status: 'active', created_at: at(0, 9), updated_at: at(0, 9),
      }])
    }
    return route.fallback()
  })
  // 重试完成后消息列表对齐为成功形态（send 的 finally 会重新拉取消息）
  let retried = false
  await page.route('**/api/v2/super-assistant/conversations/c-err/messages', route => json(route, retried
    ? [
      { id: 'm-err-1', conversation_id: 'c-err', role: 'user', content: '帮我算 1+1', status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9) },
      { id: 'm-err-3', conversation_id: 'c-err', role: 'assistant', content: '重试后的答复', status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9) },
    ]
    : [
      { id: 'm-err-1', conversation_id: 'c-err', role: 'user', content: '帮我算 1+1', status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9) },
      { id: 'm-err-2', conversation_id: 'c-err', role: 'assistant', content: '上游模型超时', status: 'error', steps: [], token_usage: {}, created_at: at(0, 9) },
    ]))
  const chatBodies: string[] = []
  await page.route('**/api/v2/super-assistant/conversations/c-err/chat', route => {
    retried = true
    chatBodies.push(route.request().postData() || '')
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body: sseBody('重试后的答复') })
  })

  await page.goto('/#/super-assistant?conversation=c-err')
  await expect(page.getByText('生成失败')).toBeVisible()
  await page.getByRole('button', { name: '重试' }).click()

  await expect.poll(() => chatBodies.length).toBe(1)
  expect(JSON.parse(chatBodies[0])).toMatchObject({ message: '帮我算 1+1' })
  await expect(page.getByText('重试后的答复')).toBeVisible()
})

test('失败且已有成功工具步骤的轮次不提供重试入口', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.route('**/api/v2/super-assistant/conversations', route => {
    if (route.request().method() === 'GET') {
      return json(route, [{
        id: 'c-err-2', title: '带工具失败会话', model_config_id: 'model-1',
        status: 'active', created_at: at(0, 9), updated_at: at(0, 9),
      }])
    }
    return route.fallback()
  })
  await page.route('**/api/v2/super-assistant/conversations/c-err-2/messages', route => json(route, [
    { id: 'm-et-1', conversation_id: 'c-err-2', role: 'user', content: '改一下标题', status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9) },
    { id: 'm-et-2', conversation_id: 'c-err-2', role: 'assistant', content: '执行工具后中断', status: 'error',
      steps: [{ toolName: 'update_interface', status: 'success', arguments: {} }], token_usage: {}, created_at: at(0, 9) },
  ]))

  await page.goto('/#/super-assistant?conversation=c-err-2')
  await expect(page.getByText('生成失败')).toBeVisible()
  // 已成功执行过（可能含写操作的）工具：不提供一键重试，由用户自行决定是否重发
  await expect(page.getByRole('button', { name: '重试' })).toHaveCount(0)
})

test.describe('窄屏顶栏与会话操作（390px）', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('顶栏保留标题与模型选择器，实时浏览器/助手配置收进溢出菜单', async ({ page }) => {
    await seedAuth(page)
    await mockApis(page)
    await page.goto('/#/super-assistant?conversation=c-earlier')

    // 标题优先占位：可见且未被压成 0 宽（按编辑按钮的 title 精确定位，避开侧栏同名会话行）
    const title = page.getByTitle('点击编辑会话名称')
    await expect(title).toBeVisible()
    await expect(title).toHaveText(/上周数据摸底/)
    expect((await title.boundingBox())?.width ?? 0).toBeGreaterThan(24)

    // 模型选择器仍在顶栏，两个图标按钮让位给「⋯」溢出菜单
    await expect(page.getByRole('combobox', { name: '会话模型' })).toBeVisible()
    await expect(page.getByRole('button', { name: '打开实时浏览器' })).toBeHidden()
    await expect(page.getByRole('button', { name: '打开助手配置' })).toBeHidden()
    const overflow = page.getByRole('button', { name: '更多操作' })
    await expect(overflow).toBeVisible()

    // 触屏无悬停：助手消息的复制按钮不依赖 hover，常显可用
    const copyButton = page.getByRole('button', { name: '复制', exact: true }).first()
    await expect(copyButton).toBeVisible()
    await expect(copyButton).toHaveCSS('opacity', '1')

    await overflow.click()
    const menu = page.getByRole('dialog')
    await expect(menu.getByRole('button', { name: '打开助手配置' })).toBeVisible()
    await menu.getByRole('button', { name: '打开助手配置' }).click()
    // 移动端配置面板为卡内覆盖抽屉：出现关闭入口即视为打开
    await expect(page.getByRole('button', { name: '关闭助手配置' })).toBeVisible()
  })

  test('聊天区域右键菜单窄屏可用：领域知识项免登录新标签进入原生页面', async ({ page }) => {
    await seedAuth(page)
    await mockApis(page)
    await page.context().route(/^https:\/\/weknora\.example\.com:8443(?:\/.*)?$/, route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>WeKnora</title><p>WeKnora 原生登录</p>',
    }))
    await page.goto('/#/super-assistant')

    // 五大入口已迁入聊天区域右键菜单：窄屏同样弹出且六项齐备（含提交工单）
    const menu = await openChatActionsMenu(page)
    await expect(menu.locator('[data-ctx-item]')).toHaveCount(6)
    // 领域知识项：领一次性票据新标签进入 WeKnora origin 的免登录入口
    const popupPromise = page.waitForEvent('popup')
    await menu.locator('[data-ctx-item="weknora"]').click()
    const popup = await popupPromise
    await popup.waitForURL('https://weknora.example.com:8443/sso/entry?ticket=ticket-1.signature')
    await popup.close()
  })

  test('触屏无悬停：会话行归档/删除常显可达', async ({ page }) => {
    await seedAuth(page)
    await mockApis(page)
    await page.goto('/#/super-assistant')

    await page.getByRole('button', { name: '打开工作台导航' }).click()
    const row = page.locator('[data-workbench-conversation="c-today"]')
    await expect(row).toBeVisible()
    // 不 hover，直接断言操作按钮可见且可点（时间戳窄屏让位）
    const remove = row.getByRole('button', { name: '删除会话 今日需求梳理' })
    await expect(remove).toBeVisible()
    await remove.click()
    await expect(page.getByRole('dialog', { name: '删除会话' })).toBeVisible()
  })
})

test('代码块复制失败如实反馈：显示失败提示并选中代码留出手动复制路径', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.route('**/api/v2/super-assistant/conversations/c-earlier/messages', route => json(route, [
    { id: 'm-c1', conversation_id: 'c-earlier', role: 'user', content: '给个示例', status: 'complete', steps: [], token_usage: {}, created_at: at(5, 10) },
    { id: 'm-c2', conversation_id: 'c-earlier', role: 'assistant', status: 'complete',
      content: '示例：\n\n```json\n{"k": "v"}\n```\n', steps: [], token_usage: { outputTokens: 42 }, created_at: at(5, 11) },
  ]))
  // 双路径剪贴板全部失败：Clipboard API 不可用 + execCommand 返回 false
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined })
    Document.prototype.execCommand = () => false
  })

  await page.goto('/#/super-assistant?conversation=c-earlier')
  await page.getByRole('button', { name: '复制', exact: true }).first().click()
  await expect(page.getByText('复制失败，可手动复制')).toBeVisible()
  // 失败兜底：代码块被选中，用户可直接 Cmd+C / Ctrl+C
  const selected = await page.evaluate(() => String(window.getSelection()))
  expect(selected).toContain('"k": "v"')
})

test('助手完成但无正文时如实展示「助手未返回文本」', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.route('**/api/v2/super-assistant/conversations/c-earlier/messages', route => json(route, [
    { id: 'm-n1', conversation_id: 'c-earlier', role: 'user', content: '在吗', status: 'complete', steps: [], token_usage: {}, created_at: at(5, 10) },
    { id: 'm-n2', conversation_id: 'c-earlier', role: 'assistant', content: '', status: 'complete', steps: [], token_usage: {}, created_at: at(5, 11) },
  ]))

  await page.goto('/#/super-assistant?conversation=c-earlier')
  await expect(page.getByText('助手未返回文本')).toBeVisible()
  // 旧文案不应残留
  await expect(page.getByText('（无文本）')).toHaveCount(0)
})

/** 记忆接口最小 mock：仅保证打开「记忆」tab 时面板有数据可渲染（交互细节由 evolution spec 覆盖） */
async function mockMemoryEndpoints(page: Page) {
  await page.route('**/api/v2/super-assistant/memory/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/memory/settings')) {
      return json(route, { enabled: false, model_config_id: null, automatic_ready: false, web_url: null })
    }
    if (path.endsWith('/memory/status')) {
      return json(route, {
        state: 'unconfigured', message: '', pending_count: 0, failed_count: 0, last_synced_at: null,
      })
    }
    if (path.endsWith('/memory/sources')) return json(route, { items: [], total: 0 })
    return route.fulfill({ status: 404, body: '{}' })
  })
}

test('「长期记忆」入口：桌面在头部工具栏、窄屏收进溢出菜单，均直达配置面板「记忆」tab', async ({ page }) => {
  // 深色主题：面板颜色全部走语义令牌，同一入口在暗色下照常可用
  await seedAuth(page, 'admin', undefined, 'dark')
  await mockApis(page)
  await mockMemoryEndpoints(page)
  await page.goto('/#/super-assistant')

  const configPanel = page.getByRole('region', { name: '助手配置' })
  const memoryEntry = page.getByRole('button', { name: '长期记忆', exact: true })

  // 桌面：头部工具栏入口直接打开面板并一次性落位到记忆 tab（无需先展开面板再切 tab）；
  // 键盘 Enter 同样可达
  await expect(memoryEntry).toBeVisible()
  await expect(configPanel).toBeHidden()
  await memoryEntry.focus()
  await page.keyboard.press('Enter')
  await expect(configPanel).toBeVisible()
  await expect(configPanel.getByTestId('memory-panel')).toBeVisible()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(configPanel.getByTestId('memory-status-unconfigured')).toBeVisible()
  // 「记忆」tab 处于选中态
  await expect(configPanel.getByRole('button', { name: '记忆', exact: true })).toHaveClass(/text-white/)

  // 面板已开且停在别的 tab 时，再点入口仍回到记忆 tab
  await configPanel.getByRole('button', { name: /^MCP/ }).click()
  await expect(configPanel.getByTestId('memory-panel')).toHaveCount(0)
  await memoryEntry.click()
  await expect(configPanel.getByTestId('memory-panel')).toBeVisible()
  await configPanel.getByLabel('关闭助手配置').click()
  await expect(configPanel).toBeHidden()

  // 窄屏：头部入口让位标题，收进「⋯」溢出菜单（定时任务/实时浏览器/长期记忆/助手配置）
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(memoryEntry).toBeHidden()
  await page.getByRole('button', { name: '更多操作' }).click()
  const menu = page.getByRole('dialog')
  await expect(menu.getByRole('button')).toHaveCount(4)
  await expect(menu.getByRole('button').nth(2)).toHaveText(/长期记忆/)
  await menu.getByRole('button', { name: '长期记忆' }).click()
  // 移动端配置面板为卡内覆盖抽屉：出现关闭入口即视为打开
  await expect(page.getByRole('button', { name: '关闭助手配置' })).toBeVisible()
  await expect(configPanel.getByTestId('memory-panel')).toBeVisible()
  await expect(page.getByRole('button', { name: '长期记忆', exact: true })).toBeHidden()
})

test('会话右键菜单：快捷操作齐备且无分组标题', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page)
  await page.goto('/#/super-assistant')

  // —— 菜单结构：右键近期会话行弹出，分组标题已移除、十一项齐备 ——
  await page.locator('[data-workbench-conversation="c-today"]').click({ button: 'right' })
  const menu = page.locator('[data-ctx-menu="c-today"]')
  await expect(menu).toBeVisible()
  // 分组标签（会话操作/助手配置/会话审计）已按需求移除，不应再渲染
  for (const label of ['会话操作', '助手配置', '会话审计']) {
    await expect(menu.getByText(label, { exact: true })).toHaveCount(0)
  }
  for (const key of [
    'rename', 'archive', 'delete',
    'config-skills', 'config-mcp', 'config-tools', 'config-approval', 'config-memory', 'config-voice',
    'export', 'feedback',
  ]) {
    await expect(menu.locator(`[data-ctx-item="${key}"]`)).toBeVisible()
  }

  // —— 助手配置快捷：配置 MCP → 面板打开并一次性落位到 MCP tab ——
  await menu.locator('[data-ctx-item="config-mcp"]').click()
  const configPanel = page.getByRole('region', { name: '助手配置' })
  await expect(configPanel).toBeVisible()
  // MCP tab 特征：面板 footer 出现「添加 MCP」入口（skills tab 为「新建 Skill」，approval/memory 无 footer）
  await expect(page.getByRole('button', { name: '添加 MCP' })).toBeVisible()

  // P1 回归：面板已打开时手动切走 tab，再次右键同 tab 快捷方式仍应重新落位
  // （一次性 initialTab 消费即清空；若不清空则同值右键静默失效）
  await configPanel.getByRole('button', { name: '记忆', exact: true }).click()
  await expect(page.getByRole('button', { name: '添加 MCP' })).toBeHidden()
  await page.locator('[data-workbench-conversation="c-today"]').click({ button: 'right' })
  await page.locator('[data-ctx-menu="c-today"] [data-ctx-item="config-mcp"]').click()
  await expect(page.getByRole('button', { name: '添加 MCP' })).toBeVisible()
  await configPanel.getByLabel('关闭助手配置').click()
  await expect(configPanel).toBeHidden()

  // —— 归档：右键归档 → PATCH status，行真实移出近期组（写回持久，轮询不洗回）——
  await page.locator('[data-workbench-conversation="c-today"]').click({ button: 'right' })
  await page.locator('[data-ctx-menu="c-today"] [data-ctx-item="archive"]').click()
  await expect.poll(() => mocks.patchBodies.at(-1) ?? '').toContain('"status":"archived"')
  await expect(page.locator('[data-workbench-group="recent"] [data-workbench-conversation="c-today"]')).toHaveCount(0)

  // —— 重命名：右键行 → 弹窗改名 → PATCH title，侧栏行即时回显 ——
  await page.locator('[data-workbench-conversation="c-yesterday"]').click({ button: 'right' })
  await page.locator('[data-ctx-menu="c-yesterday"] [data-ctx-item="rename"]').click()
  const renameDialog = page.getByRole('dialog').filter({ hasText: '重命名会话' })
  await expect(renameDialog).toBeVisible()
  await renameDialog.locator('[data-rename-input]').fill('改名后的会话')
  await renameDialog.getByRole('button', { name: '保存' }).click()
  await expect.poll(() => mocks.patchBodies.at(-1) ?? '').toContain('"title":"改名后的会话"')
  await expect(page.locator('[data-workbench-conversation="c-yesterday"]')).toContainText('改名后的会话')

  // —— 导出：右键 → 下载完整审计 JSON，文件名带标题与会话 id 前缀 ——
  const downloadPromise = page.waitForEvent('download')
  await page.locator('[data-workbench-conversation="c-earlier"]').click({ button: 'right' })
  await page.locator('[data-ctx-menu="c-earlier"] [data-ctx-item="export"]').click()
  await expect.poll(() => mocks.exportCalls.length).toBe(1)
  const download = await downloadPromise
  expect(mocks.exportCalls).toContain('c-earlier')
  expect(await download.suggestedFilename()).toBe('上周数据摸底-c-earlie.json')
  // 下载内容断言（steward 导出同范式）：前端透传完整审计载荷，而非会话列表对象
  const exportPath = test.info().outputPath('conversation-export.json')
  await download.saveAs(exportPath)
  const exported = JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(exportPath, 'utf8')))
  expect(exported.format).toBe('openontology.super-assistant.conversation')
  expect(exported.conversation.messageCount).toBe(2)
  expect(exported.conversation.messages[1].steps[0].tool).toBe('query')
  expect(exported.summary).toEqual({ messageCount: 2, toolStepCount: 1, totalTokens: 42 })

  // —— 反馈问题：右键 → 打开全站工单提交弹窗（提交链路由 tickets.spec 覆盖）——
  // 用 c-yesterday：归档段把 c-today 持久移入归档组（mock 写回后不再洗回）
  await page.locator('[data-workbench-conversation="c-yesterday"]').click({ button: 'right' })
  await page.locator('[data-ctx-menu="c-yesterday"] [data-ctx-item="feedback"]').click()
  const ticketDialog = page.getByRole('dialog').filter({ hasText: '反馈内容' })
  await expect(ticketDialog).toBeVisible()
  await ticketDialog.getByRole('button', { name: /关闭|取消/ }).first().click()

  // —— 归档区行右键对称：第一组切换为「恢复会话」，删除仍走确认弹窗 ——
  await page.getByRole('button', { name: '归档会话', exact: true }).click()
  await page.locator('[data-workbench-conversation="c-archived"]').click({ button: 'right' })
  const archivedMenu = page.locator('[data-ctx-menu="c-archived"]')
  await expect(archivedMenu.locator('[data-ctx-item="archive"]')).toContainText('恢复会话')
  await archivedMenu.locator('[data-ctx-item="delete"]').click()
  const confirmDelete = page.getByRole('dialog').filter({ hasText: '确定删除会话' })
  await expect(confirmDelete).toBeVisible()
  await confirmDelete.getByRole('button', { name: '取消' }).click()
})

// ═══ 任务实例弹窗改版：看板卡片→轻量详情（状态图+审批直达）、激活表单内嵌
// 只读流程结构预览、新建流程归位模板区、导航高亮随视图域同步 ═══

const tiSpecCompiled = {
  api_version: 'openontology.task/v1',
  kind: 'Workflow',
  metadata: { name: '代码变更评审', description: null },
  contracts: {},
  nodes: {
    analyze: { kind: 'agent' },
    gate: { kind: 'approval' },
    end_ok: { kind: 'terminal' },
  },
  edges: [
    { from: 'analyze.done', to: 'gate', rework: false },
    { from: 'gate.approved', to: 'end_ok', rework: false },
  ],
}

const tiSpecYaml = `api_version: openontology.task/v1
kind: Workflow
metadata:
  name: 代码变更评审
nodes:
  analyze: { kind: agent, system: 分析变更 }
  gate: { kind: approval, approvers: [admin] }
  end_ok: { kind: terminal, outcome: success }
edges:
  - { from: analyze.done, to: gate }
  - { from: gate.approved, to: end_ok }
`

const tiTemplatesFixture = [
  { id: 'tpl-1', name: '代码变更评审', description: '条件分流 + 关口审批',
    is_preset: true,
    latest_revision_no: 3, latest_revision_id: 'rev-3',
    canonical_hash: 'a'.repeat(64), instance_count: 5,
    created_at: '2026-10-11T02:00:00Z', updated_at: '2026-10-11T03:00:00Z' },
  { id: 'tpl-2', name: '我的冒烟流程', description: '条件分流 + 关口审批（个人副本）',
    is_preset: false,
    latest_revision_no: 1, latest_revision_id: 'rev-9',
    canonical_hash: 'b'.repeat(64), instance_count: 0,
    created_at: '2026-10-12T02:00:00Z', updated_at: '2026-10-12T03:00:00Z' },
]

const tiInstancesFixture = {
  total: 2, page: 1, size: 50,
  items: [
    { id: 'ins-1', name: '登录页改版评审', goal: '评审登录页改版',
      status: 'active', needs_attention: true, template_revision_id: 'rev-3',
      created_by: 'u-1', created_at: '2026-10-11T03:10:00Z', finished_at: null,
      fail_reason: null, cancel_reason: null,
      nodes: [{ node_run_id: 'nr-list-1', node_id: 'gate', attempt_no: 1,
        status: 'waiting_approval', waiting: true, error: null,
        correction_count: 0, rework_count: 0, output: null,
        dispatched_at: null, started_at: null, finished_at: null,
        created_at: '2026-10-11T03:12:00Z' }] },
    { id: 'ins-2', name: '缺陷修复流水', goal: '修复登录崩溃',
      status: 'completed', needs_attention: false, template_revision_id: 'rev-3',
      created_by: 'u-1', created_at: '2026-10-10T08:00:00Z',
      finished_at: '2026-10-10T09:00:00Z', fail_reason: null,
      cancel_reason: null,
      nodes: [{ node_run_id: 'nr-list-2', node_id: 'review', attempt_no: 1,
        status: 'waiting_human', waiting: true, error: null,
        correction_count: 0, rework_count: 0, output: null,
        dispatched_at: null, started_at: null, finished_at: null,
        created_at: '2026-10-10T08:30:00Z' }] },
  ],
}

const tiInstanceDetailFixture = {
  ...tiInstancesFixture.items[0],
  nodes: [
    { node_run_id: 'nr-1', node_id: 'analyze', attempt_no: 1,
      status: 'completed', waiting: false, error: null, correction_count: 0,
      rework_count: 0, output: { summary: '涉及登录页' },
      dispatched_at: '2026-10-11T03:11:00Z', started_at: null,
      finished_at: '2026-10-11T03:12:00Z', created_at: '2026-10-11T03:11:00Z' },
    { node_run_id: 'nr-2', node_id: 'gate', attempt_no: 1,
      status: 'waiting_approval', waiting: true, error: null,
      correction_count: 0, rework_count: 0, output: null,
      dispatched_at: null, started_at: null, finished_at: null,
      created_at: '2026-10-11T03:12:00Z' },
  ],
  approvals: [
    { id: 'apr-1', node_run_id: 'nr-2', status: 'pending', reason: null,
      proposal: { inputs: { analyze: { summary: '涉及登录页' } } },
      expires_at: '2026-10-14T03:12:00Z', decided_by: null, decided_at: null },
  ],
  artifacts: [],
  spec_snapshot: tiSpecCompiled,
}

/** 任务实例域路由 mock（在 mockApis 之后注册，优先于其 catch-all） */
async function mockTaskInstancesApis(page: Page) {
  await page.route('**/api/v2/task-instances/templates**', route => {
    if (route.request().method() === 'GET') return json(route, tiTemplatesFixture)
    return json(route, {})
  })
  await page.route('**/api/v2/task-instances/templates/tpl-1', route =>
    json(route, { ...tiTemplatesFixture[0],
      spec_yaml: tiSpecYaml, spec_compiled: tiSpecCompiled }))
  await page.route('**/api/v2/task-instances/templates/tpl-2', route =>
    json(route, { ...tiTemplatesFixture[1],
      spec_yaml: tiSpecYaml, spec_compiled: tiSpecCompiled }))
  await page.route('**/api/v2/task-instances/templates/tpl-2/revisions', route =>
    json(route, [
      { id: 'rev-9', revision_no: 1, canonical_hash: 'b'.repeat(64),
        note: null, created_by: 'u-1', created_at: '2026-10-12T03:00:00Z',
        spec_yaml: tiSpecYaml },
    ]))
  await page.route('**/api/v2/task-instances/instances**', route => {
    const url = route.request().url()
    if (url.includes('/events')) {
      return route.fulfill({
        status: 200, contentType: 'text/event-stream',
        body: [
          ['event: instance.snapshot',
            'data: ' + JSON.stringify({ instance: { id: 'ins-1' } })].join('\n'),
          '',
        ].join('\n\n'),
      })
    }
    if (url.match(/instances\/ins-1$/)) return json(route, tiInstanceDetailFixture)
    if (route.request().method() === 'POST') return json(route, tiInstanceDetailFixture, 202)
    return json(route, tiInstancesFixture)
  })
}

/**
 * 任务实例弹窗的真实用户入口（侧栏「任务实例」按钮已隐藏，弹窗与路由保留）：
 * 定时任务弹窗 →「变更评审例会」运行记录 →「查看实例」深链打开任务实例弹窗。
 * 深链落点在实例轻量详情，需要看板视图的用例先经弹窗内左栏导航切回。
 */
async function openTaskInstancesDialog(page: Page) {
  await page.getByRole('button', { name: '定时任务', exact: true }).click()
  const scheduled = page.getByTestId('scheduled-tasks-dialog')
  await expect(scheduled).toBeVisible()
  // 定时任务弹窗跨开合保留已选状态：重开时可能停在运行详情（带同名返回按钮），
  // 列表项按「标题 + 周期标签」定位以避开同名按钮；点击本身会复位到任务详情。
  await scheduled.getByRole('button', { name: /变更评审例会 每周一/ }).click()
  await scheduled.getByRole('button', { name: /\d{4}-\d{2}-\d{2}.*已完成/ }).click()
  await scheduled.getByRole('button', { name: '查看实例' }).click()
  await expect(page.getByTestId('task-instances-dialog')).toBeVisible()
}

/** 深链打开后切回实例看板视图（原用例从看板起步的等价路径） */
async function openTaskInstancesBoard(page: Page) {
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '实例看板' }).click()
  await expect(page.getByTestId('task-instances-board')).toBeVisible()
}

test('任务实例弹窗：看板卡片可点进轻量详情（状态图+审批直达），完整详情跳独立页', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  await page.goto('/#/super-assistant')

  await openTaskInstancesBoard(page)
  const dialog = page.getByTestId('task-instances-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByText('需介入').first()).toBeVisible()
  // 需介入卡片的原因徽章：等待审批（来自列表项 nodes 状态投影）
  await expect(page.getByTestId('task-instance-card')
    .filter({ hasText: '登录页改版评审' }).getByText('待审批')).toBeVisible()
  await expect(page.getByTestId('task-instance-card')
    .filter({ hasText: '缺陷修复流水' }).getByText('待人工')).toBeVisible()

  // 卡片点击 → 弹窗内轻量详情（修复前卡片无 onClick，点击零反应）
  const attentionCard = page.getByTestId('task-instance-card').filter({ hasText: '登录页改版评审' })
  await expect(attentionCard).toBeVisible()
  await attentionCard.click()
  const lite = page.getByTestId('task-instance-lite')
  await expect(lite).toBeVisible()
  await expect(lite.getByRole('button', { name: '返回看板' })).toBeVisible()
  await expect(lite.getByText('流程快照')).toBeVisible()
  // 状态 DAG 按 spec_snapshot 投影渲染
  await expect(lite.locator('.react-flow')).toBeVisible()
  await expect(lite.getByText('analyze').first()).toBeVisible()
  // 需介入实例的审批关口直达操作
  await expect(lite.getByText('审批关口').first()).toBeVisible()
  await expect(lite.getByRole('button', { name: '批准' })).toBeVisible()
  await expect(lite.getByRole('button', { name: '退回重做' })).toBeVisible()
  // 审批卡片：结构化摘要可见，原始 JSON 默认折叠、可展开
  await expect(lite.getByText('涉及登录页').first()).toBeVisible()
  await lite.getByRole('button', { name: '查看原始数据' }).click()
  await expect(lite.locator('pre').filter({ hasText: 'summary' })).toBeVisible()

  // 批准动作走通完整链路（decision POST 命中正确端点与载荷；
  // handler 内只记录不抛错，避免断言失败把 route 挂起成假绿）
  let decided: { method: string; decision: string } | null = null
  await page.route('**/task-instances/instances/ins-1/nodes/gate/approvals/apr-1/decision', route => {
    const body = route.request().postDataJSON() as { decision: string }
    decided = { method: route.request().method(), decision: body.decision }
    return json(route, tiInstanceDetailFixture)
  })
  await lite.getByRole('button', { name: '批准' }).click()
  await expect.poll(() => decided).toEqual({ method: 'POST', decision: 'approved' })

  // 返回看板可回退，再次进入轻量详情
  await lite.getByRole('button', { name: '返回看板' }).click()
  await expect(page.getByTestId('task-instances-board')).toBeVisible()
  await attentionCard.click()
  await expect(page.getByTestId('task-instance-lite')).toBeVisible()

  // 在完整页面打开 → 关闭弹窗并跳转独立实例详情页
  await page.getByTestId('task-instance-lite').getByRole('button', { name: /在完整页面打开/ }).click()
  await expect(page).toHaveURL(/#\/task-instances\/instances\/ins-1/)
  await expect(page.getByText('流程快照')).toBeVisible()
  await expect(page.getByTestId('task-instances-dialog')).toHaveCount(0)
})

test('任务实例弹窗：激活表单内嵌只读流程结构，新建流程归位模板区，导航高亮随视图域同步', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  await page.goto('/#/super-assistant')

  await openTaskInstancesBoard(page)
  const nav = page.locator('nav[aria-label="任务实例视图"]')

  // 实例看板视图：实例看板高亮（深链入口落在实例详情，切回看板后同为高亮锚点）
  await expect(nav.getByRole('button', { name: '实例看板' })).toHaveAttribute('aria-pressed', 'true')

  // 模板区：头部有「新建流程」且全弹窗唯一（左下角入口已移除）
  await nav.getByRole('button', { name: '流程模板' }).click()
  await expect(page.getByTestId('new-flow-button')).toBeVisible()
  await expect(page.getByRole('button', { name: '新建流程' })).toHaveCount(1)
  await expect(page.getByText('代码变更评审').first()).toBeVisible()

  // 卡片主体点击 → 激活表单携带只读流程结构预览（预览数据来自模板详情接口）
  await page.getByTestId('template-card').filter({ hasText: '代码变更评审' }).click()
  await expect(page.getByText('激活「代码变更评审」')).toBeVisible()
  const preview = page.getByTestId('template-graph-preview')
  await expect(preview).toBeVisible()
  await expect(preview.locator('.react-flow')).toBeVisible()
  await expect(preview.getByText('analyze').first()).toBeVisible()
  await expect(preview.getByText('gate').first()).toBeVisible()

  // 导航高亮修复：激活表单属模板域（修复前高亮跳回实例看板）
  await expect(nav.getByRole('button', { name: '流程模板' })).toHaveAttribute('aria-pressed', 'true')
  await expect(nav.getByRole('button', { name: '实例看板' })).toHaveAttribute('aria-pressed', 'false')

  // 返回模板列表 → 新建流程进入画布编辑器（高亮仍在模板域）
  await page.getByRole('button', { name: '返回模板', exact: true }).click()
  await page.getByTestId('new-flow-button').click()
  await expect(page.getByRole('button', { name: '校验' })).toBeVisible()
  await expect(nav.getByRole('button', { name: '流程模板' })).toHaveAttribute('aria-pressed', 'true')
})

test('任务实例弹窗：零实例看板渲染引导空态并可直达流程模板', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  // 覆盖实例列表为空（后注册的 route 优先）；深链入口指向的 ins-1 如实 404，
  // 轻量详情落「实例不存在或已被删除」后再切回看板看引导空态
  await page.route('**/api/v2/task-instances/instances**', route => {
    if (route.request().url().match(/\/instances\/[^/]+$/)) {
      return route.fulfill({
        status: 404, contentType: 'application/json',
        body: JSON.stringify({ detail: { code: 'instance_not_found', message: '实例不存在' } }),
      })
    }
    return json(route, { total: 0, page: 1, size: 50, items: [] })
  })

  await page.goto('/#/super-assistant')
  // 深链入口的实例在空列表下落「实例不存在或已被删除」，切回看板看引导空态
  await openTaskInstancesBoard(page)
  const board = page.getByTestId('task-instances-board')
  await expect(board).toBeVisible()
  await expect(board.getByText('还没有任务实例')).toBeVisible()
  await expect(board.getByText(/从流程模板激活第一个任务/)).toBeVisible()

  await board.getByRole('button', { name: '去流程模板' }).click()
  await expect(page.getByTestId('task-instances-templates')).toBeVisible()
})

test('任务实例弹窗：失败实例展示人话失败原因，可展开技术详情并用相同目标重新激活', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  const failedSummary = {
    id: 'ins-fail', name: 'E2E失败实例', goal: '重跑冒烟目标',
    status: 'failed', needs_attention: false, template_revision_id: 'rev-3',
    created_by: 'u-1', created_at: '2026-10-11T03:10:00Z',
    finished_at: '2026-10-11T03:20:00Z',
    fail_reason: "node:outline:容器执行失败: runner 异常退出 code=None output=''",
    cancel_reason: null, nodes: [],
  }
  const failedDetail = {
    ...failedSummary,
    approvals: [], artifacts: [], spec_snapshot: tiSpecCompiled,
  }
  await page.route('**/api/v2/task-instances/instances**', route => {
    const url = route.request().url()
    if (url.includes('/events')) {
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' })
    }
    if (url.match(/instances\/ins-fail$/)) return json(route, failedDetail)
    // 深链入口指向的 ins-1 在本夹具的实例域中不存在（侧栏入口已隐藏，打开
    // 必经「查看实例」深链）：如实 404，轻量详情落「实例不存在或已被删除」
    if (url.match(/instances\/ins-1$/)) {
      return route.fulfill({
        status: 404, contentType: 'application/json',
        body: JSON.stringify({ detail: { code: 'instance_not_found', message: '实例不存在' } }),
      })
    }
    return json(route, { total: 1, page: 1, size: 50, items: [failedSummary] })
  })

  await page.goto('/#/super-assistant')
  await openTaskInstancesBoard(page)
  await page.getByTestId('task-instance-card').filter({ hasText: 'E2E失败实例' }).click()
  const lite = page.getByTestId('task-instance-lite')
  await expect(lite).toBeVisible()

  // FailureNotice：人话首行 + 技术详情折叠展开
  await expect(lite.getByText('执行环境异常退出，任务未能完成')).toBeVisible()
  await lite.getByRole('button', { name: '技术详情' }).click()
  await expect(lite.getByText(/runner 异常退出/)).toBeVisible()
  await expect(lite.getByRole('button', { name: '复制' })).toBeVisible()

  // 用相同目标重新激活 → 进入激活表单，名称/目标预填
  await lite.getByRole('button', { name: '用相同目标重新激活' }).click()
  await expect(page.getByText('激活「代码变更评审」')).toBeVisible()
  await expect(page.getByLabel(/实例名称/)).toHaveValue(/E2E失败实例·重试/)
  await expect(page.getByLabel(/任务目标/)).toHaveValue('重跑冒烟目标')
})

test('任务实例弹窗：画布保存门禁——名称必填且写入 metadata（画布与 YAML 双模式）', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  let createdBody: { spec_yaml?: string } | null = null
  await page.route('**/api/v2/task-instances/templates', route => {
    if (route.request().method() === 'POST') {
      createdBody = route.request().postDataJSON() as { spec_yaml?: string }
      return json(route, { id: 'tpl-new', name: 'x' }, 201)
    }
    return json(route, tiTemplatesFixture)
  })

  await page.goto('/#/super-assistant')
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  await page.getByTestId('new-flow-button').click()
  await expect(page.getByRole('button', { name: '校验' })).toBeVisible()

  // 画布模式：保存必经名称表单；空名禁用
  await page.getByRole('button', { name: '保存模板' }).click()
  const nameInput = page.getByLabel(/模板名称/)
  await expect(nameInput).toBeVisible()
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await nameInput.fill('冒烟流程')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => createdBody?.spec_yaml ?? '').toContain('name: 冒烟流程')
  // 保存成功后回到模板列表
  await expect(page.getByTestId('task-instances-templates')).toBeVisible()

  // YAML 模式：直接点保存同样被表单拦截，名称从 metadata 预填并回写
  await page.getByTestId('new-flow-button').click()
  await page.getByRole('button', { name: 'YAML 模式' }).click()
  await page.getByRole('button', { name: '保存模板' }).click()
  await expect(nameInput).toBeVisible()
  await expect(nameInput).toHaveValue('我的流程') // 默认画布序列化的占位名被解析预填
  await nameInput.fill('YAML命名流程')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => createdBody?.spec_yaml ?? '').toContain('name: YAML命名流程')
})

test('任务实例弹窗：激活表单必填校验与提交链路（POST 载荷 + 成功回看板 + 流程结构折叠）', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  let activated: { name?: string; goal?: string } | null = null
  await page.route('**/task-instances/templates/tpl-1/instances', route => {
    activated = route.request().postDataJSON() as { name?: string; goal?: string }
    return json(route, tiInstanceDetailFixture, 202)
  })

  await page.goto('/#/super-assistant')
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  await page.getByTestId('template-card').filter({ hasText: '代码变更评审' }).click()
  await expect(page.getByText('激活「代码变更评审」')).toBeVisible()

  // 未填名称/目标时提交禁用；流程结构默认展开可折叠
  const submit = page.getByRole('button', { name: '激活实例', exact: true })
  await expect(submit).toBeDisabled()
  const graphToggle = page.getByRole('button', { name: /流程结构/ })
  await expect(page.getByTestId('template-graph-preview')).toBeVisible()
  await graphToggle.click()
  await expect(page.getByTestId('template-graph-preview')).toBeHidden()

  await page.getByLabel(/实例名称/).fill('冒烟实例')
  await page.getByLabel(/任务目标/).fill('跑通激活链路')
  await submit.click()
  await expect.poll(() => activated).toEqual({ name: '冒烟实例', goal: '跑通激活链路' })
  // 激活成功回看板
  await expect(page.getByTestId('task-instances-board')).toBeVisible()
})

test('任务实例弹窗：模板搜索仅匹配名称，来源单选与关键词取交集，空态三态可区分', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)

  await page.goto('/#/super-assistant')
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  const panel = page.getByTestId('task-instances-templates')
  await expect(panel).toBeVisible()

  // 默认「预置」：预置模板可见、个人模板不可见
  const sourceGroup = page.getByTestId('template-source-group')
  await expect(sourceGroup.getByRole('radio', { name: '预置' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('template-card').filter({ hasText: '代码变更评审' })).toBeVisible()
  await expect(page.getByTestId('template-card').filter({ hasText: '我的冒烟流程' })).toHaveCount(0)

  // 搜索仅匹配名称：关键词命中 tpl-1 描述（条件分流）不命中任何预置名称 → 无匹配空态
  await page.getByTestId('template-search-input').fill('条件分流')
  await expect(page.getByTestId('template-empty-state')).toBeVisible()
  await expect(page.getByText('没有匹配的模板')).toBeVisible()
  await expect(page.getByText('未找到名称包含「条件分流」的预置模板')).toBeVisible()

  // 切个人：关键词仍在（条件分流只在描述中出现）→ 交集语义继续无匹配
  await sourceGroup.getByRole('radio', { name: '个人' }).click()
  await expect(sourceGroup.getByRole('radio', { name: '个人' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByText('未找到名称包含「条件分流」的个人模板')).toBeVisible()
  // 个人来源下用预置名称搜索 → 无匹配（关键词与来源取交集，不是并集）
  await page.getByTestId('template-search-input').fill('代码变更评审')
  await expect(page.getByTestId('template-empty-state')).toBeVisible()
  await expect(page.getByText('未找到名称包含「代码变更评审」的个人模板')).toBeVisible()

  // 清空关键词保留「个人」来源
  await page.getByTestId('template-search-input').fill('')
  await expect(page.getByTestId('template-card').filter({ hasText: '我的冒烟流程' })).toBeVisible()
  await expect(page.getByTestId('template-card').filter({ hasText: '代码变更评审' })).toHaveCount(0)
})

test('任务实例弹窗：个人分类空态与全局空态区分', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  // 只保留预置模板（后注册 route 优先）
  await page.route('**/api/v2/task-instances/templates**', route => {
    if (route.request().method() === 'GET') return json(route, [tiTemplatesFixture[0]])
    return json(route, {})
  })

  await page.goto('/#/super-assistant')
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()

  // 个人分类下没有任何模板 → 分类空态（不是「从未创建过模板」的全局空态）
  await page.getByTestId('template-source-group').getByRole('radio', { name: '个人' }).click()
  await expect(page.getByTestId('template-empty-state')).toBeVisible()
  await expect(page.getByText('还没有个人模板')).toBeVisible()

  // 全局无模板 → 全局空态
  await page.route('**/api/v2/task-instances/templates**', route => {
    if (route.request().method() === 'GET') return json(route, [])
    return json(route, {})
  })
  await page.getByTestId('template-source-group').getByRole('radio', { name: '预置' }).click()
  await page.reload()
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  await expect(page.getByText('还没有流程模板')).toBeVisible()
})

test('任务实例弹窗：模板卡四操作——预置编辑/删除禁用不冒泡，查看/激活可用', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)

  await page.goto('/#/super-assistant')
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()

  const presetCard = page.getByTestId('template-card').filter({ hasText: '代码变更评审' })
  await expect(presetCard.getByRole('button', { name: '查看' })).toBeEnabled()
  await expect(presetCard.getByRole('button', { name: '激活模板 代码变更评审' })).toBeEnabled()
  // 预置编辑/删除始终可见但禁用，且说明原因
  await expect(presetCard.getByRole('button', { name: /编辑模板 代码变更评审（预置模板不允许编辑）/ })).toBeDisabled()
  await expect(presetCard.getByRole('button', { name: /删除模板 代码变更评审（预置模板不允许删除）/ })).toBeDisabled()

  // 禁用区域点击不得冒泡触发激活
  await presetCard.getByRole('button', { name: /编辑模板/ }).click({ force: true })
  await expect(page.getByText(/激活「代码变更评审」/)).toHaveCount(0)

  // 先落关键词，再进「查看」→ 弹窗内只读详情（结构图 + 可折叠 YAML 原文），无保存/提交入口
  await page.getByTestId('template-search-input').fill('评审')
  await presetCard.getByRole('button', { name: '查看' }).click()
  const detail = page.getByTestId('template-detail-view')
  await expect(detail).toBeVisible()
  await expect(detail.getByText('预置', { exact: true })).toBeVisible()
  await expect(detail.getByTestId('template-detail-graph').locator('.react-flow')).toBeVisible()
  await expect(detail.getByRole('button', { name: /保存|提交|激活/ })).toHaveCount(0)
  await detail.getByRole('button', { name: 'YAML 原文' }).click()
  await expect(detail.getByText('api_version: openontology.task/v1').first()).toBeVisible()
  // 返回列表保留筛选（预置 + 关键词）；返回按钮在详情头部（testid 容器之外）
  await page.getByTestId('task-instances-dialog')
    .getByRole('button', { name: '返回模板' }).click()
  await expect(page.getByTestId('task-instances-templates')).toBeVisible()
  await expect(page.getByTestId('template-search-input')).toHaveValue('评审')
  await expect(page.getByTestId('template-card').filter({ hasText: '代码变更评审' })).toBeVisible()
})

test('任务实例弹窗：个人模板查看/编辑/激活可用，编辑载入既有 ID 的 YAML', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  const updated: { value?: { method: string; url: string; body?: { spec_yaml?: string } } } = {}
  await page.route('**/api/v2/task-instances/templates/tpl-2', route => {
    if (route.request().method() === 'PUT') {
      updated.value = {
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postDataJSON() as { spec_yaml?: string },
      }
      return json(route, { ...tiTemplatesFixture[1], latest_revision_no: 2,
        spec_yaml: tiSpecYaml, spec_compiled: tiSpecCompiled })
    }
    return json(route, { ...tiTemplatesFixture[1],
      spec_yaml: tiSpecYaml, spec_compiled: tiSpecCompiled })
  })

  await page.goto('/#/super-assistant')
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  await page.getByTestId('template-source-group').getByRole('radio', { name: '个人' }).click()

  const personalCard = page.getByTestId('template-card').filter({ hasText: '我的冒烟流程' })
  await expect(personalCard.getByRole('button', { name: '查看' })).toBeEnabled()
  await expect(personalCard.getByRole('button', { name: '编辑模板 我的冒烟流程' })).toBeEnabled()
  await expect(personalCard.getByRole('button', { name: '激活模板 我的冒烟流程' })).toBeEnabled()
  await expect(personalCard.getByRole('button', { name: '删除模板 我的冒烟流程' })).toBeEnabled()

  // 弹窗内编辑：载入既有模板 YAML，真实修改草稿（含未知字段），保存 PUT
  // 同一 template ID 的完整修改后原文（不丢字段、不误建新模板）
  await personalCard.getByRole('button', { name: '编辑模板 我的冒烟流程' }).click()
  const editView = page.getByTestId('template-edit-view')
  await expect(editView).toBeVisible()
  await expect(editView.getByText('保存新版本')).toBeVisible()
  const editor = editView.locator('.cm-content')
  await expect(editor).toContainText('kind: Workflow')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\nx-custom-unknown-field: 保留未知字段\n')
  await editView.getByRole('button', { name: '保存新版本' }).click()
  await expect.poll(() => updated.value?.url ?? '').toContain('/task-instances/templates/tpl-2')
  expect(updated.value?.method).toBe('PUT')
  // 提交的是完整修改后草稿：原文每行原样保留 + 追加的未知字段行逐字可见，
  // 不是未修改原文的转发（Ctrl+End 落在原文末尾空行，Enter 再开一行）
  const submitted = updated.value?.body?.spec_yaml ?? ''
  const expected = tiSpecYaml + '\nx-custom-unknown-field: 保留未知字段\n'
  expect(submitted).toBe(expected)
  expect(submitted).not.toBe(tiSpecYaml)
  // 保存成功留在编辑器（已保存 toast），返回列表保留「个人」筛选
  await editView.getByRole('button', { name: '返回模板', exact: true }).click()
  await expect(page.getByTestId('template-card').filter({ hasText: '我的冒烟流程' })).toBeVisible()
})

test('任务实例弹窗：编辑脏稿出口守卫——Esc/左栏切视图/右上关闭/遮罩空白统一确认', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  let putCount = 0
  await page.route('**/api/v2/task-instances/templates/tpl-2', route => {
    if (route.request().method() === 'PUT') {
      putCount += 1
      return json(route, { ...tiTemplatesFixture[1], latest_revision_no: 2,
        spec_yaml: tiSpecYaml, spec_compiled: tiSpecCompiled })
    }
    return json(route, { ...tiTemplatesFixture[1],
      spec_yaml: tiSpecYaml, spec_compiled: tiSpecCompiled })
  })

  const enterEditorFromList = async () => {
    // 弹窗已开且在模板列表：直接从个人卡进入编辑（工作台导航在弹窗遮罩后不可点）
    await page.getByTestId('template-card').filter({ hasText: '我的冒烟流程' })
      .getByRole('button', { name: '编辑模板 我的冒烟流程' }).click()
    const editView = page.getByTestId('template-edit-view')
    await expect(editView).toBeVisible()
    await expect(editView.locator('.cm-content')).toContainText('kind: Workflow')
    await editView.locator('.cm-content').click()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.type('\n# 脏稿标记')
    await expect(editView.getByText('未保存')).toBeVisible()
    return editView
  }

  const openDirtyEditor = async () => {
    await openTaskInstancesDialog(page)
    await page.getByRole('navigation', { name: '任务实例视图' })
      .getByRole('button', { name: '流程模板' }).click()
    await page.getByTestId('template-source-group').getByRole('radio', { name: '个人' }).click()
    return enterEditorFromList()
  }

  await page.goto('/#/super-assistant')
  const discard = page.getByRole('dialog').filter({ hasText: '放弃未保存修改？' })

  // Esc：脏稿不直接丢，确认后「继续编辑」保留草稿且不执行关闭
  const editView = await openDirtyEditor()
  await page.keyboard.press('Escape')
  await expect(discard).toBeVisible()
  await discard.getByRole('button', { name: '继续编辑' }).click()
  await expect(discard).toHaveCount(0)
  await expect(editView).toBeVisible()
  await expect(editView.locator('.cm-content')).toContainText('# 脏稿标记')
  await expect(page.getByTestId('task-instances-dialog')).toBeVisible()

  // 左栏切视图：同样确认；「放弃」才执行原去向（落在流程模板列表）
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  await expect(discard).toBeVisible()
  await expect(editView.locator('.cm-content')).toContainText('# 脏稿标记')
  await discard.getByRole('button', { name: '继续编辑' }).click()
  await expect(discard).toHaveCount(0)
  await expect(editView).toBeVisible()
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  await discard.getByRole('button', { name: '放弃' }).click()
  await expect(discard).toHaveCount(0)
  await expect(page.getByTestId('task-instances-templates')).toBeVisible()

  // 右上关闭：同样确认；「放弃」后弹窗关闭（弹窗仍开，从列表重进编辑）
  await enterEditorFromList()
  await page.getByRole('button', { name: '关闭' }).click()
  await expect(discard).toBeVisible()
  await discard.getByRole('button', { name: '放弃' }).click()
  await expect(discard).toHaveCount(0)
  await expect(page.getByTestId('task-instances-dialog')).toHaveCount(0)

  // 遮罩空白点击：与右上关闭同路，脏稿同样先确认；「放弃」后弹窗关闭
  await openDirtyEditor()
  await page.mouse.click(5, 400)
  await expect(discard).toBeVisible()
  await expect(page.getByTestId('task-instances-dialog')).toBeVisible()
  await discard.getByRole('button', { name: '放弃' }).click()
  await expect(discard).toHaveCount(0)
  await expect(page.getByTestId('task-instances-dialog')).toHaveCount(0)

  // 干净状态：遮罩空白点击直接关闭，不弹守卫确认
  await openTaskInstancesDialog(page)
  await expect(page.getByTestId('task-instances-dialog')).toBeVisible()
  await page.mouse.click(5, 400)
  await expect(page.getByTestId('task-instances-dialog')).toHaveCount(0)
  await expect(discard).toHaveCount(0)

  // 全程守卫确认不发 PUT（「继续编辑」与「放弃」都不触发保存）
  await expect.poll(() => putCount, { timeout: 500 }).toBe(0)
})

test('任务实例弹窗：保存失败保留草稿，确认后才退出', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  await page.route('**/api/v2/task-instances/templates/tpl-2', route => {
    if (route.request().method() === 'PUT') {
      return route.fulfill({
        status: 400, contentType: 'application/json',
        body: JSON.stringify({ detail: { code: 'TEMPLATE_INVALID',
          message: 'edges 引用了不存在的节点' } }),
      })
    }
    return json(route, { ...tiTemplatesFixture[1],
      spec_yaml: tiSpecYaml, spec_compiled: tiSpecCompiled })
  })

  await page.goto('/#/super-assistant')
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  await page.getByTestId('template-source-group').getByRole('radio', { name: '个人' }).click()
  await page.getByTestId('template-card').filter({ hasText: '我的冒烟流程' })
    .getByRole('button', { name: '编辑模板 我的冒烟流程' }).click()
  const editView = page.getByTestId('template-edit-view')
  await expect(editView.locator('.cm-content')).toContainText('kind: Workflow')
  await editView.locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n# 失败保留草稿')

  // 保存失败：错误可见、草稿保留在编辑器
  await editView.getByRole('button', { name: '保存新版本' }).click()
  await expect(editView.getByText('edges 引用了不存在的节点')).toBeVisible()
  await expect(editView.locator('.cm-content')).toContainText('# 失败保留草稿')
  await expect(editView.getByText('未保存')).toBeVisible()

  // 失败后退出仍走确认：面板自身返回按钮 → 面板确认「放弃修改并退出」
  await editView.getByRole('button', { name: '返回模板', exact: true }).click()
  const panelConfirm = page.getByRole('dialog').filter({ hasText: '放弃未保存的修改' })
  await expect(panelConfirm).toBeVisible()
  await panelConfirm.getByRole('button', { name: '放弃修改并退出' }).click()
  await expect(page.getByTestId('template-card').filter({ hasText: '我的冒烟流程' })).toBeVisible()
})

test('任务实例弹窗：个人删除走确认框——取消不发请求，成功后列表刷新', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  const deleted: string[] = []
  let remaining = [...tiTemplatesFixture]
  await page.route('**/api/v2/task-instances/templates**', route => {
    if (route.request().method() === 'DELETE') {
      deleted.push(route.request().url())
      remaining = remaining.filter(t => !route.request().url().includes(t.id))
      return json(route, { status: 'deleted' })
    }
    if (route.request().method() === 'GET') return json(route, remaining)
    return json(route, {})
  })

  await page.goto('/#/super-assistant')
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  await page.getByTestId('template-source-group').getByRole('radio', { name: '个人' }).click()

  const personalCard = page.getByTestId('template-card').filter({ hasText: '我的冒烟流程' })
  await personalCard.getByRole('button', { name: '删除模板 我的冒烟流程' }).click()
  await expect(page.getByText('删除模板')).toBeVisible()
  // 取消：不发删除请求，卡片仍在
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect(personalCard).toBeVisible()
  await expect.poll(() => deleted.length, { timeout: 500 }).toBe(0)

  // 确认：发 DELETE，成功后列表刷新、卡片消失
  await personalCard.getByRole('button', { name: '删除模板 我的冒烟流程' }).click()
  await page.getByRole('button', { name: '删除', exact: true }).click()
  await expect.poll(() => deleted.length).toBe(1)
  expect(deleted[0]).toContain('/task-instances/templates/tpl-2')
  await expect(page.getByTestId('template-card').filter({ hasText: '我的冒烟流程' })).toHaveCount(0)
})

test('任务实例弹窗：新建保存成功归位「个人」并清空关键词', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockTaskInstancesApis(page)
  const listedWithNew = [
    ...tiTemplatesFixture,
    { id: 'tpl-new', name: '刚创建的流程', description: '',
      is_preset: false, latest_revision_no: 1, latest_revision_id: 'rev-new',
      canonical_hash: 'c'.repeat(64), instance_count: 0,
      created_at: '2026-10-17T02:00:00Z', updated_at: '2026-10-17T02:00:00Z' },
  ]
  await page.route('**/api/v2/task-instances/templates**', route => {
    const url = route.request().url()
    if (route.request().method() === 'POST' && url.endsWith('/templates')) {
      return json(route, { id: 'tpl-new', name: '刚创建的流程' }, 201)
    }
    if (route.request().method() === 'GET' && !/\/templates\/[^/]+/.test(
      url.replace(/([?]).*$/, ''))) {
      return json(route, listedWithNew)
    }
    return json(route, {})
  })

  await page.goto('/#/super-assistant')
  await openTaskInstancesDialog(page)
  await page.getByRole('navigation', { name: '任务实例视图' })
    .getByRole('button', { name: '流程模板' }).click()
  // 预置来源 + 无关关键词：新建成功后必须切换到「个人」并清空关键词
  await page.getByTestId('template-search-input').fill('评审')

  await page.getByTestId('new-flow-button').click()
  await page.getByRole('button', { name: '保存模板' }).click()
  await page.getByLabel(/模板名称/).fill('刚创建的流程')
  await page.getByRole('button', { name: '保存', exact: true }).click()

  await expect(page.getByTestId('task-instances-templates')).toBeVisible()
  await expect(page.getByTestId('template-source-group')
    .getByRole('radio', { name: '个人' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('template-search-input')).toHaveValue('')
  await expect(page.getByTestId('template-card').filter({ hasText: '刚创建的流程' })).toBeVisible()
})

test('对话问题导航竖条：长会话展示每条提问刻度，点击定位并高亮当前视口轮次', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await seedAuth(page)
  await mockApis(page)
  const longMessages = Array.from({ length: 30 }, (_, index) => ({
    id: `m-long-${index}`, conversation_id: 'c-long',
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `第 ${index + 1} 条消息：${'内容'.repeat(30)}`,
    status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9),
  }))
  await page.route('**/api/v2/super-assistant/conversations', route => {
    if (route.request().method() === 'GET') {
      return json(route, [{
        id: 'c-long', title: '长会话', model_config_id: 'model-1',
        status: 'active', created_at: at(0, 9), updated_at: at(0, 9),
      }])
    }
    return route.fallback()
  })
  await page.route('**/api/v2/super-assistant/conversations/c-long/messages', route => json(route, longMessages))

  await page.goto('/#/super-assistant?conversation=c-long')
  const scroller = page.locator('main div.h-full.overflow-y-auto')
  await expect(scroller.getByText('第 30 条消息')).toBeVisible()

  // 宽视口 + 多轮会话：竖条渲染，刻度数与用户提问数一致（30 条消息 15 轮）
  const rail = page.getByTestId('super-assistant-turn-rail')
  await expect(rail).toBeVisible()
  await expect(rail.locator('[data-turn-rail-item]')).toHaveCount(15)
  // 助手消息锚点补齐：导航与全局搜索共用 super-assistant-msg-<id> 锚点体系
  await expect(page.locator('#super-assistant-msg-m-long-1')).toBeAttached()

  // 滚到顶：第 1 条提问为当前视口轮次
  await scroller.evaluate(el => { el.scrollTop = 0 })
  await expect(rail.locator('[data-turn-rail-item][data-index="0"]')).toHaveAttribute('data-active', 'true')

  // 点击第 8 根刻度：平滑滚动定位到第 8 条提问（锚点顶到滚动区顶缘附近）
  await rail.locator('[data-turn-rail-item][data-index="7"]').click()
  await expect.poll(async () => {
    return await page.evaluate(() => {
      const host = document.querySelector('main div.h-full.overflow-y-auto')
      const anchor = document.getElementById('super-assistant-msg-m-long-14')
      if (!host || !anchor) return 9999
      return Math.round(anchor.getBoundingClientRect().top - host.getBoundingClientRect().top)
    })
  }).toBeLessThan(48)
  await expect(rail.locator('[data-turn-rail-item][data-index="7"]')).toHaveAttribute('data-active', 'true')

  // 悬停刻度弹出两段式预览：用户提问 + 助手回复摘要
  await rail.locator('[data-turn-rail-item][data-index="0"]').hover()
  const preview = page.getByTestId('super-assistant-turn-rail-preview')
  await expect(preview).toBeVisible()
  await expect(preview).toContainText('第 1 条消息')
  await expect(preview).toContainText('第 2 条消息')
})

test('对话问题导航竖条：单轮会话与窄聊天区不渲染', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const shortMessages = [
    { id: 'm-s-0', conversation_id: 'c-short', role: 'user', content: '唯一一问', status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9) },
    { id: 'm-s-1', conversation_id: 'c-short', role: 'assistant', content: '唯一一答', status: 'complete', steps: [], token_usage: {}, created_at: at(0, 8) },
  ]
  const longMessages = Array.from({ length: 30 }, (_, index) => ({
    id: `m-long-${index}`, conversation_id: 'c-long',
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `第 ${index + 1} 条消息：${'内容'.repeat(30)}`,
    status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9),
  }))
  await page.route('**/api/v2/super-assistant/conversations', route => {
    if (route.request().method() === 'GET') {
      return json(route, [
        { id: 'c-short', title: '单轮会话', model_config_id: 'model-1', status: 'active', created_at: at(0, 9), updated_at: at(0, 9) },
        { id: 'c-long', title: '长会话', model_config_id: 'model-1', status: 'active', created_at: at(0, 9), updated_at: at(0, 9) },
      ])
    }
    return route.fallback()
  })
  await page.route('**/api/v2/super-assistant/conversations/c-short/messages', route => json(route, shortMessages))
  await page.route('**/api/v2/super-assistant/conversations/c-long/messages', route => json(route, longMessages))

  // 宽视口但只有一轮提问：刻度不足 2 根，竖条不渲染
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.goto('/#/super-assistant?conversation=c-short')
  await expect(page.getByText('唯一一答')).toBeVisible()
  await expect(page.getByTestId('super-assistant-turn-rail')).toHaveCount(0)

  // 多轮会话但聊天区过窄：左缘没有留白，竖条让位不渲染
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.goto('/#/super-assistant?conversation=c-long')
  await expect(page.getByText('第 30 条消息').first()).toBeVisible()
  await expect(page.getByTestId('super-assistant-turn-rail')).toHaveCount(0)
})

test('对话问题导航竖条：配置接口慢于消息返回（loading 后收口）时仍渲染', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await seedAuth(page)
  await mockApis(page)
  const longMessages = Array.from({ length: 30 }, (_, index) => ({
    id: `m-long-${index}`, conversation_id: 'c-long',
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `第 ${index + 1} 条消息：${'内容'.repeat(30)}`,
    status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9),
  }))
  await page.route('**/api/v2/super-assistant/conversations', route => {
    if (route.request().method() === 'GET') {
      return json(route, [{
        id: 'c-long', title: '长会话', model_config_id: 'model-1',
        status: 'active', created_at: at(0, 9), updated_at: at(0, 9),
      }])
    }
    return route.fallback()
  })
  await page.route('**/api/v2/super-assistant/conversations/c-long/messages', route => json(route, longMessages))
  // 消息接口即时返回，而页面初始 loading 等待的模型配置接口延迟返回：
  // 复现「消息先到、loading 后收口」的时序——竖条挂载必须与滚动容器同帧，
  // 否则初测读到空的 scrollHostRef 后将永不渲染
  await page.route('**/api/v1/models', async route => {
    await page.waitForTimeout(900)
    await route.fallback()
  })

  await page.goto('/#/super-assistant?conversation=c-long')
  await expect(page.locator('main div.h-full.overflow-y-auto').getByText('第 30 条消息')).toBeVisible()
  const rail = page.getByTestId('super-assistant-turn-rail')
  await expect(rail).toBeVisible()
  await expect(rail.locator('[data-turn-rail-item]')).toHaveCount(15)
})

test('对话问题导航竖条：输入框多行撑高时竖条位置保持不动', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await seedAuth(page)
  await mockApis(page)
  const longMessages = Array.from({ length: 30 }, (_, index) => ({
    id: `m-long-${index}`, conversation_id: 'c-long',
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `第 ${index + 1} 条消息：${'内容'.repeat(30)}`,
    status: 'complete', steps: [], token_usage: {}, created_at: at(0, 9),
  }))
  await page.route('**/api/v2/super-assistant/conversations', route => {
    if (route.request().method() === 'GET') {
      return json(route, [{
        id: 'c-long', title: '长会话', model_config_id: 'model-1',
        status: 'active', created_at: at(0, 9), updated_at: at(0, 9),
      }])
    }
    return route.fallback()
  })
  await page.route('**/api/v2/super-assistant/conversations/c-long/messages', route => json(route, longMessages))

  await page.goto('/#/super-assistant?conversation=c-long')
  await expect(page.locator('main div.h-full.overflow-y-auto').getByText('第 30 条消息')).toBeVisible()
  const rail = page.getByTestId('super-assistant-turn-rail')
  await expect(rail.locator('[data-turn-rail-item]')).toHaveCount(15)
  const firstTick = rail.locator('[data-turn-rail-item][data-index="0"]')
  const composerCard = page.getByTestId('super-assistant-composer')
  const railBefore = await rail.boundingBox()
  const tickBefore = await firstTick.boundingBox()
  const composerBefore = await composerCard.boundingBox()

  // 多行输入直到 Sender autoSize 封顶（maxRows 6）：footer 被撑高、聊天 main 被压缩；
  // 竖条曾铺满 main 并垂直居中，会随 main 中点逐行上移
  const composer = page.getByRole('textbox', { name: '向超级助手发送消息' })
  await composer.fill(Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 行补充说明`).join('\n'))
  await expect.poll(async () => (await composerCard.boundingBox())?.height ?? 0)
    .toBeGreaterThan((composerBefore?.height ?? 0) + 60)

  expectSameBoundingBox(railBefore, await rail.boundingBox(), '对话问题导航竖条')
  expect((await firstTick.boundingBox())?.y).toBeCloseTo(tickBefore?.y ?? 0, 1)
})

// 能力地图是业务说明入口，不读取新的后台数据，也不触发业务操作。
test('能力地图：上下文左侧入口、能力分层、关闭后聊天可用', async ({ page }) => {
  await seedAuth(page)
  const api = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')
  const entry = page.getByRole('button', { name: '查看能力地图' })
  const context = page.getByTestId('super-assistant-context-usage')
  await expect(context).toBeVisible()
  const entryBox = await entry.boundingBox()
  const contextBox = await context.boundingBox()
  expect(entryBox).not.toBeNull()
  expect(contextBox).not.toBeNull()
  expect(entryBox!.x + entryBox!.width).toBeLessThanOrEqual(contextBox!.x)

  const failures: string[] = []
  page.on('pageerror', error => failures.push(error.message))
  await entry.click()
  const dialog = page.getByRole('dialog', { name: '超级助手能力地图' })
  await expect(dialog).toBeVisible()
  for (const title of ['01 · 信息与业务背景', '02 · 理解与协调', '03 · 执行与协作']) {
    await expect(dialog.getByRole('heading', { name: title })).toBeVisible()
  }
  for (const title of ['消息通知', '知识库（WeKnora）', '本体治理', '定时任务', '任务实例', '能力拓展']) {
    await expect(dialog.getByRole('heading', { name: title, exact: true })).toBeVisible()
  }
  // 场景卡片与两段边界说明已按需求精简，弹窗只保留能力分层图。
  await expect(dialog).not.toContainText('典型场景与连接进度')
  await expect(dialog).not.toContainText('以工作台导航为业务能力入口')
  await expect(dialog).not.toContainText('不代表所有连接已启用')
  await expect(dialog).not.toContainText(/Skill|MCP|记忆/)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(entry).toBeFocused()
  expect(api.chatCalls).toHaveLength(0)
  expect(api.createCalls).toHaveLength(0)

  // 空会话也能认识助手边界；开关弹窗不改变输入草稿或触发懒建会话。
  await page.getByRole('button', { name: '新建会话' }).click()
  const input = page.getByRole('textbox', { name: '向超级助手发送消息' })
  await input.fill('能力地图关闭后的草稿')
  await entry.focus()
  await page.keyboard.press('Enter')
  await expect(dialog).toBeVisible()
  const close = dialog.getByRole('button', { name: '关闭', exact: true })
  await expect(close).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(close).toBeFocused()
  await close.click()
  await expect(entry).toBeFocused()
  await expect(input).toHaveValue('能力地图关闭后的草稿')
  await input.fill('你好')
  await input.press('Enter')
  await expect.poll(() => api.chatCalls.length).toBe(1)
  await expect(page.getByText('你好，我是超级助手', { exact: true })).toBeVisible()
  expect(failures).toEqual([])
})

for (const viewport of [{ width: 390, height: 844 }, { width: 1024, height: 768 }]) {
  test(`能力地图：${viewport.width}px 入口可达、视口内滚动、遮罩关闭`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await seedAuth(page)
    await mockApis(page)
    await page.goto('/#/super-assistant?conversation=c-today')
    if (viewport.width >= 768) {
      await page.getByRole('button', { name: '打开助手配置' }).click()
      await expect(page.getByTestId('super-assistant-context-usage')).toBeHidden()
    }
    const entry = page.getByRole('button', { name: '查看能力地图' })
    await expect(entry).toBeVisible()
    await expect(page.getByRole('combobox', { name: '会话模型' })).toBeVisible()
    await entry.click()
    const dialog = page.getByRole('dialog', { name: '超级助手能力地图' })
    await expect(dialog).toBeVisible()
    const box = await dialog.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.y).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width)
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height)
    const body = dialog.locator('[data-capability-map-body]')
    expect(await body.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await body.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(dialog.getByRole('heading', { name: '03 · 执行与协作' })).toBeVisible()
    const close = dialog.getByRole('button', { name: '关闭', exact: true })
    expect(await close.evaluate(el => {
      const r = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    })).toBe(true)
    await page.mouse.click(2, 2)
    await expect(dialog).toHaveCount(0)
    await expect(entry).toBeFocused()
  })
}

test('能力地图：暗色令牌、无导航授权账号可读说明且不增加操作权限', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.addInitScript(() => {
    localStorage.setItem('auth-store', JSON.stringify({ state: {
      token: 'e2e-token', user: { id: 'u-1', username: 'viewer', role: 'viewer', menu_permissions: ['super_assistant'] },
    }, version: 0 }))
    localStorage.setItem('theme', JSON.stringify({ state: { theme: 'dark' }, version: 0 }))
  })
  await page.goto('/#/super-assistant?conversation=c-today')
  await expect(page.getByRole('link', { name: '本体治理' })).toHaveCount(0)
  await page.getByRole('button', { name: '查看能力地图' }).click()
  const dialog = page.getByRole('dialog', { name: '超级助手能力地图' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('了解超级助手的能力与连接边界')
  await expect(dialog.getByRole('button')).toHaveCount(1)
  await expect(dialog.getByRole('link')).toHaveCount(0)
  expect(await dialog.evaluate(el => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = 'var(--popover)'
    el.appendChild(probe)
    const expected = getComputedStyle(probe).backgroundColor
    probe.remove()
    return document.documentElement.classList.contains('dark')
      && getComputedStyle(el).backgroundColor === expected
  })).toBe(true)
})


// 会话纪要是旁路能力：展示每会话最新一份结构化纪要与生成时间，模型配置为
// 用户级全局设置（对所有会话生效），自动生成不打扰对话主流程。
test('会话纪要：聊天右键菜单入口、结构化卡片、生成时间与全局模型配置', async ({ page }) => {
  await seedAuth(page)
  const api = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  // 入口已迁入聊天区域右键菜单（原头部按钮移除）
  const failures: string[] = []
  page.on('pageerror', error => failures.push(error.message))
  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="summary"]').click()
  const dialog = page.getByRole('dialog', { name: '会话纪要' })
  await expect(dialog).toBeVisible()
  // 垂直锚点上移（top 45% 而非视口居中的 50%）：弹窗中心高于视口中线，顶边不越出视口
  const dialogBox = await dialog.boundingBox()
  const viewportHeight = page.viewportSize()?.height ?? 0
  expect(dialogBox!.y).toBeGreaterThanOrEqual(0)
  expect(dialogBox!.y + dialogBox!.height / 2).toBeLessThan(viewportHeight * 0.48)
  // 结构化五维卡片（MD 拼接渲染）
  await expect(dialog.getByRole('heading', { name: '查询平台Skill列表' })).toBeVisible()
  await expect(dialog).toContainText('确认平台当前可用的 Skill 清单')
  await expect(dialog).toContainText('① 查询技能目录 ② 过滤启用项 ③ 汇总回复')
  await expect(dialog).toContainText('首次查询超时 → 重试一次成功')
  // 元信息：生成时间（秒级）与实际使用的生成模型
  await expect(dialog.getByText(/^生成时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)).toBeVisible()
  await expect(dialog.getByText('生成模型：DeepSeek')).toBeVisible()
  // 全局模型配置：默认跟随会话模型
  const modelSelect = page.getByRole('combobox', { name: '纪要生成模型' })
  await expect(modelSelect).toBeVisible()
  await expect(modelSelect).toContainText('跟随会话模型（默认）')

  // 切换选项 → PUT 全局保存
  await modelSelect.click()
  await page.getByRole('option', { name: 'Qwen', exact: true }).click()
  await expect(modelSelect).toContainText('Qwen')
  expect(api.summarySettingPuts).toEqual([{ model_config_id: 'model-2' }])
  // 恢复默认 → PUT null
  await modelSelect.click()
  await page.getByRole('option', { name: '跟随会话模型（默认）' }).click()
  await expect(modelSelect).toContainText('跟随会话模型（默认）')
  expect(api.summarySettingPuts).toEqual([{ model_config_id: 'model-2' }, { model_config_id: null }])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  // 纯展示弹层：不触发聊天/懒建会话
  expect(api.chatCalls).toHaveLength(0)
  expect(api.createCalls).toHaveLength(0)
  expect(failures).toEqual([])
})

test('会话纪要：发送消息与回复结束后自动触发生成', async ({ page }) => {
  await seedAuth(page)
  const api = await mockApis(page)
  await page.goto('/#/super-assistant?conversation=c-today')

  expect(api.summaryGenerateCalls).toHaveLength(0)
  const input = page.getByRole('textbox', { name: '向超级助手发送消息' })
  await input.fill('帮我查询有哪些Skill')
  await input.press('Enter')
  await expect(page.getByText('你好，我是超级助手', { exact: true })).toBeVisible()
  // 触发延迟 ~1s（发送后与回复结束后的触发合并）；轮询等待生成调用到达
  await expect.poll(() => api.summaryGenerateCalls.length, { timeout: 6000 }).toBeGreaterThanOrEqual(1)
  expect(api.summaryGenerateCalls[0]).toBe('c-today')

  // 生成落定后弹窗可看到最新纪要
  const genMenu = await openChatActionsMenu(page)
  await genMenu.locator('[data-ctx-item="summary"]').click()
  const dialog = page.getByRole('dialog', { name: '会话纪要' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('heading', { name: '查询平台Skill列表' })).toBeVisible()
})

test('会话纪要：无纪要会话展示空态引导；窄屏聊天右键菜单入口可达', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  // c-yesterday 无纪要夹具：GET 返回 null → 空态引导
  await page.goto('/#/super-assistant?conversation=c-yesterday')
  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="summary"]').click()
  const dialog = page.getByRole('dialog', { name: '会话纪要' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('暂无会话纪要')
  await expect(dialog).toContainText('发送消息后约 1 秒、以及超级助手回复结束后约 1 秒')
  // 菜单项点击后菜单层可能仍在卸载（动画/清理竞态）：先等菜单卸载再按 Esc
  await expect(page.locator('[data-ctx-menu="super-assistant-chat"]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  // 窄屏：头部入口已迁入聊天区域右键菜单，同样可达
  await page.setViewportSize({ width: 390, height: 844 })
  const narrowMenu = await openChatActionsMenu(page)
  await narrowMenu.locator('[data-ctx-item="summary"]').click()
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('暂无会话纪要')
})

// ===================== 任务中心（Multica 看板） =====================
// 任务、详情、评论均按生效配置和版本定位。单纯查看不产生写入；写入用例显式接管 PATCH/POST。

/** 与后端 MulticaTaskCardOut 同构的最小卡片夹具 */
const taskCardFixture = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, identifier: `TEAM-${id.slice(0, 4).toUpperCase()}`, title: `任务 ${id.slice(0, 4).toUpperCase()}`, status: 'todo', priority: 'medium',
  status_name: null, assignee_name: '张三', assignee_id: 'm-1', assignee_type: 'member', project_name: '平台组', project_id: 'p-1',
  due_date: null, updated_at: '2026-11-30T08:00:00Z', ...overrides,
})
/** v4 形状的合法 UUID：固定前缀便于辨认，尾号区分任务 */
const taskIssue = (tail: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(tail).padStart(12, '0')}`
const ISSUE = { todo1: taskIssue(1), todo2: taskIssue(2), todo3: taskIssue(3), done1: taskIssue(4), child1: taskIssue(5), missing: taskIssue(6) }
const taskCommentFixture = (id: string, content: string, createdAt = '2026-11-20T01:00:00Z') => ({ id, author_name: '李四', author_type: 'member', content, created_at: createdAt, parent_id: null })
/** 与后端 MulticaTaskErrorOut 同构的裸错误体 {detail:{code,message}} */
const taskProblem = (route: Route, status: number, code: string, message?: string) => route.fulfill({
  status, contentType: 'application/json', body: JSON.stringify({ detail: { code, ...(message === undefined ? {} : { message }) } }),
})

interface MulticaTaskCall { kind: 'list' | 'detail' | 'comments'; path: string; params: URLSearchParams }
/** GET /multica/tasks/execution-status 的原生投影读取（独立端点，不得混入任务详情统计） */
interface MulticaTaskExecutionCall { path: string; params: URLSearchParams }
interface MulticaTaskWrite { method: string; path: string; params: URLSearchParams; body: unknown }
type MulticaTaskPageFixture = { items: Array<Record<string, unknown>>; total: number; next_offset: number | null }
type MulticaTaskCommentsFixture = { items: Array<Record<string, unknown>>; next_before: string | null; next_before_id: string | null; truncated: boolean }
type MulticaTaskProblemFixture = { status: number; code: string; message?: string }
/** 与后端 MulticaTaskExecutionSnapshot 同构：items 按 issue_id 精确对应任务 */
type MulticaTaskExecutionFixture = { items: Array<{ issue_id: string; status: string }>; complete: boolean }
interface MulticaTasksMockOptions {
  /** 覆盖 GET /multica/profiles 的行目录（is_active 决定 active_profile_id）；省略则沿用 mockApis 的目录（含激活写回） */
  profiles?: () => Array<Record<string, unknown>>
  profilesFailure?: () => boolean
  /** 列/表格：按 status 返回一页或一个结构化错误（表格「全部状态」不带 status，此处为空串；
   *  q 为表格搜索词，仅表格请求携带）；call 为同一 status 的第几次请求 */
  list?: (status: string, offset: number, call: number, q?: string) => MulticaTaskPageFixture | MulticaTaskProblemFixture
  detail?: (issueId: string, call: number) => Record<string, unknown> | MulticaTaskProblemFixture
  comments?: (issueId: string, before: string | null) => MulticaTaskCommentsFixture | MulticaTaskProblemFixture
  /** GET /multica/tasks/execution-status 的投影快照（call 为第几次请求；可异步以模拟迟到响应）。
   *  默认空且完整的快照——所有任务「暂无活动执行」，对既有看板用例零扰动 */
  execution?: (call: number) => MulticaTaskExecutionFixture | MulticaTaskProblemFixture | Promise<MulticaTaskExecutionFixture | MulticaTaskProblemFixture>
  write?: (route: Route, call: MulticaTaskWrite) => Promise<void>
}
/** 结构化错误夹具：status 是数字状态码。成功体里的 status 是任务状态字符串（如 todo），不能据此判定 */
const isTaskProblem = (value: unknown): value is MulticaTaskProblemFixture =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'status') === 'number' && typeof Reflect.get(value, 'code') === 'string'

/** 注册在 mockApis 之后，对任务接口优先命中；profile 目录只在显式给出时接管 */
async function mockMulticaTasks(page: Page, options: MulticaTasksMockOptions = {}) {
  const calls: MulticaTaskCall[] = []
  const executionCalls: MulticaTaskExecutionCall[] = []
  const profilesCalls: string[] = []
  const writes: string[] = []
  const writeCalls: MulticaTaskWrite[] = []
  const listCounts = new Map<string, number>()
  const detailCounts = new Map<string, number>()
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && path === '/api/v2/super-assistant/multica/profiles') profilesCalls.push(request.url())
  })
  if (options.profiles || options.profilesFailure) {
    await page.route('**/api/v2/super-assistant/multica/profiles', route => {
      if (route.request().method() !== 'GET') return route.fallback()
      if (options.profilesFailure?.()) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'multica 配置目录暂时不可用' }) })
      }
      return json(route, multicaProfilesResultFixture(options.profiles?.() ?? [], multicaUnconfiguredFixture))
    })
  }
  let executionCount = 0
  await page.route('**/api/v2/super-assistant/multica/tasks**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() !== 'GET') {
      writes.push(`${request.method()} ${url.pathname}`)
      const call = { method: request.method(), path: url.pathname, params: url.searchParams, body: request.postDataJSON() as unknown }
      writeCalls.push(call)
      return options.write ? options.write(route, call) : route.fulfill({ status: 405 })
    }
    // 执行状态投影是独立读端点：必须先于「/tasks/{issue_id}」匹配，否则会被误当成任务详情
    if (url.pathname === '/api/v2/super-assistant/multica/tasks/execution-status') {
      executionCount += 1
      executionCalls.push({ path: url.pathname, params: url.searchParams })
      // 契约门禁：投影读取必须由当前生效 profile 与版本定位，缺参即拒绝
      if (!url.searchParams.get('profile_id') || !url.searchParams.get('revision')) {
        return taskProblem(route, 400, 'MULTICA_TASK_SOURCE_MISSING', '执行状态投影必须携带 profile_id 与 revision')
      }
      const result = options.execution ? await options.execution(executionCount) : { items: [], complete: true }
      try {
        return isTaskProblem(result) ? taskProblem(route, result.status, result.code, result.message) : json(route, result)
      } catch {
        // 弹窗关闭或切换配置时查询已被中止：迟到的 fulfill 无处投递，忽略即可
      }
      return
    }
    const match = url.pathname.match(/^\/api\/v2\/super-assistant\/multica\/tasks(?:\/([^/]+)(\/comments)?)?$/)
    if (!match) return route.fulfill({ status: 404 })
    const [, rawIssueId, comments] = match
    if (!rawIssueId) {
      const status = url.searchParams.get('status') ?? ''
      const call = (listCounts.get(status) ?? 0) + 1
      listCounts.set(status, call)
      calls.push({ kind: 'list', path: url.pathname, params: url.searchParams })
      const result = options.list
        ? options.list(status, Number(url.searchParams.get('offset')), call, url.searchParams.get('q') ?? undefined)
        : { items: [], total: 0, next_offset: null }
      return isTaskProblem(result) ? taskProblem(route, result.status, result.code, result.message) : json(route, result)
    }
    const issueId = decodeURIComponent(rawIssueId)
    if (comments) {
      calls.push({ kind: 'comments', path: url.pathname, params: url.searchParams })
      const result = options.comments
        ? options.comments(issueId, url.searchParams.get('before'))
        : { items: [], next_before: null, next_before_id: null, truncated: false }
      return isTaskProblem(result) ? taskProblem(route, result.status, result.code, result.message) : json(route, result)
    }
    const call = (detailCounts.get(issueId) ?? 0) + 1
    detailCounts.set(issueId, call)
    calls.push({ kind: 'detail', path: url.pathname, params: url.searchParams })
    const result = options.detail
      ? options.detail(issueId, call)
      : { ...taskCardFixture(issueId), description: `详情 ${issueId.slice(0, 4)}`, children: [], web_url: null, labels: [] }
    return isTaskProblem(result) ? taskProblem(route, result.status, result.code, result.message) : json(route, result)
  })
  const ofKind = (kind: MulticaTaskCall['kind']) => calls.filter(call => call.kind === kind)
  return {
    calls,
    /** GET /tasks/execution-status 的调用序列（实时累积；独立统计，不混入 detailCalls） */
    executionCalls,
    profilesCalls,
    writes,
    writeCalls,
    listCalls: () => ofKind('list'),
    detailCalls: () => ofKind('detail'),
    commentsCalls: () => ofKind('comments'),
    /** 每个任务请求（含执行状态投影）都必须带当前生效 profile 与版本；列表还必须带 status/offset/limit */
    expectScoped: (profileId: string, revision: string) => {
      for (const call of [...calls, ...executionCalls]) {
        expect(call.params.get('profile_id')).toBe(profileId)
        expect(call.params.get('revision')).toBe(revision)
      }
    },
  }
}

const tasksDialog = (page: Page) => page.getByRole('dialog', { name: '任务中心', exact: true })
const taskColumn = (dialog: Locator, status: string) => dialog.locator(`[data-multica-task-column="${status}"]`)
const COLUMN_HEADINGS = ['待规划', '待办', '进行中', '审核中', '已阻塞', '已完成']
const taskGrip = (page: Page, id: string) => page.locator(`[data-multica-task-move="${id}"]`)
const moveDialog = (page: Page) => page.getByRole('dialog', { name: '移动任务', exact: true })
const taskPage = (...items: Array<Record<string, unknown>>): MulticaTaskPageFixture => ({ items, total: items.length, next_offset: null })
const taskCommentPage = (...items: Array<Record<string, unknown>>): MulticaTaskCommentsFixture => ({ items, next_before: null, next_before_id: null, truncated: false })
const ownTaskProfile = () => multicaCustomProfileFixture({ is_active: true, revision: 3 })
const ownTaskDetailUrl = `/#/super-assistant?multicaTasks=1&multicaIssue=${ISSUE.todo1}&multicaTaskProfile=mp-custom-1&multicaTaskRevision=3`

async function hitTarget(target: Locator) {
  return target.evaluate(element => {
    const { left, top, width, height } = element.getBoundingClientRect()
    return element.contains(document.elementFromPoint(left + width / 2, top + height / 2))
  })
}

// ---------- 表格视图与执行状态徽标（看板卡片与表格行共用徽标契约） ----------

const tasksTable = (page: Page) => page.getByTestId('multica-tasks-table')
const taskRow = (page: Page, id: string) => page.locator(`[data-multica-task-row="${id}"]`)
/** 执行状态徽标：kind=card 定位看板卡片内的徽标，kind=row 定位表格行内的徽标 */
const taskExecutionBadge = (scope: Locator, id: string, kind: 'card' | 'row' = 'card') => scope.locator(
  kind === 'card' ? `[data-multica-task-card="${id}"] [data-multica-task-execution]` : `tr:has([data-multica-task-row="${id}"]) [data-multica-task-execution]`,
)
/** 视图切换（看板/表格）：详情内隐藏，名称与 aria-pressed 是冻结契约 */
const tasksViewButton = (dialog: Locator, view: 'board' | 'table') =>
  dialog.getByRole('button', { name: view === 'board' ? '看板' : '表格', exact: true })

/** 弹窗入场/退出动效期间盒模型在插值：连续两次读数一致才算静止 */
async function stableBoundingBox(target: Locator) {
  let previous = (await target.boundingBox())!
  for (let attempt = 0; attempt < 20; attempt++) {
    await target.page().waitForTimeout(60)
    const current = (await target.boundingBox())!
    if (Math.abs(current.x - previous.x) < 0.1 && Math.abs(current.width - previous.width) < 0.1) return current
    previous = current
  }
  return previous
}

test('任务中心：同列和 Esc 不写入；拖到空列确认后按所见版本提交，只重读两列', async ({ page }) => {
  await seedAuth(page, 'editor', ['super_assistant'])
  await mockApis(page)
  const task = taskCardFixture(ISSUE.todo1, { title: '迁移巡检', issue_revision: 17, assignee_type: 'squad', assignee_name: '值班组' })
  let lane = 'todo'
  const api = await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: status => status === lane ? taskPage({ ...task, status: lane }) : status === 'done'
      ? taskPage(taskCardFixture(ISSUE.done1, { status: 'done', assignee_type: 'agent', assignee_name: '巡检员' })) : taskPage(),
    write: (route, call) => {
      lane = Reflect.get(call.body as object, 'status')
      return json(route, { ...task, status: lane, issue_revision: 18 })
    },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const grip = taskGrip(page, ISSUE.todo1)
  await expect(grip).toBeEnabled()
  const dialog = tasksDialog(page)
  await expect(dialog.getByText('小队：值班组', { exact: true })).toBeVisible()
  await expect(dialog.getByText('智能体：巡检员', { exact: true })).toBeVisible()
  const origin = taskColumn(dialog, 'todo')
  const destination = taskColumn(dialog, 'in_progress')
  await expect(destination).toContainText('暂无任务')
  const drag = async (target: Locator) => {
    await grip.hover()
    const handle = (await grip.boundingBox())!
    const column = (await target.boundingBox())!
    const from = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 }
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x, from.y + 16, { steps: 4 })
    await expect(page.getByTestId('multica-tasks-board')).toHaveAttribute('data-multica-task-dragging', 'true')
    await page.mouse.move(column.x + column.width / 2, column.y + column.height / 2, { steps: 12 })
  }
  await drag(origin)
  await page.mouse.up()
  await expect(moveDialog(page)).toHaveCount(0)
  await drag(destination)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(dialog).toBeVisible()
  await expect(moveDialog(page)).toHaveCount(0)
  expect(api.writes).toEqual([])

  await drag(destination)
  await expect(destination).toHaveAttribute('data-drop-target', '')
  expect(await hitTarget(destination)).toBe(true)
  await page.mouse.up()
  const confirm = moveDialog(page)
  await expect(confirm).toContainText('待办 → 进行中')
  await expect(confirm).toContainText('可能触发 Multica 的项目交接')
  expect(api.writes).toEqual([])
  const submit = confirm.getByRole('button', { name: '确认移动' })
  await expect.poll(() => hitTarget(submit)).toBe(true)
  await submit.click()
  await expect(origin.locator('[data-multica-task-card]')).toHaveCount(0)
  await expect(destination.locator(`[data-multica-task-card="${ISSUE.todo1}"]`)).toHaveCount(1)
  await expect(page.getByText('任务状态已在 Multica 保存', { exact: true })).toBeVisible()
  expect(api.writeCalls).toEqual([{
    method: 'PATCH', path: `/api/v2/super-assistant/multica/tasks/${ISSUE.todo1}/status`,
    params: new URLSearchParams('profile_id=mp-custom-1&revision=3'), body: { status: 'in_progress', expected_revision: 17 },
  }])
  expect(api.listCalls().slice(6).map(call => call.params.get('status')).sort()).toEqual(['in_progress', 'todo'])
})

test('任务中心：键盘移至的选项位于确认层上，取消回焦；任务并发冲突须重读', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: status => status === 'todo' ? taskPage(taskCardFixture(ISSUE.todo1, { title: '并发修改', issue_revision: 7 })) : taskPage(),
    write: route => taskProblem(route, 409, 'MULTICA_TASK_ISSUE_CONFLICT'),
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const grip = taskGrip(page, ISSUE.todo1)
  await page.locator(`[data-multica-task-card="${ISSUE.todo1}"]`).focus()
  await page.keyboard.press('Tab')
  await expect(grip).toBeFocused()
  await grip.press('Enter')
  const confirm = moveDialog(page)
  const submit = confirm.getByRole('button', { name: '确认移动' })
  await expect(submit).toBeDisabled()
  const select = confirm.getByRole('combobox', { name: '移至' })
  await select.press('Space')
  const option = page.getByRole('option', { name: '审核中' })
  await expect.poll(() => hitTarget(option)).toBe(true)
  await option.click()
  await expect(confirm).toContainText('待办 → 审核中')
  await confirm.getByRole('button', { name: '取消' }).click()
  await expect(grip).toBeFocused()
  expect(api.writes).toEqual([])
  await grip.press('Enter')
  await select.click()
  await page.getByRole('option', { name: '审核中' }).click()
  await submit.click()
  await expect(tasksDialog(page).getByRole('alert')).toContainText('任务已在 Multica 中更新')
  await expect(grip).toBeDisabled()
  await tasksDialog(page).getByRole('button', { name: '重新读取任务' }).click()
  await expect(grip).toBeEnabled()
  expect(api.writeCalls.map(call => call.body)).toEqual([{ status: 'in_review', expected_revision: 7 }])
})

test.describe('任务中心触屏操作', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })
  test('任务中心：触屏点击手柄可移至其它状态，不必拖动', async ({ page }) => {
    await seedAuth(page)
    await mockApis(page)
    const api = await mockMulticaTasks(page, {
      profiles: () => [ownTaskProfile()],
      list: status => status === 'backlog' ? taskPage(taskCardFixture(ISSUE.todo1, { status, issue_revision: 4 })) : taskPage(),
    })
    await page.goto('/#/super-assistant?multicaTasks=1')
    await taskGrip(page, ISSUE.todo1).tap()
    const confirm = moveDialog(page)
    await confirm.getByRole('combobox', { name: '移至' }).tap()
    await page.getByRole('option', { name: '待办', exact: true }).tap()
    await expect(confirm).toContainText('待规划 → 待办')
    await confirm.getByRole('button', { name: '取消' }).tap()
    expect(api.writes).toEqual([])
  })
})

for (const variant of ['admin-shared', 'viewer-personal', 'custom-personal'] as const) {
  test(`任务中心：${variant} 能查任务但不显示写入控件`, async ({ page }) => {
    const role = variant === 'admin-shared' ? 'admin' : variant === 'viewer-personal' ? 'viewer' : 'custom'
    await seedAuth(page, role, ['super_assistant'])
    await mockApis(page)
    const api = await mockMulticaTasks(page, {
      profiles: () => [role === 'admin' ? multicaDefaultProfileFixture({ revision: 2, token_set: true }) : ownTaskProfile()],
      list: status => status === 'todo' ? taskPage(taskCardFixture(ISSUE.todo1, { issue_revision: 4 })) : taskPage(),
    })
    await page.goto('/#/super-assistant?multicaTasks=1')
    const card = page.locator(`[data-multica-task-card="${ISSUE.todo1}"]`)
    await expect(card).toBeVisible()
    await expect(taskGrip(page, ISSUE.todo1)).toHaveCount(0)
    await card.click()
    const detail = page.getByTestId('multica-task-detail')
    await expect(detail.getByText('暂无评论')).toBeVisible()
    await expect(detail.getByRole('textbox', { name: '新增评论' })).toHaveCount(0)
    expect(api.writes).toEqual([])
  })
}

test('任务中心：正文滚动不移动属性栏；连点只保存一条评论，读回按 ID 去重', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.setViewportSize({ width: 1280, height: 640 })
  let releaseWrite!: () => void
  const gate = new Promise<void>(resolve => { releaseWrite = resolve })
  let saved: ReturnType<typeof taskCommentFixture> | null = null
  const api = await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    detail: issueId => ({ ...taskCardFixture(issueId), description: '巡检结果\n\n'.repeat(35), children: [], web_url: null }),
    comments: () => taskCommentPage(...(saved ? [saved] : [])),
    write: async (route, call) => {
      await gate
      saved = taskCommentFixture(taskIssue(81), Reflect.get(call.body as object, 'content'))
      await json(route, saved, 201)
    },
  })
  await page.goto(ownTaskDetailUrl)
  const detail = page.getByTestId('multica-task-detail')
  const properties = detail.locator('[data-multica-task-properties]')
  const body = detail.getByRole('region', { name: '任务正文' })
  await expect(detail.locator('[data-multica-task-title]')).toBeVisible()
  await body.hover()
  const before = (await properties.boundingBox())!
  await page.mouse.wheel(0, 550)
  await expect.poll(() => body.evaluate(element => element.scrollTop)).toBeGreaterThan(300)
  const after = await properties.boundingBox()
  expectSameBoundingBox(before, after, '固定属性栏')
  expect(after?.x).toBeCloseTo(before.x, 1)
  expect(after?.y).toBeCloseTo(before.y, 1)
  expect(await hitTarget(properties.getByRole('heading', { name: '属性' }))).toBe(true)

  const draft = detail.getByRole('textbox', { name: '新增评论' })
  const submit = detail.getByRole('button', { name: '发表评论' })
  await draft.fill('  已确认 **巡检结果**  ')
  try {
    // 同一帧重复提交也只能发一次；服务端响应前保留草稿。
    await submit.evaluate(element => {
      const form = (element as HTMLButtonElement).form!
      form.requestSubmit()
      form.requestSubmit()
    })
    await expect.poll(() => api.writeCalls.length).toBe(1)
    await expect(submit).toBeDisabled()
    await expect(draft).toHaveValue('  已确认 **巡检结果**  ')
  } finally {
    releaseWrite()
  }
  await expect(draft).toHaveValue('')
  await expect(detail.locator(`[data-multica-task-comment="${taskIssue(81)}"]`)).toHaveCount(1)
  await expect(detail.locator(`[data-multica-task-comment="${taskIssue(81)}"]`)).toContainText('李四')
  await expect.poll(() => api.commentsCalls().length).toBeGreaterThanOrEqual(2)
  await expect.poll(() => api.detailCalls().length).toBeGreaterThanOrEqual(2)
  expect(api.writeCalls.map(call => [call.method, call.path, call.body])).toEqual([
    ['POST', `/api/v2/super-assistant/multica/tasks/${ISSUE.todo1}/comments`, { content: '已确认 **巡检结果**' }],
  ])
  api.expectScoped('mp-custom-1', '3')
  expect(api.writeCalls[0].params.toString()).toBe('profile_id=mp-custom-1&revision=3')
})

test('任务中心：评论明确拒绝保留草稿；未知结果重读前禁发，重读不重发', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  let attempt = 0
  let saved = false
  const message = '待核对的评论'
  const api = await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    comments: () => saved ? taskCommentPage(taskCommentFixture(taskIssue(82), message)) : taskCommentPage(),
    write: route => {
      if (++attempt === 1) return taskProblem(route, 409, 'MULTICA_TASK_WRITE_REJECTED')
      saved = true
      return route.abort('failed')
    },
  })
  await page.goto(ownTaskDetailUrl)
  const detail = page.getByTestId('multica-task-detail')
  const draft = detail.getByRole('textbox', { name: '新增评论' })
  const submit = detail.getByRole('button', { name: '发表评论' })
  await draft.fill(message)
  await submit.click()
  await expect(detail.getByRole('alert')).toContainText('本次没有写入')
  await expect(draft).toHaveValue(message)
  await submit.click()
  await expect(detail.getByRole('alert')).toContainText('无法确认 Multica 是否已保存')
  await expect(draft).toHaveValue(message)
  await expect(submit).toBeDisabled()
  await detail.getByRole('button', { name: '重新读取评论' }).click()
  await expect(detail.locator(`[data-multica-task-comment="${taskIssue(82)}"]`)).toHaveCount(1)
  await expect(detail.getByRole('checkbox', { name: /我已核对评论/ })).not.toBeChecked()
  await expect(submit).toBeDisabled()
  expect(api.writes).toHaveLength(2)
})

test('任务中心：评论发出后来源切换，不确认旧评论或将它回填到新空间', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  let switched = false
  const api = await mockMulticaTasks(page, {
    profiles: () => [switched ? multicaCustomProfileFixture({ id: 'mp-custom-2', is_active: true, revision: 5 }) : ownTaskProfile()],
    write: route => {
      switched = true
      return taskProblem(route, 409, 'MULTICA_TASK_SOURCE_CHANGED_AFTER_WRITE')
    },
  })
  await page.goto(ownTaskDetailUrl)
  const detail = page.getByTestId('multica-task-detail')
  await detail.getByRole('textbox', { name: '新增评论' }).fill('旧空间的草稿')
  await detail.getByRole('button', { name: '发表评论' }).click()
  await expect(tasksDialog(page)).toContainText('请到原工作区核对结果')
  await expect(detail).toHaveCount(0)
  await expect(page).not.toHaveURL(/multicaIssue=/)
  await expect.poll(() => api.listCalls().filter(call => call.params.get('profile_id') === 'mp-custom-2').length).toBe(6)
  expect(api.commentsCalls().map(call => call.params.get('profile_id'))).toEqual(['mp-custom-1'])
  expect(api.writes).toHaveLength(1)
  await expect(page.getByText('评论已在 Multica 保存', { exact: true })).toHaveCount(0)
})

test('任务中心：侧栏入口按当前生效配置读取六列，卡片字段齐全；关闭回焦入口并保留草稿与会话参数', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockMulticaTasks(page, {
    profiles: () => [
      multicaDefaultProfileFixture({ is_active: false, revision: 2, web_url: 'https://multica.example.com:8446' }),
      multicaCustomProfileFixture({ is_active: true, revision: 3 }),
    ],
    list: (status, offset) => status === 'todo' && offset === 0
      ? {
        items: [
          taskCardFixture(ISSUE.todo1, { title: '登录偶发超时', priority: 'urgent', due_date: '2000-01-01' }),
          taskCardFixture(ISSUE.todo2, { title: '未指派任务', priority: null, assignee_name: null, assignee_id: null, project_name: null, project_id: null }),
        ],
        total: 2, next_offset: null,
      }
      : { items: [], total: 0, next_offset: null },
  })
  await page.goto('/#/super-assistant?conversation=c-today')
  const composer = page.getByRole('textbox', { name: '向超级助手发送消息' })
  await composer.fill('未发送的草稿')

  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  const dialog = tasksDialog(page)
  await expect(dialog).toBeVisible()
  // 位置写入地址栏且与其余参数并存；看板不带任务编号
  await expect(page).toHaveURL(/multicaTasks=1/)
  await expect(page).toHaveURL(/conversation=c-today/)
  await expect(page).not.toHaveURL(/multicaIssue=/)
  // 六列顺序固定，每列只请求一次且定位到当前生效 profile
  await expect(dialog.locator('[data-multica-task-column] h3')).toHaveText(COLUMN_HEADINGS)
  await expect(dialog.getByText('当前配置', { exact: true })).toHaveCount(0)
  await expect(dialog.getByText('客户支持', { exact: true })).toHaveCount(0)
  await expect(dialog.getByText('My Workspace', { exact: true })).toHaveCount(0)
  await expect(dialog.locator('[data-multica-tasks-refresh]')).toHaveAccessibleName('刷新')
  expect(api.profilesCalls).toHaveLength(1)
  expect(api.listCalls().map(call => [call.params.get('status'), call.params.get('offset'), call.params.get('limit')].join(':')).sort()).toEqual(
    ['backlog:0:25', 'blocked:0:25', 'done:0:25', 'in_progress:0:25', 'in_review:0:25', 'todo:0:25'],
  )
  api.expectScoped('mp-custom-1', '3')
  // 卡片：编号、标题、优先级徽章、负责人、项目、逾期截止日；未分配/无项目的卡片不显示对应字段
  const card = dialog.locator(`[data-multica-task-card="${ISSUE.todo1}"]`)
  await expect(card).toContainText('TEAM-AAAA')
  await expect(card).toContainText('登录偶发超时')
  await expect(card).toContainText('紧急')
  await expect(card).toContainText('张三')
  await expect(card).toContainText('平台组')
  await expect(card).toContainText('逾期 2000-01-01')
  const bare = dialog.locator(`[data-multica-task-card="${ISSUE.todo2}"]`)
  await expect(bare).toContainText('未指派任务')
  await expect(bare).not.toContainText('张三')
  await expect(bare).not.toContainText('已分配')
  await expect(bare).not.toContainText('名称未知的项目')
  // 每列独立计数；空列为空态
  await expect(taskColumn(dialog, 'todo').locator('[data-multica-task-count]')).toHaveText('共 2')
  for (const status of ['backlog', 'in_progress', 'in_review', 'blocked', 'done']) {
    await expect(taskColumn(dialog, status).locator('[data-multica-task-count]')).toHaveText('共 0')
    await expect(taskColumn(dialog, status)).toContainText('暂无任务')
  }

  // 关闭：Esc 关弹窗、地址栏整组清除、其余参数保留、焦点回到入口、草稿原样
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page).not.toHaveURL(/multica/)
  await expect(page).toHaveURL(/conversation=c-today/)
  await expect(composer).toHaveValue('未发送的草稿')
  await expect(page.getByRole('button', { name: '任务中心', exact: true })).toBeFocused()
  expect(api.writes).toEqual([])
})

test('任务中心：列内分页与计数独立，翻页重复/错位/不完整如实提示，单列失败可重试且不牵连其它列', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockMulticaTasks(page, {
    profiles: () => [multicaCustomProfileFixture({ is_active: true, revision: 3 })],
    list: (status, offset, call) => {
      if (status === 'todo') {
        return offset === 0
          ? { items: [taskCardFixture(ISSUE.todo1), taskCardFixture(ISSUE.todo2)], total: 4, next_offset: 2 }
          // 第二页：todo2 重复出现、总数由 4 变 5（上游列表在翻页期间位移），游标耗尽
          : { items: [taskCardFixture(ISSUE.todo2), taskCardFixture(ISSUE.todo3)], total: 5, next_offset: null }
      }
      if (status === 'done') {
        return call === 1
          ? { status: 502, code: 'MULTICA_TASK_UPSTREAM_ERROR', message: 'upstream timeout' }
          : { items: [taskCardFixture(ISSUE.done1, { status: 'done' })], total: 1, next_offset: null }
      }
      return { items: [], total: 0, next_offset: null }
    },
  })
  await page.goto('/#/super-assistant')
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  const dialog = tasksDialog(page)
  const todo = taskColumn(dialog, 'todo')
  const done = taskColumn(dialog, 'done')
  const offsets = (status: string) => api.listCalls().filter(call => call.params.get('status') === status).map(call => call.params.get('offset'))

  // 待办：首页 2 / 4，提供加载更多；已完成：首屏失败只在本列报错，其它列照常
  await expect(todo.locator('[data-multica-task-count]')).toHaveText('共 4')
  await expect(todo).toContainText('已加载 2 / 4')
  await expect(todo.getByRole('button', { name: '加载更多' })).toBeVisible()
  await expect(done.getByRole('alert')).toContainText('Multica 服务暂时不可用或返回异常。')
  await expect(done.getByRole('alert')).toContainText('upstream timeout')
  await expect(done.locator('[data-multica-task-count]')).toHaveText('—')
  for (const status of ['backlog', 'in_progress', 'in_review', 'blocked']) await expect(taskColumn(dialog, status).getByRole('alert')).toHaveCount(0)

  await todo.getByRole('button', { name: '加载更多' }).click()
  await expect(todo.locator('[data-multica-task-card]')).toHaveCount(3)
  await expect(todo).toContainText('已合并 1 条重复任务')
  await expect(todo.locator('[data-multica-task-count]')).toHaveText('共 5')
  // 游标耗尽仍少于总数：明确写未加载全部，不呈现为完整列表
  await expect(todo).toContainText('已加载 3 / 5，未能加载全部')
  await expect(todo.getByRole('button', { name: '加载更多' })).toHaveCount(0)
  await expect(todo.getByRole('button', { name: '刷新' })).toBeVisible()
  expect(offsets('todo')).toEqual(['0', '2'])

  // 已完成列重试：只有该列重新请求
  await done.getByRole('button', { name: '重试' }).click()
  await expect(done.locator('[data-multica-task-card]')).toHaveCount(1)
  await expect(done.locator('[data-multica-task-count]')).toHaveText('共 1')
  await expect(done.getByRole('alert')).toHaveCount(0)
  expect(offsets('done')).toEqual(['0', '0'])
  expect(offsets('backlog')).toEqual(['0'])
  api.expectScoped('mp-custom-1', '3')

  // 顶栏刷新：重新确认配置后各列回到首页重读（已加载的后续页作废）
  await dialog.locator('[data-multica-tasks-refresh]').click()
  await expect.poll(() => api.listCalls().length).toBe(14)
  expect(offsets('todo')).toEqual(['0', '2', '0'])
  await expect(todo.locator('[data-multica-task-card]')).toHaveCount(2)
  await expect(todo.locator('[data-multica-task-count]')).toHaveText('共 4')
  expect(offsets('done')).toEqual(['0', '0', '0'])
  expect(offsets('in_review')).toEqual(['0', '0'])
  expect(api.profilesCalls).toHaveLength(2)
  expect(api.writes).toEqual([])
})

test('任务中心：详情在弹窗内铺满——安全 Markdown、子任务、评论加载更早、属性、Multica 入口；返回看板保留分页与焦点', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const DESCRIPTION = [
    '## 背景',
    '登录偶发 **超时**，见 [工单](https://tracker.example.com/t/1)。',
    '',
    '| 项 | 值 |', '| --- | --- |', '| 复现率 | 30% |',
    '',
    '<img src="https://evil.example.test/pixel.png" onerror="window.__multicaRawHtml = true">',
    '<script>window.__multicaRawScript = true</script>',
    '<video src="https://evil.example.test/v.mp4"></video>',
    '<iframe src="https://evil.example.test/x"></iframe>',
    '',
    '![示意图](https://img.example.test/diagram.png)',
    '',
    '```js',
    'const retry = 3',
    '```',
  ].join('\n')
  const api = await mockMulticaTasks(page, {
    profiles: () => [multicaCustomProfileFixture({ is_active: true, revision: 3 })],
    list: status => status === 'todo'
      ? { items: [taskCardFixture(ISSUE.todo1, { title: '登录偶发超时', priority: 'high' })], total: 1, next_offset: null }
      : { items: [], total: 0, next_offset: null },
    detail: issueId => {
      if (issueId === ISSUE.todo1) {
        return {
          ...taskCardFixture(ISSUE.todo1, { title: '登录偶发超时', priority: 'high' }),
          description: DESCRIPTION,
          children: [taskCardFixture(ISSUE.child1, { status: 'done', priority: 'low', title: '补充日志' })],
          web_url: null, assignee_type: 'member', project_id: 'p-1', start_date: '2026-11-01',
          created_at: '2026-11-10T02:00:00Z', labels: ['登录', 'P1'], parent_issue_id: ISSUE.missing, last_activity_at: null,
        }
      }
      if (issueId === ISSUE.child1) {
        return { ...taskCardFixture(ISSUE.child1, { status: 'done', priority: 'low', title: '补充日志' }), description: '子任务详情正文', children: [], web_url: null, labels: [] }
      }
      return { status: 404, code: 'MULTICA_TASK_NOT_FOUND', message: 'issue not found' }
    },
    // 最新一页按上游习惯「最新在前」返回，更早一页在后：界面按时间正序呈现，不照搬页内顺序
    comments: (_issueId, before) => before
      ? { items: [taskCommentFixture('c1', '最早的评论', '2026-11-20T01:00:00Z')], next_before: null, next_before_id: null, truncated: true }
      : { items: [taskCommentFixture('c3', '第三条', '2026-11-20T03:00:00Z'), taskCommentFixture('c2', '第二条 **评论**', '2026-11-20T02:00:00Z')], next_before: '2026-11-20T02:00:00Z', next_before_id: 'c2', truncated: false },
  })
  // 详情里的原始 HTML 与图片不得触发任何外部请求
  const external: string[] = []
  page.on('request', request => { if (/^https:\/\/(evil|img)\.example\.test\//.test(request.url())) external.push(request.url()) })

  await page.goto('/#/super-assistant')
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  const dialog = tasksDialog(page)
  const card = dialog.locator(`[data-multica-task-card="${ISSUE.todo1}"]`)
  await card.click()
  // 位置写入地址栏：任务编号 + 打开时的 profile 与版本
  await expect(page).toHaveURL(new RegExp(`multicaTasks=1&multicaIssue=${ISSUE.todo1}&multicaTaskProfile=mp-custom-1&multicaTaskRevision=3$`))

  const detail = page.getByTestId('multica-task-detail')
  await expect(detail.locator('[data-multica-task-title]')).toHaveText('登录偶发超时')
  await expect(page.getByTestId('multica-task-detail-scroll')).toBeFocused()
  // 描述：同域 Markdown 排版，但原始 HTML 全部不进 DOM、图片不抓取（文字占位）
  const description = detail.getByRole('region', { name: '描述' })
  await expect(description.getByRole('heading', { name: '背景' })).toBeVisible()
  await expect(description.locator('strong')).toHaveText('超时')
  await expect(description.getByRole('link', { name: '工单' })).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(description.getByRole('link', { name: '工单' })).toHaveAttribute('target', '_blank')
  await expect(description.locator('table')).toContainText('复现率')
  await expect(description.locator('pre')).toContainText('const retry = 3')
  await expect(description.locator('img, video, audio, iframe, script, object, embed')).toHaveCount(0)
  await expect(description).toContainText('图片未加载：示意图')
  expect(await page.evaluate(() => [Reflect.get(window, '__multicaRawHtml'), Reflect.get(window, '__multicaRawScript')])).toEqual([undefined, undefined])
  // 子任务：编号、标题、状态、优先级
  const children = detail.getByRole('region', { name: /^子任务/ })
  await expect(children.locator(`[data-multica-task-child="${ISSUE.child1}"]`)).toContainText('TEAM-AAAA')
  await expect(children.locator(`[data-multica-task-child="${ISSUE.child1}"]`)).toContainText('补充日志')
  await expect(children.locator(`[data-multica-task-child="${ISSUE.child1}"]`)).toContainText('已完成')
  await expect(children.locator(`[data-multica-task-child="${ISSUE.child1}"]`)).toContainText('低')
  // 右栏属性：缺失字段如实留空
  const property = (key: string) => detail.locator(`[data-multica-task-property="${key}"]`)
  await expect(property('status')).toHaveText('待办')
  await expect(property('priority')).toHaveText('高')
  await expect(property('assignee')).toHaveText('张三')
  await expect(property('assigneeType')).toHaveText('成员')
  await expect(property('project')).toHaveText('平台组')
  await expect(property('start')).toHaveText('2026-11-01')
  await expect(property('due')).toHaveText('—')
  await expect(property('created')).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  await expect(property('labels')).toHaveText('登录P1')
  await expect(property('id')).toHaveText(ISSUE.todo1)
  // 「在 Multica 打开」：未提供直达地址时回退到生效 profile 显式配置的工作台地址，新标签隔离打开
  const open = detail.getByRole('link', { name: /在 Multica 打开/ })
  await expect(open).toHaveAttribute('href', 'http://127.0.0.1:18100')
  await expect(open).toHaveAttribute('target', '_blank')
  await expect(open).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(open).toHaveAttribute('data-multica-open-target', 'workspace')
  // 评论：首页为最新一段，「加载更早评论」把更早的页接在前面；上游截断如实说明
  const comments = detail.getByRole('region', { name: /^评论/ })
  await expect(comments.locator('[data-multica-task-comment]')).toHaveText([/第二条/, /第三条/])
  await expect(comments.locator('strong')).toHaveText('评论')
  await expect(comments.getByRole('button', { name: '加载更早评论' })).toBeVisible()
  await comments.getByRole('button', { name: '加载更早评论' }).click()
  await expect(comments.locator('[data-multica-task-comment]')).toHaveCount(3)
  expect(await comments.locator('[data-multica-task-comment]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-multica-task-comment')))).toEqual(['c1', 'c2', 'c3'])
  await expect(comments).toContainText('部分更早的评论未提供。')
  expect(api.commentsCalls().map(call => [call.params.get('before'), call.params.get('before_id')])).toEqual([[null, null], ['2026-11-20T02:00:00Z', 'c2']])
  expect(api.commentsCalls().every(call => call.path.endsWith(`/tasks/${ISSUE.todo1}/comments`))).toBe(true)
  // 看板仍挂载但不可见；Esc 先回到看板：地址栏去掉任务定位，焦点回到打开它的卡片
  await expect(page.getByTestId('multica-tasks-board')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('multica-task-detail')).toHaveCount(0)
  await expect(page.getByTestId('multica-tasks-board')).toBeVisible()
  await expect(page).toHaveURL(/multicaTasks=1/)
  await expect(page).not.toHaveURL(/multicaIssue=/)
  await expect(card).toBeFocused()

  // 子任务在同一弹窗内切换详情（位置随之改写）
  await card.click()
  await expect(detail.locator('[data-multica-task-title]')).toHaveText('登录偶发超时')
  await detail.locator(`[data-multica-task-child="${ISSUE.child1}"]`).click()
  await expect(page).toHaveURL(new RegExp(`multicaIssue=${ISSUE.child1}&multicaTaskProfile=mp-custom-1&multicaTaskRevision=3`))
  await expect(detail).toContainText('子任务详情正文')
  await detail.getByRole('button', { name: '返回看板' }).click()
  await expect(page.getByTestId('multica-task-detail')).toHaveCount(0)
  await expect(card).toBeFocused()

  // 父任务链接：目标不可见/不存在时如实提示并可返回，不白屏
  await card.click()
  await detail.locator('[data-multica-task-parent]').click()
  await expect(page).toHaveURL(new RegExp(`multicaIssue=${ISSUE.missing}`))
  await expect(detail.getByRole('alert')).toContainText('任务不存在，或当前配置无权查看。')
  await expect(detail.getByRole('alert')).toContainText('issue not found')
  await detail.getByRole('button', { name: '返回看板' }).first().click()
  await expect(page.getByTestId('multica-task-detail')).toHaveCount(0)
  await expect(card).toBeFocused()
  expect(external).toEqual([])
  expect(api.detailCalls().map(call => call.path.split('/').pop())).toEqual([ISSUE.todo1, ISSUE.todo1, ISSUE.child1, ISSUE.todo1, ISSUE.missing])
  api.expectScoped('mp-custom-1', '3')
  expect(api.writes).toEqual([])
})

test('任务中心：详情深链刷新停留原位；配置或版本变化后的旧链接、仅 UUID 链接回到看板并提示，不发详情请求', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const directUrl = 'https://multica.example.com:8446/w/ws/issues/TEAM-AAAA'
  const api = await mockMulticaTasks(page, {
    profiles: () => [multicaCustomProfileFixture({ is_active: true, revision: 3 })],
    detail: issueId => ({ ...taskCardFixture(issueId), description: `深链详情 ${issueId.slice(0, 4)}`, children: [], web_url: directUrl, labels: [] }),
  })
  // 直接进入：详情打开，直达地址通过校验后优先于工作台地址
  await page.goto(`/#/super-assistant?conversation=c-today&multicaTasks=1&multicaIssue=${ISSUE.todo1}&multicaTaskProfile=mp-custom-1&multicaTaskRevision=3`)
  const detail = page.getByTestId('multica-task-detail')
  await expect(detail).toContainText('深链详情 aaaa')
  const open = detail.getByRole('link', { name: /在 Multica 打开/ })
  await expect(open).toHaveAttribute('href', directUrl)
  await expect(open).toHaveAttribute('data-multica-open-target', 'issue')
  await expect(open).toHaveAttribute('rel', 'noopener noreferrer')
  expect(api.detailCalls()).toHaveLength(1)
  // 刷新：仍停在详情，其余参数保留
  await page.reload()
  await expect(detail).toContainText('深链详情 aaaa')
  await expect(page).toHaveURL(/conversation=c-today/)
  await expect(page).toHaveURL(new RegExp(`multicaIssue=${ISSUE.todo1}`))
  expect(api.detailCalls()).toHaveLength(2)

  // 旧链接：版本已变化 / 已切换 profile / 只带 UUID / 编号非法 → 都回到看板、不请求详情、地址栏清掉任务定位
  const staleCases: Array<[string, RegExp]> = [
    [`multicaTasks=1&multicaIssue=${ISSUE.todo1}&multicaTaskProfile=mp-custom-1&multicaTaskRevision=2`, /链接指向的 Multica 配置已被修改/],
    [`multicaTasks=1&multicaIssue=${ISSUE.todo1}&multicaTaskProfile=mp-other&multicaTaskRevision=3`, /已不是当前生效配置/],
    [`multicaTasks=1&multicaIssue=${ISSUE.todo1}`, /缺少任务所属的 Multica 配置/],
    [`multicaTasks=1&multicaIssue=${ISSUE.todo1}&multicaTaskProfile=mp-custom-1`, /缺少任务所属的 Multica 配置/],
    ['multicaTasks=1&multicaIssue=not-a-uuid&multicaTaskProfile=mp-custom-1&multicaTaskRevision=3', /任务编号无效/],
  ]
  for (const [search, notice] of staleCases) {
    await page.evaluate(params => { window.location.hash = `#/super-assistant?${params}` }, `conversation=c-today&${search}`)
    await expect(page.getByTestId('multica-tasks-stale-notice')).toContainText(notice)
    await expect(page.getByTestId('multica-task-detail')).toHaveCount(0)
    await expect(page.getByTestId('multica-tasks-board')).toBeVisible()
    await expect(page).toHaveURL(/multicaTasks=1/)
    await expect(page).not.toHaveURL(/multicaIssue=/)
    await expect(page).not.toHaveURL(/multicaTaskProfile=/)
  }
  expect(api.detailCalls()).toHaveLength(2)
  await page.getByTestId('multica-tasks-stale-notice').getByRole('button', { name: '关闭提示' }).click()
  await expect(page.getByTestId('multica-tasks-stale-notice')).toHaveCount(0)
  // 只认 multicaTasks=1
  await page.evaluate(() => { window.location.hash = '#/super-assistant?multicaTasks=0' })
  await expect(tasksDialog(page)).toHaveCount(0)
})

test('任务中心：目录加载失败、未启用配置、无权限（403）如实呈现且不发起任务请求；「去配置」同页切到能力拓展不叠层', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const state = { profiles: [] as Array<Record<string, unknown>>, profilesFail: true, forbidden: false }
  const api = await mockMulticaTasks(page, {
    profiles: () => state.profiles,
    profilesFailure: () => state.profilesFail,
    list: () => state.forbidden
      ? { status: 403, code: 'MULTICA_TASKS_FORBIDDEN', message: 'only owner' }
      : { items: [], total: 0, next_offset: null },
  })
  // 目录读取失败：可重试，不把「读不到配置」显示成「没有任务」
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  await expect(dialog.getByRole('alert')).toContainText('服务暂时不可用。')
  await expect(dialog.getByRole('alert')).toContainText('multica 配置目录暂时不可用')
  expect(api.listCalls()).toEqual([])
  // 没有生效配置：说明去向，不请求任务
  state.profilesFail = false
  state.profiles = [multicaDefaultProfileFixture({ is_active: false }), multicaCustomProfileFixture({ is_active: false })]
  await dialog.getByRole('button', { name: '重试' }).click()
  await expect(page.getByTestId('multica-tasks-unconfigured')).toContainText('尚未启用 Multica 配置')
  expect(api.listCalls()).toEqual([])
  // 「去配置」：任务中心先让位，能力拓展同页接棒
  await dialog.getByRole('button', { name: '去配置' }).click()
  await expect(page.getByRole('dialog', { name: '能力拓展', exact: true })).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect(page).not.toHaveURL(/multicaTasks=/)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // 管理员被拒：如实说明仅所有者可查看，不提供「去配置」误导
  state.profiles = [multicaDefaultProfileFixture({ is_active: true, revision: 2 })]
  state.forbidden = true
  await page.evaluate(() => { window.location.hash = '#/super-assistant?multicaTasks=1' })
  const forbidden = page.getByTestId('multica-tasks-scope-problem')
  await expect(forbidden).toHaveAttribute('data-scope-problem', 'forbidden')
  await expect(forbidden.getByRole('alert')).toContainText('没有权限查看当前配置的任务。')
  await expect(forbidden).toContainText('only owner')
  await expect(forbidden.getByRole('button', { name: '去配置' })).toHaveCount(0)
  await expect(dialog.locator('[data-multica-task-column]')).toHaveCount(0)
  expect(api.listCalls().map(call => call.params.get('status')).sort()).toEqual(['backlog', 'blocked', 'done', 'in_progress', 'in_review', 'todo'])
  api.expectScoped('mp-default', '2')
  expect(api.writes).toEqual([])
})

test('任务中心：非管理员在平台默认配置下被拒时指向自己的配置；重试先复核配置，已切换则按新配置读取且不残留旧报错', async ({ page }) => {
  await seedAuth(page, 'editor', ['super_assistant'])
  await mockApis(page)
  const state = { active: 'mp-default', forbidden: true }
  const api = await mockMulticaTasks(page, {
    profiles: () => [
      multicaDefaultProfileFixture({ is_active: state.active === 'mp-default', revision: 2 }),
      multicaCustomProfileFixture({ id: 'mp-custom-2', name: '我的配置', is_active: state.active === 'mp-custom-2', revision: 5 }),
    ],
    // 每列首次请求被拒（403）；之后放行
    list: (_status, _offset, call) => state.forbidden && call === 1
      ? { status: 403, code: 'MULTICA_TASKS_FORBIDDEN' }
      : { items: [taskCardFixture(ISSUE.todo1)], total: 1, next_offset: null },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const forbidden = page.getByTestId('multica-tasks-scope-problem')
  await expect(forbidden).toContainText('平台默认配置的任务仅管理员可查看。')
  await expect(forbidden.getByRole('button', { name: '去配置' })).toBeVisible()
  await expect(forbidden.getByRole('button', { name: '重试' })).toBeVisible()
  // 只陈述事实：不写操作步骤，也不显示上游 403 的代码串
  await expect(forbidden).not.toContainText('切换到')
  await expect(forbidden).not.toContainText('MULTICA_TASKS_FORBIDDEN')
  const deniedRound = api.listCalls().length
  expect(deniedRound).toBe(6)
  for (const call of api.listCalls()) expect(call.params.get('profile_id')).toBe('mp-default')
  // 被拒期间在别处切到自己的配置：重试先复核配置，不残留旧配置的「无权限」，也不对旧配置重试
  state.active = 'mp-custom-2'
  await forbidden.getByRole('button', { name: '重试' }).click()
  await expect(forbidden).toHaveCount(0)
  const dialog = tasksDialog(page)
  await expect(taskColumn(dialog, 'todo').locator('[data-multica-task-card]')).toHaveCount(1)
  const retried = api.listCalls().slice(deniedRound)
  expect(retried.map(call => call.params.get('status')).sort()).toEqual(['backlog', 'blocked', 'done', 'in_progress', 'in_review', 'todo'])
  for (const call of retried) {
    expect(call.params.get('profile_id')).toBe('mp-custom-2')
    expect(call.params.get('revision')).toBe('5')
  }
  expect(api.writes).toEqual([])
})

test('任务中心：429 限流留在列内且只重试本列；409 配置已变化可重新加载，详情与各列回到首页按当前配置重读', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockMulticaTasks(page, {
    profiles: () => [multicaCustomProfileFixture({ is_active: true, revision: 3 })],
    list: (_status, offset, call) => call === 1 && offset === 0
      ? { status: 429, code: 'MULTICA_TASK_RATE_LIMIT', message: 'rate limited' }
      : { items: [taskCardFixture(ISSUE.todo1)], total: 1, next_offset: null },
    detail: (_issueId, call) => call === 1
      ? { status: 409, code: 'MULTICA_TASK_SOURCE_CHANGED', message: 'revision mismatch' }
      : { ...taskCardFixture(ISSUE.todo1), description: '重新加载后的详情', children: [], web_url: null, labels: [] },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  // 限流不是数据源整体不可读：留在列内提示，可重试；4xx 不自动重试
  const inReview = taskColumn(dialog, 'in_review')
  await expect(inReview.getByRole('alert')).toContainText('请求过于频繁，已被限流，请稍后再试。')
  await expect(inReview.getByRole('alert')).toContainText('rate limited')
  await expect(inReview.getByRole('button', { name: '重试' })).toBeVisible()
  await expect(page.getByTestId('multica-tasks-scope-problem')).toHaveCount(0)
  const callsFor = (status: string) => api.listCalls().filter(call => call.params.get('status') === status).length
  expect(callsFor('in_review')).toBe(1)
  // 列内重试只重发本列
  await inReview.getByRole('button', { name: '重试' }).click()
  await expect(inReview.locator('[data-multica-task-card]')).toHaveCount(1)
  await expect(inReview.getByRole('alert')).toHaveCount(0)
  expect(callsFor('in_review')).toBe(2)
  expect(callsFor('backlog')).toBe(1)
  // 地址栏改走详情深链：配置已变化（409）留在详情内处理
  await page.evaluate(issue => {
    window.location.hash = `#/super-assistant?multicaTasks=1&multicaIssue=${issue}&multicaTaskProfile=mp-custom-1&multicaTaskRevision=3`
  }, ISSUE.todo1)
  const detail = page.getByTestId('multica-task-detail')
  await expect(detail.getByRole('alert')).toContainText('Multica 配置已变化，当前结果可能已过期。')
  await expect(detail.getByRole('alert')).toContainText('revision mismatch')
  await expect(detail.getByRole('button', { name: '重新加载' })).toBeVisible()
  expect(api.detailCalls()).toHaveLength(1)
  // 重新加载：先复核配置，再让详情与各列都回到首页重读
  await detail.getByRole('button', { name: '重新加载' }).click()
  await expect(detail).toContainText('重新加载后的详情')
  expect(api.detailCalls()).toHaveLength(2)
  expect(api.profilesCalls).toHaveLength(2)
  expect(callsFor('in_review')).toBe(3)
  expect(callsFor('backlog')).toBe(2)
  api.expectScoped('mp-custom-1', '3')
  expect(api.writes).toEqual([])
})

test('任务中心：规则路由脏草稿下改走任务中心深链须确认；任务中心与规则路由/决策事项互斥不叠层', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const autoloop = await mockAutoLoop(page, {})
  await mockMulticaTasks(page)
  await page.goto('/#/super-assistant?ruleRouting=1&ruleRoutingTab=rules')
  const routing = page.getByRole('dialog', { name: '规则路由', exact: true })
  const tasks = tasksDialog(page)
  await routing.getByRole('button', { name: '新建规则', exact: true }).click()
  const nameInput = routing.getByRole('textbox', { name: '规则名称', exact: true })
  await nameInput.fill('未保存的规则草稿')
  // 站内改写地址栏请求打开任务中心：不得绕过草稿确认
  const goTasks = () => page.evaluate(() => { window.location.hash = '#/super-assistant?multicaTasks=1' })
  const guard = page.getByRole('dialog', { name: '放弃未保存的规则草稿？' })
  await goTasks()
  await expect(guard).toBeVisible()
  await guard.getByRole('button', { name: '继续编辑', exact: true }).click()
  await expect(guard).toHaveCount(0)
  // 地址栏还原为规则路由位置，任务中心参数不残留
  await expect(page).toHaveURL(/ruleRouting=1/)
  await expect(page).not.toHaveURL(/multicaTasks=/)
  await expect(routing).toBeVisible()
  await expect(tasks).toHaveCount(0)
  await expect(nameInput).toHaveValue('未保存的规则草稿')
  // 「放弃草稿」才让位：规则路由关闭，任务中心成为唯一弹层
  await goTasks()
  await expect(guard).toBeVisible()
  await guard.getByRole('button', { name: '放弃草稿', exact: true }).click()
  await expect(tasks).toBeVisible()
  await expect(routing).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect(page).toHaveURL(/multicaTasks=1/)
  await expect(page).not.toHaveURL(/ruleRouting=/)
  // 任务中心没有草稿：改走决策事项/规则路由深链时直接让位
  await page.evaluate(() => { window.location.hash = '#/super-assistant?decisions=1' })
  await expect(tasks).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: '决策事项', exact: true })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect(page).not.toHaveURL(/multicaTasks=/)
  await page.evaluate(() => { window.location.hash = '#/super-assistant?multicaTasks=1' })
  await expect(tasks).toBeVisible()
  await expect(page.getByRole('dialog', { name: '决策事项', exact: true })).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(1)
  // 两者并存的手工链接：规则路由优先，任务中心不叠层；关闭规则路由后参数不残留
  await page.evaluate(() => { window.location.hash = '#/super-assistant?ruleRouting=1&multicaTasks=1' })
  await expect(routing).toBeVisible()
  await expect(tasks).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).not.toHaveURL(/multicaTasks=/)
  expect(autoloop.ruleCreates).toHaveLength(0)
})

for (const role of ['editor', 'viewer', 'custom'] as const) {
  test(`任务中心：${role} 无 super_assistant 授权时拒绝深链、不显示入口且不请求任务中心接口`, async ({ page }) => {
    await seedAuth(page, role, ['overview'])
    await mockApis(page)
    const api = await mockMulticaTasks(page)
    const requested: string[] = []
    page.on('request', request => { if (request.url().includes('/super-assistant/multica/')) requested.push(request.url()) })
    await page.goto('/#/super-assistant?multicaTasks=1')
    await expect(page.getByRole('heading', { name: '当前页面无法访问', exact: true })).toBeVisible()
    expect(requested).toEqual([])
    expect(api.calls).toEqual([])
    expect(api.profilesCalls).toEqual([])
  })
}

test('任务中心（窄屏 390px）：抽屉入口全屏打开，看板横向滚动，详情单列可返回，关闭回焦顶栏导航', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockMulticaTasks(page, {
    list: status => ['todo', 'done'].includes(status)
      ? { items: [taskCardFixture(status === 'todo' ? ISSUE.todo1 : ISSUE.done1, { status })], total: 1, next_offset: null }
      : { items: [], total: 0, next_offset: null },
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/#/super-assistant')
  await page.getByRole('button', { name: '打开工作台导航', exact: true }).click()
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  const dialog = tasksDialog(page)
  await expect(dialog).toBeVisible()
  await expect(page.getByRole('button', { name: '关闭工作台导航' })).toHaveCount(0)
  // 入场动效（缩放）期间盒模型未稳定：轮询到全屏铺满为止
  await expect.poll(async () => { const box = await dialog.boundingBox(); return box ? [box.x, box.width] : null }).toEqual([expect.closeTo(0, 0), expect.closeTo(390, 0)])
  // 六列仍按固定顺序渲染在同一横向滚动容器内，末列初始在视口外
  const scroller = page.getByTestId('multica-tasks-scroller')
  await expect(dialog.locator('[data-multica-task-column] h3')).toHaveText(COLUMN_HEADINGS)
  expect(await scroller.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true)
  const doneColumn = taskColumn(dialog, 'done')
  expect(await doneColumn.evaluate(element => element.getBoundingClientRect().left >= window.innerWidth)).toBe(true)
  // 键盘：看板区域可聚焦，Tab 进入卡片
  await scroller.focus()
  await page.keyboard.press('Tab')
  await expect(dialog.locator(`[data-multica-task-card="${ISSUE.todo1}"]`)).toBeFocused()
  // 末列卡片聚焦时自动滚入视口
  await dialog.locator(`[data-multica-task-card="${ISSUE.done1}"]`).focus()
  await expect.poll(() => scroller.evaluate(element => element.scrollLeft)).toBeGreaterThan(0)
  // 详情单列：返回看板按钮可达，Esc 分层回看板，再 Esc 关闭
  await dialog.locator(`[data-multica-task-card="${ISSUE.todo1}"]`).click()
  const detail = page.getByTestId('multica-task-detail')
  await expect(detail.locator('[data-multica-task-title]')).toBeVisible()
  await expect(detail.getByRole('button', { name: '返回看板' })).toBeVisible()
  const main = detail.locator('[data-multica-task-property="status"]').locator('xpath=ancestor::aside[1]')
  const body = detail.getByRole('region', { name: '描述' })
  expect(await body.evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThanOrEqual(await main.evaluate(element => element.getBoundingClientRect().bottom))
  await page.keyboard.press('Escape')
  await expect(detail).toHaveCount(0)
  await expect(page.getByTestId('multica-tasks-board')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page).not.toHaveURL(/multicaTasks=/)
  // 入口位于已收起的抽屉：焦点改落顶栏导航按钮
  await expect(page.getByRole('button', { name: '打开工作台导航', exact: true })).toBeFocused()
})

test('任务中心：能力拓展激活其它配置后重新打开，按新生效配置重新取数，不复用切换前的缓存', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page, {
    multicaConfig: multicaEnabledFixture,
    multicaProfiles: [
      multicaDefaultProfileFixture({ is_active: false, revision: 2 }),
      multicaCustomProfileFixture({ is_active: true }),
    ],
  })
  const api = await mockMulticaTasks(page)
  const openTasks = async () => {
    await page.getByRole('button', { name: '任务中心', exact: true }).click()
    await expect(tasksDialog(page)).toBeVisible()
    await expect(taskColumn(tasksDialog(page), 'todo').locator('[data-multica-task-count]')).toHaveText('共 0')
  }
  await page.goto('/#/super-assistant')
  await openTasks()
  expect(api.listCalls()).toHaveLength(6)
  api.expectScoped('mp-custom-1', '1')
  await page.keyboard.press('Escape')
  await expect(tasksDialog(page)).toHaveCount(0)
  // 同页在能力拓展里切回平台默认（POST /profiles/{default}/activate）
  const menu = await openChatActionsMenu(page)
  await menu.locator('[data-ctx-item="integrations"]').click()
  const integrations = page.getByRole('dialog', { name: '能力拓展', exact: true })
  await integrations.getByTestId('multica-profile-deactivate').click()
  await expect.poll(() => mocks.multicaProfileActivates).toEqual(['mp-default'])
  // 等能力拓展自己那次目录重读落地（否则它的 profiles 请求会晚于下面的计数快照，看起来像任务中心多发了一次）
  await expect(integrations.getByTestId('multica-default-card')).toContainText('当前使用')
  await page.keyboard.press('Escape')
  await expect(integrations).toHaveCount(0)
  // 重新打开：重新读取目录（能力拓展自身的目录请求不计），全部列按新生效 profile 与版本重新请求
  const profilesBefore = api.profilesCalls.length
  await openTasks()
  expect(api.profilesCalls).toHaveLength(profilesBefore + 1)
  expect(api.listCalls()).toHaveLength(12)
  for (const call of api.listCalls().slice(6)) {
    expect(call.params.get('profile_id')).toBe('mp-default')
    // 后端要求 revision ≥ 1：平台默认行按真实形状给版本号
    expect(call.params.get('revision')).toBe('2')
  }
  await expect(tasksDialog(page).getByText('当前配置', { exact: true })).toHaveCount(0)
  expect(api.writes).toEqual([])
})

test('任务中心：打开期间聊天流式回复照常完成，关闭后回复可见', async ({ page }) => {
  await seedAuth(page)
  const mocks = await mockApis(page, { chatDelayMs: 1200 })
  await mockMulticaTasks(page)
  await page.goto('/#/super-assistant?conversation=c-today')
  await page.getByRole('textbox', { name: '向超级助手发送消息' }).fill('你好')
  await page.getByRole('button', { name: '发送消息' }).click()
  await expect(page.getByRole('button', { name: '停止生成' })).toBeVisible()
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  const dialog = tasksDialog(page)
  await expect(dialog).toBeVisible()
  await expect(taskColumn(dialog, 'todo').locator('[data-multica-task-count]')).toHaveText('共 0')
  // 弹窗打开期间后台会话不被卸载：流式回复在遮罩后完成
  await expect.poll(mocks.isChatDone).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('你好，我是超级助手')).toBeVisible()
})

// ---------- 任务中心：头部动作、全屏与表格视图（服务端分页/筛选/搜索） ----------

test('任务中心：头部动作刷新/全屏/关闭同一行垂直居中且互不遮挡；关闭清理地址栏并回焦入口', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: status => status === 'todo' ? taskPage(taskCardFixture(ISSUE.todo1)) : taskPage(),
  })
  await page.goto('/#/super-assistant')
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  const dialog = tasksDialog(page)
  await expect(taskColumn(dialog, 'todo').locator(`[data-multica-task-card="${ISSUE.todo1}"]`)).toBeVisible()
  const refresh = dialog.locator('[data-multica-tasks-refresh]')
  const fullscreen = dialog.getByRole('button', { name: '全屏', exact: true })
  const close = dialog.getByRole('button', { name: '关闭', exact: true })
  for (const action of [refresh, fullscreen, close]) await expect(action).toBeVisible()
  // 三个动作共处同一动作行（flex + items-center）：刷新的父行也能命中全屏与关闭
  const row = refresh.locator('xpath=..')
  await expect(row.getByRole('button', { name: '全屏', exact: true })).toBeVisible()
  await expect(row.getByRole('button', { name: '关闭', exact: true })).toBeVisible()
  const layout = await refresh.evaluate(element => {
    const row = element.parentElement!
    const center = (node: Element) => {
      const rect = node.getBoundingClientRect()
      return rect.top + rect.height / 2
    }
    const style = getComputedStyle(row)
    return { display: style.display, alignItems: style.alignItems, buttonCenter: center(element), rowCenter: center(row) }
  })
  expect(layout.display).toBe('flex')
  expect(layout.alignItems).toBe('center')
  expect(Math.abs(layout.buttonCenter - layout.rowCenter)).toBeLessThanOrEqual(1)
  // 同一水平线从左到右排列且互不重叠
  const boxes = (await Promise.all([refresh, fullscreen, close].map(action => action.boundingBox())))!
  const centers = boxes.map(box => box!.y + box!.height / 2)
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1)
  expect(boxes[0]!.x).toBeLessThan(boxes[1]!.x)
  expect(boxes[1]!.x).toBeLessThan(boxes[2]!.x)
  expect(boxes[0]!.x + boxes[0]!.width).toBeLessThanOrEqual(boxes[1]!.x + 1)
  expect(boxes[1]!.x + boxes[1]!.width).toBeLessThanOrEqual(boxes[2]!.x + 1)
  // 可见性断言不检测遮挡：逐个命中测试（AGENTS §5）
  for (const action of [refresh, fullscreen, close]) expect(await hitTarget(action)).toBe(true)
  // 关闭：地址栏整组清除、焦点回到入口
  await close.click()
  await expect(dialog).toHaveCount(0)
  await expect(page).not.toHaveURL(/multicaTasks=/)
  await expect(page.getByRole('button', { name: '任务中心', exact: true })).toBeFocused()
})

test('任务中心：全屏铺满视口、退出还原原尺寸；Esc 依次详情 → 列表（仍全屏）→ 普通弹窗 → 关闭', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: status => status === 'todo' ? taskPage(taskCardFixture(ISSUE.todo1)) : taskPage(),
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  const card = dialog.locator(`[data-multica-task-card="${ISSUE.todo1}"]`)
  await expect(card).toBeVisible()
  const viewport = page.viewportSize()!
  // 基准几何在入场动效静止后读取（避免把插值中的位置当成可还原尺寸）
  const normalBox = await stableBoundingBox(dialog)
  expect(normalBox.width).toBeLessThan(viewport.width)
  await dialog.getByRole('button', { name: '全屏', exact: true }).click()
  const exitFullscreen = dialog.getByRole('button', { name: '退出全屏', exact: true })
  await expect(exitFullscreen).toBeVisible()
  await expect.poll(async () => {
    const box = await dialog.boundingBox()
    return box ? [box.x, box.y, box.width, box.height] : null
  }).toEqual([expect.closeTo(0, 1), expect.closeTo(0, 1), expect.closeTo(viewport.width, 1), expect.closeTo(viewport.height, 1)])
  // Esc 分层（自内向外）：详情 → 列表（仍全屏）→ 普通弹窗 → 关闭
  await card.click()
  const detail = page.getByTestId('multica-task-detail')
  await expect(detail.locator('[data-multica-task-title]')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(detail).toHaveCount(0)
  await expect(page.getByTestId('multica-tasks-board')).toBeVisible()
  const stillFullscreen = (await dialog.boundingBox())!
  expect(stillFullscreen.x).toBeCloseTo(0, 0)
  expect(stillFullscreen.width).toBeCloseTo(viewport.width, 0)
  await expect(exitFullscreen).toBeVisible()
  // 列表内再 Esc：先退出全屏回到普通弹窗（深链打开无入口，关闭后不做回焦断言）
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('button', { name: '全屏', exact: true })).toBeVisible()
  await expect(exitFullscreen).toHaveCount(0)
  await expect.poll(async () => (await dialog.boundingBox())?.width ?? null).toBeLessThan(viewport.width)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page).not.toHaveURL(/multicaTasks=/)
  // 重新打开默认非全屏；退出全屏恢复进入前的尺寸
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  await expect(card).toBeVisible()
  expect((await dialog.boundingBox())!.width).toBeLessThan(viewport.width)
  await dialog.getByRole('button', { name: '全屏', exact: true }).click()
  await expect(exitFullscreen).toBeVisible()
  await exitFullscreen.click()
  await expect(dialog.getByRole('button', { name: '全屏', exact: true })).toBeVisible()
  // 退出动效静止后与基准几何一致
  const restored = await stableBoundingBox(dialog)
  expect(Math.abs(restored.x - normalBox.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(restored.width - normalBox.width)).toBeLessThanOrEqual(1)
})

test('任务中心：全屏期间写入在途锁定 Esc——不关弹窗也不丢几何', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  let releaseWrite!: () => void
  const gate = new Promise<void>(resolve => { releaseWrite = resolve })
  let saved: ReturnType<typeof taskCommentFixture> | null = null
  const api = await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: status => status === 'todo' ? taskPage(taskCardFixture(ISSUE.todo1)) : taskPage(),
    comments: () => taskCommentPage(...(saved ? [saved] : [])),
    write: async route => {
      await gate
      saved = taskCommentFixture(taskIssue(90), '全屏期间的评论')
      await json(route, saved, 201)
    },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  await dialog.locator(`[data-multica-task-card="${ISSUE.todo1}"]`).click()
  await dialog.getByRole('button', { name: '全屏', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '退出全屏', exact: true })).toBeVisible()
  const viewport = page.viewportSize()!
  const detail = page.getByTestId('multica-task-detail')
  await detail.getByRole('textbox', { name: '新增评论' }).fill('全屏期间提交')
  await detail.getByRole('button', { name: '发表评论' }).click()
  // 写入确已在途（请求已发出且被服务端闸门挂起）再按 Esc
  await expect.poll(() => api.writeCalls.length).toBe(1)
  // 写入在途：Esc 既不关弹窗也不退全屏，草稿原样保留
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await expect(detail).toBeVisible()
  await expect(detail.getByRole('textbox', { name: '新增评论' })).toHaveValue('全屏期间提交')
  try {
    await expect.poll(async () => {
      const box = await dialog.boundingBox()
      return box ? box.width : null
    }).toBeCloseTo(viewport.width, 0)
  } finally {
    releaseWrite()
  }
  // 写入结束后 Esc 恢复分层：先回列表
  await expect(detail.locator(`[data-multica-task-comment="${taskIssue(90)}"]`)).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(detail).toHaveCount(0)
  await expect(page.getByTestId('multica-tasks-board')).toBeVisible()
})

test('任务中心：看板/表格切换——aria-pressed 互斥、地址栏保持、看板已加载分页与横向滚动保留', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.setViewportSize({ width: 1024, height: 700 })
  await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: (status, offset) => {
      if (status === 'todo') return offset === 0
        ? { items: [taskCardFixture(ISSUE.todo1), taskCardFixture(ISSUE.todo2)], total: 4, next_offset: 2 }
        : { items: [taskCardFixture(ISSUE.todo3, { title: '深水任务', identifier: 'TEAM-DEEP' })], total: 4, next_offset: null }
      return taskPage()
    },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  const todo = taskColumn(dialog, 'todo')
  await expect(todo.locator('[data-multica-task-card]')).toHaveCount(2)
  await todo.getByRole('button', { name: '加载更多' }).click()
  await expect(todo.locator(`[data-multica-task-card="${ISSUE.todo3}"]`)).toBeVisible()
  // 看板横向滚动位置与已合并分页一样属于「已加载状态」，切视图不得重置
  const scroller = page.getByTestId('multica-tasks-scroller')
  await scroller.evaluate(element => { element.scrollLeft = element.scrollWidth })
  await expect.poll(() => scroller.evaluate(element => element.scrollLeft)).toBeGreaterThan(0)
  const boardScrollLeft = await scroller.evaluate(element => element.scrollLeft)

  const boardButton = tasksViewButton(dialog, 'board')
  const tableButton = tasksViewButton(dialog, 'table')
  await expect(boardButton).toHaveAttribute('aria-pressed', 'true')
  await expect(tableButton).toHaveAttribute('aria-pressed', 'false')
  const url = page.url()
  await tableButton.click()
  await expect(tasksTable(page)).toBeVisible()
  await expect(page.getByTestId('multica-tasks-board')).toBeHidden()
  await expect(tableButton).toHaveAttribute('aria-pressed', 'true')
  await expect(boardButton).toHaveAttribute('aria-pressed', 'false')
  // 视图是弹窗内展示态：看板/列表位置的地址栏契约不变，不写任何新参数
  expect(page.url()).toBe(url)
  await boardButton.click()
  await expect(page.getByTestId('multica-tasks-board')).toBeVisible()
  await expect(tasksTable(page)).toBeHidden()
  await expect(todo.locator('[data-multica-task-card]')).toHaveCount(3)
  expect(await scroller.evaluate(element => element.scrollLeft)).toBe(boardScrollLeft)
  expect(page.url()).toBe(url)
})

test('任务中心：表格服务端分页——下一页/上一页按 offset 游标请求、页脚如实；状态筛选枚举齐全并重置回第一页', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: (status, offset) => {
      if (status === 'todo') return taskPage(taskCardFixture(ISSUE.todo1))
      if (status === 'done') return taskPage(taskCardFixture(ISSUE.done1, { status: 'done' }))
      // 表格「全部状态」请求不带 status：两页由原生 next_offset 游标推进
      if (offset === 0) return { items: [taskCardFixture(ISSUE.todo1), taskCardFixture(ISSUE.todo2)], total: 30, next_offset: 25 }
      return { items: [taskCardFixture(ISSUE.todo3, { status: 'done', title: '深水任务', identifier: 'TEAM-DEEP' })], total: 30, next_offset: null }
    },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  await expect(taskColumn(dialog, 'todo').locator('[data-multica-task-card]')).toHaveCount(1)
  await tasksViewButton(dialog, 'table').click()
  const table = tasksTable(page)
  const scroll = page.getByTestId('multica-tasks-table-scroll')
  await expect(scroll).toBeVisible()
  expect(await scroll.evaluate(element => element.getAttribute('aria-label'))).toBe('任务表格')
  await expect(table.locator('[data-multica-task-row]')).toHaveCount(2)
  await expect(taskRow(page, ISSUE.todo1)).toHaveAttribute('data-multica-task-row', ISSUE.todo1)
  const footer = (text: string) => table.getByText(text, { exact: true })
  await expect(footer('共 30 项 · 第 1 页')).toBeVisible()
  const previous = table.getByRole('button', { name: '上一页', exact: true })
  const next = table.getByRole('button', { name: '下一页', exact: true })
  await expect(previous).toBeDisabled()
  await expect(next).toBeEnabled()
  // 服务端分页：下一页携带游标 offset=25，页脚与按钮态如实
  await next.click()
  await expect(table.locator('[data-multica-task-row]')).toHaveCount(1)
  await expect(footer('共 30 项 · 第 2 页')).toBeVisible()
  await expect(previous).toBeEnabled()
  await expect(next).toBeDisabled()
  const tableOffsets = () => api.listCalls().filter(call => call.params.get('status') === null).map(call => call.params.get('offset'))
  expect(tableOffsets()).toEqual(['0', '25'])
  // 回上一页恢复第一页：表格查询 gcTime=0，离开的页已被回收，回看即按游标重新请求
  await previous.click()
  await expect(footer('共 30 项 · 第 1 页')).toBeVisible()
  expect(tableOffsets()).toEqual(['0', '25', '0'])
  // 状态筛选：「全部状态」+ 六列中文枚举；换筛选重置回第一页
  const filter = table.getByRole('combobox', { name: '筛选任务状态' })
  await filter.click()
  for (const name of ['全部状态', ...COLUMN_HEADINGS]) {
    await expect(page.getByRole('option', { name, exact: true })).toBeVisible()
  }
  const option = page.getByRole('option', { name: '已完成', exact: true })
  await expect.poll(() => hitTarget(option)).toBe(true)
  await option.click()
  await expect(footer('共 1 项 · 第 1 页')).toBeVisible()
  await expect(taskRow(page, ISSUE.done1)).toBeVisible()
  const doneOffsets = () => api.listCalls().filter(call => call.params.get('status') === 'done').map(call => call.params.get('offset'))
  expect(doneOffsets()).toEqual(['0', '0'])
  await expect(filter).toContainText('已完成')
  api.expectScoped('mp-custom-1', '3')
})

test('任务中心：表格复核来源失效时移除先前的结果', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  let sourceChanged = false
  await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: status => {
      if (status) return taskPage()
      return sourceChanged
        ? { status: 409, code: 'MULTICA_TASK_SOURCE_CHANGED' }
        : taskPage(taskCardFixture(ISSUE.todo1, { status: 'custom_review', status_name: '等待验收' }))
    },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  await tasksViewButton(dialog, 'table').click()
  const table = tasksTable(page)
  await expect(taskRow(page, ISSUE.todo1)).toBeVisible()
  await expect(table.getByRole('cell', { name: '等待验收', exact: true })).toBeVisible()

  sourceChanged = true
  await dialog.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(table.getByRole('alert')).toContainText('Multica 配置已变化')
  await expect(taskRow(page, ISSUE.todo1)).toHaveCount(0)
  await expect(table.getByRole('status')).not.toContainText('共 1 项')
})

test('任务中心：表格组合筛选与搜索——找到看板首页之外的任务；详情内隐藏视图切换，返回表格保留条件与焦点', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const deepTask = taskCardFixture(ISSUE.todo3, { title: '深水任务', identifier: 'TEAM-DEEP' })
  const api = await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    // 搜索由服务端在分页之前执行：命中深水任务（看板 todo 列第一页看不到它）
    list: (status, offset, _call, q) => {
      if (q) return { items: [deepTask], total: 1, next_offset: null }
      if (status === 'todo') return offset === 0
        ? { items: [taskCardFixture(ISSUE.todo1), taskCardFixture(ISSUE.todo2)], total: 4, next_offset: 2 }
        : { items: [deepTask], total: 4, next_offset: null }
      if (!status) return { items: [taskCardFixture(ISSUE.todo1), taskCardFixture(ISSUE.todo2)], total: 4, next_offset: 2 }
      return taskPage()
    },
    execution: () => ({ items: [{ issue_id: ISSUE.todo3, status: 'queued' }], complete: true }),
    detail: issueId => ({ ...taskCardFixture(issueId, issueId === ISSUE.todo3 ? { title: '深水任务', identifier: 'TEAM-DEEP' } : {}), description: '深水任务详情正文', children: [], web_url: null, labels: [] }),
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  await expect(taskColumn(dialog, 'todo').locator('[data-multica-task-card]')).toHaveCount(2)
  await expect(dialog.getByText('深水任务')).toHaveCount(0)
  await tasksViewButton(dialog, 'table').click()
  const table = tasksTable(page)
  const search = table.getByRole('searchbox', { name: '搜索任务' })
  await expect(search).toHaveAttribute('placeholder', '搜索标题或编号')
  await search.fill('深水')
  const row = taskRow(page, ISSUE.todo3)
  await expect(row).toBeVisible()
  await expect(row).toContainText('深水任务')
  await expect(table.getByText('共 1 项 · 第 1 页', { exact: true })).toBeVisible()
  // 表格行同样携带执行状态徽标（与卡片同一投影快照）
  await expect(taskExecutionBadge(table, ISSUE.todo3, 'row')).toHaveText('排队中')
  const searchCall = api.listCalls().find(call => call.params.get('q') === '深水')!
  expect(searchCall.params.get('offset')).toBe('0')
  expect(searchCall.params.get('limit')).toBe('25')
  // 组合筛选：状态与关键词进入同一请求
  const filter = table.getByRole('combobox', { name: '筛选任务状态' })
  await filter.click()
  const option = page.getByRole('option', { name: '待办', exact: true })
  await expect.poll(() => hitTarget(option)).toBe(true)
  await option.click()
  await expect(row).toBeVisible()
  const combined = api.listCalls().filter(call => call.params.get('q') === '深水').pop()!
  expect(combined.params.get('status')).toBe('todo')
  await expect(filter).toContainText('待办')
  // 详情：从表格行进入沿用既有地址栏契约；视图切换在详情内隐藏；返回表格条件与焦点保留
  await row.click()
  const detail = page.getByTestId('multica-task-detail')
  await expect(detail.locator('[data-multica-task-title]')).toHaveText('深水任务')
  await expect(tasksViewButton(dialog, 'board')).toBeHidden()
  await expect(tasksViewButton(dialog, 'table')).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`multicaTasks=1&multicaIssue=${ISSUE.todo3}&multicaTaskProfile=mp-custom-1&multicaTaskRevision=3$`))
  await detail.getByRole('button', { name: /返回(表格|看板)/ }).click()
  await expect(detail).toHaveCount(0)
  await expect(table).toBeVisible()
  await expect(search).toHaveValue('深水')
  await expect(filter).toContainText('待办')
  await expect(table.getByText('共 1 项 · 第 1 页', { exact: true })).toBeVisible()
  await expect(row).toBeFocused()
  await expect(page).not.toHaveURL(/multicaIssue=/)
})

test('任务中心：表格页码/滚动与行焦点贯穿详情保留，看板往返不重置表格状态', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await page.setViewportSize({ width: 1024, height: 700 })
  // 表格按 limit=25 分页：两页各 25 条（服务端不超发），游标耗尽于第 2 页
  const tableRows = Array.from({ length: 50 }, (_, index) => taskCardFixture(
    taskIssue(100 + index),
    { status: 'done', title: `归档任务 ${String(index + 1).padStart(2, '0')}` },
  ))
  await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: (status, offset) => {
      if (status === 'todo') return offset === 0
        ? { items: [taskCardFixture(ISSUE.todo1), taskCardFixture(ISSUE.todo2)], total: 4, next_offset: 2 }
        : { items: [taskCardFixture(ISSUE.todo3)], total: 4, next_offset: null }
      if (!status) return offset === 0
        ? { items: tableRows.slice(0, 25), total: 50, next_offset: 25 }
        : { items: tableRows.slice(25, 50), total: 50, next_offset: null }
      return taskPage()
    },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  const todo = taskColumn(dialog, 'todo')
  await expect(todo.locator('[data-multica-task-card]')).toHaveCount(2)
  await todo.getByRole('button', { name: '加载更多' }).click()
  await expect(todo.locator('[data-multica-task-card]')).toHaveCount(3)
  await tasksViewButton(dialog, 'table').click()
  const table = tasksTable(page)
  await expect(table.locator('[data-multica-task-row]')).toHaveCount(25)
  await table.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(table.getByText('共 50 项 · 第 2 页', { exact: true })).toBeVisible()
  const scroll = page.getByTestId('multica-tasks-table-scroll')
  await scroll.evaluate(element => { element.scrollTop = 240 })
  await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(200)
  const target = taskIssue(130)
  const row = taskRow(page, target)
  await row.click()
  const detail = page.getByTestId('multica-task-detail')
  await expect(detail.locator('[data-multica-task-title]')).toBeVisible()
  await detail.getByRole('button', { name: /返回(表格|看板)/ }).click()
  // 返回：仍在第 2 页、滚动位置与行焦点原样保留
  await expect(table.getByText('共 50 项 · 第 2 页', { exact: true })).toBeVisible()
  expect(await scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(200)
  await expect(row).toBeFocused()
  // 看板往返：看板已合并分页保留，表格页码不重置
  await tasksViewButton(dialog, 'board').click()
  await expect(page.getByTestId('multica-tasks-board')).toBeVisible()
  await expect(todo.locator('[data-multica-task-card]')).toHaveCount(3)
  await tasksViewButton(dialog, 'table').click()
  await expect(table.getByText('共 50 项 · 第 2 页', { exact: true })).toBeVisible()
  await expect(table.locator('[data-multica-task-row]')).toHaveCount(25)
})

// ---------- 任务中心：执行状态原生投影（每弹窗一次，独立于任务读路径） ----------

test('任务中心：执行状态单次投影读取——按 issue 精确身份投影，加载中/缺失如实，手动刷新重读且不逐卡请求', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  const api = await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: status => status === 'todo'
      ? taskPage(
        taskCardFixture(ISSUE.todo1),
        taskCardFixture(ISSUE.todo2, { title: '同编号任务' }),
        taskCardFixture(ISSUE.todo3),
      )
      : status === 'done' ? taskPage(taskCardFixture(ISSUE.done1, { status: 'done' })) : taskPage(),
    execution: async call => {
      if (call === 1) await firstGate
      return call === 1
        ? { items: [{ issue_id: ISSUE.todo1, status: 'running' }, { issue_id: ISSUE.todo2.toUpperCase(), status: 'queued' }], complete: true }
        : { items: [{ issue_id: ISSUE.todo3, status: 'dispatched' }], complete: false }
    },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  const todo = taskColumn(dialog, 'todo')
  await expect(todo.locator('[data-multica-task-card]')).toHaveCount(3)
  // todo1 与 todo2 共用 TEAM-AAAA 编号：快照按 issue_id 精确身份投影，不按编号
  await expect(todo.locator(`[data-multica-task-card="${ISSUE.todo2}"]`)).toContainText('TEAM-AAAA')
  // 投影未返回前如实标注读取中（每张卡都有且只有一个徽标）
  await expect(taskExecutionBadge(dialog, ISSUE.todo1)).toHaveText('读取执行状态…')
  await expect(taskExecutionBadge(dialog, ISSUE.done1)).toHaveText('读取执行状态…')
  releaseFirst()
  await expect(taskExecutionBadge(dialog, ISSUE.todo1)).toHaveText('运行中')
  // 同编号、大小写不同的 id：按自己的 issue_id 投影
  await expect(taskExecutionBadge(dialog, ISSUE.todo2)).toHaveText('排队中')
  // 完整快照里缺席的任务：没有可见的活动执行
  await expect(taskExecutionBadge(dialog, ISSUE.todo3)).toHaveText('暂无活动执行')
  await expect(taskExecutionBadge(dialog, ISSUE.done1)).toHaveText('暂无活动执行')
  for (const id of [ISSUE.todo1, ISSUE.todo2, ISSUE.todo3, ISSUE.done1]) {
    await expect(taskExecutionBadge(dialog, id)).toHaveCount(1)
  }
  // 每弹窗一次投影读取：按当前生效 profile 与版本定位；不为每张卡发单任务请求
  expect(api.executionCalls).toHaveLength(1)
  expect(api.executionCalls[0].params.get('profile_id')).toBe('mp-custom-1')
  expect(api.executionCalls[0].params.get('revision')).toBe('3')
  expect(api.listCalls()).toHaveLength(6)
  expect(api.detailCalls()).toEqual([])
  // 手动刷新触发重读；部分快照（complete=false）里缺席的任务如实标注不可确认
  await dialog.locator('[data-multica-tasks-refresh]').click()
  await expect(taskExecutionBadge(dialog, ISSUE.todo3)).toHaveText('派发中')
  await expect(taskExecutionBadge(dialog, ISSUE.todo1)).toHaveText('执行状态不可确认')
  await expect(taskExecutionBadge(dialog, ISSUE.todo2)).toHaveText('执行状态不可确认')
  await expect(taskExecutionBadge(dialog, ISSUE.done1)).toHaveText('执行状态不可确认')
  expect(api.executionCalls).toHaveLength(2)
  expect(api.detailCalls()).toEqual([])
  api.expectScoped('mp-custom-1', '3')
})

test('任务中心：执行状态 429 限流如实标注不可确认，不触发逐卡请求；刷新恢复后重读', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  const api = await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: status => status === 'todo'
      ? taskPage(taskCardFixture(ISSUE.todo1), taskCardFixture(ISSUE.todo2))
      : taskPage(),
    execution: call => call === 1
      ? { status: 429, code: 'MULTICA_TASK_RATE_LIMIT', message: 'rate limited' }
      : { items: [{ issue_id: ISSUE.todo1, status: 'running' }], complete: true },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  await expect(taskColumn(dialog, 'todo').locator('[data-multica-task-card]')).toHaveCount(2)
  // 投影被限流：所有徽标如实标注不可确认，不用乐观猜测填充
  await expect(taskExecutionBadge(dialog, ISSUE.todo1)).toHaveText('执行状态不可确认')
  await expect(taskExecutionBadge(dialog, ISSUE.todo2)).toHaveText('执行状态不可确认')
  expect(api.executionCalls).toHaveLength(1)
  expect(api.detailCalls()).toEqual([])
  // 手动刷新重读投影；恢复后按新快照展示
  await dialog.locator('[data-multica-tasks-refresh]').click()
  await expect(taskExecutionBadge(dialog, ISSUE.todo1)).toHaveText('运行中')
  await expect(taskExecutionBadge(dialog, ISSUE.todo2)).toHaveText('暂无活动执行')
  expect(api.executionCalls).toHaveLength(2)
  expect(api.detailCalls()).toEqual([])
  api.expectScoped('mp-custom-1', '3')
})

test('任务中心：执行状态按当前配置定位——切换配置后迟到响应不回灌旧空间数据', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  let switched = false
  let releaseOld!: () => void
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve })
  const api = await mockMulticaTasks(page, {
    profiles: () => [switched
      ? multicaCustomProfileFixture({ id: 'mp-custom-2', is_active: true, revision: 5 })
      : ownTaskProfile()],
    list: status => status === 'todo' ? taskPage(taskCardFixture(ISSUE.todo1)) : taskPage(),
    execution: async call => {
      if (call === 1) {
        await oldGate
        return { items: [{ issue_id: ISSUE.todo1, status: 'running' }], complete: true }
      }
      return { items: [], complete: true }
    },
  })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  await expect(taskColumn(dialog, 'todo').locator(`[data-multica-task-card="${ISSUE.todo1}"]`)).toBeVisible()
  expect(api.executionCalls).toHaveLength(1)
  // 在别处切换生效配置后经「刷新」复核：投影按新 profile 与版本重新读取
  switched = true
  await dialog.locator('[data-multica-tasks-refresh]').click()
  await expect.poll(() => api.executionCalls.length).toBe(2)
  expect(api.executionCalls.map(call => [call.params.get('profile_id'), call.params.get('revision')]))
    .toEqual([['mp-custom-1', '3'], ['mp-custom-2', '5']])
  await expect(taskExecutionBadge(dialog, ISSUE.todo1)).toHaveText('暂无活动执行')
  // 旧空间的迟到响应到达后不得把徽标改回「运行中」
  releaseOld()
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 150)))
  await expect(taskExecutionBadge(dialog, ISSUE.todo1)).toHaveText('暂无活动执行')
  await expect(dialog.getByText('运行中', { exact: true })).toHaveCount(0)
})

test('任务中心（窄屏 390px）：无全屏入口，表格搜索/筛选与行触控目标可用，详情可返回表格', async ({ page }) => {
  await seedAuth(page)
  await mockApis(page)
  await mockMulticaTasks(page, {
    profiles: () => [ownTaskProfile()],
    list: status => status === 'todo' || !status ? taskPage(taskCardFixture(ISSUE.todo1)) : taskPage(),
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/#/super-assistant?multicaTasks=1')
  const dialog = tasksDialog(page)
  await expect(dialog).toBeVisible()
  // 窄屏默认铺满视口：不再提供桌面专属的「全屏」入口，关闭仍可达
  await expect.poll(async () => { const box = await dialog.boundingBox(); return box ? [box.x, box.width] : null })
    .toEqual([expect.closeTo(0, 0), expect.closeTo(390, 0)])
  await expect(dialog.getByRole('button', { name: '全屏', exact: true })).toBeHidden()
  await expect(dialog.getByRole('button', { name: '退出全屏', exact: true })).toBeHidden()
  await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeVisible()
  await tasksViewButton(dialog, 'table').click()
  const table = tasksTable(page)
  const search = table.getByRole('searchbox', { name: '搜索任务' })
  await expect(search).toBeVisible()
  const row = taskRow(page, ISSUE.todo1)
  await expect(row).toBeVisible()
  // 触控目标：搜索框与行标题按钮不小于 44px
  expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  const filter = table.getByRole('combobox', { name: '筛选任务状态' })
  expect((await filter.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  await filter.click()
  const option = page.getByRole('option', { name: '待办', exact: true })
  await expect.poll(() => hitTarget(option)).toBe(true)
  await option.click()
  await expect(row).toBeVisible()
  await expect(table.getByText('共 1 项 · 第 1 页', { exact: true })).toBeVisible()
  // 详情单列可返回表格，Esc 分层照旧
  await row.click()
  const detail = page.getByTestId('multica-task-detail')
  await expect(detail.locator('[data-multica-task-title]')).toBeVisible()
  await detail.getByRole('button', { name: /返回(表格|看板)/ }).click()
  await expect(table).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page).not.toHaveURL(/multicaTasks=/)
})
