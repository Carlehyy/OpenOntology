"""本体 MCP 端点协议与传输测试。

业务实现（service/schemas）由业务域测试覆盖；这里钉死传输契约：路由精确
匹配、头认证与节流、Host/Origin 防线、请求体上限、tools/list 与
tools/call 白名单与参数校验、业务错误 detail 透传、QueryControl 取消、
SDK manager 可重复启停与启动失败资源释放、运行凭据（回调按端点实例注入、
与公开凭据互斥、同一授权链、工具执行前复核 run 授权、令牌不落日志/模型）。
"""
from __future__ import annotations

import asyncio
import json
import logging
import threading
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient
from starlette.applications import Starlette

import app.ontologies.mcp.auth as mcp_auth
import app.ontologies.mcp.server as mcp_server
from app.main import app as main_app

ONTOLOGY_ID = "00000000-0000-0000-0000-0000000000aa"
MCP_PATH = f"/api/v2/formal/ontologies/{ONTOLOGY_ID}/mcp"
RUN_ID = "11111111-1111-1111-1111-111111111111"
RUN_TOKEN = "run-token-9f3QxL7vZp2Wd8Kh"

JSON_HEADERS = {
    "Accept": "application/json, text/event-stream",
    "Content-Type": "application/json",
    "MCP-Protocol-Version": "2025-06-18",
}


class StubService:
    """业务 service 契约桩：只实现 transport 依赖的三个入口。"""

    def __init__(self):
        self.worker_exited = threading.Event()
        self.observed_control_cancelled = None

    class McpError(Exception):
        def __init__(self, status, code, message, **extra):
            super().__init__(message)
            self.status = status
            self.code = code
            self.message = message
            self.extra = extra

        def detail(self):
            return {"code": self.code, "message": self.message, **self.extra}

    def authorize_request(self, db, user, ontology_id):
        if ontology_id != ONTOLOGY_ID:
            raise self.McpError(404, "ontology_not_found", "本体不存在")
        return {}

    def tool_manifests(self):
        return [
            {
                "name": "ontology_schema",
                "description": "schema tool",
                "inputSchema": {
                    "type": "object",
                    "properties": {"releaseId": {"type": "string"}},
                    "required": ["releaseId"],
                },
            },
            {
                "name": "ontology_query",
                "description": "query tool",
                "inputSchema": {
                    "type": "object",
                    "properties": {"queryText": {"type": "string"}},
                    "required": ["queryText"],
                },
            },
            {
                "name": "ontology_query_page",
                "description": "page tool",
                "inputSchema": {"type": "object", "properties": {}},
            },
        ]

    def run_tool(self, db, user, ontology_id, tool_name, arguments):
        from app.shared.query_control import current_query_control

        try:
            if tool_name == "ontology_query" and arguments.get("queryText") == "boom409":
                raise self.McpError(
                    409,
                    "release_moved",
                    "版本已变化",
                    currentReleaseId="r-2",
                    guidance="请重新读取 schema",
                )
            if tool_name == "ontology_query" and arguments.get("queryText") == "boom500":
                raise self.McpError(500, "internal", "内部错误", raw="secret-trace")
            if tool_name == "ontology_query" and arguments.get("queryText") == "crash":
                raise RuntimeError("raw business crash")
            if tool_name == "ontology_query" and arguments.get("queryText") == "watch-control":
                control = current_query_control()
                deadline = threading.Event().wait  # noqa: F841
                for _ in range(500):
                    if control is not None and control.cancelled():
                        self.observed_control_cancelled = True
                        break
                    threading.Event().wait(0.01)
                else:
                    self.observed_control_cancelled = False
                return {"observed": self.observed_control_cancelled}
            if tool_name == "ontology_query" and arguments.get("queryText") == "slow":
                for _ in range(500):
                    if current_query_control() is not None and current_query_control().cancelled():
                        break
                    threading.Event().wait(0.01)
                return {"done": True}
            if tool_name == "ontology_query" and arguments.get("queryText") == "cjk-bulk":
                # 对齐业务 _canonical 16KiB schema 分页预算的真实量级：50 条
                # 典型 CJK 条目紧凑序列化 ≈18.9KiB；SDK 默认 pretty 文本会到
                # ≈38.8KiB（超 pi 20KiB 截断）。
                return {
                    "tool": tool_name,
                    "items": [
                        {
                            "id": f"obj-{index:03d}",
                            "name": f"对象类型{index:03d}",
                            "description": "用于结构发现的中文业务描述字段，" * 2,
                            "properties": [
                                {"id": f"attr-{index}-{sub}", "name": f"属性{sub}", "type": "string"}
                                for sub in range(4)
                            ],
                        }
                        for index in range(50)
                    ],
                    "hasNext": False,
                }
            return {
                "tool": tool_name,
                "userId": str(user.id),
                "ontologyId": ontology_id,
                "note": "中文描述",
            }
        finally:
            self.worker_exited.set()


@pytest.fixture
def stub_service(monkeypatch):
    service = StubService()
    monkeypatch.setattr(mcp_server, "_SERVICE_MODULE", service)
    return service


@pytest.fixture(autouse=True)
def _mcp_session_scope(monkeypatch, db):
    """把 worker 线程会话缝替换为共享测试会话。

    生产 ``_session_scope`` 只走 canonical ``SessionLocal``；测试缝归测试
    代码。TestSession 允许跨线程（check_same_thread=False），worker 对会话
    的使用是串行的，关闭由 ``db`` fixture 统一负责。
    """

    @contextmanager
    def _test_scope():
        yield db

    monkeypatch.setattr(mcp_server, "_session_scope", _test_scope)


@pytest.fixture(autouse=True)
def _reset_auth_throttle():
    yield
    mcp_auth.reset_auth_state()


def _rpc(method, params=None, msg_id=1):
    body = {"jsonrpc": "2.0", "id": msg_id, "method": method}
    if params is not None:
        body["params"] = params
    return body


def _mcp_headers(password="admin123", **extra):
    headers = {
        "Host": "localhost",
        "X-OpenOntology-Username": "admin",
        "X-OpenOntology-Password": password,
        **JSON_HEADERS,
    }
    headers.update(extra)
    return headers


def test_initialize_handshake_and_trailing_slash(client, admin_user, stub_service):
    body = _rpc(
        "initialize",
        {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "t", "version": "1"},
        },
    )
    for path in (MCP_PATH, MCP_PATH + "/"):
        response = client.post(path, headers=_mcp_headers(), json=body)
        assert response.status_code == 200
        result = response.json()["result"]
        assert result["serverInfo"]["name"] == "openontology"
        assert "tools" in result["capabilities"]


def test_list_tools_whitelist_readonly_and_strict_schema(client, admin_user, stub_service):
    response = client.post(MCP_PATH, headers=_mcp_headers(), json=_rpc("tools/list"))
    assert response.status_code == 200
    tools = response.json()["result"]["tools"]
    assert sorted(tool["name"] for tool in tools) == [
        "ontology_query",
        "ontology_query_page",
        "ontology_schema",
    ]
    for tool in tools:
        assert tool["annotations"]["readOnlyHint"] is True
        assert tool["inputSchema"]["additionalProperties"] is False


def test_call_tool_rejects_unknown_tool_and_unknown_field(client, admin_user, stub_service):
    response = client.post(
        MCP_PATH,
        headers=_mcp_headers(),
        json=_rpc("tools/call", {"name": "not_a_tool", "arguments": {}}),
    )
    assert response.status_code == 200
    result = response.json()["result"]
    assert result["isError"] is True
    assert "unknown_tool" in result["content"][0]["text"]

    response = client.post(
        MCP_PATH,
        headers=_mcp_headers(),
        json=_rpc(
            "tools/call",
            {"name": "ontology_query", "arguments": {"queryText": "x", "evil": 1}},
        ),
    )
    assert response.status_code == 200
    result = response.json()["result"]
    assert result["isError"] is True
    payload = result["content"][0]["text"]
    assert "invalid_arguments" in payload
    # 输入值绝不回显（ValidationError 默认 message 会内嵌实例内容）。
    assert "queryText" not in payload or "参数校验失败" in payload


def test_call_tool_passes_context_and_business_409_detail(
    client, admin_user, stub_service
):
    response = client.post(
        MCP_PATH,
        headers=_mcp_headers(),
        json=_rpc("tools/call", {"name": "ontology_query", "arguments": {"queryText": "q"}}),
    )
    assert response.status_code == 200
    structured = {
        "tool": "ontology_query",
        "userId": admin_user.id,
        "ontologyId": ONTOLOGY_ID,
        "note": "中文描述",
    }
    assert response.json()["result"]["structuredContent"] == structured
    # 文本通道显式紧凑序列化：非 ASCII 不 6 字节转义、无 pretty 空白，
    # 否则 SDK 默认 dumps(indent=2, ensure_ascii=True) 会突破业务 16KiB
    # schema 分页预算。
    import json as _json

    text = response.json()["result"]["content"][0]["text"]
    assert text == _json.dumps(structured, ensure_ascii=False, separators=(",", ":"))
    assert "\\u" not in text and "\n" not in text

    # 大体量 CJK 结果：文本通道必须低于 pi 的 20KiB 截断阈值（SDK 默认
    # pretty/ensure_ascii 会把它推到 ≈25KiB），structuredContent 不变。
    bulk = client.post(
        MCP_PATH,
        headers=_mcp_headers(),
        json=_rpc("tools/call", {"name": "ontology_query", "arguments": {"queryText": "cjk-bulk"}}),
    )
    assert bulk.status_code == 200
    bulk_result = bulk.json()["result"]
    bulk_text = bulk_result["content"][0]["text"]
    assert len(bulk_text.encode("utf-8")) > 10 * 1024  # 真实量级，非玩具负载
    assert len(bulk_text.encode("utf-8")) < 20 * 1024
    assert bulk_text == _json.dumps(
        bulk_result["structuredContent"], ensure_ascii=False, separators=(",", ":")
    )

    response = client.post(
        MCP_PATH,
        headers=_mcp_headers(),
        json=_rpc(
            "tools/call",
            {"name": "ontology_query", "arguments": {"queryText": "boom409"}},
        ),
    )
    assert response.status_code == 200
    import json as _json

    payload = _json.loads(response.json()["result"]["content"][0]["text"])
    assert payload["code"] == "release_moved"
    assert payload["currentReleaseId"] == "r-2"
    assert payload["guidance"] == "请重新读取 schema"


def test_call_tool_never_leaks_5xx_details(client, admin_user, stub_service):
    for trigger in ("boom500", "crash"):
        response = client.post(
            MCP_PATH,
            headers=_mcp_headers(),
            json=_rpc(
                "tools/call",
                {"name": "ontology_query", "arguments": {"queryText": trigger}},
            ),
        )
        assert response.status_code == 200
        text = response.json()["result"]["content"][0]["text"]
        assert "secret-trace" not in text
        assert "raw business crash" not in text
        assert "tool_internal_error" in text


def test_missing_credentials_and_wrong_password(client, admin_user, stub_service):
    response = client.post(MCP_PATH, headers={**JSON_HEADERS, "Host": "localhost"}, json=_rpc("tools/list"))
    assert response.status_code == 401
    assert response.json()["code"] == "missing_credentials"
    # 401 不带 WWW-Authenticate：避免误导 MCP 客户端进入 OAuth 分支。
    assert "www-authenticate" not in {key.lower() for key in response.headers}

    response = client.post(MCP_PATH, headers=_mcp_headers(password="wrong"), json=_rpc("tools/list"))
    assert response.status_code == 401
    assert response.json()["code"] == "invalid_credentials"
    assert "wrong" not in response.text


def test_credential_format_limits(client, admin_user, stub_service):
    for username, password in (
        ("a" * 65, "x"),
        ("a", "p" * 129),
        ("a\x01b", "x"),
        ("a", "p\x7f"),
    ):
        response = client.post(
            MCP_PATH,
            headers={
                "Host": "localhost",
                "X-OpenOntology-Username": username,
                "X-OpenOntology-Password": password,
                **JSON_HEADERS,
            },
            json=_rpc("tools/list"),
        )
        assert response.status_code == 400
        assert response.json()["code"] == "invalid_credentials_format"
        # 凭据值绝不回显。
        assert password[:4] not in response.text


def test_failure_throttle_locks_after_burst(client, admin_user, stub_service):
    for _ in range(mcp_auth.MAX_AUTH_FAILURES):
        response = client.post(MCP_PATH, headers=_mcp_headers(password="wrong"), json=_rpc("tools/list"))
        assert response.status_code == 401
    response = client.post(MCP_PATH, headers=_mcp_headers(), json=_rpc("tools/list"))
    assert response.status_code == 429
    assert response.json()["code"] == "auth_throttled"
    assert int(response.headers["Retry-After"]) >= 1


def test_auth_concurrency_cap_rejects_without_queueing(client, admin_user, stub_service):
    acquired = []
    try:
        while mcp_auth._auth_slots.acquire(blocking=False):
            acquired.append(True)
        response = client.post(MCP_PATH, headers=_mcp_headers(), json=_rpc("tools/list"))
        assert response.status_code == 429
        assert response.json()["code"] == "auth_busy"
        assert response.headers["Retry-After"] == "1"
    finally:
        for _ in acquired:
            mcp_auth._auth_slots.release()


def test_editor_role_allowed_and_business_authorize_maps_to_http(
    client, editor_user, stub_service
):
    headers = _mcp_headers(password="editor123")
    headers["X-OpenOntology-Username"] = "editor"
    response = client.post(MCP_PATH, headers=headers, json=_rpc("tools/list"))
    assert response.status_code == 200

    # 业务授权拒绝按 McpError.status 映射，只透静态 code/message。
    response = client.post(
        "/api/v2/formal/ontologies/not-this-ontology/mcp",
        headers=headers,
        json=_rpc("tools/list"),
    )
    assert response.status_code == 404
    assert response.json()["code"] == "ontology_not_found"


def test_origin_and_host_guards(client, admin_user, stub_service):
    # 开发通配（默认 cors=*）：仅 loopback origin 放行。
    response = client.post(
        MCP_PATH, headers=_mcp_headers(Origin="http://evil.example"), json=_rpc("tools/list")
    )
    assert response.status_code == 403
    assert response.json()["code"] == "origin_not_allowed"

    response = client.post(
        MCP_PATH,
        headers=_mcp_headers(Origin="http://localhost:5173"),
        json=_rpc("tools/list"),
    )
    assert response.status_code == 200

    # 无 Origin（curl 等）放行；Host 必须在允许清单（显式 origin hostname
    # 或 loopback），DNS rebinding 的任意域名 Host 拒绝。
    response = client.post(MCP_PATH, headers=_mcp_headers(), json=_rpc("tools/list"))
    assert response.status_code == 200

    response = client.post(
        MCP_PATH, headers=_mcp_headers(Host="evil.example"), json=_rpc("tools/list")
    )
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_host"

    response = client.post(
        MCP_PATH, headers=_mcp_headers(Host="127.0.0.1:8000"), json=_rpc("tools/list")
    )
    assert response.status_code == 200


def test_get_method_not_allowed_and_retired_endpoints_stay_404(client, admin_user, stub_service):
    assert client.get(MCP_PATH, headers=_mcp_headers()).status_code == 405
    assert client.post("/mcp", headers=_mcp_headers(), json={}).status_code == 404
    assert client.post("/api-hub/mcp", headers=_mcp_headers(), json={}).status_code == 404
    assert client.post("/api-hub/mcp/system", headers=_mcp_headers(), json={}).status_code == 404


def test_content_length_guard(monkeypatch, client, admin_user, stub_service):
    from starlette.datastructures import Headers

    with pytest.raises(mcp_server._EndpointError) as exc_info:
        mcp_server._validate_content_length(
            Headers({"content-length": str(mcp_server.MAX_REQUEST_BODY_BYTES + 1)})
        )
    assert exc_info.value.status == 413

    async def fake_receive():
        return {"type": "http.request", "body": b"x" * (mcp_server.MAX_REQUEST_BODY_BYTES + 1), "more_body": False}

    wrapped = mcp_server._counting_receive(fake_receive)
    with pytest.raises(mcp_server._RequestBodyTooLarge):
        asyncio.run(wrapped())


def test_tool_timeout_returns_static_error_and_worker_exits(
    monkeypatch, client, admin_user, stub_service
):
    monkeypatch.setattr(mcp_server, "TOOL_EXECUTION_TIMEOUT_SECONDS", 0.2)
    stub_service.worker_exited.clear()
    response = client.post(
        MCP_PATH,
        headers=_mcp_headers(),
        json=_rpc("tools/call", {"name": "ontology_query", "arguments": {"queryText": "slow"}}),
    )
    assert response.status_code == 200
    result = response.json()["result"]
    assert result["isError"] is True
    import json as _json

    payload = _json.loads(result["content"][0]["text"])
    assert payload["code"] == "query_timeout"
    # 取消标记已置位且线程已安全退出（不 abandon 持有会话的线程）。
    assert stub_service.worker_exited.wait(timeout=5)


def test_disconnect_cancels_query_control_visible_in_worker(
    monkeypatch, client, admin_user, stub_service
):
    from starlette.requests import Request as StarletteRequest

    async def always_disconnected(self):
        return True

    monkeypatch.setattr(StarletteRequest, "is_disconnected", always_disconnected)
    response = client.post(
        MCP_PATH,
        headers=_mcp_headers(),
        json=_rpc(
            "tools/call",
            {"name": "ontology_query", "arguments": {"queryText": "watch-control"}},
        ),
    )
    assert response.status_code == 200
    result = response.json()["result"]
    structured = result.get("structuredContent") or {}
    # 断连 → watcher 取消 QueryControl → worker 内 contextvar 可见取消。
    assert structured.get("observed") is True


def test_transport_reusable_across_repeated_lifespans(admin_user, stub_service):
    # client fixture 每个用例都完整启停一次 lifespan；这里显式再来一轮，
    # 钉死「manager run() 单实例一次性 → 每次 start 新建」的契约。
    for _ in range(2):
        with TestClient(main_app) as repeated:
            response = repeated.post(MCP_PATH, headers=_mcp_headers(), json=_rpc("tools/list"))
            assert response.status_code == 200
            assert len(response.json()["result"]["tools"]) == 3


def test_lifespan_startup_failure_raises_and_releases_transport(
    monkeypatch, admin_user, stub_service
):
    async def broken_start(self):
        raise RuntimeError("boom")

    original_start = mcp_server.McpTransport.start
    monkeypatch.setattr(mcp_server.McpTransport, "start", broken_start)
    with pytest.raises(RuntimeError, match="boom"):
        with TestClient(main_app):
            pass
    assert mcp_server.transport.running is False
    # 修复后同一进程内仍可正常启停（finally 已清理，无残留状态）。
    # 只恢复 start 本身，不能 monkeypatch.undo()——那会连业务桩一起回滚。
    monkeypatch.setattr(mcp_server.McpTransport, "start", original_start)
    with TestClient(main_app) as recovered:
        response = recovered.post(MCP_PATH, headers=_mcp_headers(), json=_rpc("tools/list"))
        assert response.status_code == 200


def test_transport_not_running_returns_503(monkeypatch):
    async def run_case():
        scope = {"type": "http", "method": "POST", "path": MCP_PATH, "headers": []}
        sent = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            sent.append(message)

        # 强制未启动状态（测试进程里 transport 可能已被其他用例启停）。
        original = mcp_server.transport._manager
        mcp_server.transport._manager = None
        try:
            await mcp_server.transport.handle(scope, receive, send)
        finally:
            mcp_server.transport._manager = original
        return sent

    sent = asyncio.run(run_case())
    assert sent[0]["status"] == 503


# ------------------------------------------------- 运行凭据（X-OpenOntology-Run）


def _run_headers(**extra):
    headers = {
        "Host": "localhost",
        "X-OpenOntology-Run": RUN_ID,
        "X-OpenOntology-Run-Token": RUN_TOKEN,
        **JSON_HEADERS,
    }
    headers.update(extra)
    return headers


def _mounted_endpoint() -> mcp_server.McpEndpoint:
    """组合根（app.main）挂载的端点实例：每条 MCP 路由的 endpoint 即它。"""
    for route in main_app.router.routes:
        if isinstance(getattr(route, "endpoint", None), mcp_server.McpEndpoint):
            return route.endpoint
    raise AssertionError("本体 MCP 端点未挂载")


class StubRunAuthorizer:
    """运行凭据校验回调桩：记录入参，返回预设的 run 属主。"""

    def __init__(self):
        self.calls = []
        self.user = None

    def __call__(self, db, run_id, token, ontology_id):
        self.calls.append((db, run_id, token, ontology_id))
        return self.user


@pytest.fixture
def run_authorizer(monkeypatch):
    """只替换挂载实例上的回调（测试后还原），不触碰模块级状态。"""
    stub = StubRunAuthorizer()
    monkeypatch.setattr(_mounted_endpoint(), "_run_authorizer", stub)
    return stub


def test_composition_root_wires_run_authorizer_into_mounted_endpoint():
    # 未注入回调时运行凭据恒拒绝，所以 app.main 必须把回调交给挂载实例。
    assert callable(_mounted_endpoint()._run_authorizer)


def test_composition_root_run_authorizer_rejects_unissued_credentials(
    client, admin_user, stub_service
):
    # 不打桩：走 app.main 注入的真实回调。未签发的运行凭据必须被拒为 401
    # （组合根接错模块或导入失败会落成 500）。
    response = client.post(MCP_PATH, headers=_run_headers(), json=_rpc("tools/list"))
    assert response.status_code == 401
    assert response.json() == {
        "code": "invalid_credentials",
        "message": "运行凭据无效或已过期",
    }


def test_register_routes_scopes_run_authorizer_to_its_own_endpoint():
    def authorizer(db, run_id, token, ontology_id):
        return None

    wired, plain = Starlette(), Starlette()
    mcp_server.register_routes(wired, run_authorizer=authorizer, internal_run_host="backend:8000")
    mcp_server.register_routes(plain)

    wired_endpoints = {id(route.endpoint) for route in wired.router.routes}
    plain_endpoints = {id(route.endpoint) for route in plain.router.routes}
    assert len(wired_endpoints) == 1 and len(plain_endpoints) == 1
    assert wired_endpoints.isdisjoint(plain_endpoints)
    assert all(
        route.endpoint._run_authorizer is authorizer
        for route in wired.router.routes
    )
    assert all(route.endpoint._run_authorizer is None for route in plain.router.routes)
    assert all(route.endpoint._internal_run_host == "backend:8000" for route in wired.router.routes)
    assert all(route.endpoint._internal_run_host is None for route in plain.router.routes)


def test_run_credentials_rejected_without_wired_callback():
    async def run_case():
        scope = {
            "type": "http",
            "method": "POST",
            "path": MCP_PATH,
            "headers": [
                (b"host", b"localhost"),
                (b"x-openontology-run", RUN_ID.encode()),
                (b"x-openontology-run-token", RUN_TOKEN.encode()),
            ],
            "path_params": {"ontology_id": ONTOLOGY_ID},
        }
        sent = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            sent.append(message)

        await mcp_server.McpEndpoint()(scope, receive, send)
        return sent

    sent = asyncio.run(run_case())
    assert sent[0]["status"] == 401
    assert json.loads(sent[1]["body"]) == {
        "code": "invalid_credentials",
        "message": "运行凭据无效或已过期",
    }


def test_run_credentials_authorize_owner_and_serve_readonly_tools(
    client, db, admin_user, stub_service, run_authorizer, monkeypatch
):
    run_authorizer.user = admin_user
    authorized = []
    original_authorize = stub_service.authorize_request

    def record_authorize(session, user, ontology_id):
        authorized.append((user, ontology_id))
        return original_authorize(session, user, ontology_id)

    executed = []
    original_run_tool = stub_service.run_tool

    def record_run_tool(session, user, ontology_id, tool_name, arguments):
        executed.append(session)
        return original_run_tool(session, user, ontology_id, tool_name, arguments)

    monkeypatch.setattr(stub_service, "authorize_request", record_authorize)
    monkeypatch.setattr(stub_service, "run_tool", record_run_tool)

    for path in (MCP_PATH, MCP_PATH + "/"):
        response = client.post(path, headers=_run_headers(), json=_rpc("tools/list"))
        assert response.status_code == 200
        assert len(response.json()["result"]["tools"]) == 3

    response = client.post(
        MCP_PATH,
        headers=_run_headers(),
        json=_rpc("tools/call", {"name": "ontology_query", "arguments": {"queryText": "q"}}),
    )
    assert response.status_code == 200
    assert response.json()["result"]["structuredContent"]["userId"] == admin_user.id
    # 回调逐请求执行：每次 HTTP 请求预认证一次；tools/call 另在工具执行会话
    # 内、紧贴业务调用之前复核一次（拿到原值 run id/token 与路径里的本体）。
    assert [
        (run_id, token, ontology_id)
        for _, run_id, token, ontology_id in run_authorizer.calls
    ] == [(RUN_ID, RUN_TOKEN, ONTOLOGY_ID)] * 4
    assert all(session is db for session, *_ in run_authorizer.calls)
    assert executed == [db]
    assert run_authorizer.calls[-1][0] is executed[0]
    # 回调换出的 run 属主进入与公开凭据相同的规范授权链。
    assert authorized == [(admin_user, ONTOLOGY_ID)] * 3


def _authorizer_returning(calls, *outcomes):
    """按调用顺序给出结果的回调桩：每次 HTTP 预认证一次，复核再消费一次。"""
    queued = iter(outcomes)

    def authorize(session, run_id, token, ontology_id):
        calls.append((session, run_id, token, ontology_id))
        return next(queued, None)

    return authorize


def _call_tool(client):
    return client.post(
        MCP_PATH,
        headers=_run_headers(),
        json=_rpc("tools/call", {"name": "ontology_query", "arguments": {"queryText": "q"}}),
    )


def _record_tool_execution(stub_service, monkeypatch):
    executed = []
    original_run_tool = stub_service.run_tool

    def record_run_tool(session, user, ontology_id, tool_name, arguments):
        executed.append(session)
        return original_run_tool(session, user, ontology_id, tool_name, arguments)

    monkeypatch.setattr(stub_service, "run_tool", record_run_tool)
    return executed


def test_run_credentials_revoked_before_tool_execution_block_the_tool(
    monkeypatch, client, db, admin_user, editor_user, stub_service
):
    executed = _record_tool_execution(stub_service, monkeypatch)
    for recheck_outcome in (None, editor_user):
        calls = []
        # 预认证通过；到工具执行前 run 已取消/租约到期（或属主被换）。
        monkeypatch.setattr(
            _mounted_endpoint(),
            "_run_authorizer",
            _authorizer_returning(calls, admin_user, recheck_outcome),
        )
        response = _call_tool(client)
        assert response.status_code == 200
        result = response.json()["result"]
        assert result["isError"] is True
        # 与 HTTP 预认证同码同文案的静态错误：不回显凭据，也不向模型解释原因。
        assert json.loads(result["content"][0]["text"]) == {
            "code": "invalid_credentials",
            "message": "运行凭据无效或已过期",
        }
        assert RUN_TOKEN not in response.text
        assert executed == []
        # 复核发生在工具执行会话内。
        assert len(calls) == 2 and all(session is db for session, *_ in calls)


def test_run_recheck_callback_crash_is_sanitized(
    caplog, monkeypatch, client, admin_user, stub_service
):
    caplog.set_level(logging.DEBUG)
    # 只检查本次请求产生的日志：lifespan 启动阶段的外部依赖探测噪声不计入。
    caplog.clear()
    executed = _record_tool_execution(stub_service, monkeypatch)
    calls = []

    def crashing_on_recheck(session, run_id, token, ontology_id):
        calls.append(token)
        if len(calls) > 1:
            raise RuntimeError(f"recheck exploded with {token}")
        return admin_user

    monkeypatch.setattr(_mounted_endpoint(), "_run_authorizer", crashing_on_recheck)
    response = _call_tool(client)
    result = response.json()["result"]
    assert result["isError"] is True
    assert json.loads(result["content"][0]["text"]) == {
        "code": "tool_internal_error",
        "message": "工具执行失败",
    }
    assert executed == []
    # 回调握有原始令牌：异常文本与 traceback 都不进日志，只留异常类名。
    assert RUN_TOKEN not in response.text
    assert RUN_TOKEN not in caplog.text
    assert "recheck exploded" not in caplog.text
    assert "Traceback" not in caplog.text
    assert "exc=RuntimeError" in caplog.text


def test_public_credentials_never_invoke_run_authorizer(
    monkeypatch, client, admin_user, stub_service
):
    probe = StubRunAuthorizer()
    monkeypatch.setattr(_mounted_endpoint(), "_run_authorizer", probe)
    response = client.post(
        MCP_PATH,
        headers=_mcp_headers(),
        json=_rpc("tools/call", {"name": "ontology_query", "arguments": {"queryText": "q"}}),
    )
    assert response.status_code == 200
    assert response.json()["result"]["structuredContent"]["userId"] == admin_user.id
    assert probe.calls == []


def test_request_context_repr_never_carries_run_token():
    payload = mcp_server._McpRequest(
        ontology_id=ONTOLOGY_ID,
        user_id="user-1",
        username="admin",
        role="admin",
        run_authorizer=lambda *args: None,
        run_id=RUN_ID,
        run_token=RUN_TOKEN,
    )
    assert RUN_TOKEN not in repr(payload)
    assert RUN_ID in repr(payload)


def test_run_credentials_rejected_when_callback_denies(
    client, admin_user, stub_service, run_authorizer, monkeypatch
):
    authorized = []

    def record_authorize(session, user, ontology_id):
        authorized.append(user)

    monkeypatch.setattr(stub_service, "authorize_request", record_authorize)
    for path in (MCP_PATH, "/api/v2/formal/ontologies/not-this-ontology/mcp"):
        response = client.post(path, headers=_run_headers(), json=_rpc("tools/list"))
        assert response.status_code == 401
        assert response.json() == {
            "code": "invalid_credentials",
            "message": "运行凭据无效或已过期",
        }
        assert RUN_TOKEN not in response.text
        # 401 不带 WWW-Authenticate：运行凭据同样不能把 MCP 客户端推入 OAuth 分支。
        assert "www-authenticate" not in {key.lower() for key in response.headers}
    # 本体不匹配等一切回调拒绝同码同状态，不泄露拒绝原因；授权链不再执行。
    assert [ontology_id for *_, ontology_id in run_authorizer.calls] == [
        ONTOLOGY_ID,
        "not-this-ontology",
    ]
    assert authorized == []


def test_run_credentials_mixed_with_public_headers_rejected(
    client, admin_user, stub_service, run_authorizer
):
    run_authorizer.user = admin_user
    for headers in (
        _run_headers(**{"X-OpenOntology-Username": "admin"}),
        _run_headers(**{"X-OpenOntology-Password": "admin123"}),
        _mcp_headers(**{"X-OpenOntology-Run": RUN_ID}),
        _mcp_headers(**{"X-OpenOntology-Run-Token": RUN_TOKEN}),
    ):
        response = client.post(MCP_PATH, headers=headers, json=_rpc("tools/list"))
        assert response.status_code == 400
        assert response.json()["code"] == "mixed_credentials"
    # 混用是配置错误：既不进入回调，也不消耗公开凭据的失败节流。
    assert run_authorizer.calls == []
    response = client.post(MCP_PATH, headers=_mcp_headers(), json=_rpc("tools/list"))
    assert response.status_code == 200


def test_run_credentials_incomplete_pair_rejected(
    client, admin_user, stub_service, run_authorizer
):
    run_authorizer.user = admin_user
    complete = _run_headers()
    for headers in (
        {key: value for key, value in complete.items() if key != "X-OpenOntology-Run"},
        {
            key: value
            for key, value in complete.items()
            if key != "X-OpenOntology-Run-Token"
        },
        {**complete, "X-OpenOntology-Run": ""},
        {**complete, "X-OpenOntology-Run-Token": ""},
    ):
        response = client.post(MCP_PATH, headers=headers, json=_rpc("tools/list"))
        assert response.status_code == 401
        assert response.json()["code"] == "missing_credentials"
    assert run_authorizer.calls == []


def test_run_credentials_format_limits(client, admin_user, stub_service, run_authorizer):
    for run_id, token in (
        ("r" * (mcp_auth.MAX_RUN_ID_LENGTH + 1), RUN_TOKEN),
        (RUN_ID, "t" * (mcp_auth.MAX_RUN_TOKEN_LENGTH + 1)),
        ("run\x01", RUN_TOKEN),
        (RUN_ID, "tok\x7f"),
    ):
        response = client.post(
            MCP_PATH,
            headers=_run_headers(
                **{"X-OpenOntology-Run": run_id, "X-OpenOntology-Run-Token": token}
            ),
            json=_rpc("tools/list"),
        )
        assert response.status_code == 400
        assert response.json()["code"] == "invalid_credentials_format"
        # 凭据值绝不回显。
        assert token[:8] not in response.text
    assert run_authorizer.calls == []


def test_run_credentials_keep_host_and_origin_guards(
    client, admin_user, stub_service, run_authorizer, monkeypatch
):
    monkeypatch.setattr(mcp_server.settings, "cors_allowed_origins", "")
    run_authorizer.user = admin_user
    response = client.post(
        MCP_PATH,
        headers=_run_headers(Origin="http://evil.example"),
        json=_rpc("tools/list"),
    )
    assert response.status_code == 403
    assert response.json()["code"] == "origin_not_allowed"
    response = client.post(
        MCP_PATH, headers=_run_headers(Host="evil.example"), json=_rpc("tools/list")
    )
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_host"
    assert run_authorizer.calls == []

    internal_host = "backend:8000"
    run_headers = _run_headers(Host=internal_host)
    monkeypatch.setattr(_mounted_endpoint(), "_internal_run_host", None)
    response = client.post(MCP_PATH, headers=run_headers, json=_rpc("tools/list"))
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_host"

    monkeypatch.setattr(_mounted_endpoint(), "_internal_run_host", internal_host)
    for headers in (
        _mcp_headers(Host=internal_host),
        {**run_headers, "X-OpenOntology-Run-Token": ""},
        {**run_headers, "Origin": "http://backend:8000"},
        {**run_headers, "Host": "backend:8001"},
        {**run_headers, "Host": "backend"},
        [*run_headers.items(), ("Host", "backend.invalid")],
    ):
        response = client.post(MCP_PATH, headers=headers, json=_rpc("tools/list"))
        assert response.status_code == 400
        assert response.json()["code"] == "invalid_host"
    assert client.options(MCP_PATH, headers=run_headers).status_code == 400
    assert run_authorizer.calls == []

    run_authorizer.user = None
    response = client.post(MCP_PATH, headers=run_headers, json=_rpc("tools/list"))
    assert response.status_code == 401
    assert response.json()["code"] == "invalid_credentials"

    run_authorizer.user = admin_user
    response = client.post(
        MCP_PATH,
        headers=run_headers,
        json=_rpc("tools/call", {"name": "ontology_query", "arguments": {"queryText": "q"}}),
    )
    assert response.status_code == 200
    assert response.json()["result"]["structuredContent"]["userId"] == admin_user.id
    assert [args for _, *args in run_authorizer.calls] == [[RUN_ID, RUN_TOKEN, ONTOLOGY_ID]] * 3


def test_run_credentials_bypass_password_authentication(
    monkeypatch, client, admin_user, stub_service, run_authorizer
):
    def unexpected(*args, **kwargs):
        raise AssertionError("公开凭据的密码认证不得在运行凭据请求上执行")

    monkeypatch.setattr(mcp_auth, "authenticate", unexpected)
    run_authorizer.user = admin_user
    response = client.post(MCP_PATH, headers=_run_headers(), json=_rpc("tools/list"))
    assert response.status_code == 200


def test_run_credentials_owner_still_passes_canonical_authorization(
    monkeypatch, client, admin_user, stub_service, run_authorizer
):
    run_authorizer.user = admin_user

    def deny(session, user, ontology_id):
        raise stub_service.McpError(403, "MENU_ACCESS_DENIED", "当前用户无本体助手权限")

    monkeypatch.setattr(stub_service, "authorize_request", deny)
    response = client.post(MCP_PATH, headers=_run_headers(), json=_rpc("tools/list"))
    assert response.status_code == 403
    assert response.json()["code"] == "MENU_ACCESS_DENIED"


def test_run_token_never_logged_or_echoed(
    caplog, monkeypatch, client, admin_user, stub_service
):
    caplog.set_level(logging.DEBUG)
    # 只检查本次请求产生的日志：lifespan 启动阶段的外部依赖探测噪声不计入。
    caplog.clear()

    def crashing(db, run_id, token, ontology_id):
        # 模拟下游把令牌写进异常文本：端点兜底不得把它带进日志或响应。
        raise RuntimeError(f"callback exploded with {token}")

    monkeypatch.setattr(_mounted_endpoint(), "_run_authorizer", crashing)
    response = client.post(MCP_PATH, headers=_run_headers(), json=_rpc("tools/list"))
    assert response.status_code == 500
    assert response.json() == {"code": "mcp_internal_error", "message": "服务内部错误"}
    assert RUN_TOKEN not in response.text
    assert RUN_TOKEN not in caplog.text
    assert "callback exploded" not in caplog.text
    assert "Traceback" not in caplog.text
    # 异常类名是静态标识，保留它以便诊断，且不含请求内容。
    assert "exc=RuntimeError" in caplog.text
