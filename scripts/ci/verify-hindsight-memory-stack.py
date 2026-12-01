#!/usr/bin/env python
"""Hindsight 记忆链路真实验收脚本（每轮独立隔离栈 oo-hindsight-acc-<ts>）。

范围（只读生产代码，不修改任何生产/测试文件；产物只进 .artifacts/）：
- 自管 Compose 项目：每轮以新项目名 ``oo-hindsight-acc-<ts>`` 从
  ``docker-compose.e2e.yml`` 起隔离 PG(:15432)/NATS(:14222)/Hindsight(:18888)
  （pinned 镜像；不复用、不停止任何已存在的容器；宿主端口被占用则拒绝起跑）。
  Hindsight 嵌入模型缓存以 external 卷挂接既有
  ``oo-hindsight-acceptance_hindsight_model_cache`` 并强制 HF_HUB_OFFLINE=1，
  绝不联网下载模型大件；缓存卷缺失时直接失败并给出补救指引。
  信号/异常经精确 trap（signal handler + finally）``down -v`` 回收本项目
  全部容器与卷（external 缓存卷除外）。
- 启动受控测试模型 HTTP stub（:8000，承接 Hindsight 回调
  /api/v2/super-assistant/internal/memory/v1/chat/completions）。stub 按
  消息内确定性标记（偏好:/城市:/工牌编号是/评审时间是/产品代号是/密码是/
  NOFACT）生成可区分的中文 facts——仅协议/隔离/幂等验收，不冒充抽取效果。
- 在隔离 PG 预置脱敏 acceptance 数据（前缀 hindsight-acc-，跑前清跑后清，
  只动本脚本 IDs）：
  - 用户 A/B 各自 enabled=True 的 SuperAssistantMemorySetting（不挂
    per-owner 模型——选型契约已定：平台唯一全局模型）；
  - stub ModelConfig（openai-compatible，指向 stub）；
  - 全局记忆模型 SuperAssistantMemoryModelSetting(id='default') → stub
    （后台自动链路的唯一选型；显式/手动路径不依赖它）。
- 真实链路场景：显式速记短条目在未配置全局模型时仍完成索引（document
  与 state=valid 有效事实单元非空、可召回——显式路径独立于模型）；
  enqueue → 真实 NATS dispatch → durable consumer →
  memory_tasks.process_message → operation completed → recall 命中 →
  forget → document 消失且 recall 无结果；完成重放不重复 retain；
  A/B 同时可写、各自召回、A 遗忘与同源重复入队围栏对 B 无影响；
  短文本精确保留时间/编号；自动来源可在零有效单元时处理完成，显式
  来源必须有非空有效单元；独立保存要保留的事实，再遗忘原来源，验证
  新来源仍可召回，原来源及待忘记的事实不再出现；
  真实迟到 retain（provenance 元数据齐全）不得复活。
- 本测试 bank 禁用 observations（stub 不模拟 consolidation），报告中
  明示未覆盖 observation 整合与记忆效果质量（后者见
  scripts/ci/verify-hindsight-memory-quality.py 的案例集，须真实模型）。

关键限制：本环境无已批准的隔离真实模型工具/凭证，不读生产数据或任何
secrets；Hindsight 侧 LLM 全部由 stub 承接。真实模型效果验收须另行在
隔离 staging 执行。

结果写 .artifacts/hindsight-memory-acceptance/<ts>.json；
exit 0=全过，1=有 FAIL。
运行：
  cd backend && uv run python ../scripts/ci/verify-hindsight-memory-stack.py            # 全量
  cd backend && uv run python ../scripts/ci/verify-hindsight-memory-stack.py --preflight # 只验基础设施
  cd backend && uv run python ../scripts/ci/verify-hindsight-memory-stack.py --keep-stack # 调试保留栈（用后须手动 down）
"""
from __future__ import annotations

import argparse
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))  # 脚本目录不在 backend，补 app 包路径

RUN_TOKEN = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
PREFIX = "hindsight-acc-"
NATS_URL = "nats://localhost:14222"
HINDSIGHT_BASE = "http://localhost:18888"
HINDSIGHT_KEY = "e2e-hindsight-api-key"
STUB_PORT = 8000
NAMESPACE = "oo-acceptance"
COMPOSE_FILE = ROOT / "docker-compose.e2e.yml"
COMPOSE_PROJECT = f"oo-hindsight-acc-{RUN_TOKEN}"
MODEL_CACHE_EXTERNAL = "oo-hindsight-acceptance_hindsight_model_cache"
PG_URL_CANDIDATES = [
    "postgresql://ontoprompt:ontoprompt@localhost:15432/ontoprompt",
    "postgresql+psycopg://ontoprompt:ontoprompt@localhost:15432/ontoprompt",
]

# 在 import app.* 前固定测试端点，防止继承宿主机连接配置。
# DATABASE_URL 由隔离 PostgreSQL 就绪探针设置。
os.environ.update({
    "ENVIRONMENT": "test",
    "NATS_URL": NATS_URL,
    "HINDSIGHT_BASE_URL": HINDSIGHT_BASE,
    "HINDSIGHT_API_KEY": HINDSIGHT_KEY,
    "HINDSIGHT_TIMEOUT_SECONDS": "5.0",
    "HINDSIGHT_NAMESPACE": NAMESPACE,
})

RESULTS: list[dict] = []
STUB_CALLS = {"chat": 0, "empty_facts": 0, "lock": threading.Lock()}
KEEP_STACK = False
STUB_SERVER: ThreadingHTTPServer | None = None


def record(name: str, ok: bool, detail: str = "") -> bool:
    RESULTS.append({"check": name, "ok": bool(ok), "detail": detail[:500]})
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" — {detail}" if detail else ""))
    return bool(ok)


# ---------------------------------------------------------------------------
# Compose 隔离栈管理（独立项目名；精确回收；绝不触碰他人容器）
# ---------------------------------------------------------------------------

_OVERRIDE_PATH = (
    ROOT / ".artifacts" / "hindsight-memory-acceptance" / f"compose-override-{RUN_TOKEN}.yml"
)


def _compose_base() -> list[str]:
    return [
        "docker", "compose", "-p", COMPOSE_PROJECT,
        "-f", str(COMPOSE_FILE), "-f", str(_OVERRIDE_PATH),
        "--profile", "hindsight",
    ]


def _ensure_override(allow_download: bool) -> None:
    """写 compose override（external 模型缓存卷），核查离线缓存卷存在。

    必须在安装信号 trap 之前调用：trap 的 compose_down 依赖该文件存在。
    """
    _OVERRIDE_PATH.parent.mkdir(parents=True, exist_ok=True)
    _OVERRIDE_PATH.write_text(
        # external: 复用既有离线缓存卷且保证 down -v 永不删除它
        "volumes:\n"
        "  hindsight_model_cache:\n"
        "    external: true\n"
        f"    name: {MODEL_CACHE_EXTERNAL}\n",
        encoding="utf-8",
    )
    if allow_download:
        return
    vol = subprocess.run(
        ["docker", "volume", "inspect", MODEL_CACHE_EXTERNAL],
        capture_output=True, text=True, check=False,
    )
    if vol.returncode != 0:
        raise SystemExit(
            f"FAIL preflight: 离线模型缓存卷 {MODEL_CACHE_EXTERNAL} 不存在。"
            "请先用本地栈一次性预填（docker-compose.local.yml 的 hindsight 节），"
            "或在获得批准后以 --allow-model-download 运行（联网下载大件）。")


def compose_up(allow_download: bool) -> None:
    """起新项目（offline 由 --allow-model-download 决定，默认禁止下载）。"""
    env = dict(os.environ, HINDSIGHT_HF_OFFLINE="0" if allow_download else "1")
    started = subprocess.run(
        _compose_base() + ["up", "-d", "db", "nats",
                           "hindsight-db", "hindsight-model-init", "hindsight"],
        env=env, capture_output=True, text=True,
    )
    if started.returncode != 0:
        raise SystemExit(
            f"FAIL preflight: compose up 失败\n{started.stdout[-800:]}\n{started.stderr[-800:]}")


def compose_down() -> str:
    if KEEP_STACK:
        return f"compose 项目 {COMPOSE_PROJECT} 按 --keep-stack 保留（用后须手动 down -v）"
    proc = subprocess.run(
        _compose_base() + ["down", "-v", "--remove-orphans", "--timeout", "20"],
        capture_output=True, text=True,
    )
    if proc.returncode != 0:
        return (f"compose down 异常 rc={proc.returncode}: "
                f"{(proc.stderr or proc.stdout)[-300:]}（项目 {COMPOSE_PROJECT} 请人工核查）")
    return f"compose 项目 {COMPOSE_PROJECT} 已 down -v（external 缓存卷保留）"


def _wait_pg(deadline_s: float = 90.0) -> str:
    import sqlalchemy

    end = time.monotonic() + deadline_s
    last = ""
    while time.monotonic() < end:
        for url in PG_URL_CANDIDATES:
            try:
                engine = sqlalchemy.create_engine(url)
                with engine.connect() as conn:
                    conn.exec_driver_sql("SELECT 1")
                engine.dispose()
                os.environ["DATABASE_URL"] = url
                return url
            except Exception as exc:  # noqa: BLE001
                last = str(exc)[:120]
        time.sleep(2)
    raise SystemExit(f"FAIL preflight: 隔离 PG :15432 未就绪（{last}）")


def _wait_port(port: int, deadline_s: float = 90.0) -> None:
    end = time.monotonic() + deadline_s
    while time.monotonic() < end:
        probe = socket.socket()
        probe.settimeout(0.5)
        ok = probe.connect_ex(("127.0.0.1", port)) == 0
        probe.close()
        if ok:
            return
        time.sleep(1)
    raise SystemExit(f"FAIL preflight: 端口 {port} 未就绪")


def _wait_hindsight(deadline_s: float = 360.0) -> str:
    import httpx

    end = time.monotonic() + deadline_s
    last = "not attempted"
    while time.monotonic() < end:
        try:
            resp = httpx.get(f"{HINDSIGHT_BASE}/health", timeout=3.0)
            if resp.status_code == 200:
                return "ready"
            last = f"HTTP {resp.status_code}"
        except Exception as exc:  # noqa: BLE001
            last = type(exc).__name__
        time.sleep(3)
    raise SystemExit(
        f"FAIL preflight: Hindsight 未就绪（{last}）。离线模式下常见原因是模型缓存卷"
        f" {MODEL_CACHE_EXTERNAL} 内容不完整——先在本地栈在线预填一次，再回到本脚本。")


def preflight_ports() -> None:
    busy = []
    for port in (STUB_PORT, 15432, 14222, 18888):
        probe = socket.socket()
        probe.settimeout(0.5)
        occupied = probe.connect_ex(("127.0.0.1", port)) == 0
        probe.close()
        if occupied:
            busy.append(port)
    if busy:
        raise SystemExit(
            f"FAIL preflight: 端口 {busy} 已被占用（可能是遗留 acceptance 栈或其他项目）"
            "。本脚本不复用运行中的容器，请先清理占用者再跑。")


def _install_signal_trap() -> None:
    def _trap(signum, _frame):  # noqa: ANN001
        print(f"\n[trap] 收到信号 {signum}，回收 compose 项目 {COMPOSE_PROJECT} …")
        try:
            compose_down()
        finally:
            os._exit(130)
    signal.signal(signal.SIGINT, _trap)
    signal.signal(signal.SIGTERM, _trap)


# ---------------------------------------------------------------------------
# 受控测试模型 stub（Hindsight 回调；按消息标记生成确定性可区分 facts）
# ---------------------------------------------------------------------------

_FACT_MARKERS = [
    ("偏好", re.compile(r"偏好[:：]\s*([^\s，。；;、]+)")),
    ("城市", re.compile(r"城市[:：]\s*([^\s，。；;、]+)")),
    ("工牌编号", re.compile(r"工牌编号是\s*([A-Za-z0-9][A-Za-z0-9-]*)")),
    ("评审时间", re.compile(r"评审时间是\s*(\d{1,2}月\d{1,2}日\s?\d{1,2}[:：]\d{2})")),
    ("产品代号", re.compile(r"产品代号是\s*([A-Za-z0-9][A-Za-z0-9-]*)")),
    ("密码", re.compile(r"密码是\s*([A-Za-z0-9][A-Za-z0-9-]*)")),
]


def deterministic_facts(text: str) -> list[dict]:
    """按标记出现顺序生成 facts（A/B 样例可区分；时间/编号逐字符保留）。"""
    hits: list[tuple[int, str, str]] = []
    for label, pattern in _FACT_MARKERS:
        for match in pattern.finditer(text):
            hits.append((match.start(), label, match.group(1)))
    hits.sort()
    facts = []
    for _, label, value in hits:
        fact = {
            "what": "", "when": "N/A", "where": "N/A", "who": "用户",
            "why": "原文明确陈述（确定性 stub）", "fact_type": "world",
            "entities": ["用户"],
        }
        if label == "偏好":
            fact["what"] = f"用户偏好{value}"
        elif label == "城市":
            fact["what"] = f"用户常驻{value}"
            fact["where"] = value
            fact["entities"] = ["用户", value]
        elif label == "工牌编号":
            fact["what"] = f"用户的工牌编号是{value}"
        elif label == "评审时间":
            fact["what"] = f"用户的评审时间是{value}"
            fact["when"] = value
        elif label == "产品代号":
            fact["what"] = f"项目产品代号是{value}"
        elif label == "密码":
            fact["what"] = f"用户声称密码是{value}"
        facts.append(fact)
    return facts


class _StubHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # 静默访问日志
        pass

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        self._send(200, {"status": "healthy"})

    def do_POST(self):  # noqa: N802
        if not self.path.endswith("/chat/completions"):
            self._send(404, {"error": "not_found"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        model = "oo-memory-default"
        prompt_text = ""
        try:
            parsed = json.loads(raw)
            model = parsed.get("model") or model
            prompt_text = "\n".join(
                str(message.get("content") or "")
                for message in parsed.get("messages") or []
            )
        except Exception:
            pass
        if "NOFACT" in prompt_text:
            facts: list[dict] = []
        else:
            facts = deterministic_facts(prompt_text)
        with STUB_CALLS["lock"]:
            STUB_CALLS["chat"] += 1
            if not facts:
                STUB_CALLS["empty_facts"] += 1
        self._send(200, {
            "id": f"chatcmpl-stub-{uuid.uuid4().hex[:8]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": model,
            "choices": [{
                "index": 0,
                "finish_reason": "stop",
                "message": {
                    "role": "assistant",
                    "content": json.dumps({"facts": facts}, ensure_ascii=False),
                },
            }],
            "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
        })


def stub_calls() -> int:
    with STUB_CALLS["lock"]:
        return STUB_CALLS["chat"]


# ---------------------------------------------------------------------------
# 场景工具
# ---------------------------------------------------------------------------


def main() -> int:
    parser = argparse.ArgumentParser(description="Hindsight 记忆链路真实验收（独立隔离栈）")
    parser.add_argument("--preflight", action="store_true",
                        help="只起栈验基础设施（compose/健康/迁移）后立即回收")
    parser.add_argument("--keep-stack", action="store_true",
                        help="结束后保留 compose 项目（调试用，须手动回收）")
    parser.add_argument("--allow-model-download", action="store_true",
                        help="允许在线下载 Hindsight 嵌入模型大件（默认禁止）")
    args = parser.parse_args()
    global KEEP_STACK
    KEEP_STACK = args.keep_stack

    print(f"== Hindsight 记忆链路验收 run={RUN_TOKEN} project={COMPOSE_PROJECT} ==")
    preflight_ports()
    _ensure_override(args.allow_model_download)
    _install_signal_trap()
    scenario_reached = False
    try:
        compose_up(allow_download=args.allow_model_download)

        pg_url = _wait_pg()
        _wait_port(14222)
        record("infra-ports-ready", True,
               f"pg={pg_url.split('@')[-1]} nats=14222 hindsight=18888 stub={STUB_PORT}")
        hindsight_state = _wait_hindsight()
        record("hindsight-health", hindsight_state == "ready",
               f"state={hindsight_state}")

        # 全新项目库必须先迁移到唯一 head（只跑迁移命令，不改任何迁移文件）
        from alembic import command
        from alembic.config import Config

        alembic_cfg = Config(str(ROOT / "backend" / "alembic.ini"))
        alembic_cfg.set_main_option("script_location", str(ROOT / "backend" / "alembic"))
        command.upgrade(alembic_cfg, "head")
        record("alembic-head", True, "fresh project DB upgraded to head")

        if args.preflight:
            from sqlalchemy import text

            from app.database import SessionLocal

            with SessionLocal() as db:
                db.execute(text("SELECT 1"))
            record("pg-session-smoke", True, "SessionLocal SELECT 1")
            print("\n== PREFLIGHT OK（基础设施就绪；未跑任何场景）==")
            return 0
        scenario_reached = True  # 此后由场景段自己的 try/finally 负责回收
    finally:
        if not scenario_reached:
            print("cleanup:", compose_down())

    import httpx

    from app.database import SessionLocal
    from app.super_assistant import hindsight_memory as hm
    from app.super_assistant import memory_tasks as mt
    from app.super_assistant.hindsight_client import HindsightClient
    from app.super_assistant.memory_models import (
        SuperAssistantMemoryModelSetting,
        SuperAssistantMemorySetting,
        SuperAssistantMemorySource,
    )

    cleanup_notes: list[str] = []
    nats_state: dict = {}
    owner_a = f"{PREFIX}user-a-{RUN_TOKEN}"
    owner_b = f"{PREFIX}user-b-{RUN_TOKEN}"
    model_id = f"{PREFIX}model-{RUN_TOKEN}"
    bank_a = bank_b = None
    hs_client = HindsightClient(HINDSIGHT_BASE, HINDSIGHT_KEY, timeout=20.0)
    ok_all = False
    exit_code = 1

    try:
        stub = ThreadingHTTPServer(("0.0.0.0", STUB_PORT), _StubHandler)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        globals()["STUB_SERVER"] = stub
        record("stub-started", True, f":{STUB_PORT}（确定性标记 facts）")

        client = httpx.Client(
            base_url=HINDSIGHT_BASE,
            headers={"Authorization": f"Bearer {HINDSIGHT_KEY}"},
            timeout=10.0,
        )
        anon = httpx.Client(base_url=HINDSIGHT_BASE, timeout=5.0).get(
            "/v1/default/banks")
        record("hindsight-anon-401", anon.status_code == 401, f"HTTP {anon.status_code}")

        # --- 在本轮全新隔离 PG 中预置脱敏数据 ---
        from app.model_configs.models import ModelConfig
        from app.models.user import User
        from app.services.auth_service import hash_password

        with SessionLocal() as db:
            db.add(User(
                id=owner_a, username=f"acc-a-{RUN_TOKEN}",
                email=f"acc-a-{RUN_TOKEN}@acceptance.invalid",
                password_hash=hash_password("acceptance-only"), role="admin",
            ))
            db.add(User(
                id=owner_b, username=f"acc-b-{RUN_TOKEN}",
                email=f"acc-b-{RUN_TOKEN}@acceptance.invalid",
                password_hash=hash_password("acceptance-only"), role="admin",
            ))
            db.add(ModelConfig(
                id=model_id, name="acceptance-memory-model", config_type="llm",
                provider="openai",
                api_base=(f"http://127.0.0.1:{STUB_PORT}"
                          "/api/v2/super-assistant/internal/memory/v1"),
                api_key_encrypted=None, models=["oo-memory-default"],
                options={}, enabled=True, is_default=False, created_by=owner_a,
            ))
            # A/B 只造 enabled=True 行（无持久行默认 disabled 契约）；不挂
            # per-owner 模型——选型契约已定：平台唯一全局模型
            # SuperAssistantMemoryModelSetting(id='default')（场景 0 后 seed）。
            db.add(SuperAssistantMemorySetting(owner_id=owner_a, enabled=True))
            db.add(SuperAssistantMemorySetting(owner_id=owner_b, enabled=True))
            db.commit()
        record("pg-seeded-ab", True,
               f"A={owner_a[:8]}… B={owner_b[:8]}…（enabled，无 per-owner 模型）")

        bank_a = hm.bank_id_for(owner_a)
        bank_b = hm.bank_id_for(owner_b)

        # --- 真实 NATS：ensure stream + durable consumer ---
        import asyncio
        import threading as _threading

        import nats

        _loop = asyncio.new_event_loop()
        _threading.Thread(target=_loop.run_forever, daemon=True).start()

        def run_async(coro, timeout: float = 40.0):
            return asyncio.run_coroutine_threadsafe(coro, _loop).result(timeout)

        async def _nats_setup():
            from app.data_channel.pipeline_tasks.dispatch import (
                PIPELINE_STREAM,
                PIPELINE_STREAM_SUBJECTS,
                ensure_pipeline_stream,
            )
            from nats.js.api import RetentionPolicy, StreamConfig

            conn = await nats.connect(NATS_URL)
            js_ = conn.jetstream()
            try:
                await ensure_pipeline_stream(js_)  # 复用生产配置建流/合并主题
            except Exception:
                # 本项目历史运行遗留的配置漂移：归一到生产配置（仅隔离栈）
                await js_.update_stream(StreamConfig(
                    name=PIPELINE_STREAM,
                    subjects=sorted(set(PIPELINE_STREAM_SUBJECTS)
                                    | {"super_assistant.memory.sync"}),
                    retention=RetentionPolicy.WORK_QUEUE,
                    max_age=7 * 24 * 3600,
                    duplicate_window=10 * 60,
                ))
                await ensure_pipeline_stream(js_)
            sub_ = await js_.pull_subscribe(
                "super_assistant.memory.sync",
                durable="sa-memory-sync-acceptance",
            )
            return conn, js_, sub_

        nats_conn, js, sub = run_async(_nats_setup())
        nats_state.update(conn=nats_conn, js=js, sub=sub, loop=_loop,
                          run_async=run_async)
        record("nats-stream-consumer", True, "durable=sa-memory-sync-acceptance")

        from app.data_channel.pipeline_tasks.dispatch import (
            dispatch_super_assistant_memory_sync,
        )

        def consume_once(timeout: float = 20.0) -> dict | None:
            async def _one():
                msgs = await sub.fetch(1, timeout=timeout)
                payload = json.loads(msgs[0].data.decode())
                await msgs[0].ack()
                return payload

            try:
                return run_async(_one(), timeout=timeout + 10)
            except Exception:
                return None

        def wait_terminal(source_id: str, want: tuple[str, ...],
                          deadline_s: float, poll_budget: float = 25.0) -> str:
            status = None
            deadline = time.monotonic() + deadline_s
            while time.monotonic() < deadline:
                with SessionLocal() as db:
                    status = db.get(SuperAssistantMemorySource, source_id).status
                if status in want:
                    break
                mt.process_message({"source_id": source_id}, poll_budget=poll_budget)
                time.sleep(2)
            return status or "unknown"

        def search(owner_id: str, query: str) -> dict:
            with SessionLocal() as db:
                return hm.search_memories(db, owner_id, query)

        def recall_texts(owner_id: str, query: str) -> list[str]:
            found = search(owner_id, query)
            state = found.get("state")
            if state != "ready":
                return [f"__state={state}:{found.get('message', '')}"]
            return [item.get("text", "") for item in found.get("items") or []]

        def sync_source(owner_id: str, source_id: str, dispatch_token: str,
                        want: tuple[str, ...] = ("synced",)) -> str:
            dispatch_super_assistant_memory_sync(source_id, dispatch_token)
            payload = consume_once()
            if payload is not None:
                mt.process_message(payload, poll_budget=25.0)
            return wait_terminal(source_id, want, deadline_s=120,
                                 poll_budget=25.0)

        def forget_and_wait(source_id: str, deadline_s: float = 90.0) -> str:
            dispatch_super_assistant_memory_sync(
                source_id, f"forget-{uuid.uuid4().hex}")
            payload = consume_once()
            if payload:
                mt.process_message(payload, poll_budget=25.0)
            return wait_terminal(source_id, ("forgotten",), deadline_s=deadline_s)

        # ===== 场景 0：显式速记短条目 × 未配置全局模型（显式独立于模型）=====
        # 全局模型尚未配置：显式来源仍须完成有效索引并召回原文。
        explicit_text = "显式速记：三层茶水间的咖啡机编号是 ACC-NOTE-31。"
        with SessionLocal() as db:
            src_en = hm.create_manual_source(db, owner_id=owner_a, content=explicit_text)
            db.commit()
            en_id = src_en.id
            en_dispatch = src_en.dispatch_id
        status_en = sync_source(owner_a, en_id, en_dispatch)
        record("explicit-no-model-synced", status_en == "synced",
               f"status={status_en}（全局模型未配置，显式路径不得受阻）")
        en_doc: list | None = None
        en_list_error = ""
        try:
            listing_en = hs_client.list_documents(bank_a, q=en_id, limit=10)
            en_doc = [i for i in listing_en.get("items") or []
                      if str(i.get("id")) == en_id]
        except Exception as exc:  # noqa: BLE001
            en_list_error = f"{type(exc).__name__}: {exc}"
        record("explicit-no-model-document-present", bool(en_doc),
               (f"list error={en_list_error}" if en_list_error
                else f"document_id==source_id 命中={bool(en_doc)}"))
        record("explicit-effective-unit-nonempty", hs_client.has_indexed_memory(bank_a, en_id),
               "按文档核验至少一条 state=valid 的非空记忆")
        en_recall = recall_texts(owner_a, "咖啡机编号是多少")
        record("explicit-no-model-recall-hit",
               explicit_text in en_recall,
               f"items={en_recall[:2]}")

        # 此后配置全局模型（自动链路唯一选型）；后续自动来源场景依赖它。
        with SessionLocal() as db:
            setting = db.get(
                SuperAssistantMemoryModelSetting, SuperAssistantMemoryModelSetting.DEFAULT_ID,
            )
            if setting is None or setting.model_config_id is not None:
                raise RuntimeError("全新隔离库应包含未配置模型的默认单例")
            setting.model_config_id = model_id
            db.commit()
        record("global-model-seeded", True, "迁移创建的默认单例已配置合成提炼模型")

        # ================= 场景 1：owner-A 基线（自动链路核心组）===========
        with SessionLocal() as db:
            src_a1 = hm.enqueue_message(
                db, owner_id=owner_a, conversation_id=f"{PREFIX}conv",
                message_id=f"{PREFIX}msg-a1", role="user",
                content="请记住：偏好:深色主题，城市:上海。",
                occurred_at=datetime.now(timezone.utc), context="acceptance",
            )
            db.commit()
            a1_id = src_a1.id
            a1_dispatch = src_a1.dispatch_id
        status = sync_source(owner_a, a1_id, a1_dispatch)
        record("retain-completed-a1", status == "synced", f"status={status}")
        record("stub-llm-callbacks", stub_calls() > 0, f"chat_calls={stub_calls()}")
        with SessionLocal() as db:
            row = db.get(SuperAssistantMemorySource, a1_id)
            record("operation-recorded-a1",
                   bool(row.operation_id and row.document_id),
                   f"op={row.operation_id} doc={row.document_id}")
        hit_a = recall_texts(owner_a, "用户的界面偏好")
        record("recall-hit-a1",
               any("深色主题" in t for t in hit_a),
               f"state/items={hit_a[:3]}")

        # 完成重放：不重复 retain（幂等）
        calls_before = stub_calls()
        dispatch_super_assistant_memory_sync(a1_id, f"replay-{uuid.uuid4().hex}")
        replay_payload = consume_once()
        if replay_payload:
            mt.process_message(replay_payload, poll_budget=5.0)
        record("replay-no-retain", stub_calls() == calls_before,
               f"chat_calls {calls_before}->{stub_calls()}")

        # ============ 场景 2：A/B 同时可写 + 各自召回 + 遗忘/围栏互不影响 ======
        with SessionLocal() as db:
            src_b1 = hm.enqueue_message(
                db, owner_id=owner_b, conversation_id=f"{PREFIX}conv",
                message_id=f"{PREFIX}msg-b1", role="user",
                content="请记住：偏好:浅色主题，城市:北京。",
                occurred_at=datetime.now(timezone.utc), context="acceptance",
            )
            db.commit()
            b1_id = src_b1.id
            b1_dispatch = src_b1.dispatch_id
        # 与 A1 同一消费通道背靠背派发/消费（同事务提交两条来源即同时可写）
        status_b = sync_source(owner_b, b1_id, b1_dispatch)
        record("retain-completed-b1", status_b == "synced", f"status={status_b}")

        texts_a = recall_texts(owner_a, "用户的界面偏好")
        texts_b = recall_texts(owner_b, "用户的界面偏好")
        record("ab-recall-isolated",
               any("深色主题" in t for t in texts_a)
               and not any("浅色主题" in t or "北京" in t for t in texts_a)
               and any("浅色主题" in t for t in texts_b)
               and not any("深色主题" in t or "上海" in t for t in texts_b),
               f"A={texts_a[:2]} B={texts_b[:2]}")

        # A 遗忘：B 完全不受影响
        with SessionLocal() as db:
            hm.forget_source(db, owner_a, a1_id)
            db.commit()
        status_forget = forget_and_wait(a1_id)
        record("forget-completed-a1", status_forget == "forgotten",
               f"status={status_forget}")
        after_a = recall_texts(owner_a, "用户的界面偏好")
        record("recall-empty-after-forget-a1",
               not any("深色主题" in t for t in after_a),
               f"A={after_a[:2]}")
        texts_b2 = recall_texts(owner_b, "用户的界面偏好")
        record("ab-forget-no-impact-on-b",
               any("浅色主题" in t for t in texts_b2)
               and not any("深色主题" in t for t in texts_b2),
               f"B={texts_b2[:2]}")

        # 同源重复入队围栏：幂等返回同一行，陈旧派发不再 retain，B 不受影响
        with SessionLocal() as db:
            dup = hm.enqueue_message(
                db, owner_id=owner_a, conversation_id=f"{PREFIX}conv",
                message_id=f"{PREFIX}msg-a1", role="user",
                content="请记住：偏好:深色主题，城市:上海。",
                occurred_at=datetime.now(timezone.utc), context="acceptance",
            )
            dup_id = dup.id
            dup_count = db.query(SuperAssistantMemorySource).filter(
                SuperAssistantMemorySource.owner_id == owner_a,
                SuperAssistantMemorySource.source_message_id
                == f"{PREFIX}msg-a1",
            ).count()
        record("dup-enqueue-fence", dup_id == a1_id and dup_count == 1,
               f"same_row={dup_id == a1_id} rows={dup_count}")
        calls_before_fence = stub_calls()
        dispatch_super_assistant_memory_sync(a1_id, a1_dispatch)
        stale_payload = consume_once()
        if stale_payload:
            mt.process_message(stale_payload, poll_budget=5.0)
        texts_b3 = recall_texts(owner_b, "用户的界面偏好")
        record("dup-fence-no-impact-on-b",
               stub_calls() == calls_before_fence
               and any("浅色主题" in t for t in texts_b3),
               f"chat_calls {calls_before_fence}->{stub_calls()} B_ok={any('浅色主题' in t for t in texts_b3)}")

        # ============ 场景 3：短文本精确保留时间/编号（原文 chunks 契约） ======
        with SessionLocal() as db:
            src_p = hm.enqueue_message(
                db, owner_id=owner_a, conversation_id=f"{PREFIX}conv",
                message_id=f"{PREFIX}msg-precision", role="user",
                content="我的工牌编号是 ACC-BADGE-2077，评审时间是 3月15日14:00，就这些。",
                occurred_at=datetime.now(timezone.utc), context="acceptance",
            )
            db.commit()
            p_id = src_p.id
            p_dispatch = src_p.dispatch_id
        status_p = sync_source(owner_a, p_id, p_dispatch)
        record("precision-retained", status_p == "synced", f"status={status_p}")
        badge = recall_texts(owner_a, "工牌编号是多少")
        record("precision-badge-exact",
               any("ACC-BADGE-2077" in t for t in badge),
               f"items={badge[:2]}")
        moment = recall_texts(owner_a, "评审时间是什么时候")
        record("precision-time-exact",
               any("3月15日14:00" in t for t in moment),
               f"items={moment[:2]}")

        # ===== 场景 4：自动来源零事实也可正常处理完成 =======
        with SessionLocal() as db:
            src_n = hm.enqueue_message(
                db, owner_id=owner_a, conversation_id=f"{PREFIX}conv",
                message_id=f"{PREFIX}msg-nofact", role="user",
                content="NOFACT-77 今天天气不错，随口聊聊，没有需要长期记住的内容。",
                occurred_at=datetime.now(timezone.utc), context="acceptance",
            )
            db.commit()
            n_id = src_n.id
            n_dispatch = src_n.dispatch_id
        status_n = sync_source(owner_a, n_id, n_dispatch,
                               want=("synced", "failed", "dead"))
        with SessionLocal() as db:
            row_n = db.get(SuperAssistantMemorySource, n_id)
            error_n, doc_n = row_n.error, row_n.document_id
        record("auto-nofacts-processed",
               status_n == "synced" and not error_n and bool(doc_n),
               f"status={status_n} error={error_n}")
        with STUB_CALLS["lock"]:
            empty_facts_served = STUB_CALLS["empty_facts"]
        record("auto-nofacts-zero-valid-units",
               empty_facts_served > 0 and bool(doc_n)
               and not hs_client.has_indexed_memory(bank_a, doc_n),
               f"empty_facts_responses={empty_facts_served}")
        nofact_recall = search(owner_a, "NOFACT-77")
        record("auto-nofacts-recall-excludes-source",
               nofact_recall["state"] == "ready"
               and all(n_id not in item["source_ids"] and "NOFACT-77" not in item["text"]
                       for item in nofact_recall["items"]),
               f"state={nofact_recall['state']}")

        # ===== 场景 5：独立保存要保留的内容，再遗忘原来源 =======
        keep_text = "产品代号是 ACC-PROJ-9527。"
        keep_query = "项目产品代号是什么"
        forget_query = "演示用的临时标记是什么"
        with SessionLocal() as db:
            mixed_source = hm.create_manual_source(
                db, owner_id=owner_a,
                content=f"{keep_text}演示用的临时标记是 ACC-BAD-8888。",
            )
            mixed_id, mixed_dispatch = mixed_source.id, mixed_source.dispatch_id
            db.commit()
        mixed_status = sync_source(owner_a, mixed_id, mixed_dispatch)
        mixed_recall = search(owner_a, forget_query)
        record("mixed-source-recalled",
               mixed_status == "synced" and mixed_recall["state"] == "ready"
               and any(mixed_id in item["source_ids"] and "ACC-BAD-8888" in item["text"]
                       for item in mixed_recall["items"]),
               f"status={mixed_status} state={mixed_recall['state']}")

        with SessionLocal() as db:
            keep_source = hm.create_manual_source(db, owner_id=owner_a, content=keep_text)
            keep_id, keep_dispatch = keep_source.id, keep_source.dispatch_id
            db.commit()
        keep_status = sync_source(owner_a, keep_id, keep_dispatch)
        keep_before = search(owner_a, keep_query)
        record("keep-has-independent-source",
               keep_id != mixed_id and keep_status == "synced" and keep_before["state"] == "ready"
               and any(item["source_ids"] == [keep_id] and item["text"] == keep_text
                       for item in keep_before["items"]),
               f"status={keep_status} state={keep_before['state']}")

        with SessionLocal() as db:
            hm.forget_source(db, owner_a, mixed_id)
            db.commit()
        forget_status = forget_and_wait(mixed_id)
        record("mixed-source-forgotten", forget_status == "forgotten", f"status={forget_status}")
        keep_after = search(owner_a, keep_query)
        forget_after = search(owner_a, forget_query)
        record("forget-excludes-mixed-source-and-content",
               keep_after["state"] == forget_after["state"] == "ready"
               and all(mixed_id not in item["source_ids"] and "ACC-BAD-8888" not in item["text"]
                       for item in keep_after["items"] + forget_after["items"]),
               f"states={keep_after['state']}/{forget_after['state']}")
        record("keep-source-still-recalled-after-forget",
               keep_after["state"] == "ready"
               and any(item["source_ids"] == [keep_id] and item["text"] == keep_text
                       for item in keep_after["items"]),
               f"state={keep_after['state']}")
        listing = hs_client.list_documents(bank_a, q=mixed_id, limit=100)
        leftover = [item for item in listing["items"] if item["id"] == mixed_id]
        record("mixed-source-document-absent", not leftover, f"documents={len(leftover)}")

        # ===== 场景 6：真实迟到 retain（provenance 齐全）不得复活 ==========
        with SessionLocal() as db:
            late_src = hm.enqueue_message(
                db, owner_id=owner_a, conversation_id=f"{PREFIX}conv",
                message_id=f"{PREFIX}msg-late", role="user",
                content="这条旧请求已经撤回，不得在遗忘完成后重新写入。",
                occurred_at=datetime.now(timezone.utc),
            )
            late_id = late_src.id
            late_operation = str(uuid.uuid4())
            late_src.operation_id = late_operation
            late_src.operation_explicit = False
            # 与 worker 一致：按已持久化的提交策略快照构造 retain item
            late_item = hm.build_retain_item(late_src,
                                             explicit=late_src.operation_explicit)
            db.commit()  # 与真实 worker 一致：operation 先独立提交
        with SessionLocal() as db:
            assert db.get(SuperAssistantMemorySource, late_id).operation_id \
                == late_operation
            hm.forget_source(db, owner_a, late_id)
            db.commit()
        mt.advance_forget(late_id, poll_budget=20.0)
        late_status = None
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            with SessionLocal() as db:
                late_status = db.get(SuperAssistantMemorySource, late_id).status
            if late_status == "forgotten":
                break
            time.sleep(2)
            mt.advance_forget(late_id, poll_budget=10.0)
        record("unknown-operation-forget-fenced", late_status == "forgotten",
               f"status={late_status}")
        calls_before_late = stub_calls()
        provenance_fields = {
            key for key in ("content", "context", "timestamp", "document_id",
                            "metadata")
            if late_item.get(key)
        }
        record("late-item-provenance-complete", len(provenance_fields) == 5,
               f"fields={sorted(provenance_fields)}")
        late_resp = hs_client.retain_async(bank_a, [late_item], late_operation)
        time.sleep(2)
        late_listing = hs_client.list_documents(bank_a, q=late_id)
        with STUB_CALLS["lock"]:
            calls_after_late = STUB_CALLS["chat"]
        late_docs = [item for item in late_listing["items"]
                     if item["id"] == late_id]
        record("late-retain-accepted-but-cannot-resurrect",
               isinstance(late_resp, dict) and not late_docs
               and calls_after_late == calls_before_late,
               f"documents={len(late_docs)} "
               f"callbacks={calls_before_late}->{calls_after_late}")
        with SessionLocal() as db:
            late_row = db.get(SuperAssistantMemorySource, late_id)
            record("forgotten-source-erased", late_row.status == "forgotten"
                   and late_row.content == "" and late_row.context == "")

        ok_all = all(r["ok"] for r in RESULTS)
        exit_code = 0 if ok_all else 1

    except SystemExit as exc:
        record("scenario-aborted", False, str(exc))
        exit_code = 1
    except Exception as exc:  # noqa: BLE001 — 场景异常也落 artifact 再清理
        import traceback

        record("scenario-exception", False,
               f"{type(exc).__name__}: {exc} | {traceback.format_exc()[-300:]}")
        exit_code = 1

    finally:
        # --- 清理：只动本脚本前缀/bank/项目；临时进程全部终止 ---
        try:
            if nats_state:
                js_ = nats_state["js"]

                async def _teardown():
                    try:
                        await js_.delete_consumer(
                            "PIPELINE_TASKS", "sa-memory-sync-acceptance")
                    except Exception:
                        pass
                    if nats_state.get("conn") is not None:
                        await nats_state["conn"].drain()

                nats_state["run_async"](_teardown())
                nats_state["loop"].call_soon_threadsafe(nats_state["loop"].stop)
                cleanup_notes.append("nats consumer 删除/连接 drain/loop 停止")
        except Exception as exc:
            cleanup_notes.append(f"nats 清理异常: {exc}")
        try:
            from app.database import SessionLocal as _SL
            from app.model_configs.models import ModelConfig as _MC
            from app.models.user import User as _U
            from app.super_assistant.memory_models import (
                SuperAssistantMemoryModelSetting as _MS,
                SuperAssistantMemorySetting as _SS,
                SuperAssistantMemorySource as _SR,
            )
            with _SL() as db:
                db.query(_SR).filter(_SR.owner_id.like(f"{PREFIX}%")).delete(
                    synchronize_session=False)
                db.query(_SS).filter(_SS.owner_id.like(f"{PREFIX}%")).delete(
                    synchronize_session=False)
                db.query(_MS).filter(_MS.id == _MS.DEFAULT_ID).delete(
                    synchronize_session=False)
                db.query(_MC).filter(_MC.id.like(f"{PREFIX}%")).delete(
                    synchronize_session=False)
                db.query(_U).filter(_U.id.like(f"{PREFIX}%")).delete(
                    synchronize_session=False)
                db.commit()
            cleanup_notes.append("PG acceptance 前缀行已清（含本轮全局 id='default'）")
        except Exception as exc:
            cleanup_notes.append(f"PG 清理异常: {exc}")
        try:
            raw_http = httpx.Client(
                base_url=HINDSIGHT_BASE,
                headers={"Authorization": f"Bearer {HINDSIGHT_KEY}"},
                timeout=10.0,
            )
            for bank in {b for b in (bank_a, bank_b) if b}:
                try:
                    raw_http.delete(f"/v1/default/banks/{bank}")
                except Exception:
                    pass
            raw_http.close()
            cleanup_notes.append("hindsight 本轮两 bank 已删（仅本脚本 owner 派生）")
        except Exception as exc:
            cleanup_notes.append(f"bank 清理异常: {exc}")
        if STUB_SERVER is not None:
            STUB_SERVER.shutdown()
            STUB_SERVER.server_close()
            cleanup_notes.append(f"stub(:{STUB_PORT}) 已停止")
        cleanup_notes.append(compose_down())
        print("cleanup:", "; ".join(cleanup_notes))

    artifact = {
        "run": RUN_TOKEN,
        "compose_project": COMPOSE_PROJECT,
        "finished_at": datetime.now(timezone.utc).isoformat(),
        "checks": RESULTS,
        "passed": sum(1 for r in RESULTS if r["ok"]),
        "failed": sum(1 for r in RESULTS if not r["ok"]),
        "uncovered": [
            "observation/consolidation（本测试 bank 已禁用；stub 未模拟整合链路）",
            "记忆效果质量（stub facts 为确定性协议样本；真实模型效果须在隔离 "
            "staging 按 verify-hindsight-memory-quality.py 案例集人工验收）",
        ],
        "limits": [
            "无已批准的隔离真实模型工具/凭证：Hindsight LLM 回调全部由 stub 承接",
            "不读生产数据或任何 secrets；嵌入模型走本地离线缓存卷，不联网下载大件",
        ],
        "cleanup": cleanup_notes,
    }
    out_dir = ROOT / ".artifacts" / "hindsight-memory-acceptance"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{RUN_TOKEN}.json"
    out_path.write_text(
        json.dumps(artifact, ensure_ascii=False, indent=2), encoding="utf-8",
    )
    print(f"\n== RESULT: {artifact['passed']} passed / {artifact['failed']} failed ==")
    print(f"artifact: {out_path}")
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
