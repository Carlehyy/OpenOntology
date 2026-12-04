"""Protect Super Assistant HTTP, patch, and transaction boundaries."""
from __future__ import annotations

import ast
import hashlib
import inspect
import json
from pathlib import Path
from types import SimpleNamespace

from fastapi.params import Depends, File

from app.settings.object_storage import service as object_storage_service
from app.super_assistant import (
    conversation_service,
    mcp_server_service,
    memory_service,
    multica_service,
    multica_tasks,
    reflection_service,
    router as assistant_router,
    runtime,
    schemas,
    search_service,
    skill_service,
    skill_store,
    voice_model_download,
    voice_service,
)


BACKEND_DIR = Path(__file__).resolve().parents[2]
ASSISTANT_DIR = BACKEND_DIR / "app" / "super_assistant"

ROUTE_PARAMETERS = {
    "list_conversations": ("db", "current_user"),
    "create_conversation": ("body", "db", "current_user"),
    "update_conversation": (
        "conversation_id",
        "body",
        "db",
        "current_user",
    ),
    "delete_conversation": (
        "conversation_id",
        "db",
        "current_user",
    ),
    "list_messages": (
        "conversation_id",
        "db",
        "current_user",
    ),
    "search_conversations": (
        "q",
        "limit",
        "db",
        "current_user",
    ),
    "chat": (
        "conversation_id",
        "body",
        "db",
        "current_user",
    ),
    "cancel_chat": (
        "conversation_id",
        "db",
        "current_user",
    ),
    "list_conversation_files": (
        "conversation_id",
        "db",
        "current_user",
    ),
    "upload_conversation_file": (
        "conversation_id",
        "file",
        "db",
        "current_user",
    ),
    "download_conversation_file": (
        "conversation_id",
        "artifact_id",
        "db",
        "current_user",
    ),
    "preview_conversation_file": (
        "conversation_id",
        "artifact_id",
        "max_chars",
        "db",
        "current_user",
    ),
    "delete_conversation_file": (
        "conversation_id",
        "artifact_id",
        "db",
        "current_user",
    ),
    "decide_tool_run": (
        "tool_run_id",
        "body",
        "db",
        "current_user",
    ),
    "list_skills": ("db", "current_user"),
    "create_skill": ("body", "db", "current_user"),
    "import_skill": ("archive", "db", "current_user"),
    "update_skill": (
        "skill_id",
        "body",
        "db",
        "current_user",
    ),
    "remove_skill": ("skill_id", "db", "current_user"),
    "list_skill_files": (
        "skill_id",
        "db",
        "current_user",
    ),
    "get_skill_file": (
        "skill_id",
        "file_path",
        "db",
        "current_user",
    ),
    "put_skill_file": (
        "skill_id",
        "file_path",
        "body",
        "db",
        "current_user",
    ),
    "remove_skill_file": (
        "skill_id",
        "file_path",
        "db",
        "current_user",
    ),
    "export_skill": ("skill_id", "db", "current_user"),
    "list_mcp_servers": ("db", "current_user"),
    "create_mcp_server": ("body", "db", "current_user"),
    "update_mcp_server": (
        "server_id",
        "body",
        "db",
        "current_user",
    ),
    "remove_mcp_server": (
        "server_id",
        "db",
        "current_user",
    ),
    "test_mcp_server": (
        "server_id",
        "db",
        "current_user",
    ),
    "install_platform_minio_mcp": ("db", "current_user"),
    "install_platform_api_hub_mcp": ("db", "current_user"),
    "list_assistant_tools": ("db", "current_user"),
    "update_assistant_tool_enabled": (
        "tool_name",
        "body",
        "db",
        "current_user",
    ),
    "get_multica_config": ("db", "current_user"),
    "update_multica_config": (
        "body",
        "db",
        "current_user",
    ),
    "test_multica_connection": (
        "body",
        "db",
        "current_user",
    ),
    "list_multica_workspaces": ("db", "current_user"),
    "list_memories": (
        "zone",
        "include_superseded",
        "db",
        "current_user",
    ),
    "create_memory": ("body", "db", "current_user"),
    "update_memory": (
        "memory_id",
        "body",
        "db",
        "current_user",
    ),
    "delete_memory": (
        "memory_id",
        "db",
        "current_user",
    ),
    "get_memory_distill_report": ("db", "current_user"),
    "distill_memories": ("body", "db", "current_user"),
    "list_reflection_candidates": (
        "status",
        "db",
        "current_user",
    ),
    "decide_reflection_candidate": (
        "candidate_id",
        "body",
        "db",
        "current_user",
    ),
    "request_full_reflection": (
        "body",
        "db",
        "current_user",
    ),
    "get_reflection_settings": ("db", "current_user"),
    "update_reflection_settings": (
        "body",
        "db",
        "current_user",
    ),
}

DELEGATES = {
    "list_conversations": (
        "_conversation_service",
        "list_conversations",
    ),
    "create_conversation": (
        "_conversation_service",
        "create_conversation",
    ),
    "update_conversation": (
        "_conversation_service",
        "update_conversation",
    ),
    "delete_conversation": (
        "_conversation_service",
        "delete_conversation",
    ),
    "list_messages": (
        "_conversation_service",
        "list_messages",
    ),
    "chat": ("_conversation_service", "chat"),
    "cancel_chat": ("_conversation_service", "cancel_chat"),
    "search_conversations": (
        "search_service",
        "search_conversations",
    ),
    "voice_transcribe": (
        "voice_service",
        "transcribe",
    ),
    "voice_status": (
        "voice_service",
        "status",
    ),
    "voice_model_download_start": (
        "voice_model_download",
        "start",
    ),
    "voice_model_download_cancel": (
        "voice_model_download",
        "cancel",
    ),
    "list_conversation_files": (
        "conversation_files",
        "list_files",
    ),
    "upload_conversation_file": (
        "conversation_files",
        "upload_file",
    ),
    "download_conversation_file": (
        "conversation_files",
        "download_file",
    ),
    "preview_conversation_file": (
        "conversation_files",
        "preview_file",
    ),
    "delete_conversation_file": (
        "conversation_files",
        "delete_file",
    ),
    "decide_tool_run": (
        "_conversation_service",
        "decide_tool_run",
    ),
    "list_skills": ("_skill_service", "list_skills"),
    "create_skill": ("_skill_service", "create_skill"),
    "import_skill": ("_skill_service", "import_skill"),
    "update_skill": ("_skill_service", "update_skill"),
    "remove_skill": ("_skill_service", "remove_skill"),
    "list_skill_files": (
        "_skill_service",
        "list_skill_files",
    ),
    "get_skill_file": ("_skill_service", "get_skill_file"),
    "put_skill_file": ("_skill_service", "put_skill_file"),
    "remove_skill_file": (
        "_skill_service",
        "remove_skill_file",
    ),
    "export_skill": ("_skill_service", "export_skill"),
    "list_mcp_servers": (
        "mcp_server_service",
        "list_mcp_servers",
    ),
    "create_mcp_server": (
        "mcp_server_service",
        "create_mcp_server",
    ),
    "update_mcp_server": (
        "mcp_server_service",
        "update_mcp_server",
    ),
    "remove_mcp_server": (
        "mcp_server_service",
        "remove_mcp_server",
    ),
    "test_mcp_server": (
        "mcp_server_service",
        "test_mcp_server",
    ),
    "install_platform_minio_mcp": (
        "mcp_server_service",
        "install_platform_minio_mcp",
    ),
    "install_platform_api_hub_mcp": (
        "mcp_server_service",
        "install_platform_api_hub_mcp",
    ),
    "list_assistant_tools": ("runtime", "read_builtin_tool_catalog"),
    "update_assistant_tool_enabled": (
        "runtime",
        "set_builtin_tool_enabled",
    ),
    "get_multica_config": (
        "multica_service",
        "read_config",
    ),
    "update_multica_config": (
        "multica_service",
        "save_config",
    ),
    "test_multica_connection": (
        "multica_service",
        "test_connection",
    ),
    "list_multica_workspaces": (
        "multica_service",
        "list_config_workspaces",
    ),
    # 任务中心端点只挂在 multica.py 子路由（与多 profile 端点同约定，不经
    # router.py 再导出）；签名稳定性由 tests/super_assistant/
    # test_multica_tasks.py 与 test_multica_execution_status.py 守卫。
    "list_multica_tasks": ("multica_tasks", "list_tasks"),
    "list_multica_task_execution_status": ("multica_tasks", "execution_status"),
    "get_multica_task": ("multica_tasks", "get_task"),
    "list_multica_task_comments": ("multica_tasks", "list_task_comments"),
    "update_multica_task_status": ("multica_tasks", "update_task_status"),
    "create_multica_task_comment": ("multica_tasks", "create_task_comment"),
    "list_memories": ("memory_service", "list_memories"),
    "create_memory": ("memory_service", "create_memory"),
    "update_memory": ("memory_service", "update_memory"),
    "delete_memory": ("memory_service", "delete_memory"),
    "get_memory_distill_report": (
        "memory_service",
        "find_distill_clusters",
    ),
    "distill_memories": ("memory_service", "apply_distill"),
    "list_reflection_candidates": (
        "reflection_service",
        "list_candidates",
    ),
    "decide_reflection_candidate": (
        "reflection_service",
        "decide_candidate",
    ),
    "request_full_reflection": (
        "reflection_service",
        "request_full_reflection",
    ),
    "get_reflection_settings": (
        "reflection_service",
        "get_reflection_settings",
    ),
    "update_reflection_settings": (
        "reflection_service",
        "update_reflection_settings",
    ),
}

BODY_TYPES = {
    "create_conversation": schemas.ConversationCreate,
    "update_conversation": schemas.ConversationUpdate,
    "chat": schemas.ChatRequest,
    "decide_tool_run": schemas.ApprovalRequest,
    "create_skill": schemas.SkillCreate,
    "update_skill": schemas.SkillUpdate,
    "put_skill_file": schemas.SkillFileContent,
    "create_mcp_server": schemas.McpServerCreate,
    "update_mcp_server": schemas.McpServerUpdate,
    "update_assistant_tool_enabled": schemas.AssistantToolEnabledUpdate,
    "update_multica_config": schemas.MulticaConfigUpdate,
    "test_multica_connection": schemas.MulticaTestRequest,
    "create_memory": schemas.MemoryCreate,
    "update_memory": schemas.MemoryUpdate,
    "distill_memories": schemas.MemoryDistillRequest,
    "decide_reflection_candidate": schemas.ReflectionDecisionRequest,
    "request_full_reflection": schemas.ReflectionFullRequest,
    "update_reflection_settings": schemas.ReflectionSettingsUpdate,
}


def _imports(path: Path) -> list[str]:
    tree = ast.parse(
        path.read_text(encoding="utf-8"),
        filename=str(path),
    )
    imports: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imports.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            imports.append(node.module or "")
    return imports


def test_super_assistant_router_preserves_contract_and_helper_aliases():
    for name in (
        "ApprovalRequest",
        "ChatRequest",
        "ConversationCreate",
        "ConversationOut",
        "ConversationUpdate",
        "McpServerCreate",
        "McpServerOut",
        "McpServerUpdate",
        "McpTestOut",
        "MemoryCreate",
        "MemoryOut",
        "MemoryUpdate",
        "MessageOut",
        "SkillCreate",
        "SkillFileContent",
        "SkillOut",
        "SkillUpdate",
    ):
        assert getattr(assistant_router, name) is getattr(schemas, name)

    assert (
        assistant_router._conversation
        is conversation_service._conversation
    )
    assert assistant_router._skill is skill_service._skill
    assert (
        assistant_router._storage_error
        is skill_service._storage_error
    )
    assert assistant_router.stream_chat is runtime.stream_chat
    assert (
        assistant_router.get_workspace_minio_service
        is object_storage_service.get_workspace_minio_service
    )
    for name in (
        "SkillStoreError",
        "build_manifest",
        "create_skill_folder",
        "delete_file",
        "delete_skill_folder",
        "export_skill_archive",
        "import_skill_archive",
        "parse_skill_markdown",
        "read_text_file",
        "render_skill_markdown",
        "skill_directory",
        "write_text_file",
    ):
        assert getattr(assistant_router, name) is getattr(
            skill_store,
            name,
        )


def test_super_assistant_route_signatures_remain_stable():
    for name, expected_parameters in ROUTE_PARAMETERS.items():
        parameters = inspect.signature(
            getattr(assistant_router, name),
            eval_str=True,
        ).parameters
        assert tuple(parameters) == expected_parameters
        assert isinstance(parameters["db"].default, Depends)
        assert isinstance(
            parameters["current_user"].default,
            Depends,
        )
        if name in BODY_TYPES:
            assert parameters["body"].annotation is BODY_TYPES[name]

    archive = inspect.signature(
        assistant_router.import_skill,
        eval_str=True,
    ).parameters["archive"]
    assert archive.annotation is assistant_router.UploadFile
    assert isinstance(archive.default, File)


def test_super_assistant_handlers_delegate_without_orm_or_transactions():
    # router.py 已贴近行数上限，新端点（如搜索、multica 外部集成）落在独立
    # 子路由模块；委托与事务禁令对两者同样生效。
    functions = {}
    for filename in ("router.py", "search.py", "multica.py", "tools.py", "voice.py"):
        path = ASSISTANT_DIR / filename
        tree = ast.parse(
            path.read_text(encoding="utf-8"),
            filename=str(path),
        )
        functions.update({
            node.name: node
            for node in tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        })
    for name, (module_name, function_name) in DELEGATES.items():
        function = functions[name]
        def is_delegate(node: ast.AST) -> bool:
            if not isinstance(node, ast.Call):
                return False
            direct = (
                isinstance(node.func, ast.Attribute)
                and isinstance(node.func.value, ast.Name)
                and node.func.value.id == module_name
                and node.func.attr == function_name
            )
            if direct:
                return True
            # run_in_threadpool(<module>.<fn>, ...) 引用形委托等价：
            # CPU 密集服务调用让出事件循环（如语音转写），仍是唯一委托
            if (isinstance(node.func, ast.Name)
                    and node.func.id == "run_in_threadpool"
                    and node.args):
                target = node.args[0]
                return (
                    isinstance(target, ast.Attribute)
                    and isinstance(target.value, ast.Name)
                    and target.value.id == module_name
                    and target.attr == function_name
                )
            return False

        service_calls = [
            node
            for statement in function.body
            for node in ast.walk(statement)
            if is_delegate(node)
        ]
        assert len(service_calls) == 1

        forbidden = [
            node.func.attr
            for statement in function.body
            for node in ast.walk(statement)
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr
                in {
                    "query",
                    "execute",
                    "scalar",
                    "add",
                    "add_all",
                    "delete",
                    "refresh",
                    "flush",
                    "commit",
                    "rollback",
                }
            )
        ]
        assert not forbidden, f"{name} still owns {forbidden}"


def test_router_patch_seams_are_resolved_at_request_time(
    monkeypatch,
):
    stream = object()
    lookup = object()
    expected_chat = object()
    chat_call = {}

    def fake_chat(*args, **kwargs):
        chat_call["args"] = args
        chat_call["kwargs"] = kwargs
        return expected_chat

    monkeypatch.setattr(assistant_router, "stream_chat", stream)
    monkeypatch.setattr(assistant_router, "_conversation", lookup)
    monkeypatch.setattr(conversation_service, "chat", fake_chat)
    body = object()
    database = object()
    actor = object()
    assert assistant_router.chat(
        "conversation-1",
        body,
        database,
        actor,
    ) is expected_chat
    assert chat_call == {
        "args": (
            "conversation-1",
            body,
            database,
            actor,
        ),
        "kwargs": {
            "conversation_lookup_fn": lookup,
            "stream_chat_fn": stream,
        },
    }

    service_factory = object()
    manifest = object()
    expected_mcp = object()
    mcp_call = {}

    def fake_install(*args, **kwargs):
        mcp_call["args"] = args
        mcp_call["kwargs"] = kwargs
        return expected_mcp

    monkeypatch.setattr(
        assistant_router,
        "get_workspace_minio_service",
        service_factory,
    )
    monkeypatch.setattr(
        assistant_router,
        "minio_tool_manifest",
        manifest,
    )
    monkeypatch.setattr(
        mcp_server_service,
        "install_platform_minio_mcp",
        fake_install,
    )
    actor = SimpleNamespace(id="owner-1")
    assert assistant_router.install_platform_minio_mcp(
        database,
        actor,
    ) is expected_mcp
    assert mcp_call == {
        "args": (database, "owner-1"),
        "kwargs": {
            "workspace_minio_service_factory": service_factory,
            "minio_tool_manifest_fn": manifest,
        },
    }

    api_hub_call = {}

    def fake_install_api_hub(*args, **kwargs):
        api_hub_call["args"] = args
        api_hub_call["kwargs"] = kwargs
        return expected_mcp

    monkeypatch.setattr(
        mcp_server_service,
        "install_platform_api_hub_mcp",
        fake_install_api_hub,
    )
    assert assistant_router.install_platform_api_hub_mcp(
        database,
        actor,
    ) is expected_mcp
    assert api_hub_call == {
        "args": (database, "owner-1"),
        "kwargs": {},
    }


def test_super_assistant_services_do_not_import_http_router():
    for module in (
        conversation_service,
        mcp_server_service,
        memory_service,
        multica_service,
        multica_tasks,
        reflection_service,
        search_service,
        skill_service,
        voice_model_download,
        voice_service,
    ):
        imports = _imports(Path(module.__file__))
        assert "app.super_assistant.router" not in imports
        assert "app.routers.super_assistant" not in imports


def test_super_assistant_router_and_services_stay_bounded():
    limits = {
        # process-plugin 持久化生命周期新增 list/install/enable/disable/uninstall
        # 五个端点；会话右键菜单配套的会话审计导出端点
        # /conversations/{id}/export；保持边界只允许随能力域增长的小幅预算。
        "router.py": 1000,
        # 死流回收（_reap_stale_streaming 读取兜底）与启动恢复
        # （recover_interrupted_streams 跳过进行中的定时任务会话）落地：360 → 380
        # 会话审计导出与用户消息同事务登记记忆来源；记忆实现位于独立模块。
        "conversation_service.py": 480,
        "skill_service.py": 380,
        "mcp_server_service.py": 480,
    }
    for filename, maximum in limits.items():
        line_count = len(
            (ASSISTANT_DIR / filename)
            .read_text(encoding="utf-8")
            .splitlines()
        )
        assert line_count < maximum


def test_super_assistant_openapi_matches_pre_extraction_baseline():
    from app.main import app

    prefix = "/api/v2/super-assistant"
    memory_operations = {
        # settings 的 model_config_id 自 0157 起代表平台唯一记忆模型（仅管理员
        # 可写，非管理员携带即 403），响应新增 automatic_ready；契约结构不变。
        f"{prefix}/memory/settings": {"get", "patch"},
        f"{prefix}/memory/status": {"get"},
        f"{prefix}/memory/sources": {"get", "post"},
        f"{prefix}/memory/search": {"post"},
        # 单条详情供前端轮询 forgetting/forgotten 终态（跨 owner 与不存在统一 404）
        f"{prefix}/memory/sources/{{source_id}}": {"delete", "get"},
        f"{prefix}/memory/sources/{{source_id}}/retry": {"post"},
        # 控制面一键免密（与 WeKnora/Kaneo 中继同构）：entry 受守卫、consume
        # 不挂平台守卫（浏览器顶层导航带不上 Bearer 头，一次性票据即凭证）。
        f"{prefix}/memory/console/entry": {"post"},
        f"{prefix}/memory/console/sso": {"get"},
        f"{prefix}/internal/memory/v1/chat/completions": {"post"},
    }
    all_paths = app.openapi()["paths"]
    for path, methods in memory_operations.items():
        assert set(all_paths[path]) == methods
    # AutoLoop retains its audit endpoints and adds the read-only workbench
    # endpoints plus the owner routing policy (read, update, preview).
    autoloop_operations = {
        f"{prefix}/autoloop/rules": {"get", "post"},
        f"{prefix}/autoloop/rules/{{identity}}": {"get", "patch", "delete"},
        f"{prefix}/autoloop/rules/{{identity}}/preview": {"post"},
        f"{prefix}/autoloop/rules/preview": {"post"},
        f"{prefix}/autoloop/routing-policy": {"get", "patch"},
        f"{prefix}/autoloop/routing-policy/preview": {"post"},
        f"{prefix}/autoloop/events": {"get"},
        f"{prefix}/autoloop/events/{{identity}}": {"get"},
        f"{prefix}/autoloop/event-traces": {"get"},
        f"{prefix}/autoloop/event-traces/{{eventId}}": {"get"},
        f"{prefix}/autoloop/routing-stats": {"get"},
        f"{prefix}/autoloop/decision-items": {"get"},
        f"{prefix}/autoloop/decision-items/summary": {"get"},
        f"{prefix}/autoloop/decision-items/{{identity}}": {"get"},
        f"{prefix}/autoloop/decision-items/{{identity}}/decide": {"post"},
        f"{prefix}/autoloop/decision-items/{{identity}}/mark-handled": {"post"},
    }
    assert {path: set(value) for path, value in all_paths.items()
            if path.startswith(f"{prefix}/autoloop/")} == autoloop_operations
    assert sum(map(len, autoloop_operations.values())) == 20
    weknora_operations = {
        f"{prefix}/weknora/mcp-endpoints": {"get"},
        f"{prefix}/weknora/mcp-initialize": {"post"},
        f"{prefix}/weknora/mcp-endpoints/{{endpoint_id}}/connect": {"post"},
        f"{prefix}/weknora/mcp-endpoints/{{endpoint_id}}/verify": {"post"},
    }
    assert {path: set(value) for path, value in all_paths.items()
            if path.startswith(f"{prefix}/weknora/mcp-")} == weknora_operations
    # multica 任务中心（multica.py 子路由）：4 条 GET 读路径（列表、静态的
    # execution-status、详情、评论），加任务中心仅有的两种写入：跨列改状态的
    # PATCH 与新增评论的 POST；它们留在下方基线哈希内。
    multica_task_operations = {
        f"{prefix}/multica/tasks": {"get"},
        f"{prefix}/multica/tasks/execution-status": {"get"},
        f"{prefix}/multica/tasks/{{issue_id}}": {"get"},
        f"{prefix}/multica/tasks/{{issue_id}}/comments": {"get", "post"},
        f"{prefix}/multica/tasks/{{issue_id}}/status": {"patch"},
    }
    assert {path: set(value) for path, value in all_paths.items()
            if path.startswith(f"{prefix}/multica/tasks")} == multica_task_operations
    engine_path = f"{prefix}/execution-engines"
    assert set(all_paths[engine_path]) == {"get"}
    assert all_paths[engine_path]["get"]["security"]
    # 超级助手 DSH 执行引擎接入模型管理：目录响应为纯增量字段
    # compatible_model_config_ids（DSH 项必带、可为空数组；builtin 项省略），
    # 既有 key/label/requires_ontology 与必填集合不变，路径与操作不变。
    engine_view = app.openapi()["components"]["schemas"]["ExecutionEngineView"]
    assert set(engine_view["required"]) == {"key", "label", "requires_ontology"}
    assert set(engine_view["properties"]) == {"key", "label", "requires_ontology", "compatible_model_config_ids"}
    assert engine_view["properties"]["compatible_model_config_ids"]["anyOf"] == [
        {"items": {"type": "string"}, "type": "array"}, {"type": "null"},
    ]
    paths = {
        path: value
        for path, value in all_paths.items()
        if path.startswith(prefix) and path not in memory_operations
        and path not in autoloop_operations and path not in weknora_operations
        and path != engine_path
    }
    payload = json.dumps(
        paths,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode()
    # 基线随契约演进而更新：0068 技能治理为 Skill 契约新增
    # always_active/use_count/last_used_at 字段；memory_distill 特性新增
    # /memories/distill-report 与 /memories/distill 两个端点；
    # 0080 悬浮助手可见范围配置新增 /widget-config 的 GET/PUT；
    # 会话附件新增 /conversations/{id}/files 的 list/upload/download/preview/delete
    # 5 个端点（3 条路径）；全局搜索新增 /search/conversations（search.py 子路由）；
    # multica 外部集成新增 /multica/config 的 GET/PUT 与 /multica/test 的
    # POST（multica.py 子路由）共 3 个操作（2 条路径）；
    # 远程助手声明式注册新增 /remote-agents 的 list/create、
    # /remote-agents/{id} 的 put/delete、/remote-agents/{id}/test 的 post
    # 共 5 个操作（3 条路径）；multica 配置弹窗打开即拉取工作区列表，
    # 新增 /multica/workspaces 的 GET 共 1 个操作（1 条路径）；
    # 内置工具目录与用户级启停新增 /tools 的 GET、/tools/{tool_name} 的
    # PATCH 共 2 个操作（2 条路径，tools.py 子路由）；
    # 邀请自助接入新增 /remote-agent-invites 的 list/create、
    # /remote-agent-invites/{id} 的 delete、/remote-agent-invites/{id}/prompt
    # 的 get 共 4 个操作（3 条路径；公开兑换/回连端点在 /api/public 前缀，
    # 不在本基线范围）；
    # 实时浏览器协作（browser.py 子路由）新增 /browser/sources 的
    # list/create、/browser/sources/{id} 的 patch/delete、
    # /browser/sources/{id}/rotate-token 与 /test 的 post、
    # /browser/companion/script 的 get 共 7 个操作（5 条路径），以及
    # /conversations/{id}/browser/* 会话级 source/start/navigate/session/
    # captures/captures/{cid}/download/ticket/live-http(+frame/input/
    # control/release) 共 12 个操作（12 条路径）；live/companion WS 经
    # steward 处理器二次挂载，不进 OpenAPI；
    # kernel.v1 长任务 API 新增 runs 查询/控制/输入/审批/SSE/Artifact/Retry 共
    # 10 条路径、10 个操作；dispatch dead-letter 显式重放新增 1 条运维路径；
    # process-plugin 持久化生命周期新增 4 条路径、5 个操作；Artifact 二进制下载
    # 与 HMAC callback ingress 各新增 1 条路径/1 个操作，旧路由语义保持并行。
    # 平台内置接口代理 MCP 安装新增 /mcp-servers/platform-api-hub 的 POST
    # 共 1 个操作（1 条路径）。
    # 用户定时任务（scheduled.py 子路由）新增 /scheduled-tasks 的 list/create、
    # /scheduled-tasks/{task_id} 的 get/patch/delete、
    # /scheduled-tasks/{task_id}/runs 与 /runs/{run_id} 的 get
    # 共 7 个操作（4 条路径）。
    # 会话右键菜单配套的会话审计导出新增 /conversations/{id}/export 的
    # GET 共 1 个操作（1 条路径）。
    # 语音听写（voice.py 子路由）新增 /voice/transcribe 的 POST 与
    # /voice/status 的 GET 共 2 个操作（2 条路径）；状态响应不暴露服务器
    # 路径；cc-haha 式在线模型下载新增 /voice/model/download 与
    # /voice/model/download/cancel 的 POST 共 2 个操作（2 条路径）。
    # 输入框快捷内容（quick_inputs.py 子路由）新增 /quick-inputs 的
    # list/create、/quick-inputs/{entry_id} 的 patch/delete、
    # /quick-inputs/reorder 的 put 共 5 个操作（3 条路径）。
    # YIYA-36 direct 确认卡恢复新增 /conversations/{id}/pending-confirmation
    # 的 GET 共 1 个操作（1 条路径，tools.py 子路由）。
    # 会话纪要（conversation_summary.py 子路由）新增 /conversations/{id}/summary
    # 的 GET、/conversations/{id}/summary/generate 的 POST、/summary/settings 的
    # GET/PUT 共 4 个操作（3 条路径）。
    # WeKnora 知识服务引导新增 /weknora 的 GET 共 1 个操作（1 条路径）。
    # Kaneo（项目/任务服务，上游固定 2.49.0）引导新增 /kaneo 的 GET
    # 共 1 个操作（1 条路径）；一键免登录（共享管理员会话）新增
    # /kaneo/entry 的 POST 与 /kaneo/sso/consume 的 GET（网关反代抵达，
    # 不挂平台守卫，一次性票据即凭证）共 2 个操作（2 条路径）。
    # WeKnora 领域知识一键免登录（与 Kaneo 中继同构）新增 /weknora/entry 的
    # POST 与 /weknora/sso/consume 的 GET（经 weknora-gateway 反代抵达，
    # 不挂平台守卫，登录响应经原生 #oidc_result= 管道交接）共 2 条路径
    # （2 个操作）。
    # multica 多 profile（0154）新增 /multica/profiles 的 list/create、
    # /multica/profiles/{profile_id} 的 patch/delete、/activate 与 /test 的
    # post、/workspaces 的 get 共 7 个操作（5 条路径，multica.py 子路由）；
    # 旧 /multica/config|test|workspaces 四端点契约不变。
    # Multica 一键直达（与 Kaneo/WeKnora 中继同构，仅平台默认 profile）新增
    # /multica/entry 的 POST 与 /multica/sso/consume 的 GET（经 multica-gateway
    # 反代抵达，不挂平台守卫，一次性票据即凭证）共 2 个操作（2 条路径，
    # multica_entry.py 子路由）；profile 输出新增 sso_entry 标记。
    # multica 任务中心只读新增 /multica/tasks、/multica/tasks/{issue_id} 与
    # /multica/tasks/{issue_id}/comments 各 1 个 GET 共 3 个操作（3 条路径，
    # multica.py 子路由）。
    # 任务中心写入（跨列改状态与新增评论）新增 /multica/tasks/{issue_id}/status
    # 的 PATCH 与 /multica/tasks/{issue_id}/comments 的 POST 共 2 个操作（1 条
    # 新路径，multica.py 子路由）；卡片响应新增可空的 issue_revision。既有路由
    # OpenAPI 逐字节不变：剔除这 2 个操作后的哈希仍为 971e6f6a…（107 条路径 /
    # 137 个操作）。
    # 任务中心检索与执行状态：GET /multica/tasks 新增可选查询参数 q（原样转发
    # 的上游原生身份搜索，最长 200），并新增 /multica/tasks/execution-status 的
    # GET 共 1 个操作（1 条新路径，multica.py 子路由）。除这两条路径外既有路由
    # OpenAPI 逐字节不变：剔除 /multica/tasks 与 /multica/tasks/execution-status
    # 后的哈希为 b173809c…（107 条路径 / 138 个操作）。
    assert len(paths) == 109
    assert sum(len(item) for item in paths.values()) == 140
    assert hashlib.sha256(payload).hexdigest() == (
        "f00b4bd01e2c6ddbea30c6e3cdb4bcfcd1ff75977780c56c800e1221d2591877"
    )
