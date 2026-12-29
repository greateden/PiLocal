"""Offline controller safety checks; no Pi requests or process signals."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import overnight


class OvernightTests(unittest.TestCase):
    def test_healthy_scientific_process_is_observed_not_touched(self):
        rows = [(35309, 1, "python scripts/transcribe.py --output local/work/run/output.jsonl"),
                (35195, 35309, "sh local/work/run_eval_primary.sh finetuned")]
        with patch.object(overnight.os, "kill", side_effect=AssertionError("must not signal")) as kill:
            found = overnight.scientific_processes(rows)
        self.assertEqual([entry["pid"] for entry in found], [35309, 35195])
        kill.assert_not_called()

    def test_idle_agent_is_continued_but_live_child_is_never_stalled(self):
        self.assertEqual(overnight.activity_state(False, [], 0), "idle")
        self.assertEqual(overnight.activity_state(True, ["python scripts/transcribe.py"], 99999), "working")
        self.assertEqual(overnight.activity_state(True, ["sleep 3600"], 99999), "working")
        self.assertEqual(overnight.activity_state(True, [], overnight.STALL_SECONDS), "stalled")

    def test_recovery_is_bounded_and_terminal_conditions_win(self):
        args = dict(now=100, deadline=1000, stopped=False, complete=False, blocked=False)
        self.assertEqual(overnight.decision(**args, retries=0, returncode=1), "retry")
        self.assertEqual(overnight.decision(**args, retries=2, returncode=1), "failed")
        self.assertEqual(overnight.decision(**args, retries=3, returncode=0), "continue")
        self.assertEqual(overnight.decision(**{**args, "complete": True}, retries=0), "complete")
        self.assertEqual(overnight.decision(**{**args, "blocked": True}, retries=0), "blocked")
        self.assertEqual(overnight.decision(**{**args, "stopped": True}, retries=0), "stopped")
        self.assertEqual(overnight.decision(**{**args, "now": 1000}, retries=0), "runtime_limit")

    def test_duplicate_requests_are_held_while_pi_web_owns_session(self):
        class Response:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *_): pass
            def read(self): return b'{"runningSessionIds":["session-1"]}'
        with patch.object(overnight, "urlopen", return_value=Response()):
            self.assertTrue(overnight.web_session_running("session-1"))
            self.assertFalse(overnight.web_session_running("session-2"))

    def test_repeated_agent_output_and_context_exhaustion_stop(self):
        self.assertTrue(overnight.repeated_turns(["same", "same", "same"]))
        self.assertFalse(overnight.repeated_turns(["one", "two", "three"]))
        self.assertEqual(overnight.terminal_reason([
            {"message": {"role": "assistant", "stopReason": "length"}}]), "output_limit")
        self.assertEqual(overnight.terminal_reason([
            {"message": {"role": "assistant", "stopReason": "error",
                         "errorMessage": "context window exceeded"}}]), "context_exhausted")

    def test_only_an_explicit_successful_final_reply_can_stop_work(self):
        def row(text, reason="stop"):
            return {"message": {"role": "assistant", "stopReason": reason,
                                "content": [{"type": "text", "text": text}]}}
        done = row("Evidence saved.\nOVERNIGHT_COMPLETE\n")
        self.assertEqual(overnight.final_signal([done], 0), "complete")
        self.assertEqual(overnight.final_signal([row("OVERNIGHT_GLOBAL_BLOCKED: approval required")], 0), "blocked")
        self.assertIsNone(overnight.final_signal([done], 1))
        for rows in [
            [row("Not `OVERNIGHT_COMPLETE`: controls missing.")],
            [row("OVERNIGHT_GLOBAL_BLOCKED:  ")],
            [row("OVERNIGHT_COMPLETE", "toolUse")],
            [row("OVERNIGHT_COMPLETE", "length")],
            [row("OVERNIGHT_COMPLETE", "error")],
            [row("OVERNIGHT_COMPLETE", "aborted")],
            [done, row("New work remains.")],
            [done, {"message": {"role": "user", "content": "continue"}}],
            [row("OVERNIGHT_COMPLETE\nBut still checking.")],
            [row("OVERNIGHT_BLOCKED: one local issue")],
            [row("```\nOVERNIGHT_COMPLETE\n```")],
            [],
        ]:
            with self.subTest(rows=rows):
                self.assertIsNone(overnight.final_signal(rows, 0))

    def test_session_continuation_reads_only_new_appended_entries(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "session.jsonl"
            path.write_text('{"type":"header"}\n')
            offset = path.stat().st_size
            with path.open("a") as stream:
                stream.write('{"message":{"role":"assistant","content":[{"type":"text","text":"continued"}]}}\n')
            rows = overnight.session_entries(path, offset)
        self.assertEqual(overnight.assistant_text(rows), ["continued"])


if __name__ == "__main__":
    unittest.main()
