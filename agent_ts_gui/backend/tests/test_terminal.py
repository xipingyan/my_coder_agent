"""Tests for coder_agent.terminal (PTY manager and shell discovery)."""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path

from coder_agent.server import Server
from coder_agent.terminal import TerminalManager, list_shells


def test_list_shells() -> None:
    shells = list_shells()
    assert len(shells) >= 1
    ids = {s["id"] for s in shells}
    if os.name == "nt":
        assert "cmd" in ids
        assert "powershell" in ids or "pwsh" in ids
    else:
        assert "default" in ids


def test_terminal_manager_echo(tmp_path: Path) -> None:
    outputs: list[str] = []
    exits: list[tuple[str, int | None]] = []
    got_marker = threading.Event()
    got_exit = threading.Event()

    def on_out(tid: str, data: str) -> None:
        outputs.append(data)
        if "TERM_TEST_OK" in "".join(outputs):
            got_marker.set()

    def on_exit(tid: str, code: int | None) -> None:
        exits.append((tid, code))
        got_exit.set()

    mgr = TerminalManager(on_out, on_exit)
    shell_id = "cmd" if os.name == "nt" else "default"
    info = mgr.open(shell_id=shell_id, cwd=str(tmp_path), cols=80, rows=24)
    tid = info["term_id"]
    try:
        assert len(mgr.list_active()) == 1
        mgr.resize(tid, 100, 30)
        newline = "\r\n" if os.name == "nt" else "\n"
        mgr.write(tid, f"echo TERM_TEST_OK{newline}")
        assert got_marker.wait(timeout=10.0), f"missing marker in output: {''.join(outputs)!r}"
    finally:
        mgr.close(tid)
        got_exit.wait(timeout=5.0)
        assert mgr.list_active() == []


def test_server_term_rpcs(tmp_path: Path) -> None:
    srv = Server(tmp_path)
    try:
        shells = srv.term_shells({})["shells"]
        assert len(shells) >= 1
        shell_id = "cmd" if os.name == "nt" else "default"
        opened = srv.term_open({"shell_id": shell_id, "cols": 80, "rows": 24})
        tid = opened["term_id"]
        assert any(t["term_id"] == tid for t in srv.term_list({})["terminals"])
        srv.term_resize({"term_id": tid, "cols": 90, "rows": 28})
        srv.term_input({"term_id": tid, "data": "echo hi\r\n" if os.name == "nt" else "echo hi\n"})
        time.sleep(0.2)
        srv.term_close({"term_id": tid})
        assert not any(t["term_id"] == tid for t in srv.term_list({})["terminals"])
    finally:
        srv.terminals.close_all()
