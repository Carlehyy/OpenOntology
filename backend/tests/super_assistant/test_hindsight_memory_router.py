"""跨会话记忆管理 API 契约测试。

钉住四类边界：
- 个人开关默认关闭（没有默认同意），读路径不落库；
- 记忆模型是平台唯一的、对所有用户可见，但只有管理员可写，且 403 先于任何
  模型探测与落库；
- 来源/设置/状态一律按 owner 过滤，单条详情对不存在与跨 owner 统一 404，
  并允许返回 forgetting/forgotten 终态供轮询；
- 写路径 commit 后经 ``hindsight_memory.dispatch_source`` 按代次令牌唤醒。
"""
from __future__ import annotations

import pytest

from app.super_assistant import hindsight_memory as hm
from app.super_assistant import memory_llm
from app.super_assistant.memory_models import (
    SuperAssistantMemoryModelSetting,
    SuperAssistantMemorySetting,
    SuperAssistantMemorySource,
)

BASE = "/api/v2/super-assistant/memory"
DEFAULT_ID = SuperAssistantMemoryModelSetting.DEFAULT_ID
ADMIN_ONLY_DETAIL = "记忆模型为平台级配置，仅管理员可修改"


@pytest.fixture(autouse=True)
def memory_env(monkeypatch):
    from app.shared.config import settings as platform_settings

    monkeypatch.setattr(platform_settings, "hindsight_base_url", "", raising=False)
    monkeypatch.setattr(platform_settings, "hindsight_api_key", "", raising=False)
    monkeypatch.setattr(platform_settings, "hindsight_web_url", "", raising=False)
    hm._BANK_CONFIG_CACHE.clear()
    # LLM 能力探测默认放行；个别用例显式改为失败，或换成探针间谍
    monkeypatch.setattr(
        memory_llm, "validate_memory_model",
        lambda db, model_config_id: {"ok": True, "code": "ok", "message": ""},
    )
    sent: list[tuple[str, str]] = []

    def fake_dispatch(source_id, dispatch_id):
        sent.append((source_id, dispatch_id))
        return True

    # 路由直接委托 hindsight_memory.dispatch_source（commit 后尽力唤醒）
    monkeypatch.setattr(hm, "dispatch_source", fake_dispatch)
    yield sent
    hm._BANK_CONFIG_CACHE.clear()


@pytest.fixture
def llm_config(db, admin_user):
    from app.model_configs.models import ModelConfig

    config = ModelConfig(
        id="mc-openai", name="记忆模型", config_type="llm", provider="openai",
        models=["gpt-4o-mini"], options={}, enabled=True, created_by=admin_user.id,
    )
    db.add(config)
    db.commit()
    return config


@pytest.fixture
def editor_headers(client, editor_user):
    from app.auth.service import create_access_token

    token = create_access_token({"sub": editor_user.id})
    return {"Authorization": f"Bearer {token}"}


def _enable(db, owner_id) -> SuperAssistantMemorySetting:
    """用户主动打开跨会话记忆（默认关闭，必须显式 opt-in）。"""
    setting = db.get(SuperAssistantMemorySetting, owner_id)
    if setting is None:
        setting = SuperAssistantMemorySetting(owner_id=owner_id, enabled=True)
        db.add(setting)
    else:
        setting.enabled = True
    db.commit()
    return setting


def _platform_model(db, config) -> None:
    """模拟管理员已选定平台记忆模型。"""
    db.add(SuperAssistantMemoryModelSetting(id=DEFAULT_ID, model_config_id=config.id))
    db.commit()


def _commit_behind_the_session(db, row) -> None:
    """另一请求抢先提交了 ``row``：请求会话的 identity map 里没有它。"""
    from sqlalchemy.orm import sessionmaker

    other = sessionmaker(bind=db.get_bind())()
    try:
        other.add(row)
        other.commit()
    finally:
        other.close()


def _miss_once(db, model, monkeypatch) -> None:
    """让请求会话对 ``model`` 的首次读取落空：复现「读到无行 → 他人已提交」
    的竞态时序，让随后的首写必然撞上主键约束。"""
    real_get = db.get
    seen: list = []

    def racing_get(entity, ident, *args, **kwargs):
        if entity is model and not seen:
            seen.append(ident)
            return None
        return real_get(entity, ident, *args, **kwargs)

    monkeypatch.setattr(db, "get", racing_get)


def _manual_source(db, owner_id, content="内容"):
    source = hm.create_manual_source(db, owner_id=owner_id, content=content)
    db.commit()
    return source


def _get(client, headers):
    response = client.get(f"{BASE}/settings", headers=headers)
    assert response.status_code == 200
    return response.json()


class TestSettings:
    def test_default_is_disabled_and_read_does_not_persist(
        self, client, auth_headers, db, llm_config,
    ):
        body = _get(client, auth_headers)
        assert body == {
            "enabled": False, "model_config_id": None,
            "automatic_ready": False, "web_url": None,
        }
        # 没有默认同意，也没有默认平台模型：读路径不落任何行
        assert db.query(SuperAssistantMemorySetting).count() == 0
        assert db.query(SuperAssistantMemoryModelSetting).count() == 0

    def test_console_url_only_returned_to_admin(
        self, client, auth_headers, editor_user, monkeypatch,
    ):
        from app.auth.service import create_access_token
        from app.shared.config import settings as platform_settings

        monkeypatch.setattr(
            platform_settings, "hindsight_web_url", "https://memory.example.invalid:9443/",
        )
        assert _get(client, auth_headers)["web_url"] == "https://memory.example.invalid:9443"
        # 保存个人设置后仍保留管理入口，不把 Web 地址当作用户可写字段。
        response = client.patch(
            f"{BASE}/settings", json={"enabled": False}, headers=auth_headers,
        )
        assert response.status_code == 200
        assert response.json()["web_url"] == "https://memory.example.invalid:9443"
        token = create_access_token({"sub": editor_user.id})
        response = client.get(
            f"{BASE}/settings", headers={"Authorization": f"Bearer {token}"},
        )
        assert response.status_code == 200
        assert response.json()["web_url"] is None
        assert "memory.example.invalid" not in response.text

    def test_invalid_console_url_does_not_break_memory_settings(
        self, client, auth_headers, monkeypatch,
    ):
        from app.shared.config import settings as platform_settings

        for url in (
            "javascript:alert(1)", "//memory.example.invalid", "http://user:secret@host",
            "http://host/path", "http://host?token=secret", "http://host#secret",
            "http://host?", "http://host#", "http://host:invalid", "http://local host",
            "http://host\\n", "http://host\\\\@elsewhere", "http://host\u0000",
        ):
            monkeypatch.setattr(platform_settings, "hindsight_web_url", url)
            body = _get(client, auth_headers)
            assert body["web_url"] is None, url
            assert body["automatic_ready"] is False, url

    def test_console_loopback_url_is_not_rewritten(self, client, auth_headers, monkeypatch):
        from app.shared.config import settings as platform_settings

        monkeypatch.setattr(platform_settings, "hindsight_web_url", "http://127.0.0.1:19999")
        assert _get(client, auth_headers)["web_url"] == "http://127.0.0.1:19999"

    def test_patch_model_requires_valid_config(self, client, auth_headers, db):
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": "missing"}, headers=auth_headers,
        )
        assert response.status_code == 400
        assert db.query(SuperAssistantMemoryModelSetting).count() == 0

    def test_patch_model_rejects_wrong_provider(
        self, client, auth_headers, db, admin_user, llm_config,
    ):
        llm_config.provider = "anthropic"
        db.commit()
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": llm_config.id}, headers=auth_headers,
        )
        assert response.status_code == 400
        assert db.query(SuperAssistantMemoryModelSetting).count() == 0

    def test_patch_model_rejects_capability_failure(
        self, client, auth_headers, monkeypatch, llm_config,
    ):
        monkeypatch.setattr(
            memory_llm, "validate_memory_model",
            lambda db, model_config_id: {"ok": False, "code": "probe_failed",
                                         "message": "样例未通过"},
        )
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": llm_config.id}, headers=auth_headers,
        )
        assert response.status_code == 400
        assert "样例未通过" in response.json()["detail"]
        # 失效不回退：平台模型保持未配置
        assert _get(client, auth_headers)["automatic_ready"] is False

    def test_failed_model_validation_writes_nothing(self, client, auth_headers, db):
        """校验先于落库：模型被拒时同请求里的 enabled 也不会被顺带写入。"""
        response = client.patch(
            f"{BASE}/settings",
            json={"enabled": True, "model_config_id": "missing"}, headers=auth_headers,
        )
        assert response.status_code == 400
        assert db.query(SuperAssistantMemoryModelSetting).count() == 0
        assert db.query(SuperAssistantMemorySetting).count() == 0

    def test_patch_selects_model_and_null_clears(self, client, auth_headers, llm_config):
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": llm_config.id}, headers=auth_headers,
        )
        assert response.status_code == 200
        assert response.json() == {
            "enabled": False, "model_config_id": llm_config.id,
            "automatic_ready": True, "web_url": None,
        }
        # 显式传 null 清空选择（不回退默认、不猜测）
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": None}, headers=auth_headers,
        )
        assert response.status_code == 200
        assert response.json() == {
            "enabled": False, "model_config_id": None,
            "automatic_ready": False, "web_url": None,
        }

    def test_patch_enabled_only_touches_own_switch(self, client, auth_headers, db):
        response = client.patch(
            f"{BASE}/settings", json={"enabled": True}, headers=auth_headers,
        )
        assert response.status_code == 200
        assert response.json() == {
            "enabled": True, "model_config_id": None,
            "automatic_ready": False, "web_url": None,
        }
        # 打开个人开关不等于配置平台模型
        assert db.query(SuperAssistantMemoryModelSetting).count() == 0

    def test_patch_updates_the_seeded_singleton_row_in_place(
        self, client, auth_headers, db, llm_config,
    ):
        """迁移 0157 总会建好单例行：此后保存是对既有行的 UPDATE（行锁串行化）。"""
        _platform_model(db, llm_config)
        seeded = db.get(SuperAssistantMemoryModelSetting, DEFAULT_ID)
        created_at = seeded.created_at
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": None}, headers=auth_headers,
        )
        assert response.status_code == 200
        assert response.json()["automatic_ready"] is False
        assert db.query(SuperAssistantMemoryModelSetting).count() == 1
        row = db.get(SuperAssistantMemoryModelSetting, DEFAULT_ID)
        assert (row.model_config_id, row.created_at) == (None, created_at)


class TestSettingsFirstWriteRace:
    """行缺失时的并发首写：主键约束仲裁，败者改读胜者的行，不以 500 失败。"""

    def test_platform_model_first_write_converges_on_the_committed_row(
        self, client, auth_headers, db, llm_config, monkeypatch,
    ):
        _commit_behind_the_session(
            db, SuperAssistantMemoryModelSetting(id=DEFAULT_ID))
        _miss_once(db, SuperAssistantMemoryModelSetting, monkeypatch)
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": llm_config.id}, headers=auth_headers,
        )
        assert response.status_code == 200
        assert response.json() == {
            "enabled": False, "model_config_id": llm_config.id,
            "automatic_ready": True, "web_url": None,
        }
        assert db.query(SuperAssistantMemoryModelSetting).count() == 1
        # 请求会话在收敛后继续可用：同会话上的后续修改照常落库
        assert client.patch(
            f"{BASE}/settings", json={"model_config_id": None}, headers=auth_headers,
        ).status_code == 200
        assert db.get(SuperAssistantMemoryModelSetting, DEFAULT_ID).model_config_id is None

    def test_personal_switch_first_write_converges_on_the_committed_row(
        self, client, editor_headers, db, editor_user, monkeypatch,
    ):
        _commit_behind_the_session(
            db, SuperAssistantMemorySetting(owner_id=editor_user.id, enabled=False))
        _miss_once(db, SuperAssistantMemorySetting, monkeypatch)
        response = client.patch(
            f"{BASE}/settings", json={"enabled": True}, headers=editor_headers,
        )
        assert response.status_code == 200
        assert response.json()["enabled"] is True
        assert db.query(SuperAssistantMemorySetting).count() == 1
        assert db.get(SuperAssistantMemorySetting, editor_user.id).enabled is True


class TestPlatformModel:
    """平台唯一记忆模型：全员可见、全局生效；失效如实暴露而不回退。"""

    def test_platform_model_is_shared_and_visible_to_every_user(
        self, client, auth_headers, db, editor_headers, llm_config,
    ):
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": llm_config.id}, headers=auth_headers,
        )
        assert response.status_code == 200
        # 选平台模型不等于替任何人打开个人开关
        assert response.json()["enabled"] is False
        assert db.query(SuperAssistantMemorySetting).count() == 0
        expected = {
            "model_config_id": llm_config.id, "automatic_ready": True, "web_url": None,
        }
        assert _get(client, auth_headers) == {"enabled": False, **expected}
        # 其他用户看到的是同一个平台模型；个人开关仍是自己的（默认关闭）
        assert _get(client, editor_headers) == {"enabled": False, **expected}

    def test_automatic_ready_follows_platform_model_validity(
        self, client, auth_headers, db, llm_config,
    ):
        _platform_model(db, llm_config)
        assert _get(client, auth_headers)["automatic_ready"] is True
        # 所选模型被停用：id 原样返回、automatic_ready 变 false，不回退到别的模型
        llm_config.enabled = False
        db.commit()
        body = _get(client, auth_headers)
        assert body["model_config_id"] == llm_config.id
        assert body["automatic_ready"] is False
        # 模型配置被删除后同样判定为不可用（PostgreSQL 上外键 SET NULL 置空 id）
        db.delete(llm_config)
        db.commit()
        assert _get(client, auth_headers)["automatic_ready"] is False


class TestPlatformModelIsAdminOnly:
    def test_non_admin_cannot_select_model(
        self, client, editor_headers, db, llm_config, monkeypatch,
    ):
        probes: list[str] = []

        def spy(db, model_config_id):
            probes.append(model_config_id)
            return {"ok": True, "code": "ok", "message": ""}

        monkeypatch.setattr(memory_llm, "validate_memory_model", spy)
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": llm_config.id}, headers=editor_headers,
        )
        assert response.status_code == 403
        assert response.json()["detail"] == ADMIN_ONLY_DETAIL
        # 403 先于探测：非管理员无法借本端点触发真实的模型能力调用
        assert probes == []
        assert db.query(SuperAssistantMemoryModelSetting).count() == 0

    def test_non_admin_cannot_clear_model(
        self, client, editor_headers, db, llm_config,
    ):
        _platform_model(db, llm_config)
        response = client.patch(
            f"{BASE}/settings",
            json={"model_config_id": None}, headers=editor_headers,
        )
        assert response.status_code == 403
        assert response.json()["detail"] == ADMIN_ONLY_DETAIL
        assert db.get(SuperAssistantMemoryModelSetting, DEFAULT_ID).model_config_id \
            == llm_config.id

    def test_rejected_request_writes_nothing(
        self, client, editor_headers, db, llm_config,
    ):
        response = client.patch(
            f"{BASE}/settings",
            json={"enabled": True, "model_config_id": llm_config.id},
            headers=editor_headers,
        )
        assert response.status_code == 403
        assert _get(client, editor_headers)["enabled"] is False
        assert db.query(SuperAssistantMemorySetting).count() == 0

    def test_non_admin_can_toggle_own_switch(
        self, client, auth_headers, editor_headers, db,
    ):
        response = client.patch(
            f"{BASE}/settings", json={"enabled": True}, headers=editor_headers,
        )
        assert response.status_code == 200
        assert response.json() == {
            "enabled": True, "model_config_id": None,
            "automatic_ready": False, "web_url": None,
        }
        # 个人开关互相独立：管理员的开关不受影响
        assert _get(client, auth_headers)["enabled"] is False
        response = client.patch(
            f"{BASE}/settings", json={"enabled": False}, headers=editor_headers,
        )
        assert response.status_code == 200
        assert response.json()["enabled"] is False

    def test_personal_switch_leaves_platform_model_untouched(
        self, client, editor_headers, db, llm_config,
    ):
        _platform_model(db, llm_config)
        response = client.patch(
            f"{BASE}/settings", json={"enabled": True}, headers=editor_headers,
        )
        assert response.status_code == 200
        assert response.json() == {
            "enabled": True, "model_config_id": llm_config.id,
            "automatic_ready": True, "web_url": None,
        }


class TestStatus:
    def test_unconfigured_without_platform(self, client, auth_headers):
        response = client.get(f"{BASE}/status", headers=auth_headers)
        assert response.status_code == 200
        body = response.json()
        assert body["state"] == "unconfigured"
        assert body["pending_count"] == 0 and body["failed_count"] == 0

    def test_stays_unconfigured_until_user_opts_in(
        self, client, auth_headers, db, monkeypatch, llm_config,
    ):
        """记忆服务已部署、平台模型已就绪，也不会替未打开开关的用户启用。"""
        from app.shared.config import settings as platform_settings

        monkeypatch.setattr(
            platform_settings, "hindsight_base_url", "http://hindsight",
            raising=False,
        )
        _platform_model(db, llm_config)
        response = client.get(f"{BASE}/status", headers=auth_headers)
        assert response.status_code == 200
        assert response.json()["state"] == "unconfigured"


class TestSources:
    def test_create_rejected_until_user_opts_in(self, client, auth_headers):
        """默认关闭：未打开开关的用户手工新增也 400，不落来源。"""
        response = client.post(
            f"{BASE}/sources", json={"content": "常驻上海"}, headers=auth_headers,
        )
        assert response.status_code == 400

    def test_create_dispatches_with_generation_token(
        self, client, auth_headers, db, admin_user, memory_env,
    ):
        _enable(db, admin_user.id)
        response = client.post(
            f"{BASE}/sources", json={"content": "常驻上海"}, headers=auth_headers,
        )
        assert response.status_code == 201
        body = response.json()
        assert body["status"] == "pending"
        assert body["explicit"] is True
        assert len(memory_env) == 1
        assert memory_env[0][0] == body["id"]
        assert isinstance(memory_env[0][1], str) and len(memory_env[0][1]) >= 16  # 代次令牌

    def test_list_and_query(self, client, auth_headers, db, admin_user):
        _enable(db, admin_user.id)
        _manual_source(db, admin_user.id, "用户偏好深色主题")
        _manual_source(db, admin_user.id, "在做供应链项目")
        response = client.get(f"{BASE}/sources", headers=auth_headers)
        assert response.status_code == 200
        assert response.json()["total"] == 2
        response = client.get(
            f"{BASE}/sources", params={"query": "供应链"}, headers=auth_headers,
        )
        assert response.json()["total"] == 1
        assert "供应链" in response.json()["items"][0]["content"]

    def test_correction_unknown_target_404_no_leak(
        self, client, auth_headers, db, admin_user, editor_user,
    ):
        _enable(db, admin_user.id)
        _enable(db, editor_user.id)
        # 目标属于他人与目标不存在返回同一响应，不泄露归属
        theirs = _manual_source(db, editor_user.id)
        responses = []
        for target in ("not-exists", theirs.id):
            response = client.post(
                f"{BASE}/sources",
                json={"content": "更正", "correction_of": target},
                headers=auth_headers,
            )
            assert response.status_code == 404, target
            responses.append(response.json())
        assert responses[0] == responses[1]

    def test_correction_appends_version(self, client, auth_headers, db, admin_user):
        _enable(db, admin_user.id)
        first = _manual_source(db, admin_user.id)
        response = client.post(
            f"{BASE}/sources",
            json={"content": "已更正的事实", "correction_of": first.id},
            headers=auth_headers,
        )
        assert response.status_code == 201
        body = response.json()
        assert body["correction_of"] == first.id
        row = db.get(SuperAssistantMemorySource, body["id"])
        assert row.version == first.version + 1
        assert row.source_message_id == first.source_message_id

    def test_delete_forgets_and_cross_owner_404(
        self, client, auth_headers, db, admin_user, editor_user, memory_env,
    ):
        _enable(db, admin_user.id)
        _enable(db, editor_user.id)
        mine = _manual_source(db, admin_user.id)
        theirs = _manual_source(db, editor_user.id)
        response = client.delete(f"{BASE}/sources/{theirs.id}", headers=auth_headers)
        assert response.status_code == 404  # 跨 owner 不泄露
        assert theirs.id not in [item[0] for item in memory_env]
        response = client.delete(f"{BASE}/sources/{mine.id}", headers=auth_headers)
        assert response.status_code == 200
        assert response.json()["status"] == "forgetting"  # 完成前保持 forgetting
        assert memory_env == [(mine.id, db.get(SuperAssistantMemorySource, mine.id).dispatch_id)]

    def test_retry_contract(self, client, auth_headers, db, admin_user, memory_env):
        _enable(db, admin_user.id)
        source = _manual_source(db, admin_user.id)
        response = client.post(f"{BASE}/sources/{source.id}/retry", headers=auth_headers)
        assert response.status_code == 409  # 非失败来源不可重试
        assert memory_env == []
        row = db.get(SuperAssistantMemorySource, source.id)
        old_token = row.dispatch_id
        row.status = "dead"
        row.attempt = 5
        db.commit()
        response = client.post(f"{BASE}/sources/{source.id}/retry", headers=auth_headers)
        assert response.status_code == 200
        assert response.json()["status"] == "pending"
        # 重试换新派发代次，路由按新代次唤醒
        assert len(memory_env) == 1
        assert memory_env[0][0] == source.id
        assert memory_env[0][1] != old_token

    def test_owner_isolation_in_list(self, client, auth_headers, db, editor_user):
        # editor 的来源对 admin 不可见
        _enable(db, editor_user.id)
        _manual_source(db, editor_user.id, "他人记忆")
        response = client.get(f"{BASE}/sources", headers=auth_headers)
        assert response.json()["total"] == 0

    def test_dispatch_failure_does_not_undo_saved_request(
        self, client, auth_headers, db, admin_user, monkeypatch,
    ):
        """唤醒是尽力而为：投递失败由对账补发，已保存的来源照常返回 201。"""
        _enable(db, admin_user.id)
        monkeypatch.setattr(hm, "dispatch_source", lambda source_id, dispatch_id: False)
        response = client.post(
            f"{BASE}/sources", json={"content": "常驻上海"}, headers=auth_headers,
        )
        assert response.status_code == 201
        assert db.get(SuperAssistantMemorySource, response.json()["id"]) is not None


class TestSourceDetail:
    """GET /memory/sources/{id}：前端轮询新增/删除/重试进度。"""

    def _get(self, client, headers, source_id):
        return client.get(f"{BASE}/sources/{source_id}", headers=headers)

    def test_returns_own_source_with_list_shape(
        self, client, auth_headers, db, admin_user,
    ):
        _enable(db, admin_user.id)
        source = _manual_source(db, admin_user.id, "用户偏好深色主题")
        response = self._get(client, auth_headers, source.id)
        assert response.status_code == 200
        body = response.json()
        listed = client.get(f"{BASE}/sources", headers=auth_headers).json()["items"][0]
        assert body == listed
        assert body["id"] == source.id
        assert body["content"] == "用户偏好深色主题"
        assert body["status"] == "pending"

    @pytest.mark.parametrize("case", ["cross-owner", "missing"])
    def test_cross_owner_and_missing_share_one_404(
        self, client, auth_headers, db, admin_user, editor_user, case,
    ):
        _enable(db, admin_user.id)
        _enable(db, editor_user.id)
        theirs = _manual_source(db, editor_user.id, "他人记忆")
        source_id = theirs.id if case == "cross-owner" else "not-exists"
        response = self._get(client, auth_headers, source_id)
        assert response.status_code == 404
        assert response.json() == {"detail": "记忆来源不存在"}
        assert "他人记忆" not in response.text

    def test_returns_forgetting_then_forgotten_for_polling(
        self, client, auth_headers, db, admin_user,
    ):
        _enable(db, admin_user.id)
        source = _manual_source(db, admin_user.id)
        assert client.delete(
            f"{BASE}/sources/{source.id}", headers=auth_headers,
        ).status_code == 200
        # 列表在遗忘完成前仍给出 forgetting 行；进入 forgotten 后列表不再给出，
        # 详情继续可轮询到终态
        listed = client.get(f"{BASE}/sources", headers=auth_headers).json()
        assert (listed["total"], listed["items"][0]["status"]) == (1, "forgetting")
        row = db.get(SuperAssistantMemorySource, source.id)
        row.status = "forgotten"
        db.commit()
        assert client.get(f"{BASE}/sources", headers=auth_headers).json()["total"] == 0
        response = self._get(client, auth_headers, source.id)
        assert response.status_code == 200
        assert response.json()["status"] == "forgotten"

    def test_reports_retry_transition(self, client, auth_headers, db, admin_user):
        _enable(db, admin_user.id)
        source = _manual_source(db, admin_user.id)
        row = db.get(SuperAssistantMemorySource, source.id)
        row.status = "dead"
        row.error = "旧来源从未同步，可查看后重试"
        db.commit()
        assert self._get(client, auth_headers, source.id).json()["status"] == "dead"
        assert client.post(
            f"{BASE}/sources/{source.id}/retry", headers=auth_headers,
        ).status_code == 200
        response = self._get(client, auth_headers, source.id)
        assert response.json()["status"] == "pending"
        assert response.json()["error"] is None


class TestSearch:
    def test_search_returns_items_with_provenance(
        self, client, auth_headers, db, admin_user, monkeypatch,
    ):
        from datetime import datetime, timezone

        from app.shared.config import settings as platform_settings

        monkeypatch.setattr(
            platform_settings, "hindsight_base_url", "http://hindsight",
            raising=False,
        )
        # 召回只取决于个人开关与记忆服务，不要求用户自己选过模型
        _enable(db, admin_user.id)
        source = hm.enqueue_message(
            db, owner_id=admin_user.id, conversation_id="c", message_id="m",
            role="user", content="用户偏好深色主题",
            occurred_at=datetime.now(timezone.utc),
        )
        source.status = "synced"
        source.document_id = source.id
        db.commit()

        class FakeClient:
            def recall(self, bank_id, payload):
                return {"results": [{
                    "id": "f1", "text": "用户偏好深色主题", "type": "world",
                    "document_id": source.id,
                }]}

        monkeypatch.setattr(hm, "make_client", lambda timeout=None: FakeClient())
        response = client.post(
            f"{BASE}/search", json={"query": "偏好"}, headers=auth_headers,
        )
        assert response.status_code == 200
        body = response.json()
        assert body["state"] == "ready"
        assert body["items"][0]["source_ids"] == [source.id]
