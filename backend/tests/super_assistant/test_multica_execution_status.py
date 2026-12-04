"""multica 任务中心执行状态：GET /multica/tasks/execution-status。

只替换网络层（``multica_client._request``）；客户端、来源与假上游骨架复用
test_multica_tasks，来源解析、等值校验、事务边界与 HTTP 后重检全部走真实服务
代码。假上游按钉扎源码 cb190810 的形状作答：``/api/agent-task-snapshot`` 是裸
数组（活跃任务 + 每个智能体最近一条结局任务，可含 ``restricted`` 行），
``/api/issues?ids=`` 只返回被点名的任务，``/api/me`` 与工作区成员表用于证明
凭据在工作区里的角色。每个请求都被记录，用来断言调用次数与批量读取。
"""
from __future__ import annotations

import inspect
from datetime import datetime, timezone
from typing import get_args

import httpx
import pytest
from fastapi.params import Depends
from sqlalchemy import select

from app.super_assistant import multica as multica_router
from app.super_assistant import multica_client, multica_service
from app.super_assistant.models import SuperAssistantMulticaProfileRevision
from app.super_assistant.schemas import MulticaProfileUpdate, MulticaTaskExecutionStatus
from tests.super_assistant.test_multica_tasks import (
    AGENT,
    CUSTOM,
    DEFAULTS,
    ISSUE,
    TASKS,
    _Response,
    _Upstream,
    _binding,
    _client,
    _code,
    _create,
    _custom,
    _id,
    _issue,
    _source,
    _switch_to_second_profile,
)

STATUS = f"{TASKS}/execution-status"
SNAPSHOT = "/api/agent-task-snapshot"
MEMBERS = "/api/workspaces/ws-1/members"
OWNER, AUTHOR = _id(41), _id(42)
# The pinned snapshot's active half under its own names: nothing is collapsed
# into "running" and nothing active is turned into "none".
NATIVE_STATUSES = ["running", "dispatched", "waiting_local_directory", "queued", "deferred"]
# Text that rides on every snapshot row and must never leave the gateway.
PRIVATE = (
    "raw-result", "raw-error", "raw-daemon-token", "raw-workspace-context", "raw-failure",
    "author@example.com", "/srv/multica-private", AGENT, _id(60),
)


def _member(user_id, role, workspace_id="ws-1"):
    return {"id": _id(50), "workspace_id": workspace_id, "user_id": user_id, "role": role, "name": "X"}


MEMBER_LIST = [_member(OWNER, "owner"), _member(AUTHOR, "member")]


def _task(identity, status="running", issue_id=ISSUE, **overrides):
    """One pinned AgentTaskResponse row; sensitive fields ride along on purpose."""
    row = {
        "id": identity, "agent_id": AGENT, "runtime_id": _id(60), "issue_id": issue_id,
        "workspace_id": "ws-1", "status": status, "priority": 0,
        "dispatched_at": "2026-11-03T00:00:00Z", "started_at": "2026-11-03T00:00:01Z",
        "completed_at": None, "result": {"secret": "raw-result"}, "error": "raw-error",
        "failure_reason": "", "attempt": 1, "max_attempts": 3, "created_at": "2026-11-03T00:00:00Z",
        "work_dir": "/srv/multica-private/work", "remote_mcp_daemon_token": "raw-daemon-token",
        "workspace_context": "raw-workspace-context", "kind": "comment",
        "attribution": {"initiator": {"id": AUTHOR, "name": "Author", "email": "author@example.com"}},
        "delivered_comment_ids": [], "usage": [{"input_tokens": 12}],
    }
    row.update(overrides)
    return row


def _wakeup(row):
    """A deferred run is active only as a wakeup retry."""
    return {**row, "wakeup_id": _id(70)}


def _restricted(identity, status="running", **overrides):
    """The pinned restricted row: the allowlist copy, its Issue linkage dropped."""
    return {
        "restricted": True, "id": identity, "agent_id": AGENT, "runtime_id": _id(60),
        "workspace_id": "ws-1", "status": status, "priority": 0, "attempt": 1,
        "max_attempts": 3, "created_at": "2026-11-03T00:00:00Z", "kind": "comment",
        "delivered_comment_ids": [], **overrides,
    }


class _Presence(_Upstream):
    """Pinned-shape answers for the snapshot, the caller and the member list."""

    def __init__(self):
        super().__init__()
        self.snapshot: object = []
        self.me: object = {"id": OWNER, "name": "Owner"}
        self.members: object = [dict(row) for row in MEMBER_LIST]
        # Rows the ``ids`` window answers beyond the requested set, on purpose.
        self.window_extra: list[dict] = []

    def _route(self, method, path, headers, payload):
        if method != "GET":
            return _Response(405, {"error": "method not allowed"})
        if path == SNAPSHOT:
            return self.snapshot if isinstance(self.snapshot, _Response) else _Response(200, self.snapshot)
        if path == "/api/me":
            return self.me if isinstance(self.me, _Response) else _Response(200, self.me)
        if path == MEMBERS:
            return self.members if isinstance(self.members, _Response) else _Response(200, self.members)
        if path == "/api/issues":
            # The pinned ``ids`` window: only the Issues named by the request.
            wanted = set(self.calls[-1]["query"].get("ids", "").split(","))
            page = [row for row in self.rows if str(row.get("id")) in wanted]
            page = page + self.window_extra
            return _Response(200, {"issues": page, "total": len(page)})
        return super()._route(method, path, headers, payload)


def _owner(tmp_path, monkeypatch, upstream):
    """A caller whose own personal profile is the effective source.

    The profile is created and activated over the fake upstream too; those
    setup calls are dropped so every assertion sees the request under test.
    """
    client, session_factory, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    binding = _binding(_custom(client))
    upstream.calls.clear()
    upstream.in_transaction.clear()
    return client, session_factory, binding


def _status(client, binding):
    return client.get(STATUS, params=binding)


def _ids_reads(upstream):
    return [call["query"] for call in upstream.calls if call["path"] == "/api/issues"]


# ---------------------------------------------------------------------------
# Contract
# ---------------------------------------------------------------------------


def test_route_signature_order_and_openapi_contract():
    from app.main import app

    signature = inspect.signature(
        multica_router.list_multica_task_execution_status, eval_str=True,
    ).parameters
    assert tuple(signature) == ("response", "profile_id", "revision", "db", "current_user")
    assert isinstance(signature["db"].default, Depends)
    assert isinstance(signature["current_user"].default, Depends)

    # The static path is matched before /multica/tasks/{issue_id}. Declared
    # later, "execution-status" would be parsed as an Issue UUID and get a 422.
    declared = [route.path for route in multica_router.router.routes]
    assert declared.index("/multica/tasks/execution-status") < declared.index("/multica/tasks/{issue_id}")

    spec = app.openapi()
    operation = spec["paths"][STATUS]["get"]
    assert set(spec["paths"][STATUS]) == {"get"}
    assert operation["security"] == [{"HTTPBearer": []}]
    assert [(item["name"], item["in"], item["required"]) for item in operation["parameters"]] == [
        ("profile_id", "query", True), ("revision", "query", True),
    ]
    revision = next(item for item in operation["parameters"] if item["name"] == "revision")
    assert revision["schema"]["minimum"] == 1

    def ref(response):
        return response["content"]["application/json"]["schema"]["$ref"]

    assert ref(operation["responses"]["200"]) == "#/components/schemas/MulticaTaskExecutionStatusOut"
    for code in ("403", "409", "429", "502"):
        assert ref(operation["responses"][code]) == "#/components/schemas/MulticaTaskErrorOut"

    schemas = spec["components"]["schemas"]
    out = schemas["MulticaTaskExecutionStatusOut"]
    assert set(out["properties"]) == {"items", "complete"}
    assert out["properties"]["items"]["items"]["$ref"] == "#/components/schemas/MulticaTaskExecutionItemOut"
    # ``complete`` is never optional; an empty page of items still says whether
    # "absent" means idle or unknown.
    assert out["required"] == ["complete"]
    item = schemas["MulticaTaskExecutionItemOut"]
    assert set(item["properties"]) == {"issue_id", "status"} and item["required"] == ["issue_id", "status"]
    assert item["properties"]["status"]["enum"] == NATIVE_STATUSES
    assert set(get_args(MulticaTaskExecutionStatus)) == set(NATIVE_STATUSES)


def test_route_inherits_the_super_assistant_menu_guard(client, db, admin_user, auth_headers):
    from app.auth.models import RoleMenuPermission

    admin_user.role = "editor"
    db.add(RoleMenuPermission(role="editor", menu_keys=["overview"]))
    db.commit()

    response = client.get(STATUS, params={"profile_id": "profile", "revision": 1}, headers=auth_headers)

    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "MENU_ACCESS_DENIED"


def test_route_refuses_a_caller_without_a_session_before_anything_else(client, monkeypatch):
    def no_upstream(*args, **kwargs):
        pytest.fail("an unauthenticated request must never reach upstream")

    monkeypatch.setattr(multica_client, "_request", no_upstream)

    # The mounted guard answers before the handler runs, exactly as it does for
    # every other route under this prefix.
    response = client.get(STATUS, params={"profile_id": "profile", "revision": 1})

    assert response.status_code == 403
    assert response.json() == {"detail": "Not authenticated"}


@pytest.mark.parametrize("role", ["editor", "viewer"])
def test_shared_default_is_admin_only_and_is_never_called_for_non_admins(tmp_path, monkeypatch, role):
    upstream = _Presence()
    upstream.snapshot = [_task(_id(91), issue_id="")]
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role=role)
    binding = _source(client)
    upstream.calls.clear()

    response = _status(client, binding)

    assert response.status_code == 403
    assert _code(response) == "MULTICA_TASKS_FORBIDDEN"
    assert response.headers["cache-control"] == "no-store"
    assert upstream.calls == []  # the shared PAT is never even used for others
    assert DEFAULTS["token"] not in response.text


def test_admin_reads_the_shared_default_but_the_platform_role_proves_nothing(tmp_path, monkeypatch):
    upstream = _Presence()
    # The shared credential is a plain workspace member, whoever reads it on
    # the platform: the platform role never proves completeness.
    upstream.members = [_member(OWNER, "member", "ws-default")]
    upstream.rows = [_issue(1, workspace_id="ws-default")]
    upstream.snapshot = [_task(_id(91), "running", workspace_id="ws-default")]
    client, _, _ = _client(tmp_path, monkeypatch, upstream, role="admin", user_id="admin-1")
    binding = _source(client)
    upstream.calls.clear()

    response = _status(client, binding)

    assert response.json() == {"items": [{"issue_id": ISSUE, "status": "running"}], "complete": False}
    assert {call["auth"] for call in upstream.calls} == {f"Bearer {DEFAULTS['token']}"}
    assert {call["workspace"] for call in upstream.calls if call["path"] != "/api/me"} == {"ws-default"}


def test_binding_gates_apply_before_any_upstream_call(tmp_path, monkeypatch):
    upstream = _Presence()
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    profile = _custom(client)
    inactive = _create(client, name="B", workspace_id="ws-2", token="other-secret")
    upstream.calls.clear()

    missing = client.get(STATUS, params={"profile_id": profile["id"]})
    wrong = [
        {**_binding(profile), "revision": profile["revision"] + 1},  # stale revision
        _binding(inactive),                                           # a profile that is not effective
        {"profile_id": _id(500), "revision": 1},                      # does not exist / not ours
    ]
    refused = [_status(client, binding) for binding in wrong]

    assert missing.status_code == 422
    for response in refused:
        assert response.status_code == 409, response.text
        assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
        assert response.headers["cache-control"] == "no-store"
        assert "items" not in response.text
    # Not one upstream call: the named profile's credential is never decrypted
    # or sent just because the caller asked for it.
    assert upstream.calls == []


def test_unconfigured_is_409_without_upstream_calls(tmp_path, monkeypatch):
    upstream = _Presence()
    client, _, _ = _client(tmp_path, monkeypatch, upstream, defaults=False)
    upstream.calls.clear()

    response = _status(client, {"profile_id": _id(500), "revision": 1})

    assert response.status_code == 409
    assert _code(response) == "MULTICA_TASKS_UNCONFIGURED"
    assert upstream.calls == []


# ---------------------------------------------------------------------------
# Reads: one snapshot, bounded id sets, the same credential throughout
# ---------------------------------------------------------------------------


def test_one_snapshot_then_bounded_ids_reads_with_the_same_credential(tmp_path, monkeypatch):
    upstream = _Presence()
    active = [_id(101), _id(102), _id(103)]
    upstream.rows = [_issue(n, id=identity) for n, identity in enumerate(active, 1)]
    upstream.snapshot = [
        _task(_id(91), "running", issue_id=active[2]),
        _task(_id(92), "queued", issue_id=active[0]),
        _task(_id(93), "dispatched", issue_id=active[1]),
    ]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)
    upstream.calls.clear()
    upstream.in_transaction.clear()

    response = _status(client, binding)

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    # Ordered by Issue, so the payload does not depend on the snapshot's order.
    assert response.json() == {
        "items": [
            {"issue_id": active[0], "status": "queued"},
            {"issue_id": active[1], "status": "dispatched"},
            {"issue_id": active[2], "status": "running"},
        ],
        "complete": True,
    }
    assert [call["path"] for call in upstream.calls] == [SNAPSHOT, "/api/issues", "/api/me", MEMBERS]
    # One explicit id set for all three Issues: never a read per card.
    assert _ids_reads(upstream) == [{
        "offset": "0", "limit": "100", "sort": "created_at", "direction": "desc",
        "ids": f"{active[2]},{active[0]},{active[1]}",
    }]
    assert {call["method"] for call in upstream.calls} == {"GET"}
    assert {call["auth"] for call in upstream.calls} == {f"Bearer {CUSTOM['token']}"}
    assert [call["workspace"] for call in upstream.calls] == ["ws-1", "ws-1", None, "ws-1"]
    # The two role reads share one short budget; none is a default-timeout call.
    assert [call["timeout"] for call in upstream.calls] == [20.0, 20.0, pytest.approx(3.0, abs=0.01),
                                                           pytest.approx(3.0, abs=0.01)]
    # No transaction stays open across an upstream call.
    assert upstream.in_transaction == [False] * 4


@pytest.mark.parametrize(("active", "expected_sizes", "complete"), [
    (120, [50, 50, 20], True),
    (201, [50, 50, 50, 50], False),
], ids=["three-batches", "capped-at-four-batches"])
def test_association_reads_are_batched_and_bounded(
    tmp_path, monkeypatch, active, expected_sizes, complete,
):
    upstream = _Presence()
    issues = [_id(1000 + n) for n in range(active)]
    upstream.rows = [_issue(n + 1, id=identity) for n, identity in enumerate(issues)]
    upstream.snapshot = [_task(_id(5000 + n), "queued", issue_id=identity) for n, identity in enumerate(issues)]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    response = _status(client, binding)

    body = response.json()
    reads = _ids_reads(upstream)
    assert [len(read["ids"].split(",")) for read in reads] == expected_sizes
    assert all(read["offset"] == "0" and read["limit"] == "100" for read in reads)
    # Beyond the budget an Issue stays unconfirmed: projected nowhere, and the
    # view is reported incomplete rather than read without bound.
    assert {item["issue_id"] for item in body["items"]} == set(issues[:sum(expected_sizes)])
    assert body["complete"] is complete
    # One snapshot, one read per batch and, only when nothing else is
    # incomplete, the two role reads: whatever the size of the active set.
    assert upstream.paths("/api/issues") == ["/api/issues"] * len(expected_sizes)
    assert [path for path in upstream.paths() if not path.startswith("/api/issues")] == (
        [SNAPSHOT, "/api/me", MEMBERS] if complete else [SNAPSHOT]
    )
    assert not upstream.paths("/api/issues/")


def test_each_request_answers_only_from_its_pinned_source(tmp_path, monkeypatch):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    upstream.snapshot = [_task(_id(91), "running")]
    client, session_factory, binding = _owner(tmp_path, monkeypatch, upstream)
    second = _create(client, name="B", workspace_id="ws-2", token="other-secret")
    _switch_to_second_profile(session_factory, "user-1", second)
    upstream.calls.clear()
    # The second source sees a different Issue through a different account.
    upstream.rows = [_issue(2, id=_id(5), workspace_id="ws-2")]
    upstream.members = [_member(OWNER, "admin", "ws-2")]
    upstream.snapshot = [_task(_id(95), "queued", issue_id=_id(5), workspace_id="ws-2")]

    stale = _status(client, binding)
    # The stale binding reaches no upstream at all, so nothing of source A can
    # be answered for a caller who now holds source B.
    assert stale.status_code == 409 and _code(stale) == "MULTICA_TASK_SOURCE_CHANGED"
    assert upstream.calls == []

    current = _status(client, _binding(second))

    assert current.status_code == 200, current.text
    assert current.json() == {"items": [{"issue_id": _id(5), "status": "queued"}], "complete": True}
    assert {call["auth"] for call in upstream.calls} == {"Bearer other-secret"}
    assert [call["workspace"] for call in upstream.calls] == ["ws-2", "ws-2", None, "ws-2"]
    assert _ids_reads(upstream) == [{
        "offset": "0", "limit": "100", "sort": "created_at", "direction": "desc", "ids": _id(5),
    }]


# ---------------------------------------------------------------------------
# Projection: native states, one item per Issue, nothing else on the wire
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("native", "wakeup", "expected"), [
    ("running", False, "running"), ("dispatched", False, "dispatched"),
    ("waiting_local_directory", False, "waiting_local_directory"), ("queued", False, "queued"),
    ("deferred", True, "deferred"),
])
def test_each_native_active_state_is_projected_under_its_own_name(
    tmp_path, monkeypatch, native, wakeup, expected,
):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    row = _task(_id(91), native)
    upstream.snapshot = [_wakeup(row) if wakeup else row]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    response = _status(client, binding)

    assert response.json() == {"items": [{"issue_id": ISSUE, "status": expected}], "complete": True}


@pytest.mark.parametrize("status", ["completed", "failed", "cancelled"])
def test_outcome_history_is_never_returned_and_never_weighed(tmp_path, monkeypatch, status):
    upstream = _Presence()
    upstream.snapshot = [_task(_id(91), status, completed_at="2026-11-02T00:00:00Z")]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    # History that every snapshot carries beside the active rows is not activity.
    assert _status(client, binding).json() == {"items": [], "complete": True}
    assert upstream.paths() == [SNAPSHOT, "/api/me", MEMBERS]


@pytest.mark.parametrize(("statuses", "expected"), [
    (("queued", "dispatched", "running"), "running"),
    (("waiting_local_directory", "dispatched"), "dispatched"),
    (("waiting_local_directory", "queued"), "waiting_local_directory"),
    (("deferred", "queued"), "queued"),
    (("running", "running"), "running"),
], ids=["running-wins", "a-plain-claimed-run-outweighs-a-blocked-one",
        "all-claimed-runs-blocked", "queued-outweighs-deferred", "twin-runs"])
def test_one_item_per_issue_shows_the_most_advanced_run(tmp_path, monkeypatch, statuses, expected):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    upstream.snapshot = [
        _wakeup(_task(_id(90 + index), status)) if status == "deferred" else _task(_id(90 + index), status)
        for index, status in enumerate(statuses)
    ]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    body = _status(client, binding).json()

    assert body == {"items": [{"issue_id": ISSUE, "status": expected}], "complete": True}
    # Several runs on one Issue are still one id in one association read.
    assert [read["ids"] for read in _ids_reads(upstream)] == [ISSUE]


def test_a_run_that_names_no_issue_is_not_activity_on_a_card(tmp_path, monkeypatch):
    upstream = _Presence()
    upstream.snapshot = [_task(_id(91), "queued", issue_id=""), _task(_id(92), "running", issue_id=None)]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    # A chat, autopilot or quick-create run belongs to no Issue at all.
    assert _status(client, binding).json() == {"items": [], "complete": True}
    assert upstream.paths("/api/issues") == []


def test_payload_carries_no_private_metadata_or_execution_identity(tmp_path, monkeypatch):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    upstream.snapshot = [
        _task(_id(91), "waiting_local_directory"),
        _task(_id(92), "completed", issue_id=_id(7)),
        _task(_id(93), "failed", issue_id=_id(8), failure_reason="raw-failure"),
        _task(_id(94), "cancelled", issue_id=_id(9)),
    ]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    response = _status(client, binding)

    assert response.json() == {
        "items": [{"issue_id": ISSUE, "status": "waiting_local_directory"}], "complete": True,
    }
    assert set(response.json()) == {"items", "complete"}
    assert set(response.json()["items"][0]) == {"issue_id", "status"}
    for private in (*PRIVATE, _id(91), _id(92), _id(93), _id(94), _id(7), _id(8), _id(9),
                    "completed", "failed", "cancelled", "completed_at", "attempt", "usage"):
        assert private not in response.text, private


# ---------------------------------------------------------------------------
# Completeness: what keeps an absent Issue "unknown" instead of "idle"
# ---------------------------------------------------------------------------


def test_restricted_rows_without_a_linkage_are_neither_activity_nor_incompleteness(tmp_path, monkeypatch):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    upstream.snapshot = [
        _task(_id(91), "running"),
        _restricted(_id(92), "running", issue_id=""),
        _restricted(_id(93), "completed", issue_id=""),
        _restricted(_id(94), "deferred", issue_id=""),
    ]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    # The private-project projection clears issue_id and omits wakeup_id. It
    # cannot affect the completeness of activity on the caller's visible Issues.
    assert _status(client, binding).json() == {"items": [{"issue_id": ISSUE, "status": "running"}], "complete": True}
    assert [read["ids"] for read in _ids_reads(upstream)] == [ISSUE]


def test_a_restricted_row_that_still_names_an_issue_is_unknown_linkage(tmp_path, monkeypatch):
    upstream = _Presence()
    upstream.rows = [_issue(1), _issue(2, id=_id(102))]
    upstream.snapshot = [_task(_id(91), "running"), _restricted(_id(92), "running", issue_id=_id(102))]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    # Not produced by the pinned source: never projected, and not dismissed.
    assert _status(client, binding).json() == {"items": [{"issue_id": ISSUE, "status": "running"}], "complete": False}
    assert [read["ids"] for read in _ids_reads(upstream)] == [ISSUE]


@pytest.mark.parametrize("row", [
    _task(_id(92), "paused"),      # a status this contract does not know
    _task(_id(92), "deferred"),    # deferred without a wakeup: never in the pinned snapshot
    _restricted(_id(92), "paused"),  # restricted, and not a status the pinned row can carry
], ids=["unknown-status", "deferred-without-wakeup", "restricted-unknown-status"])
def test_unsupported_rows_keep_the_view_incomplete_without_hiding_proven_activity(
    tmp_path, monkeypatch, row,
):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    upstream.snapshot = [_task(_id(91), "running"), row]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    assert _status(client, binding).json() == {
        "items": [{"issue_id": ISSUE, "status": "running"}], "complete": False,
    }
    # Already incomplete, the caller's vantage cannot change the answer.
    assert upstream.paths() == [SNAPSHOT, "/api/issues"]


def test_an_issue_the_ids_read_does_not_confirm_is_not_projected(tmp_path, monkeypatch):
    upstream = _Presence()
    # _id(102) is missing, deleted, or invisible to this very credential.
    upstream.rows = [_issue(1)]
    upstream.snapshot = [_task(_id(91), "running", issue_id=ISSUE), _task(_id(92), "running", issue_id=_id(102))]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    assert _status(client, binding).json() == {
        "items": [{"issue_id": ISSUE, "status": "running"}], "complete": False,
    }
    assert [read["ids"] for read in _ids_reads(upstream)] == [f"{ISSUE},{_id(102)}"]


def test_only_a_requested_issue_of_the_bound_workspace_can_be_confirmed(tmp_path, monkeypatch):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    upstream.window_extra = [
        _issue(4, id=_id(104), workspace_id="ws-other"),  # the requested Issue, as another workspace's row
        _issue(3, id=_id(103)),                           # an Issue the snapshot never named
    ]
    upstream.snapshot = [_task(_id(91), "running", issue_id=ISSUE), _task(_id(92), "running", issue_id=_id(104))]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    # A foreign or unrequested row never stands in for a requested Issue.
    assert _status(client, binding).json() == {
        "items": [{"issue_id": ISSUE, "status": "running"}], "complete": False,
    }
    assert _ids_reads(upstream) == [{
        "offset": "0", "limit": "100", "sort": "created_at", "direction": "desc", "ids": f"{ISSUE},{_id(104)}",
    }]


@pytest.mark.parametrize(("me", "members", "complete"), [
    ({"id": OWNER}, [_member(OWNER, "owner")], True),
    ({"id": OWNER}, [_member(OWNER, "admin")], True),
    ({"id": AUTHOR}, MEMBER_LIST, False),                       # a plain workspace member
    ({"name": "no id"}, MEMBER_LIST, False),                    # the credential is not identified
    ({"id": OWNER}, [], False),                                 # the caller is not a member row
    ({"id": OWNER}, [_member(OWNER, "owner", "ws-other")], False),  # a row of another workspace
    ({"id": OWNER}, [{"workspace_id": "ws-1", "user_id": OWNER}], False),  # no role at all
    ({"id": OWNER}, [_member(OWNER, ["owner"])], False),        # a role that is not a string
    ({"id": OWNER}, [_member(OWNER, "Owner")], False),          # case is not guessed
    (_Response(500, {"error": "who"}), MEMBER_LIST, False),     # the identity read failed
    ({"id": OWNER}, _Response(500, {"error": "who"}), False),   # the member read failed
    (_Response(200, [{"id": OWNER}]), MEMBER_LIST, False),      # not a user object
    ({"id": OWNER}, "members", False),                          # not a member list
], ids=["owner", "admin", "member", "unidentified", "not-a-member", "foreign-workspace-row",
        "no-role", "non-string-role", "case-variant-role", "identity-read-failed",
        "member-read-failed", "identity-not-an-object", "members-not-a-list"])
def test_complete_requires_a_proven_workspace_role(tmp_path, monkeypatch, me, members, complete):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    upstream.snapshot = [_task(_id(91), "running")]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)
    upstream.me, upstream.members = me, members

    response = _status(client, binding)

    # Proven activity is returned either way; only the claim of completeness
    # depends on a role proven from upstream.
    assert response.json() == {"items": [{"issue_id": ISSUE, "status": "running"}], "complete": complete}


@pytest.mark.parametrize(("me", "complete"), [
    ({"id": OWNER}, True), ({"id": AUTHOR}, False),
], ids=["owner", "member"])
def test_an_empty_snapshot_is_idle_only_for_a_role_that_sees_every_agent(tmp_path, monkeypatch, me, complete):
    upstream = _Presence()
    upstream.me = me
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    assert _status(client, binding).json() == {"items": [], "complete": complete}
    assert upstream.paths() == [SNAPSHOT, "/api/me", MEMBERS]


# ---------------------------------------------------------------------------
# Errors: a bad body or a failed read is never a partial answer
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("snapshot", [
    {"tasks": []},                                # not the bare array
    [_task(_id(91)), "row"],                      # a row that is not an object
    [_task("not-a-uuid")],                        # no task identity
    [_task(_id(91), workspace_id="ws-other")],    # a task of another workspace
    [_task(_id(91), status=1)],                   # no usable status
    [_task(_id(91), issue_id="WS-9")],            # a non-empty linkage that is not an Issue UUID
], ids=["not-an-array", "non-object-row", "no-identity", "foreign-workspace",
        "non-string-status", "malformed-linkage"])
def test_a_malformed_or_foreign_snapshot_is_an_error_never_a_partial_answer(tmp_path, monkeypatch, snapshot):
    upstream = _Presence()
    upstream.snapshot = snapshot
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)

    response = _status(client, binding)

    assert response.status_code == 502
    assert _code(response) == "MULTICA_TASK_UPSTREAM_ERROR"
    assert response.json()["detail"]["message"] == "multica 上游请求失败，请稍后重试"
    assert response.headers["cache-control"] == "no-store"
    assert "items" not in response.text
    # Nothing was concluded from the body: no association or role read followed.
    assert upstream.paths() == [SNAPSHOT]


@pytest.mark.parametrize(("path", "failure", "status", "code"), [
    (SNAPSHOT, _Response(500, {"error": "boom"}), 502, "MULTICA_TASK_UPSTREAM_ERROR"),
    (SNAPSHOT, _Response(200, text="not json"), 502, "MULTICA_TASK_UPSTREAM_ERROR"),
    (SNAPSHOT, httpx.ConnectError("reset"), 502, "MULTICA_TASK_UPSTREAM_ERROR"),
    (SNAPSHOT, _Response(429, {"error": "slow down"}), 429, "MULTICA_TASK_RATE_LIMIT"),
    (SNAPSHOT, _Response(401, {"error": "missing authorization"}), 502, "MULTICA_TASK_UPSTREAM_ERROR"),
    ("/api/issues", _Response(400, {"error": "invalid ids"}), 502, "MULTICA_TASK_UPSTREAM_ERROR"),
    ("/api/issues", _Response(200, {"issues": []}), 502, "MULTICA_TASK_UPSTREAM_ERROR"),
    ("/api/me", _Response(429, {"error": "slow down"}), 429, "MULTICA_TASK_RATE_LIMIT"),
], ids=["server-error", "non-json", "transport", "rate-limit", "auth-refused",
        "ids-window-refused", "ids-window-without-total", "rate-limited-role-read"])
def test_a_failed_read_is_an_error_that_never_echoes_upstream(
    tmp_path, monkeypatch, path, failure, status, code,
):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    upstream.snapshot = [_task(_id(91), "running")]
    client, _, binding = _owner(tmp_path, monkeypatch, upstream)
    # Installed after the profile setup, which itself reads /api/me to verify
    # the connection: only the request under test meets the failure.
    upstream.overrides[path] = failure

    response = _status(client, binding)

    assert response.status_code == status, response.text
    assert _code(response) == code
    assert response.headers["cache-control"] == "no-store"
    assert "items" not in response.text
    # A refused credential is relayed as a failure: no retry, no fallback read.
    for text in ("boom", "reset", "slow down", "missing authorization", "invalid ids"):
        assert text not in response.text


# ---------------------------------------------------------------------------
# Source identity: rechecked after the HTTP window, on success and failure alike
# ---------------------------------------------------------------------------


def test_a_source_switched_during_the_reads_is_source_changed(tmp_path, monkeypatch):
    upstream = _Presence()
    upstream.rows = [_issue(1)]
    upstream.snapshot = [_task(_id(91), "running")]
    client, session_factory, binding = _owner(tmp_path, monkeypatch, upstream)
    second = _create(client, name="B", workspace_id="ws-2")
    seen = []

    def switch_once_answered():
        seen.append(1)
        if len(seen) == 1:
            # What POST /profiles/{B}/activate does once its connection check passed.
            _switch_to_second_profile(session_factory, "user-1", second)

    upstream.on_request = switch_once_answered

    response = _status(client, binding)

    # The reads were answered by the source pinned at the start; a source that
    # changed meanwhile makes the whole answer unusable, items included.
    assert response.status_code == 409
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
    assert response.headers["cache-control"] == "no-store"
    assert "items" not in response.text


@pytest.mark.parametrize("change", ["switch", "disable", "revoke"])
def test_a_source_change_outranks_a_failed_read(tmp_path, monkeypatch, change):
    upstream = _Presence()
    upstream.snapshot = [_task(_id(91), "running")]
    upstream.overrides[SNAPSHOT] = _Response(500, {"error": "boom"})
    client, session_factory, binding = _owner(tmp_path, monkeypatch, upstream)
    second = _create(client, name="B", workspace_id="ws-2")

    def change_elsewhere():
        with session_factory() as other:
            if change == "switch":
                multica_service._lock_owner(other, "user-1")
                multica_service._set_active_profile(other, "user-1", multica_service._require_profile(
                    other, "user-1", second["id"]))
                multica_service._sync_projection(other, "user-1")
                other.commit()
            elif change == "disable":
                multica_service.update_profile(
                    other, "user-1", binding["profile_id"], MulticaProfileUpdate(enabled=False),
                )
            else:
                revision = other.scalar(select(SuperAssistantMulticaProfileRevision).where(
                    SuperAssistantMulticaProfileRevision.profile_id == binding["profile_id"]))
                revision.revoked_at = datetime.now(timezone.utc).replace(tzinfo=None)
                other.commit()

    upstream.on_request = change_elsewhere

    response = _status(client, binding)

    # Not a 502 about a source that is no longer effective: the change outranks
    # the failure exactly as it outranks a successful answer.
    assert response.status_code == 409, response.text
    assert _code(response) == "MULTICA_TASK_SOURCE_CHANGED"
    assert upstream.paths() == [SNAPSHOT]
