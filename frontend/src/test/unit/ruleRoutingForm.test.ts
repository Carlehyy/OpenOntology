import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { newRule } from '../../pages/super-assistant/components/autoloopLogic.ts'
import {
  DEFAULT_SAMPLE, FIELD_MAX_LENGTH, MATCH_LABEL, activeMatchConditions, allEventsNotice, draftBaseline, draftFromTrace, draftSnapshot,
  exitLossDescription, matchesAllEvents, parsePreviewSample, parseRuleJson, sampleFromTrace, saveStateNote,
  validateRuleForm, validateRuleFormRows,
} from '../../pages/super-assistant/components/ruleRoutingForm.ts'

const validate = (overrides = {}, fields = '[]', position = '0', editing = true) => validateRuleForm({ ...newRule(), name: '告警路由', ...overrides }, fields, position, editing)

describe('规则表单：字段校验与 API 负载', () => {
  it('新建规则默认停用：表单没有启用开关，启用只能在规则列表显式完成', () => {
    assert.equal(newRule().enabled, false)
    assert.equal(newRule(3).position, 3)
    // 校验出口原样透传 enabled，不替用户打开
    assert.equal(validate({}).value?.enabled, false)
    assert.equal(validate({ enabled: true }).value?.enabled, true)
  })
  it('编辑清空指派发送显式 null，新建仍省略空指派', () => {
    assert.equal(validate({ assignee: '' }).value?.assignee, null)
    assert.equal(validate({ assignee: '  ' }).value?.assignee, null)
    assert.equal(validate({ assignee: '' }, '[]', '0', false).value?.assignee, undefined)
    assert.equal(validate({ assignee: ' agent-1 ' }).value?.assignee, 'agent-1')
  })
  it('非负整数顺序拒绝空、负数、小数、无穷及不安全整数', () => {
    for (const position of ['', ' ', '-1', '0.5', 'Infinity', '9007199254740992']) {
      assert.match(validate({}, '[]', position).errors.position!, /非负整数/)
    }
    assert.equal(validate({}, '[]', '12').value?.position, 12)
  })
  it('逐字段检测必填与服务端长度上限，不修剪模板或更改默认值', () => {
    assert.equal(validate({ name: ' ' }).errors.name, '请输入规则名称')
    assert.equal(validate({ titleTemplate: '' }).errors.titleTemplate, '请输入标题模板')
    assert.match(validate({ name: '名'.repeat(256) }).errors.name!, /255/)
    assert.match(validate({ titleTemplate: 'x'.repeat(16385) }).errors.titleTemplate!, /16384/)
    assert.match(validate({ assignee: 'x'.repeat(256) }).errors.assignee!, /255/)
    assert.match(validate({ match: { ingestKeyId: 'x'.repeat(37), sourceKind: 'x'.repeat(41) } }).errors.ingestKeyId!, /36/)
    assert.match(validate({ binding: { mode: 'extract', pattern: 'x'.repeat(257), targetIssue: 'x'.repeat(256) } }).errors.pattern!, /256/)
    const value = validate({ titleTemplate: '  {{ title }}  ' }).value!
    assert.equal(value.enabled, false)
    assert.equal(value.titleTemplate, '  {{ title }}  ')
    assert.equal(value.descriptionTemplate, '{{ body }}')
    assert.equal(value.priority, 'medium')
    assert.deepEqual(value.match, { fieldEquals: [] })
  })
  it('FIELD_MAX_LENGTH 是校验与输入框 maxLength 共用的单一事实源：上限内通过、超一字触发', () => {
    assert.equal(FIELD_MAX_LENGTH.sample, 20000)
    assert.equal(validate({ name: '名'.repeat(FIELD_MAX_LENGTH.name) }).errors.name, undefined)
    assert.match(validate({ name: '名'.repeat(FIELD_MAX_LENGTH.name + 1) }).errors.name!, new RegExp(`不能超过 ${FIELD_MAX_LENGTH.name} 个字符`))
    const rows = [{ field: 'f'.repeat(FIELD_MAX_LENGTH.fieldEqualsField), value: 'v'.repeat(FIELD_MAX_LENGTH.fieldEqualsValue) }]
    assert.equal(validateRuleFormRows({ ...newRule(), name: '字段路由' }, rows, '0', true).errors.fieldEquals, undefined)
    const over = [{ field: 'f'.repeat(FIELD_MAX_LENGTH.fieldEqualsField + 1), value: 'v' }]
    assert.match(validateRuleFormRows(newRule(), over, '0', true).errors.fieldEquals!, /字段精确匹配第 1 行的字段路径最多 255 个字符，等于值最多 16384 个字符/)
  })
  it('字段精确匹配拒绝错误容器、未知键、非字符串值与超量项', () => {
    for (const fields of ['{}', '[null]', '[{"field":"","value":"high"}]', '[{"field":"severity","value":1}]', '[{"field":"severity","value":"high","extra":1}]']) {
      assert.ok(validate({}, fields).errors.fieldEquals, fields)
    }
    assert.match(validate({}, JSON.stringify(Array.from({ length: 51 }, () => ({ field: 'severity', value: 'high' })))).errors.fieldEquals!, /字段精确匹配最多填写 50 项/)
    assert.deepEqual(validate({}, '[{"field":"payload.severity","value":"high"}]').value?.match.fieldEquals, [{ field: 'payload.severity', value: 'high' }])
  })
})

describe('匹配条件口径：生效条件与「匹配全部路由事件」', () => {
  it('没有任何生效条件即匹配全部路由事件（启用前须确认范围的唯一判定）', () => {
    assert.equal(matchesAllEvents({}), true)
    assert.equal(matchesAllEvents({ sourceKind: null, ingestKeyId: null, sourceSystem: null, channel: null, titleContains: '', bodyContains: '', fieldEquals: [] }), true)
    assert.deepEqual(activeMatchConditions({ sourceKind: null, titleContains: '', fieldEquals: [] }), [])
  })
  it('精确键非 null 即生效（空串同样收窄）；包含键与等值数组须非空', () => {
    assert.equal(matchesAllEvents({ sourceKind: '' }), false)
    assert.equal(matchesAllEvents({ ingestKeyId: 'key-1' }), false)
    assert.equal(matchesAllEvents({ channel: 'email', bodyContains: '' }), false)
    assert.equal(matchesAllEvents({ titleContains: '告警' }), false)
    assert.equal(matchesAllEvents({ fieldEquals: [{ field: 'severity', value: 'high' }] }), false)
  })
  it('生效条件顺序固定，空串条件原样返回由展示方说明', () => {
    assert.deepEqual(activeMatchConditions({
      bodyContains: '正文', fieldEquals: [{ field: 'severity', value: 'high' }], channel: 'email', sourceKind: 'notification',
      sourceSystem: '', titleContains: '标题', ingestKeyId: null,
    }), [
      { key: 'sourceKind', value: 'notification' }, { key: 'sourceSystem', value: '' }, { key: 'channel', value: 'email' },
      { key: 'titleContains', value: '标题' }, { key: 'bodyContains', value: '正文' },
      { key: 'fieldEquals', value: [{ field: 'severity', value: 'high' }] },
    ])
  })
  it('条件名称覆盖全部匹配键，编辑器标签与列表摘要共用同一命名', () => {
    assert.deepEqual(Object.keys(MATCH_LABEL), ['sourceKind', 'ingestKeyId', 'sourceSystem', 'channel', 'titleContains', 'bodyContains', 'fieldEquals'])
    assert.ok(Object.values(MATCH_LABEL).every(label => label.trim().length > 0))
    // 术语与编辑器字段标签同源：条件摘要与表单不出现两种叫法
    assert.equal(MATCH_LABEL.ingestKeyId, '来源身份（已验证）')
    assert.equal(MATCH_LABEL.sourceSystem, '来源系统')
    assert.equal(MATCH_LABEL.fieldEquals, '字段精确匹配')
  })
})

describe('规则表单：结构化字段精确匹配行', () => {
  const rows = [{ field: 'payload.severity', value: 'high' }, { field: '标签', value: '路由' }]
  it('合法行输出与文本校验同界的负载，数组语义保留', () => {
    const result = validateRuleFormRows({ ...newRule(), name: '字段路由' }, rows, '3', true)
    assert.deepEqual(result.value?.match.fieldEquals, rows)
    assert.equal(result.value?.position, 3)
    assert.equal(result.value?.assignee, null)
    assert.equal(result.errors.fieldEquals, undefined)
  })
  it('空字段路径、非文本等于值、超长与超量项给出行文案，长度上限与文本版一致', () => {
    assert.match(validateRuleFormRows(newRule(), [{ field: ' ', value: 'x' }], '0', true).errors.fieldEquals!, /字段精确匹配第 1 行的字段路径不能为空/)
    assert.match(validateRuleFormRows(newRule(), [{ field: 'f', value: undefined as unknown as string }], '0', true).errors.fieldEquals!, /字段精确匹配第 1 行的等于值须为文本/)
    assert.match(validateRuleFormRows(newRule(), Array.from({ length: 51 }, () => ({ field: 'f', value: 'v' })), '0', true).errors.fieldEquals!, /字段精确匹配最多填写 50 项/)
    assert.match(validateRuleFormRows(newRule(), [{ field: 'f'.repeat(256), value: 'v' }], '0', true).errors.fieldEquals!, /255/)
    assert.match(validateRuleFormRows(newRule(), [{ field: 'f', value: 'v'.repeat(16385) }], '0', true).errors.fieldEquals!, /16384/)
    assert.equal(validateRuleFormRows(newRule(), rows, '0', true).errors.fieldEquals, undefined)
  })
  it('位置与指派等其余字段边界仍由文本校验出口把关', () => {
    assert.match(validateRuleFormRows({ ...newRule(), name: 'x' }, rows, '-1', true).errors.position!, /非负整数/)
    assert.match(validateRuleFormRows({ ...newRule(), name: '' }, rows, '0', true).errors.name!, /请输入规则名称/)
  })
})

describe('编辑器就近文案：保存状态与全量匹配提示', () => {
  it('保存状态三情形：新建默认停用，已有规则按当前状态说明保存后的变化', () => {
    assert.deepEqual(saveStateNote({ isNew: true, enabled: false }), { value: '保存后为停用状态', note: '可在规则列表中启用，启用后才参与匹配' })
    assert.deepEqual(saveStateNote({ isNew: false, enabled: true }), { value: '已启用', note: '保存后保持启用' })
    assert.deepEqual(saveStateNote({ isNew: false, enabled: false }), { value: '已停用', note: '保存后保持停用' })
  })
  it('全量匹配提示四分支：空白新建不提示，填过又清空才提示，启用时警示', () => {
    assert.equal(allEventsNotice({ matchesAll: false, touched: true, isNew: true, enabled: false }), null)
    // 空白新建表单不默认显示提示；该判定先于启用分支
    assert.equal(allEventsNotice({ matchesAll: true, touched: false, isNew: true, enabled: false }), null)
    assert.equal(allEventsNotice({ matchesAll: true, touched: false, isNew: true, enabled: true }), null)
    assert.deepEqual(allEventsNotice({ matchesAll: true, touched: true, isNew: true, enabled: false }),
      { variant: 'info', text: '这条规则没有匹配条件，启用后会处理前面规则未匹配的所有事件' })
    assert.deepEqual(allEventsNotice({ matchesAll: true, touched: false, isNew: false, enabled: false }),
      { variant: 'info', text: '这条规则没有匹配条件，启用后会处理前面规则未匹配的所有事件' })
    assert.deepEqual(allEventsNotice({ matchesAll: true, touched: true, isNew: false, enabled: true }),
      { variant: 'warning', text: '这条规则没有匹配条件，会处理前面规则未匹配的所有事件' })
  })
})

describe('草稿基线与放弃确认文案', () => {
  it('预填草稿以预填值为基线不算脏；导入草稿一律视为未保存', () => {
    const draft = draftFromTrace({ title: '外部标题', source: { kind: 'notification', system: '监控中心' } }, 4)
    assert.equal(draftBaseline('prefilled', draft, []), draftSnapshot(draft, []))
    assert.equal(draftBaseline('imported', draft, []), '')
    assert.equal(draftBaseline('rule', draft, []), draftSnapshot(draft, []))
    assert.deepEqual(JSON.parse(draftSnapshot(draft, [])), { form: draft, fieldEquals: [] })
  })
  it('放弃确认按草稿来源说明会丢什么', () => {
    assert.equal(exitLossDescription('policy'), '离开后将丢失本次对研判提示词的修改')
    assert.equal(exitLossDescription('import'), '离开后将丢弃粘贴的规则草稿')
    assert.equal(exitLossDescription('new'), '离开后将丢失本次填写的全部内容')
    assert.equal(exitLossDescription('edit', '线上告警路由'), '离开后将丢失对「线上告警路由」的修改')
  })
})

describe('事件预填：白名单草稿与样例', () => {
  it('草稿默认停用、名称留空，仅复制来源身份字段，不携带外部标题正文', () => {
    const draft = draftFromTrace({ title: '外部标题', source: { kind: 'notification', system: '监控中心', ref: 'ref-1' }, untrustedOriginal: { title: '外部标题', body: '机密正文' } }, 4)
    assert.equal(draft.enabled, false)
    assert.equal(draft.name, '')
    assert.deepEqual(draft.match, { sourceKind: 'notification', sourceSystem: '监控中心' })
    assert.equal(draft.position, 4)
    assert.equal(draft.titleTemplate, '{{ title }}')
    assert.equal(draft.descriptionTemplate, '{{ body }}')
    assert.equal(draft.priority, 'medium')
    assert.equal(draft.binding, null)
  })
  it('来源字段按字符数截断到服务端上限，缺失来源得到空条件', () => {
    const long = draftFromTrace({ source: { kind: 'k'.repeat(50), system: 's'.repeat(300) } }, 0)
    assert.equal(long.match.sourceKind?.length, 40)
    assert.equal(long.match.sourceSystem?.length, 255)
    assert.deepEqual(draftFromTrace({}, 0).match, {})
  })
  it('样例优先取原始载荷并美化；超限载荷顶层长字符串浅截断且仍为合法 JSON', () => {
    assert.equal(sampleFromTrace({ untrustedOriginal: { title: '告警', count: 2 } }), '{\n  "title": "告警",\n  "count": 2\n}')
    assert.equal(sampleFromTrace({ untrustedOriginal: { body: 'x'.repeat(600) } }), `{\n  "body": "${'x'.repeat(600)}"\n}`)
    const sample = sampleFromTrace({ untrustedOriginal: { title: 't', body: 'x'.repeat(21000) } })
    assert.ok(sample.includes('…'))
    assert.ok(!sample.includes('x'.repeat(600)))
    assert.doesNotThrow(() => JSON.parse(sample))
  })
  it('非对象或缺失载荷回退到标题样例，不把外部正文作为正文样例', () => {
    assert.deepEqual(JSON.parse(sampleFromTrace({ title: '外部标题', untrustedOriginal: '纯文本正文' })), { title: '外部标题', body: '' })
    assert.deepEqual(JSON.parse(sampleFromTrace({})), { title: '示例标题', body: '' })
  })
  it('默认样例常量与编辑器空白起点一致', () => {
    assert.equal(DEFAULT_SAMPLE, '{"title":"示例标题","body":"示例正文"}')
    assert.doesNotThrow(() => parsePreviewSample(DEFAULT_SAMPLE))
  })
})

describe('规则 JSON：中文语法定位', () => {
  it('字段精确匹配与草稿的语法错误含行列且不泄漏引擎英文', () => {
    assert.throws(() => parseRuleJson('{\n "title": }', '样例事件'), /^Error: 样例事件 JSON 格式不正确：第 2 行第 \d+ 列$/)
    assert.match(validate({}, '[\n {"field": }]').errors.fieldEquals!, /字段精确匹配 JSON 格式不正确：第 2 行第 \d+ 列/)
  })
  it('样例只接受对象，合法对象保留原值', () => {
    assert.deepEqual(parsePreviewSample('{"title":"告警","count":2}'), { title: '告警', count: 2 })
    for (const text of ['null', '[]', '"title"', 'true']) assert.throws(() => parsePreviewSample(text), /样例事件 JSON 须为对象/)
  })
})
