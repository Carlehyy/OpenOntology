/** DSH（DeepSeek Harness）会话的主工作台侧纯逻辑：
 *  Run 状态到聊天消息的映射、活跃 Run 定位与服务端消息合并。
 *  订阅与派发编排（SSE 循环、幂等提交）在 SuperAssistantPage 内，
 *  这里只放可单测的纯函数。 */
import type { KernelRunStatus, SuperMessage } from '@/api/superAssistant'
import type { StreamOverlay } from './components/chatTranscript'

/** Run 终态：进入终态后不再订阅，消息以服务端投影为准 */
export const KERNEL_RUN_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'cancelled', 'expired', 'completed', 'failed',
])

/** DSH Run 状态 → 聊天消息状态：非终态一律按流式呈现（含 queued/cancelling）；
 *  failed 与 expired（真实截止时间到点）都按错误如实呈现，绝不显示为成功或用户停止 */
export function dshRunMessageStatus(status: KernelRunStatus): SuperMessage['status'] {
  if (KERNEL_RUN_TERMINAL_STATUSES.has(status)) {
    if (status === 'completed') return 'complete'
    if (status === 'failed' || status === 'expired') return 'error'
    return 'cancelled'
  }
  return 'streaming'
}

/** 会话的活跃 Run：非终态即活跃（一会话最多一活跃 Run；列表按时间倒序取首个） */
export function findActiveKernelRun<T extends { status: KernelRunStatus }>(runs: T[]): T | null {
  return runs.find(run => !KERNEL_RUN_TERMINAL_STATUSES.has(run.status)) ?? null
}

/** DSH 活跃 Run 的本地助手行 id：同一 Run 重入/刷新后保持稳定，
 *  服务端最终行落库后由 mergeDshServerMessages 让位 */
export function dshOverlayMessageId(runId: string): string {
  return `dsh-run-${runId}`
}

/** 发送中的乐观临时行（提交被接受前）：Run 接受后由服务端行 + 活跃 Run 行替换 */
export function stripDshTempMessages(messages: SuperMessage[]): SuperMessage[] {
  return messages.filter(item => !item.id.startsWith('dsh-user-') && !item.id.startsWith('dsh-assistant-'))
}

export interface DshOverlayMeta {
  conversationId: string
  /** 活跃 Run 的创建时间：合成行的 created_at，重入前后保持一致 */
  createdAt: string
}

/** 把活跃 Run 的本地缓冲合成为助手行（DSH 服务端在 Run 完成前只投影用户消息） */
export function dshAssistantRow(overlay: StreamOverlay, meta: DshOverlayMeta): SuperMessage {
  return {
    id: overlay.messageId,
    conversation_id: meta.conversationId,
    role: 'assistant',
    content: overlay.content,
    status: overlay.status,
    steps: [],
    token_usage: overlay.tokenUsage ?? {},
    created_at: meta.createdAt,
  }
}

const DSH_MODEL_UNAVAILABLE_TEXT = '会话绑定的模型已不可用，请重新选择模型'

/** DSH 失败 wait_reason 机器码 → 展示文案；未知码原样带出。
 *  failed 绝不显示为「已停止」——引擎失败与用户停止是不同事实。 */
const DSH_WAIT_REASON_LABELS: Record<string, string> = {
  engine_failed: '引擎执行失败',
  engine_unavailable: '引擎不可用',
  engine_access_revoked: '引擎访问已收回',
  engine_interrupted: '引擎中断',
  engine_stop_unconfirmed: '停止结果未确认',
  dsh_model_unavailable: DSH_MODEL_UNAVAILABLE_TEXT,
}

export function dshWaitReasonText(reason: string | null | undefined): string | null {
  if (!reason) return null
  return DSH_WAIT_REASON_LABELS[reason] ?? reason
}

/** 防御性终态本地行：服务端终行（dsh-run-<runId>）尚未可见时如实呈现。
 *  failed 走错误文案（含机器码翻译）；expired 按真实截止时间到点标注——
 *  两者都绝不显示为「已停止」或成功。 */
export function dshTerminalFallbackRow(
  conversationId: string,
  runId: string,
  createdAt: string,
  status: KernelRunStatus,
  waitReason: string | null,
): SuperMessage {
  const shared = {
    id: dshOverlayMessageId(runId),
    conversation_id: conversationId,
    role: 'assistant' as const,
    steps: [],
    token_usage: {},
    created_at: createdAt,
  }
  if (status === 'failed') {
    const reason = dshWaitReasonText(waitReason)
    return { ...shared, content: `生成失败${reason ? `（${reason}）` : ''}`, status: 'error' as const }
  }
  if (status === 'expired') {
    return { ...shared, content: '任务已过期（到达截止时间）', status: 'error' as const }
  }
  return { ...shared, content: '', status: 'cancelled' as const }
}

/**
 * DSH 会话的服务端消息合并：服务端列表是持久化事实源，活跃 Run 的实时文本
 * 以本地 overlay 行追加在末尾呈现（区别于旧聊天流把 overlay 叠回服务端
 * streaming 占位——DSH 在 Run 完成前不落助手占位行）。
 * 终态后服务端以同一 id（dsh-run-<runId>）持久化助手行：此时 overlay 让位，
 * 避免同一 Run 的回复出现两条重复行。
 */
export function mergeDshServerMessages(
  server: SuperMessage[],
  overlay: StreamOverlay | undefined,
  meta: DshOverlayMeta | null,
): SuperMessage[] {
  if (!overlay || !meta) return server
  const cleaned = stripDshTempMessages(server)
  if (cleaned.some(item => item.id === overlay.messageId)) return cleaned
  return [...cleaned, dshAssistantRow(overlay, meta)]
}

/** 从原始启用 LLM 集合按服务端兼容 id 过滤 DSH 可选模型。
 *  与 builtin 下拉的关键差异（刻意为之）：不做 usage-tags 过滤、全集回退，
 *  也不挑默认项——DSH 会话模型必须由用户显式选择，目录未给出（null/undefined）
 *  或列表为空时即无可用模型。 */
export function selectDshCompatibleModels<T extends { id: string }>(
  rawModels: readonly T[],
  compatibleIds: readonly string[] | null | undefined,
): T[] {
  if (!compatibleIds) return []
  const ids = new Set(compatibleIds)
  return rawModels.filter(model => ids.has(model.id))
}

/** DSH 会话模型选择状态：
 *  - eligible：已绑定/已选择且在当前兼容集内（可发送、可派发排队追问）；
 *  - missing：尚未选择（新建视图必须显式选择，无默认回落）；
 *  - unavailable：已绑定但不在兼容集（目录变更/配置停用），可读历史可停止，
 *    新发送被阻止，需重选后恢复。 */
export type DshModelChoiceState = 'eligible' | 'missing' | 'unavailable'

export function dshModelChoiceState(
  boundModelId: string | null | undefined,
  compatibleModels: ReadonlyArray<{ id: string }>,
): DshModelChoiceState {
  if (!boundModelId) return 'missing'
  return compatibleModels.some(model => model.id === boundModelId) ? 'eligible' : 'unavailable'
}

/** DSH 模型契约相关机器码 → 展示文案；未知码原样带出，空码给 null
 *  （调用方回落通用错误文案）。 */
const DSH_MODEL_ERROR_LABELS: Record<string, string> = {
  dsh_model_unavailable: DSH_MODEL_UNAVAILABLE_TEXT,
  dsh_requires_ontology_and_model: 'DSH 会话需绑定本体并选择模型',
  dsh_requires_model: '请先选择会话模型',
  engine_run_in_progress: '任务进行中，请稍后再试',
}

export function dshModelErrorText(code: string | null | undefined): string | null {
  if (!code) return null
  return DSH_MODEL_ERROR_LABELS[code] ?? code
}

/** 从 API 错误负载中取字符串 detail（FastAPI 机器码所在），无则 null */
export function errorDetailCode(error: unknown): string | null {
  const detail = (error as { detail?: unknown } | null | undefined)?.detail
  return typeof detail === 'string' && detail ? detail : null
}
