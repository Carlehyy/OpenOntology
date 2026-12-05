import type { AutoLoopRuleCreate, AutoLoopRuleMatch } from '../../../api/autoloop.ts'

export type RuleFormField = 'name' | 'position' | 'sourceKind' | 'ingestKeyId' | 'sourceSystem' | 'channel' | 'titleContains' | 'bodyContains' | 'fieldEquals' | 'titleTemplate' | 'descriptionTemplate' | 'assignee' | 'pattern' | 'targetIssue' | 'sample'
export type RuleFormErrors = Partial<Record<RuleFormField, string>>
export type RuleFieldEqualsRow = { field: string; value: string }

/**
 * 匹配条件口径与服务端 routing.matches 同构，是列表条件摘要与编辑器提示的唯一定义：
 * 精确键只要不为 null 就是生效条件（空串同样收窄匹配，不推断为「全部」），
 * 包含键与 fieldEquals 为空时不收窄。binding 不是匹配键，不参与判定。
 */
const EXACT_MATCH_KEYS = ['sourceKind', 'ingestKeyId', 'sourceSystem', 'channel'] as const
const CONTAINS_MATCH_KEYS = ['titleContains', 'bodyContains'] as const
export type MatchKey = typeof EXACT_MATCH_KEYS[number] | typeof CONTAINS_MATCH_KEYS[number]
export type MatchCondition =
  | { key: MatchKey; value: string }
  | { key: 'fieldEquals'; value: RuleFieldEqualsRow[] }

/** 匹配条件名称：编辑器字段标签与列表条件摘要共用同一命名。 */
export const MATCH_LABEL = {
  sourceKind: '来源类型', ingestKeyId: '来源身份（已验证）', sourceSystem: '来源系统',
  channel: '渠道', titleContains: '标题包含', bodyContains: '正文包含', fieldEquals: '字段精确匹配',
} as const satisfies Record<MatchCondition['key'], string>

/**
 * 字段长度上限的单一事实源：校验文案与输入框 maxLength 共用一份常量，
 * 避免「输入框能一直输入、保存时才报超长」的口径分叉。
 */
export const FIELD_MAX_LENGTH = {
  name: 255, sourceKind: 40, ingestKeyId: 36, sourceSystem: 255, channel: 255,
  titleContains: 16384, bodyContains: 16384, titleTemplate: 16384, descriptionTemplate: 16384,
  assignee: 255, pattern: 256, targetIssue: 255, fieldEqualsField: 255, fieldEqualsValue: 16384, sample: 20000,
} as const

function textConditions(keys: readonly MatchKey[], match: AutoLoopRuleMatch, active: (value: string) => boolean): MatchCondition[] {
  const conditions: MatchCondition[] = []
  for (const key of keys) {
    const value = match[key]
    if (typeof value === 'string' && active(value)) conditions.push({ key, value })
  }
  return conditions
}

/** 生效中的匹配条件，顺序固定；空串条件原样返回，由展示方说明。 */
export function activeMatchConditions(match: AutoLoopRuleMatch): MatchCondition[] {
  const equals: MatchCondition[] = match.fieldEquals?.length ? [{ key: 'fieldEquals', value: match.fieldEquals }] : []
  return [...textConditions(EXACT_MATCH_KEYS, match, () => true), ...textConditions(CONTAINS_MATCH_KEYS, match, value => value.length > 0), ...equals]
}

/** 唯一的「匹配全部路由事件」判定：没有任何生效条件。 */
export function matchesAllEvents(match: AutoLoopRuleMatch): boolean {
  return activeMatchConditions(match).length === 0
}

/** 预览样例的空白起点：编辑器初始值与兜底路径共用，保证口径一致。 */
export const DEFAULT_SAMPLE = '{"title":"示例标题","body":"示例正文"}'

/** 事件预填的白名单视图：与 AutoLoopTraceDetail 结构兼容，但不引入其完整契约。 */
export interface RuleTraceSource {
  title?: string | null
  source?: { kind?: string | null; system?: string | null; ref?: string | null } | null
  untrustedOriginal?: unknown
}

/** 不向表单暴露 JS 引擎原文；定位以 JSON 解析器报告的位置为准。 */
export function parseRuleJson(text: string, label: string): unknown {
  try { return JSON.parse(text) }
  catch (error) {
    const message = error instanceof Error ? error.message : ''
    const location = /line (\d+) column (\d+)/.exec(message)
    const position = /position (\d+)/.exec(message)
    const before = text.slice(0, position ? Number(position[1]) : text.length)
    const line = location ? Number(location[1]) : before.split('\n').length
    const column = location ? Number(location[2]) : before.length - before.lastIndexOf('\n')
    throw new Error(`${label} JSON 格式不正确：第 ${line} 行第 ${column} 列`, { cause: error })
  }
}

/** 对齐 RuleCreate 的字段边界；服务端仍负责模板语法、关联模式等最终校验。 */
export function validateRuleForm(form: AutoLoopRuleCreate, fieldEquals: string, position: string, editing: boolean): { errors: RuleFormErrors; value?: AutoLoopRuleCreate } {
  const errors: RuleFormErrors = {}
  const length = (text: string) => Array.from(text).length
  const limit = (field: RuleFormField, text: string | null | undefined, max: number, label: string) => {
    if (text != null && length(text) > max) errors[field] = `${label}不能超过 ${max} 个字符`
  }
  if (!form.name.trim()) errors.name = '请输入规则名称'
  else limit('name', form.name, FIELD_MAX_LENGTH.name, '规则名称')
  if (!position.trim() || !Number.isSafeInteger(Number(position)) || Number(position) < 0) errors.position = '匹配顺序须为非负整数'
  for (const [key, label] of [
    ['sourceKind', '来源类型'], ['ingestKeyId', '来源身份'], ['sourceSystem', '来源系统'],
    ['channel', '渠道'], ['titleContains', '标题包含条件'], ['bodyContains', '正文包含条件'],
  ] as const) limit(key, form.match[key], FIELD_MAX_LENGTH[key], label)
  let fields: unknown
  try {
    fields = parseRuleJson(fieldEquals, '字段精确匹配')
    if (!Array.isArray(fields)) errors.fieldEquals = '字段精确匹配 JSON 须为数组，例如 [{"field":"severity","value":"high"}]'
    else if (fields.length > 50) errors.fieldEquals = '字段精确匹配最多填写 50 项'
    else {
      for (const [index, entry] of fields.entries()) {
        const label = `字段精确匹配第 ${index + 1} 行`
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)
          || Object.keys(entry).some(key => key !== 'field' && key !== 'value')
          || typeof entry.field !== 'string' || !entry.field.trim() || typeof entry.value !== 'string') {
          errors.fieldEquals = `${label}须为对象，只包含非空字符串的字段路径和字符串的等于值`; break
        }
        if (length(entry.field) > FIELD_MAX_LENGTH.fieldEqualsField || length(entry.value) > FIELD_MAX_LENGTH.fieldEqualsValue) {
          errors.fieldEquals = `${label}的字段路径最多 ${FIELD_MAX_LENGTH.fieldEqualsField} 个字符，等于值最多 ${FIELD_MAX_LENGTH.fieldEqualsValue} 个字符`; break
        }
      }
    }
  } catch (error) { errors.fieldEquals = (error as Error).message }
  if (!form.titleTemplate.length) errors.titleTemplate = '请输入标题模板'
  else limit('titleTemplate', form.titleTemplate, FIELD_MAX_LENGTH.titleTemplate, '标题模板')
  limit('descriptionTemplate', form.descriptionTemplate, FIELD_MAX_LENGTH.descriptionTemplate, '描述模板')
  limit('assignee', form.assignee, FIELD_MAX_LENGTH.assignee, '指派对象')
  limit('pattern', form.binding?.pattern, FIELD_MAX_LENGTH.pattern, '关联提取模式')
  limit('targetIssue', form.binding?.targetIssue, FIELD_MAX_LENGTH.targetIssue, '目标任务编号')
  if (Object.keys(errors).length) return { errors }
  return { errors, value: {
    ...form, name: form.name.trim(), position: Number(position), match: { ...form.match, fieldEquals: fields as AutoLoopRuleCreate['match']['fieldEquals'] },
    // PATCH 未提供字段会保留旧值；新建时仍沿用省略空指派的既有行为。
    assignee: form.assignee?.trim() || (editing ? null : undefined),
  } }
}

/** 结构化字段精确匹配行版本：行校验给出行输入文案，其余字段边界复用文本校验（负载仍为数组）。 */
export function validateRuleFormRows(form: AutoLoopRuleCreate, rows: readonly RuleFieldEqualsRow[], position: string, editing: boolean): { errors: RuleFormErrors; value?: AutoLoopRuleCreate } {
  if (rows.length > 50) return { errors: { fieldEquals: '字段精确匹配最多填写 50 项' } }
  for (const [index, row] of rows.entries()) {
    const label = `字段精确匹配第 ${index + 1} 行`
    if (!row || typeof row.field !== 'string' || !row.field.trim()) {
      return { errors: { fieldEquals: `${label}的字段路径不能为空` } }
    }
    if (typeof row.value !== 'string') {
      return { errors: { fieldEquals: `${label}的等于值须为文本` } }
    }
    if (Array.from(row.field).length > FIELD_MAX_LENGTH.fieldEqualsField || Array.from(row.value).length > FIELD_MAX_LENGTH.fieldEqualsValue) {
      return { errors: { fieldEquals: `${label}的字段路径最多 ${FIELD_MAX_LENGTH.fieldEqualsField} 个字符，等于值最多 ${FIELD_MAX_LENGTH.fieldEqualsValue} 个字符` } }
    }
  }
  // 行已全部合法，序列化为规范文本后走同一校验出口（该路径不会再产生 fieldEquals 错误）。
  return validateRuleForm({ ...form, match: { ...form.match, fieldEquals: [...rows] } }, JSON.stringify(rows), position, editing)
}

/** 保存状态两行文案：「保存后停用」这一预期差前置到表单，值与说明分开渲染。 */
export function saveStateNote({ isNew, enabled }: { isNew: boolean; enabled: boolean }): { value: string; note: string } {
  if (isNew) return { value: '保存后为停用状态', note: '可在规则列表中启用，启用后才参与匹配' }
  return enabled ? { value: '已启用', note: '保存后保持启用' } : { value: '已停用', note: '保存后保持停用' }
}

/**
 * 全量匹配提示：空白的新建表单不提示，「填过条件又清空」才提示；
 * 启用中的规则真的会吃掉所有未匹配事件，用警示变体。
 */
export function allEventsNotice({ matchesAll, touched, isNew, enabled }: { matchesAll: boolean; touched: boolean; isNew: boolean; enabled: boolean }): { variant: 'info' | 'warning'; text: string } | null {
  if (!matchesAll) return null
  if (isNew && !touched) return null
  return enabled
    ? { variant: 'warning', text: '这条规则没有匹配条件，会处理前面规则未匹配的所有事件' }
    : { variant: 'info', text: '这条规则没有匹配条件，启用后会处理前面规则未匹配的所有事件' }
}

/** 草稿序列化：脏判定与基线共用同一份字符串，避免两处各拼一份导致永远不相等。 */
export function draftSnapshot(form: AutoLoopRuleCreate, rows: readonly RuleFieldEqualsRow[]): string {
  return JSON.stringify({ form, fieldEquals: [...rows] })
}

/**
 * 草稿基线：导入的草稿一律视为未保存（沿用既有行为，用户须审阅后显式保存）；
 * 「按此事件建规则」的预填草稿以预填值为基线，未改动时不构成修改。
 */
export function draftBaseline(source: 'rule' | 'imported' | 'prefilled', form: AutoLoopRuleCreate, rows: readonly RuleFieldEqualsRow[]): string {
  return source === 'imported' ? '' : draftSnapshot(form, rows)
}

/** 放弃确认弹窗的描述：说清会丢什么，不同来源的草稿丢的东西不同。 */
export function exitLossDescription(kind: 'policy' | 'import' | 'new' | 'edit', ruleName?: string): string {
  if (kind === 'policy') return '离开后将丢失本次对研判提示词的修改'
  if (kind === 'import') return '离开后将丢弃粘贴的规则草稿'
  if (kind === 'edit') return `离开后将丢失对「${ruleName}」的修改`
  return '离开后将丢失本次填写的全部内容'
}

export function parsePreviewSample(text: string): Record<string, unknown> {
  const value = parseRuleJson(text, '样例事件')
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('样例事件 JSON 须为对象')
  return value as Record<string, unknown>
}

const SAMPLE_CHAR_LIMIT = 20000
const SAMPLE_STRING_LIMIT = 500

/** 事件样例：优先取原始载荷（限长、顶层超长字符串浅截断），回退只用事件标题，不携带外部正文。 */
export function sampleFromTrace(trace: RuleTraceSource): string {
  const original = trace.untrustedOriginal
  if (original && typeof original === 'object') {
    const text = JSON.stringify(original, null, 2) ?? ''
    if (text.length <= SAMPLE_CHAR_LIMIT) return text
    if (!Array.isArray(original)) {
      const trimmed: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(original)) {
        trimmed[key] = typeof value === 'string' && value.length > SAMPLE_STRING_LIMIT ? `${value.slice(0, SAMPLE_STRING_LIMIT)}…` : value
      }
      const trimmedText = JSON.stringify(trimmed, null, 2) ?? ''
      if (trimmedText.length <= SAMPLE_CHAR_LIMIT) return trimmedText
    }
  }
  const title = typeof trace.title === 'string' && trace.title.trim() ? trace.title.trim().slice(0, SAMPLE_STRING_LIMIT) : '示例标题'
  return JSON.stringify({ title, body: '' }, null, 2)
}

const boundText = (value: string, max: number) => Array.from(value).slice(0, max).join('')

/**
 * 事件预填草稿：只复制来源身份类白名单字段（sourceKind / sourceSystem）；
 * 标题、正文等外部内容不进入匹配条件与模板。名称留空、默认停用，
 * 保存前必须经用户检查（start/imported 路径本身也不会自动保存）。
 */
export function draftFromTrace(trace: RuleTraceSource, position: number): AutoLoopRuleCreate {
  const match: AutoLoopRuleCreate['match'] = {}
  if (trace.source?.kind) match.sourceKind = boundText(trace.source.kind, 40)
  if (trace.source?.system) match.sourceSystem = boundText(trace.source.system, 255)
  // 模板与优先级默认值与 autoloopLogic.newRule 保持一致；enabled 固定 false（预填不直接生效）。
  return { name: '', enabled: false, position, match, titleTemplate: '{{ title }}', descriptionTemplate: '{{ body }}', priority: 'medium', assignee: '', binding: null }
}
