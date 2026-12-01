"""multica 任务中心只读路径：任务列表、任务详情与原生评论。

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
- 名称富化是可选装饰：只在详情/评论路径按需逐类读取一次上游，逐行校验
  工作区，共享一个很短的时间预算；超时或失败仅名称为空——id 仍在，
  前端不得据此显示"未指派"。
- 只读路径在 ``daily_limit_stop_disabled`` 内调用上游：观察到日限额只
  上报 429，不 halting AutoLoop。
"""
from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from typing import Any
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
    MulticaTaskPageOut,
)

DEFAULT_PAGE_LIMIT = 25
MAX_PAGE_LIMIT = 100
COMMENTS_PAGE_SIZE = 25
# Optional name reads never stack up to the client's default timeout: each one
# is short and all of them together share one small budget per request.
ENRICHMENT_TIMEOUT_SECONDS = 3.0
ENRICHMENT_BUDGET_SECONDS = 6.0
# Project reads are per distinct project id (the task first, then its
# children), never per child, and stop at this many.
MAX_PROJECT_LOOKUPS = 3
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
    db: Session, owner_id: str, profile_id: str, revision: int, *, is_admin: bool,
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
    if config.source_kind == multica_service.PROFILE_KIND_PLATFORM_DEFAULT and not is_admin:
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
    db: Session, owner_id: str, profile_id: str, revision: int, *, is_admin: bool,
) -> _Source:
    """Pin the effective source, then end the transaction before any I/O."""
    try:
        source, error = _load_source(db, owner_id, profile_id, revision, is_admin=is_admin)
    except multica_service.MulticaServiceError as exc:
        source, error = None, _unconfigured(str(exc))
    if error is not None:
        db.rollback()
        raise error
    db.commit()
    return source


def _recheck_source(db: Session, owner_id: str, source: _Source) -> None:
    """After the HTTP window, prove the same immutable revision is still effective.

    ``active_config`` already excludes a switched, disabled, retired or revoked
    binding, so any difference (including "nothing effective") is a change.
    """
    config = multica_service.active_config(db, owner_id)
    unchanged = config is not None and (
        config.profile_id == source.profile_id and config.profile_revision_id == source.revision_id
    )
    db.commit()
    if not unchanged:
        raise _source_changed()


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
# Optional name enrichment (detail and comments only)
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


def _lookup(budget: _Budget, fetch: Callable[[float], Any]) -> Any:
    """Best-effort decoration read: a failure never hides verified core data.

    Out of budget or failed (except a rate limit, which stays visible), the
    caller keeps the id and leaves the name unresolved.
    """
    timeout = budget.timeout()
    if timeout is None:
        return None
    try:
        return _read(lambda: fetch(timeout))
    except MulticaTaskError as exc:
        if exc.status_code == 429:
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
    comments: Iterable[dict[str, Any]] = (),
) -> _Names:
    """Resolve display names: at most one read per kind that occurs, none per child."""
    issues, comments = list(issues), list(comments)
    kinds = {_text(item.get("assignee_type"), source.token) for item in issues}
    kinds |= {_text(item.get("author_type"), source.token) for item in comments}
    kinds.discard(None)

    def directory(kind: str, fetch: Callable[[float], Any], key: str) -> dict[str, str]:
        rows = _lookup(budget, fetch) if kind in kinds else None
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
    )


def list_tasks(
    db: Session,
    owner_id: str,
    *,
    profile_id: str,
    revision: int,
    status: str | None = None,
    offset: int = 0,
    limit: int = DEFAULT_PAGE_LIMIT,
    is_admin: bool = False,
) -> MulticaTaskPageOut:
    """One page of the workspace task list, newest first."""
    source = _resolve_source(db, owner_id, profile_id, revision, is_admin=is_admin)
    rows, total = _read(lambda: multica_client.list_issue_page(
        source.base_url, source.token, source.workspace_id,
        status=status, offset=offset, limit=limit,
    ))
    _recheck_source(db, owner_id, source)
    verified = [row for row in rows if _belongs(source, row)]
    if status is not None and any(row.get("status") != status for row in verified):
        # A lane holds only its own status. A drifted row is never rendered in
        # the wrong column: the page fails rather than showing a wrong lane.
        raise _upstream_failed()
    # The list never fans out for names: upstream already sends what a card shows.
    items = [
        card for row in verified if (card := _card(source, row, _NO_NAMES)) is not None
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
    token = source.token
    items = [
        MulticaTaskCommentOut(
            id=comment_id,
            author_name=_actor_name(
                row, type_key="author_type", id_key="author_id", names=names, token=token),
            author_type=_text(row.get("author_type"), token),
            content=_text(row.get("content"), token) or "",
            created_at=_text(row.get("created_at"), token),
            parent_id=_uuid(row.get("parent_id")),
        )
        for row in rows
        if (comment_id := _uuid(row.get("id"))) is not None
    ]
    return MulticaTaskCommentsOut(
        items=items, next_before=page.next_before, next_before_id=page.next_before_id,
        truncated=page.truncated,
    )
