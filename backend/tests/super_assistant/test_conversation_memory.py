"""超级助手会话链路的自动记忆候选闸门（Hindsight 主链，服务层）。

覆盖 conversation_service.chat 的自动沉淀语义：

- 从未配置默认关闭：无设置行的用户聊天照常（消息照落、流照返），
  不产生记忆候选，设置读取不落库（没有默认同意）；
- 自动候选三重闸门：个人已启用 + Hindsight base_url 已配置 + 平台唯一
  记忆模型（SuperAssistantMemoryModelSetting）就绪，缺一不登记候选；
- 用户消息与记忆来源同一事务：入队失败整轮回滚，无孤立来源/半截消息；
- 较长用户输入全文入队不截断；用户来源不携带 context，不受
  MAX_CONTEXT_CHARS（120，出处线索上限）影响。
"""
from __future__ import annotations

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.auth.models import User
from app.model_configs.models import ModelConfig
from app.shared.config import settings as platform_settings
from app.shared.database import Base
from app.super_assistant import conversation_service
from app.super_assistant.memory_models import (
    SuperAssistantMemoryModelSetting,
    SuperAssistantMemorySetting,
    SuperAssistantMemorySource,
)
from app.super_assistant.models import (
    SuperAssistantConversation,
    SuperAssistantMessage,
)
from app.super_assistant.schemas import ChatRequest

_MEMORY_MODEL_ID = "memory-model"

_TABLES = [
    User.__table__,
    ModelConfig.__table__,  # 平台记忆模型单例行指向的模型配置
    SuperAssistantConversation.__table__,
    SuperAssistantMessage.__table__,
    # Hindsight 主链：chat() 同事务读 settings/平台模型、写 sources
    SuperAssistantMemorySource.__table__,
    SuperAssistantMemorySetting.__table__,
    SuperAssistantMemoryModelSetting.__table__,
]


def _make_session(tmp_path):
    engine = create_engine(
        f"sqlite:///{tmp_path / 'conversation-memory.db'}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(bind=engine, tables=_TABLES)
    return sessionmaker(bind=engine, expire_on_commit=False)


def _seed(db, owner_id="owner-1"):
    db.add(User(
        id=owner_id, username=owner_id, email=f"{owner_id}@example.com",
        password_hash="unused", role="editor",
    ))
    conversation = SuperAssistantConversation(
        id="conv-1", owner_id=owner_id, title="新会话",
    )
    db.add(conversation)
    db.commit()
    return db.get(User, owner_id), conversation


def _opt_in(db, owner_id="owner-1", enabled=True):
    """用户本人的跨会话记忆开关（默认关闭，须显式打开）。"""
    db.add(SuperAssistantMemorySetting(owner_id=owner_id, enabled=enabled))
    db.commit()


def _seed_platform_model(db, *, enabled=True, provider="openai", with_row=True):
    """管理员选定平台唯一记忆模型；``with_row=False`` 模拟尚未选型。"""
    db.add(ModelConfig(
        id=_MEMORY_MODEL_ID, name="记忆提炼模型", config_type="llm",
        provider=provider, models=["memory-model"], options={},
        enabled=enabled, created_by="owner-1",
    ))
    if with_row:
        db.add(SuperAssistantMemoryModelSetting(
            id=SuperAssistantMemoryModelSetting.DEFAULT_ID,
            model_config_id=_MEMORY_MODEL_ID,
        ))
    db.commit()


def _configure_hindsight(monkeypatch, base_url="http://hindsight.invalid"):
    monkeypatch.setattr(
        platform_settings, "hindsight_base_url", base_url, raising=False)


def _fully_ready(db, monkeypatch):
    """三重闸门全开：个人 opt-in + Hindsight + 平台记忆模型。"""
    _opt_in(db)
    _seed_platform_model(db)
    _configure_hindsight(monkeypatch)


def _fake_stream(observed: dict | None = None):
    def fake(**kwargs):
        if observed is not None:
            observed.update(kwargs)
        return iter(["event: done\ndata: {}\n\n"])

    return fake


def test_never_configured_defaults_off_and_chat_persists_normally(tmp_path):
    """从未配置：默认关闭（无默认同意），聊天照常且零记忆候选、零设置行。"""
    from app.super_assistant import hindsight_memory

    Session = _make_session(tmp_path)
    with Session() as db:
        user, _ = _seed(db)
        observed: dict = {}
        response = conversation_service.chat(
            "conv-1", ChatRequest(message="普通问题"), db, user,
            stream_chat_fn=_fake_stream(observed),
        )
        assert response.media_type == "text/event-stream"
        assert observed["assistant_message_id"]
        # 消息照常落库（user + assistant 占位行）
        roles = sorted(
            message.role
            for message in db.query(SuperAssistantMessage).all()
        )
        assert roles == ["assistant", "user"]
        assert db.query(SuperAssistantMemorySource).count() == 0
        # 默认关闭且读取不落库：没有默认同意
        assert hindsight_memory.get_settings(db, "owner-1").enabled is False
        assert db.query(SuperAssistantMemorySetting).count() == 0


@pytest.mark.parametrize(
    ("opt_in", "hindsight_ready", "model_ready", "expect_candidate"),
    [
        (False, True, True, False),   # 个人未启用：没有默认同意
        (True, False, True, False),   # Hindsight 未配置：平台无自动提炼能力
        (True, True, False, False),   # 平台记忆模型未选型：闸门关闭
        (True, True, True, True),     # 三者齐备：登记自动候选
    ],
)
def test_automatic_candidates_only_when_fully_enabled(
    tmp_path, monkeypatch, opt_in, hindsight_ready, model_ready, expect_candidate,
):
    """自动候选 = 个人启用 ∧ Hindsight base_url ∧ 平台记忆模型就绪。"""
    Session = _make_session(tmp_path)
    with Session() as db:
        user, _ = _seed(db)
        if opt_in:
            _opt_in(db)
        if model_ready:
            _seed_platform_model(db)
        if hindsight_ready:
            _configure_hindsight(monkeypatch)
        conversation_service.chat(
            "conv-1", ChatRequest(message="请记住我喜欢黑咖啡"), db, user,
            stream_chat_fn=_fake_stream(),
        )
        sources = db.query(SuperAssistantMemorySource).all()
        assert (len(sources) == 1) is expect_candidate
        if expect_candidate:
            assert sources[0].role == "user"
        # 闸门关闭时聊天不受影响：本轮消息照常落库
        assert db.query(SuperAssistantMessage).count() == 2


@pytest.mark.parametrize(
    ("model_kwargs",),
    [
        ({"with_row": False},),              # 管理员尚未选型
        ({"enabled": False},),               # 所指模型配置已停用
        ({"provider": "anthropic"},),        # provider 不受支持
    ],
)
def test_automatic_gate_rejects_invalid_platform_memory_model(
    tmp_path, monkeypatch, model_kwargs,
):
    """平台记忆模型缺失/失效时不登记候选；不回退、不猜测其他模型。"""
    Session = _make_session(tmp_path)
    with Session() as db:
        user, _ = _seed(db)
        _opt_in(db)
        _seed_platform_model(db, **model_kwargs)
        _configure_hindsight(monkeypatch)
        conversation_service.chat(
            "conv-1", ChatRequest(message="请记住交付日期"), db, user,
            stream_chat_fn=_fake_stream(),
        )
        assert db.query(SuperAssistantMemorySource).count() == 0


def test_chat_enqueues_user_source_in_same_transaction(tmp_path, monkeypatch):
    Session = _make_session(tmp_path)
    with Session() as db:
        user, _ = _seed(db)
        _fully_ready(db, monkeypatch)
        observed: dict = {}
        response = conversation_service.chat(
            "conv-1", ChatRequest(message="请记住我喜欢黑咖啡"), db, user,
            stream_chat_fn=_fake_stream(observed),
        )
        assert response.media_type == "text/event-stream"
        assert observed["owner_id"] == "owner-1"

        source = db.query(SuperAssistantMemorySource).one()
        assert source.role == "user"
        assert source.status == "pending"
        assert source.content == "请记住我喜欢黑咖啡"
        assert source.conversation_id == "conv-1"
        # 用户来源不携带出处线索：正文全文即事实，不走 context 通道
        assert source.context == ""
        # 消息与来源同一事务落库，来源指回用户消息
        user_message = (
            db.query(SuperAssistantMessage)
            .filter_by(role="user")
            .one()
        )
        assert source.message_id == user_message.id


def test_chat_enqueue_failure_rolls_back_whole_turn(tmp_path, monkeypatch):
    """入队异常时用户消息一并回滚：无孤立来源，也无半截回合。"""
    from app.super_assistant import hindsight_memory

    Session = _make_session(tmp_path)
    with Session() as db:
        user, _ = _seed(db)
        _fully_ready(db, monkeypatch)

        def failing_enqueue(*_args, **_kwargs):
            raise RuntimeError("入队失败")

        monkeypatch.setattr(hindsight_memory, "enqueue_message", failing_enqueue)
        with pytest.raises(RuntimeError, match="入队失败"):
            conversation_service.chat(
                "conv-1", ChatRequest(message="请记住时区"), db, user,
                stream_chat_fn=_fake_stream(),
            )
        # 模拟请求依赖结束时的会话回滚
        db.rollback()
        assert db.query(SuperAssistantMemorySource).count() == 0
        assert db.query(SuperAssistantMessage).count() == 0


def test_chat_memory_disabled_streams_without_source(tmp_path, monkeypatch):
    """平台就绪但个人显式关闭：聊天照常，不产生候选（个人开关优先）。"""
    Session = _make_session(tmp_path)
    with Session() as db:
        user, _ = _seed(db)
        _seed_platform_model(db)
        _configure_hindsight(monkeypatch)
        _opt_in(db, enabled=False)
        observed: dict = {}
        response = conversation_service.chat(
            "conv-1", ChatRequest(message="普通问题"), db, user,
            stream_chat_fn=_fake_stream(observed),
        )
        # 聊天照常：流响应返回、本轮 user/assistant 消息均已落库
        assert response.media_type == "text/event-stream"
        assert observed["assistant_message_id"]
        roles = sorted(
            message.role
            for message in db.query(SuperAssistantMessage).all()
        )
        assert roles == ["assistant", "user"]
        assert db.query(SuperAssistantMemorySource).count() == 0


def test_chat_long_user_input_kept_in_full(tmp_path, monkeypatch):
    """长用户输入全文入队不截断，也不受 context 120 上限影响。"""
    from app.super_assistant.hindsight_memory import MAX_CONTEXT_CHARS

    Session = _make_session(tmp_path)
    long_input = "我的采购偏好：" + "蓝山咖啡豆、手冲滤纸、电子秤；" * 40
    assert len(long_input) > MAX_CONTEXT_CHARS * 5
    with Session() as db:
        user, _ = _seed(db)
        _fully_ready(db, monkeypatch)
        conversation_service.chat(
            "conv-1", ChatRequest(message=long_input), db, user,
            stream_chat_fn=_fake_stream(),
        )
        source = db.query(SuperAssistantMemorySource).one()
        assert source.content == long_input
        assert source.context == ""
        assert len(source.content) == len(long_input)
