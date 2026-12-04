import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MulticaProfile, MulticaProfilesResult, MulticaTaskCard, MulticaTaskCommentsPage, MulticaTaskPage } from '../../../api/superAssistant.ts'
import {
  MULTICA_TASKS_QUERY_KEY, STALE_ISSUE_NOTICE, TASKS_BOARD_LOCATION, TASK_STATUSES, TASK_STATUS_LABEL,
  isMulticaTaskStatus, isTaskOverdue, mergeCommentPages, mergeTaskPages, multicaTasksLocation, multicaTasksOwnerKey, multicaTasksQueryKey,
  nextCommentCursor, nextTaskPageParam, resolveMulticaOpenUrl, resolveRequestedIssue, resolveTaskScope,
  sameMulticaTasksLocation, taskAssigneeText, taskCardAssigneeText, taskDateOnly, taskExecutionIndex, taskFailure, taskIssueRevision,
  taskPriorityLabel, taskPriorityTone, taskProjectText, taskStatusLabel,
  taskWriteFailure, writeMulticaTasksLocation, type MulticaTasksLocation,
} from '../../../pages/super-assistant/multicaTaskModel.ts'

const profile = (overrides: Partial<MulticaProfile> = {}): MulticaProfile => ({
  id: 'mp-custom-1', name: '客户支持', kind: 'custom', builtin_key: null, web_url: 'http://127.0.0.1:18100',
  is_active: true, enabled: true, base_url: 'http://127.0.0.1:8080', workspace_id: 'ws-1', workspace_name: 'My Workspace',
  token_set: true, revision: 3, last_test_status: null, last_test_message: null, last_tested_at: null, ...overrides,
})
const card = (id: string, overrides: Partial<MulticaTaskCard> = {}): MulticaTaskCard => ({
  id, identifier: `TEAM-${id.slice(0, 4)}`, title: `任务 ${id}`, status: 'todo', priority: 'medium', ...overrides,
})
const page = (items: MulticaTaskCard[], total: number, next_offset: number | null): MulticaTaskPage => ({ items, total, next_offset })
const commentPage = (ids: string[], next_before: string | null = null, next_before_id: string | null = null, truncated = false): MulticaTaskCommentsPage => ({
  items: ids.map(id => ({ id, content: `评论 ${id}`, parent_id: null })), next_before, next_before_id, truncated,
})
const ISSUE_A = '11111111-1111-4111-8111-111111111111'
const ISSUE_B = '22222222-2222-4222-8222-222222222222'
const entries = (params: URLSearchParams) => [...params.entries()].sort(([a], [b]) => a.localeCompare(b))

describe('multicaTasksLocation / writeMulticaTasksLocation：地址栏定位', () => {
  it('只认 multicaTasks=1；其余取值与仅有详情参数都不打开弹窗', () => {
    assert.deepEqual(multicaTasksLocation(new URLSearchParams('multicaTasks=1')), TASKS_BOARD_LOCATION)
    for (const search of ['', 'multicaTasks=0', 'multicaTasks=', 'multicaTasks=true', 'multicaTasks=01', `multicaIssue=${ISSUE_A}`, 'conversation=c-1']) {
      assert.equal(multicaTasksLocation(new URLSearchParams(search)), null, search)
    }
  })

  it('详情三参数原样解析；版本只接受非负整数，非法或缺失为 null，空串按缺失处理', () => {
    const location = multicaTasksLocation(new URLSearchParams(`multicaTasks=1&multicaIssue=${ISSUE_A}&multicaTaskProfile=mp-custom-1&multicaTaskRevision=12`))
    assert.deepEqual(location, { issueId: ISSUE_A, profileId: 'mp-custom-1', revision: 12 })
    assert.deepEqual(multicaTasksLocation(new URLSearchParams('multicaTasks=1&multicaIssue=&multicaTaskProfile=&multicaTaskRevision=')), TASKS_BOARD_LOCATION)
    for (const revision of ['', 'x', '-1', '1.5', '01', '1e3']) {
      assert.equal(multicaTasksLocation(new URLSearchParams(`multicaTasks=1&multicaIssue=${ISSUE_A}&multicaTaskRevision=${revision}`))?.revision, null, revision)
    }
    assert.equal(multicaTasksLocation(new URLSearchParams('multicaTasks=1&multicaTaskRevision=0'))?.revision, 0)
  })

  it('写入看板只带 multicaTasks=1；写入详情带齐三参数并保留其余查询参数；返回副本不修改入参', () => {
    const params = new URLSearchParams('conversation=c-1&multicaIssue=stale&ruleRouting=1')
    const board = writeMulticaTasksLocation(params, TASKS_BOARD_LOCATION)
    assert.deepEqual(entries(board), [['conversation', 'c-1'], ['multicaTasks', '1'], ['ruleRouting', '1']])
    const detail = writeMulticaTasksLocation(new URLSearchParams('conversation=c-1'), { issueId: ISSUE_A, profileId: 'mp-custom-1', revision: 7 })
    assert.deepEqual(entries(detail), [['conversation', 'c-1'], ['multicaIssue', ISSUE_A], ['multicaTaskProfile', 'mp-custom-1'], ['multicaTaskRevision', '7'], ['multicaTasks', '1']])
    assert.equal(params.toString(), 'conversation=c-1&multicaIssue=stale&ruleRouting=1')
  })

  it('清除时只移除任务中心四参数；没有任务编号时不单独写入 profile 与版本', () => {
    const cleared = writeMulticaTasksLocation(new URLSearchParams(`conversation=c-1&multicaTasks=1&multicaIssue=${ISSUE_A}&multicaTaskProfile=mp-custom-1&multicaTaskRevision=7&run=r-1`), null)
    assert.deepEqual(entries(cleared), [['conversation', 'c-1'], ['run', 'r-1']])
    const orphan = writeMulticaTasksLocation(new URLSearchParams(), { issueId: null, profileId: 'mp-custom-1', revision: 7 })
    assert.deepEqual(entries(orphan), [['multicaTasks', '1']])
  })

  it('sameMulticaTasksLocation：三个字段全部相同才是同一位置', () => {
    const view: MulticaTasksLocation = { issueId: ISSUE_A, profileId: 'mp-custom-1', revision: 3 }
    assert.equal(sameMulticaTasksLocation(view, { ...view }), true)
    assert.equal(sameMulticaTasksLocation(null, null), true)
    assert.equal(sameMulticaTasksLocation(view, null), false)
    for (const patch of [{ issueId: ISSUE_B }, { profileId: 'mp-custom-2' }, { revision: 4 }, { revision: null }] as const) {
      assert.equal(sameMulticaTasksLocation(view, { ...view, ...patch }), false, JSON.stringify(patch))
    }
  })

  it('查询键：账号键与分组键同根，关闭时按根即可取消并移除全部任务中心查询', () => {
    assert.deepEqual(MULTICA_TASKS_QUERY_KEY, ['multica-tasks'])
    assert.deepEqual(multicaTasksOwnerKey('u-1'), ['multica-tasks', 'u-1'])
    assert.deepEqual(multicaTasksQueryKey('u-1', 'tasks', 'mp-custom-1', 3, 'todo'), ['multica-tasks', 'u-1', 'tasks', 'mp-custom-1', 3, 'todo'])
    assert.deepEqual(multicaTasksQueryKey('u-1', 'task', 'mp-custom-1', 3, ISSUE_A).slice(0, 2), [...MULTICA_TASKS_QUERY_KEY, 'u-1'])
  })
})

describe('resolveTaskScope / resolveRequestedIssue：按当前生效 profile 与版本校验', () => {
  const catalog = (active: string | null, profiles: MulticaProfile[] = [profile()]): MulticaProfilesResult =>
    ({ profiles, active_profile_id: active, default_profile_id: null, effective: null as unknown as MulticaProfilesResult['effective'] })

  it('生效 profile 存在才可取数；没有生效行或目录里找不到都判为未配置', () => {
    assert.deepEqual(resolveTaskScope(catalog('mp-custom-1')), { kind: 'ready', profile: profile() })
    assert.deepEqual(resolveTaskScope(catalog(null)), { kind: 'unconfigured', reason: 'no-active' })
    assert.deepEqual(resolveTaskScope(catalog('mp-gone')), { kind: 'unconfigured', reason: 'missing' })
    assert.equal(resolveTaskScope(catalog('mp-custom-1', [profile({ is_active: false })])).kind, 'ready')
  })

  it('没有任务编号即看板；UUID 合法且 profile 与版本都等于当前生效值才打开详情', () => {
    assert.deepEqual(resolveRequestedIssue(TASKS_BOARD_LOCATION, profile()), { kind: 'board' })
    assert.deepEqual(resolveRequestedIssue(null, profile()), { kind: 'board' })
    assert.deepEqual(resolveRequestedIssue({ issueId: ISSUE_A, profileId: 'mp-custom-1', revision: 3 }, profile()), { kind: 'detail', issueId: ISSUE_A })
    assert.deepEqual(resolveRequestedIssue({ issueId: ISSUE_A.toUpperCase(), profileId: 'mp-custom-1', revision: 3 }, profile()), { kind: 'detail', issueId: ISSUE_A.toUpperCase() })
  })

  it('UUID 本身不足以打开详情：缺 profile、缺版本、非法编号都回到看板并给出原因', () => {
    assert.deepEqual(resolveRequestedIssue({ issueId: ISSUE_A, profileId: null, revision: null }, profile()), { kind: 'stale', reason: 'scope-missing' })
    assert.deepEqual(resolveRequestedIssue({ issueId: ISSUE_A, profileId: 'mp-custom-1', revision: null }, profile()), { kind: 'stale', reason: 'scope-missing' })
    assert.deepEqual(resolveRequestedIssue({ issueId: 'not-a-uuid', profileId: 'mp-custom-1', revision: 3 }, profile()), { kind: 'stale', reason: 'invalid-id' })
    assert.deepEqual(resolveRequestedIssue({ issueId: '../../etc', profileId: 'mp-custom-1', revision: 3 }, profile()), { kind: 'stale', reason: 'invalid-id' })
    for (const reason of Object.keys(STALE_ISSUE_NOTICE)) assert.ok(STALE_ISSUE_NOTICE[reason as keyof typeof STALE_ISSUE_NOTICE].length > 0)
  })

  it('切换 profile 或 profile 被修改后，旧详情链接不再打开', () => {
    assert.deepEqual(resolveRequestedIssue({ issueId: ISSUE_A, profileId: 'mp-custom-2', revision: 3 }, profile()), { kind: 'stale', reason: 'profile-changed' })
    assert.deepEqual(resolveRequestedIssue({ issueId: ISSUE_A, profileId: 'mp-custom-1', revision: 2 }, profile()), { kind: 'stale', reason: 'revision-changed' })
    assert.deepEqual(resolveRequestedIssue({ issueId: ISSUE_A, profileId: 'mp-custom-1', revision: 4 }, profile()), { kind: 'stale', reason: 'revision-changed' })
    // 同一 profile 的新版本才是当前数据源
    assert.equal(resolveRequestedIssue({ issueId: ISSUE_A, profileId: 'mp-custom-1', revision: 9 }, profile({ revision: 9 })).kind, 'detail')
  })
})

describe('taskExecutionIndex：仅按任务 UUID 匹配执行快照', () => {
  const issue = 'abcdef00-1111-4111-8111-111111111111'

  it('已验证的执行记录只属于该任务，不改变其他任务的状态', () => {
    const execution = taskExecutionIndex({
      items: [{ issue_id: issue, status: 'running' }, { issue_id: ISSUE_A, status: 'queued' }],
      complete: true,
    })
    assert.equal(execution(issue.toUpperCase()), 'running')
    assert.equal(execution(ISSUE_A), 'queued')
    assert.equal(execution(ISSUE_B), 'none')
  })

  it('部分快照保留已验证状态，缺失不能读作没有活动', () => {
    const execution = taskExecutionIndex({ items: [{ issue_id: ISSUE_A, status: 'dispatched' }], complete: false })
    assert.equal(execution(ISSUE_A), 'dispatched')
    assert.equal(execution(ISSUE_B), 'unknown')
    assert.equal(taskExecutionIndex(undefined)(ISSUE_A), 'unknown')
    assert.equal(taskExecutionIndex(undefined, true)(ISSUE_A), 'pending')
  })

  it('等待目录或唤醒的任务有活动，但尚未运行', () => {
    const execution = taskExecutionIndex({ items: [
      { issue_id: ISSUE_A, status: 'waiting_local_directory' },
      { issue_id: ISSUE_B, status: 'deferred' },
    ], complete: true })
    assert.equal(execution(ISSUE_A), 'waiting_local_directory')
    assert.equal(execution(ISSUE_B), 'deferred')
  })

  it('无法识别的记录使缺失变为不可确认', () => {
    const execution = taskExecutionIndex({ items: [{ issue_id: 'not-an-issue', status: 'running' }], complete: true })
    assert.equal(execution(ISSUE_A), 'unknown')
  })
})

describe('nextTaskPageParam / mergeTaskPages：列分页', () => {
  it('游标为 null、非法、越界或不前进时停止翻页；空页只要游标前进就继续（后端按上游窗口推进）', () => {
    assert.equal(nextTaskPageParam(page([card('a')], 30, null), [page([card('a')], 30, null)]), undefined)
    assert.equal(nextTaskPageParam(page([card('a')], 30, -1), [page([card('a')], 30, -1)]), undefined)
    assert.equal(nextTaskPageParam(page([card('a')], 30, 1.5), [page([card('a')], 30, 1.5)]), undefined)
    assert.equal(nextTaskPageParam(page([card('a')], 30, 0), [page([card('a')], 30, 0)]), undefined)
    assert.equal(nextTaskPageParam(page([card('a')], 30, 30), [page([card('a')], 30, 30)]), undefined)
    assert.equal(nextTaskPageParam(page([], 30, 25), [page([], 30, 25)]), 25)
    const first = page([card('a')], 80, 25)
    const stuck = page([card('b')], 80, 25)
    assert.equal(nextTaskPageParam(first, [first]), 25)
    assert.equal(nextTaskPageParam(stuck, [first, stuck]), undefined)
    const second = page([card('c')], 80, 50)
    assert.equal(nextTaskPageParam(second, [first, second]), 50)
  })

  it('没有页面时全部为空值，不得把未加载当成 0 条', () => {
    assert.deepEqual(mergeTaskPages(undefined), { items: [], total: null, hasNext: false, duplicateCount: 0, shifted: false, incomplete: false })
  })

  it('单页：total 原样，无下一页且条数相等即完整', () => {
    const merged = mergeTaskPages([page([card('a'), card('b')], 2, null)])
    assert.deepEqual(merged, { items: [card('a'), card('b')], total: 2, hasNext: false, duplicateCount: 0, shifted: false, incomplete: false })
    assert.equal(mergeTaskPages([page([card('a')], 0, null)]).total, 0)
  })

  it('多页仍有游标：如实报告已加载条数少于总数（不冒充全部加载）', () => {
    const merged = mergeTaskPages([page([card('a'), card('b')], 60, 2), page([card('c'), card('d')], 60, 4)])
    assert.equal(merged.hasNext, true)
    assert.equal(merged.items.length, 4)
    assert.equal(merged.total, 60)
    assert.equal(merged.incomplete, false)
    assert.equal(merged.shifted, false)
  })

  it('游标耗尽但条数少于总数：标记不完整', () => {
    const merged = mergeTaskPages([page([card('a'), card('b')], 5, 2), page([card('c')], 5, null)])
    assert.deepEqual({ items: merged.items.map(item => item.id), total: merged.total, hasNext: merged.hasNext, incomplete: merged.incomplete, shifted: merged.shifted },
      { items: ['a', 'b', 'c'], total: 5, hasNext: false, incomplete: true, shifted: false })
  })

  it('翻页期间列表位移：重复任务按 id 合并并计数，各页总数不一致时标记变化', () => {
    const merged = mergeTaskPages([page([card('a'), card('b')], 6, 2), page([card('b'), card('c')], 8, 4)])
    assert.deepEqual(merged.items.map(item => item.id), ['a', 'b', 'c'])
    assert.equal(merged.duplicateCount, 1)
    assert.equal(merged.shifted, true)
    assert.equal(merged.total, 8)
    assert.equal(merged.incomplete, false)
  })

  it('加载条数超过总数视为列表已变化；被过滤后为空的页不算变化，仍有下一页', () => {
    const over = mergeTaskPages([page([card('a'), card('b'), card('c')], 2, null)])
    assert.equal(over.shifted, true)
    assert.equal(over.incomplete, false)
    const filtered = mergeTaskPages([page([card('a')], 80, 25), page([], 80, 50)])
    assert.deepEqual({ items: filtered.items.length, hasNext: filtered.hasNext, shifted: filtered.shifted, incomplete: filtered.incomplete }, { items: 1, hasNext: true, shifted: false, incomplete: false })
    const firstEmpty = mergeTaskPages([page([], 80, 25)])
    assert.deepEqual({ items: firstEmpty.items.length, hasNext: firstEmpty.hasNext, total: firstEmpty.total, incomplete: firstEmpty.incomplete }, { items: 0, hasNext: true, total: 80, incomplete: false })
  })
})

describe('nextCommentCursor / mergeCommentPages：评论向更早翻页', () => {
  it('游标成对返回；缺失或游标不前进时停止，空页只要游标前进就继续', () => {
    assert.equal(nextCommentCursor(commentPage(['a'], null, null), [commentPage(['a'], null, null)]), undefined)
    assert.deepEqual(nextCommentCursor(commentPage(['a'], '2026-11-01T00:00:00Z', 'c-a'), [commentPage(['a'], '2026-11-01T00:00:00Z', 'c-a')]),
      { before: '2026-11-01T00:00:00Z', before_id: 'c-a' })
    assert.deepEqual(nextCommentCursor(commentPage([], '2026-11-01T00:00:00Z', 'c-a'), [commentPage([], '2026-11-01T00:00:00Z', 'c-a')]), { before: '2026-11-01T00:00:00Z', before_id: 'c-a' })
    const first = commentPage(['c', 'd'], '2026-11-02T00:00:00Z', 'c-b')
    const stuck = commentPage(['c', 'd'], '2026-11-02T00:00:00Z', 'c-b')
    assert.equal(nextCommentCursor(stuck, [first, stuck]), undefined)
  })

  it('首页最新、更早的页在前，按时间正序合并并去重；仍有游标时 hasMore', () => {
    const merged = mergeCommentPages([
      commentPage(['c', 'd', 'e'], '2026-11-02T00:00:00Z', 'c-c'),
      commentPage(['b', 'c'], null, null),
    ])
    assert.deepEqual(merged.items.map(item => item.id), ['b', 'c', 'd', 'e'])
    assert.equal(merged.hasMore, false)
    assert.equal(merged.olderUnavailable, false)
    assert.equal(mergeCommentPages([commentPage(['c'], 't', 'c')]).hasMore, true)
    assert.deepEqual(mergeCommentPages(undefined), { items: [], hasMore: false, olderUnavailable: false })
  })

  it('上游截断且游标耗尽：明确告知更早评论不可达；截断但仍有游标时继续提供加载', () => {
    assert.equal(mergeCommentPages([commentPage(['a'], null, null, true)]).olderUnavailable, true)
    assert.equal(mergeCommentPages([commentPage(['a'], null, null, false)]).olderUnavailable, false)
    const paging = mergeCommentPages([commentPage(['a'], 't', 'c', true)])
    assert.deepEqual({ hasMore: paging.hasMore, olderUnavailable: paging.olderUnavailable }, { hasMore: true, olderUnavailable: false })
  })

  it('时间戳齐全时按时间正序，不依赖上游页内顺序；时间戳缺失时沿用接口顺序', () => {
    const at = (id: string, time: string) => ({ id, content: id, created_at: time, parent_id: null })
    // 最新一页上游按最新在前返回，更早一页在最前：合并后仍按时间正序
    const sorted = mergeCommentPages([
      { items: [at('c', '2026-11-03T00:00:00Z'), at('d', '2026-11-02T00:00:00Z')], next_before: '2026-11-02T00:00:00Z', next_before_id: 'd', truncated: false },
      { items: [at('b', '2026-11-01T00:00:00Z')], next_before: null, next_before_id: null, truncated: false },
    ])
    assert.deepEqual(sorted.items.map(item => item.id), ['b', 'd', 'c'])
    const undated = mergeCommentPages([{ items: [at('c', '2026-11-03T00:00:00Z'), { id: 'x', content: 'x', created_at: null, parent_id: null }, at('b', '2026-11-01T00:00:00Z')], next_before: null, next_before_id: null, truncated: false }])
    assert.deepEqual(undated.items.map(item => item.id), ['c', 'x', 'b'])
  })
})

describe('taskFailure：结构化错误归一', () => {
  const problem = (detail: unknown, status: number) => Object.assign({ detail }, { status })

  it('detail.code 优先映射到固定失败类别', () => {
    const expected: Array<[string, number, string]> = [
      ['MULTICA_TASKS_UNCONFIGURED', 409, 'unconfigured'], ['MULTICA_TASK_SOURCE_CHANGED', 409, 'source-changed'],
      ['MULTICA_TASKS_FORBIDDEN', 403, 'forbidden'], ['MULTICA_TASK_NOT_FOUND', 404, 'not-found'],
      ['MULTICA_TASK_RATE_LIMIT', 429, 'rate-limited'], ['MULTICA_TASK_UPSTREAM_ERROR', 502, 'upstream'],
    ]
    for (const [code, status, kind] of expected) {
      assert.deepEqual(taskFailure(problem({ code, message: '服务端说明' }, status)), { kind, status, message: '服务端说明' }, code)
    }
    assert.equal(taskFailure(problem('裸字符串 detail', 503)).message, '裸字符串 detail')
  })

  it('没有可识别 code 时按状态码兜底；未收到响应判为网络失败', () => {
    const expected: Array<[number, string]> = [[403, 'forbidden'], [404, 'not-found'], [409, 'conflict'], [429, 'rate-limited'], [502, 'upstream'], [500, 'server'], [503, 'server'], [422, 'invalid'], [418, 'invalid'], [302, 'unknown']]
    for (const [status, kind] of expected) assert.equal(taskFailure(problem({ code: 'other' }, status)).kind, kind, String(status))
    assert.deepEqual(taskFailure(new Error('Network Error')), { kind: 'network', status: null, message: null })
    assert.deepEqual(taskFailure({ response: { status: 504 }, detail: { code: 'MULTICA_TASK_UPSTREAM_ERROR' } }), { kind: 'upstream', status: 504, message: null })
    assert.equal(taskFailure({ status: 400, detail: [{ loc: ['query', 'status'], msg: 'bad' }] }).message, null)
  })

  it('主动取消不是失败：界面不得把它当错误呈现', () => {
    assert.deepEqual(taskFailure({ code: 'ERR_CANCELED', message: 'canceled' }), { kind: 'cancelled', status: null, message: null })
    assert.equal(taskFailure(Object.assign(new Error('aborted'), { name: 'AbortError' })).kind, 'cancelled')
    assert.equal(taskFailure({ name: 'CanceledError', status: undefined }).kind, 'cancelled')
  })
})

describe('任务写入：目标列、任务版本与失败反馈', () => {
  it('只认六列与正安全整数版本，配置版本不能代替任务版本', () => {
    assert.equal(TASK_STATUSES.every(isMulticaTaskStatus), true)
    for (const status of ['custom', 'cancelled', 'TODO', '']) assert.equal(isMulticaTaskStatus(status), false)
    for (const value of [undefined, null, 0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(taskIssueRevision({ issue_revision: value }), null)
    }
    assert.equal(taskIssueRevision({ issue_revision: 7 }), 7)
  })

  it('区分明确拒绝、并发冲突、来源变化与结果未知，不展示错误原文', () => {
    const result = (code: string, status = 409) => taskWriteFailure({ detail: { code, message: 'do not render' }, status })
    assert.equal(result('MULTICA_TASK_ISSUE_CONFLICT').kind, 'issue-conflict')
    assert.equal(result('MULTICA_TASK_SOURCE_CHANGED').kind, 'source-changed')
    assert.equal(result('MULTICA_TASK_SOURCE_CHANGED_AFTER_WRITE').kind, 'source-changed-after-write')
    assert.equal(result('MULTICA_TASK_WRITE_REJECTED').kind, 'rejected')
    assert.equal(result('MULTICA_TASK_WRITE_FORBIDDEN', 403).kind, 'forbidden')
    assert.equal(result('MULTICA_TASK_UPSTREAM_ERROR', 502).kind, 'preflight-failed')
    assert.equal(result('MULTICA_TASK_WRITE_OUTCOME_UNKNOWN', 502).kind, 'unknown')
    assert.equal(result('unrecognized', 504).kind, 'unknown')
    assert.equal(taskWriteFailure(new Error('connection closed')).kind, 'unknown')
    assert.equal(result('unrecognized', 422).kind, 'rejected')
    assert.doesNotMatch(result('MULTICA_TASK_WRITE_REJECTED').text, /do not render/)
  })
})

describe('resolveMulticaOpenUrl：在 Multica 打开', () => {
  it('后端下发的任务直达地址通过校验时优先使用', () => {
    assert.deepEqual(resolveMulticaOpenUrl('https://multica.example.com/w/ws/issues/TEAM-1', profile()), { url: 'https://multica.example.com/w/ws/issues/TEAM-1', target: 'issue' })
  })

  it('直达地址缺失或不可信（非 http(s)、带凭据）时回退到生效 profile 显式配置的 web_url，绝不从 base_url 推测', () => {
    const fallback = { url: 'http://127.0.0.1:18100', target: 'workspace' }
    for (const value of [null, '', 'javascript:alert(1)', 'data:text/html,x', 'ftp://multica.example.com/x', 'https://user:pw@multica.example.com/x', '/relative/path']) {
      assert.deepEqual(resolveMulticaOpenUrl(value, profile()), fallback, String(value))
    }
    assert.deepEqual(resolveMulticaOpenUrl(null, profile({ kind: 'platform_default', web_url: 'https://multica.example.com/' })), { url: 'https://multica.example.com', target: 'workspace' })
  })

  it('profile 也没有可用 web_url 时不提供入口', () => {
    assert.equal(resolveMulticaOpenUrl(null, profile({ web_url: null, base_url: 'http://127.0.0.1:8080' })), null)
    assert.equal(resolveMulticaOpenUrl('javascript:alert(1)', profile({ web_url: 'javascript:alert(1)' })), null)
    assert.equal(resolveMulticaOpenUrl(null, profile({ kind: 'platform_default', web_url: null })), null)
  })
})

describe('展示辅助', () => {
  it('六列顺序与文案固定', () => {
    assert.deepEqual(TASK_STATUSES, ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done'])
    assert.deepEqual(TASK_STATUSES.map(status => TASK_STATUS_LABEL[status]), ['待规划', '待办', '进行中', '审核中', '已阻塞', '已完成'])
  })

  it('状态：自定义状态名优先，内建状态本地化，未知 key 原样显示', () => {
    assert.equal(taskStatusLabel({ status: 'in_review', status_name: null }), '审核中')
    assert.equal(taskStatusLabel({ status: 'custom_key', status_name: '待客户确认' }), '待客户确认')
    assert.equal(taskStatusLabel({ status: 'cancelled', status_name: '  ' }), 'cancelled')
  })

  it('优先级：字符串与上游数值都映射；未知取值原样显示、不猜测', () => {
    assert.equal(taskPriorityLabel(null), null)
    assert.equal(taskPriorityLabel('  '), null)
    assert.equal(taskPriorityLabel('urgent'), '紧急')
    assert.equal(taskPriorityLabel('Urgent'), '紧急')
    assert.equal(taskPriorityLabel('4'), '低')
    assert.equal(taskPriorityLabel('P0'), 'P0')
    assert.deepEqual([taskPriorityTone('urgent'), taskPriorityTone('1'), taskPriorityTone('high'), taskPriorityTone('low'), taskPriorityTone('P0'), taskPriorityTone(null)],
      ['danger', 'danger', 'warning', 'secondary', 'secondary', 'secondary'])
  })

  it('逾期：未完成且截止日早于本地今天；今天与未来不算，已完成不算，取日期部分比较', () => {
    const now = new Date(2026, 10, 30, 9, 0, 0)
    assert.equal(isTaskOverdue('2026-11-29', 'todo', now), true)
    assert.equal(isTaskOverdue('2026-11-29T16:00:00Z', 'in_progress', now), true)
    assert.equal(isTaskOverdue('2026-11-30', 'todo', now), false)
    assert.equal(isTaskOverdue('2026-12-01', 'todo', now), false)
    assert.equal(isTaskOverdue('2026-11-29', 'done', now), false)
    assert.equal(isTaskOverdue('2026-11-29', 'cancelled', now), false)
    assert.equal(isTaskOverdue(null, 'todo', now), false)
    assert.equal(isTaskOverdue('not a date', 'todo', now), false)
  })

  it('纯日期原样展示，带时间的值交给全站格式化', () => {
    assert.equal(taskDateOnly('2026-11-30'), '2026-11-30')
    assert.equal(taskDateOnly(' 2026-11-30 '), '2026-11-30')
    assert.equal(taskDateOnly('2026-11-30T00:00:00Z'), null)
    assert.equal(taskDateOnly(null), null)
  })

  it('卡片直接显示实际指派类型，不用项目、未知类型或任务状态推断团队', () => {
    assert.equal(taskCardAssigneeText({ assignee_type: 'squad', assignee_name: ' 值班组 ' }), '小队：值班组')
    assert.equal(taskCardAssigneeText({ assignee_type: 'agent', assignee_name: '整理员' }), '智能体：整理员')
    assert.equal(taskCardAssigneeText({ assignee_type: 'member', assignee_name: '张三' }), '成员：张三')
    assert.equal(taskCardAssigneeText({ assignee_type: 'squad', assignee_id: 's-1' }), '小队：已分配，名称不可用')
    assert.equal(taskCardAssigneeText({ assignee_type: 'project', assignee_id: 'p-1' }), '负责人：已分配，名称不可用')
    assert.equal(taskCardAssigneeText({ assignee_type: 'agent' }), '未分配')
  })

  it('负责人与项目：名称、已分配但名称未解析、未分配三态区分，不把未解析说成未分配', () => {
    assert.equal(taskAssigneeText({ assignee_name: ' 张三 ', assignee_id: 'm-1' }), '张三')
    assert.equal(taskAssigneeText({ assignee_name: null, assignee_id: 'm-1' }), '已分配')
    assert.equal(taskAssigneeText({ assignee_name: '  ', assignee_id: 'm-1' }), '已分配')
    assert.equal(taskAssigneeText({ assignee_name: null, assignee_id: null }), null)
    assert.equal(taskAssigneeText({ assignee_name: null, assignee_id: ' ' }), null)
    assert.equal(taskAssigneeText({}), null)
    assert.equal(taskProjectText({ project_name: '平台组', project_id: 'p-1' }), '平台组')
    assert.equal(taskProjectText({ project_name: null, project_id: 'p-1' }), '名称未知的项目')
    assert.equal(taskProjectText({ project_name: null, project_id: null }), null)
    assert.equal(taskProjectText({}), null)
  })
})
