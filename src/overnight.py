#!/usr/bin/env python3
"""Continue exactly one verified Pi session with conservative, persisted checks."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime
from http.client import HTTPException
from urllib.parse import quote
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
PI_AGENT = Path(os.environ.get("PI_CODING_AGENT_DIR", ROOT / "pi-agent")).resolve()
STATE_DIR = ROOT / "state/overnight"
DEFAULT_HOURS = 10.0
DEFAULT_INTERVAL = 300
MAX_RETRIES = 2
STALL_SECONDS = 2700
SHUTDOWN_GRACE_SECONDS = 120
ACTIVE_PHASES = {"starting", "waiting_for_pi_web_session", "agent_running", "stopping_after_turn",
                 "pausing_after_turn", "idle", "retry_wait"}

# The research prompt already belongs to the selected conversation. Never inject a
# project-specific objective or submit the user's original prompt a second time.
OBJECTIVE = """Continue the existing research objective in this session within the original permissions, costs, frozen protocols and stop rules. Do not change other repositories.
Check the authorised checkpoint, saved outputs and any open plan before repeating work. Inspect jobs only by recorded PID or narrow name. Leave healthy jobs running. Recover partial results. Keep precision, use bounded pilots and preserve exit status through pipelines.
A continuation is a decision point, not a request for another extension. What observation could still change the answer, and at what cost? A surprising detour can take priority within scope if it changes a consequential inference. Test the strongest rival or a cheap counterexample. Disagree with advice when evidence warrants it. Keep a useful null. A broken instrument leaves the hypothesis open.
Before costly work or handover, check the closest precedent for originality and primary evidence for real-world assumptions where authorised. Separate correctness, applicability, explanation, importance and publication readiness. Reconstruct decisive claims from inputs independently of the producing code. Report the scope, command or receipt, remaining doubt and negative results in the existing checkpoint or session.
Answer the original brief before signalling on the last line. If verified complete, end with OVERNIGHT_COMPLETE alone. If the user permits early stopping and further work has negligible value, give the evidence, remaining uncertainty and what would reopen it, then OVERNIGHT_CONSOLIDATED: followed by the reason. If no useful authorised action is possible, end with OVERNIGHT_GLOBAL_BLOCKED: followed by the exact dependency. Otherwise state the next action without a signal."""
PIVOT = """The same outcome has recurred. Check whether the evidence or decision has changed. Reuse the result unless a new observation could change the answer. """
RECOVER = """The previous invocation failed or was cut short. Inspect partial outputs before retrying. Use a shorter step and preserve completed work. """


@dataclass(frozen=True)
class ResolvedSession:
    session_id: str
    session: Path
    project: Path
    repository: str

    def as_dict(self) -> dict:
        return {"session_id": self.session_id, "session": str(self.session),
                "project": str(self.project), "repository": self.repository}


def atomic_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".overnight-")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as out:
            json.dump(value, out, indent=2)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def read_header(path: Path) -> dict:
    try:
        with path.open("r", encoding="utf-8") as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if row.get("type") == "session":
                    return row
                raise ValueError(f"Session header is not the first entry: {path}")
    except (OSError, UnicodeError) as error:
        raise ValueError(f"Cannot read session {path}: {error}") from error
    raise ValueError(f"Session header missing: {path}")


def repository_identity(project: Path) -> str:
    """Deterministic identity; Git is used when available, never an LLM."""
    try:
        result = subprocess.run(["git", "-C", str(project), "rev-parse", "--show-toplevel"],
                                capture_output=True, text=True, timeout=3)
        if result.returncode == 0 and result.stdout.strip():
            return str(Path(result.stdout.strip()).resolve())
    except (OSError, subprocess.TimeoutExpired):
        pass
    return str(project)


def resolve_session(session_id: str | None = None, session: Path | None = None,
                    project: Path | None = None, agent_dir: Path = PI_AGENT) -> ResolvedSession:
    """The sole resolver. Filesystem identity + internal header must agree exactly."""
    if not session_id and not session:
        raise ValueError("Select a session explicitly with --session-id (or --session); no default is used")
    if session_id and (not isinstance(session_id, str) or "/" in session_id or session_id in {".", ".."}):
        raise ValueError("Invalid session ID")
    if session:
        requested = session.expanduser().resolve(strict=True)
        if not requested.is_file():
            raise ValueError(f"Session is not a file: {requested}")
        header = read_header(requested)
        header_id = header.get("id")
        if not isinstance(header_id, str) or not header_id:
            raise ValueError(f"Session ID missing from header: {requested}")
        if session_id and header_id != session_id:
            raise ValueError(f"Session ID mismatch: requested {session_id}, header says {header_id}")
        session_id = header_id
    assert session_id is not None
    matches = sorted(path.resolve() for path in (agent_dir / "sessions").glob(f"*/*_{session_id}.jsonl")
                     if path.is_file())
    if not matches:
        raise ValueError(f"Session not found: {session_id}; refusing to use another session")
    if len(matches) != 1:
        raise ValueError(f"Ambiguous session ID {session_id}: {len(matches)} files; refusing to continue")
    resolved_path = matches[0]
    if session and resolved_path != requested:
        raise ValueError(f"Requested session path does not match the unique indexed session: {resolved_path}")
    header = read_header(resolved_path)
    if header.get("id") != session_id:
        raise ValueError(f"Session filename/header ID mismatch: {resolved_path}")
    cwd = header.get("cwd")
    if not isinstance(cwd, str) or not cwd or not Path(cwd).is_absolute():
        raise ValueError(f"Session has no absolute working directory: {resolved_path}")
    canonical_project = Path(cwd).resolve(strict=True)
    if not canonical_project.is_dir():
        raise ValueError(f"Session working directory is not a directory: {canonical_project}")
    if project and canonical_project != project.expanduser().resolve(strict=True):
        raise ValueError(f"Project mismatch: session belongs to {canonical_project}, not {project.expanduser().resolve()}")
    expected_dir = "--" + str(canonical_project).strip("/").replace("/", "-") + "--"
    if resolved_path.parent.name != expected_dir:
        raise ValueError(f"Session storage/project mismatch: {resolved_path.parent.name} != {expected_dir}")
    return ResolvedSession(session_id, resolved_path, canonical_project, repository_identity(canonical_project))


def run_dir(session_id: str) -> Path:
    if not session_id or Path(session_id).name != session_id or session_id in {".", ".."}:
        raise ValueError("Invalid session ID")
    return STATE_DIR / "runs" / session_id


def session_entries(path: Path, offset: int = 0) -> list[dict]:
    if not path.is_file():
        return []
    with path.open("rb") as stream:
        stream.seek(offset)
        rows = []
        for line in stream:
            try:
                rows.append(json.loads(line))
            except (json.JSONDecodeError, UnicodeDecodeError):
                continue
    return rows


def active_branch(path: Path):
    """Walk from Pi's last leaf to the root, ignoring abandoned forks."""
    entries = {r["id"]: r for r in session_entries(path) if r.get("id") and r.get("type") != "session"}
    leaf = next(reversed(entries), None)
    while leaf in entries:
        row = entries.pop(leaf)
        leaf = row.get("parentId")
        yield row


def persistent_selected(resolved: ResolvedSession) -> bool:
    for row in active_branch(resolved.session):
        if row.get("type") == "custom" and row.get("customType") == "local-research-v1":
            data = row.get("data")
            if isinstance(data, dict) and data.get("cwd") == str(resolved.project) and "strategy" in data:
                return data["strategy"] == "persistent"
    return False


def message_text(message: dict) -> str:
    content = message.get("content", "")
    return content if isinstance(content, str) else "\n".join(
        c["text"] for c in content if c.get("type") == "text")


def brief_budget(path: Path, started: float, hours: float) -> tuple[float, int]:
    """Only shorten an operator budget. Read a narrow opening directive on the active branch."""
    deadline = started + hours * 3600
    edits = {}
    for row in active_branch(path):
        if row.get("type") == "context_edit":
            edits.setdefault(row.get("targetId"), row.get("replacement"))
        message = row.get("message", {})
        if message.get("role") != "user":
            continue
        visible = edits.get(row["id"], message)
        if not visible:
            continue
        text = message_text(visible)
        if "\nSupervisor deadline " in text and "OVERNIGHT_GLOBAL_BLOCKED:" in text:
            continue
        # Do not guess from allocation tables, tool output or generated summaries.
        opening = text[:1024].split("```", 1)[0]
        limit = re.search(r"(?im)^You have (?:up to )?([a-z]+|\d+(?:\.\d+)?) hours?(?: of elapsed time)?(?:\.|$)", opening)
        if limit:
            words = "zero one two three four five six seven eight nine ten eleven twelve".split()
            raw = limit[1].lower()
            if raw in words or re.fullmatch(r"\d+(?:\.\d+)?", raw):
                duration = positive_hours(words.index(raw) if raw in words else float(raw))
                sent = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))
                if sent.tzinfo is None:
                    raise ValueError("Brief timestamp lacks a time zone")
                deadline = min(deadline, min(started, sent.timestamp()) + duration * 3600)
                if deadline <= started:
                    raise ValueError("The elapsed time stated in the latest brief has expired")
        reserve = re.search(r"(?i)\bReserve the final (\d{1,5}) minutes?\b", opening)
        return deadline, int(reserve[1]) * 60 if reserve else 0
    return deadline, 0


def turn_activity(rows: list[dict]) -> dict:
    """Describe one Pi invocation, without copying content or grading its science."""
    messages = [r["message"] for r in rows if r.get("type") == "message"]
    tools = [m for m in messages if m.get("role") == "toolResult"]
    records = [r["data"]["record"]["action"] for r in rows
               if r.get("customType") == "local-research-v1" and r.get("data", {}).get("record", {}).get("action")]
    checks = [m for m in tools if m.get("toolName") == "research_check"]
    statuses = [(m.get("details") or {}).get("scientificCheck", {}).get("status") for m in checks]
    # A count of scoped calculations, never a verdict on the investigation.
    counts = {k: statuses.count(k) for k in ("verified", "partial", "contradicted", "unresolved")}
    counts["unavailable"] = len(checks) - sum(counts.values())
    return dict(**({"checks": counts} if checks else {}), tool_results=len(tools), tool_errors=sum(bool(m.get("isError")) for m in tools),
                compactions=sum(r.get("type") == "compaction" for r in rows),
                outcomes=sum(r in {"against", "supports", "inconclusive", "instrument"} for r in records),
                open_plan=bool(records and records[-1] == "plan"))


def compaction_events(path: Path, offset: int) -> dict | None:
    """Failed attempts never enter the session. Read only the new CLI trace once on exit."""
    counts = dict(attempts=0, saved=0, failed=0, aborted=0)
    try:
        with path.open("rb") as stream:
            stream.seek(offset)
            for line in stream:
                # Skip the much larger stream of tool and token updates.
                if b'"compaction_' not in line[:64] or not line.startswith(b"{"):
                    continue
                event = json.loads(line)
                if event.get("type") == "compaction_start":
                    counts["attempts"] += 1
                elif event.get("type") == "compaction_end":
                    if event.get("aborted"):
                        counts["aborted"] += 1
                    elif event.get("errorMessage"):
                        counts["failed"] += 1
                    elif event.get("result"):
                        counts["saved"] += 1
                    else:
                        return None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    return counts


def assistant_text(rows: list[dict]) -> list[str]:
    texts = []
    for row in rows:
        message = row.get("message", {})
        if message.get("role") != "assistant":
            continue
        text = "\n".join(item.get("text", "") for item in message.get("content", [])
                          if item.get("type") == "text").strip()
        if text:
            texts.append(text)
    return texts


def terminal_reason(rows: list[dict]) -> str | None:
    last = next((r["message"] for r in reversed(rows) if "message" in r), {})
    if last.get("role") == "toolResult" and last.get("isError") and any(
            "Research paused after three identical calls and results." in c.get("text", "")
            for c in last.get("content", [])):
        return "repetitive_research_calls"
    for row in reversed(rows):
        message = row.get("message", {})
        if message.get("role") != "assistant":
            continue
        reason = str(message.get("stopReason", "")).lower()
        error = str(message.get("errorMessage", "")).lower()
        if any(word in error for word in ("context length", "context window", "too many tokens")):
            return "context_exhausted"
        if reason == "length":
            return "output_limit"
        break
    return None


def final_signal(rows: list[dict], returncode: int) -> str | None:
    """Interpret only a successful final Pi response, never a quotation or tool turn."""
    message = next((r["message"] for r in reversed(rows) if "message" in r), {})
    if returncode or message.get("role") != "assistant" or message.get("stopReason") != "stop":
        return None
    if any(c.get("type") == "toolCall" for c in message.get("content", [])):
        return None
    text = "".join(c.get("text", "") for c in message.get("content", []) if c.get("type") == "text").rstrip()
    line = text.splitlines()[-1] if text else ""
    if line == "OVERNIGHT_COMPLETE":
        return "complete"
    prefix = "OVERNIGHT_CONSOLIDATED:"
    if line.startswith(prefix) and line[len(prefix):].strip() and "\n" in text and text[:-len(line)].strip():
        return "consolidated"
    prefix = "OVERNIGHT_GLOBAL_BLOCKED:"
    if line.startswith(prefix) and line[len(prefix):].strip():
        return "blocked"
    return None


def repeated_turns(texts: list[str], count: int = 3) -> bool:
    if len(texts) < count:
        return False
    return len(set(texts[-count:])) == 1


def evidence_key(rows: list[dict]) -> str | None:
    """Match repeated negative observations even if the agent rewrites its final prose."""
    observations = []
    for row in rows:
        if row.get("type") != "custom" or row.get("customType") != "local-research-v1":
            continue
        record = row.get("data", {}).get("record")
        if not record or record.get("action") == "plan":
            continue
        if record.get("action") not in ("instrument", "against", "inconclusive"):
            return None
        result = record.get("evidence", {}).get("sha256")
        if not result:
            return None
        # A single results file may contain several independent observations.
        observations.append((" ".join(record["question"].casefold().split()), record["action"],
                             result, record["evidence"].get("quote"), record.get("check", {}).get("sha256"),
                             record.get("check", {}).get("quote")))
    if observations:
        return hashlib.sha256(json.dumps(observations).encode()).hexdigest()
    return None


def track_evidence(state: dict, rows: list[dict]) -> int:
    key = evidence_key(rows)
    count = (state.get("same_evidence", 0) + 1 if state.get("last_evidence") == key else 1) if key else 0
    state.update(same_evidence=count, last_evidence=key)
    return count


def observation_key(rows: list[dict]) -> str | None:
    """Only compare read-only steps. Edits, shell jobs and unobserved work are ambiguous."""
    calls = {}
    seen = set()
    for row in rows:
        message = row.get("message", {})
        if message.get("role") == "assistant":
            for item in message.get("content", []):
                if item.get("type") == "toolCall" and item.get("id"):
                    calls[item["id"]] = item
        if message.get("role") != "toolResult":
            continue
        tool = message.get("toolName")
        call = calls.get(message.get("toolCallId"))
        if tool not in {"read", "grep", "find", "ls", "research_check"} or not call or call.get("name") != tool:
            return None
        receipt = (message.get("details") or {}).get("scientificCheck") or {}
        fields = [tool, call.get("arguments"), bool(message.get("isError")), message.get("content"),
                  receipt.get("input_sha256"), receipt.get("checker_sha256")]
        seen.add(hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest())
    return hashlib.sha256("".join(sorted(seen)).encode()).hexdigest() if seen else None


def update_pacing(pace: dict, rows: list[dict], seconds: float, interval: int, reserve: int) -> None:
    """A changed observation can justify earlier continuation. It never certifies progress."""
    key = observation_key(rows)
    recent = pace.get("recent", [])
    repeat = key is not None and key in recent
    fresh = key is not None and not repeat and not any(r.get("message", {}).get("isError") for r in rows)
    # Retain short cycles (A-B-A-B), even across interruption. Unknown activity resets the window.
    duration = max(1, seconds)
    estimate = math.ceil((duration + pace.get("estimate_seconds", duration)) / 2)
    pace.update(recent=(recent + [key])[-3:] if key else [],
                observation="repeated" if repeat else "changed" if fresh else "unknown",
                repeats=pace.get("repeats", 0) + 1 if repeat else 0,
                estimate_seconds=estimate,
                reserve_seconds=max(reserve, min(300, max(30, estimate))),
                pause_seconds=min(interval, max(5, min(30, estimate // 4))) if fresh else interval)


def process_rows() -> list[tuple[int, int, str]]:
    result = subprocess.run(["ps", "-axo", "pid=,ppid=,command="], capture_output=True,
                            text=True, timeout=8, check=True)
    rows = []
    for line in result.stdout.splitlines():
        fields = line.strip().split(None, 2)
        if len(fields) == 3:
            try:
                rows.append((int(fields[0]), int(fields[1]), fields[2]))
            except ValueError:
                pass
    return rows


def process_identity(pid: int) -> dict | None:
    try:
        result = subprocess.run(["ps", "-p", str(pid), "-o", "lstart=,command="],
                                capture_output=True, text=True, timeout=3)
        text = result.stdout.strip()
        if result.returncode or not text:
            return None
        return {"identity": text, "command": text}
    except (OSError, subprocess.TimeoutExpired):
        return None


def status_view(state: dict | None) -> dict:
    if not state:
        return {"active": False, "phase": "none"}
    view = dict(state)
    phase = view.get("phase")
    identity = process_identity(int(view.get("pid", -1))) if phase in ACTIVE_PHASES and not view.get("ended") else None
    command = identity.get("command", "") if identity else ""
    verified = bool(identity and view.get("process_identity") == identity.get("identity")
                    and "overnight.py" in command and "_run" in command
                    and str(view.get("session_id")) in command)
    view["active"] = verified
    if (verified or phase == "paused") and "deadline" in view:
        view["remaining_seconds"] = max(0, view["deadline"] - time.time())
    view["stale"] = phase in ACTIVE_PHASES and not verified
    if view["stale"]:
        view["effective_phase"] = "stale"
        view["agent_pid_exists"] = bool(view.get("agent_pid") and process_identity(view["agent_pid"]))
    else:
        view["effective_phase"] = phase
    return view


def descendants(pid: int, rows: list[tuple[int, int, str]]) -> list[tuple[int, str]]:
    parents = {pid}
    found: list[tuple[int, str]] = []
    while parents:
        children = {child for child, parent, _ in rows if parent in parents}
        if not children:
            break
        found.extend((child, command) for child, parent, command in rows if child in children)
        parents = children
    return found


def scientific_processes(rows: list[tuple[int, int, str]]) -> list[dict]:
    markers = ("scripts/transcribe.py", "scripts/evaluate.py", "scripts/translate.py",
               "scripts/train.py", "run_eval")
    return [{"pid": pid, "command": command} for pid, _parent, command in rows
            if any(marker in command for marker in markers)]


def activity_state(agent_alive: bool, child_processes: list[str], idle_seconds: float) -> str:
    if not agent_alive:
        return "idle"
    if child_processes:
        return "working"
    return "stalled" if idle_seconds >= STALL_SECONDS else "working"


def decision(*, now: float, deadline: float, stopped: bool, complete: bool,
             blocked: bool, retries: int, returncode: int | None = None) -> str:
    if stopped: return "stopped"
    if complete: return "complete"
    if blocked: return "blocked"
    if now >= deadline: return "runtime_limit"
    if returncode not in (None, 0): return "retry" if retries < MAX_RETRIES else "failed"
    return "continue"


def web_session_running(session_id: str) -> bool:
    try:
        with urlopen("http://127.0.0.1:30142/api/agent/running", timeout=3) as response:
            data = json.load(response)
        if not isinstance(data, dict) or "runningSessionIds" not in data:
            raise ValueError("Missing running session list")
        for key in ("runningSessionIds", "awaitingInputSessionIds", "subagentsActiveSessionIds"):
            ids = data.get(key, [])
            if not isinstance(ids, list) or not all(isinstance(item, str) for item in ids):
                raise ValueError(f"Invalid {key}")
            if session_id in ids:
                return True
        return False
    except (OSError, ValueError, HTTPException) as error:
        raise RuntimeError(f"Cannot verify interactive session ownership; refusing to launch: {error}") from error


def refresh_web_session(session_id: str) -> str:
    """Ask Pi Web to discard an idle runtime if the CLI advanced its file."""
    key = quote(session_id, safe="")
    base = "http://127.0.0.1:30142/api"
    try:
        # Avoid loading a long transcript when the Web runtime has already expired.
        with urlopen(f"{base}/agent/{key}?systemPrompt=0", timeout=3) as response:
            if not json.load(response).get("running"):
                return "no_cached_session"
        # The native session selector checks disk progress and skips busy agents.
        query = "force=1&tree=summary&deferThinking=1&deferMedia=1&tail=1"
        with urlopen(f"{base}/sessions/{key}?{query}", timeout=5) as response:
            snapshot = json.load(response)
        if snapshot.get("sessionId") != session_id:
            return "reopen_session"
        return "rebuilt" if snapshot.get("wrapperRebuilt") else "checked"
    except (OSError, ValueError, AttributeError, HTTPException):
        # A failed UI refresh must never trigger a second scientific run.
        return "reopen_session"


def service_ready() -> None:
    for url in ("http://127.0.0.1:30142/", "http://127.0.0.1:30143/status"):
        try:
            with urlopen(url, timeout=5) as response:
                if response.status != 200:
                    raise RuntimeError(f"Local Pi service unavailable: {url}")
        except OSError as error:
            raise RuntimeError(f"Local Pi service unavailable: {url}: {error}") from error


def positive_hours(value: float) -> float:
    hours = float(value)
    if not math.isfinite(hours) or hours <= 0:
        raise ValueError("Duration must be a positive finite number of hours")
    return hours


def prefix_digest(path: Path, length: int) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while length > 0:
            chunk = stream.read(min(length, 1024 * 1024))
            if not chunk:
                raise ValueError("Session shortened since checkpoint")
            digest.update(chunk)
            length -= len(chunk)
    return digest.hexdigest()


def session_in_use(resolved: ResolvedSession, rows: list[tuple[int, int, str]]) -> bool:
    if any("--session" in command and "overnight.py" not in command and
           (str(resolved.session) in command or f"--session {resolved.session_id}" in command or
            f"--session-id {resolved.session_id}" in command) for _, _, command in rows):
        return True
    # Pi replaces its argv with "pi" at startup and closes the transcript between
    # writes. An existing CLI in this project can no longer be ruled out.
    hidden = [str(pid) for pid, _, command in rows if command.strip() == "pi"]
    if not hidden:
        return False
    try:
        probe = subprocess.run(["lsof", "-nP", "-a", "-p", ",".join(hidden), "-d", "cwd",
                                "-Fp", "--", str(resolved.project)], capture_output=True, timeout=3)
    except (OSError, subprocess.TimeoutExpired):
        return True
    return bool(probe.stdout or probe.stderr) or probe.returncode != 1


def resume_state(resolved: ResolvedSession, target: Path) -> dict:
    """Call under the session lock. An interruption must never extend the budget."""
    saved = json.loads((target / "status.json").read_text())
    if any(saved.get(k) != v for k, v in resolved.as_dict().items()):
        raise ValueError("Checkpoint target changed")
    paused = saved.get("phase") == "paused" and saved.get("result") == "operator_paused"
    if ((not paused and (not status_view(saved)["stale"] or saved.get("ended"))) or
            saved["phase"] == "stopping_after_turn" or (target / "stop-requested").exists()):
        raise ValueError("Only interrupted runs without a stop request can resume")
    if not math.isfinite(saved["deadline"]) or saved["deadline"] <= time.time():
        raise ValueError("Original deadline expired")
    if saved.get("retries", 0) > MAX_RETRIES:
        raise ValueError("Retry budget exhausted")
    size = saved.get("session_bytes", 0)
    interrupted_turn = saved["phase"] in {"agent_running", "pausing_after_turn"}
    if not saved.get("session_sha256") or (not interrupted_turn and resolved.session.stat().st_size != size):
        raise ValueError("Session changed or lacks a checkpoint digest. Review it before starting more work.")
    if resolved.session.stat().st_size < size:
        raise ValueError("Session shortened since checkpoint")
    if prefix_digest(resolved.session, size) != saved["session_sha256"]:
        raise ValueError("Session changed before the checkpoint")
    if saved.get("agent_pid") and process_identity(saved["agent_pid"]):
        raise ValueError("Previous agent PID still exists. Check the running job first.")
    if session_in_use(resolved, process_rows()):
        raise ValueError("A session process is still running")
    # Pi appends JSONL. Never append another turn to a damaged record.
    with resolved.session.open("rb") as stream:
        for line in stream:
            try:
                if not line.endswith(b"\n") or not isinstance(json.loads(line), dict):
                    raise ValueError("Invalid session entry")
            except (ValueError, UnicodeDecodeError) as error:
                raise ValueError("Incomplete session record. Preserve and review it before resuming.") from error
    offset = saved["session_offset"] if interrupted_turn else size
    rows = session_entries(resolved.session, offset)
    if final_signal(rows, 0):
        raise ValueError("Terminal reply already on disk. Review it before starting more work.")
    # A periodic snapshot can include changes made since the turn started.
    for row in rows:
        message = row.get("message", {})
        if row.get("type") == "context_edit" or (message.get("role") == "user" and
                not message_text(message).removeprefix(RECOVER).removeprefix(PIVOT).startswith(OBJECTIVE + "\nSupervisor deadline ")):
            raise ValueError("Brief changed after interruption. Review it before starting more work.")
    return saved


class Supervisor:
    def __init__(self, resolved: ResolvedSession, state_dir: Path, deadline: float,
                 interval: int = DEFAULT_INTERVAL, lock_handle=None, reserve_seconds: int = 0):
        self.resolved = resolved
        self.session, self.session_id, self.project = resolved.session, resolved.session_id, resolved.project
        self.state_dir, self.interval, self.deadline = state_dir, interval, float(deadline)
        self.reserve_seconds = reserve_seconds
        self.state_path = state_dir / "status.json"
        self.stop_path = state_dir / "stop-requested"
        self.pause_path = state_dir / "pause-requested"
        self.log_path = state_dir / "agent.log"
        self.lock = lock_handle
        identity = process_identity(os.getpid())
        started = time.time()
        self.state = {"pid": os.getpid(), "process_identity": identity.get("identity") if identity else None,
                      **resolved.as_dict(), "model": "pi-local/flash", "thinking": "session",
                      "started": started, "duration_started": started, "deadline": self.deadline,
                      "phase": "starting", "turns": 0, "retries": 0, "last_progress": None,
                      "interval": interval, "reserve_seconds": reserve_seconds,
                      "shutdown_grace_seconds": SHUTDOWN_GRACE_SECONDS}
        if persistent_selected(resolved):
            self.state["persistent"] = {"reserve_seconds": max(30, reserve_seconds)}
        self.child: subprocess.Popen | None = None

    def revalidate(self) -> None:
        current = resolve_session(self.session_id, self.session, self.project)
        if current != self.resolved:
            raise RuntimeError("Session identity changed during run; refusing to continue")

    def save_snapshot(self) -> list[tuple[int, int, str]]:
        rows = process_rows()
        stat = self.session.stat()
        if self.child and self.child.poll() is None and stat.st_size != self.state.get("session_bytes"):
            self.state["turn_activity"] = turn_activity(session_entries(self.session, self.state["session_offset"]))
        self.state.update(last_check=time.time(),
                          agent="running" if self.child and self.child.poll() is None else "idle",
                          session_mtime=stat.st_mtime, session_bytes=stat.st_size,
                          session_sha256=prefix_digest(self.session, stat.st_size),
                          scientific_processes=scientific_processes(rows), remaining_seconds=max(0, self.deadline-time.time()))
        atomic_json(self.state_path, self.state)
        return rows

    def pause(self, seconds: int) -> None:
        # Respect safe stop during a long idle interval, including pending takeover.
        for remaining in range(seconds, 0, -2):
            budget = self.deadline - time.time()
            if budget <= 0 or self.stop_path.exists() or self.pause_path.exists():
                return
            time.sleep(min(2, remaining, budget))

    def launch_turn(self, prompt: str) -> int | None:
        self.revalidate()
        before = self.session.stat().st_size
        env = {**os.environ, "PI_CODING_AGENT_DIR": str(PI_AGENT), "PI_OFFLINE": "1",
               "PI_LOCAL_OVERNIGHT_UNTIL": str(self.deadline),
               "PI_LOCAL_OVERNIGHT_SESSION": self.session_id,
               "PI_LOCAL_OVERNIGHT_RESERVE": str(self.state.get("persistent", {}).get("reserve_seconds", self.reserve_seconds)),
               "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1"}
        # Retain branch reasoning and local review. Hosted collaboration is
        # interactive only, including its otherwise distracting status tool.
        command = ["pi", "--mode", "json", "--session", str(self.session),
                   "--model", "pi-local/flash", "--exclude-tools", "research_collaboration", "--", prompt]
        self.state["launch_arguments"] = command[:-1] + ["<continuation prompt>"]
        self.state["launch_cwd"] = str(self.project)
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        with self.log_path.open("ab", buffering=0) as log:
            os.chmod(self.log_path, 0o600)
            trace_offset = log.tell()
            # Ownership, hashing and repository checks can outlast the budget.
            if self.stop_path.exists() or self.pause_path.exists() or time.time() >= self.deadline:
                return None
            self.child = subprocess.Popen(command, cwd=self.project, env=env, stdin=subprocess.DEVNULL,
                                          stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            self.state.update(phase="agent_running", agent_pid=self.child.pid, session_offset=before,
                              agent="running", turn_started=time.time(), turn_activity=turn_activity([]),
                              compaction_events=None)
            atomic_json(self.state_path, self.state)
            last_check = time.monotonic()
            stalled_since = None
            while self.child.poll() is None:
                time.sleep(1)
                now = time.time()
                control = ("stopping_after_turn" if self.stop_path.exists() else
                           "pausing_after_turn" if self.pause_path.exists() else None)
                if control and control != self.state["phase"]:
                    self.state["phase"] = control
                    atomic_json(self.state_path, self.state)
                if now >= self.deadline:
                    self.state["runtime_reached_with_active_turn"] = True
                    if now >= self.deadline + SHUTDOWN_GRACE_SECONDS:
                        # Signal only the owned Pi process, never an unrelated job or process group.
                        self.child.terminate()
                        try: self.child.wait(timeout=10)
                        except subprocess.TimeoutExpired:
                            self.child.kill(); self.child.wait(timeout=5)
                        break
                if time.monotonic() - last_check >= self.interval:
                    rows = self.save_snapshot()
                    kids = descendants(self.child.pid, rows)
                    quiet = now - self.session.stat().st_mtime
                    activity = activity_state(True, [command for _, command in kids], quiet)
                    self.state["activity"] = activity
                    if activity == "stalled":
                        stalled_since = stalled_since or now
                        if now - stalled_since >= STALL_SECONDS:
                            self.child.terminate()
                            try: self.child.wait(timeout=10)
                            except subprocess.TimeoutExpired:
                                self.child.kill(); self.child.wait(timeout=5)
                            break
                    else:
                        stalled_since = None
                    atomic_json(self.state_path, self.state)
                    last_check = time.monotonic()
            code = self.child.returncode
        rows = session_entries(self.session, before)
        self.state["compaction_events"] = compaction_events(self.log_path, trace_offset)
        texts = assistant_text(rows)
        self.state["last_turn_text"] = "\n".join(texts)[-2000:]
        self.state["last_turn_reason"] = terminal_reason(rows)
        self.state["last_turn_exit"] = code
        for row in reversed(rows):
            message = row.get("message", {})
            if message.get("role") == "assistant" and message.get("thinkingLevel"):
                self.state["thinking"] = message["thinkingLevel"]
                break
        self.state["turns"] += 1
        size = self.session.stat().st_size
        self.state.update(agent="idle", activity="idle", turn_activity=turn_activity(rows),
                          session_mtime=self.session.stat().st_mtime,
                          session_bytes=size, session_sha256=prefix_digest(self.session, size))
        terminal = final_signal(rows, code)
        if terminal == "complete":
            self.state.update(phase="complete", result="agent_reported_completion")
            return code
        if terminal == "consolidated":
            self.state.update(phase="finished", result="agent_reported_consolidation")
            return code
        if terminal == "blocked":
            self.state.update(phase="blocked", result="human_judgement_required")
            return code
        local_blockers = [text for text in texts if "OVERNIGHT_BLOCKED:" in text]
        if local_blockers:
            self.state["local_blockers"] = local_blockers[-1][-1000:]
        if self.state["last_turn_reason"] in {"context_exhausted", "repetitive_research_calls"}:
            self.state.update(phase="blocked", result=self.state["last_turn_reason"])
            return code
        # A generation limit is recoverable even if Pi exits successfully.
        # Preserve the actual process exit in last_turn_exit.
        final = next((r["message"] for r in reversed(rows) if "message" in r), {})
        if final.get("stopReason") != "stop" or not assistant_text([{"message": final}]):
            code = code or 1
        # Keep repetition guards across explicit recovery without copying replies.
        recent = self.state.get("reply_hashes", [])[-2:]
        self.state["reply_hashes"] = [] if code else [*recent, hashlib.sha256(texts[-1].encode()).hexdigest()]
        if repeated_turns(self.state["reply_hashes"]):
            self.state.update(phase="blocked", result="repetitive_agent_output")
            return code
        if not code and track_evidence(self.state, rows) >= 3:
            self.state.update(phase="blocked", result="repeated_negative_evidence")
            return code
        if not code and "persistent" in self.state:
            pace = self.state["persistent"]
            update_pacing(pace, rows, time.time() - self.state["turn_started"], self.interval, self.reserve_seconds)
            if pace["repeats"] >= 2:
                self.state.update(phase="blocked", result="repeated_observations")
                return code
        if self.state.get("runtime_reached_with_active_turn") and time.time() >= self.deadline:
            self.state.update(phase="finished", result="runtime_limit")
            return code
        if code:
            self.state["retries"] += 1
            self.state["phase"] = "retry_wait"
        else:
            self.state["retries"] = 0
            self.state["phase"] = "idle"
        atomic_json(self.state_path, self.state)
        return code

    def run(self) -> int:
        self.revalidate()
        service_ready()
        self.state_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(self.state_dir, 0o700)
        if self.lock is None:
            self.lock = (self.state_dir / "controller.lock").open("a")
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        signal.signal(signal.SIGTERM, lambda *_: self.stop_path.touch())
        self.save_snapshot()
        while True:
            now = time.time()
            if self.stop_path.exists():
                self.state.update(phase="stopped", result="operator_requested")
                break
            if self.pause_path.exists():
                self.state.update(phase="paused", result="operator_paused")
                break
            if now >= self.deadline:
                self.state.update(phase="finished", result="runtime_limit")
                break
            self.revalidate()
            # Refuse a competing CLI writer. Close the Web submission window
            # before asking Pi Web if its existing turn has finished.
            if self.state["phase"] == "waiting_for_pi_web_session":
                self.state["phase"] = "starting"
            rows = self.save_snapshot()
            if session_in_use(self.resolved, rows):
                self.state.update(phase="blocked", result="session_in_use")
                break
            try:
                busy = web_session_running(self.session_id)
                self.state.pop("ownership_error", None)
            except RuntimeError as error:
                # An unavailable Web service cannot grant ownership. Recheck under
                # the original deadline without spending a scientific retry.
                self.state["ownership_error"] = str(error)
                busy = True
            if busy:
                self.state["phase"] = "waiting_for_pi_web_session"
                atomic_json(self.state_path, self.state)
                self.pause(min(30, self.interval))
                continue
            now = time.time()
            deadline = time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime(self.deadline))
            clock = f"Supervisor deadline {deadline}. Respect any earlier user deadline."
            # Avoid starting another discovery turn just before the handover window.
            pace = self.state.get("persistent", {})
            reserve = pace.get("reserve_seconds", self.reserve_seconds)
            handover = self.deadline - reserve
            # A single Pi turn can contain hours of work. Plan for one bounded
            # step so a long previous turn cannot force an hours-early handover.
            estimate = min(DEFAULT_INTERVAL, pace.get("estimate_seconds", 30 if pace else self.interval))
            closing = reserve > 0 and now + estimate >= handover
            if closing:
                clock += " Finish now. Verification, consolidation and final handover only. No new investigations."
            elif reserve:
                start = time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime(handover))
                clock += f" Switch to verification and handover by {start}."
            if pace.get("repeats"):
                clock += " Read-only observations recurred. Change the test, establish a dependency or consolidate within the brief."
            pivot = repeated_turns(self.state.get("reply_hashes", []), 2) or self.state.get("same_evidence", 0) >= 2
            recover = self.state["retries"] or self.state.get("recovering")
            prompt = (RECOVER if recover else "") + (PIVOT if pivot else "") + OBJECTIVE
            code = self.launch_turn(f"{prompt}\n{clock}")
            if code is None:
                continue
            self.state.pop("recovering", None)
            if self.state["phase"] in {"complete", "blocked", "failed", "finished"}:
                break
            if code:
                if self.state["retries"] > MAX_RETRIES:
                    self.state.update(phase="failed", result="bounded_retries_exhausted")
                    break
                self.pause(15*self.state["retries"])
                continue
            if closing or (not pace and self.reserve_seconds and time.time() >= handover):
                # A successful exit without the explicit signal is still unverified.
                self.state.update(phase="finished", result="handover_returned")
                break
            self.state["phase"] = "idle"
            delay = self.interval
            if pace:
                # Leave time for at least one explicit handover request.
                available = self.deadline - time.time() - pace["reserve_seconds"] - min(DEFAULT_INTERVAL, pace["estimate_seconds"])
                delay = min(pace["pause_seconds"], max(0, math.ceil(available)))
                pace["scheduled_pause_seconds"] = delay
            atomic_json(self.state_path, self.state)
            self.pause(delay)
        if self.state["turns"]:
            self.state["web_refresh"] = refresh_web_session(self.session_id)
        self.state["ended"] = time.time()
        self.state["remaining_seconds"] = max(0, self.deadline - time.time()) if self.state["phase"] == "paused" else 0
        atomic_json(self.state_path, self.state)
        return 0 if self.state.get("result") in {"agent_reported_completion", "agent_reported_consolidation", "runtime_limit", "operator_requested", "operator_paused", "handover_returned"} else 1


def start(args: argparse.Namespace) -> int:
    resume = getattr(args, "action", None) == "resume"
    resolved = resolve_session(args.session_id, getattr(args, "session", None), getattr(args, "project", None))
    service_ready()
    target = run_dir(resolved.session_id)
    target.mkdir(parents=True, exist_ok=True)
    os.chmod(target, 0o700)
    lock_handle = (target / "controller.lock").open("a")
    try:
        fcntl.flock(lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock_handle.close()
        raise SystemExit(f"Overnight controller already owns session {resolved.session_id}")
    stop_request = target / "stop-requested"
    started = time.time()
    try:
        previous = target / "status.json"
        if resume:
            saved = resume_state(resolved, target)
            deadline = saved["deadline"]
            reserve_seconds = saved.get("reserve_seconds", 0)
            hours = (deadline - started) / 3600
            interval = saved.get("interval", DEFAULT_INTERVAL)
        else:
            hours = positive_hours(args.hours)
            interval = args.interval
            deadline, reserve_seconds = brief_budget(resolved.session, started, hours)
            hours = (deadline - started) / 3600
            if previous.exists():
                prior = json.loads(previous.read_text())
                if prior.get("phase") in ACTIVE_PHASES and prior.get("agent_pid") and process_identity(prior["agent_pid"]):
                    raise ValueError("Previous agent PID still exists. Check the running job first.")
                if prior.get("phase") in ACTIVE_PHASES | {"paused"} and prior.get("deadline", 0) > started:
                    raise ValueError("An interrupted run still has time left. Use resume or explicitly stop it first.")
        if previous.exists():
            atomic_json(target / f"status-{time.time_ns()}.json", json.loads(previous.read_text()))
        if not resume and stop_request.exists(): stop_request.unlink()
        (target / "pause-requested").unlink(missing_ok=True)
    except Exception:
        lock_handle.close()
        raise
    log = (target / "controller.log").open("ab", buffering=0)
    os.chmod(log.name, 0o600)
    command = [sys.executable, str(Path(__file__).resolve()), "_run", "--session", str(resolved.session),
               "--session-id", resolved.session_id, "--project", str(resolved.project),
               "--deadline", repr(deadline), "--reserve-seconds", str(reserve_seconds),
               "--interval", str(interval), "--lock-fd", str(lock_handle.fileno())]
    if resume:
        command.append("--resume")
    try:
        process = subprocess.Popen(command, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                   start_new_session=True, pass_fds=(lock_handle.fileno(),),
                                   env={**os.environ, "PI_CODING_AGENT_DIR": str(PI_AGENT)})
    finally:
        lock_handle.close()
        log.close()
    # Do not report success for a child that immediately failed validation/startup.
    for _ in range(30):
        status_path = target / "status.json"
        if status_path.exists():
            try:
                state = json.loads(status_path.read_text())
                if (state.get("pid") == process.pid and state.get("session_id") == resolved.session_id
                        and state.get("deadline") == deadline and state.get("started", 0) >= started):
                    break
            except (OSError, ValueError):
                pass
        if process.poll() is not None:
            raise SystemExit(f"Overnight controller exited during startup ({process.returncode}); see {target / 'controller.log'}")
        time.sleep(0.1)
    else:
        process.terminate()
        raise SystemExit("Overnight controller did not acknowledge startup; no run was accepted")
    result = {"ok": True, "active": True, "pid": process.pid, "started": started, "deadline": deadline,
              "hours": hours, "reserve_seconds": reserve_seconds,
              "phase": "starting", "log": str(target / "controller.log"), **resolved.as_dict()}
    if args.json: print(json.dumps(result))
    else:
        print(f"Started overnight controller PID {process.pid}\nSession: {resolved.session_id}\nProject: {resolved.project}\nDeadline: {deadline}\nLog: {target / 'controller.log'}")
    return 0


def selected_states(session_id: str | None) -> list[dict]:
    if session_id:
        path = run_dir(session_id) / "status.json"
        return [status_view(json.loads(path.read_text()) if path.exists() else None)]
    states = []
    for path in sorted((STATE_DIR / "runs").glob("*/status.json")) if (STATE_DIR / "runs").exists() else []:
        try: states.append(status_view(json.loads(path.read_text())))
        except (OSError, ValueError): pass
    legacy = STATE_DIR / "status.json"
    if legacy.exists():
        try:
            state = status_view(json.loads(legacy.read_text()))
            state["legacy_historical_status"] = True
            states.append(state)
        except (OSError, ValueError): pass
    return states or [{"active": False, "phase": "none"}]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    launch = sub.add_parser("start", help="start one detached run for an explicit session")
    launch.add_argument("--session", type=Path)
    launch.add_argument("--session-id")
    launch.add_argument("--project", type=Path)
    launch.add_argument("--hours", type=float, default=DEFAULT_HOURS)
    launch.add_argument("--interval", type=int, default=DEFAULT_INTERVAL)
    launch.add_argument("--json", action="store_true")
    resume = sub.add_parser("resume", help="recover an interrupted session under its original deadline")
    resume.add_argument("--session-id", required=True)
    resume.add_argument("--json", action="store_true")
    status = sub.add_parser("status", help="show current and historical status without trusting stale PIDs")
    status.add_argument("--session-id")
    status.add_argument("--json", action="store_true")
    pause = sub.add_parser("pause", help="pause after the current turn while the original clock keeps running")
    pause.add_argument("--session-id", required=True)
    pause.add_argument("--json", action="store_true")
    stop = sub.add_parser("stop", help="request a safe stop after the current Pi turn")
    stop.add_argument("--session-id")
    stop.add_argument("--json", action="store_true")
    resolve = sub.add_parser("resolve", help="verify and display a session target")
    resolve.add_argument("--session", type=Path)
    resolve.add_argument("--session-id")
    resolve.add_argument("--project", type=Path)
    resolve.add_argument("--json", action="store_true")
    run = sub.add_parser("_run", help=argparse.SUPPRESS)
    run.add_argument("--session", type=Path, required=True)
    run.add_argument("--session-id", required=True)
    run.add_argument("--project", type=Path, required=True)
    run.add_argument("--deadline", type=float, required=True)
    run.add_argument("--reserve-seconds", type=int, default=0)
    run.add_argument("--interval", type=int, default=DEFAULT_INTERVAL)
    run.add_argument("--lock-fd", type=int)
    run.add_argument("--resume", action="store_true")
    args = parser.parse_args()
    if args.action in {"start", "resume"}:
        if args.action == "start" and args.interval < 30: parser.error("interval must be at least 30 seconds")
        return start(args)
    if args.action == "resolve":
        result = resolve_session(args.session_id, args.session, args.project).as_dict()
        print(json.dumps(result) if args.json else json.dumps(result, indent=2))
        return 0
    if args.action == "status":
        states = selected_states(args.session_id)
        if args.session_id and states[0].get("phase") == "none":
            states[0]["target"] = resolve_session(args.session_id).as_dict()
        print(json.dumps(states[0] if args.session_id else states, indent=None if args.json else 2))
        return 0
    if args.action in {"stop", "pause"}:
        states = selected_states(args.session_id)
        active = [state for state in states if state.get("active")]
        if args.action == "stop" and args.session_id and not active:
            state = states[0]
            if state.get("phase") == "paused" or state.get("stale"):
                target = run_dir(args.session_id)
                with (target / "controller.lock").open("a") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    path = target / "status.json"
                    saved = json.loads(path.read_text())
                    if saved.get("session_id") != args.session_id or any(
                            saved.get(k) != state.get(k) for k in ("pid", "started", "phase", "deadline")):
                        raise ValueError("Overnight state changed. Recheck status before stopping.")
                    if saved.get("agent_pid") and process_identity(saved["agent_pid"]):
                        raise ValueError("Previous agent PID still exists. Check the running job first.")
                    (target / "stop-requested").touch(mode=0o600)
                    saved.update(phase="stopped", result="operator_requested", ended=time.time(), remaining_seconds=0)
                    atomic_json(path, saved)
                print(json.dumps({"ok": True, "phase": "stopped"}) if args.json else "Overnight run cancelled.")
                return 0
        if not active:
            raise SystemExit("No verified active overnight run; historical status left unchanged")
        if len(active) != 1:
            raise SystemExit("Multiple active runs; specify --session-id")
        state = active[0]
        target = run_dir(state["session_id"])
        (target / (args.action + "-requested")).touch(mode=0o600, exist_ok=True)
        result = {"ok": True, "session_id": state["session_id"], "phase": args.action + "_requested",
                  "message": args.action.title() + " requested. The current turn and saved results are preserved."}
        print(json.dumps(result) if args.json else result["message"])
        return 0
    resolved = resolve_session(args.session_id, args.session, args.project)
    if not math.isfinite(args.deadline) or args.deadline <= 0:
        raise ValueError("Invalid absolute execution deadline")
    handle = os.fdopen(args.lock_fd, "a") if args.lock_fd is not None else None
    supervisor = Supervisor(resolved, run_dir(resolved.session_id), args.deadline, args.interval, handle, args.reserve_seconds)
    if args.resume:
        saved = resume_state(resolved, supervisor.state_dir)
        if saved["deadline"] != args.deadline or saved.get("reserve_seconds", 0) != args.reserve_seconds:
            raise ValueError("Resume budget changed")
        # Keep the original opt-in and observation window. Never promote a historical run.
        supervisor.state.pop("persistent", None)
        if "persistent" in saved:
            supervisor.state["persistent"] = saved["persistent"]
        supervisor.state.update(resumed=True, recovering=saved["phase"] != "paused",
                                reply_hashes=saved.get("reply_hashes", []), duration_started=saved["duration_started"],
                                last_evidence=saved.get("last_evidence"), same_evidence=saved.get("same_evidence", 0),
                                turns=saved["turns"], retries=saved["retries"])
    return supervisor.run()


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except BlockingIOError:
        print("Overnight controller already running", file=sys.stderr)
        raise SystemExit(2)
    except Exception as error:
        print(f"Overnight controller failed: {type(error).__name__}: {error}", file=sys.stderr)
        raise SystemExit(1)
