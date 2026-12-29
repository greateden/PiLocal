"""Replay the elapsed-budget failure with synthetic Pi entries and no service."""
from datetime import datetime
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import overnight


class BudgetTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.path = self.root / "fixture.jsonl"
        self.sent = "2026-01-01T00:00:00.000Z"
        self.started = datetime.fromisoformat(self.sent.replace("Z", "+00:00")).timestamp() + 5
        self.text = ("Run a bounded investigation.\nYou have up to nine hours of elapsed time. Record the start time\n"
                     "and deadline. Reserve the final 45 minutes for independent\nverification.")
        self.entry = dict(id="a", parentId=None, type="message", timestamp=self.sent,
                          message=dict(role="user", content=[dict(type="text", text=self.text)]))

    def budget(self, *rows, hours=10, delay=0):
        self.path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        return overnight.brief_budget(self.path, self.started + delay, hours)

    def test_web_time_counts_and_no_prompt_can_extend_operator_limit(self):
        deadline = self.started - 5 + 9 * 3600
        self.assertEqual(self.budget(self.entry), (deadline, 2700))
        self.assertEqual(self.budget(self.entry, delay=16000), (deadline, 2700))
        self.assertEqual(self.budget(self.entry, hours=7), (self.started + 7*3600, 2700))
        with self.assertRaisesRegex(ValueError, "expired"):
            self.budget(self.entry, delay=9*3600)

    def test_ignored_sources_and_forks(self):
        fallback = (self.started + 36000, 0)
        tool = dict(self.entry, id="t", parentId="a", message=dict(role="toolResult", content=self.text))
        user = dict(self.entry, message=dict(role="user", content="Try a new question"))
        self.assertEqual(self.budget(user, tool), fallback)
        self.assertEqual(self.budget(user, dict(self.entry, id="b", parentId="a"), tool), fallback)
        self.assertEqual(self.budget(self.entry, dict(user, id="new", parentId="a")), fallback)
        self.assertEqual(self.budget(dict(user, message=dict(role="user", content="Example\n```\n"+self.text))), fallback)
        correction = dict(type="context_edit", id="e", targetId="a", parentId="a", replacement=None)
        self.assertEqual(self.budget(self.entry, correction), fallback)
        correction["replacement"] = {"content":"You have up to 1.5 hours."}
        self.assertEqual(self.budget(self.entry, correction), (self.started - 5 + 5400, 0))
        continuation = dict(id="c", type="message", parentId="a", message=dict(role="user",
            content=overnight.OBJECTIVE + "\nSupervisor deadline 08:08 UTC."))
        self.assertEqual(self.budget(self.entry, continuation), self.budget(self.entry))

    def test_last_launch_requests_handover_once_without_claiming_scientific_completion(self):
        deadline, reserve = self.budget(self.entry)
        trace = self.root / "agent.log"
        trace.write_text('{"type":"compaction_start"}\n{"type":"compaction_end","result":{"summary":"previous"}}\n')
        # The last launch was less than four minutes before consolidation.
        now = deadline - reserve - 231
        resolved = overnight.ResolvedSession("sim", self.path, self.root, str(self.root))
        prompts = []

        class Child:
            pid = 10
            returncode = 0

            def __init__(self, args, **options):
                if prompts:
                    raise AssertionError("restarted after handover")
                prompts.append((args[-1], options["env"]))
                # Pi can hit the cap again after a successful final message.
                options["stdout"].write(b'{"type":"compaction_start"}\n{"type":"compaction_end","errorMessage":"limit"}\n' * 5)
                with resolved.session.open("a") as output:
                    print(json.dumps({"type":"message","message":{"role":"assistant","stopReason":"stop",
                          "content":[{"type":"text","text":"Unresolved. Saved the null."}]}}), file=output)

            def poll(self):
                return self.returncode

        with patch.object(overnight, "service_ready"), patch.object(overnight, "resolve_session", return_value=resolved), \
                patch.object(overnight, "refresh_web_session", return_value="rebuilt"), patch.object(overnight, "process_rows", return_value=[]), \
                patch.object(overnight, "web_session_running", return_value=False), patch.object(overnight.signal, "signal"), \
                patch.object(overnight.time, "time", return_value=now), patch.object(overnight, "process_identity", return_value=None), \
                patch.object(overnight.subprocess, "Popen", Child):
            controller = overnight.Supervisor(resolved, self.root, deadline, reserve_seconds=reserve)
            self.addCleanup(lambda: controller.lock.close())
            self.assertEqual(controller.run(), 0)
        self.assertEqual(controller.state["result"], "handover_returned")
        self.assertEqual(controller.state["turn_activity"]["compactions"], 0)
        self.assertEqual(controller.state["compaction_events"], dict(attempts=5, saved=0, failed=5, aborted=0))
        self.assertEqual(len(prompts), 1)
        prompt, env = prompts[0]
        self.assertIn("2026-01-01 09:00:00 UTC", prompt)
        self.assertIn("No new investigations", prompt)
        self.assertEqual(env["PI_LOCAL_OVERNIGHT_SESSION"], "sim")
        self.assertEqual(env["PI_LOCAL_OVERNIGHT_RESERVE"], "2700")
        self.assertEqual(float(env["PI_LOCAL_OVERNIGHT_UNTIL"]), deadline)

    def test_interrupted_summary_is_never_counted_as_saved(self):
        self.path.write_text('{"type":"compaction_start"}\n{"type":"compaction_end","aborted":true}\n'
                             '{"type":"compaction_start"}\n')
        self.assertEqual(overnight.compaction_events(self.path, 0), dict(attempts=2, saved=0, failed=0, aborted=1))
        with self.path.open("a") as output:
            output.write('{"type":"compaction_end",')
        self.assertIsNone(overnight.compaction_events(self.path, 0))


class ResearchDisposition(unittest.TestCase):
    def test_consolidating_does_not_certify_completion(self):
        def signal(text, reason="stop", code=0):
            return overnight.final_signal([dict(message=dict(role="assistant", stopReason=reason,
                content=[dict(type="text",text=text)]))], code)
        line = "OVERNIGHT_CONSOLIDATED: additional copies cannot distinguish the mechanisms"
        self.assertIsNone(signal(line))
        self.assertIsNone(signal("Evidence\nOVERNIGHT_CONSOLIDATED: "))
        self.assertIsNone(signal("Evidence\n"+line+"\nMore work"))
        self.assertIsNone(signal("Evidence\n"+line, "length"))
        self.assertIsNone(signal("Evidence\n"+line, code=1))
        self.assertEqual(signal("Evidence\n"+line), "consolidated")

    def test_coverage_not_outcomes(self):
        rows = [dict(type="message",message=dict(role="toolResult",toolName="research_check",
                details=dict(scientificCheck=dict(status=status)))) for status in ["verified","partial","contradicted","unresolved", None]]
        activity = overnight.turn_activity(rows)
        self.assertEqual(activity["outcomes"], 0)
        self.assertEqual(list(activity["checks"].values()), [1]*5)
