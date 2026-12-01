"""Hindsight 记忆网关（memory_llm）专项测试。

覆盖：机器鉴权（token compare_digest/空值禁用）、请求 schema（extra=forbid
不默默丢字段）、alias→平台唯一记忆模型的解析（fail-closed 不回退；每用户
的旧 model_config_id 不参与解析）、usage/finish_reason 透传（截断不得伪装
stop）、并发闸门与脱敏错误，以及 validate_memory_model 能力探针与
get_memory_model_config 可用性判定。LLM 网关一律打桩
（memory_llm.gateway_chat），不发真实付费请求；网关自身的结构化透传在
tests/model_configs/ 单独覆盖。
"""
from __future__ import annotations

import logging
import threading
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.orm.session import Session

from app.deps import get_db
from app.model_configs.llm_gateway import LLMError
from app.model_configs.models import ModelConfig
from app.services.auth_service import hash_password
from app.auth.models import User
from app.super_assistant import memory_llm
from app.super_assistant.memory_models import (
    SuperAssistantMemoryModelSetting,
    SuperAssistantMemorySetting,
)

URL = "/api/v2/super-assistant/internal/memory/v1/chat/completions"
SERVICE_TOKEN = "unit-memory-service-token"
ALIAS = memory_llm.MEMORY_MODEL_ALIAS  # 固定别名 oo-memory-default（compose 值）
DEFAULT_ID = SuperAssistantMemoryModelSetting.DEFAULT_ID
AUTH = {"Authorization": f"Bearer {SERVICE_TOKEN}"}


# ---------------------------------------------------------------------------
# 挂载契约：main 以 include_router(memory_llm.router,
# prefix="/api/v2/super-assistant") 挂载，router 自带 /internal/memory/v1。
# ---------------------------------------------------------------------------

@pytest.fixture
def memory_client(db: Session) -> TestClient:
    test_app = FastAPI()
    test_app.include_router(memory_llm.router, prefix="/api/v2/super-assistant")
    test_app.dependency_overrides[get_db] = lambda: (yield db)
    with TestClient(test_app) as client:
        yield client


@pytest.fixture(autouse=True)
def _configured_service_token(monkeypatch):
    monkeypatch.setattr(memory_llm.settings, "hindsight_service_token", SERVICE_TOKEN)


# ---------------------------------------------------------------------------
# 数据构造
# ---------------------------------------------------------------------------

def _user(db: Session, username: str = "mem-owner") -> User:
    user = User(id=username, username=username, email=f"{username}@test.com",
                password_hash=hash_password("pw-123456"), role="admin")
    db.add(user)
    db.commit()
    return user


def _model_config(db: Session, **overrides) -> ModelConfig:
    values = dict(
        name="记忆模型",
        config_type="llm",
        provider="compatible",
        api_base="https://upstream.example/v1",
        api_key_encrypted=None,
        models=["deepseek-chat"],
        options={},
        enabled=True,
        created_by="mem-owner",
    )
    values.update(overrides)
    config = ModelConfig(**values)
    db.add(config)
    db.commit()
    return config


def _memory_setting(db: Session, owner_id: str, model_config_id: str | None,
                    enabled: bool = True) -> SuperAssistantMemorySetting:
    """0157 之前的每用户模型选择（现只读不写，保留供回滚）。"""
    setting = SuperAssistantMemorySetting(
        owner_id=owner_id, enabled=enabled, model_config_id=model_config_id)
    db.add(setting)
    db.commit()
    return setting


def _platform_model(db: Session, config: ModelConfig | None) -> None:
    """把平台单例行指向给定模型配置；传 None 即清空（管理员未选型）。"""
    setting = db.get(SuperAssistantMemoryModelSetting, DEFAULT_ID)
    if setting is None:
        db.add(SuperAssistantMemoryModelSetting(id=DEFAULT_ID, model_config_id=None))
        db.flush()
        setting = db.get(SuperAssistantMemoryModelSetting, DEFAULT_ID)
    setting.model_config_id = config.id if config is not None else None
    db.commit()


def _armed(db: Session, *, provider: str = "compatible", **config_overrides) -> ModelConfig:
    """平台单例行 + 模型配置两件套。模型是平台级的：除模型配置的创建人外
    不需要任何用户，更不存在「占用该模型的用户」。"""
    _user(db)
    config = _model_config(db, provider=provider, **config_overrides)
    _platform_model(db, config)
    return config


def _body(model: str, **overrides) -> dict:
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": "提取记忆要点"}],
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "response",
                "strict": True,
                "schema": {"type": "object", "properties": {"ok": {"type": "boolean"}}},
            },
        },
        "max_tokens": 512,
        "temperature": 0.1,
    }
    payload.update(overrides)
    return {k: v for k, v in payload.items() if v is not None or k == "model"}


def _ok_result(content='{"ok": true}', finish_reason="stop",
               prompt=11, completion=7, tool_calls=None) -> dict:
    return {
        "content": content,
        "tool_calls": tool_calls or [],
        "usage": {"inputTokens": prompt, "outputTokens": completion},
        "finish_reason": finish_reason,
    }


class _GatewayStub:
    """记录调用参数的 gateway_chat 桩；按队列依次返回/抛出。"""

    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls: list[dict] = []

    def __call__(self, call_kwargs, messages, tools, **kwargs):
        self.calls.append({"call_kwargs": call_kwargs, "messages": messages,
                           "tools": tools, **kwargs})
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def _post(memory_client, body: dict):
    """带服务凭证打桩调用网关；返回 (response, 桩)。"""
    stub = _GatewayStub([_ok_result()])
    with patch.object(memory_llm, "gateway_chat", stub):
        response = memory_client.post(URL, json=body, headers=AUTH)
    return response, stub


# ---------------------------------------------------------------------------
# 挂载契约
# ---------------------------------------------------------------------------

def test_router_prefix_contract():
    """router 自带 /internal/memory/v1 前缀，main 只叠加业务前缀。"""
    assert memory_llm.router.prefix == "/internal/memory/v1"
    paths = {getattr(route, "path", "") for route in memory_llm.router.routes}
    assert "/internal/memory/v1/chat/completions" in paths


# ---------------------------------------------------------------------------
# 机器鉴权（token 契约不随模型归属变化）
# ---------------------------------------------------------------------------

def test_auth_missing_token_rejected(memory_client, db):
    _armed(db)
    response = memory_client.post(URL, json=_body(ALIAS))
    assert response.status_code == 401
    assert response.json()["error"]["type"] == "unauthorized"


def test_auth_wrong_token_rejected(memory_client, db):
    _armed(db)
    response = memory_client.post(
        URL, json=_body(ALIAS),
        headers={"Authorization": "Bearer wrong-token"})
    assert response.status_code == 401


def test_auth_empty_bearer_rejected(memory_client, db):
    _armed(db)
    response = memory_client.post(
        URL, json=_body(ALIAS),
        headers={"Authorization": "Bearer "})
    assert response.status_code == 401


def test_auth_service_disabled_when_token_unconfigured(memory_client, db, monkeypatch):
    """空配置 = 服务禁用（503），杜绝空 token 与空配置意外相等。"""
    monkeypatch.setattr(memory_llm.settings, "hindsight_service_token", "")
    response = memory_client.post(
        URL, json=_body("oo-memory-anyone"),
        headers={"Authorization": "Bearer "})
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "service_disabled"


def test_auth_valid_token_passes(memory_client, db):
    _armed(db)
    response, _ = _post(memory_client, _body(ALIAS))
    assert response.status_code == 200


# ---------------------------------------------------------------------------
# 请求 schema：extra=forbid / 显式拒绝不支持，不默默丢字段
# ---------------------------------------------------------------------------

def test_unknown_top_level_field_rejected(memory_client, db):
    _armed(db)
    for extra in ({"tools": []}, {"n": 1}, {"frequency_penalty": 0.5},
                  {"user": "bank-1"}, {"owner_id": "intruder"},
                  {"model_config_id": "intruder"},
                  {"base_url": "https://evil.example"}, {"api_key": "sk-ev"}):
        response, stub = _post(memory_client, {**_body(ALIAS), **extra})
        assert response.status_code == 422, extra
        assert stub.calls == []


def test_stream_true_explicitly_rejected(memory_client, db):
    _armed(db)
    response, stub = _post(memory_client, _body(ALIAS, stream=True))
    assert response.status_code == 400
    assert "stream" in response.json()["error"]["message"]
    assert stub.calls == []


def test_both_max_token_fields_rejected(memory_client, db):
    _armed(db)
    response, stub = _post(memory_client, _body(ALIAS, max_completion_tokens=64))
    assert response.status_code == 400
    assert stub.calls == []


def test_response_format_unsupported_type_rejected(memory_client, db):
    _armed(db)
    response, stub = _post(memory_client, _body(ALIAS, response_format={"type": "text"}))
    assert response.status_code == 400
    assert stub.calls == []


def test_response_format_json_object_extra_field_rejected(memory_client, db):
    _armed(db)
    response, stub = _post(memory_client, _body(
        ALIAS, response_format={"type": "json_object", "schema": {}}))
    assert response.status_code == 400
    assert stub.calls == []


def test_response_format_json_schema_missing_schema_rejected(memory_client, db):
    _armed(db)
    response, stub = _post(memory_client, _body(
        ALIAS,
        response_format={"type": "json_schema",
                         "json_schema": {"name": "response"}}))
    assert response.status_code == 400
    assert stub.calls == []


def test_empty_messages_rejected(memory_client, db):
    _armed(db)
    response, stub = _post(memory_client, _body(ALIAS, messages=[]))
    assert response.status_code == 422
    assert stub.calls == []


def test_oversized_content_rejected(memory_client, db):
    _armed(db)
    response, stub = _post(memory_client, _body(
        ALIAS,
        messages=[{"role": "user", "content": "x" * (memory_llm._MAX_TOTAL_CONTENT_CHARS + 1)}]))
    assert response.status_code == 400
    assert stub.calls == []


def test_oversized_response_format_counts_toward_limit(memory_client, db):
    """schema 可能巨大：response_format 与 messages 合计受限，不许绕过闸门。"""
    _armed(db)
    response, stub = _post(memory_client, _body(
        ALIAS, response_format={
            "type": "json_schema",
            "json_schema": {"name": "response", "schema": {
                "x": "y" * memory_llm._MAX_TOTAL_CONTENT_CHARS}},
        }))
    assert response.status_code == 400
    assert stub.calls == []


# ---------------------------------------------------------------------------
# alias → 平台唯一记忆模型解析（fail-closed，不回退默认模型）
# ---------------------------------------------------------------------------

def test_non_default_alias_rejected(memory_client, db):
    """仅接受固定别名 oo-memory-default；动态 owner 别名/任意模型名一律 404。"""
    _armed(db)
    for alias in ("gpt-4o", "oo-memory", "oo-memory-alice", "oo-memory-default-x"):
        response, stub = _post(memory_client, _body(alias))
        assert response.status_code == 404, alias
        assert response.json()["error"]["code"] == "model_not_found"
        assert stub.calls == []


def test_unconfigured_platform_model_returns_503(memory_client, db):
    """管理员尚未选择平台记忆模型：503 配置缺失，不任意选、不回退。"""
    _user(db)  # 平台有用户、也有可用模型配置，但单例行不存在
    _model_config(db)
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "memory_model_unconfigured"
    assert response.json()["error"]["type"] == "server_error"
    assert stub.calls == []


def test_cleared_platform_model_returns_503(memory_client, db):
    """管理员显式清空选择（单例行存在但 model_config_id 为空）同样 503。"""
    _user(db)
    _model_config(db)
    _platform_model(db, None)
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "memory_model_unconfigured"
    assert stub.calls == []


def test_legacy_per_user_selections_are_not_used_without_platform_model(memory_client, db):
    """每用户的旧选择不再是模型来源：只有旧设置、没有平台模型时仍 503。"""
    legacy = _user(db, "legacy-owner")
    _memory_setting(db, legacy.id, _model_config(db).id)
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "memory_model_unconfigured"
    assert stub.calls == []


def test_conflicting_legacy_selections_do_not_make_platform_model_ambiguous(memory_client, db):
    """模型是平台唯一的，不存在「多条设置歧义」：旧选择互相冲突也照常解析。"""
    _memory_setting(db, _user(db, "legacy-a").id, _model_config(db, name="旧模型A").id)
    _memory_setting(db, _user(db, "legacy-b").id, _model_config(db, name="旧模型B").id)
    platform = _model_config(db, name="平台模型", models=["platform-model"])
    _platform_model(db, platform)
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 200
    assert stub.calls[0]["call_kwargs"]["model_config_id"] == platform.id
    assert stub.calls[0]["call_kwargs"]["model"] == "platform-model"


def test_platform_model_needs_no_memory_setting_owner(memory_client, db):
    """网关只认平台单例行：没有任何用户选过记忆模型也能解析（无 owner 概念）。"""
    platform = _armed(db)
    assert db.query(SuperAssistantMemorySetting).count() == 0
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 200
    assert stub.calls[0]["call_kwargs"]["model_config_id"] == platform.id


def test_missing_model_config_row_rejected(memory_client, db):
    db.add(SuperAssistantMemoryModelSetting(
        id=DEFAULT_ID, model_config_id="nonexistent-config"))
    db.commit()
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "model_not_found"
    assert stub.calls == []


def test_disabled_model_config_rejected(memory_client, db):
    _platform_model(db, _model_config(db, enabled=False))
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "model_not_found"
    assert stub.calls == []


def test_non_llm_model_config_rejected(memory_client, db):
    _platform_model(db, _model_config(db, config_type="ocr"))
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 404
    assert stub.calls == []


def test_anthropic_provider_explicitly_rejected(memory_client, db):
    _armed(db, provider="anthropic")
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "provider_unsupported"
    assert "anthropic" in response.json()["error"]["message"]
    assert stub.calls == []


def test_model_loop_back_to_memory_endpoint_rejected(memory_client, db):
    _armed(
        db, api_base="http://backend:8000/api/v2/super-assistant/internal/memory/v1")
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "model_loop_forbidden"
    assert stub.calls == []


def test_undecryptable_api_key_errors_without_fallback(memory_client, db):
    _platform_model(db, _model_config(db, api_key_encrypted="not-a-fernet-token"))
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "model_config_error"
    assert "API Key" in response.json()["error"]["message"]
    assert stub.calls == []


def test_resolve_call_kwargs_returns_call_kwargs_without_owner(db):
    """解析结果是纯调用参数：模型来自平台单例行，不携带、也不伪造 owner。"""
    config = _armed(db)
    result = memory_llm._resolve_call_kwargs(db, ALIAS)
    assert isinstance(result, dict)
    assert result["model_config_id"] == config.id
    assert result["model"] == "deepseek-chat"
    assert result["timeout_seconds"] == memory_llm._CALL_TIMEOUT_SECONDS
    assert result["retry_max_attempts"] == memory_llm._GATEWAY_RETRY_MAX_ATTEMPTS
    assert not {"owner", "owner_id", "bank_id"} & set(result)


def test_gateway_logs_attribute_by_model_config_not_owner(memory_client, db, caplog):
    """日志按模型配置 id 归因：平台模型没有「占用者」，不得伪造 bank owner。"""
    config = _armed(db)
    with caplog.at_level(logging.INFO, logger="app.super_assistant.memory_llm"):
        response, _ = _post(memory_client, _body(ALIAS))
    assert response.status_code == 200
    line = next(record.getMessage() for record in caplog.records
                if record.getMessage().startswith("memory llm call "))
    assert f"model_config={config.id}" in line
    assert "owner=" not in line and "bank" not in line


# ---------------------------------------------------------------------------
# get_memory_model_config：自动沉淀写入闸门 / 状态页 / 网关共用的可用性判定
# ---------------------------------------------------------------------------

def test_get_memory_model_config_unconfigured_without_selection(db):
    assert memory_llm.get_memory_model_config(db) is None
    _model_config(db)
    assert memory_llm.get_memory_model_config(db) is None
    _platform_model(db, None)
    assert memory_llm.get_memory_model_config(db) is None


def test_get_memory_model_config_returns_platform_model(db):
    config = _armed(db)
    resolved = memory_llm.get_memory_model_config(db)
    assert resolved is config
    assert memory_llm.resolve_memory_model(db) == (config, None)
    # provider 比较不区分大小写；openai 与 openai 兼容线都可用
    for provider in ("openai", "OpenAI", "Compatible"):
        selected = _model_config(db, name=f"模型-{provider}", provider=provider)
        _platform_model(db, selected)
        assert memory_llm.get_memory_model_config(db) is selected


def test_get_memory_model_config_ignores_legacy_per_user_selection(db):
    """旧选择的模型再合适也不会被当成平台模型（不扩大信任）。"""
    legacy = _user(db, "legacy-owner")
    _memory_setting(db, legacy.id, _model_config(db).id)
    assert memory_llm.get_memory_model_config(db) is None


@pytest.mark.parametrize("overrides", [
    {"enabled": False},
    {"config_type": "ocr"},
    {"provider": "anthropic"},
])
def test_get_memory_model_config_rejects_unusable_model(db, overrides):
    _platform_model(db, _model_config(db, **overrides))
    assert memory_llm.get_memory_model_config(db) is None


def test_get_memory_model_config_rejects_missing_model_row(db):
    db.add(SuperAssistantMemoryModelSetting(
        id=DEFAULT_ID, model_config_id="nonexistent-config"))
    db.commit()
    assert memory_llm.get_memory_model_config(db) is None


def test_resolve_memory_model_reports_stable_failure_codes(db):
    """失败码是网关机器契约的一部分：未配置 / 模型失效 / provider 不支持。"""
    assert memory_llm.resolve_memory_model(db) == (None, "memory_model_unconfigured")
    db.add(SuperAssistantMemoryModelSetting(
        id=DEFAULT_ID, model_config_id="nonexistent-config"))
    db.commit()
    assert memory_llm.resolve_memory_model(db) == (None, "model_not_found")
    _platform_model(db, _model_config(db, provider="anthropic"))
    assert memory_llm.resolve_memory_model(db) == (None, "provider_unsupported")
    # 失败码 → HTTP 状态/OpenAI error.type 的映射保持不变
    assert memory_llm._MODEL_FAILURES == {
        "memory_model_unconfigured": (503, "server_error"),
        "model_not_found": (404, "invalid_request_error"),
        "provider_unsupported": (400, "invalid_request_error"),
    }


# ---------------------------------------------------------------------------
# 成功路径：结构化参数透传 + 真实 OpenAI 响应形态
# ---------------------------------------------------------------------------

def test_success_response_shape_and_gateway_passthrough(memory_client, db):
    config = _armed(db)
    response_format = {
        "type": "json_schema",
        "json_schema": {
            "name": "response",
            "strict": True,
            "schema": {"type": "object", "properties": {"ok": {"type": "boolean"}}},
        },
    }
    response, stub = _post(memory_client, _body(
        ALIAS, response_format=response_format, seed=4242, top_p=0.9))

    assert response.status_code == 200
    call = stub.calls[0]
    # 模型解析自平台配置（服务端选择），请求方无法携带 base_url/api_key
    assert call["call_kwargs"]["model"] == "deepseek-chat"
    assert call["call_kwargs"]["api_base"] == "https://upstream.example/v1"
    assert call["call_kwargs"]["model_config_id"] == config.id
    assert call["call_kwargs"]["timeout_seconds"] == memory_llm._CALL_TIMEOUT_SECONDS
    # 网关层单次尝试：Hindsight 侧自持重试预算，避免重试相乘
    assert call["call_kwargs"]["retry_max_attempts"] == 1
    # Hindsight 请求字段原样透传，不默默丢弃
    assert call["response_format"] == response_format
    assert call["temperature"] == 0.1
    assert call["max_tokens"] == 512
    assert call["seed"] == 4242
    assert call["top_p"] == 0.9
    assert call["return_finish_reason"] is True
    assert call["messages"] == [{"role": "user", "content": "提取记忆要点"}]

    body = response.json()
    assert body["id"].startswith("chatcmpl-mem-")
    assert body["object"] == "chat.completion"
    assert isinstance(body["created"], int)
    assert body["model"] == ALIAS  # 回显 alias
    choice = body["choices"][0]
    assert choice["index"] == 0
    assert choice["message"]["role"] == "assistant"
    assert choice["message"]["content"] == '{"ok": true}'
    assert choice["finish_reason"] == "stop"
    assert body["usage"] == {"prompt_tokens": 11, "completion_tokens": 7,
                             "total_tokens": 18}


def test_json_object_response_format_passthrough(memory_client, db):
    _armed(db)
    response, stub = _post(memory_client, _body(
        ALIAS, response_format={"type": "json_object"}))
    assert response.status_code == 200
    assert stub.calls[0]["response_format"] == {"type": "json_object"}


def test_truncation_finish_reason_never_faked_as_stop(memory_client, db):
    """上游 length（截断）必须原样透传，Hindsight 侧据此拆分输入。"""
    _armed(db)
    stub = _GatewayStub([_ok_result(content='{"ok": tr', finish_reason="length")])
    with patch.object(memory_llm, "gateway_chat", stub):
        response = memory_client.post(URL, json=_body(ALIAS), headers=AUTH)
    assert response.status_code == 200
    assert response.json()["choices"][0]["finish_reason"] == "length"


def test_missing_finish_reason_defaults_to_stop(memory_client, db):
    _armed(db)
    result = _ok_result()
    result["finish_reason"] = None
    stub = _GatewayStub([result])
    with patch.object(memory_llm, "gateway_chat", stub):
        response = memory_client.post(URL, json=_body(ALIAS), headers=AUTH)
    assert response.json()["choices"][0]["finish_reason"] == "stop"


def test_usage_missing_returns_explicit_error_not_fake_zeros(memory_client, db):
    """运行期 usage 缺失是上游异常：显式 502，不伪造成零消耗账目。"""
    _armed(db)
    result = _ok_result()
    result["usage"] = None
    stub = _GatewayStub([result])
    with patch.object(memory_llm, "gateway_chat", stub):
        response = memory_client.post(URL, json=_body(ALIAS), headers=AUTH)
    assert response.status_code == 502
    assert response.json()["error"]["code"] == "usage_missing"


def test_usage_non_int_returns_explicit_error(memory_client, db):
    _armed(db)
    result = _ok_result()
    result["usage"] = {"inputTokens": None, "outputTokens": 3}
    stub = _GatewayStub([result])
    with patch.object(memory_llm, "gateway_chat", stub):
        response = memory_client.post(URL, json=_body(ALIAS), headers=AUTH)
    assert response.status_code == 502
    assert response.json()["error"]["code"] == "usage_missing"


def test_tool_calls_serialized_openai_style(memory_client, db):
    _armed(db)
    stub = _GatewayStub([_ok_result(tool_calls=[
        {"id": "call_1", "name": "probe", "arguments": {"q": "x"}}])])
    with patch.object(memory_llm, "gateway_chat", stub):
        response = memory_client.post(URL, json=_body(ALIAS), headers=AUTH)
    message = response.json()["choices"][0]["message"]
    assert message["tool_calls"] == [{
        "id": "call_1",
        "type": "function",
        "function": {"name": "probe", "arguments": '{"q": "x"}'},
    }]


# ---------------------------------------------------------------------------
# 上游错误：脱敏 + 502
# ---------------------------------------------------------------------------

def test_llm_error_sanitized_and_returned_as_502(memory_client, db):
    _armed(db)
    stub = _GatewayStub([LLMError(
        "upstream failed bearer sk-abcdefghijklmnop1234567890 timeout")])
    with patch.object(memory_llm, "gateway_chat", stub):
        response = memory_client.post(URL, json=_body(ALIAS), headers=AUTH)
    assert response.status_code == 502
    message = response.json()["error"]["message"]
    assert "sk-abcdefghijklmnop1234567890" not in message
    assert "***" in message


# ---------------------------------------------------------------------------
# 并发闸门
# ---------------------------------------------------------------------------

def test_concurrency_limit_fast_rejection(memory_client, db, monkeypatch):
    _armed(db)
    monkeypatch.setattr(memory_llm, "_CALL_SEMAPHORE",
                        threading.BoundedSemaphore(0))
    response, stub = _post(memory_client, _body(ALIAS))
    assert response.status_code == 429
    assert response.json()["error"]["code"] == "concurrency_limit"
    assert stub.calls == []


# ---------------------------------------------------------------------------
# validate_memory_model 能力探针（管理员保存平台记忆模型时调用）
# ---------------------------------------------------------------------------

def test_validate_memory_model_ok(db):
    config = _model_config(db)
    stub = _GatewayStub([_ok_result(prompt=9, completion=3)])
    with patch.object(memory_llm, "gateway_chat", stub):
        result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is True
    assert result["usage"] == {"prompt_tokens": 9, "completion_tokens": 3,
                               "total_tokens": 12}
    call = stub.calls[0]
    assert call["response_format"]["type"] == "json_schema"
    assert call["max_tokens"] == memory_llm._PROBE_MAX_TOKENS
    # 探针预算必须 ≥512：推理模型把思维链计入 max_tokens（glm-5.3 实测
    # reasoning ~112 token），64 会令样例 finish_reason=length 截断误判。
    assert memory_llm._PROBE_MAX_TOKENS >= 512
    assert call["call_kwargs"]["timeout_seconds"] == memory_llm._PROBE_TIMEOUT_SECONDS
    # 探针同样受网关单次尝试与并发闸门约束
    assert call["call_kwargs"]["retry_max_attempts"] == 1


def test_validate_memory_model_missing_config(db):
    result = memory_llm.validate_memory_model(db, "nonexistent")
    assert result["ok"] is False
    assert result["code"] == "MODEL_NOT_FOUND"


def test_validate_memory_model_disabled_config(db):
    config = _model_config(db, enabled=False)
    result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "MODEL_NOT_FOUND"


def test_validate_memory_model_provider_unsupported(db):
    config = _model_config(db, provider="anthropic")
    stub = _GatewayStub([_ok_result()])
    with patch.object(memory_llm, "gateway_chat", stub):
        result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "PROVIDER_UNSUPPORTED"
    assert stub.calls == []


def test_validate_memory_model_loop_back_forbidden(db):
    config = _model_config(db, api_base="http://backend:8000/internal/memory/v1")
    result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "MODEL_LOOP_FORBIDDEN"


def test_validate_memory_model_undecryptable_key(db):
    config = _model_config(db, api_key_encrypted="not-a-fernet-token")
    result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "KEY_DECRYPT_FAILED"
    assert "API Key" in result["message"]


def test_validate_memory_model_structured_output_rejected(db):
    config = _model_config(db)
    stub = _GatewayStub([_ok_result(content="prose, not json")])
    with patch.object(memory_llm, "gateway_chat", stub):
        result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "STRUCTURED_OUTPUT_UNSUPPORTED"


@pytest.mark.parametrize("content", [
    '{"x": 1}',                                  # 合法 JSON 但不合 schema
    'null',                                      # JSON 字面量非对象
    '{"ok": true, "extra": 1}',                  # 带额外键
    '{"ok": false}',                             # ok 不是 true
    '{"ok": "true"}',                            # ok 不是布尔
])
def test_validate_memory_model_requires_exact_probe_shape(db, content):
    """探针样例必须精确返回 {"ok": true}：合 JSON 但不合约束不算能力通过。"""
    config = _model_config(db)
    stub = _GatewayStub([_ok_result(content=content)])
    with patch.object(memory_llm, "gateway_chat", stub):
        result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "STRUCTURED_OUTPUT_INVALID"


def test_validate_memory_model_truncated_probe_fails(db):
    """探测样例被截断（finish_reason=length）不算能力通过。"""
    config = _model_config(db)
    stub = _GatewayStub([_ok_result(content='{"ok": tr', finish_reason="length")])
    with patch.object(memory_llm, "gateway_chat", stub):
        result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "STRUCTURED_OUTPUT_TRUNCATED"


def test_validate_memory_model_shares_concurrency_gate(db, monkeypatch):
    """探针不绕过并发闸门：占满时快速失败且不触达网关。"""
    config = _model_config(db)
    monkeypatch.setattr(memory_llm, "_CALL_SEMAPHORE",
                        threading.BoundedSemaphore(0))
    stub = _GatewayStub([_ok_result()])
    with patch.object(memory_llm, "gateway_chat", stub):
        result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "CONCURRENCY_LIMIT"
    assert stub.calls == []


def test_validate_memory_model_empty_content(db):
    config = _model_config(db)
    stub = _GatewayStub([_ok_result(content="")])
    with patch.object(memory_llm, "gateway_chat", stub):
        result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "EMPTY_CONTENT"


def test_validate_memory_model_usage_missing(db):
    config = _model_config(db)
    result = _ok_result()
    result["usage"] = None
    stub = _GatewayStub([result])
    with patch.object(memory_llm, "gateway_chat", stub):
        outcome = memory_llm.validate_memory_model(db, config.id)
    assert outcome["ok"] is False
    assert outcome["code"] == "USAGE_MISSING"


def test_validate_memory_model_upstream_rejects_response_format(db):
    config = _model_config(db)
    stub = _GatewayStub([LLMError(
        "HTTP 400: response_format type json_schema is unavailable now")])
    with patch.object(memory_llm, "gateway_chat", stub):
        result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "STRUCTURED_OUTPUT_UNSUPPORTED"


def test_validate_memory_model_generic_error_mapped(db):
    config = _model_config(db)
    stub = _GatewayStub([LLMError("connection timed out after 30s")])
    with patch.object(memory_llm, "gateway_chat", stub):
        result = memory_llm.validate_memory_model(db, config.id)
    assert result["ok"] is False
    assert result["code"] == "TIMEOUT"
