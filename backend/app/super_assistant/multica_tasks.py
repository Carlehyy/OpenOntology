"""multica 任务中心：任务列表、任务详情、原生评论，以及仅有的两种写入
（跨列改状态、新增评论）。

设计约定（与 multica_service 的来源语义对齐）：
- ``profile_id`` / ``revision`` 只做等值校验：生效来源仍由
  ``sync_deployment_default`` → ``active_config`` 解析，请求参数绝不参与
  选择凭据；不一致即 409 MULTICA_TASK_SOURCE_CHANGED。
- 解析来源并解密凭据后先结束本地事务再发起上游 HTTP；全部 HTTP 结束后
  再读一次生效来源并比对不可变 revision id，覆盖中途切换、停用与撤销。
- 平台默认 profile 使用部署共享凭据，仅管理员可读（403
  MULTICA_TASKS_FORBIDDEN）。
- 上游内容按字段白名单投影为规范 schema，自由文本中的 PAT 一律替换，
  不透出原始 JSON。
- 名称富化是可选装饰：按出现的类型逐类读取一次上游，逐行校验工作区，
  共享一个很短的时间预算。详情/评论路径逐类至多一次，超时或失败仅名称
  为空——id 仍在，前端不得据此显示"未指派"；限流在详情路径照常上报。
  列表路径只解析指派对象（不查项目、不猜所属团队），任何失败（含限流）
  都不阻断列表。
- 只读路径在 ``daily_limit_stop_disabled`` 内调用上游：观察到日限额只
  上报 429，不 halting AutoLoop。
- 列表可按 ``q`` 检索：它只是原样转发上游原生身份搜索（标题逐词匹配，或
  整串是任务编号），与列筛选在上游同一个窗口内先合并再分页；网关不重新
  实现搜索语义，列一致性校验与工作区归属校验照旧。
- 执行状态只读 ``GET /api/agent-task-snapshot`` 一次，再按批用原生 ``ids``
  读取证明每个活跃运行所指的任务确实在本工作区内且可见，绝不按卡片逐个
  请求。只透出 ``{issue_id, status}``：没有任务或智能体 ID、时间与结果，也
  没有快照随带的结局历史。``complete`` 仅在快照逐行有归属、每个活跃任务都
  已确认、且凭据被证明是工作区 owner/admin（其余角色的快照会被上游静默按
  智能体可见性过滤）时为 true；其余情况仍返回已证实的活动，但未出现的任务
  只是未知，不是无运行。畸形或越界的响应是错误，不是部分结果。
- 写入只有两条窄路径。``update_task_status`` 只向 ``PUT /api/issues/{id}``
  提交 ``status`` 与 ``expected_revision``；``create_task_comment`` 只提交
  ``content``。发出之前依次把关：平台角色为管理员或编辑者、生效来源是本人
  的个人配置（平台默认共享来源对所有人只读，含管理员，且不解密）、任务
  归属、任务当前列与版本、目标列不同、来源未变；任何一步不过都拒绝在
  发出之前。
- 请求一旦可能发出，来源优先：复核发现来源已变更一律回答
  MULTICA_TASK_SOURCE_CHANGED_AFTER_WRITE，不带回结果、不暗示未写入。
  上游明确的 4xx 拒绝按语义归类；传输失败、5xx、408 与无法验证的 2xx
  一律 MULTICA_TASK_WRITE_OUTCOME_UNKNOWN。全程不自动重试。
"""
from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, get_args
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.super_assistant import multica_client, multica_service, provider
from app.super_assistant.models import SuperAssistantMulticaProfileRevision
from app.super_assistant.schemas import (
    MulticaTaskCardOut,
    MulticaTaskCommentOut,
    MulticaTaskCommentsOut,
    MulticaTaskDetailOut,
    MulticaTaskExecutionItemOut,
    MulticaTaskExecutionStatusOut,
    MulticaTaskLane,
    MulticaTaskPageOut,
)

DEFAULT_PAGE_LIMIT = 25
MAX_PAGE_LIMIT = 100
COMMENTS_PAGE_SIZE = 25
# The gateway's bound on the native identity search text. The pinned handler
# caps nothing; the frontend input is bounded to the same number.
MAX_QUERY_LENGTH = 200
# Optional name reads never stack up to the client's default timeout: each one
# is short and all of them together share one small budget per request.
ENRICHMENT_TIMEOUT_SECONDS = 3.0
ENRICHMENT_BUDGET_SECONDS = 6.0
# Project reads are per distinct project id (the task first, then its
# children), never per child, and stop at this many.
MAX_PROJECT_LOOKUPS = 3
# The pinned snapshot's active half, ordered by lifecycle progress. ``deferred``
# is active only as a wakeup retry. The snapshot can carry completed / failed
# history. Cancelled, like those outcomes, is never active.
EXECUTION_RANK = {
    "deferred": 0, "queued": 1, "waiting_local_directory": 2, "dispatched": 3, "running": 4,
}
_TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled"})
# Association reads: explicit Issue id sets in bounded batches, each one
# ``ids`` read of at most 50 ids (the pinned window caps at 100 rows), and at
# most four of them. A larger active set stays unconfirmed and is reported as
# incomplete rather than read without bound.
EXECUTION_IDS_BATCH = 50
MAX_EXECUTION_ID_BATCHES = 4
# The pinned snapshot silently drops every task of an agent the caller may not
# view; only these workspace roles are proven to see all of them.
SNAPSHOT_COMPLETE_ROLES = frozenset({"owner", "admin"})
# The six native columns a task can be moved between, the same set the list
# filters by. A task outside them (cancelled, a custom status) is not moved
# by this contract, whichever end of the move it is on.
LANES = frozenset(get_args(MulticaTaskLane))
# Platform roles allowed to write through the task center, on top of the menu
# guard and Multica's own authorization.
WRITE_ROLES = frozenset({"admin", "editor"})
_REDACTED = "[redacted]"


class MulticaTaskError(Exception):
    """任务中心读路径错误：路由层翻译为 HTTP 状态码 + {code, message}。"""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def _source_changed() -> MulticaTaskError:
    return MulticaTaskError(409, "MULTICA_TASK_SOURCE_CHANGED", "multica 任务来源已变更，请刷新后重试")


def _unconfigured(message: str = "multica 尚未配置或未启用") -> MulticaTaskError:
    return MulticaTaskError(409, "MULTICA_TASKS_UNCONFIGURED", message)


def _forbidden() -> MulticaTaskError:
    return MulticaTaskError(
        403, "MULTICA_TASKS_FORBIDDEN", "平台默认 multica 的任务仅管理员可查看，请改用自己的 multica 配置",
    )


def _not_found() -> MulticaTaskError:
    return MulticaTaskError(404, "MULTICA_TASK_NOT_FOUND", "multica 任务不存在或不属于当前工作区")


def _rate_limited() -> MulticaTaskError:
    return MulticaTaskError(429, "MULTICA_TASK_RATE_LIMIT", "multica 请求过于频繁或已达每日限额，请稍后重试")


def _upstream_failed(message: str = "multica 上游请求失败，请稍后重试") -> MulticaTaskError:
    return MulticaTaskError(502, "MULTICA_TASK_UPSTREAM_ERROR", message)


# Write-path errors. Every message is written here: an upstream sentence is
# never relayed, and nothing suggests an automatic retry.

WRITE_FORBIDDEN_ROLE = "仅平台管理员或编辑者可以操作 multica 任务"
WRITE_FORBIDDEN_SHARED = "平台默认 multica 是只读的共享配置，请先启用本人的 multica 配置后再操作"
WRITE_FORBIDDEN_UPSTREAM = "multica 拒绝了本次操作：当前凭据无权执行，未写入任何内容"
WRITE_REJECTED_UPSTREAM = "multica 拒绝了本次操作，未写入任何内容"
WRITE_REJECTED_SAME_STATE = "任务已在目标列，未发送任何更改"
WRITE_REJECTED_UNSUPPORTED = "任务当前状态不在支持的六列内，请在 multica 中操作"


def _write_forbidden(message: str) -> MulticaTaskError:
    return MulticaTaskError(403, "MULTICA_TASK_WRITE_FORBIDDEN", message)


def _issue_conflict() -> MulticaTaskError:
    return MulticaTaskError(409, "MULTICA_TASK_ISSUE_CONFLICT", "任务已被他人更新，请刷新后重试")


def _write_rejected(message: str) -> MulticaTaskError:
    return MulticaTaskError(409, "MULTICA_TASK_WRITE_REJECTED", message)


def _outcome_unknown() -> MulticaTaskError:
    return MulticaTaskError(
        502, "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN",
        "未能确认 multica 是否已执行本次操作，请先在 multica 核对实际结果，再决定是否重发",
    )


def _source_changed_after_write() -> MulticaTaskError:
    return MulticaTaskError(
        409, "MULTICA_TASK_SOURCE_CHANGED_AFTER_WRITE",
        "本次操作已发往变更前的 multica 来源，但生效配置已变更；请到原空间核对实际结果，系统不会重发",
    )


def _uuid(value: Any) -> str | None:
    """Canonical lowercase UUID text, or None for anything else."""
    if value is None or isinstance(value, bool):
        return None
    try:
        return str(UUID(str(value)))
    except (ValueError, AttributeError, TypeError):
        return None


def _redact(text: str | None, token: str) -> str | None:
    return text.replace(token, _REDACTED) if text and token else text


def _text(value: Any, token: str) -> str | None:
    """Upstream string field, or None. Containers and booleans never become text."""
    if value is None or isinstance(value, (bool, dict, list)):
        return None
    return _redact(str(value).strip(), token) or None


def _revision(value: Any) -> int | None:
    """The task's own upstream revision: a real integer >= 1, or None.

    The pinned native revision starts at 1, so 0, negatives, strings, floats
    and booleans all mean "unknown" and never become a move precondition.
    """
    if isinstance(value, int) and not isinstance(value, bool) and value >= 1:
        return value
    return None


# ---------------------------------------------------------------------------
# Source pinning: equality checks only, never source selection
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _Source:
    """Plain values only: nothing here keeps a session or transaction open."""

    profile_id: str
    revision_id: str
    base_url: str
    workspace_id: str
    token: str
    web_url: str | None


def _web_origin(db: Session, owner_id: str, config: Any) -> str | None:
    """Saved explicit browser origin. Display-only, never part of source identity."""
    if config.source_kind == multica_service.PROFILE_KIND_PLATFORM_DEFAULT:
        return multica_service._platform_default_settings()["web_url"] or None
    profile = multica_service._get_profile(db, owner_id, config.profile_id)
    return profile.web_url if profile is not None else None


def _load_source(
    db: Session, owner_id: str, profile_id: str, revision: int, *, is_admin: bool, writing: bool = False,
) -> tuple[_Source | None, MulticaTaskError | None]:
    multica_service.sync_deployment_default(db, owner_id)
    config = multica_service.active_config(db, owner_id)
    if config is None:
        return None, _unconfigured()
    revision_no = db.scalar(select(SuperAssistantMulticaProfileRevision.revision_no).where(
        SuperAssistantMulticaProfileRevision.id == config.profile_revision_id,
    ))
    if config.profile_id != profile_id or revision_no != revision:
        return None, _source_changed()
    if config.source_kind == multica_service.PROFILE_KIND_PLATFORM_DEFAULT:
        if writing:
            # The shared deployment credential is read-only for everyone, admins
            # included: refused here, before the token is ever decrypted.
            return None, _write_forbidden(WRITE_FORBIDDEN_SHARED)
        if not is_admin:
            # The shared deployment credential is admin-only; never decrypted for others.
            return None, _forbidden()
    return _Source(
        profile_id=config.profile_id,
        revision_id=str(config.profile_revision_id),
        base_url=config.base_url,
        workspace_id=config.workspace_id,
        token=multica_service.decrypt_token(config),
        web_url=_web_origin(db, owner_id, config),
    ), None


def _resolve_source(
    db: Session, owner_id: str, profile_id: str, revision: int, *, is_admin: bool, writing: bool = False,
) -> _Source:
    """Pin the effective source, then end the transaction before any I/O."""
    try:
        source, error = _load_source(
            db, owner_id, profile_id, revision, is_admin=is_admin, writing=writing,
        )
    except multica_service.MulticaServiceError as exc:
        source, error = None, _unconfigured(str(exc))
    if error is not None:
        db.rollback()
        raise error
    db.commit()
    return source


def _recheck_source(db: Session, owner_id: str, source: _Source, *, after_write: bool = False) -> None:
    """After the HTTP window, prove the same immutable revision is still effective.

    ``active_config`` already excludes a switched, disabled, retired or revoked
    binding, so any difference (including "nothing effective") is a change.
    Before a write is dispatched that is the ordinary refusal; once it may have
    left, the same fact is reported as ``..._AFTER_WRITE`` instead.
    """
    config = multica_service.active_config(db, owner_id)
    unchanged = config is not None and (
        config.profile_id == source.profile_id and config.profile_revision_id == source.revision_id
    )
    db.commit()
    if not unchanged:
        raise _source_changed_after_write() if after_write else _source_changed()


# ---------------------------------------------------------------------------
# Upstream reads
# ---------------------------------------------------------------------------


def _upstream_error(exc: Exception, *, issue_missing_is_not_found: bool) -> MulticaTaskError:
    status = getattr(exc, "status_code", None)
    if isinstance(exc, provider.DailyLimitExceeded) or status == 429:
        return _rate_limited()
    if issue_missing_is_not_found and status == 404:
        return _not_found()
    if isinstance(exc, multica_client.MulticaRequestError):
        # Transport failure, non-2xx or a malformed body: generic, never the raw response.
        return _upstream_failed()
    # A validation message written by this gateway (never upstream text).
    return _upstream_failed(str(exc))


def _read(call: Callable[[], Any], *, issue_missing_is_not_found: bool = False) -> Any:
    """One upstream read. An observed daily cap is reported without halting AutoLoop."""
    try:
        with provider.daily_limit_stop_disabled():
            return call()
    except (provider.DailyLimitExceeded, multica_client.MulticaClientError) as exc:
        raise _upstream_error(exc, issue_missing_is_not_found=issue_missing_is_not_found) from exc


def _belongs(source: _Source, item: dict[str, Any], *, expected_id: str | None = None) -> bool:
    """The row names exactly the requested Issue inside the bound workspace."""
    identity = _uuid(item.get("id"))
    return (
        identity is not None
        and item.get("workspace_id") == source.workspace_id
        and (expected_id is None or identity == expected_id)
    )


def _fetch_issue(source: _Source, issue_id: UUID) -> dict[str, Any]:
    """Load one Issue and prove the body is exactly the requested one."""
    identity = str(issue_id)
    issue = _read(
        lambda: multica_client.get_issue(source.base_url, source.token, source.workspace_id, identity),
        issue_missing_is_not_found=True,
    )
    if not isinstance(issue, dict) or not _belongs(source, issue, expected_id=identity):
        # Missing, foreign workspace or another Issue: no downstream read may follow.
        raise _not_found()
    return issue


# ---------------------------------------------------------------------------
# Upstream writes: sent once, and the source outranks the outcome
# ---------------------------------------------------------------------------


@contextmanager
def _dispatch_window(db: Session, owner_id: str, source: _Source):
    """The window in which exactly one upstream write is sent.

    Entering proves the source is still effective while nothing has left: a
    change here is the ordinary pre-dispatch refusal. Leaving always rechecks
    first, after success or failure alike, so a change after dispatch outranks
    whatever the write did. No transaction stays open across the window.
    """
    _recheck_source(db, owner_id, source)
    try:
        yield
    finally:
        _recheck_source(db, owner_id, source, after_write=True)


def _write_error(exc: Exception) -> MulticaTaskError:
    """Classify a failed write strictly by what it proves about the remote state.

    Only an explicit 4xx proves nothing was written. Everything else — a
    transport failure, 5xx, 408, a body that is not JSON — leaves the outcome
    unknown and is reported as such. Nothing here is ever retried.
    """
    if isinstance(exc, provider.DailyLimitExceeded):
        return _rate_limited()
    if not isinstance(exc, multica_client.MulticaRequestError) or exc.outcome != "failed":
        return _outcome_unknown()
    status = exc.status_code
    if status is None or status >= 500 or status == 408:
        return _outcome_unknown()
    if status == 429:
        return _rate_limited()
    if status == 403:
        return _write_forbidden(WRITE_FORBIDDEN_UPSTREAM)
    if status == 404:
        return _not_found()
    if status == 409 and exc.code == "revision_conflict":
        return _issue_conflict()
    # An invalid status, triage, workflow rules, another 409, a rejected
    # credential: refused with nothing written, and the gateway supplies the words.
    return _write_rejected(WRITE_REJECTED_UPSTREAM)


# ---------------------------------------------------------------------------
# Optional name enrichment (list: assignees only; detail and comments: all)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _Names:
    agents: dict[str, str]
    members: dict[str, str]
    squads: dict[str, str]
    projects: dict[str, str]


_NO_NAMES = _Names({}, {}, {}, {})
_ACTOR_TABLES = {"agent": "agents", "member": "members", "squad": "squads"}


@dataclass(frozen=True)
class _Budget:
    """Time budget shared by every optional read of one request."""

    deadline: float = field(default_factory=lambda: time.monotonic() + ENRICHMENT_BUDGET_SECONDS)

    def timeout(self) -> float | None:
        """Per-read timeout left, or None once the budget is spent."""
        left = self.deadline - time.monotonic()
        return min(ENRICHMENT_TIMEOUT_SECONDS, left) if left > 0 else None


def _lookup(budget: _Budget, fetch: Callable[[float], Any], *, report_rate_limit: bool = True) -> Any:
    """Best-effort decoration read: a failure never hides verified core data.

    Out of budget or failed, the caller keeps the id and leaves the name
    unresolved. A rate limit normally stays visible; a list page, which must
    not be blocked by its own decoration, passes ``report_rate_limit=False``.
    """
    timeout = budget.timeout()
    if timeout is None:
        return None
    try:
        return _read(lambda: fetch(timeout))
    except MulticaTaskError as exc:
        if report_rate_limit and exc.status_code == 429:
            raise
        return None


def _id_names(source: _Source, rows: Any, key: str) -> dict[str, str]:
    """ID to display name, for rows proven to belong to the bound workspace."""
    table: dict[str, str] = {}
    for row in rows if isinstance(rows, list) else []:
        identity = _uuid(row.get(key)) if isinstance(row, dict) else None
        label = _text(row.get("name"), source.token) if isinstance(row, dict) else None
        if identity and label and row.get("workspace_id") == source.workspace_id:
            table[identity] = label
    return table


def _load_names(
    source: _Source, budget: _Budget, issues: Iterable[dict[str, Any]],
    comments: Iterable[dict[str, Any]] = (), *, projects: bool = True, report_rate_limit: bool = True,
) -> _Names:
    """Resolve display names: at most one read per kind that occurs, none per child.

    ``projects=False`` leaves every project unnamed (a list page never reads a
    project: a project is not guessed into a team); ``report_rate_limit=False``
    keeps every lookup failure, a rate limit included, down to a missing name.
    """
    issues, comments = list(issues), list(comments)
    kinds = {_text(item.get("assignee_type"), source.token) for item in issues}
    kinds |= {_text(item.get("author_type"), source.token) for item in comments}
    kinds.discard(None)

    def directory(kind: str, fetch: Callable[[float], Any], key: str) -> dict[str, str]:
        rows = (
            _lookup(budget, fetch, report_rate_limit=report_rate_limit) if kind in kinds else None
        )
        return _id_names(source, rows, key)

    # Actor directories first: the task's own assignee name matters more
    # than project titles when the shared budget runs short.
    names = _Names(
        agents=directory("agent", lambda timeout: multica_client.list_agent_directory(
            source.base_url, source.token, source.workspace_id, timeout=timeout), "id"),
        members=directory("member", lambda timeout: multica_client.list_workspace_members(
            source.base_url, source.token, source.workspace_id, timeout=timeout), "user_id"),
        squads=directory("squad", lambda timeout: multica_client.list_squads(
            source.base_url, source.token, source.workspace_id, timeout=timeout), "id"),
        projects={},
    )
    if not projects:
        return names
    # The task's own project first, then each distinct child project: never per child.
    project_ids = list(dict.fromkeys(
        identity for item in issues if (identity := _uuid(item.get("project_id")))
    ))
    for project_id in project_ids[:MAX_PROJECT_LOOKUPS]:
        row = _lookup(budget, lambda timeout, project_id=project_id: multica_client.get_project(
            source.base_url, source.token, source.workspace_id, project_id, timeout=timeout,
        ))
        # The body must describe exactly the requested project of the bound workspace.
        if (isinstance(row, dict) and _uuid(row.get("id")) == project_id
                and row.get("workspace_id") == source.workspace_id):
            title = _text(row.get("title"), source.token)
            if title:
                names.projects[project_id] = title
    return names


def _has_url_candidate(item: dict[str, Any]) -> bool:
    """Whether the API supplied any Issue link field at all."""
    return any(
        isinstance(item.get(key), str) and item.get(key) for key in ("url", "web_url", "html_url")
    )


def _workspace_slug(source: _Source, budget: _Budget) -> str | None:
    """Slug of exactly the bound workspace, or None when it cannot be proven."""
    slug = _lookup(budget, lambda timeout: multica_client.lookup_workspace_slug(
        source.base_url, source.token, source.workspace_id, timeout=timeout,
    ))
    return _redact(slug, source.token) if isinstance(slug, str) else None


def _actor_name(
    item: dict[str, Any], *, type_key: str, id_key: str, names: _Names, token: str,
) -> str | None:
    kind = _text(item.get(type_key), token)
    identity = _uuid(item.get(id_key))
    if kind is None or kind not in _ACTOR_TABLES or identity is None:
        return None
    return getattr(names, _ACTOR_TABLES[kind]).get(identity)


# ---------------------------------------------------------------------------
# Projection into the canonical schemas
# ---------------------------------------------------------------------------


def _card(source: _Source, item: dict[str, Any], names: _Names) -> MulticaTaskCardOut | None:
    """Allowlisted fields only; the caller has already proven ``_belongs``."""
    token, identity = source.token, _uuid(item.get("id"))
    if identity is None:
        return None
    project_id = _uuid(item.get("project_id"))
    return MulticaTaskCardOut(
        id=identity,
        identifier=_text(item.get("identifier"), token) or "",
        title=_text(item.get("title"), token) or "",
        status=_text(item.get("status"), token) or "",
        priority=_text(item.get("priority"), token),
        assignee_id=_uuid(item.get("assignee_id")),
        assignee_type=_text(item.get("assignee_type"), token),
        assignee_name=_actor_name(
            item, type_key="assignee_type", id_key="assignee_id", names=names, token=token),
        project_id=project_id,
        project_name=names.projects.get(project_id or ""),
        status_name=_text(item.get("status_name"), token),
        due_date=_text(item.get("due_date"), token),
        updated_at=_text(item.get("updated_at"), token),
        issue_revision=_revision(item.get("revision")),
    )


def _comment_out(row: dict[str, Any], names: _Names, token: str) -> MulticaTaskCommentOut | None:
    """Allowlisted fields only; the caller has already tied the row to one Issue."""
    identity = _uuid(row.get("id"))
    if identity is None:
        return None
    return MulticaTaskCommentOut(
        id=identity,
        author_name=_actor_name(
            row, type_key="author_type", id_key="author_id", names=names, token=token),
        author_type=_text(row.get("author_type"), token),
        content=_text(row.get("content"), token) or "",
        created_at=_text(row.get("created_at"), token),
        parent_id=_uuid(row.get("parent_id")),
    )


def list_tasks(
    db: Session,
    owner_id: str,
    *,
    profile_id: str,
    revision: int,
    status: str | None = None,
    q: str | None = None,
    offset: int = 0,
    limit: int = DEFAULT_PAGE_LIMIT,
    is_admin: bool = False,
) -> MulticaTaskPageOut:
    """One page of the workspace task list, newest first.

    ``q`` is the native identity search, trimmed; blank means no search. It is
    not re-implemented here: upstream ANDs it with ``status`` before cutting
    the window, so ``total`` and ``next_offset`` describe the filtered result,
    and the lane and workspace checks below hold for every row kept.
    """
    source = _resolve_source(db, owner_id, profile_id, revision, is_admin=is_admin)
    rows, total = _read(lambda: multica_client.list_issue_page(
        source.base_url, source.token, source.workspace_id,
        status=status, q=(q or "").strip() or None, offset=offset, limit=limit,
    ))
    verified = [row for row in rows if _belongs(source, row)]
    if status is not None and any(row.get("status") != status for row in verified):
        # A lane holds only its own status. A drifted row is never rendered in
        # the wrong column: the page fails rather than showing a wrong lane.
        raise _upstream_failed()
    # Who a card is assigned to: one directory read per kind that occurs among
    # the verified rows of this page, never per card. It is decoration only — a
    # failed, slow or rate-limited read leaves the page intact with the names
    # missing — and a project is never read or guessed into a team here.
    names = _load_names(source, _Budget(), verified, projects=False, report_rate_limit=False)
    _recheck_source(db, owner_id, source)
    items = [
        card for row in verified if (card := _card(source, row, names)) is not None
    ]
    # Advance by the upstream window, not by the rows kept here, so a row that
    # was filtered out can never pin the client on one page.
    end = offset + len(rows)
    return MulticaTaskPageOut(
        items=items, total=total, next_offset=end if rows and end < total else None,
    )


def get_task(
    db: Session,
    owner_id: str,
    issue_id: UUID,
    *,
    profile_id: str,
    revision: int,
    is_admin: bool = False,
) -> MulticaTaskDetailOut:
    """One task with its direct sub-issues."""
    source = _resolve_source(db, owner_id, profile_id, revision, is_admin=is_admin)
    identity = str(issue_id)
    issue = _fetch_issue(source, issue_id)
    child_rows = _read(lambda: multica_client.list_issue_children(
        source.base_url, source.token, source.workspace_id, identity,
    ))
    child_rows = child_rows if isinstance(child_rows, list) else []
    # A child must name this Issue as its parent and live in the bound workspace.
    # Unverified rows are dropped before any enrichment, so a foreign row can
    # never steer a lookup made with this credential.
    child_rows = [
        row for row in child_rows
        if _belongs(source, row) and _uuid(row.get("parent_issue_id")) == identity
    ]
    budget = _Budget()
    names = _load_names(source, budget, [issue, *child_rows])
    slug = _workspace_slug(source, budget) if _has_url_candidate(issue) else None
    _recheck_source(db, owner_id, source)

    token = source.token
    children = [
        child for row in child_rows
        if (child := _card(source, row, names)) is not None
    ]
    card = _card(source, issue, names)
    assert card is not None  # _fetch_issue proved the immutable id
    labels_field = issue.get("labels")
    labels = list(dict.fromkeys(
        name for label in labels_field if isinstance(label, dict)
        if (name := _text(label.get("name"), token))
    )) if isinstance(labels_field, list) else []
    number = issue.get("number")
    return MulticaTaskDetailOut(
        **card.model_dump(),
        description=_text(issue.get("description"), token),
        children=children,
        # Only a fully verified deep link the API itself supplied for this exact
        # Issue of the bound workspace; never a guessed or cross-space URL.
        web_url=multica_client.verified_issue_web_url(
            source.web_url, issue, workspace_slug=slug, token=token),
        start_date=_text(issue.get("start_date"), token),
        created_at=_text(issue.get("created_at"), token),
        labels=labels,
        number=number if isinstance(number, int) and not isinstance(number, bool) else None,
        status_category=_text(issue.get("status_category"), token),
        parent_issue_id=_uuid(issue.get("parent_issue_id")),
        last_activity_at=_text(issue.get("last_activity_at"), token),
    )


def list_task_comments(
    db: Session,
    owner_id: str,
    issue_id: UUID,
    *,
    profile_id: str,
    revision: int,
    before: str | None = None,
    before_id: str | None = None,
    is_admin: bool = False,
) -> MulticaTaskCommentsOut:
    """One bounded page of native comments, newest threads first."""
    source = _resolve_source(db, owner_id, profile_id, revision, is_admin=is_admin)
    identity = str(issue_id)
    # The thread must belong to an Issue of the bound workspace before it is read.
    _fetch_issue(source, issue_id)
    page = _read(lambda: multica_client.list_recent_comments(
        source.base_url, source.token, source.workspace_id, identity,
        before=before, before_id=before_id, recent=COMMENTS_PAGE_SIZE,
    ))
    page = page if isinstance(page, multica_client.MulticaCommentPage) else multica_client.MulticaCommentPage([])
    # A page is only this Issue's thread: rows naming another Issue are dropped.
    rows = [row for row in page.items if _uuid(row.get("issue_id")) == identity]
    names = _load_names(source, _Budget(), (), comments=rows)
    _recheck_source(db, owner_id, source)
    items = [
        comment for row in rows
        if (comment := _comment_out(row, names, source.token)) is not None
    ]
    return MulticaTaskCommentsOut(
        items=items, next_before=page.next_before, next_before_id=page.next_before_id,
        truncated=page.truncated,
    )


# ---------------------------------------------------------------------------
# Execution status: one workspace-wide snapshot, never a read per card
# ---------------------------------------------------------------------------


def _snapshot_activity(
    source: _Source, rows: list[dict[str, Any]],
) -> tuple[dict[str, str], bool]:
    """The strongest active state per Issue, and whether every row was accounted for.

    An unaccounted row (a status this contract does not know, ``deferred``
    without a wakeup, or a restricted row that still names an Issue) can be
    neither projected nor dismissed: it keeps the view from being called
    complete, and never hides the activity that is proven.
    """
    activity: dict[str, str] = {}
    accounted = True
    for row in rows:
        if (_uuid(row.get("id")) is None
                or row.get("workspace_id") != source.workspace_id
                or not isinstance(row.get("status"), str)):
            # Not a task of the bound workspace: nothing downstream may trust it.
            raise _upstream_failed()
        status = row["status"]
        if status in _TERMINAL_STATUSES:
            continue  # outcome history: never returned, never weighed
        if status not in EXECUTION_RANK:
            accounted = False
            continue
        issue_id = row.get("issue_id")
        identity = None
        if issue_id not in (None, ""):
            identity = _uuid(issue_id)
            if identity is None:
                raise _upstream_failed()
        restricted = row.get("restricted", False)
        if restricted is not False:
            # Multica clears the Issue linkage and omits wakeup_id on private
            # rows. Only the recognizable redacted shape can be dismissed.
            if restricted is not True or identity is not None:
                accounted = False
            continue
        if status == "deferred" and not row.get("wakeup_id"):
            accounted = False
            continue
        if identity is None:
            continue  # a chat, autopilot or quick-create run names no Issue
        if EXECUTION_RANK[status] > EXECUTION_RANK.get(activity.get(identity, ""), -1):
            activity[identity] = status
    return activity, accounted


def _confirmed_issues(source: _Source, issue_ids: list[str]) -> tuple[set[str], bool]:
    """Issues the native ``ids`` read proves to be in the bound workspace, and
    whether the whole active set was covered inside the batch budget."""
    confirmed: set[str] = set()
    batches = [issue_ids[index:index + EXECUTION_IDS_BATCH]
               for index in range(0, len(issue_ids), EXECUTION_IDS_BATCH)]
    for batch in batches[:MAX_EXECUTION_ID_BATCHES]:
        wanted = set(batch)
        rows, _ = _read(lambda: multica_client.list_issue_page(
            source.base_url, source.token, source.workspace_id,
            offset=0, limit=MAX_PAGE_LIMIT, ids=batch,
        ))
        # Only a row naming a requested Issue of the bound workspace counts.
        confirmed.update(
            identity for row in rows
            if (identity := _uuid(row.get("id"))) in wanted
            and _belongs(source, row, expected_id=identity)
        )
    return confirmed, len(batches) <= MAX_EXECUTION_ID_BATCHES


def _sees_all_agents(source: _Source, budget: _Budget) -> bool:
    """Whether the snapshot is proven unfiltered for this very credential.

    The pinned snapshot drops every task of an agent the caller may not view;
    only a workspace owner or admin may view all of them. The role is read
    from upstream alone: ``/api/me`` names the credential, the workspace
    member list names that member's role. Anything short of both is unknown,
    and no platform role is ever consulted.
    """
    me = _lookup(budget, lambda timeout: multica_client.fetch_me(
        source.base_url, source.token, timeout=timeout,
    ))
    user_id = _uuid(me.get("id")) if isinstance(me, dict) else None
    if user_id is None:
        return False
    rows = _lookup(budget, lambda timeout: multica_client.list_workspace_members(
        source.base_url, source.token, source.workspace_id, timeout=timeout,
    ))
    if not isinstance(rows, list):
        return False
    return any(
        _uuid(row.get("user_id")) == user_id and row.get("workspace_id") == source.workspace_id
        and _text(row.get("role"), source.token) in SNAPSHOT_COMPLETE_ROLES
        for row in rows
    )


def execution_status(
    db: Session,
    owner_id: str,
    *,
    profile_id: str,
    revision: int,
    is_admin: bool = False,
) -> MulticaTaskExecutionStatusOut:
    """Which Issues of the bound workspace have a proven active run, and
    whether that answer is known to be complete.

    One workspace-wide snapshot names every active run; each Issue it names
    is then proven visible through bounded ``ids`` reads of the ordinary Issue
    list, never one read per card. Only ``{issue_id, status}`` leaves: no task
    or agent id, no timing, no result, and none of the outcome history the
    snapshot carries beside the active rows.

    ``complete`` is true only when the snapshot was fully accounted for, every
    active Issue was confirmed inside the batch budget, and the credential is
    proven to be a workspace owner or admin. Anything else still returns the
    activity that is proven with ``complete`` false: an Issue missing from
    ``items`` is then unknown, not idle. A malformed or foreign body is an
    error, never a partial answer. The source is rechecked after the HTTP
    window whether the reads succeeded or failed, so a source switched
    mid-flight outranks both.
    """
    source = _resolve_source(db, owner_id, profile_id, revision, is_admin=is_admin)
    try:
        rows = _read(lambda: multica_client.list_agent_task_snapshot(
            source.base_url, source.token, source.workspace_id,
        ))
        activity, accounted = _snapshot_activity(source, rows)
        confirmed, covered = _confirmed_issues(source, list(activity))
        # The caller's vantage can only matter once nothing else is incomplete.
        complete = accounted and covered and confirmed == set(activity)
        if complete:
            complete = _sees_all_agents(source, _Budget())
        result = MulticaTaskExecutionStatusOut(
            items=[MulticaTaskExecutionItemOut(issue_id=issue_id, status=status)
                   for issue_id, status in sorted(activity.items()) if issue_id in confirmed],
            complete=complete,
        )
    finally:
        # A change of source outranks whatever the reads answered or failed with.
        _recheck_source(db, owner_id, source)
    return result


# ---------------------------------------------------------------------------
# Writes: a cross-column move and a new comment, nothing else
# ---------------------------------------------------------------------------


def _write_source(
    db: Session, owner_id: str, profile_id: str, revision: int, *, role: str,
) -> _Source:
    """Gate a write on the platform role and on a personal source, before any I/O."""
    if role not in WRITE_ROLES:
        raise _write_forbidden(WRITE_FORBIDDEN_ROLE)
    return _resolve_source(db, owner_id, profile_id, revision, is_admin=role == "admin", writing=True)


def update_task_status(
    db: Session,
    owner_id: str,
    issue_id: UUID,
    *,
    profile_id: str,
    revision: int,
    status: str,
    expected_revision: int,
    role: str,
) -> MulticaTaskCardOut:
    """Move one task to another column unless anything changed since it was loaded.

    Nothing is sent until every gate passes: role and personal source, the
    binding, ownership of the Issue, a provable revision, the task sitting in
    one of the six columns, that revision equal to ``expected_revision``, a
    different target column, and the source still effective. Then exactly one
    narrow write goes out, the source is rechecked, and the returned body is
    proven to be the requested task in the requested column one revision later
    before any of it is returned.
    """
    source = _write_source(db, owner_id, profile_id, revision, role=role)
    identity = str(issue_id)
    issue = _fetch_issue(source, issue_id)
    current_revision = _revision(issue.get("revision"))
    if current_revision is None:
        # The pinned IssueResponse always carries the task's revision, which
        # starts at 1. Without a usable one the precondition can be neither
        # proven here nor verified in the answer: fail closed, nothing is sent.
        raise _upstream_failed()
    current = _text(issue.get("status"), source.token)
    if current not in LANES:
        # cancelled or a custom status: not a move this contract covers.
        raise _write_rejected(WRITE_REJECTED_UNSUPPORTED)
    if current_revision != expected_revision:
        # Known to be stale: refuse here rather than send a write doomed to 409.
        raise _issue_conflict()
    if current == status:
        # Upstream would commit nothing and not advance the revision, which is
        # indistinguishable from a write that did not land. Never send it.
        raise _write_rejected(WRITE_REJECTED_SAME_STATE)
    try:
        with _dispatch_window(db, owner_id, source), provider.daily_limit_stop_disabled():
            body = multica_client.update_issue_status(
                source.base_url, source.token, source.workspace_id, identity,
                status=status, expected_revision=expected_revision,
            )
    except (provider.DailyLimitExceeded, multica_client.MulticaClientError) as exc:
        raise _write_error(exc) from exc
    card = (
        _card(source, body, _NO_NAMES)
        if isinstance(body, dict) and _belongs(source, body, expected_id=identity) else None
    )
    if (card is None or card.status != status
            or card.issue_revision is None or card.issue_revision <= expected_revision):
        # A 2xx that is not exactly the requested task, in the requested column,
        # one revision later, proves nothing about what was written.
        raise _outcome_unknown()
    return card


def create_task_comment(
    db: Session,
    owner_id: str,
    issue_id: UUID,
    *,
    profile_id: str,
    revision: int,
    content: str,
    role: str,
) -> MulticaTaskCommentOut:
    """Post one comment as the credential's own Multica identity.

    Nothing is sent until role, personal source, binding and ownership of the
    Issue are proven and the source is rechecked. Then exactly one POST with
    the content alone goes out, the source is rechecked, and the body must be
    a stable comment id on this very Issue carrying exactly the posted text
    (the pinned handler stores a member's content verbatim). The author's
    display name is left to the comment read that follows; the platform display
    name is never used.
    """
    source = _write_source(db, owner_id, profile_id, revision, role=role)
    identity = str(issue_id)
    _fetch_issue(source, issue_id)
    try:
        with _dispatch_window(db, owner_id, source), provider.daily_limit_stop_disabled():
            created = multica_client.create_comment(
                source.base_url, source.token, source.workspace_id, identity, content=content,
            )
    except (provider.DailyLimitExceeded, multica_client.MulticaClientError) as exc:
        raise _write_error(exc) from exc
    row = created.comment if isinstance(created, multica_client.MulticaCommentResult) else None
    if (not isinstance(row, dict) or _uuid(row.get("id")) is None
            or row.get("issue_id") != identity or row.get("content") != content):
        # A 2xx without a stable id on this Issue and the very text that was
        # posted is a comment the caller could not use: prove it or report unknown.
        raise _outcome_unknown()
    comment = _comment_out(row, _NO_NAMES, source.token)
    assert comment is not None  # the stable id was proven above
    return comment
