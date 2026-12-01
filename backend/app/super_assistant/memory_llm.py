"""Hindsight 记忆专用 OpenAI 兼容端点（机器鉴权网关）。

Hindsight 独立进程的全部 LLM 调用经本端点回平台模型网关：模型固定别名
``oo-memory-default``（compose 部署值；Hindsight 侧不按 bank 覆写 llm_model，
其 config PATCH 对静态字段返回 400，动态 owner 别名不可行）。网关把别名解析
为**平台唯一**的记忆提炼模型：单例行 ``SuperAssistantMemoryModelSetting``
（管理员选定、对全部用户生效）。未选型 → 503 配置缺失；所指模型配置停用、
类型不是 llm 或 provider 不受支持 → 显式拒绝。任何失败都不回退、不任意选
别的模型。模型是平台级的，与请求来自哪个用户的 bank 无关：请求面不携带也
不解析 owner，日志只记模型配置 id。复用 llm_gateway 的调用记录、脱敏错误与
usage；不接受请求侧的 model_config_id/base_url/api_key。平台鉴权与 bank
隔离由 Hindsight 侧保留。

挂载（main.py）：``include_router(memory_llm.router,
prefix="/api/v2/super-assistant")``。无会话鉴权，仅共享 Bearer token
（``settings.hindsight_service_token``，空值 = 端点禁用 503）；调用方仅
部署内网 Hindsight 服务。日志与 ModelCallLog 均不含请求正文与密钥。

请求面对齐 Hindsight 固定源码 openai_compatible_llm.call 的非流式面；
未知字段 422（extra=forbid）、不支持组合 400，绝不默默丢字段。解析失败
一律显式报错，不回退默认模型；api_base 指回本端点即拒绝（防模型回环）。

``get_memory_model_config`` 是「平台记忆模型是否可用」的唯一判定，自动沉淀
的写入闸门、状态页与本网关共用，三处结论一致。
"""
from __future__ import annotations

import json
import logging
import secrets
import threading
import time
import uuid
from typing import Any, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.deps import get_db
from app.model_configs.connectivity_service import safe_test_error
from app.model_configs.llm_gateway import (
    LLMError,
    _safe_error_message,
    chat as gateway_chat,
)
from app.model_configs.models import ModelConfig
from app.model_configs.selector import llm_call_kwargs
from app.shared.config import settings
from app.super_assistant.memory_models import SuperAssistantMemoryModelSetting

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/internal/memory/v1")

# 固定模型别名（compose 部署值）；由平台唯一的记忆模型单例行决定真实模型。
MEMORY_MODEL_ALIAS = "oo-memory-default"

# 初期仅支持 OpenAI 兼容协议 provider（anthropic 分支无结构化透传）。
ALLOWED_PROVIDERS = ("openai", "compatible")

# 平台记忆模型解析失败码（网关 OpenAI 错误 envelope 的 ``code``，属机器
# 契约，调用方据此区分处置，改名等同破坏性变更）：
# - MODEL_UNCONFIGURED：管理员尚未选择平台记忆模型（503，配置后自愈）；
# - MODEL_NOT_FOUND：所选模型配置被删除或停用（404）；
# - MODEL_PROVIDER_UNSUPPORTED：所选 provider 不在允许集合（400）。
MODEL_UNCONFIGURED = "memory_model_unconfigured"
MODEL_NOT_FOUND = "model_not_found"
MODEL_PROVIDER_UNSUPPORTED = "provider_unsupported"
_MODEL_FAILURES: dict[str, tuple[int, str]] = {
    MODEL_UNCONFIGURED: (503, "server_error"),
    MODEL_NOT_FOUND: (404, "invalid_request_error"),
    MODEL_PROVIDER_UNSUPPORTED: (400, "invalid_request_error"),
}

# 并发闸门：探针与正式调用共用，超限立即快速失败不排队。
_MAX_CONCURRENT_CALLS = 4
_CALL_SEMAPHORE = threading.BoundedSemaphore(_MAX_CONCURRENT_CALLS)

# Hindsight 自带重试预算；网关层单次尝试，避免「Hindsight × 网关」重试相乘。
_GATEWAY_RETRY_MAX_ATTEMPTS = 1
_CALL_TIMEOUT_SECONDS = 120

# 请求大小闸门：messages 正文 + response_format（schema 可能很大）合计。
_MAX_MESSAGES = 256
_MAX_TOTAL_CONTENT_CHARS = 400_000

# 能力探针预算：样例答案只有 1 个 token，但推理模型把思维链计入
# max_tokens（glm-5.3 实测探针 reasoning ~112 token、总用量 119），64 会让
# 样例以 finish_reason=length 截断、被误判为不支持。512 给思维链留足余量
# 同时保持小样例；实测探针 <6s 完成，30s 超时无需放大。
_PROBE_MAX_TOKENS = 512
_PROBE_TIMEOUT_SECONDS = 30

_LOOP_BACK_PATH_MARK = "/internal/memory/"


def _error_response(status_code: int, message: str, err_type: str,
                    code: str | None = None, param: str | None = None) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={
        "error": {"message": message, "type": err_type, "param": param, "code": code},
    })


class _ExplicitBadRequest(Exception):
    """请求语义不支持（stream=true 等）——转 400，与 schema 422 区分。"""


class _ChatMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["system", "user", "assistant"]
    content: str


class _ChatCompletionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: str = Field(min_length=1, max_length=128)
    messages: list[_ChatMessage] = Field(min_length=1, max_length=_MAX_MESSAGES)
    response_format: dict[str, Any] | None = None
    temperature: float | None = Field(default=None, ge=0.0, le=2.0)
    top_p: float | None = Field(default=None, ge=0.0, le=1.0)
    seed: int | None = None
    max_tokens: int | None = Field(default=None, ge=1, le=1_000_000)
    max_completion_tokens: int | None = Field(default=None, ge=1, le=1_000_000)
    stream: bool | None = False


def _validate_response_format(value: dict[str, Any]) -> dict[str, Any]:
    """只放行 Hindsight 实际发送的两种结构化输出形态，其余显式拒绝。"""
    rf_type = value.get("type")
    if rf_type == "json_object":
        if set(value) - {"type"}:
            raise _ExplicitBadRequest(
                "response_format json_object 仅接受 type 字段，多余字段不被支持")
        return value
    if rf_type == "json_schema":
        inner = value.get("json_schema")
        if not isinstance(inner, dict) or not isinstance(inner.get("schema"), dict):
            raise _ExplicitBadRequest(
                "response_format json_schema 需要 json_schema.schema 对象")
        return value
    raise _ExplicitBadRequest(
        f"不支持的 response_format.type={rf_type!r}：仅支持 json_schema / json_object")


def _check_service_token(authorization: str | None) -> JSONResponse | None:
    """共享 token 校验；返回错误响应或 None（通过）。

    空配置 = 服务禁用；空 Bearer 一律拒绝，避免空 token 与空配置相等。
    """
    expected = str(settings.hindsight_service_token or "")
    if not expected:
        return _error_response(
            503, "memory llm 服务未启用（hindsight_service_token 未配置）",
            "server_error", "service_disabled")
    scheme, _, token = (authorization or "").partition(" ")
    token = token.strip()
    if scheme.lower() != "bearer" or not token or not secrets.compare_digest(
            token, expected):
        return _error_response(401, "无效的 memory 服务凭证", "unauthorized", "invalid_token")
    return None


class _ModelResolutionError(Exception):
    """alias 解析失败；携带 OpenAI 风格错误部件。"""

    def __init__(self, status_code: int, message: str, err_type: str, code: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        self.err_type = err_type
        self.code = code


def resolve_memory_model(db: Session) -> tuple[ModelConfig | None, str | None]:
    """解析平台唯一记忆模型：可用返回 ``(config, None)``，否则 ``(None, 失败码)``。

    静态判定四项：单例行存在且已选型、模型配置存在且启用、类型为 llm、
    provider 属于 ``ALLOWED_PROVIDERS``。任一不满足即失败——不回退到默认
    模型或其他用户的历史选择，也不读取每用户设置里的旧 ``model_config_id``。
    """
    setting = db.get(
        SuperAssistantMemoryModelSetting, SuperAssistantMemoryModelSetting.DEFAULT_ID,
    )
    if setting is None or not setting.model_config_id:
        return None, MODEL_UNCONFIGURED
    config = db.get(ModelConfig, setting.model_config_id)
    if config is None or not config.enabled or (config.config_type or "llm") != "llm":
        return None, MODEL_NOT_FOUND
    if str(config.provider or "").lower() not in ALLOWED_PROVIDERS:
        return None, MODEL_PROVIDER_UNSUPPORTED
    return config, None


def get_memory_model_config(db: Session) -> ModelConfig | None:
    """平台唯一记忆提炼模型；未配置或已失效返回 ``None``。

    自动沉淀的写入闸门、记忆状态与记忆网关共用本判定。不抛异常、不回退、
    不猜测其他模型；密钥可解密性与模型名在真正发起调用时才校验。
    """
    return resolve_memory_model(db)[0]


def _model_failure(failure: str, db: Session) -> _ModelResolutionError:
    """把 ``resolve_memory_model`` 的失败码展开为带可读消息的网关错误。

    所需行在 ``resolve_memory_model`` 里已加载进会话 identity map，这里的
    ``db.get`` 不再发查询；行缺失（配置被删）时消息如实写 None。
    """
    status_code, err_type = _MODEL_FAILURES[failure]
    setting = db.get(
        SuperAssistantMemoryModelSetting, SuperAssistantMemoryModelSetting.DEFAULT_ID,
    )
    model_config_id = setting.model_config_id if setting is not None else None
    if failure == MODEL_UNCONFIGURED:
        message = "平台尚未配置记忆模型，请管理员在记忆设置中选择"
    elif failure == MODEL_NOT_FOUND:
        message = f"平台记忆模型配置不存在或已停用（{model_config_id}）"
    else:
        config = db.get(ModelConfig, model_config_id) if model_config_id else None
        provider = config.provider if config is not None else None
        message = f"记忆模型仅支持 openai/compatible provider，当前为 {provider!r}"
    return _ModelResolutionError(status_code, message, err_type, failure)


def _resolve_call_kwargs(db: Session, alias: str) -> dict[str, Any]:
    """把固定 alias 解析为平台记忆模型的调用参数；fail-closed。

    模型取自平台级单例设置，不从请求正文推断；模型是平台级的，不存在
    按用户的 owner。返回值只有调用参数（含 ``model_config_id``，供日志归因）。
    """
    if alias != MEMORY_MODEL_ALIAS:
        raise _ModelResolutionError(
            404, f"未知模型 {alias!r}：memory 网关仅接受固定别名 "
                 f"{MEMORY_MODEL_ALIAS!r}",
            "invalid_request_error", "model_not_found")

    config, failure = resolve_memory_model(db)
    if config is None or failure is not None:
        raise _model_failure(failure or MODEL_UNCONFIGURED, db)

    try:
        call_kwargs = llm_call_kwargs(config)
    except ValueError as exc:  # 密钥解密失败等：显式报错，不回退
        raise _ModelResolutionError(
            500, str(exc), "server_error", "model_config_error") from exc
    if not call_kwargs:
        raise _ModelResolutionError(
            500, "记忆模型配置缺少模型名", "server_error", "model_config_error")

    api_base = str(call_kwargs.get("api_base") or "")
    if api_base and _LOOP_BACK_PATH_MARK in (urlsplit(api_base).path or ""):
        raise _ModelResolutionError(
            400, "记忆模型的 api_base 指回本 memory 端点，禁止模型回环",
            "invalid_request_error", "model_loop_forbidden")

    call_kwargs["timeout_seconds"] = _CALL_TIMEOUT_SECONDS
    call_kwargs["retry_max_attempts"] = _GATEWAY_RETRY_MAX_ATTEMPTS
    return call_kwargs


def _usage_counts(result: dict[str, Any]) -> tuple[int, int] | None:
    """提取上游真实 usage；缺失/非法返回 None（调用方显式报错，不伪造零）。"""
    usage = result.get("usage") or {}
    prompt = usage.get("inputTokens")
    completion = usage.get("outputTokens")
    if isinstance(prompt, bool) or isinstance(completion, bool):
        return None
    if isinstance(prompt, int) and isinstance(completion, int) \
            and prompt >= 0 and completion >= 0:
        return prompt, completion
    return None


def _openai_chat_response(alias: str, result: dict[str, Any],
                          prompt_tokens: int, completion_tokens: int) -> dict[str, Any]:
    message: dict[str, Any] = {"role": "assistant", "content": result.get("content")}
    tool_calls = result.get("tool_calls") or []
    if tool_calls:
        message["tool_calls"] = [{
            "id": tc.get("id") or f"call_{index}",
            "type": "function",
            "function": {
                "name": tc.get("name"),
                "arguments": json.dumps(tc.get("arguments") or {}, ensure_ascii=False),
            },
        } for index, tc in enumerate(tool_calls)]
    # finish_reason 原样透传（截断=length 不伪装 stop）；上游缺失按协议缺省 stop。
    return {
        "id": f"chatcmpl-mem-{uuid.uuid4().hex}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": alias,
        "choices": [{
            "index": 0,
            "message": message,
            "finish_reason": result.get("finish_reason") or "stop",
        }],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        },
    }


def _request_size_chars(request: _ChatCompletionRequest) -> int:
    total = sum(len(m.content) for m in request.messages)
    if request.response_format is not None:
        total += len(json.dumps(request.response_format, ensure_ascii=False))
    return total


@router.post("/chat/completions")
def memory_chat_completions(
    request: _ChatCompletionRequest,
    db: Session = Depends(get_db),
    authorization: str | None = Header(default=None, alias="Authorization"),
) -> JSONResponse:
    gate = _check_service_token(authorization)
    if gate is not None:
        return gate

    try:
        if request.stream:
            raise _ExplicitBadRequest("memory 端点仅支持非流式调用（stream=false）")
        if request.max_tokens is not None and request.max_completion_tokens is not None:
            raise _ExplicitBadRequest(
                "max_tokens 与 max_completion_tokens 只能提供其中一个")
        response_format = (
            _validate_response_format(request.response_format)
            if request.response_format is not None else None)
        total_chars = _request_size_chars(request)
        if total_chars > _MAX_TOTAL_CONTENT_CHARS:
            raise _ExplicitBadRequest(
                f"请求过大（{total_chars} 字符 > {_MAX_TOTAL_CONTENT_CHARS}），请拆分输入")
    except _ExplicitBadRequest as exc:
        return _error_response(400, str(exc), "invalid_request_error", "unsupported_request")

    try:
        call_kwargs = _resolve_call_kwargs(db, request.model)
    except _ModelResolutionError as exc:
        logger.warning("memory llm alias 解析失败 model=%s code=%s",
                       request.model, exc.code)
        return _error_response(exc.status_code, exc.message, exc.err_type, exc.code)
    # 模型是平台级的：日志只按模型配置 id 归因，不伪造 bank/owner。
    model_config_id = call_kwargs.get("model_config_id")

    if not _CALL_SEMAPHORE.acquire(blocking=False):
        return _error_response(
            429, "memory llm 并发已满，请稍后重试", "rate_limit_error", "concurrency_limit")
    started = time.monotonic()
    try:
        result = gateway_chat(
            call_kwargs,
            [m.model_dump() for m in request.messages],
            [],
            response_format=response_format,
            temperature=request.temperature,
            max_tokens=request.max_tokens,
            max_completion_tokens=request.max_completion_tokens,
            seed=request.seed,
            top_p=request.top_p,
            return_finish_reason=True,
        )
    except LLMError as exc:
        logger.warning("memory llm 上游失败 model_config=%s latency_ms=%d",
                       model_config_id, int((time.monotonic() - started) * 1000))
        return _error_response(
            502, _safe_error_message(str(exc)) or "上游 LLM 调用失败",
            "upstream_error", "llm_error")
    except Exception as exc:  # noqa: BLE001 — 网关端点统一收口，消息脱敏后返回
        logger.warning("memory llm 调用异常 model_config=%s error=%s",
                       model_config_id, type(exc).__name__)
        return _error_response(
            502, _safe_error_message(str(exc)) or "上游 LLM 调用失败",
            "upstream_error", "llm_error")
    finally:
        _CALL_SEMAPHORE.release()

    usage = _usage_counts(result)
    if usage is None:
        # 选型探针已要求 usage；运行期缺失属上游异常，显式报错不伪造成零消耗。
        logger.warning("memory llm 上游未返回 usage model_config=%s", model_config_id)
        return _error_response(
            502, "上游模型未返回可用 usage，拒绝以零消耗伪账返回",
            "upstream_error", "usage_missing")

    prompt_tokens, completion_tokens = usage
    logger.info(
        "memory llm call model_config=%s model=%s finish=%s in=%d out=%d latency_ms=%d",
        model_config_id, request.model, result.get("finish_reason"),
        prompt_tokens, completion_tokens,
        int((time.monotonic() - started) * 1000))
    return JSONResponse(content=_openai_chat_response(
        request.model, result, prompt_tokens, completion_tokens))


# ---------------------------------------------------------------------------
# 模型能力探针（memory_router 保存平台记忆模型时调用；仅管理员可达，鉴权由
# 调用方在发起探针之前完成——探针会产生真实模型调用，不得被非管理员触发）
# ---------------------------------------------------------------------------

_PROBE_SCHEMA = {
    "type": "object",
    "properties": {"ok": {"type": "boolean"}},
    "required": ["ok"],
    "additionalProperties": False,
}

_STRUCTURED_UNSUPPORTED_HINTS = ("response_format", "json_schema", "json_object")


def validate_memory_model(db: Session, model_config_id: str) -> dict[str, Any]:
    """校验给定模型配置可作为平台记忆模型：静态检查 + 一次小样例结构化探测。

    返回 ``{"ok", "code", "message"}``，成功附 ``"usage"`` 证据。不回退、
    不落 last_test_*；错误消息脱敏。探针与正式调用共用并发闸门与网关
    重试上限（单次尝试），样例必须完整返回精确 ``{"ok": true}`` 且不被
    截断，否则不算能力通过。
    """
    def result(ok: bool, code: str, message: str, **extra: Any) -> dict[str, Any]:
        payload: dict[str, Any] = {"ok": ok, "code": code, "message": message}
        payload.update(extra)
        return payload

    config = db.get(ModelConfig, model_config_id) if model_config_id else None
    if config is None:
        return result(False, "MODEL_NOT_FOUND", "模型配置不存在")
    if not config.enabled or (config.config_type or "llm") != "llm":
        return result(False, "MODEL_NOT_FOUND", "模型配置已停用或类型不是 llm")
    if str(config.provider or "").lower() not in ALLOWED_PROVIDERS:
        return result(
            False, "PROVIDER_UNSUPPORTED",
            f"记忆模型仅支持 openai/compatible provider，当前为 {config.provider!r}")

    api_base = str(config.api_base or "")
    if api_base and _LOOP_BACK_PATH_MARK in (urlsplit(api_base).path or ""):
        return result(
            False, "MODEL_LOOP_FORBIDDEN",
            "模型 api_base 指回本 memory 端点，会造成模型回环，禁止选择")

    try:
        call_kwargs = llm_call_kwargs(config)
    except ValueError as exc:
        return result(False, "KEY_DECRYPT_FAILED", str(exc))
    if not call_kwargs:
        return result(False, "MODEL_NAME_MISSING", "模型配置缺少模型名")
    call_kwargs["timeout_seconds"] = _PROBE_TIMEOUT_SECONDS
    call_kwargs["retry_max_attempts"] = _GATEWAY_RETRY_MAX_ATTEMPTS

    if not _CALL_SEMAPHORE.acquire(blocking=False):
        return result(False, "CONCURRENCY_LIMIT", "memory llm 并发已满，请稍后重试")
    try:
        try:
            probe = gateway_chat(
                call_kwargs,
                [{"role": "user", "content": 'Return exactly this JSON object: {"ok": true}'}],
                [],
                response_format={
                    "type": "json_schema",
                    "json_schema": {
                        "name": "memory_model_probe",
                        "strict": True,
                        "schema": _PROBE_SCHEMA,
                    },
                },
                temperature=0.0,
                max_tokens=_PROBE_MAX_TOKENS,
                return_finish_reason=True,
            )
        except Exception as exc:  # noqa: BLE001 — 探针统一收口，映射为可读错误
            message = str(exc)
            if any(hint in message.lower() for hint in _STRUCTURED_UNSUPPORTED_HINTS):
                return result(
                    False, "STRUCTURED_OUTPUT_UNSUPPORTED",
                    "模型拒绝了 json_schema 结构化输出，无法作为记忆模型")
            code, readable = safe_test_error(exc)
            return result(False, code, readable)
    finally:
        _CALL_SEMAPHORE.release()

    content = probe.get("content")
    if not content or not isinstance(content, str):
        return result(False, "EMPTY_CONTENT", "模型未返回任何内容")
    if probe.get("finish_reason") == "length":
        return result(
            False, "STRUCTURED_OUTPUT_TRUNCATED",
            "探测样例被截断（finish_reason=length），无法验证结构化输出能力")
    try:
        parsed = json.loads(content)
    except json.JSONDecodeError:
        return result(
            False, "STRUCTURED_OUTPUT_UNSUPPORTED",
            "模型在 json_schema 约束下未返回合法 JSON，无法作为记忆模型")
    if not isinstance(parsed, dict) or parsed.get("ok") is not True \
            or set(parsed) != {"ok"}:
        return result(
            False, "STRUCTURED_OUTPUT_INVALID",
            '模型未按 json_schema 约束返回精确的 {"ok": true}')

    usage = _usage_counts(probe)
    if usage is None:
        return result(
            False, "USAGE_MISSING",
            "模型未返回可用的 token 用量（usage），无法核算记忆调用成本")

    return result(
        True, "OK", "结构化 JSON 输出与用量返回验证通过",
        usage={
            "prompt_tokens": usage[0],
            "completion_tokens": usage[1],
            "total_tokens": usage[0] + usage[1],
        })
