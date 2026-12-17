"""Cross-platform PTY terminal manager for the WebSocket server.

Supports Windows (PowerShell / Git Bash / CMD via pywinpty ConPTY) and
POSIX/Linux (default $SHELL / bash / sh via stdlib pty).
"""

from __future__ import annotations

import codecs
import os
import shutil
import signal
import struct
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable, Optional


def _find_git_bash() -> Optional[str]:
    candidates: list[Path] = []
    for env_var in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA"):
        base = os.environ.get(env_var)
        if base:
            if env_var == "LOCALAPPDATA":
                candidates.append(Path(base) / "Programs" / "Git" / "bin" / "bash.exe")
            else:
                candidates.append(Path(base) / "Git" / "bin" / "bash.exe")
    git_exe = shutil.which("git")
    if git_exe:
        git_root = Path(git_exe).resolve().parent.parent
        candidates.append(git_root / "bin" / "bash.exe")
        candidates.append(git_root / "usr" / "bin" / "bash.exe")
    for p in candidates:
        if p.is_file():
            return str(p)
    return None


def list_shells() -> list[dict[str, Any]]:
    """Return available interactive shells on the current OS."""
    shells: list[dict[str, Any]] = []
    if os.name == "nt":
        pwsh = shutil.which("pwsh")
        if pwsh:
            shells.append({"id": "pwsh", "label": "PowerShell 7", "cmd": pwsh, "args": []})
        ps = shutil.which("powershell")
        if not ps:
            sys_root = os.environ.get("SystemRoot", r"C:\Windows")
            cand = Path(sys_root) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
            if cand.is_file():
                ps = str(cand)
        if ps:
            shells.append({"id": "powershell", "label": "PowerShell", "cmd": ps, "args": []})
        git_bash = _find_git_bash()
        if git_bash:
            shells.append({"id": "git-bash", "label": "Git Bash", "cmd": git_bash, "args": ["--login", "-i"]})
        comspec = os.environ.get("COMSPEC") or shutil.which("cmd.exe") or "cmd.exe"
        shells.append({"id": "cmd", "label": "CMD", "cmd": comspec, "args": []})
    else:
        env_shell = os.environ.get("SHELL")
        if env_shell and Path(env_shell).is_file() and os.access(env_shell, os.X_OK):
            cmd = env_shell
        else:
            cmd = shutil.which("bash") or "/bin/sh"
        shells.append({"id": "default", "label": "Terminal", "cmd": cmd, "args": []})
    return shells


class _BasePtySession:
    def __init__(
        self,
        term_id: str,
        shell: dict[str, Any],
        cwd: str,
        on_output: Callable[[str, str], None],
        on_exit: Callable[[str, Optional[int]], None],
    ) -> None:
        self.term_id = term_id
        self.shell = shell
        self.cwd = cwd
        self._on_output = on_output
        self._on_exit = on_exit
        self._closed = False
        self._lock = threading.Lock()

    def write(self, data: str) -> None:
        raise NotImplementedError

    def resize(self, cols: int, rows: int) -> None:
        raise NotImplementedError

    def close(self) -> None:
        raise NotImplementedError


class _WinPtySession(_BasePtySession):
    def __init__(
        self,
        term_id: str,
        shell: dict[str, Any],
        cwd: str,
        cols: int,
        rows: int,
        on_output: Callable[[str, str], None],
        on_exit: Callable[[str, Optional[int]], None],
    ) -> None:
        super().__init__(term_id, shell, cwd, on_output, on_exit)
        from winpty import PtyProcess  # type: ignore[import-untyped]

        env = os.environ.copy()
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")
        argv = [shell["cmd"], *shell.get("args", [])]
        self._proc = PtyProcess.spawn(
            argv,
            cwd=cwd,
            env=env,
            dimensions=(max(2, rows), max(2, cols)),
        )
        threading.Thread(target=self._read_loop, daemon=True).start()

    def _read_loop(self) -> None:
        code: Optional[int] = None
        try:
            while not self._closed:
                try:
                    data = self._proc.read(4096)
                except EOFError:
                    break
                except Exception:  # noqa: BLE001
                    break
                if not data:
                    if not self._proc.isalive():
                        break
                    continue
                self._on_output(self.term_id, data)
        finally:
            try:
                code = self._proc.exitstatus
            except Exception:  # noqa: BLE001
                code = None
            self._on_exit(self.term_id, code)

    def write(self, data: str) -> None:
        with self._lock:
            if not self._closed and self._proc.isalive():
                self._proc.write(data)

    def resize(self, cols: int, rows: int) -> None:
        with self._lock:
            if not self._closed and self._proc.isalive():
                try:
                    self._proc.setwinsize(max(2, rows), max(2, cols))
                except Exception:  # noqa: BLE001
                    pass

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            try:
                if self._proc.isalive():
                    self._proc.terminate(force=True)
            except Exception:  # noqa: BLE001
                pass
            try:
                self._proc.close()
            except Exception:  # noqa: BLE001
                pass


class _PosixPtySession(_BasePtySession):
    def __init__(
        self,
        term_id: str,
        shell: dict[str, Any],
        cwd: str,
        cols: int,
        rows: int,
        on_output: Callable[[str, str], None],
        on_exit: Callable[[str, Optional[int]], None],
    ) -> None:
        super().__init__(term_id, shell, cwd, on_output, on_exit)
        import fcntl
        import pty
        import termios

        master_fd, slave_fd = pty.openpty()
        winsize = struct.pack("HHHH", max(2, rows), max(2, cols), 0, 0)
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, winsize)

        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        argv = [shell["cmd"], *shell.get("args", [])]

        self._master_fd = master_fd
        try:
            self._proc = subprocess.Popen(
                argv,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                cwd=cwd,
                env=env,
                preexec_fn=os.setsid,
                close_fds=True,
            )
        finally:
            os.close(slave_fd)

        threading.Thread(target=self._read_loop, daemon=True).start()

    def _read_loop(self) -> None:
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        code: Optional[int] = None
        try:
            while not self._closed:
                try:
                    chunk = os.read(self._master_fd, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                text = decoder.decode(chunk, final=False)
                if text:
                    self._on_output(self.term_id, text)
            tail = decoder.decode(b"", final=True)
            if tail:
                self._on_output(self.term_id, tail)
        finally:
            try:
                code = self._proc.poll()
                if code is None:
                    code = self._proc.wait(timeout=1.0)
            except Exception:  # noqa: BLE001
                code = None
            try:
                os.close(self._master_fd)
            except OSError:
                pass
            self._on_exit(self.term_id, code)

    def write(self, data: str) -> None:
        with self._lock:
            if not self._closed:
                try:
                    os.write(self._master_fd, data.encode("utf-8"))
                except OSError:
                    pass

    def resize(self, cols: int, rows: int) -> None:
        import fcntl
        import termios

        with self._lock:
            if not self._closed:
                try:
                    winsize = struct.pack("HHHH", max(2, rows), max(2, cols), 0, 0)
                    fcntl.ioctl(self._master_fd, termios.TIOCSWINSZ, winsize)
                except OSError:
                    pass

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            try:
                pgid = os.getpgid(self._proc.pid)
                os.killpg(pgid, signal.SIGTERM)
            except OSError:
                try:
                    self._proc.terminate()
                except OSError:
                    pass
            try:
                os.close(self._master_fd)
            except OSError:
                pass


class TerminalManager:
    """Manages active PTY sessions for a Server instance."""

    def __init__(
        self,
        on_output: Callable[[str, str], None],
        on_exit: Callable[[str, Optional[int]], None],
    ) -> None:
        self._on_output = on_output
        self._on_exit_cb = on_exit
        self._sessions: dict[str, _BasePtySession] = {}
        self._counter = 0
        self._lock = threading.Lock()

    def _handle_exit(self, term_id: str, code: Optional[int]) -> None:
        with self._lock:
            self._sessions.pop(term_id, None)
        self._on_exit_cb(term_id, code)

    def open(
        self,
        shell_id: Optional[str] = None,
        cwd: Optional[str] = None,
        cols: int = 80,
        rows: int = 24,
    ) -> dict[str, Any]:
        shells = list_shells()
        if not shells:
            raise RuntimeError("no supported shell found")
        shell = next((s for s in shells if s["id"] == shell_id), shells[0])

        work_dir = Path(cwd or Path.home()).expanduser()
        if not work_dir.is_dir():
            work_dir = Path.home()
        work_dir_str = str(work_dir.resolve())

        with self._lock:
            self._counter += 1
            term_id = f"term-{self._counter}"

        cls = _WinPtySession if os.name == "nt" else _PosixPtySession
        sess = cls(
            term_id=term_id,
            shell=shell,
            cwd=work_dir_str,
            cols=cols,
            rows=rows,
            on_output=self._on_output,
            on_exit=self._handle_exit,
        )
        with self._lock:
            self._sessions[term_id] = sess

        return {
            "term_id": term_id,
            "shell": {"id": shell["id"], "label": shell["label"]},
            "cwd": work_dir_str,
        }

    def write(self, term_id: str, data: str) -> None:
        with self._lock:
            sess = self._sessions.get(term_id)
        if sess is None:
            raise RuntimeError(f"terminal not found: {term_id}")
        sess.write(data)

    def resize(self, term_id: str, cols: int, rows: int) -> None:
        with self._lock:
            sess = self._sessions.get(term_id)
        if sess is not None:
            sess.resize(cols, rows)

    def close(self, term_id: str) -> None:
        with self._lock:
            sess = self._sessions.pop(term_id, None)
        if sess is not None:
            sess.close()

    def close_all(self) -> None:
        with self._lock:
            items = list(self._sessions.values())
            self._sessions.clear()
        for sess in items:
            sess.close()

    def list_active(self) -> list[dict[str, Any]]:
        with self._lock:
            return [
                {
                    "term_id": tid,
                    "shell": {"id": s.shell["id"], "label": s.shell["label"]},
                    "cwd": s.cwd,
                }
                for tid, s in self._sessions.items()
            ]
