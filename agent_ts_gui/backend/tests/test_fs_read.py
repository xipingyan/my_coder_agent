"""Reads are unrestricted: any path on disk may be read without asking, except the
read-deny list (credentials, process memory, devices) and special files (FIFOs etc.).
Writes stay path-restricted."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from coder_agent.approval import DEFAULT_READ_DENY, ApprovalPolicy
from coder_agent.tools import base, fs
from coder_agent.tools.base import ToolContext, ToolError


def _ctx(tmp_path: Path, read_deny=None) -> ToolContext:
    root = tmp_path / "proj"
    root.mkdir(parents=True, exist_ok=True)
    return ToolContext(root=root, read_deny=list(DEFAULT_READ_DENY if read_deny is None else read_deny))


# ---------------------------------------------------------------- reads anywhere
def test_read_file_outside_root_is_allowed(tmp_path):
    outside = tmp_path / "state" / "launch"
    outside.mkdir(parents=True)
    log = outside / "engine.log"
    log.write_text("line one\nline two\n")
    ctx = _ctx(tmp_path)
    out = fs.read_file(ctx, {"path": str(log)})
    assert "line one" in out and "line two" in out


def test_list_dir_grep_find_outside_root(tmp_path):
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    (outside / "a.txt").write_text("needle here\n")
    ctx = _ctx(tmp_path)
    assert "a.txt" in fs.list_dir(ctx, {"path": str(outside)})
    assert "needle" in fs.grep_search(ctx, {"pattern": "needle", "path": str(outside)})
    assert "a.txt" in fs.find_files(ctx, {"pattern": "*.txt", "path": str(outside)})


def test_read_relative_path_still_rooted(tmp_path):
    ctx = _ctx(tmp_path)
    (tmp_path / "proj" / "in.txt").write_text("inside\n")
    assert "inside" in fs.read_file(ctx, {"path": "in.txt"})


# ---------------------------------------------------------------- deny list
def test_deny_by_basename_glob(tmp_path):
    outside = tmp_path / "certs"
    outside.mkdir()
    (outside / "server.pem").write_text("KEY\n")
    (outside / "server.crt").write_text("CERT\n")
    ctx = _ctx(tmp_path)
    with pytest.raises(ToolError, match="not allowed"):
        fs.read_file(ctx, {"path": str(outside / "server.pem")})
    assert "CERT" in fs.read_file(ctx, {"path": str(outside / "server.crt")})


def test_deny_env_files(tmp_path):
    ctx = _ctx(tmp_path)
    (tmp_path / "proj" / ".env").write_text("SECRET=1\n")
    with pytest.raises(ToolError, match="not allowed"):
        fs.read_file(ctx, {"path": ".env"})


def test_deny_directory_pattern_covers_children(tmp_path):
    secrets = tmp_path / "secrets"
    secrets.mkdir()
    (secrets / "token").write_text("t\n")
    ctx = _ctx(tmp_path, read_deny=[str(secrets), str(secrets) + "/*"])
    with pytest.raises(ToolError, match="not allowed"):
        fs.read_file(ctx, {"path": str(secrets / "token")})
    with pytest.raises(ToolError, match="not allowed"):
        fs.list_dir(ctx, {"path": str(secrets)})


def test_deny_under_symlinked_home(tmp_path, monkeypatch):
    """A home that is a symlink: resolve() rewrites it away, so the ~/-form patterns are
    matched against the un-resolved path too."""
    real_home = tmp_path / "realhome"
    (real_home / ".ssh").mkdir(parents=True)
    (real_home / ".ssh" / "id_rsa").write_text("KEY\n")
    link = tmp_path / "home"
    link.symlink_to(real_home)
    monkeypatch.setenv("HOME", str(link))
    ctx = _ctx(tmp_path)
    with pytest.raises(ToolError, match="not allowed"):
        ctx.resolve_readonly(str(link / ".ssh" / "id_rsa"))


def test_deny_credential_files_cross_platform(tmp_path):
    """Browser password stores, token files and ~/.docker are denied on every platform
    (matched by basename, so Windows paths like %APPDATA%\\...\\logins.json are covered)."""
    ctx = _ctx(tmp_path)
    outside = tmp_path / "appdata"
    outside.mkdir()
    for name in ("logins.json", "key4.db", "Login Data", ".npmrc", ".pypirc", "pgpass.conf"):
        f = outside / name
        f.write_text("secret\n")
        with pytest.raises(ToolError, match="not allowed"):
            ctx.resolve_readonly(str(f))


def test_deny_windows_named_pipe(tmp_path, monkeypatch):
    """\\.\pipe\... (posix form //./pipe/...) would block forever on read."""
    ctx = _ctx(tmp_path)
    monkeypatch.setattr(base, "_IS_WIN", True)
    with pytest.raises(ToolError, match="named pipe"):
        ctx.resolve_readonly("//./pipe/myservice")


def test_windows_reserved_names(tmp_path, monkeypatch):
    """NUL/CON/COM1... are pseudo-files on Windows but ordinary names on POSIX."""
    nul = tmp_path / "NUL"
    nul.write_text("x\n")
    ctx = _ctx(tmp_path)
    monkeypatch.setattr(base, "_IS_WIN", True)
    with pytest.raises(ToolError, match="reserved device name"):
        ctx.resolve_readonly(str(nul))
    monkeypatch.undo()
    assert ctx.resolve_readonly(str(nul)) == nul  # POSIX: a plain file named NUL


def test_default_deny_covers_dev_and_proc(tmp_path):
    ctx = _ctx(tmp_path)
    with pytest.raises(ToolError, match="not allowed"):
        ctx.resolve_readonly("/dev/null")
    with pytest.raises(ToolError, match="not allowed"):
        ctx.resolve_readonly(f"/proc/{os.getpid()}/environ")


def test_custom_read_deny_replaces_default(tmp_path):
    """With no deny list the '/dev/*' rule is gone; /dev/null now reaches the special-file
    check instead (still refused, but as a device, not as a denied path)."""
    ctx = _ctx(tmp_path, read_deny=[])
    with pytest.raises(ToolError, match="character device"):
        ctx.resolve_readonly("/dev/null")


# ---------------------------------------------------------------- special files
def test_fifo_is_rejected(tmp_path):
    fifo = tmp_path / "pipe"
    os.mkfifo(fifo)
    ctx = _ctx(tmp_path)
    with pytest.raises(ToolError, match="fifo"):
        ctx.resolve_readonly(str(fifo))


def test_missing_file_passes_resolve(tmp_path):
    ctx = _ctx(tmp_path)
    p = ctx.resolve_readonly(str(tmp_path / "nope.txt"))
    assert p.name == "nope.txt"
    with pytest.raises(ToolError, match="not found"):
        fs.read_file(ctx, {"path": str(p)})


# ---------------------------------------------------------------- size guard
def test_size_guard(tmp_path, monkeypatch):
    big = tmp_path / "big.txt"
    big.write_text("x" * 100)
    monkeypatch.setattr(fs, "MAX_READ_BYTES", 10)
    ctx = _ctx(tmp_path)
    with pytest.raises(ToolError, match="tail/head"):
        fs.read_file(ctx, {"path": str(big)})


# ---------------------------------------------------------------- writes unchanged
def test_write_outside_root_still_restricted(tmp_path):
    ctx = _ctx(tmp_path)
    with pytest.raises(ToolError, match="outside the project root"):
        ctx.resolve(str(tmp_path / "elsewhere" / "x.txt"))


# ---------------------------------------------------------------- policy wiring
def test_policy_read_deny_patterns_default_and_override(tmp_path):
    p = ApprovalPolicy({}, root=tmp_path)
    assert p.read_deny_patterns() == DEFAULT_READ_DENY
    p2 = ApprovalPolicy({"paths": {"read_deny": ["~/work/*"]}}, root=tmp_path)
    assert p2.read_deny_patterns() == ["~/work/*"]
