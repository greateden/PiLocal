"""Synthetic Pi transcripts and a virtual clock. No service or model required."""
import json
import argparse
import contextlib
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import overnight as ov


def observation(value, tool="read", path="fixture.csv", token="one"):
    call = dict(type="toolCall", name=tool, id=token, arguments=dict(path=path))
    result = dict(role="toolResult", toolName=tool, toolCallId=token, content=[dict(type="text", text=value)])
    return [dict(type="message", message=dict(role="assistant", content=[call])),
            dict(type="message", message=result)]


class PersistentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "session.jsonl"
        self.resolved = ov.ResolvedSession("fixture", self.path, self.root, str(self.root))
        self.mode = dict(type="custom", customType="local-research-v1", id="a",
                         data=dict(cwd=str(self.root), strategy="persistent"))
        self.append(self.mode)

    def append(self, *rows):
        with self.path.open("a") as f:
            for row in rows:
                print(json.dumps(row), file=f)

    def test_only_active_project_and_last_strategy_count(self):
        other = dict(self.mode, id="b", data=dict(cwd="elsewhere", strategy="persistent"))
        self.append(other)
        self.assertFalse(ov.persistent_selected(self.resolved))
        self.append(dict(other, id="c", parentId="a"),
                    dict(self.mode, id="d", parentId="c", data=dict(cwd=str(self.root), enabled=False)))
        self.assertTrue(ov.persistent_selected(self.resolved))
        self.append(dict(self.mode, id="e", parentId="d", data=dict(cwd=str(self.root), strategy="max")))
        self.assertFalse(ov.persistent_selected(self.resolved))

    def test_changed_inputs_and_ambiguous_jobs_break_cycle(self):
        a = observation("same")
        b = observation("same", path="different.csv")
        self.assertNotEqual(ov.observation_key(a), ov.observation_key(b))
        self.assertEqual(ov.observation_key(a), ov.observation_key(observation("same", token="two") + a))
        self.assertIsNone(ov.observation_key(a + observation("same", tool="bash")))
        self.assertIsNone(ov.observation_key(a + observation("same", tool="edit")))
        pace = {}
        for rows in [a, b, a, b]:
            ov.update_pacing(pace, rows, 10, 300, 0)
        self.assertEqual(pace["repeats"], 2)
        ov.update_pacing(pace, [], 50, 300, 900)
        self.assertEqual((pace["repeats"], pace["pause_seconds"], pace["estimate_seconds"],
                          pace["reserve_seconds"]), (0, 300, 30, 900))
        self.assertNotIn("fixture.csv", str(pace))

    def simulate(self, steps, deadline=3600, reserve=0):
        clock = [0]
        calls = []
        class Pi:
            pid = 42
            returncode = 0
            def __init__(child, command, **options):
                answer, value, child.duration = steps[len(calls)]
                calls.append((clock[0], command[-1], options["env"]["PI_LOCAL_OVERNIGHT_RESERVE"]))
                self.append(*observation(value), dict(type="message", message=dict(
                    role="assistant", stopReason="stop", content=[dict(type="text", text=answer)])))
            def poll(child):
                clock[0] += child.duration
                child.duration = 0
                return 0
        with patch.object(ov, "resolve_session", return_value=self.resolved), \
                patch.object(ov, "service_ready"), patch.object(ov, "web_session_running", return_value=False), \
                patch.object(ov, "refresh_web_session", return_value="ok"), patch.object(ov, "process_identity", return_value=None), \
                patch.object(ov, "process_rows", return_value=[]), patch.object(ov.signal, "signal"), \
                patch.object(ov.time, "time", side_effect=lambda: clock[0]), \
                patch.object(ov.time, "sleep", side_effect=lambda s: clock.__setitem__(0, clock[0]+s)), \
                patch.object(ov.subprocess, "Popen", Pi):
            controller = ov.Supervisor(self.resolved, self.root, deadline, reserve_seconds=reserve)
            self.addCleanup(lambda: controller.lock.close())
            controller.run()
        return controller.state, calls

    def test_repeat_pivots_then_blocks_despite_rewording(self):
        state, calls = self.simulate([("First", "A", 20), ("Second", "A", 20), ("Third", "A", 20)])
        self.assertEqual(state["result"], "repeated_observations")
        self.assertIn("Change the test", calls[-1][1])
        self.assertEqual([c[0] for c in calls], [0, 25, 345])

    def test_terminal_signal_wins_even_after_pivot(self):
        state, _ = self.simulate([("First", "A", 20), ("Second", "A", 20), ("OVERNIGHT_COMPLETE", "A", 20)])
        self.assertEqual(state["result"], "agent_reported_completion")

    def test_pacing_leaves_time_for_handover(self):
        state, calls = self.simulate([("First", "A", 60), ("Saved", "B", 25)], deadline=190)
        self.assertEqual([(c[0], c[2]) for c in calls], [(0, "30"), (70, "60")])
        self.assertIn("No new investigations", calls[-1][1])
        self.assertEqual(state["result"], "handover_returned")
        self.assertEqual(state["deadline"], 190)

    def test_default_continues_at_original_interval(self):
        self.append(dict(self.mode, id="z", parentId="a", data=dict(cwd=str(self.root), strategy="ultra")))
        state, calls = self.simulate([("First", "A", 20), ("OVERNIGHT_COMPLETE", "A", 20)])
        self.assertNotIn("persistent", state)
        self.assertEqual([c[0] for c in calls], [0, 320])

    def test_hours_long_turn_does_not_spend_remaining_hours_on_handover(self):
        state, calls = self.simulate([("Explored", "A", 13000),
                                      ("OVERNIGHT_COMPLETE", "B", 6000)], deadline=20000)
        self.assertNotIn("No new investigations", calls[1][1])
        self.assertEqual(calls[1][2], "300")
        self.assertEqual(state["persistent"]["estimate_seconds"], 13000)

    def test_resume_preserves_budget_and_pivot_but_honours_stop(self):
        size = self.path.stat().st_size
        saved = dict(self.resolved.as_dict(), deadline=3000, duration_started=10, turns=2, retries=0,
                     phase="idle", session_bytes=size, session_sha256=ov.prefix_digest(self.path, size),
                     reply_hashes=["same","same"],
                     persistent=dict(repeats=1, recent=["digest"], reserve_seconds=90, estimate_seconds=90))
        ov.atomic_json(self.root / "status.json", saved)
        args = ["overnight.py", "_run", "--session-id", "fixture", "--session", str(self.path),
                "--project", str(self.root), "--deadline", "3000", "--resume"]
        with patch("sys.argv", args), patch.object(ov, "resolve_session", return_value=self.resolved), \
                patch.object(ov, "run_dir", return_value=self.root), patch.object(ov.time, "time", return_value=40), \
                patch.object(ov, "process_identity", return_value=None), patch.object(ov, "process_rows", return_value=[]), \
                patch.object(ov.Supervisor, "run", autospec=True) as launch:
            ov.main()
            state = launch.call_args.args[0].state
            self.assertEqual((state["persistent"], state["deadline"]), (saved["persistent"], 3000))
            self.assertEqual(state["reply_hashes"], saved["reply_hashes"])
            (self.root / "stop-requested").touch()
            with self.assertRaisesRegex(ValueError, "stop request"):
                ov.main()
            launch.assert_called_once()

    def test_pause_has_no_automatic_restart_and_does_not_extend_time(self):
        target = self.root / 'run'
        target.mkdir()
        (target / 'pause-requested').touch()
        with patch.object(ov, 'resolve_session', return_value=self.resolved), \
             patch.object(ov, 'service_ready'), patch.object(ov, 'process_rows', return_value=[]), \
             patch.object(ov, 'process_identity', return_value=None), patch.object(ov.signal,'signal'), \
             patch.object(ov.time, 'time', return_value=100), patch.object(ov.Supervisor,'launch_turn') as turn:
            supervisor = ov.Supervisor(self.resolved, target, 200)
            self.addCleanup(lambda: supervisor.lock.close())
            self.assertEqual(supervisor.run(), 0)
            turn.assert_not_called()
            self.assertEqual(supervisor.state['phase'], 'paused')
            self.assertEqual(ov.resume_state(self.resolved, target)['deadline'], 200)
            with patch.object(ov.time, 'time', return_value=201), self.assertRaisesRegex(ValueError, 'expired'):
                ov.resume_state(self.resolved, target)
            self.append(dict(type='message', id='change'))
            with self.assertRaisesRegex(ValueError, 'changed'):
                ov.resume_state(self.resolved, target)

    def checkpoint(self, phase):
        size = self.path.stat().st_size
        saved = dict(self.resolved.as_dict(), deadline=3000, duration_started=10, turns=2, retries=0,
                     phase=phase, session_bytes=size, session_sha256=ov.prefix_digest(self.path, size),
                     session_offset=size, result="operator_paused" if phase == "paused" else None)
        ov.atomic_json(self.root / "status.json", saved)

    def test_interrupted_turn_accepts_partial_work_but_not_terminal_reply_or_changed_brief(self):
        with patch.object(ov, "process_identity", return_value=None), patch.object(ov, "process_rows", return_value=[]), \
                patch.object(ov.time, "time", return_value=40):
            self.checkpoint("agent_running")
            self.append(dict(message=dict(role="user", content=ov.RECOVER + ov.OBJECTIVE + "\nSupervisor deadline later")))
            self.append(*observation("partial"))
            self.assertEqual(ov.resume_state(self.resolved, self.root)["deadline"], 3000)
            self.append(dict(message=dict(role="assistant", stopReason="stop", content=[dict(type="text",text="OVERNIGHT_COMPLETE")])))
            with self.assertRaisesRegex(ValueError,"Terminal reply"):
                ov.resume_state(self.resolved, self.root)
            self.checkpoint("agent_running")
            self.append(dict(message=dict(role="user", content="Different objective")))
            with self.assertRaisesRegex(ValueError,"Brief changed"):
                ov.resume_state(self.resolved, self.root)
            self.checkpoint("idle")
            self.append(*observation("unexpected"))
            with self.assertRaisesRegex(ValueError,"changed"):
                ov.resume_state(self.resolved, self.root)

    def test_periodic_snapshot_cannot_hide_a_changed_brief(self):
        with patch.object(ov, "process_identity", return_value=None), patch.object(ov, "process_rows", return_value=[]), \
                patch.object(ov.time, "time", return_value=40):
            for change in [dict(type="context_edit", targetId="a", replacement=None),
                           dict(message=dict(role="user", content="Stop and check with me."))]:
                self.checkpoint("agent_running")
                supervisor = ov.Supervisor(self.resolved, self.root, 3000)
                supervisor.state = json.loads(supervisor.state_path.read_text())
                self.append(*observation("partial"), change)
                supervisor.save_snapshot()
                with self.assertRaisesRegex(ValueError, "Brief changed"):
                    ov.resume_state(self.resolved, self.root)

    def test_no_replacement_deadline_and_cancellation_is_final(self):
        args = argparse.Namespace(session_id="fixture", hours=10, interval=300, action="start")
        with patch.object(ov, "process_identity", return_value=None), patch.object(ov, "process_rows", return_value=[]), \
                patch.object(ov, "service_ready"), patch.object(ov, "resolve_session", return_value=self.resolved), \
                patch.object(ov, "run_dir", return_value=self.root), patch.object(ov.time, "time", return_value=40), \
                patch.object(ov.subprocess, "Popen") as launch, contextlib.redirect_stdout(io.StringIO()):
            for phase in ("paused", "idle"):
                self.checkpoint(phase)
                with self.assertRaisesRegex(ValueError, "resume"):
                    ov.start(args)
                with patch("sys.argv", ["overnight.py","stop","--session-id","fixture","--json"]):
                    self.assertEqual(ov.main(), 0)
                with self.assertRaisesRegex(ValueError, "stop request"):
                    ov.resume_state(self.resolved, self.root)
            launch.assert_not_called()

    def test_hidden_cli_arguments_require_a_project_check(self):
        rows = [(3, 1, "pi")]
        self.assertTrue(ov.session_in_use(self.resolved, [(3, 1, "pi --session-id fixture")]))
        with patch.object(ov.subprocess, "run") as probe:
            probe.return_value.stdout = probe.return_value.stderr = b""
            probe.return_value.returncode = 0
            self.assertTrue(ov.session_in_use(self.resolved, rows))
            self.assertEqual(probe.call_args.args[0][-1], str(self.root))
            probe.return_value.returncode = 1
            self.assertFalse(ov.session_in_use(self.resolved, rows))
            probe.return_value.stdout = b"p3\nfcwd\n"
            self.assertTrue(ov.session_in_use(self.resolved, rows))
            probe.side_effect = OSError()
            self.assertTrue(ov.session_in_use(self.resolved, rows))

    def test_conflicting_session_writer_prevents_launch(self):
        rows = [(3,1,"pi --session " + str(self.path))]
        with patch.object(ov, "resolve_session", return_value=self.resolved), \
                patch.object(ov, "service_ready"), patch.object(ov, "process_rows", return_value=rows), \
                patch.object(ov.signal,"signal"), patch.object(ov.time,"time",return_value=40), \
                patch.object(ov.Supervisor, "launch_turn") as launch:
            supervisor = ov.Supervisor(self.resolved, self.root, 200)
            self.addCleanup(lambda: supervisor.lock.close())
            self.assertEqual(supervisor.run(), 1)
            self.assertEqual(supervisor.state["result"], "session_in_use")
            launch.assert_not_called()
