"""Tool abstraction, sandboxed context and registry."""

from __future__ import annotations

import fnmatch
import json
import os
import re
import stat
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional, Protocol

from ..util import truncate_middle

# Windows reserved device names (NUL, CON, COM1, ...): pseudo-files, meaningless to read.
# On POSIX these are ordinary file names, so the check only runs on Windows.
_WIN_RESERVED = re.compile(r"^(CON|PRN|AUX|NUL|COM\d+|LPT\d+)$", re.IGNORECASE)
# Module-level so tests can patch it (patching os.name itself would break pathlib,
# which picks its Path flavour from os.name at call time).
_IS_WIN = os.name == "nt"


class ToolError(Exception):
    """Expected failure; the message is returned to the model."""


class SnapshotRecorder(Protocol):
    def record(self, path: Path) -> None: ...


@dataclass
class ToolContext:
    root: Path
    cancel: threading.Event = field(default_factory=threading.Event)
    emit: Callable[[str, dict], None] = lambda kind, data: None
    snapshots: Optional[SnapshotRecorder] = None
    agent_id: str = "main"
    max_output_chars: int = 12000
    read_deny: list[str] = field(default_factory=list)  # globs of paths reads may never open (credentials, /proc memory, devices)
    extra_roots: list[Path] = field(default_factory=list)  # trusted dirs outside the root (read + write), from the approval policy

    def __post_init__(self) -> None:
        self.root = Path(self.root).resolve()

    @staticmethod
    def _read_denied(raw: Path, real: Path, patterns: list[str]) -> Optional[str]:
        """Which read-deny glob blocks ``raw``/``real`` (None: it may be read). Both forms are
        checked: ``real`` has symlinks resolved, ``raw`` keeps them - a home directory that is
        itself a symlink would otherwise defeat ``~/.ssh``-style patterns."""
        home = Path.home().as_posix()
        names: list[str] = []
        for c in (real, raw):
            s = c.as_posix()
            names.append(s)
            if s.startswith(home + "/"):
                names.append("~/" + s[len(home) + 1 :])
        names.append(real.name)
        for g in patterns:
            if any(fnmatch.fnmatch(n, g) for n in names):
                return g
            base = g.rstrip("/")
            if base.endswith("/*"):
                base = base[:-2]
            elif base.endswith("/**"):
                base = base[:-3]
            # a pattern naming a directory denies that directory and everything under it
            if base and any(n == base or n.startswith(base + "/") for n in names):
                return g
        return None

    def resolve_readonly(self, p: str) -> Path:
        """Resolve a READ path. Reads are unrestricted - any location on disk may be read
        without asking (reading changes nothing) - except the deny list (credentials,
        process memory, devices) and special files (a FIFO would block, devices are
        meaningless). Writes still go through ``resolve`` and stay path-restricted."""
        path = Path(p).expanduser()
        # Windows named pipes (\\.\pipe\...): a read would block forever. Checked before
        # resolution because resolve() collapses the "//./" prefix of the posix form.
        if _IS_WIN:
            s = path.as_posix().lower()
            # pathlib strips the "." component, so \\.\pipe\... may arrive as //pipe/...
            if s.startswith("//./pipe/") or s.startswith("//pipe/") or s.startswith("//??/pipe/"):
                raise ToolError(f"'{p}' is a Windows named pipe; it cannot be read as a file")
        if not path.is_absolute():
            path = self.root / path
        raw = Path(os.path.abspath(path))  # symlinks kept
        real = path.resolve()  # symlinks resolved
        g = self._read_denied(raw, real, self.read_deny)
        if g:
            raise ToolError(f"reading '{real}' is not allowed (matches read-deny pattern '{g}')")
        if _IS_WIN and _WIN_RESERVED.match(real.name):
            raise ToolError(f"'{real}' is a Windows reserved device name; it cannot be read as a file")
        try:
            mode = real.lstat().st_mode
        except OSError:
            return real  # does not exist: let the tool report that
        for flag, what in (
            (stat.S_ISFIFO, "fifo"),
            (stat.S_ISCHR, "character device"),
            (stat.S_ISBLK, "block device"),
            (stat.S_ISSOCK, "socket"),
        ):
            if flag(mode):
                raise ToolError(f"'{real}' is a {what}; it cannot be read as a file")
        return real

    def resolve(self, p: str) -> Path:
        """Resolve ``p`` (relative to root or absolute) and refuse to leave the root / trusted dirs."""
        path = Path(p).expanduser()
        if not path.is_absolute():
            path = self.root / path
        path = path.resolve()
        for r in (self.root, *self.extra_roots):
            if path == r or r in path.parents:
                return path
        raise ToolError(f"path '{p}' is outside the project root {self.root} and the trusted paths")

    def rel(self, path: Path) -> str:
        try:
            return path.resolve().relative_to(self.root).as_posix()
        except ValueError:
            return str(path)


@dataclass
class Tool:
    name: str
    description: str
    parameters: dict  # JSON schema
    func: Callable[[ToolContext, dict], str]
    kind: str = "read"  # read | write | exec
    preview: Optional[Callable[[ToolContext, dict], str]] = None  # diff / detail for approval
    command_of: Optional[Callable[[dict], str]] = None  # exec tools: the command line the approval policy judges

    def schema(self) -> dict:
        return {
            "type": "function",
            "function": {"name": self.name, "description": self.description, "parameters": self.parameters},
        }


def _coerce(value: Any, spec: dict) -> Any:
    t = spec.get("type")
    try:
        if t == "integer" and not isinstance(value, bool):
            return int(value)
        if t == "number":
            return float(value)
        if t == "boolean" and isinstance(value, str):
            return value.strip().lower() in ("1", "true", "yes")
    except (TypeError, ValueError):
        raise ToolError(f"parameter must be of type {t}, got {value!r}")
    return value


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, Tool] = {}

    def register(self, tool: Tool) -> None:
        self._tools[tool.name] = tool

    def get(self, name: str) -> Optional[Tool]:
        return self._tools.get(name)

    def names(self) -> list[str]:
        return list(self._tools)

    def schemas(self, names: Optional[list[str]] = None) -> list[dict]:
        return [t.schema() for n, t in self._tools.items() if names is None or n in names]

    def subset(self, names: list[str]) -> "ToolRegistry":
        sub = ToolRegistry()
        for n in names:
            if n in self._tools:
                sub.register(self._tools[n])
        return sub

    def normalize_args(self, tool: Tool, args: dict) -> dict:
        props = tool.parameters.get("properties", {})
        missing = [r for r in tool.parameters.get("required", []) if r not in args]
        if missing:
            raise ToolError(
                f"missing required parameter(s): {', '.join(missing)}. "
                f"Expected parameters: {json.dumps(props, ensure_ascii=False)}"
            )
        return {k: _coerce(v, props.get(k, {})) for k, v in args.items() if k in props}

    def execute(self, name: str, args: dict, ctx: ToolContext) -> tuple[bool, str]:
        """Run a tool. Returns ``(ok, text)``; never raises for tool-level errors."""
        tool = self._tools.get(name)
        if tool is None:
            return False, f"ERROR: unknown tool '{name}'. Available: {', '.join(self._tools)}"
        try:
            clean = self.normalize_args(tool, args)
            out = tool.func(ctx, clean)
            return True, truncate_middle(out, ctx.max_output_chars)
        except ToolError as e:
            return False, f"ERROR: {e}"
        except Exception as e:  # noqa: BLE001 - report anything to the model
            return False, f"ERROR: {type(e).__name__}: {e}"
