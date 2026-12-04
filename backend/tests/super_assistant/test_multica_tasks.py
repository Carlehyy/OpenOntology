"""multica 任务中心端点：权限、来源切换、形状、错误、分页、脱敏、配额，
以及任务中心仅有的两种写入（跨列改状态、新增评论）。

只替换网络层（``multica_client._request``）：来源解析、等值校验、事务边界、
HTTP 后重检与字段投影全部走真实服务代码。假上游按上游 cb190810 的响应
形状作答，并记录每个请求（路径、查询、鉴权头、超时、写请求体）；两条写入
路由按钉扎源码的语义在内存里落地（版本只在真实变化时 +1、版本冲突 409
带 ``code=revision_conflict``、评论 201）。
"""
from __future__ import annotations

import inspect
import json
import re
from collections.abc import Callable
from datetime import datetime, timezone
from urllib.parse import unquote, urlsplit
from uuid import UUID

import httpx
import pytest
from fastapi import FastAPI
from fastapi.params import Depends
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.auth.models import User
from app.deps import get_current_user, get_db
from app.shared.database import Base
from app.super_assistant import multica as multica_router
from app.super_assistant import multica_client, multica_service, multica_tasks, provider
from app.super_assistant.models import (
    SuperAssistantMulticaConfig,
    SuperAssistantMulticaProfile,
    SuperAssistantMulticaProfileRevision,
)
from app.super_assistant.schemas import (
    MulticaProfileUpdate,
    MulticaTaskCommentCreate,
    MulticaTaskStatusUpdate,
)

PREFIX = "/api/v2/super-assistant/multica"
TASKS = f"{PREFIX}/tasks"
DEFAULTS = {
    "base_url": "http://127.0.0.1:9090",
    "web_url": "http://127.0.0.1:3000",
    "workspace_id": "ws-default",
    "workspace_name": "平台工作区",
    "token": "platform-token",
}
CUSTOM = {
    "name": "团队实例",
    "base_url": "http://127.0.0.1:8080",
    "web_url": "http://127.0.0.1:18100",
    "workspace_id": "ws-1",
    "workspace_name": "My Workspace",
    "token": "mul-secret",
    "enabled": True,
}
TABLES = (
    SuperAssistantMulticaConfig.__table__, SuperAssistantMulticaProfile.__table__,
    SuperAssistantMulticaProfileRevision.__table__,
)
CARD_KEYS = {
    "id", "identifier", "title", "status", "priority", "assignee_id", "assignee_type",
    "assignee_name", "project_id", "project_name", "status_name", "due_date", "updated_at",
    "issue_revision",
}
# The six native columns a card can be moved between; upstream also knows
# ``cancelled`` and workspace custom keys, which are never a move target here.
LANES = ["backlog", "todo", "in_progress", "in_review", "blocked", "done"]


def _id(index: int) -> str:
    return str(UUID(int=index))


ISSUE, CHILD, OTHER = _id(1), _id(2), _id(3)
AGENT, MEMBER, SQUAD, PROJECT = _id(11), _id(12), _id(13), _id(14)
COMMENT, REPLY = _id(21), _id(22)
# The comment the fake upstream creates for a successful POST.
NEW_COMMENT = _id(29)
STATUS_PATH = f"{TASKS}/{ISSUE}/status"
COMMENT_PATH = f"{TASKS}/{ISSUE}/comments"
# A UUID that actually contains letters, so case checks are meaningful.
LETTERED = "abcdefab-1234-4abc-8def-0123456789ab"
CURSOR = "2026-11-01T00:00:00.123456789Z"


class _Response:
    def __init__(self, status_code=200, payload=None, text=None, headers=None):
        self.status_code = status_code
        self._payload = payload
        self.text = text if text is not None else json.dumps(payload) if payload is not None else ""
        self.headers = headers or {}

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload


class _Upstream:
    """Pinned-shape stand-in for multica, installed at the network seam."""

    def __init__(self):
        self.calls: list[dict] = []
        self.in_transaction: list[bool] = []
        self.probe: Callable[[], bool] | None = None
        self.on_request: Callable[[], None] | None = None
        self.rows: list[dict] = []
        self.total: int | None = None
        self.details: dict[str, object] = {}
        self.children: dict[str, list[dict]] = {}
        self.comments: object = []
        self.comment_headers: dict[str, str] = {}
        self.agents: object = []
        self.members: object = []
        self.squads: object = []
        self.projects: dict[str, object] = {}
        # path prefix -> fixed response or exception, checked before routing
        self.overrides: dict[str, _Response | Exception] = {}
        # (method, path) -> fixed response or exception for a write route; the
        # pinned in-memory handler below answers only when nothing is pinned
        self.writes: dict[tuple[str, str], _Response | Exception] = {}
        # Comments created through POST, newest first in front of ``comments``.
        self.posted: list[dict] = []

    def __call__(self, method, url, **kwargs):
        parts = urlsplit(url)
        headers = kwargs.get("headers") or {}
        call = {
            "method": method, "path": parts.path,
            "query": {key: str(value) for key, value in (kwargs.get("params") or {}).items()},
            "auth": headers.get("Authorization"), "workspace": headers.get("X-Workspace-ID"),
            "timeout": kwargs.get("timeout"),
        }
        if kwargs.get("json") is not None:
            call["json"] = kwargs["json"]
        self.calls.append(call)
        if self.probe is not None:
            self.in_transaction.append(self.probe())
        if self.on_request is not None:
            self.on_request()
        for prefix, outcome in self.overrides.items():
            if parts.path.startswith(prefix):
                if isinstance(outcome, BaseException):
                    raise outcome
                return outcome
        fixed = self.writes.get((method, parts.path))
        if fixed is not None:
            if isinstance(fixed, BaseException):
                raise fixed
            return fixed
        return self._route(method, parts.path, headers, kwargs.get("json") or {})

    def _put_status(self, identity, payload):
        """Pinned UpdateIssue: the precondition is checked before anything is written."""
        detail = self.details.get(identity)
        if not isinstance(detail, dict):
            return _Response(404, {"error": "issue not found"})
        if payload.get("expected_revision") != detail.get("revision"):
            return _Response(409, {
                "error": "resource changed since it was loaded", "code": "revision_conflict",
                "resource_type": "issue", "resource_id": identity,
                "expected_revision": payload.get("expected_revision"),
                "actual_revision": detail.get("revision"),
            })
        if detail.get("status") != payload.get("status"):
            detail["status"] = payload["status"]
            # The pinned UPDATE advances the revision only on a real change.
            detail["revision"] = detail.get("revision", 0) + 1
        return _Response(200, detail)

    def _post_comment(self, identity, payload):
        """Pinned CreateComment: NUL bytes are dropped, empty content is a 400."""
        if not isinstance(self.details.get(identity), dict):
            return _Response(404, {"error": "issue not found"})
        content = str(payload.get("content") or "").replace("\x00", "")
        if not content:
            return _Response(400, {"error": "content is required"})
        row = _comment(NEW_COMMENT, author_type="member", author_id=MEMBER, content=content)
        self.posted.insert(0, row)
        return _Response(201, row)

    def _route(self, method, path, headers, payload):
        workspace = headers.get("X-Workspace-ID", "")
        issue = re.fullmatch(r"/api/issues/([^/]+)(/children|/comments)?", path)
        if issue and issue.group(2) is None and method == "PUT":
            return self._put_status(unquote(issue.group(1)), payload)
        if issue and issue.group(2) == "/comments" and method == "POST":
            return self._post_comment(unquote(issue.group(1)), payload)
        if method != "GET":
            return _Response(405, {"error": "method not allowed"})
        if path == "/api/me":
            return _Response(200, {"name": "admin"})
        if path == "/api/workspaces":
            # Every workspace these test credentials can see (no workspace header on this call).
            return _Response(200, [{"id": name, "name": name, "slug": name}
                                   for name in ("ws-1", "ws-2", "ws-default")])
        if path == "/api/issues":
            return _Response(200, {"issues": self.rows,
                                   "total": len(self.rows) if self.total is None else self.total})
        if issue:
            identity = unquote(issue.group(1))
            if issue.group(2) == "/children":
                return _Response(200, {"issues": self.children.get(identity, [])})
            if issue.group(2) == "/comments":
                if isinstance(self.comments, _Response):
                    return self.comments
                return _Response(200, [*self.posted, *self.comments], headers=self.comment_headers)
            detail = self.details.get(identity)
            if detail is None:
                return _Response(404, {"error": "issue not found"})
            return detail if isinstance(detail, _Response) else _Response(200, detail)
        if path == "/api/agents":
            return _Response(200, self.agents)
        if path == f"/api/workspaces/{workspace}/members":
            return _Response(200, self.members)
        if path == "/api/squads":
            return _Response(200, self.squads)
        project = re.fullmatch(r"/api/projects/([^/]+)", path)
        if project and unquote(project.group(1)) in self.projects:
            found = self.projects[unquote(project.group(1))]
            return found if isinstance(found, _Response) else _Response(200, found)
        return _Response(404, {"error": "not found"})

    def paths(self, prefix: str = "") -> list[str]:
        return [call["path"] for call in self.calls if call["path"].startswith(prefix)]


def _issue(number=1, **overrides):
    row = {
        "id": ISSUE, "workspace_id": "ws-1", "number": number, "identifier": f"WS-{number}",
        "title": f"Task {number}", "description": None, "status": "todo", "status_category": "todo",
        "status_name": "", "priority": "high", "assignee_type": None, "assignee_id": None,
        "creator_type": "member", "creator_id": MEMBER, "parent_issue_id": None,
        "project_id": PROJECT, "position": 1.0, "stage": None, "start_date": "2026-11-01",
        "due_date": "2026-12-01", "created_at": "2026-11-01T00:00:00Z",
        "updated_at": "2026-11-02T03:04:05Z", "revision": 1, "last_activity_at": None,
        "metadata": {"internal": "raw"}, "properties": {"prop": "raw"},
        "reactions": [{"emoji": "+1"}], "attachments": [{"url": "http://127.0.0.1:8080/a"}],
        "labels": [{"id": _id(31), "workspace_id": "ws-1", "name": "backend", "color": "#000"}],
        "source_context": {"prompt": "raw"},
    }
    row.update(overrides)
    return row


def _comment(identity=COMMENT, **overrides):
    row = {
        "id": identity, "issue_id": ISSUE, "author_type": "agent", "author_id": AGENT,
        "content": "comment", "type": "comment", "parent_id": None,
        "created_at": "2026-11-03T00:00:00Z", "updated_at": "2026-11-03T00:00:00Z",
        "revision": 1, "resolved_at": None, "reactions": [], "attachments": [],
    }
    row.update(overrides)
    return row


def _client(tmp_path, monkeypatch, upstream, *, role="editor", user_id="user-1", defaults=True):
    monkeypatch.setattr(multica_client, "_request", upstream)
    if defaults:
        monkeypatch.setattr(multica_service, "_platform_default_settings", lambda: dict(DEFAULTS))
    engine = create_engine(
        f"sqlite:///{tmp_path / 'multica-tasks.db'}", connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(bind=engine, tables=[User.__table__, *TABLES])
    TestingSession = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    with TestingSession() as db:
        db.add_all([
            User(id="user-1", username="owner", email="owner@example.com", password_hash="unused", role="editor"),
            User(id="admin-1", username="root", email="root@example.com", password_hash="unused", role="admin"),
        ])
        db.commit()

    sessions: list = []

    def override_db():
        db = TestingSession()
        sessions.append(db)
        try:
            yield db
        finally:
            db.close()

    app = FastAPI()
    app.include_router(multica_router.router, prefix="/api/v2/super-assistant")
    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = lambda: User(
        id=user_id, username="acting", email="acting@example.com", password_hash="unused", role=role,
    )
    upstream.probe = lambda: sessions[-1].in_transaction()
    return TestClient(app), TestingSession, engine


def _admin(tmp_path, monkeypatch, upstream):
    """A caller allowed to read the shared platform default."""
    return _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")


def _create(client, **overrides):
    created = client.post(f"{PREFIX}/profiles", json={**CUSTOM, **overrides})
    assert created.status_code == 201, created.text
    return created.json()


def _custom(client, **overrides):
    """Create a custom profile and make it the effective source."""
    profile = _create(client, **overrides)
    activated = client.post(f"{PREFIX}/profiles/{profile['id']}/activate")
    assert activated.status_code == 200, activated.text
    return profile


def _binding(profile):
    return {"profile_id": profile["id"], "revision": profile["revision"]}


def _source(client):
    """profile_id / revision exactly as the frontend reads them off the profile list."""
    listing = client.get(f"{PREFIX}/profiles").json()
    active = next(item for item in listing["profiles"] if item["id"] == listing["active_profile_id"])
    return _binding(active)


def _snapshot(engine):
    with engine.connect() as connection:
        return {table.name: sorted(map(repr, connection.execute(select(table)).all())) for table in TABLES}


def _detail(client, binding, issue_id=ISSUE):
    return client.get(f"{TASKS}/{issue_id}", params=binding)


def _comments(client, binding, issue_id=ISSUE, **extra):
    return client.get(f"{TASKS}/{issue_id}/comments", params={**binding, **extra})


def _move(client, binding, status="in_progress", expected_revision=1, issue_id=ISSUE):
    """One cross-column move exactly as the board sends it."""
    return client.patch(
        f"{TASKS}/{issue_id}/status", params=binding,
        json={"status": status, "expected_revision": expected_revision},
    )


def _post(client, binding, content="Looks good", issue_id=ISSUE, **extra):
    """One new comment exactly as the detail pane sends it."""
    return client.post(f"{TASKS}/{issue_id}/comments", params=binding, json={"content": content, **extra})


def _personal(tmp_path, monkeypatch, upstream, role="editor"):
    """A caller whose own personal profile is the effective source."""
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False, role=role)
    return client, _binding(_custom(client))


def _writes(upstream):
    return [call for call in upstream.calls if call["method"] != "GET"]


def _switch_to_second_profile(session_factory, owner_id, second):
    """What POST /profiles/{B}/activate does once its connection check passed."""
    with session_factory() as other:
        multica_service._lock_owner(other, owner_id)
        multica_service._set_active_profile(other, owner_id, multica_service._require_profile(
            other, owner_id, second["id"]))
        multica_service._sync_projection(other, owner_id)
        other.commit()


def _code(response):
    body = response.json()["detail"]
    assert set(body) == {"code", "message"}, body
    return body["code"]


# ---------------------------------------------------------------------------
# Contract
# ---------------------------------------------------------------------------


def test_route_signatures_stay_stable():
    # These handlers live on the multica.py sub-router (not re-exported through
    # router.py), so the architecture signature map does not cover them.
    expected = {
        "list_multica_tasks": (
            "response", "profile_id", "revision", "status", "q", "offset", "limit", "db", "current_user",
        ),
        "get_multica_task": ("response", "issue_id", "profile_id", "revision", "db", "current_user"),
        "list_multica_task_comments": (
            "response", "issue_id", "profile_id", "revision", "before", "before_id", "db", "current_user",
        ),
        "update_multica_task_status": (
            "response", "issue_id", "body", "profile_id", "revision", "db", "current_user",
        ),
        "create_multica_task_comment": (
            "response", "issue_id", "body", "profile_id", "revision", "db", "current_user",
        ),
    }
    signatures = {}
    for name, parameters in expected.items():
        signature = inspect.signature(getattr(multica_router, name), eval_str=True).parameters
        signatures[name] = signature
        assert tuple(signature) == parameters
        assert isinstance(signature["db"].default, Depends)
        assert isinstance(signature["current_user"].default, Depends)
    for name in ("get_multica_task", "list_multica_task_comments",
                 "update_multica_task_status", "create_multica_task_comment"):
        assert signatures[name]["issue_id"].annotation is UUID
    # The route layer owns no business types beyond the two narrow request bodies.
    assert signatures["update_multica_task_status"]["body"].annotation is MulticaTaskStatusUpdate
    assert signatures["create_multica_task_comment"]["body"].annotation is MulticaTaskCommentCreate

    # Query constraints are asserted on the published contract the frontend consumes.
    from app.main import app

    spec = app.openapi()
    paths = [TASKS, f"{TASKS}/{{issue_id}}", f"{TASKS}/{{issue_id}}/comments"]
    write_paths = [f"{TASKS}/{{issue_id}}/status", paths[2]]

    def parameter(path, name, method="get"):
        return next(item for item in spec["paths"][path][method]["parameters"] if item["name"] == name)

    def assert_pinned_binding(path, method):
        operation = spec["paths"][path][method]
        assert operation["security"] == [{"HTTPBearer": []}]
        assert parameter(path, "profile_id", method)["required"] is True
        assert parameter(path, "revision", method)["required"] is True
        assert parameter(path, "revision", method)["schema"]["minimum"] == 1

    for path in paths:
        assert_pinned_binding(path, "get")
    for path in write_paths:
        assert_pinned_binding(path, "patch" if path.endswith("/status") else "post")
    for path, method in [(paths[1], "get"), (paths[2], "get"), (paths[2], "post"), (write_paths[0], "patch")]:
        issue_id = parameter(path, "issue_id", method)
        assert issue_id["in"] == "path" and issue_id["schema"]["format"] == "uuid"
    status = parameter(TASKS, "status")
    assert status["required"] is False
    assert status["schema"]["anyOf"][0]["enum"] == LANES
    offset = parameter(TASKS, "offset")["schema"]
    assert (offset["minimum"], offset["default"]) == (0, 0)
    limit = parameter(TASKS, "limit")["schema"]
    assert (limit["minimum"], limit["maximum"], limit["default"]) == (1, 100, 25)
    # q is the forwarded native identity search: optional, bounded to what the
    # frontend input allows, and never needed to keep the unfiltered board.
    search = parameter(TASKS, "q")
    assert search["required"] is False
    assert search["schema"]["anyOf"][0] == {"type": "string", "maxLength": 200}
    for name in ("before", "before_id"):
        cursor = parameter(paths[2], name)
        assert cursor["required"] is False
        assert cursor["description"]  # documented as an opaque, echoed cursor
    # Documented error contract: {code, message} on every declared error status.
    assert set(spec["components"]["schemas"]["MulticaTaskErrorOut"]["required"]) == {"code", "message"}
    for code in ("403", "409", "429", "502"):
        response = spec["paths"][TASKS]["get"]["responses"][code]
        assert response["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/MulticaTaskErrorOut",
        }

    # The two writes: the same pinned binding, the same error body, and the
    # documented success shapes (card for a move, the created comment for a post).
    schemas = spec["components"]["schemas"]
    patch = spec["paths"][write_paths[0]]["patch"]
    post = spec["paths"][write_paths[1]]["post"]
    assert set(spec["paths"][write_paths[1]]) == {"get", "post"}  # the existing read is untouched
    for operation, code, model in ((patch, "200", "MulticaTaskCardOut"),
                                   (post, "201", "MulticaTaskCommentOut")):
        assert operation["requestBody"]["required"] is True
        assert operation["responses"][code]["content"]["application/json"]["schema"] == {
            "$ref": f"#/components/schemas/{model}",
        }
        for error in ("403", "404", "409", "429", "502"):
            assert operation["responses"][error]["content"]["application/json"]["schema"] == {
                "$ref": "#/components/schemas/MulticaTaskErrorOut",
            }
    assert schemas["MulticaTaskStatusUpdate"]["required"] == ["status", "expected_revision"]
    assert schemas["MulticaTaskStatusUpdate"]["additionalProperties"] is False
    assert schemas["MulticaTaskStatusUpdate"]["properties"]["status"]["enum"] == LANES
    revision = schemas["MulticaTaskStatusUpdate"]["properties"]["expected_revision"]
    assert (revision["type"], revision["minimum"]) == ("integer", 1)
    assert schemas["MulticaTaskCommentCreate"]["required"] == ["content"]
    assert schemas["MulticaTaskCommentCreate"]["additionalProperties"] is False
    content = schemas["MulticaTaskCommentCreate"]["properties"]["content"]
    # Upstream v0.11.0 has no native limit on a member comment; 4000 is the app's.
    assert (content["type"], content["minLength"], content["maxLength"]) == ("string", 1, 4000)
    # The task revision rides on every card and is optional: null means "do not
    # offer a move", never a guessed number.
    card_revision = schemas["MulticaTaskCardOut"]["properties"]["issue_revision"]
    assert "issue_revision" not in schemas["MulticaTaskCardOut"]["required"]
    assert card_revision["anyOf"][0] == {"type": "integer", "minimum": 1}


@pytest.mark.parametrize(("method", "path", "json"), [
    ("GET", TASKS, None),
    ("GET", f"{TASKS}/{ISSUE}", None),
    ("GET", f"{TASKS}/{ISSUE}/comments", None),
    ("PATCH", f"{TASKS}/{ISSUE}/status", {"status": "done", "expected_revision": 1}),
    ("POST", f"{TASKS}/{ISSUE}/comments", {"content": "ok"}),
])
def test_task_routes_inherit_the_unchanged_super_assistant_menu_guard(
    client, db, admin_user, auth_headers, method, path, json,
):
    from app.auth.models import RoleMenuPermission

    admin_user.role = "editor"
    db.add(RoleMenuPermission(role="editor", menu_keys=["overview"]))
    db.commit()

    response = client.request(
        method, path, params={"profile_id": "profile", "revision": 1}, json=json, headers=auth_headers,
    )

    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "MENU_ACCESS_DENIED"


# ---------------------------------------------------------------------------
# Shape: list
# ---------------------------------------------------------------------------


def test_list_sends_the_pinned_query_and_returns_only_card_fields(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(2, id=_id(102), workspace_id="ws-default"), _issue(1, workspace_id="ws-default")]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    response = client.get(TASKS, params=binding)

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    assert upstream.calls == [{
        "method": "GET", "path": "/api/issues",
        "query": {"offset": "0", "limit": "25", "sort": "created_at", "direction": "desc"},
        "auth": f"Bearer {DEFAULTS['token']}", "workspace": "ws-default", "timeout": 20.0,
    }]
    body = response.json()
    assert set(body) == {"items", "total", "next_offset"}
    assert body["total"] == 2 and body["next_offset"] is None
    assert [item["id"] for item in body["items"]] == [_id(102), ISSUE]  # upstream order is kept
    assert set(body["items"][0]) == CARD_KEYS


def test_list_projects_allowlisted_fields_and_only_reads_the_assignee_directory(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(
        1, workspace_id="ws-default", status="in_review_2", status_name="Pending review",
        assignee_type="agent", assignee_id=AGENT,
    )]
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-default", "name": "Reviewer"}]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    # No lane is requested: a custom status (in_review_2) is legal only here, and
    # a lane request would rightly reject it as contradictory data.
    response = client.get(TASKS, params=binding)

    card = response.json()["items"][0]
    assert card == {
        "id": ISSUE, "identifier": "WS-1", "title": "Task 1", "status": "in_review_2",
        "priority": "high", "assignee_id": AGENT, "assignee_type": "agent",
        "assignee_name": "Reviewer",  # one read of the agent directory names the page
        "project_id": PROJECT, "project_name": None, "status_name": "Pending review",
        "due_date": "2026-12-01", "updated_at": "2026-11-02T03:04:05Z",
        "issue_revision": 1,
    }
    # The page itself, then one directory read: never a read per card, never a
    # project read (a project is not guessed into a team).
    assert upstream.paths() == ["/api/issues", "/api/agents"]
    assert "status" not in upstream.calls[0]["query"]
    for raw in ("raw", "metadata", "properties", "reactions", "attachments", "source_context", "creator"):
        assert raw not in response.text


@pytest.mark.parametrize("query", [
    {"limit": 101}, {"limit": 0}, {"offset": -1}, {"status": "cancelled"}, {"status": "open"},
    {"revision": 0}, {"profile_id": ""}, {"q": "x" * 201},
])
def test_list_validation_happens_before_any_upstream_call(tmp_path, monkeypatch, query):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    response = client.get(TASKS, params={**binding, **query})

    assert response.status_code == 422
    assert upstream.calls == []


@pytest.mark.parametrize("missing", ["profile_id", "revision"])
@pytest.mark.parametrize("path", [TASKS, f"{TASKS}/{ISSUE}", f"{TASKS}/{ISSUE}/comments"])
def test_profile_id_and_revision_are_required_on_all_three(tmp_path, monkeypatch, missing, path):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    del binding[missing]
    upstream.calls.clear()

    response = client.get(path, params=binding)

    assert response.status_code == 422
    assert upstream.calls == []


@pytest.mark.parametrize("path", [f"{TASKS}/WS-1", f"{TASKS}/not-a-uuid/comments"])
def test_non_uuid_issue_path_is_rejected_without_upstream_call(tmp_path, monkeypatch, path):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    assert client.get(path, params=binding).status_code == 422
    assert upstream.calls == []


def test_list_pagination_reports_next_offset_and_stops_at_the_end(tmp_path, monkeypatch):
    upstream = _Upstream()
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()
    upstream.total = 30
    upstream.rows = [_issue(n, id=_id(100 + n), workspace_id="ws-default") for n in range(25)]
    first = client.get(TASKS, params=binding).json()
    upstream.rows = [_issue(n, id=_id(200 + n), workspace_id="ws-default") for n in range(5)]
    second = client.get(TASKS, params={**binding, "offset": 25}).json()
    upstream.rows = []
    beyond = client.get(TASKS, params={**binding, "offset": 90}).json()

    assert [call["query"]["offset"] for call in upstream.calls] == ["0", "25", "90"]
    assert len(first["items"]) == 25 and first["total"] == 30 and first["next_offset"] == 25
    assert len(second["items"]) == 5 and second["next_offset"] is None
    # An empty page never yields a cursor, so the client cannot be pinned forever.
    assert beyond["items"] == [] and beyond["next_offset"] is None


# ---------------------------------------------------------------------------
# Shape: list search (q is forwarded, never re-implemented here)
# ---------------------------------------------------------------------------


def test_list_sends_q_in_the_same_upstream_window_as_the_lane(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(9, workspace_id="ws-default", status="in_progress")]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    response = client.get(
        TASKS, params={**binding, "status": "in_progress", "q": "  WS-9\t", "offset": 25, "limit": 10},
    )

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    # One native read: the search rides the same window as the lane, upstream
    # of LIMIT/OFFSET, so the page is cut from the filtered result.
    assert upstream.calls[0]["query"] == {
        "offset": "25", "limit": "10", "sort": "created_at", "direction": "desc",
        "status": "in_progress", "q": "WS-9",
    }
    body = response.json()
    assert set(body) == {"items", "total", "next_offset"} and body["total"] == 1
    assert [item["id"] for item in body["items"]] == [ISSUE]
    assert set(body["items"][0]) == CARD_KEYS


@pytest.mark.parametrize("q", ["", "   ", "\t\n"], ids=["empty", "blank", "whitespace"])
def test_list_treats_a_blank_q_as_no_search(tmp_path, monkeypatch, q):
    upstream = _Upstream()
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    response = client.get(TASKS, params={**binding, "q": q})

    assert response.status_code == 200, response.text
    # The unfiltered board: identical to a request that carries no q at all.
    assert "q" not in upstream.calls[0]["query"]


def test_list_accepts_a_q_of_exactly_200_characters(tmp_path, monkeypatch):
    upstream = _Upstream()
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    response = client.get(TASKS, params={**binding, "q": "x" * 200})

    assert response.status_code == 200, response.text
    assert upstream.calls[0]["query"]["q"] == "x" * 200


def test_list_q_keeps_the_lane_and_workspace_guards(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [
        _issue(1, id=_id(101), workspace_id="ws-default", status="todo"),
        _issue(2, id=_id(102), workspace_id="ws-other", status="todo"),           # foreign workspace
        _issue(3, id=_id(103), workspace_id="ws-default", status="in_progress"),  # wrong lane
    ]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    search = {**binding, "status": "todo", "q": "Task"}

    # A search never relaxes the lane: a drifted row still fails the page.
    drifted = client.get(TASKS, params=search)
    upstream.rows = upstream.rows[:2]
    searched = client.get(TASKS, params=search)

    assert drifted.status_code == 502 and _code(drifted) == "MULTICA_TASK_UPSTREAM_ERROR"
    assert "items" not in drifted.text
    # ...and never widens the workspace: a foreign row is still dropped.
    assert [item["id"] for item in searched.json()["items"]] == [_id(101)]


def test_list_q_pages_through_the_filtered_result(tmp_path, monkeypatch):
    upstream = _Upstream()
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()
    upstream.total = 30
    upstream.rows = [_issue(n, id=_id(100 + n), workspace_id="ws-default") for n in range(25)]
    first = client.get(TASKS, params={**binding, "status": "todo", "q": "Task"}).json()
    upstream.rows = [_issue(n, id=_id(200 + n), workspace_id="ws-default") for n in range(5)]
    second = client.get(TASKS, params={**binding, "status": "todo", "q": "Task", "offset": 25}).json()

    # total / next_offset describe the filtered result, and a later page never
    # leaves the search behind.
    assert [(call["query"]["q"], call["query"]["offset"]) for call in upstream.calls] == [
        ("Task", "0"), ("Task", "25"),
    ]
    assert first["total"] == 30 and first["next_offset"] == 25
    assert len(second["items"]) == 5 and second["next_offset"] is None


def test_list_q_never_bypasses_the_source_gates(tmp_path, monkeypatch):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="editor")
    shared = _source(client)
    upstream.calls.clear()

    denied = client.get(TASKS, params={**shared, "q": "Task"})
    profile = _custom(client)
    upstream.calls.clear()
    stale = client.get(TASKS, params={
        **_binding(profile), "revision": profile["revision"] + 1, "q": "Task",
    })
    missing = client.get(TASKS, params={"profile_id": profile["id"], "q": "Task"})
    allowed = client.get(TASKS, params={**_binding(profile), "q": "Task"})

    # The shared default stays admin-only, with or without a search.
    assert denied.status_code == 403 and _code(denied) == "MULTICA_TASKS_FORBIDDEN"
    assert stale.status_code == 409 and _code(stale) == "MULTICA_TASK_SOURCE_CHANGED"
    assert missing.status_code == 422
    assert allowed.status_code == 200 and allowed.json()["total"] == 0
    # Of the personal-profile requests, only the valid one reached upstream, and
    # only with the personal credential.
    assert [(call["auth"], call["query"]["q"]) for call in upstream.calls] == [
        (f"Bearer {CUSTOM['token']}", "Task"),
    ]


def test_list_drops_unverifiable_rows_but_keeps_upstream_paging(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.total = 40
    upstream.rows = [
        _issue(1, id=_id(101), workspace_id="ws-default"),
        _issue(2, id=_id(102), workspace_id="ws-other"),        # foreign workspace
        _issue(3, id="not-a-uuid", workspace_id="ws-default"),  # no immutable id
        {"title": "no id", "workspace_id": "ws-default"},
    ]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    body = client.get(TASKS, params=binding).json()

    assert [item["id"] for item in body["items"]] == [_id(101)]
    assert body["total"] == 40
    # Advance by the upstream window, not by the rows kept, so a filtered row
    # can never pin the client on one page.
    assert body["next_offset"] == 4


def test_list_lane_fails_closed_when_a_row_has_another_status(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [
        _issue(1, id=_id(101), workspace_id="ws-default", status="todo"),
        _issue(2, id=_id(102), workspace_id="ws-default", status="in_progress"),  # wrong lane
    ]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    response = client.get(TASKS, params={**binding, "status": "todo"})

    # Never render a row in the wrong column: the page fails instead.
    assert response.status_code == 502
    assert _code(response) == "MULTICA_TASK_UPSTREAM_ERROR"
    assert "items" not in response.text


def test_list_lane_checks_only_rows_that_passed_identity_checks(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [
        _issue(1, id=_id(101), workspace_id="ws-default", status="todo"),
        # Unverifiable rows are dropped before the lane check, so they cannot
        # turn a healthy page into an error.
        _issue(2, id=_id(102), workspace_id="ws-other", status="in_progress"),
        {"id": "not-a-uuid", "workspace_id": "ws-default", "status": "in_progress", "title": "x"},
    ]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    body = client.get(TASKS, params={**binding, "status": "todo"}).json()

    assert [item["id"] for item in body["items"]] == [_id(101)]


def test_list_without_a_lane_accepts_any_status(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(1, id=_id(101), workspace_id="ws-default", status="todo"),
                     _issue(2, id=_id(102), workspace_id="ws-default", status="done")]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    body = client.get(TASKS, params=binding).json()

    assert [item["status"] for item in body["items"]] == ["todo", "done"]


# ---------------------------------------------------------------------------
# Shape: the task revision on every card
# ---------------------------------------------------------------------------


def test_cards_carry_the_upstream_issue_revision_on_list_detail_and_children(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(1, workspace_id="ws-default", revision=7)]
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", revision=7)
    upstream.children[ISSUE] = [
        _issue(2, id=CHILD, workspace_id="ws-default", parent_issue_id=ISSUE, revision=3),
    ]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    assert [card["issue_revision"] for card in client.get(TASKS, params=binding).json()["items"]] == [7]
    body = _detail(client, binding).json()

    # It is the task's own revision, separate from the profile revision in the query.
    assert body["issue_revision"] == 7
    assert [child["issue_revision"] for child in body["children"]] == [3]


@pytest.mark.parametrize("raw", [
    pytest.param(None, id="missing"),
    pytest.param("3", id="string"),
    pytest.param(3.0, id="float"),
    pytest.param(True, id="bool"),
    pytest.param(0, id="zero"),  # the pinned native revision starts at 1
    pytest.param(-1, id="negative"),
    pytest.param({"n": 3}, id="object"),
])
def test_an_unusable_upstream_revision_leaves_issue_revision_null(tmp_path, monkeypatch, raw):
    upstream = _Upstream()
    row = _issue(1, workspace_id="ws-default")
    if raw is None:
        del row["revision"]
    else:
        row["revision"] = raw
    upstream.rows = [row]
    upstream.details[ISSUE] = row
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    # "missing/malformed => UI no move": a card never invents a revision.
    assert client.get(TASKS, params=binding).json()["items"][0]["issue_revision"] is None
    assert _detail(client, binding).json()["issue_revision"] is None


# ---------------------------------------------------------------------------
# Shape: who a card is assigned to (list pages only, always optional)
# ---------------------------------------------------------------------------


def test_list_names_assignees_per_kind_that_occurs_and_never_guesses_projects(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [
        _issue(1, id=_id(101), workspace_id="ws-default", assignee_type="squad", assignee_id=SQUAD),
        _issue(2, id=_id(102), workspace_id="ws-default", assignee_type="member", assignee_id=MEMBER),
        _issue(3, id=ISSUE, workspace_id="ws-default", assignee_type="agent", assignee_id=AGENT),
        _issue(4, id=_id(104), workspace_id="ws-default", assignee_type=None, assignee_id=None),
        # Dropped before any lookup is planned: a foreign row never steers a read.
        _issue(5, id=_id(105), workspace_id="ws-other", assignee_type="agent", assignee_id=_id(81)),
        _issue(6, id=_id(106), workspace_id="ws-default", assignee_type="robot", assignee_id=_id(82)),
    ]
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-default", "name": "Reviewer"},
                       {"id": _id(83), "workspace_id": "ws-other", "name": "Foreign agent"}]
    upstream.members = [{"id": _id(60), "workspace_id": "ws-default", "user_id": MEMBER, "name": "Mia",
                         "email": "mia@example.test", "role": "admin"}]
    upstream.squads = [{"id": SQUAD, "workspace_id": "ws-default", "name": "Core squad"}]
    upstream.projects[PROJECT] = {"id": PROJECT, "workspace_id": "ws-default", "title": "Platform"}
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    response = client.get(TASKS, params=binding)

    assert response.status_code == 200, response.text
    cards = {card["id"]: card for card in response.json()["items"]}
    assert [(card["assignee_type"], card["assignee_name"]) for card in cards.values()] == [
        ("squad", "Core squad"), ("member", "Mia"), ("agent", "Reviewer"),
        (None, None),  # unassigned
        ("robot", None),  # an unknown kind is assigned, with no name to show
    ]
    # Every project keeps its id and never gets a name here: no lookup, no guess.
    assert {card["project_name"] for card in cards.values()} == {None}
    assert all(card["project_id"] == PROJECT for card in cards.values())
    # One read per kind that occurs among the verified rows; nothing per card.
    assert upstream.paths() == [
        "/api/issues", "/api/agents", "/api/workspaces/ws-default/members", "/api/squads",
    ]
    timeouts = {call["path"]: call["timeout"] for call in upstream.calls}
    assert timeouts["/api/issues"] == multica_client._TIMEOUT_SECONDS
    assert all(timeouts[path] == multica_tasks.ENRICHMENT_TIMEOUT_SECONDS for path in upstream.paths()[1:])
    # Only display names leave the gateway.
    for raw in ("Foreign agent", "mia@example.test", '"admin"', "Platform"):
        assert raw not in response.text


def test_list_reads_no_directory_for_kinds_that_do_not_occur(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-default", "name": "Reviewer"}]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    upstream.rows = [_issue(1, workspace_id="ws-default", assignee_type="agent", assignee_id=AGENT)]
    upstream.calls.clear()
    assert [card["assignee_name"] for card in client.get(TASKS, params=binding).json()["items"]] == ["Reviewer"]
    assert upstream.paths() == ["/api/issues", "/api/agents"]  # no members or squads read

    upstream.rows = [_issue(1, workspace_id="ws-default", assignee_type=None, assignee_id=None)]
    upstream.calls.clear()
    assert [card["assignee_name"] for card in client.get(TASKS, params=binding).json()["items"]] == [None]
    assert upstream.paths() == ["/api/issues"]  # nothing is assigned: no read at all


@pytest.mark.parametrize(("label", "outcome"), [
    ("rate limited", _Response(429, {"error": "rate limited"})),
    ("server error", _Response(500, {"error": "boom for mul-secret"})),
    ("not JSON", _Response(200, None, text="<html>mul-secret</html>")),
    ("wrong shape", {"agents": "not-a-list"}),
    ("read timeout", httpx.ReadTimeout("mul-secret")),
])
def test_a_failed_list_lookup_never_fails_or_blanks_the_page(tmp_path, monkeypatch, label, outcome):
    upstream = _Upstream()
    upstream.rows = [_issue(1, assignee_type="agent", assignee_id=AGENT)]
    if isinstance(outcome, dict):
        upstream.agents = outcome
    else:
        upstream.overrides["/api/agents"] = outcome
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    provider._daily_limit.clear()

    response = client.get(TASKS, params=binding)

    # Unlike the detail path, a list never surfaces a lookup's rate limit: the
    # verified cards stay and only the name is missing.
    assert response.status_code == 200, label
    assert [(card["assignee_id"], card["assignee_name"]) for card in response.json()["items"]] == [(AGENT, None)]
    assert CUSTOM["token"] not in response.text and "mul-secret" not in response.text
    assert provider.daily_limit_reached() is False


def test_list_lookups_stop_at_the_shared_budget_and_never_read_per_card(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [
        _issue(number, id=_id(100 + number), assignee_type="agent", assignee_id=_id(200 + number))
        for number in range(25)
    ]
    upstream.agents = [
        {"id": _id(200 + number), "workspace_id": "ws-1", "name": f"Agent {number}"} for number in range(25)
    ]
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    cards = client.get(TASKS, params=binding).json()["items"]

    assert [card["assignee_name"] for card in cards] == [f"Agent {number}" for number in range(25)]
    assert upstream.paths() == ["/api/issues", "/api/agents"]

    monkeypatch.setattr(multica_tasks, "ENRICHMENT_BUDGET_SECONDS", 0.0)
    upstream.calls.clear()
    cards = client.get(TASKS, params=binding).json()["items"]

    assert upstream.paths() == ["/api/issues"]
    assert all(card["assignee_id"] and card["assignee_name"] is None for card in cards)


def test_list_lookup_rows_from_another_workspace_never_name_anything(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(1, assignee_type="agent", assignee_id=AGENT)]
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-other", "name": "Foreign agent"}]
    client, binding = _personal(tmp_path, monkeypatch, upstream)

    response = client.get(TASKS, params=binding)

    card = response.json()["items"][0]
    assert (card["assignee_id"], card["assignee_name"]) == (AGENT, None)
    assert "Foreign agent" not in response.text


def test_list_rechecks_the_source_after_its_optional_lookups(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(1, assignee_type="agent", assignee_id=AGENT)]
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-1", "name": "Reviewer"}]
    client, session_factory, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    first = _custom(client, name="A")
    second = _create(client, name="B", workspace_id="ws-2")
    binding = _binding(first)

    # The owner switches profile in another tab while the page's name read is in flight.
    upstream.on_request = lambda: (
        _switch_to_second_profile(session_factory, "user-1", second)
        if upstream.calls[-1]["path"] == "/api/agents" else None
    )

    response = client.get(TASKS, params=binding)

    # The recheck follows the last HTTP call, so the old space's cards and names
    # are never handed to the new one.
    assert response.status_code == 409
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
    assert "items" not in response.text and "Reviewer" not in response.text


# ---------------------------------------------------------------------------
# Shape: detail
# ---------------------------------------------------------------------------


def test_detail_extends_card_with_validated_children_names_labels_and_core(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(
        1, workspace_id="ws-default", description="Do the thing", assignee_type="agent",
        assignee_id=AGENT, parent_issue_id=_id(99), status="in_review_2", status_name="Pending review",
        status_category="in_review", last_activity_at="2026-11-04T05:06:07Z",
        labels=[{"id": _id(31), "workspace_id": "ws-default", "name": "backend"},
                {"id": _id(32), "workspace_id": "ws-default", "name": "backend"},
                {"id": _id(33), "workspace_id": "ws-default", "name": "urgent"}],
    )
    upstream.children[ISSUE] = [
        _issue(2, id=CHILD, workspace_id="ws-default", parent_issue_id=ISSUE, title="Child ok",
               assignee_type="agent", assignee_id=AGENT),
        _issue(3, id=_id(52), workspace_id="ws-default", parent_issue_id=OTHER, title="Someone else's child"),
        _issue(4, id=_id(53), workspace_id="ws-other", parent_issue_id=ISSUE, title="Foreign child"),
    ]
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-default", "name": "Reviewer"}]
    upstream.projects[PROJECT] = {"id": PROJECT, "workspace_id": "ws-default", "title": "Platform"}
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    response = _detail(client, binding)

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    card = {key: body[key] for key in CARD_KEYS}
    assert card == {
        "id": ISSUE, "identifier": "WS-1", "title": "Task 1", "status": "in_review_2", "priority": "high",
        "assignee_id": AGENT, "assignee_type": "agent", "assignee_name": "Reviewer",
        "project_id": PROJECT, "project_name": "Platform", "status_name": "Pending review",
        "due_date": "2026-12-01", "updated_at": "2026-11-02T03:04:05Z", "issue_revision": 1,
    }
    assert set(body) == CARD_KEYS | {
        "description", "children", "web_url", "start_date", "created_at", "labels",
        "number", "status_category", "parent_issue_id", "last_activity_at",
    }
    assert body["description"] == "Do the thing"
    assert body["labels"] == ["backend", "urgent"]
    assert body["number"] == 1 and body["status_category"] == "in_review"
    assert body["parent_issue_id"] == _id(99)
    assert body["start_date"] == "2026-11-01" and body["created_at"] == "2026-11-01T00:00:00Z"
    assert body["last_activity_at"] == "2026-11-04T05:06:07Z"
    assert body["web_url"] is None
    # A child must name this Issue as its parent AND live in the bound workspace.
    assert [(child["id"], child["title"], child["assignee_name"]) for child in body["children"]] == [
        (CHILD, "Child ok", "Reviewer"),
    ]
    # No raw JSON, attachments or source context ever leave the gateway.
    for raw in ("raw", "metadata", "properties", "reactions", "attachments", "source_context",
                "creator", "8080/a", "Someone else's", "Foreign child"):
        assert raw not in response.text
    # One read per kind that occurs; nothing per child.
    assert upstream.paths() == [
        f"/api/issues/{ISSUE}", f"/api/issues/{ISSUE}/children",
        "/api/agents", f"/api/projects/{PROJECT}",
    ]


def test_detail_distinguishes_unassigned_from_assigned_with_unresolved_name(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", assignee_type="squad", assignee_id=SQUAD)
    upstream.projects[PROJECT] = _Response(404, {"error": "project not found"})
    upstream.overrides["/api/squads"] = _Response(500, {"error": "boom"})
    upstream.details[CHILD] = _issue(
        2, id=CHILD, workspace_id="ws-default", assignee_type=None, assignee_id=None, project_id=None,
    )
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    assigned = _detail(client, binding).json()
    unassigned = _detail(client, binding, CHILD).json()

    # An id without a name means "assigned", never "unassigned".
    assert (assigned["assignee_id"], assigned["assignee_type"], assigned["assignee_name"]) == (
        SQUAD, "squad", None)
    assert (assigned["project_id"], assigned["project_name"]) == (PROJECT, None)
    assert (unassigned["assignee_id"], unassigned["assignee_type"], unassigned["assignee_name"]) == (
        None, None, None)
    assert (unassigned["project_id"], unassigned["project_name"]) == (None, None)


def test_lookup_rows_from_another_workspace_never_name_anything(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", assignee_type="agent", assignee_id=AGENT)
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-other", "name": "Foreign agent"}]
    upstream.projects[PROJECT] = {"id": PROJECT, "workspace_id": "ws-other", "title": "Foreign project"}
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    body = _detail(client, binding).json()

    assert (body["assignee_id"], body["assignee_name"]) == (AGENT, None)
    assert (body["project_id"], body["project_name"]) == (PROJECT, None)


def test_unverified_children_never_steer_enrichment(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", assignee_type=None, project_id=None)
    foreign_agent, foreign_project = _id(81), _id(82)
    upstream.children[ISSUE] = [
        # Foreign workspace and wrong parent: dropped before any lookup is planned.
        _issue(2, id=_id(91), workspace_id="ws-other", parent_issue_id=ISSUE,
               assignee_type="agent", assignee_id=foreign_agent, project_id=foreign_project),
        _issue(3, id=_id(92), workspace_id="ws-default", parent_issue_id=OTHER,
               assignee_type="agent", assignee_id=foreign_agent, project_id=foreign_project),
        _issue(4, id=CHILD, workspace_id="ws-default", parent_issue_id=ISSUE,
               assignee_type=None, project_id=None),
    ]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    body = _detail(client, binding).json()

    assert [child["id"] for child in body["children"]] == [CHILD]
    # No verified row names an agent or a project, so nothing is looked up.
    assert upstream.paths() == [f"/api/issues/{ISSUE}", f"/api/issues/{ISSUE}/children"]


def test_project_body_must_name_the_requested_project_of_the_bound_workspace(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default")
    upstream.projects[PROJECT] = {"id": OTHER, "workspace_id": "ws-default", "title": "Impostor"}
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    body = _detail(client, binding).json()

    assert (body["project_id"], body["project_name"]) == (PROJECT, None)
    assert "Impostor" not in json.dumps(body)


def test_web_url_requires_a_verified_same_workspace_slug_and_never_carries_the_pat(tmp_path, monkeypatch):
    upstream = _Upstream()
    web, pat = CUSTOM["web_url"], CUSTOM["token"]
    slug = "ws-1"  # the bound workspace's slug in the workspace directory
    good = f"{web}/{slug}/issues/{ISSUE}"
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))
    for candidate, expected in (
        (None, None),  # the pinned IssueResponse carries no URL at all
        ("https://evil.invalid/" + slug + "/issues/" + ISSUE, None),
        (f"http://127.0.0.1:8080/{slug}/issues/{ISSUE}", None),  # API origin is not the Web origin
        (f"{web}/settings", None),
        (f"{web}/{slug}/issues/{OTHER}", None),                # another Issue
        (f"{web}/ws-2/issues/{ISSUE}", None),                  # another workspace's area
        (good + "?next=evil", None),
        (f"{web}/{pat}/issues/{ISSUE}", None),                 # the PAT reflected in the path
        (good, good),
    ):
        upstream.details[ISSUE] = _issue(1, web_url=candidate)
        assert _detail(client, binding).json()["web_url"] == expected
    # The one optional read that proves the slug is bounded like every other one.
    lookup = next(call for call in reversed(upstream.calls) if call["path"] == "/api/workspaces")
    assert lookup["timeout"] == multica_tasks.ENRICHMENT_TIMEOUT_SECONDS

    # Without a candidate the workspace directory is not even read.
    upstream.details[ISSUE] = _issue(1)
    upstream.calls.clear()
    assert _detail(client, binding).json()["web_url"] is None
    assert "/api/workspaces" not in upstream.paths()

    # A candidate is trusted only when the directory proves the bound workspace's slug.
    upstream.details[ISSUE] = _issue(1, web_url=good)
    upstream.overrides["/api/workspaces"] = _Response(500, {"error": "boom"})
    assert _detail(client, binding).json()["web_url"] is None
    upstream.overrides["/api/workspaces"] = _Response(200, [{"id": "ws-2", "slug": slug}])
    assert _detail(client, binding).json()["web_url"] is None  # slug belongs to another workspace
    upstream.overrides["/api/workspaces"] = _Response(200, [{"id": slug, "slug": pat}])
    upstream.details[ISSUE] = _issue(1, web_url=f"{web}/{pat}/issues/{ISSUE}")
    response = _detail(client, binding)
    assert response.json()["web_url"] is None and pat not in response.text


# ---------------------------------------------------------------------------
# Shape: comments
# ---------------------------------------------------------------------------


def test_comments_first_page_is_bounded_and_the_cursor_stays_opaque(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", assignee_type=None, project_id=None)
    upstream.comments = [_comment(REPLY, author_type=None, author_id=None, parent_id=COMMENT)]
    upstream.comment_headers = {"X-Multica-Next-Before": CURSOR, "X-Multica-Next-Before-Id": COMMENT}
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    first = _comments(client, binding)
    upstream.comments = [_comment(COMMENT, author_type=None, author_id=None)]
    del upstream.comment_headers["X-Multica-Next-Before"]
    second = _comments(client, binding, before=CURSOR, before_id=COMMENT)

    assert first.status_code == 200, first.text
    assert first.headers["cache-control"] == "no-store"
    assert first.json() == {
        "items": [{
            "id": REPLY, "author_name": None, "author_type": None, "content": "comment",
            "created_at": "2026-11-03T00:00:00Z", "parent_id": COMMENT,
        }],
        "next_before": CURSOR, "next_before_id": COMMENT, "truncated": False,
    }
    assert second.json() == {
        "items": [{
            "id": COMMENT, "author_name": None, "author_type": None, "content": "comment",
            "created_at": "2026-11-03T00:00:00Z", "parent_id": None,
        }],
        "next_before": None, "next_before_id": None, "truncated": False,
    }
    # The issue is verified first on every page; recent rides along always and
    # the opaque cursor is forwarded byte-for-byte.
    assert upstream.paths() == [
        f"/api/issues/{ISSUE}", f"/api/issues/{ISSUE}/comments",
        f"/api/issues/{ISSUE}", f"/api/issues/{ISSUE}/comments",
    ]
    assert [call["query"] for call in upstream.calls if call["path"].endswith("/comments")] == [
        {"recent": "25"}, {"recent": "25", "before": CURSOR, "before_id": COMMENT},
    ]


def test_comments_report_server_truncation_and_never_a_cursor_after_it(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default")
    upstream.comment_headers = {
        "X-Multica-Next-Before": CURSOR, "X-Multica-Next-Before-Id": COMMENT,
        "X-Comments-Truncated": "true",
    }
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    body = _comments(client, binding).json()

    assert (body["truncated"], body["next_before"], body["next_before_id"]) == (True, None, None)


@pytest.mark.parametrize(("before", "before_id"), [
    ("mul-secret", COMMENT),              # arbitrary text echoed in a header
    (CURSOR, "mul-secret"),
    ("2026-13-45T99:99:99Z", COMMENT),    # shaped like RFC3339 but not a real instant
    ("2026-11-01T00:00:00", COMMENT),     # no zone
    ("2026-11-01 00:00:00Z", COMMENT),    # space separator
    (CURSOR + "\n", COMMENT),
    (CURSOR, LETTERED.upper()),           # not canonical
    (CURSOR, None),                       # an unpaired header is no cursor
])
def test_unverifiable_cursor_headers_are_never_exposed(tmp_path, monkeypatch, before, before_id):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", assignee_type=None, project_id=None)
    upstream.comment_headers = {"X-Comments-Truncated": "false"}
    if before is not None:
        upstream.comment_headers["X-Multica-Next-Before"] = before
    if before_id is not None:
        upstream.comment_headers["X-Multica-Next-Before-Id"] = before_id
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    response = _comments(client, binding)

    body = response.json()
    assert (body["next_before"], body["next_before_id"], body["truncated"]) == (None, None, False)
    assert "mul-secret" not in response.text


def test_cursor_header_echoing_the_pat_is_suppressed_even_when_the_pat_is_cursor_shaped(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, assignee_type=None, project_id=None)
    upstream.comment_headers = {"X-Multica-Next-Before": CURSOR, "X-Multica-Next-Before-Id": COMMENT}
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client, token=CURSOR))  # a credential shaped like a cursor

    response = _comments(client, binding)

    body = response.json()
    assert (body["next_before"], body["next_before_id"]) == (None, None)
    assert CURSOR not in response.text


def test_comments_drop_rows_of_other_issues_and_expose_the_display_name_only(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default")
    upstream.comments = [
        _comment(COMMENT, author_type="member", author_id=MEMBER, content="Root",
                 quick_action_id=_id(41), suppressed_agent_ids=[AGENT], source_task_id="task-raw"),
        _comment(REPLY, issue_id=OTHER, content="Belongs to another issue"),
        _comment("not-a-uuid", content="No immutable id"),
    ]
    upstream.members = [{"id": _id(60), "workspace_id": "ws-default", "user_id": MEMBER, "name": "Mia",
                         "email": "mia@example.test", "role": "admin"}]
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)

    response = _comments(client, binding)

    assert response.json()["items"] == [{
        "id": COMMENT, "author_name": "Mia", "author_type": "member", "content": "Root",
        "created_at": "2026-11-03T00:00:00Z", "parent_id": None,
    }]
    # Only the display name leaves the gateway: no email, role or raw fields.
    for raw in ("mia@example.test", "admin", "task-raw", "quick_action", "suppressed", "Belongs to another"):
        assert raw not in response.text


@pytest.mark.parametrize("extra", [{"before": CURSOR}, {"before_id": COMMENT}])
def test_unpaired_cursor_is_a_request_error_without_upstream_call(tmp_path, monkeypatch, extra):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    response = _comments(client, binding, **extra)

    assert response.status_code == 400
    assert _code(response) == "MULTICA_TASK_CURSOR_INVALID"
    assert response.headers["cache-control"] == "no-store"
    assert upstream.calls == []


@pytest.mark.parametrize(("before", "before_id"), [
    ("a b", COMMENT),                            # not a timestamp
    ("2026-13-45T99:99:99Z", COMMENT),           # shaped like RFC3339 but not a real instant
    ("2026-11-01T00:00:00", COMMENT),            # no zone
    ("2026-11-01 00:00:00Z", COMMENT),           # space separator
    (CURSOR + "\n", COMMENT),
    (CURSOR, "not-a-uuid"),
    (CURSOR, LETTERED.upper()),                  # not canonical
    (CURSOR, "x" * 200),
    ("mul-secret", COMMENT),                     # must never be forwarded upstream
])
def test_malformed_cursor_is_a_request_error_without_upstream_call(tmp_path, monkeypatch, before, before_id):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    response = _comments(client, binding, before=before, before_id=before_id)

    assert response.status_code == 400
    assert _code(response) == "MULTICA_TASK_CURSOR_INVALID"
    assert upstream.calls == []


def test_comments_verify_the_issue_before_reading_the_thread(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.comments = [_comment()]
    upstream.details[OTHER] = _issue(9, id=OTHER, workspace_id="ws-other")
    client, _, _ = _admin(tmp_path, monkeypatch, upstream)
    binding = _source(client)
    upstream.calls.clear()

    missing = _comments(client, binding)
    foreign = _comments(client, binding, OTHER)

    assert (missing.status_code, foreign.status_code) == (404, 404)
    assert _code(missing) == _code(foreign) == "MULTICA_TASK_NOT_FOUND"
    assert upstream.paths("/comments") == []


# ---------------------------------------------------------------------------
# Permission: the shared platform default is admin-only
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("path", [TASKS, f"{TASKS}/{ISSUE}", f"{TASKS}/{ISSUE}/comments"])
def test_shared_default_is_admin_only_and_is_never_called_for_non_admins(tmp_path, monkeypatch, path):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default")
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="editor")
    binding = _source(client)
    assert client.get(f"{PREFIX}/profiles").json()["profiles"][0]["kind"] == "platform_default"
    upstream.calls.clear()

    denied = client.get(path, params=binding)

    assert denied.status_code == 403
    assert _code(denied) == "MULTICA_TASKS_FORBIDDEN"
    assert upstream.calls == []  # the shared PAT is never even used for others
    assert DEFAULTS["token"] not in denied.text


def test_admin_reads_the_shared_default_scoped_to_its_workspace(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(1, workspace_id="ws-default"), _issue(2, id=_id(71), workspace_id="ws-other")]
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)
    upstream.calls.clear()

    response = client.get(TASKS, params=binding)

    assert response.status_code == 200, response.text
    assert [item["id"] for item in response.json()["items"]] == [ISSUE]
    assert upstream.calls[0]["auth"] == f"Bearer {DEFAULTS['token']}"
    assert upstream.calls[0]["workspace"] == "ws-default"


def test_non_admin_reads_their_own_custom_profile(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="editor")
    binding = _binding(_custom(client))
    upstream.calls.clear()

    response = _detail(client, binding)

    assert response.status_code == 200, response.text
    assert upstream.calls[0]["auth"] == f"Bearer {CUSTOM['token']}"
    assert upstream.calls[0]["workspace"] == "ws-1"


# ---------------------------------------------------------------------------
# Source identity: equality checks only, re-checked after the HTTP window
# ---------------------------------------------------------------------------


def test_expected_profile_only_checks_equality_and_never_selects_the_source(tmp_path, monkeypatch):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    active = _custom(client, name="A")
    inactive = _create(client, name="B", workspace_id="ws-2", token="other-secret")
    assert inactive["is_active"] is False
    assert _source(client) == _binding(active)
    upstream.calls.clear()
    wrong = [
        {**_binding(active), "revision": active["revision"] + 1},  # stale revision
        _binding(inactive),                                          # a profile that is not effective
        {"profile_id": _id(500), "revision": 1},                     # does not exist / not ours
    ]

    for path in (TASKS, f"{TASKS}/{ISSUE}", f"{TASKS}/{ISSUE}/comments"):
        for binding in wrong:
            response = client.get(path, params=binding)
            assert response.status_code == 409, response.text
            assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
            assert response.json()["detail"]["message"] == "multica 任务来源已变更，请刷新后重试"

    # Not one upstream call: in particular the named profile's credential is
    # never decrypted or sent just because the caller asked for it.
    assert upstream.calls == []


def test_stale_revision_after_an_edit_is_source_changed(tmp_path, monkeypatch):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    profile = _custom(client)
    stale = _binding(profile)
    upstream.calls.clear()
    edited = client.patch(f"{PREFIX}/profiles/{profile['id']}", json={"workspace_id": "ws-2"})
    assert edited.json()["revision"] == profile["revision"] + 1

    response = client.get(TASKS, params=stale)

    assert response.status_code == 409
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
    assert upstream.calls == []


def test_effective_source_disabled_mid_request_is_rejected(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(1)]
    client, session_factory, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))

    def disable_in_another_tab():
        # A concurrent owner change while the list request is in flight.
        with session_factory() as other:
            multica_service.update_profile(
                other, "user-1", binding["profile_id"], MulticaProfileUpdate(enabled=False),
            )

    upstream.on_request = disable_in_another_tab

    response = client.get(TASKS, params=binding)

    assert response.status_code == 409
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
    assert "items" not in response.text


def test_effective_source_switched_to_another_profile_mid_request_is_rejected(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, session_factory, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    first = _custom(client, name="A")
    second = _create(client, name="B", workspace_id="ws-2")
    binding = _binding(first)

    def activate_b_elsewhere():
        # What POST /profiles/{B}/activate does once its connection check passed.
        with session_factory() as other:
            multica_service._lock_owner(other, "user-1")
            multica_service._set_active_profile(other, "user-1", multica_service._require_profile(
                other, "user-1", second["id"]))
            multica_service._sync_projection(other, "user-1")
            other.commit()

    upstream.on_request = activate_b_elsewhere

    response = _detail(client, binding)

    assert response.status_code == 409
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
    with session_factory() as check:
        assert multica_service.active_config(check, "user-1").profile_id == second["id"]


def test_source_revoked_mid_request_is_rejected(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, session_factory, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))

    def revoke():
        with session_factory() as other:
            revision = other.scalar(select(SuperAssistantMulticaProfileRevision).where(
                SuperAssistantMulticaProfileRevision.profile_id == binding["profile_id"]))
            revision.revoked_at = datetime.now(timezone.utc).replace(tzinfo=None)
            other.commit()

    upstream.on_request = revoke

    response = _detail(client, binding)

    assert response.status_code == 409
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
    assert "description" not in response.text


def test_unconfigured_maps_to_409_without_upstream_calls(tmp_path, monkeypatch):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    upstream.calls.clear()

    for path in (TASKS, f"{TASKS}/{ISSUE}", f"{TASKS}/{ISSUE}/comments"):
        response = client.get(path, params={"profile_id": _id(500), "revision": 1})
        assert response.status_code == 409
        assert _code(response) == "MULTICA_TASKS_UNCONFIGURED"
    assert upstream.calls == []


# ---------------------------------------------------------------------------
# Errors: not found, rate limit, upstream failure
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("label", "detail"), [
    ("upstream 404", _Response(404, {"error": "issue not found"})),
    ("another issue's body", _issue(1, id=OTHER)),
    ("foreign workspace", _issue(1, workspace_id="ws-2")),
    ("no id", {"workspace_id": "ws-1", "title": "x"}),
    ("empty body", {}),
])
def test_issue_missing_or_mismatched_is_404_without_downstream_reads(
    tmp_path, monkeypatch, label, detail,
):
    upstream = _Upstream()
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-1", "name": "Reviewer"}]
    upstream.comments = [_comment()]
    upstream.details[ISSUE] = detail
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))
    upstream.calls.clear()

    response = _detail(client, binding)

    assert response.status_code == 404, label
    assert _code(response) == "MULTICA_TASK_NOT_FOUND"
    assert upstream.paths() == [f"/api/issues/{ISSUE}"]  # no children, no lookups


@pytest.mark.parametrize("outcome", [
    _Response(429, {"error": "rate limited"}),
    _Response(403, {"error": "DAILY_LIMIT_EXCEEDED"}),
])
def test_rate_limit_and_daily_cap_report_429_without_stopping_autoloop(tmp_path, monkeypatch, outcome):
    upstream = _Upstream()
    upstream.overrides["/api/issues"] = outcome
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))
    provider._daily_limit.clear()

    response = client.get(TASKS, params=binding)

    assert response.status_code == 429
    assert _code(response) == "MULTICA_TASK_RATE_LIMIT"
    # The owner-facing read reports the cap; it must not stop formal AutoLoop work.
    assert provider.daily_limit_reached() is False


def test_daily_cap_is_observed_inside_the_stop_disabled_scope(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.overrides["/api/issues"] = _Response(403, {"error": "DAILY_LIMIT_EXCEEDED"})
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))
    scopes: list[bool] = []
    upstream.on_request = lambda: scopes.append(provider._daily_limit_stop.get())
    provider._daily_limit.clear()

    response = client.get(TASKS, params=binding)

    assert response.status_code == 429
    assert scopes == [False]  # provider.daily_limit_stop_disabled is active during the call
    assert provider._daily_limit_stop.get() is True  # and restored afterwards
    assert provider.daily_limit_reached() is False


@pytest.mark.parametrize("outcome", [
    _Response(500, {"error": "backend exploded for mul-secret"}),  # raw body echoes the PAT
    _Response(200, {"issues": []}),                                # total missing
    _Response(200, {"issues": {}, "total": 0}),                    # wrong shape
    _Response(200, None, text="<html>mul-secret</html>"),           # not JSON
    httpx.ConnectTimeout("mul-secret"),                            # transport failure
    _Response(403, {"error": "forbidden mul-secret"}),              # rejected credential
])
def test_upstream_failures_are_generic_and_never_leak_the_pat_or_raw_body(tmp_path, monkeypatch, outcome):
    upstream = _Upstream()
    upstream.overrides["/api/issues"] = outcome
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))

    response = client.get(TASKS, params=binding)

    assert response.status_code == 502, response.text
    assert _code(response) == "MULTICA_TASK_UPSTREAM_ERROR"
    assert response.headers["cache-control"] == "no-store"
    message = response.json()["detail"]["message"]
    assert CUSTOM["token"] not in response.text
    assert "exploded" not in message and "<html>" not in message and "forbidden" not in message
    assert message == "multica 上游请求失败，请稍后重试"


def test_every_error_body_is_code_plus_message_and_never_stored(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default")
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)

    responses = [
        client.get(f"{TASKS}/{ISSUE}", params={**binding, "revision": 2}),
        client.get(f"{TASKS}/{OTHER}", params=binding),
        client.get(TASKS, params={**binding, "profile_id": _id(500)}),
    ]

    for response in responses:
        assert set(response.json()) == {"detail"}
        detail = response.json()["detail"]
        assert set(detail) == {"code", "message"}
        assert detail["code"].startswith("MULTICA_TASK") and detail["message"]
        assert response.headers["cache-control"] == "no-store"
        assert DEFAULTS["token"] not in response.text
    assert [response.status_code for response in responses] == [409, 404, 409]


# ---------------------------------------------------------------------------
# Redaction
# ---------------------------------------------------------------------------


def test_pat_echoes_are_redacted_in_every_text_field(tmp_path, monkeypatch):
    pat = CUSTOM["token"]
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(
        1, title=f"Rotate {pat} please", description=f"token {pat} leaked",
        assignee_type="agent", assignee_id=AGENT, status_name=f"s {pat}",
        labels=[{"id": _id(31), "workspace_id": "ws-1", "name": f"label {pat}"}],
    )
    upstream.children[ISSUE] = [_issue(2, id=CHILD, parent_issue_id=ISSUE, title=f"child {pat}")]
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-1", "name": f"Agent {pat}"}]
    upstream.projects[PROJECT] = {"id": PROJECT, "workspace_id": "ws-1", "title": f"Project {pat}"}
    upstream.comments = [_comment(content=f"paste {pat} here")]
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))

    detail = _detail(client, binding)
    comments = _comments(client, binding)

    assert detail.status_code == 200 and comments.status_code == 200
    body = detail.json()
    assert body["title"] == "Rotate [redacted] please"
    assert body["description"] == "token [redacted] leaked"
    assert body["assignee_name"] == "Agent [redacted]"
    assert body["project_name"] == "Project [redacted]"
    assert body["status_name"] == "s [redacted]"
    assert body["labels"] == ["label [redacted]"]
    assert body["children"][0]["title"] == "child [redacted]"
    assert comments.json()["items"][0]["content"] == "paste [redacted] here"
    assert pat not in detail.text and pat not in comments.text


def test_pat_echo_is_redacted_on_the_shared_default_for_admins(tmp_path, monkeypatch):
    pat = DEFAULTS["token"]
    upstream = _Upstream()
    upstream.rows = [_issue(1, workspace_id="ws-default", title=f"shared {pat}")]
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)

    response = client.get(TASKS, params=binding)

    assert response.json()["items"][0]["title"] == "shared [redacted]"
    assert pat not in response.text


# ---------------------------------------------------------------------------
# No writes, GET only, no transaction during HTTP
# ---------------------------------------------------------------------------


def test_read_paths_never_write_multica_tables_and_only_use_get(tmp_path, monkeypatch):
    upstream = _Upstream()
    # ISSUE lives in the shared default's workspace, CHILD in the custom one.
    upstream.rows = [_issue(1, workspace_id="ws-default"),
                     _issue(2, id=CHILD, assignee_type="agent", assignee_id=AGENT)]
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default")
    upstream.details[CHILD] = _issue(2, id=CHILD, assignee_type="agent", assignee_id=AGENT)
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-1", "name": "Reviewer"}]
    upstream.comments = [_comment()]
    client, _, engine = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    def assert_reads_are_pure(binding, issue_id, list_reads):
        before = _snapshot(engine)
        upstream.calls.clear()
        assert client.get(TASKS, params=binding).status_code == 200
        assert _detail(client, binding, issue_id).status_code == 200
        assert _comments(client, binding, issue_id).status_code == 200
        assert _snapshot(engine) == before  # reads never write
        assert {call["method"] for call in upstream.calls} == {"GET"}
        # list 1 + its directory reads, detail 4 or 3, comments 2 or 3: no fan-out.
        assert len(upstream.calls) == 6 + list_reads

    # The shared binding must be read first: activating a custom profile is
    # itself a real source switch that makes it stale. Its only verified row is
    # unassigned, so the list reads no directory at all.
    assert_reads_are_pure(_source(client), ISSUE, list_reads=1)
    # The custom binding's verified row names an agent: exactly one directory read.
    assert_reads_are_pure(_binding(_custom(client)), CHILD, list_reads=2)


def test_no_db_transaction_is_open_during_any_upstream_call(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(1, workspace_id="ws-default", assignee_type="member", assignee_id=MEMBER)]
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", assignee_type="agent", assignee_id=AGENT)
    upstream.comments = [_comment(author_type="member", author_id=MEMBER)]
    upstream.members = [{"id": _id(60), "workspace_id": "ws-default", "user_id": MEMBER, "name": "Mia"}]
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)
    upstream.calls.clear()
    upstream.in_transaction.clear()

    assert client.get(TASKS, params=binding).status_code == 200
    assert _detail(client, binding).status_code == 200
    assert _comments(client, binding).status_code == 200

    # list 1 + detail 4 (issue, children, agents, project) + comments 3 (issue, comments, members)
    assert len(upstream.calls) >= 8
    assert upstream.in_transaction == [False] * len(upstream.calls)


def test_rejected_requests_leave_no_transaction_or_writes_behind(tmp_path, monkeypatch):
    upstream = _Upstream()
    client, _, engine = _client(tmp_path, monkeypatch, upstream, role="editor")
    binding = _source(client)  # the first read syncs the deployment default
    before = _snapshot(engine)

    stale = client.get(TASKS, params={"profile_id": _id(500), "revision": 7})
    shared = client.get(TASKS, params=binding)

    assert (stale.status_code, shared.status_code) == (409, 403)
    assert _snapshot(engine) == before


# ---------------------------------------------------------------------------
# Optional enrichment: bounded, short, never per child
# ---------------------------------------------------------------------------


def test_optional_lookups_use_a_short_timeout_and_core_reads_keep_the_default(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", assignee_type="agent", assignee_id=AGENT)
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-default", "name": "Reviewer"}]
    upstream.projects[PROJECT] = {"id": PROJECT, "workspace_id": "ws-default", "title": "Platform"}
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)

    assert _detail(client, binding).status_code == 200

    timeouts = {call["path"]: call["timeout"] for call in upstream.calls}
    assert timeouts[f"/api/issues/{ISSUE}"] == multica_client._TIMEOUT_SECONDS
    assert timeouts[f"/api/issues/{ISSUE}/children"] == multica_client._TIMEOUT_SECONDS
    assert timeouts["/api/agents"] == multica_tasks.ENRICHMENT_TIMEOUT_SECONDS
    assert timeouts[f"/api/projects/{PROJECT}"] == multica_tasks.ENRICHMENT_TIMEOUT_SECONDS
    assert multica_tasks.ENRICHMENT_TIMEOUT_SECONDS < multica_client._TIMEOUT_SECONDS


def test_project_reads_are_per_distinct_project_not_per_child_and_capped(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", project_id=None)
    # 20 children across 10 distinct projects.
    upstream.children[ISSUE] = [
        _issue(2, id=_id(200 + index), workspace_id="ws-default", parent_issue_id=ISSUE,
               project_id=_id(300 + index % 10))
        for index in range(20)
    ]
    for index in range(10):
        upstream.projects[_id(300 + index)] = {"id": _id(300 + index), "workspace_id": "ws-default",
                                               "title": f"P{index}"}
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)

    body = _detail(client, binding).json()

    project_reads = upstream.paths("/api/projects/")
    assert len(project_reads) == multica_tasks.MAX_PROJECT_LOOKUPS
    assert len(set(project_reads)) == len(project_reads)
    # 20 children, 10 projects, 3 reads: 6 children get a name, every child keeps its id.
    children = body["children"]
    assert len(children) == 20 and all(child["project_id"] for child in children)
    assert {child["project_name"] for child in children} == {"P0", "P1", "P2", None}
    assert sum(child["project_name"] is not None for child in children) == 6


def test_out_of_budget_lookups_are_skipped_and_ids_stay(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", assignee_type="agent", assignee_id=AGENT)
    upstream.agents = [{"id": AGENT, "workspace_id": "ws-default", "name": "Reviewer"}]
    monkeypatch.setattr(multica_tasks, "ENRICHMENT_BUDGET_SECONDS", 0.0)
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)

    body = _detail(client, binding).json()

    assert upstream.paths() == [f"/api/issues/{ISSUE}", f"/api/issues/{ISSUE}/children"]
    assert (body["assignee_id"], body["assignee_name"]) == (AGENT, None)


def test_rate_limit_on_an_optional_lookup_is_reported_not_swallowed(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default", assignee_type="agent", assignee_id=AGENT)
    upstream.overrides["/api/agents"] = _Response(429, {"error": "rate limited"})
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)

    response = _detail(client, binding)

    assert response.status_code == 429
    assert _code(response) == "MULTICA_TASK_RATE_LIMIT"


# ---------------------------------------------------------------------------
# Writes: gated before any upstream I/O
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("role", ["viewer", "guest"])  # a read-only role and a custom role
@pytest.mark.parametrize(("label", "call"), [("status", _move), ("comment", _post)])
def test_writes_require_an_admin_or_editor_role_before_any_upstream_call(
    tmp_path, monkeypatch, role, label, call,
):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream, role=role)
    upstream.calls.clear()

    response = call(client, binding)

    assert response.status_code == 403, label
    assert _code(response) == "MULTICA_TASK_WRITE_FORBIDDEN"
    assert response.headers["cache-control"] == "no-store"
    assert upstream.calls == []  # not even the ownership read


@pytest.mark.parametrize(("label", "call"), [("status", _move), ("comment", _post)])
def test_the_shared_default_is_read_only_for_everyone_including_admins(tmp_path, monkeypatch, label, call):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, workspace_id="ws-default")
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)
    upstream.calls.clear()
    decrypted = []
    monkeypatch.setattr(multica_service, "decrypt_token", lambda config: decrypted.append(config))

    response = call(client, binding)

    assert response.status_code == 403, label
    assert _code(response) == "MULTICA_TASK_WRITE_FORBIDDEN"
    assert upstream.calls == []  # not even the ownership read
    assert decrypted == []       # and the shared PAT is never decrypted for a write
    assert DEFAULTS["token"] not in response.text


@pytest.mark.parametrize("body", [
    {},                                              # both fields are required
    {"status": "done"},                              # expected_revision is required
    {"expected_revision": 1},                        # status is required
    {"status": None, "expected_revision": 1},
    {"status": "done", "expected_revision": None},
    {"status": "done", "expected_revision": 0},      # the pinned native revision starts at 1
    {"status": "done", "expected_revision": -1},
    {"status": "done", "expected_revision": "1"},    # strict: a JSON string is not a revision
    {"status": "done", "expected_revision": 1.0},    # strict: a float is not a revision
    {"status": "done", "expected_revision": True},   # a bool is not a revision
    {"status": "done", "expected_revision": 1.5},
    # Not one of the six columns, whatever upstream itself would accept.
    {"status": "cancelled", "expected_revision": 1},
    {"status": "in_review_2", "expected_revision": 1},  # a legal native custom key
    {"status": "Done", "expected_revision": 1},
    {"status": " done", "expected_revision": 1},
    {"status": "", "expected_revision": 1},
    # Fields the gateway must never forward, even next to a valid move.
    {"status": "done", "expected_revision": 1, "position": 1.0},
    {"status": "done", "expected_revision": 1, "assignee_id": AGENT},
    {"status": "done", "expected_revision": 1, "assignee_type": "agent"},
    {"status": "done", "expected_revision": 1, "project_id": PROJECT},
    {"status": "done", "expected_revision": 1, "suppress_run": True},
    {"status": "done", "expected_revision": 1, "handoff_note": "x"},
    {"status": "done", "expected_revision": 1, "title": "renamed"},
    {"status": "done", "expected_revision": 1, "stop_previous_assignee_runs": True},
])
def test_a_move_body_is_validated_before_any_upstream_call(tmp_path, monkeypatch, body):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    response = client.patch(STATUS_PATH, params=binding, json=body)

    assert response.status_code == 422, body
    assert upstream.calls == []


@pytest.mark.parametrize("content", [
    "", " ", "\n\t ", "\u3000",         # blank once trimmed
    "x" * 4001,                          # the app limit; upstream v0.11.0 itself has none
    "a\x00b", "\x00",                    # a literal NUL: the draft must be exactly what is posted
])
def test_comment_content_is_validated_before_any_upstream_call(tmp_path, monkeypatch, content):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    response = _post(client, binding, content)

    assert response.status_code == 422
    assert upstream.calls == []


@pytest.mark.parametrize("extra", [
    {"author_id": MEMBER}, {"author_type": "agent"},
    {"type": "progress_update"}, {"parent_id": COMMENT},
    {"attachment_ids": [_id(31)]}, {"attachments": [{"url": "http://127.0.0.1:8080/a"}]},
    {"suppress_agent_ids": [AGENT]}, {"steer_task_ids": [_id(71)]}, {"steer": True},
    {"quick_action_id": _id(41)}, {"source_task_id": "task-raw"},
])
def test_comment_fields_beyond_content_are_rejected_before_any_upstream_call(tmp_path, monkeypatch, extra):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    response = _post(client, binding, **extra)

    assert response.status_code == 422, extra
    assert upstream.calls == []


def test_a_comment_without_content_is_rejected_before_any_upstream_call(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    for body in ({}, {"content": None}):
        assert client.post(COMMENT_PATH, params=binding, json=body).status_code == 422
    assert upstream.calls == []


@pytest.mark.parametrize("missing", ["profile_id", "revision"])
@pytest.mark.parametrize(("method", "path", "body"), [
    ("PATCH", STATUS_PATH, {"status": "done", "expected_revision": 1}),
    ("POST", COMMENT_PATH, {"content": "ok"}),
])
def test_writes_require_profile_id_and_revision_like_the_reads(tmp_path, monkeypatch, missing, method, path, body):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    del binding[missing]
    upstream.calls.clear()

    response = client.request(method, path, params=binding, json=body)

    assert response.status_code == 422
    assert upstream.calls == []


@pytest.mark.parametrize(("method", "path", "body"), [
    ("PATCH", f"{TASKS}/not-a-uuid/status", {"status": "done", "expected_revision": 1}),
    ("POST", f"{TASKS}/WS-1/comments", {"content": "ok"}),
])
def test_a_non_uuid_issue_path_never_reaches_upstream_on_a_write(tmp_path, monkeypatch, method, path, body):
    upstream = _Upstream()
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    assert client.request(method, path, params=binding, json=body).status_code == 422
    assert upstream.calls == []


# ---------------------------------------------------------------------------
# Writes: cross-column move
# ---------------------------------------------------------------------------


def test_a_move_proves_ownership_then_sends_only_status_and_expected_revision(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    response = _move(client, binding, "in_progress", 1)

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    assert [(call["method"], call["path"]) for call in upstream.calls] == [
        ("GET", f"/api/issues/{ISSUE}"), ("PUT", f"/api/issues/{ISSUE}"),
    ]
    write = upstream.calls[1]
    # No position, no neighbour, no assignee, no run or handoff flag: exactly the
    # two fields of the pinned contract.
    assert write["json"] == {"status": "in_progress", "expected_revision": 1}
    assert write["query"] == {}
    assert write["auth"] == f"Bearer {CUSTOM['token']}"
    assert write["workspace"] == "ws-1"
    assert write["timeout"] == multica_client._TIMEOUT_SECONDS
    body = response.json()
    assert set(body) == CARD_KEYS
    assert (body["id"], body["status"], body["issue_revision"]) == (ISSUE, "in_progress", 2)
    for raw in ("metadata", "properties", "reactions", "attachments", "source_context", "creator", "run_outcome"):
        assert raw not in response.text


@pytest.mark.parametrize("status", LANES)
def test_every_column_is_a_legal_target_and_the_move_shows_on_the_next_read(tmp_path, monkeypatch, status):
    current = next(lane for lane in LANES if lane != status)
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, status=current)
    client, binding = _personal(tmp_path, monkeypatch, upstream)

    moved = _move(client, binding, status, 1)

    assert moved.status_code == 200, moved.text
    assert moved.json()["status"] == status
    detail = _detail(client, binding).json()
    assert (detail["status"], detail["issue_revision"]) == (status, 2)


@pytest.mark.parametrize(("shape", "detail"), [
    ("upstream 404", _Response(404, {"error": "issue not found"})),
    ("another issue's body", _issue(1, id=OTHER)),
    ("foreign workspace", _issue(1, workspace_id="ws-2")),
    ("no id", {"workspace_id": "ws-1", "title": "x"}),
])
@pytest.mark.parametrize(("verb", "call"), [("status", _move), ("comment", _post)])
def test_writes_prove_ownership_before_anything_is_sent(tmp_path, monkeypatch, shape, detail, verb, call):
    upstream = _Upstream()
    upstream.details[ISSUE] = detail
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    response = call(client, binding)

    assert response.status_code == 404, (verb, shape)
    assert _code(response) == "MULTICA_TASK_NOT_FOUND"
    assert upstream.paths() == [f"/api/issues/{ISSUE}"]  # the read alone


def test_a_stale_revision_is_a_known_conflict_and_nothing_is_sent(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, revision=2)  # moved on since the card was loaded
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    response = _move(client, binding, "done", 1)

    assert response.status_code == 409
    assert _code(response) == "MULTICA_TASK_ISSUE_CONFLICT"
    assert response.headers["cache-control"] == "no-store"
    assert upstream.paths() == [f"/api/issues/{ISSUE}"]
    assert upstream.details[ISSUE]["status"] == "todo"


def test_a_revision_conflict_on_the_write_itself_is_issue_conflict(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)

    # Someone moves the task between the ownership read and the write.
    def move_elsewhere():
        if upstream.calls[-1]["method"] == "PUT":
            upstream.details[ISSUE].update(status="blocked", revision=2)

    upstream.on_request = move_elsewhere
    response = _move(client, binding, "done", 1)

    assert response.status_code == 409
    assert _code(response) == "MULTICA_TASK_ISSUE_CONFLICT"
    assert len(_writes(upstream)) == 1  # refused once, never retried


@pytest.mark.parametrize("raw", [
    pytest.param(None, id="missing"),
    pytest.param("2", id="string"),
    pytest.param(2.0, id="float"),
    pytest.param(True, id="bool"),
    pytest.param(0, id="zero"),  # the pinned native revision starts at 1
    pytest.param(-1, id="negative"),
])
def test_a_move_fails_closed_when_the_preflight_revision_cannot_be_proven(tmp_path, monkeypatch, raw):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    if raw is None:
        del upstream.details[ISSUE]["revision"]
    else:
        upstream.details[ISSUE]["revision"] = raw
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    response = _move(client, binding, "done", 2)

    # The pinned IssueResponse always carries a usable revision. Without one the
    # precondition is unprovable and the answer unverifiable: nothing is sent,
    # and it is reported as an upstream read problem, not as a write outcome.
    assert response.status_code == 502
    assert _code(response) == "MULTICA_TASK_UPSTREAM_ERROR"
    assert upstream.paths() == [f"/api/issues/{ISSUE}"]
    assert upstream.details[ISSUE]["status"] == "todo"


@pytest.mark.parametrize("current", [
    "todo",          # already in the target column
    "cancelled",     # outside the six columns: not a move this contract covers
    "in_review_2",   # a workspace custom status
    "Done",
    "",
])
def test_a_same_state_or_unsupported_current_status_is_refused_without_sending(tmp_path, monkeypatch, current):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1, status=current)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    response = _move(client, binding, "todo", 1)

    assert response.status_code == 409, current
    assert _code(response) == "MULTICA_TASK_WRITE_REJECTED"
    assert response.headers["cache-control"] == "no-store"
    assert upstream.paths() == [f"/api/issues/{ISSUE}"]  # ownership only: no write
    assert upstream.details[ISSUE]["status"] == current


@pytest.mark.parametrize(("label", "outcome"), [
    ("workflow step moved", _Response(409, {
        "error": "the issue moved to another step", "code": "workflow_step_moved", "step": "review"})),
    ("target status archived mid-flight", _Response(409, {
        "error": "the target status was archived while this request was in flight"})),
    ("status not in workflow", _Response(400, {
        "error": "not allowed", "code": "status_not_in_workflow", "allowed_statuses": ["todo"]})),
    ("issue in triage", _Response(400, {"error": "locked", "code": "issue_in_triage"})),
    ("unknown status", _Response(400, {"error": 'invalid status "done"; valid values: todo'})),
    ("rejected credential", _Response(401, {"error": "unauthorized"})),
    ("not a number revision", _Response(400, {"error": "expected_revision must be a positive integer"})),
])
def test_other_clear_upstream_rejections_are_write_rejected(tmp_path, monkeypatch, label, outcome):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.writes[("PUT", f"/api/issues/{ISSUE}")] = outcome

    response = _move(client, binding)

    assert response.status_code == 409, label
    assert _code(response) == "MULTICA_TASK_WRITE_REJECTED"
    assert len(_writes(upstream)) == 1
    # The gateway's own words: no upstream sentence is ever relayed.
    assert set(response.json()["detail"]) == {"code", "message"}
    for raw in ("workflow", "triage", "valid values", "unauthorized", "archived"):
        assert raw not in response.json()["detail"]["message"]


@pytest.mark.parametrize(("label", "outcome", "status", "code"), [
    ("upstream forbidden", _Response(403, {"error": "you do not have permission"}), 403,
     "MULTICA_TASK_WRITE_FORBIDDEN"),
    ("issue deleted meanwhile", _Response(404, {"error": "issue not found"}), 404,
     "MULTICA_TASK_NOT_FOUND"),
])
def test_upstream_forbidden_and_not_found_keep_their_meaning(tmp_path, monkeypatch, label, outcome, status, code):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.writes[("PUT", f"/api/issues/{ISSUE}")] = outcome

    response = _move(client, binding)

    assert response.status_code == status, label
    assert _code(response) == code
    assert len(_writes(upstream)) == 1


def _without_revision(**overrides):
    return {key: value for key, value in _issue(1, **overrides).items() if key != "revision"}


@pytest.mark.parametrize(("label", "outcome"), [
    ("connect timeout", httpx.ConnectTimeout("mul-secret")),
    ("read timeout", httpx.ReadTimeout("mul-secret")),
    ("connection reset", httpx.ConnectError("mul-secret")),
    ("write interrupted", httpx.WriteError("mul-secret")),
    ("server error", _Response(500, {"error": "failed to update issue for mul-secret"})),
    ("bad gateway", _Response(502, {"error": "mul-secret"})),
    ("service unavailable", _Response(503, text="<html>mul-secret</html>")),
    ("request timeout", _Response(408, {"error": "request timeout"})),
    ("empty body", _Response(200, {})),
    ("not JSON", _Response(200, None, text="<html>mul-secret</html>")),
    ("another issue", _Response(200, _issue(1, id=OTHER, status="in_progress", revision=2))),
    ("foreign workspace", _Response(200, _issue(1, workspace_id="ws-2", status="in_progress", revision=2))),
    ("status not applied", _Response(200, _issue(1, status="todo", revision=2))),
    ("status remapped", _Response(200, _issue(1, status="done", revision=2))),
    ("revision missing", _Response(200, _without_revision(status="in_progress"))),
    ("revision not advanced", _Response(200, _issue(1, status="in_progress", revision=1))),
    ("revision behind", _Response(200, _issue(1, status="in_progress", revision=0))),
    ("revision malformed", _Response(200, _issue(1, status="in_progress", revision="2"))),
])
def test_an_ambiguous_move_is_unknown_and_never_retried(tmp_path, monkeypatch, label, outcome):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.writes[("PUT", f"/api/issues/{ISSUE}")] = outcome

    response = _move(client, binding)

    assert response.status_code == 502, label
    assert _code(response) == "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"
    assert response.headers["cache-control"] == "no-store"
    # Sent exactly once; nothing of the possibly written card travels back.
    assert len(_writes(upstream)) == 1
    assert set(response.json()) == {"detail"}
    assert CUSTOM["token"] not in response.text and "mul-secret" not in response.text


# ---------------------------------------------------------------------------
# Writes: new comment
# ---------------------------------------------------------------------------


def test_a_comment_proves_ownership_then_posts_content_only(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()

    response = _post(client, binding, "  Looks good 👍\n")

    assert response.status_code == 201, response.text
    assert response.headers["cache-control"] == "no-store"
    assert [(call["method"], call["path"]) for call in upstream.calls] == [
        ("GET", f"/api/issues/{ISSUE}"), ("POST", f"/api/issues/{ISSUE}/comments"),
    ]
    write = upstream.calls[1]
    # Trimmed, and nothing else: no author, attachment, type or run instruction.
    assert write["json"] == {"content": "Looks good 👍"}
    assert write["query"] == {}
    assert write["auth"] == f"Bearer {CUSTOM['token']}"
    assert write["workspace"] == "ws-1"
    assert write["timeout"] == multica_client._TIMEOUT_SECONDS
    # Multica signed it with the real credential. The name is left to the read
    # path that follows; the platform display name is never borrowed.
    assert response.json() == {
        "id": NEW_COMMENT, "author_name": None, "author_type": "member",
        "content": "Looks good 👍", "created_at": "2026-11-03T00:00:00Z", "parent_id": None,
    }
    for raw in ("email", "role", "revision", "trigger", "supplement"):
        assert raw not in response.text
    # The read path then shows it exactly once.
    assert [item["id"] for item in _comments(client, binding).json()["items"]] == [NEW_COMMENT]


def test_comment_content_is_posted_verbatim_up_to_the_app_limit(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    prefix = "# Heading\n\n- [ ] step\n\n`code` **bold** "
    content = prefix + "x" * (4000 - len(prefix))

    # The app limit is exactly 4000 characters of the trimmed text.
    assert MulticaTaskCommentCreate(content=content).content == content
    with pytest.raises(ValidationError):
        MulticaTaskCommentCreate(content=content + "x")

    response = _post(client, binding, content)

    assert response.status_code == 201, response.text
    assert _writes(upstream)[-1]["json"] == {"content": content}
    assert response.json()["content"] == content


@pytest.mark.parametrize(("label", "outcome", "status", "code"), [
    ("empty after NUL strip", _Response(400, {"error": "content is required"}), 409,
     "MULTICA_TASK_WRITE_REJECTED"),
    ("machine-written kind refused", _Response(400, {"error": "invalid comment type"}), 409,
     "MULTICA_TASK_WRITE_REJECTED"),
    ("agent thread rule", _Response(409, {"error": "comment-triggered tasks cannot create top-level comments"}),
     409, "MULTICA_TASK_WRITE_REJECTED"),
    ("issue deleted while waiting", _Response(404, {"error": "issue not found"}), 404,
     "MULTICA_TASK_NOT_FOUND"),
    ("upstream forbidden", _Response(403, {"error": "forbidden"}), 403,
     "MULTICA_TASK_WRITE_FORBIDDEN"),
    ("server error after insert", _Response(500, {"error": "failed to create comment"}), 502,
     "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
    ("read timeout", httpx.ReadTimeout("mul-secret"), 502, "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
    ("no stable id", _Response(201, {"content": "x", "issue_id": ISSUE}), 502,
     "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
    ("id not a uuid", _Response(201, {"id": "not-a-uuid", "issue_id": ISSUE}), 502,
     "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
    ("another issue's thread", _Response(201, _comment(NEW_COMMENT, issue_id=OTHER)), 502,
     "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
    ("content missing", _Response(201, {"id": NEW_COMMENT, "issue_id": ISSUE}), 502,
     "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
    ("content empty", _Response(201, _comment(NEW_COMMENT, content="")), 502,
     "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
    ("content altered", _Response(201, _comment(NEW_COMMENT, content="Looks good ")), 502,
     "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
    ("content not text", _Response(201, _comment(NEW_COMMENT, content=["Looks good"])), 502,
     "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
    ("empty body", _Response(201, None, text=""), 502, "MULTICA_TASK_WRITE_OUTCOME_UNKNOWN"),
])
def test_comment_write_outcomes(tmp_path, monkeypatch, label, outcome, status, code):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.writes[("POST", f"/api/issues/{ISSUE}/comments")] = outcome

    response = _post(client, binding)

    assert response.status_code == status, label
    assert _code(response) == code
    assert response.headers["cache-control"] == "no-store"
    assert len(_writes(upstream)) == 1  # posted once, never resent
    assert set(response.json()) == {"detail"}
    assert CUSTOM["token"] not in response.text and "mul-secret" not in response.text


# ---------------------------------------------------------------------------
# Writes and the source: before versus after the request left
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("label", "call"), [("status", _move), ("comment", _post)])
def test_a_stale_binding_on_a_write_is_source_changed_without_upstream_calls(
    tmp_path, monkeypatch, label, call,
):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()
    wrong = [
        {**binding, "revision": binding["revision"] + 1},  # stale revision
        {"profile_id": _id(500), "revision": 1},            # not ours / does not exist
    ]

    for stale in wrong:
        response = call(client, stale)

        assert response.status_code == 409, label
        assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
        assert response.json()["detail"]["message"] == "multica 任务来源已变更，请刷新后重试"
    assert upstream.calls == []  # the named profile's credential is never used


@pytest.mark.parametrize(("label", "call"), [("status", _move), ("comment", _post)])
def test_unconfigured_writes_are_409_without_upstream_calls(tmp_path, monkeypatch, label, call):
    upstream = _Upstream()
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    upstream.calls.clear()

    response = call(client, {"profile_id": _id(500), "revision": 1})

    assert response.status_code == 409, label
    assert _code(response) == "MULTICA_TASKS_UNCONFIGURED"
    assert upstream.calls == []


def _two_profiles(tmp_path, monkeypatch, upstream):
    """An editor on personal profile A, with personal profile B waiting."""
    client, session_factory, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    first = _custom(client, name="A")
    second = _create(client, name="B", workspace_id="ws-2", token="other-secret")
    upstream.calls.clear()  # the activation checks are not part of the scenario
    return client, session_factory, _binding(first), second


@pytest.mark.parametrize(("label", "call"), [("status", _move), ("comment", _post)])
def test_a_source_switch_during_the_ownership_read_is_refused_before_the_write(
    tmp_path, monkeypatch, label, call,
):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, session_factory, binding, second = _two_profiles(tmp_path, monkeypatch, upstream)
    # The owner switches profile in another tab while the ownership read is in flight.
    upstream.on_request = lambda: _switch_to_second_profile(session_factory, "user-1", second)

    response = call(client, binding)

    # Nothing had left the gateway: this is the plain pre-dispatch refusal.
    assert response.status_code == 409, label
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
    assert upstream.paths() == [f"/api/issues/{ISSUE}"]
    assert _writes(upstream) == []
    assert upstream.details[ISSUE]["status"] == "todo" and upstream.posted == []


@pytest.mark.parametrize(("label", "call", "written"), [
    ("status", _move, lambda upstream: upstream.details[ISSUE]["status"] == "in_progress"),
    ("comment", _post, lambda upstream: [row["content"] for row in upstream.posted] == ["Looks good"]),
])
def test_a_source_switch_after_the_write_left_withholds_the_result(
    tmp_path, monkeypatch, label, call, written,
):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, session_factory, binding, second = _two_profiles(tmp_path, monkeypatch, upstream)
    # The switch lands while the write itself is on the wire.
    upstream.on_request = lambda: (
        _switch_to_second_profile(session_factory, "user-1", second)
        if upstream.calls[-1]["method"] != "GET" else None
    )

    response = call(client, binding)

    assert response.status_code == 409, label
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED_AFTER_WRITE"
    assert response.headers["cache-control"] == "no-store"
    # The old space's result is never handed to the new one, and the message
    # does not pretend the old space was left untouched.
    assert set(response.json()) == {"detail"}
    detail = response.json()["detail"]
    assert detail["code"] == "MULTICA_TASK_SOURCE_CHANGED_AFTER_WRITE" and detail["message"]
    for raw in ("Task 1", "in_progress", "issue_revision", NEW_COMMENT, "Looks good", "未写入"):
        assert raw not in response.text
    # It really was written to the space the owner acted on, exactly once.
    assert written(upstream)
    assert len(_writes(upstream)) == 1
    assert upstream.calls[-1]["auth"] == f"Bearer {CUSTOM['token']}"


def test_a_source_switch_outranks_the_write_outcome_itself(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, session_factory, binding, second = _two_profiles(tmp_path, monkeypatch, upstream)
    upstream.writes[("PUT", f"/api/issues/{ISSUE}")] = _Response(
        409, {"error": "resource changed since it was loaded", "code": "revision_conflict"},
    )
    upstream.on_request = lambda: (
        _switch_to_second_profile(session_factory, "user-1", second)
        if upstream.calls[-1]["method"] != "GET" else None
    )

    response = _move(client, binding)

    # After dispatch the source always decides first, whatever upstream answered.
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED_AFTER_WRITE"


@pytest.mark.parametrize(("label", "call"), [("status", _move), ("comment", _post)])
def test_a_source_disabled_after_the_write_left_is_reported_the_same_way(
    tmp_path, monkeypatch, label, call,
):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, session_factory, binding, _ = _two_profiles(tmp_path, monkeypatch, upstream)

    def disable_in_another_tab():
        if upstream.calls[-1]["method"] != "GET":
            with session_factory() as other:
                multica_service.update_profile(
                    other, "user-1", binding["profile_id"], MulticaProfileUpdate(enabled=False),
                )

    upstream.on_request = disable_in_another_tab

    response = call(client, binding)

    assert response.status_code == 409, label
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED_AFTER_WRITE"
    assert set(response.json()) == {"detail"}


# ---------------------------------------------------------------------------
# Writes: rate limit, AutoLoop, transactions, persistence
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("label", "call"), [("status", _move), ("comment", _post)])
def test_a_rate_limited_ownership_read_stops_before_the_write(tmp_path, monkeypatch, label, call):
    upstream = _Upstream()
    upstream.details[ISSUE] = _Response(429, {"error": "rate limited"})
    client, binding = _personal(tmp_path, monkeypatch, upstream)

    response = call(client, binding)

    assert response.status_code == 429, label
    assert _code(response) == "MULTICA_TASK_RATE_LIMIT"
    assert _writes(upstream) == []


@pytest.mark.parametrize(("verb", "call", "method", "path"), [
    ("status", _move, "PUT", f"/api/issues/{ISSUE}"),
    ("comment", _post, "POST", f"/api/issues/{ISSUE}/comments"),
])
@pytest.mark.parametrize(("label", "outcome"), [
    ("rate limited", _Response(429, {"error": "rate limited"})),
    ("daily cap", _Response(403, {"error": "DAILY_LIMIT_EXCEEDED"})),
])
def test_a_rate_limited_write_is_reported_once_and_never_stops_autoloop(
    tmp_path, monkeypatch, verb, call, method, path, label, outcome,
):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.writes[(method, path)] = outcome
    provider._daily_limit.clear()

    response = call(client, binding)

    assert response.status_code == 429, (verb, label)
    assert _code(response) == "MULTICA_TASK_RATE_LIMIT"
    assert len(_writes(upstream)) == 1
    # The owner's write reports the cap; it must not stop formal AutoLoop work.
    assert provider.daily_limit_reached() is False


@pytest.mark.parametrize(("label", "call", "method"), [
    ("status", _move, "PUT"), ("comment", _post, "POST"),
])
def test_the_daily_cap_scope_covers_the_write_and_is_restored(tmp_path, monkeypatch, label, call, method):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    scopes: list[tuple[str, bool]] = []
    upstream.on_request = lambda: scopes.append(
        (upstream.calls[-1]["method"], provider._daily_limit_stop.get()))
    provider._daily_limit.clear()

    assert call(client, binding).status_code in (200, 201), label

    assert scopes == [("GET", False), (method, False)]
    assert provider._daily_limit_stop.get() is True  # and restored afterwards
    assert provider.daily_limit_reached() is False


def test_no_db_transaction_is_open_during_any_upstream_call_of_a_write(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, binding = _personal(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()
    upstream.in_transaction.clear()

    assert _move(client, binding).status_code == 200
    assert _post(client, binding).status_code == 201

    # 2 + 2 calls; the source rechecks before and after each write commit first.
    assert len(upstream.calls) == 4
    assert upstream.in_transaction == [False] * 4


def test_writes_never_touch_multica_tables(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.details[ISSUE] = _issue(1)
    client, _, engine = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))
    before = _snapshot(engine)

    assert _move(client, binding).status_code == 200
    assert _post(client, binding).status_code == 201
    stale = _move(client, {**binding, "revision": binding["revision"] + 1})

    assert _code(stale) == "MULTICA_TASK_SOURCE_CHANGED"
    assert _snapshot(engine) == before  # a write changes Multica, never local rows
