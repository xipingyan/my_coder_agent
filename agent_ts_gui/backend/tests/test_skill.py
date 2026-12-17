"""Tests for the user-pinned skill feature: the skill_index RPC, skill injection
into the system prompt on submit, and the skill recorded on the turn.

Same harness as test_server.py: a real server subprocess with a scripted
FakeProvider, talked to over a real WebSocket connection.
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
import websockets

HERE = Path(__file__).parent
BACKEND = HERE.parent

SKILL_BODY = "PINNED_SKILL_MARKER do exactly this and nothing else"


@pytest.fixture
def server_process(tmp_path, monkeypatch):
    """Server with a fake provider and a project skill (plus one user skill)."""
    home = tmp_path / "home"
    project = tmp_path / "proj"
    project.mkdir()
    (project / ".github" / "skills" / "myproj-skill").mkdir(parents=True)
    (project / ".github" / "skills" / "myproj-skill" / "SKILL.md").write_text(
        f"---\nname: myproj-skill\ndescription: a project skill\n---\n{SKILL_BODY}\n",
        encoding="utf-8",
    )
    (home / "skills" / "userskill").mkdir(parents=True)
    (home / "skills" / "userskill" / "SKILL.md").write_text(
        "---\nname: userskill\ndescription: a user skill\n---\nuser body\n",
        encoding="utf-8",
    )

    env = dict(os.environ, CODER_AGENT_HOME=str(home))
    code = (
        "import asyncio, json, sys\n"
        "from coder_agent.llm import LLMProvider\n"
        "from coder_agent.server import Server, handler, run\n"
        "import websockets\n"
        "class Fake(LLMProvider):\n"
        "    def __init__(self):\n"
        "        self.script = []\n"
        "    def stream_chat(self, messages, tools=None, cancel=None, thinking=None, max_tokens=None):\n"
        "        from coder_agent.llm import LLMChunk, Usage\n"
        "        # echo the system prompt as the reply so the test can assert on it\n"
        "        system = next((m['content'] for m in messages if m['role'] == 'system'), '')\n"
        "        yield LLMChunk('content', system)\n"
        "        yield LLMChunk('usage', usage=Usage(100, 10, 110))\n"
        "        yield LLMChunk('done', finish_reason='stop')\n"
        "    def list_models(self):\n"
        "        return ['fake']\n"
        "async def main():\n"
        f"    server = Server(r'{project}', Fake)\n"
        "    srv = await websockets.serve(lambda ws, *a: handler(ws, server), '127.0.0.1', 0)\n"
        "    print('WS_URL=ws://127.0.0.1:' + str(srv.sockets[0].getsockname()[1]), flush=True)\n"
        "    await asyncio.Future()\n"
        "asyncio.run(main())\n"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", code],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, cwd=str(BACKEND),
    )
    line = proc.stdout.readline().strip()
    assert line.startswith("WS_URL="), f"server failed to start: {line}\n{proc.stderr.read()}"
    url = line.split("=", 1)[1]
    yield url, project, home
    proc.terminate()
    proc.wait(timeout=10)


class Client:
    def __init__(self, ws):
        self.ws = ws
        self.next_id = 0
        self.events: list[dict] = []

    async def call(self, method: str, **params) -> dict:
        self.next_id += 1
        await self.ws.send(json.dumps({"id": self.next_id, "method": method, "params": params}))
        while True:
            msg = json.loads(await self.ws.recv())
            if "event" in msg:
                self.events.append(msg)
                continue
            assert msg.get("id") == self.next_id, msg
            if "error" in msg:
                raise AssertionError(f"{method} failed: {msg['error']}")
            return msg["result"]

    async def wait_event(self, kind: str, timeout: float = 15.0) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            for i, ev in enumerate(self.events):
                if ev["event"] == kind:
                    return self.events.pop(i)
            try:
                while True:
                    msg = json.loads(await asyncio.wait_for(self.ws.recv(), timeout=0.2))
                    if "event" in msg:
                        self.events.append(msg)
            except (asyncio.TimeoutError, TimeoutError):
                pass
        raise AssertionError(f"event {kind!r} not received; got {[e['event'] for e in self.events]}")


def test_skill_index_lists_all_layers(server_process):
    url, project, home = server_process

    async def scenario():
        async with websockets.connect(url) as ws:
            c = Client(ws)
            await c.call("open_project", root=str(project))
            r = await c.call("skill_index")
            by_name = {s["name"]: s for s in r["skills"]}
            assert "myproj-skill" in by_name and by_name["myproj-skill"]["source"] == "project"
            assert "userskill" in by_name and by_name["userskill"]["source"] == "user"
            # builtin skills ship with the package
            assert "debug-cpp" in by_name and by_name["debug-cpp"]["source"] == "builtin"

    asyncio.run(scenario())


def test_submit_with_skill_injects_into_system_prompt(server_process):
    url, project, home = server_process

    async def scenario():
        async with websockets.connect(url) as ws:
            c = Client(ws)
            await c.call("open_project", root=str(project))
            await c.call("submit", prompt="go", skill="myproj-skill")
            ev = await c.wait_event("turn_started")
            assert ev["data"].get("skill") == "myproj-skill"
            fin = await c.wait_event("turn_finished")
            assert fin["data"]["status"] == "done", fin
            turns = (await c.call("session_turns"))["turns"]
            assert turns[-1]["skill"] == "myproj-skill"
            detail = (await c.call("session_detail"))["turns"]
            # regression: the user message must be stored in turn.messages (not
            # shifted into the skill field by a positional Turn(...) construction)
            assert detail[-1]["messages"][0]["role"] == "user"
            reply = next(m["content"] for m in detail[-1]["messages"] if m["role"] == "assistant")
            assert SKILL_BODY in reply, "pinned skill body missing from the system prompt"
            assert "Pinned skill: myproj-skill" in reply

    asyncio.run(scenario())


def test_submit_with_unknown_skill_fails(server_process):
    url, project, home = server_process

    async def scenario():
        async with websockets.connect(url) as ws:
            c = Client(ws)
            await c.call("open_project", root=str(project))
            with pytest.raises(AssertionError, match="unknown skill"):
                await c.call("submit", prompt="go", skill="nope-skill")

    asyncio.run(scenario())
