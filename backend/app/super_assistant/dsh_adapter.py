"""Isolated DSH SDK subprocess transport. The kernel owns all durable state."""
from __future__ import annotations

import asyncio
import json
import os
import signal
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote

from app.model_configs.llm_gateway import strip_think_content
from app.shared.config import settings

from .engines import DshConfig, EngineEvent, EngineHandle, EngineRequest

_WORKER = Path(__file__).with_name("dsh_worker.py")
_MAX_FRAME_BYTES = 1024 * 1024


class DshAdapter:
    def __init__(self, config: DshConfig) -> None:
        self._config = config

    async def start(self, request: EngineRequest) -> EngineHandle:
        config = self._config
        directory = tempfile.TemporaryDirectory(
            prefix="oo-dsh-", dir=settings.super_assistant_dsh_work_dir or None,
        )
        key = config.api_key.get_secret_value()
        home = directory.name
        launch = asyncio.create_task(asyncio.create_subprocess_exec(
            sys.executable, "-I", str(_WORKER),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
            limit=_MAX_FRAME_BYTES, cwd=home,
            env={"HOME": home, "TMPDIR": home, "PATH": os.defpath, "OO_DSH_MODEL_KEY": key},
        ))
        try:
            process = await asyncio.shield(launch)
        except asyncio.CancelledError:
            try:
                process = await launch
            except Exception:
                directory.cleanup()
            else:
                await _DshProcess(process, directory, ()).stop()
            raise
        except Exception:
            directory.cleanup()
            raise
        handle = _DshProcess(process, directory, (request.run_token, key))
        try:
            assert process.stdin is not None
            payload = {
                "run_id": request.run_id, "goal": request.goal, "history": request.history,
                "model": config.model, "base_url": config.base_url,
                "mcp_url": f"{config.mcp_origin}/api/v2/formal/ontologies/{quote(request.ontology_id, safe='')}/mcp",
                "run_token": request.run_token,
            }
            process.stdin.write(json.dumps(payload, ensure_ascii=False).encode() + b"\n")
            await process.stdin.drain()
        except (Exception, asyncio.CancelledError):
            await handle.stop()
            raise
        return handle


class _DshProcess:
    def __init__(self, process: asyncio.subprocess.Process, directory, secrets: tuple[str, ...]) -> None:
        self._process = process
        self._directory = directory
        self._secrets = secrets
        self._stopped = False

    async def next_event(self) -> EngineEvent | None:
        assert self._process.stdout is not None
        if line := await self._process.stdout.readline():
            frame = json.loads(line)
            text = frame.get("text")
            if frame.get("type") != "result" or not isinstance(text, str):
                raise RuntimeError("invalid engine output")
            # Normalize the full reply before it can enter events or history.
            visible = strip_think_content(text)
            if "<think>" in visible:  # Discard an unfinished thought as well.
                visible = visible.partition("<think>")[0].rstrip()
            if any(secret in text or secret in visible for secret in self._secrets):
                raise RuntimeError("invalid engine output")
            return EngineEvent("result", visible)
        if await self._process.wait() != 0 or self._group_exists():
            raise RuntimeError("engine did not exit cleanly")
        self._stopped = True
        self._directory.cleanup()
        return None

    def _group_exists(self) -> bool:
        try:
            os.killpg(self._process.pid, 0)
        except ProcessLookupError:
            return False
        return True

    async def _await_exit(self, seconds: float) -> bool:
        bound = asyncio.get_running_loop().time() + seconds
        while self._process.returncode is None or self._group_exists():
            if asyncio.get_running_loop().time() >= bound:
                return False
            await asyncio.sleep(0.05)
        return True

    async def stop(self) -> bool:
        """Close the SDK first, then confirm only this subprocess group has exited."""
        if self._stopped:
            return True
        if self._process.stdin is not None:
            self._process.stdin.close()
        try:
            self._stopped = await self._await_exit(1)
            for sig, grace in ((signal.SIGTERM, 6), (signal.SIGKILL, 1)):
                if self._stopped:
                    break
                try:
                    os.killpg(self._process.pid, sig)
                except ProcessLookupError:
                    pass
                self._stopped = await self._await_exit(grace)
            return self._stopped
        finally:
            self._directory.cleanup()
