"""Targeted offline acceptance checks; no model, scientific repository or process signals."""
import argparse
import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import overnight


class AcceptanceTests(unittest.TestCase):
    def setUp(self):
        refresh = patch.object(overnight, "refresh_web_session", return_value="rebuilt")
        self.refresh = refresh.start()
        self.addCleanup(refresh.stop)
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        self.agent = self.root / "agent"
        self.project = (self.root / "sample-a").resolve()
        self.project.mkdir()
        self.sid = "sample"
        folder = self.agent / "sessions" / ("--" + str(self.project).strip("/").replace("/", "-") + "--")
        folder.mkdir(parents=True)
        self.session = folder / f"fixture_{self.sid}.jsonl"
        self.session.write_text(json.dumps({"type": "session", "id": self.sid, "cwd": str(self.project)}) + "\n")
        self.resolved = overnight.ResolvedSession(self.sid, self.session, self.project, str(self.project))

    def tearDown(self):
        self.temp.cleanup()

    def args(self, hours=10):
        return argparse.Namespace(session_id=self.sid, session=None, project=None,
                                  hours=hours, interval=30, json=True)

    def test_1_correct_session_and_repository(self):
        resolved = overnight.resolve_session(self.sid, agent_dir=self.agent)
        self.assertEqual(resolved.session, self.session)
        self.assertEqual(resolved.project, self.project)
        self.assertEqual(resolved.repository, str(self.project))

    def test_2_mismatched_session_and_repository_rejected(self):
        other_project = (self.root / "sample-b").resolve()
        other_project.mkdir()
        with self.assertRaisesRegex(ValueError, "Project mismatch"):
            overnight.resolve_session(self.sid, project=other_project, agent_dir=self.agent)
        other = self.session.with_name("fixture_other_project.jsonl")
        other.write_text(json.dumps({"type": "session", "id": "other_project", "cwd": str(other_project)}) + "\n")
        with self.assertRaisesRegex(ValueError, "Session ID mismatch"):
            overnight.resolve_session(self.sid, other, agent_dir=self.agent)

    def test_3_missing_and_ambiguous_never_fall_back(self):
        with self.assertRaisesRegex(ValueError, "refusing to use another session"):
            overnight.resolve_session("missing", agent_dir=self.agent)
        duplicate = self.session.with_name(f"duplicate_{self.sid}.jsonl")
        duplicate.write_text(self.session.read_text())
        with self.assertRaisesRegex(ValueError, "Ambiguous session"):
            overnight.resolve_session(self.sid, agent_dir=self.agent)

    def test_4_stale_status_cannot_masquerade_as_active(self):
        state = {"pid": 123, "session_id": self.sid, "phase": "agent_running", "process_identity": "old"}
        with patch.object(overnight, "process_identity", return_value=None):
            view = overnight.status_view(state)
        self.assertFalse(view["active"])
        self.assertTrue(view["stale"])
        self.assertEqual(view["effective_phase"], "stale")
        identity = {"identity": "verified", "command": f"python overnight.py _run --session-id {self.sid}"}
        with patch.object(overnight, "process_identity", return_value=identity):
            self.assertTrue(overnight.status_view({**state, "process_identity": "verified"})["active"])
            self.assertFalse(overnight.status_view(state)["active"])

    def test_5_concurrent_session_ownership_prevented(self):
        state_dir = self.root / "state"
        target = state_dir / "runs" / self.sid
        target.mkdir(parents=True)
        held = (target / "controller.lock").open("a")
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            with patch.object(overnight, "STATE_DIR", state_dir), \
                 patch.object(overnight, "resolve_session", return_value=self.resolved), \
                 patch.object(overnight, "service_ready"), \
                 patch.object(overnight.subprocess, "Popen") as popen:
                with self.assertRaisesRegex(SystemExit, "already owns"):
                    overnight.start(self.args())
                popen.assert_not_called()
        finally:
            held.close()

    def test_web_ownership_requires_a_valid_idle_reply(self):
        for key in ("awaitingInputSessionIds", "subagentsActiveSessionIds"):
            reply = {"runningSessionIds": [], key: [self.sid]}
            with patch.object(overnight, "urlopen", return_value=io.StringIO(json.dumps(reply))):
                self.assertTrue(overnight.web_session_running(self.sid))
        for bad in ({}, {"runningSessionIds": None}, {"runningSessionIds": "sample"}):
            with patch.object(overnight, "urlopen", return_value=io.StringIO(json.dumps(bad))):
                with self.assertRaisesRegex(RuntimeError, "ownership"):
                    overnight.web_session_running(self.sid)

    def test_stop_or_expiry_during_ownership_check_never_launches(self):
        for reason in ("runtime_limit", "operator_requested"):
            supervisor = overnight.Supervisor(self.resolved, self.root / reason, time.time() + 60)
            def slow_check(_sid):
                if reason == "runtime_limit":
                    supervisor.deadline = time.time() - 1
                else:
                    supervisor.stop_path.touch()
                return False

            with patch.object(overnight, "resolve_session", return_value=self.resolved), \
                 patch.object(overnight, "service_ready"), patch.object(overnight, "process_rows", return_value=[]), \
                 patch.object(overnight, "web_session_running", side_effect=slow_check), \
                 patch.object(overnight.signal, "signal"), \
                 patch.object(overnight.subprocess, "Popen", side_effect=AssertionError("late launch")):
                self.addCleanup(lambda s=supervisor: s.lock.close())
                self.assertEqual(supervisor.run(), 0)
                self.assertEqual((supervisor.state["result"], supervisor.state["turns"]), (reason, 0))

    def test_6_custom_duration_persists_one_absolute_deadline(self):
        state_dir = self.root / "state"
        captured = {}

        class FakeProcess:
            pid = 424242
            returncode = None
            def poll(self): return None
            def terminate(self): pass

        def fake_popen(command, **_kwargs):
            deadline = float(command[command.index("--deadline") + 1])
            captured["deadline"] = deadline
            overnight.atomic_json(overnight.run_dir(self.sid) / "status.json",
                {"pid": FakeProcess.pid, "session_id": self.sid, "started": time.time(), "deadline": deadline})
            return FakeProcess()

        before = time.time()
        with patch.object(overnight, "STATE_DIR", state_dir), \
             patch.object(overnight, "resolve_session", return_value=self.resolved), \
             patch.object(overnight, "service_ready"), \
             patch.object(overnight.subprocess, "Popen", side_effect=fake_popen), \
             contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(overnight.start(self.args(hours=2.5)), 0)
        after = time.time()
        self.assertGreaterEqual(captured["deadline"], before + 2.5 * 3600)
        self.assertLessEqual(captured["deadline"], after + 2.5 * 3600)
        saved = json.loads((state_dir / "runs" / self.sid / "status.json").read_text())
        self.assertEqual(saved["deadline"], captured["deadline"])
        for invalid in (0, -1, float("nan"), float("inf")):
            with self.assertRaises(ValueError): overnight.positive_hours(invalid)

    def test_9_lightweight_mocked_agent_end_to_end(self):
        fake_bin = self.root / "bin"
        fake_bin.mkdir()
        fake_pi = fake_bin / "pi"
        fake_pi.write_text("""#!/usr/bin/env python3
import json, sys
path = sys.argv[sys.argv.index('--session') + 1]
with open(path, 'a') as out:
    out.write(json.dumps({'message': {'role': 'assistant', 'stopReason': 'stop', 'content': [{'type': 'text', 'text': 'OVERNIGHT_COMPLETE'}]}}) + '\\n')
""")
        fake_pi.chmod(0o700)
        target = self.root / "smoke-state"
        with patch.object(overnight, "resolve_session", return_value=self.resolved), \
             patch.object(overnight, "service_ready"), \
             patch.object(overnight, "web_session_running", return_value=False), \
             patch.dict(os.environ, {"PATH": f"{fake_bin}:{os.environ['PATH']}"}):
            supervisor = overnight.Supervisor(self.resolved, target, time.time() + 60, interval=30)
            code = supervisor.run()
            self.addCleanup(supervisor.lock.close)
        self.assertEqual(code, 0)
        state = json.loads((target / "status.json").read_text())
        self.assertEqual(state["phase"], "complete")
        self.refresh.assert_called_once_with(self.sid)
        self.assertEqual(state["web_refresh"], "rebuilt")
        self.assertEqual(state["project"], str(self.project))
        self.assertEqual(state["launch_cwd"], str(self.project))
        self.assertEqual(state["launch_arguments"][:5], ["pi", "--mode", "json", "--session", str(self.session)])
        args = state["launch_arguments"]
        self.assertEqual(args[args.index("--exclude-tools") + 1], "research_collaboration")
        self.assertIn("OVERNIGHT_COMPLETE", self.session.read_text())

    def run_scripted_turns(self, outcomes, ownership=None):
        """Use the real supervisor loop over a temporary Pi transcript."""
        target = self.root / "scripted"
        prompts = []
        session = self.session
        class FakePi:
            pid = 123
            def __init__(self, command, **kwargs):
                self.returncode, reason, text = outcomes[len(prompts)]
                prompts.append(command[-1])
                with session.open("a") as f:
                    print(json.dumps({"type": "message", "message": {
                        "role": "assistant", "stopReason": reason, "thinkingLevel": "medium",
                        "content": [{"type": "text", "text": text}]}}), file=f)
            def poll(self):
                return self.returncode

        with patch.object(overnight, "resolve_session", return_value=self.resolved), \
             patch.object(overnight, "service_ready"), \
             patch.object(overnight, "web_session_running", return_value=False, side_effect=ownership), \
             patch.object(overnight, "process_rows", return_value=[]), \
             patch.object(overnight, "process_identity", return_value=None), \
             patch.object(overnight.time, "sleep"), patch.object(overnight.signal, "signal"), \
             patch.object(overnight.subprocess, "Popen", FakePi):
            supervisor = overnight.Supervisor(self.resolved, target, time.time() + 60)
            code = supervisor.run()
            self.addCleanup(supervisor.lock.close)
        state = json.loads((target / "status.json").read_text())
        self.assertNotIn("--thinking", state["launch_arguments"])
        self.assertEqual(state["thinking"], "medium")
        return state, code, prompts

    def test_transient_ownership_failure_waits_without_consuming_a_turn(self):
        state, code, prompts = self.run_scripted_turns([(0, "stop", "OVERNIGHT_COMPLETE")],
            [RuntimeError("Web unavailable"), True, False])
        self.assertEqual((code, len(prompts), state["turns"], state["retries"]), (0, 1, 1, 0))
        self.assertNotIn("ownership_error", state)

    def test_active_turn_grace_uses_the_original_deadline(self):
        clock = [1000.0]
        deadline = clock[0] + 1
        terminated = []

        class BusyPi:
            pid = 123
            returncode = None
            def poll(self): return self.returncode
            def terminate(self):
                terminated.append(clock[0])
                self.returncode = -15
            def wait(self, timeout): return self.returncode

        # Simulate the first wake-up occurring after the entire grace period.
        def wake_late(_seconds):
            clock[0] += 180

        with patch.object(overnight, "resolve_session", return_value=self.resolved), \
             patch.object(overnight, "service_ready"), patch.object(overnight, "process_rows", return_value=[]), \
             patch.object(overnight, "web_session_running", return_value=False), \
             patch.object(overnight, "process_identity", return_value=None), patch.object(overnight.signal, "signal"), \
             patch.object(overnight.time, "time", side_effect=lambda: clock[0]), \
             patch.object(overnight.time, "sleep", side_effect=wake_late), \
             patch.object(overnight.subprocess, "Popen", return_value=BusyPi()) as launch:
            supervisor = overnight.Supervisor(self.resolved, self.root / "grace", deadline)
            self.assertEqual(supervisor.run(), 0)
            self.addCleanup(supervisor.lock.close)
        launch.assert_called_once()
        self.assertEqual(terminated, [1180.0])
        self.assertEqual(supervisor.state["result"], "runtime_limit")
        self.assertEqual(supervisor.state["agent"], "idle")
        self.assertEqual(supervisor.state["retries"], 0)
        self.assertEqual(float(launch.call_args.kwargs["env"]["PI_LOCAL_OVERNIGHT_UNTIL"]), deadline)

    def test_turn_activity_does_not_mistake_tools_for_outcomes(self):
        rows = [dict(type="message", message=dict(role="toolResult", isError=True, content="private")),
                dict(type="compaction"), dict(type="custom", customType="local-research-v1",
                                              data=dict(record=dict(action="plan")))]
        self.assertEqual(overnight.turn_activity(rows), dict(tool_results=1, tool_errors=1,
                         compactions=1, outcomes=0, open_plan=True))
        rows.append(dict(type="custom", customType="local-research-v1", data=dict(record=dict(action="instrument"))))
        self.assertEqual(overnight.turn_activity(rows)["outcomes"], 1)
        self.assertFalse(overnight.turn_activity(rows)["open_plan"])

    def test_recovery_after_negation_and_output_limit(self):
        state, code, prompts = self.run_scripted_turns([
            (0, "stop", "Not `OVERNIGHT_COMPLETE`: replication pending."),
            (0, "length", "OVERNIGHT_COMPLETE"),
            (0, "stop", "Verified the result.\nOVERNIGHT_COMPLETE")])
        self.assertEqual((state["turns"], state["result"], code), (3, "agent_reported_completion", 0))
        self.assertIn(overnight.RECOVER, prompts[2])
        self.assertTrue(all("OVERNIGHT_GLOBAL_BLOCKED:" in p for p in prompts))

    def test_failed_invocations_cannot_claim_success(self):
        state, code, prompts = self.run_scripted_turns([(1, "stop", "OVERNIGHT_COMPLETE")] * 3)
        self.assertEqual((len(prompts), state["result"], code), (3, "bounded_retries_exhausted", 1))

    def test_repetition_gets_one_chance_to_change_strategy(self):
        state, code, prompts = self.run_scripted_turns([(0, "stop", "repeat")] * 3)
        self.assertIn(overnight.PIVOT, prompts[2])
        self.assertEqual((state["result"], code), ("repetitive_agent_output", 1))

    def test_context_failure_preserves_evidence_and_stops(self):
        # An actual context error is different from consuming an output budget.
        row = {"message": {"role": "assistant", "stopReason": "error",
                           "errorMessage": "too many tokens in context window"}}
        self.assertEqual(overnight.terminal_reason([row]), "context_exhausted")

    def test_8_safe_stop_preserves_session_and_results(self):
        state_dir = self.root / "state"
        target = state_dir / "runs" / self.sid
        target.mkdir(parents=True)
        result = self.project / "result.json"
        result.write_text('{"evidence": 1}\n')
        original_session = self.session.read_bytes()
        original_result = result.read_bytes()
        identity = {"identity": "verified", "command": f"python overnight.py _run --session-id {self.sid}"}
        overnight.atomic_json(target / "status.json", {"pid": 123, "process_identity": "verified",
            "session_id": self.sid, "phase": "agent_running"})
        with patch.object(overnight, "STATE_DIR", state_dir), \
             patch.object(overnight, "process_identity", return_value=identity), \
             patch.object(os, "kill", side_effect=AssertionError("stop must not signal unrelated processes")), \
             patch("sys.argv", ["overnight.py", "stop", "--session-id", self.sid, "--json"]), \
             contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(overnight.main(), 0)
        self.assertTrue((target / "stop-requested").exists())
        self.assertEqual(self.session.read_bytes(), original_session)
        self.assertEqual(result.read_bytes(), original_result)


class WebRefreshTests(unittest.TestCase):
    def test_only_refresh_an_existing_runtime_and_use_native_disk_check(self):
        with patch.object(overnight, "urlopen", return_value=io.StringIO('{"running":false}')) as get:
            self.assertEqual(overnight.refresh_web_session("abc"), "no_cached_session")
            get.assert_called_once()
        with patch.object(overnight, "urlopen", side_effect=[
                io.StringIO('{"running":true}'),
                io.StringIO('{"sessionId":"abc","wrapperRebuilt":true}')]) as get:
            self.assertEqual(overnight.refresh_web_session("abc"), "rebuilt")
            self.assertIn("/sessions/abc?force=1", get.call_args.args[0])

    def test_refresh_failure_is_nonfatal(self):
        with patch.object(overnight, "urlopen", side_effect=TimeoutError):
            self.assertEqual(overnight.refresh_web_session("abc"), "reopen_session")


if __name__ == "__main__":
    unittest.main()
