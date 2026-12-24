"""Shell command tool with timeout, cancellation and streamed output."""

from __future__ import annotations

import os
import queue
import signal
import subprocess
import sys
import threading
import time

from ..util import truncate_middle
from .base import Tool, ToolContext, ToolError

DEFAULT_TIMEOUT = 120
MAX_TIMEOUT = 3600
KEEP_CHARS = 10000


def _kill(proc: subprocess.Popen) -> None:
    # On Unix the child was started in its own session (start_new_session), so
    # the whole process group (the shell + its children) is signalled. On
    # Windows there is no process group: kill the process tree via taskkill.
    if sys.platform == "win32":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except OSError:
            pass
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            pass
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def run_command(ctx: ToolContext, a: dict) -> str:
    cmd = a["command"].strip()
    if not cmd:
        raise ToolError("empty command")
    timeout = max(1, min(int(a.get("timeout", DEFAULT_TIMEOUT)), MAX_TIMEOUT))
    cwd = ctx.resolve(a.get("cwd", "."))
    if not cwd.is_dir():
        raise ToolError(f"cwd is not a directory: {a.get('cwd')}")

    env = dict(os.environ, TERM="dumb", NO_COLOR="1", PAGER="cat", GIT_PAGER="cat")
    if sys.platform == "win32":
        # CREATE_NEW_PROCESS_GROUP: the child gets its own process group so it
        # can be killed as a tree (taskkill /T) and does not receive the
        # console's Ctrl-C; start_new_session is not available on Windows.
        proc = subprocess.Popen(
            cmd, shell=True, cwd=cwd, env=env,
            stdin=subprocess.DEVNULL,  # never wait for interactive input
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, errors="replace", bufsize=1,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
        )
    else:
        proc = subprocess.Popen(
            cmd,
            shell=True,
            executable="/bin/bash" if os.path.exists("/bin/bash") else None,
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,  # never wait for interactive input
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
            bufsize=1,
            start_new_session=True,
        )
    q: "queue.Queue[str | None]" = queue.Queue()

    def reader() -> None:
        assert proc.stdout
        for line in proc.stdout:
            q.put(line)
        q.put(None)

    threading.Thread(target=reader, daemon=True).start()

    chunks: list[str] = []
    deadline = time.monotonic() + timeout
    status = ""
    done = False
    # command_output is coalesced: a build emits thousands of lines, and one
    # event per line floods the WebSocket / IPC / renderer and freezes the GUI
    # (terminal included). Lines are batched into ~100ms chunks instead; the
    # text content and the event order are unchanged.
    buf: list[str] = []
    last_emit = time.monotonic()

    def flush_buf() -> None:
        nonlocal last_emit
        if buf:
            ctx.emit("command_output", {"text": "".join(buf)})
            buf.clear()
            last_emit = time.monotonic()

    while not done:
        if ctx.cancel.is_set():
            _kill(proc)
            status = "cancelled by user"
            break
        if time.monotonic() > deadline:
            _kill(proc)
            status = f"timed out after {timeout}s and was killed"
            break
        try:
            line = q.get(timeout=0.2)
        except queue.Empty:
            # output paused (e.g. a long compile step): still flush the batch
            flush_buf()
            continue
        if line is None:
            done = True
        else:
            chunks.append(line)
            buf.append(line)
            if len(buf) >= 200 or time.monotonic() - last_emit >= 0.1:
                flush_buf()
    flush_buf()  # also keeps ordering: the batch lands before tool_result
    # drain whatever is left after kill
    while True:
        try:
            line = q.get_nowait()
        except queue.Empty:
            break
        if line is not None:
            chunks.append(line)

    try:
        code = proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        _kill(proc)
        code = -9
    out = truncate_middle("".join(chunks), KEEP_CHARS * 2)
    head = f"exit code: {code}" + (f" ({status})" if status else "")
    return f"{head}\n{out}".rstrip()


def shell_tools() -> list[Tool]:
    return [
        Tool(
            "run_command",
            "Run a shell command (bash) in the project. Non-interactive: stdin is closed. "
            "Use for building (cmake), tests, git status etc. Output is truncated if very long.",
            {
                "type": "object",
                "properties": {
                    "command": {"type": "string"},
                    "cwd": {"type": "string", "description": "working directory relative to project root"},
                    "timeout": {"type": "integer", "description": f"seconds, default {DEFAULT_TIMEOUT}"},
                },
                "required": ["command"],
            },
            run_command,
            kind="exec",
            preview=lambda ctx, a: f"$ {a['command']}\n(cwd: {a.get('cwd', '.')})",
        )
    ]
