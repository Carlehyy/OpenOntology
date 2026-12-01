"""跨会话记忆管理 API 的请求/响应模型。"""
from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


class MemorySettingsOut(BaseModel):
    """跨会话记忆设置：个人开关 + 平台级记忆模型的只读快照。"""

    enabled: bool = Field(description="当前用户的跨会话记忆开关（默认关闭，需自行打开）")
    model_config_id: str | None = Field(
        default=None,
        description=(
            "平台唯一记忆模型的模型配置 id（管理员选定，对全部用户生效）；"
            "未配置为 null。所指配置失效时仍原样返回，以 automatic_ready 为准"
        ),
    )
    automatic_ready: bool = Field(
        description=(
            "平台记忆模型当前是否可用（已选型、启用、类型为 llm 且 provider 受支持），"
            "与自动沉淀的写入闸门同源；为 false 时自动沉淀不写入，显式记忆与召回不受影响"
        ),
    )
    web_url: str | None = Field(
        default=None,
        description="Hindsight 原生控制台根地址，仅管理员可见",
    )


class MemoryConsoleEntryOut(BaseModel):
    # 平台 origin 下的相对中继地址：浏览器经它换取控制面会话 cookie。
    redirect_url: str


class MemorySettingsUpdate(BaseModel):
    enabled: bool | None = Field(
        default=None, description="当前用户的跨会话记忆开关；未传不修改")
    model_config_id: str | None = Field(
        default=None,
        description=(
            "平台唯一记忆模型，仅管理员可写（非管理员携带本字段一律 403）："
            "传模型配置 id 表示选定（须通过记忆模型能力校验，失败 400 且不修改），"
            "显式传 null 表示清空"
        ),
    )


class MemoryStatusOut(BaseModel):
    state: Literal["ready", "unconfigured", "unavailable", "syncing", "error"]
    message: str = ""
    pending_count: int = 0
    failed_count: int = 0
    last_synced_at: datetime | None = None


class SourceOut(BaseModel):
    id: str
    role: str
    content: str
    occurred_at: datetime
    conversation_id: str | None = None
    message_id: str | None = None
    explicit: bool = False
    correction_of: str | None = None
    status: str
    error: str | None = None
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}


class SourceListOut(BaseModel):
    items: list[SourceOut]
    total: int


class SourceCreate(BaseModel):
    content: str = Field(min_length=1, max_length=50_000)
    correction_of: str | None = None


class RecallItemOut(BaseModel):
    id: str
    text: str
    type: str | None = None
    document_id: str | None = None
    occurred_start: str | None = None
    occurred_end: str | None = None
    source_ids: list[str] = Field(default_factory=list)


class MemorySearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=2000)


class MemorySearchOut(BaseModel):
    state: str
    message: str | None = None
    items: list[RecallItemOut] = Field(default_factory=list)
