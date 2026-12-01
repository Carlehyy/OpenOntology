"""multica 任务中心只读端点：权限、来源切换、形状、错误、分页、脱敏、
无写入与配额。

只替换网络层（``multica_client._request``）：来源解析、等值校验、事务边界、
HTTP 后重检与字段投影全部走真实服务代码。假上游按上游 cb190810 的响应
形状作答，并记录每个请求（路径、查询、鉴权头、超时）。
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
from app.super_assistant.schemas import MulticaProfileUpdate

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
}


def _id(index: int) -> str:
    return str(UUID(int=index))


ISSUE, CHILD, OTHER = _id(1), _id(2), _id(3)
AGENT, MEMBER, SQUAD, PROJECT = _id(11), _id(12), _id(13), _id(14)
COMMENT, REPLY = _id(21), _id(22)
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

    def __call__(self, method, url, **kwargs):
        parts = urlsplit(url)
        headers = kwargs.get("headers") or {}
        self.calls.append({
            "method": method, "path": parts.path,
            "query": {key: str(value) for key, value in (kwargs.get("params") or {}).items()},
            "auth": headers.get("Authorization"), "workspace": headers.get("X-Workspace-ID"),
            "timeout": kwargs.get("timeout"),
        })
        if self.probe is not None:
            self.in_transaction.append(self.probe())
        if self.on_request is not None:
            self.on_request()
        for prefix, outcome in self.overrides.items():
            if parts.path.startswith(prefix):
                if isinstance(outcome, BaseException):
                    raise outcome
                return outcome
        return self._route(method, parts.path, headers)

    def _route(self, method, path, headers):
        workspace = headers.get("X-Workspace-ID", "")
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
        issue = re.fullmatch(r"/api/issues/([^/]+)(/children|/comments)?", path)
        if issue:
            identity = unquote(issue.group(1))
            if issue.group(2) == "/children":
                return _Response(200, {"issues": self.children.get(identity, [])})
            if issue.group(2) == "/comments":
                return self.comments if isinstance(self.comments, _Response) else _Response(
                    200, self.comments, headers=self.comment_headers)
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
            "response", "profile_id", "revision", "status", "offset", "limit", "db", "current_user",
        ),
        "get_multica_task": ("response", "issue_id", "profile_id", "revision", "db", "current_user"),
        "list_multica_task_comments": (
            "response", "issue_id", "profile_id", "revision", "before", "before_id", "db", "current_user",
        ),
    }
    signatures = {}
    for name, parameters in expected.items():
        signature = inspect.signature(getattr(multica_router, name), eval_str=True).parameters
        signatures[name] = signature
        assert tuple(signature) == parameters
        assert isinstance(signature["db"].default, Depends)
        assert isinstance(signature["current_user"].default, Depends)
    for name in ("get_multica_task", "list_multica_task_comments"):
        assert signatures[name]["issue_id"].annotation is UUID

    # Query constraints are asserted on the published contract the frontend consumes.
    from app.main import app

    spec = app.openapi()
    paths = [TASKS, f"{TASKS}/{{issue_id}}", f"{TASKS}/{{issue_id}}/comments"]

    def parameter(path, name):
        return next(item for item in spec["paths"][path]["get"]["parameters"] if item["name"] == name)

    for path in paths:
        operation = spec["paths"][path]["get"]
        assert operation["security"] == [{"HTTPBearer": []}]
        assert parameter(path, "profile_id")["required"] is True
        assert parameter(path, "revision")["required"] is True
        assert parameter(path, "revision")["schema"]["minimum"] == 1
    for path in paths[1:]:
        issue_id = parameter(path, "issue_id")
        assert issue_id["in"] == "path" and issue_id["schema"]["format"] == "uuid"
    status = parameter(TASKS, "status")
    assert status["required"] is False
    assert status["schema"]["anyOf"][0]["enum"] == [
        "backlog", "todo", "in_progress", "in_review", "blocked", "done",
    ]
    offset = parameter(TASKS, "offset")["schema"]
    assert (offset["minimum"], offset["default"]) == (0, 0)
    limit = parameter(TASKS, "limit")["schema"]
    assert (limit["minimum"], limit["maximum"], limit["default"]) == (1, 100, 25)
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


@pytest.mark.parametrize("path", [TASKS, f"{TASKS}/{ISSUE}", f"{TASKS}/{ISSUE}/comments"])
def test_task_routes_inherit_the_unchanged_super_assistant_menu_guard(
    client, db, admin_user, auth_headers, path,
):
    from app.auth.models import RoleMenuPermission

    admin_user.role = "editor"
    db.add(RoleMenuPermission(role="editor", menu_keys=["overview"]))
    db.commit()

    response = client.get(path, params={"profile_id": "profile", "revision": 1}, headers=auth_headers)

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


def test_list_projects_allowlisted_fields_and_never_fans_out_for_names(tmp_path, monkeypatch):
    upstream = _Upstream()
    upstream.rows = [_issue(
        1, workspace_id="ws-default", status="in_review_2", status_name="Pending review",
        status_category="in_review", assignee_type="agent", assignee_id=AGENT,
    )]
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
        "assignee_name": None,  # names are resolved on detail only
        "project_id": PROJECT, "project_name": None, "status_name": "Pending review",
        "due_date": "2026-12-01", "updated_at": "2026-11-02T03:04:05Z",
    }
    assert "status" not in upstream.calls[0]["query"]
    for raw in ("raw", "metadata", "properties", "reactions", "attachments", "source_context", "creator"):
        assert raw not in response.text


@pytest.mark.parametrize("query", [
    {"limit": 101}, {"limit": 0}, {"offset": -1}, {"status": "cancelled"}, {"status": "open"},
    {"revision": 0}, {"profile_id": ""},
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
        "due_date": "2026-12-01", "updated_at": "2026-11-02T03:04:05Z",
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
    def assert_reads_are_pure(binding, issue_id):
        before = _snapshot(engine)
        upstream.calls.clear()
        assert client.get(TASKS, params=binding).status_code == 200
        assert _detail(client, binding, issue_id).status_code == 200
        assert _comments(client, binding, issue_id).status_code == 200
        assert _snapshot(engine) == before  # reads never write
        assert {call["method"] for call in upstream.calls} == {"GET"}
        assert len(upstream.calls) == 7  # list 1, detail 3, comments 3: no fan-out

    # The shared binding must be read first: activating a custom profile is
    # itself a real source switch that makes it stale.
    assert_reads_are_pure(_source(client), ISSUE)
    assert_reads_are_pure(_binding(_custom(client)), CHILD)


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
