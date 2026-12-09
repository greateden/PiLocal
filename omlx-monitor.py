"""Numeric telemetry for the pinned oMLX 0.8.6rc1 scheduler."""

import os
import re
from collections import deque
from contextvars import ContextVar
from functools import wraps
from threading import Lock
from time import monotonic, perf_counter

# Match the CLI's headless import path.
os.environ["OMLX_HEADLESS"] = "1"

from fastapi import HTTPException, Request

from omlx import __version__
from omlx.cli import main
from omlx.engine_core import EngineCore
from omlx.scheduler import Scheduler
from omlx.server import app

request_ref = ContextVar("controller_request", default=None)
refs = {}
completed = deque(maxlen=256)
lock = Lock()
snapshot = {"sequences": [], "accepted": 0}
accepted = 0


def rate_since_first(count, first, last):
    if count > 1 and last > first:
        return (count - 1) / (last - first)
    return None


def instrument():
    original_add = EngineCore.add_request
    original_step = Scheduler.step
    external_prefill = Scheduler._do_external_prefill

    def record_prefill(scheduler, req, tokens, seconds):
        prev_tokens, prev_seconds = getattr(req, "pi_prefill", (0, 0.0))
        req.pi_prefill = prev_tokens + tokens, prev_seconds + seconds
        if not hasattr(scheduler, "pi_prefill_by_id"):
            scheduler.pi_prefill_by_id = {}
        scheduler.pi_prefill_by_id[req.request_id] = req.pi_prefill

    def sequence(req, phase):
        prefill = getattr(req, "pi_prefill", None)
        return {
            "id": req.request_id, "phase": phase, "input": req.num_prompt_tokens,
            "output": req.num_output_tokens,
            "cached": max(0, req.cached_tokens - req.prefill_resumed_tokens),
            "prefill": prefill[0] / prefill[1] if prefill and prefill[1] else None,
            "started": req.arrival_time,
        }

    @wraps(external_prefill)
    def prefill(scheduler, req, tokens, *args, **kwargs):
        global snapshot
        count = len(tokens) - 1  # The scheduler passes the last token to decode.
        if count <= 0:
            return external_prefill(scheduler, req, tokens, *args, **kwargs)
        previous = snapshot
        snapshot = {"accepted": accepted, "sequences": [
            *[row for row in snapshot["sequences"] if row["id"] != req.request_id],
            sequence(req, "prefill"),
        ]}
        start = perf_counter()
        try:
            result = external_prefill(scheduler, req, tokens, *args, **kwargs)
            record_prefill(scheduler, req, count, perf_counter() - start)
            return result
        finally:
            snapshot = previous

    @wraps(original_add)
    async def add(core, *args, **kwargs):
        ref = request_ref.get()
        rid = kwargs.get("request_id")
        if ref and rid:
            refs[rid] = ref
        result = await original_add(core, *args, **kwargs)
        if ref:
            refs[result] = ref
        return result

    def measure_forward(method, packed):
        @wraps(method)
        def forward(scheduler, plan_or_plans):
            start = perf_counter()
            result = method(scheduler, plan_or_plans)
            seconds = perf_counter() - start
            plans = plan_or_plans if packed else [plan_or_plans]
            for plan in plans:
                if plan.helper:
                    continue
                record_prefill(scheduler, plan.state.request, plan.tokens, seconds)
            return result
        return forward

    @wraps(original_step)
    def step(scheduler):
        global snapshot, accepted
        output = original_step(scheduler)
        # Per-request state holds numbers only and is pruned against the
        # scheduler after every step, including aborts and resets.
        work = getattr(scheduler, "pi_decode", {})
        prefill_by_id = getattr(scheduler, "pi_prefill_by_id", {})
        for event in output.outputs:
            rid = event.request_id
            count, first, last = work.get(rid, (0, 0.0, 0.0))
            token_at = event.generated_until
            if token_at is not None:
                if event.completion_tokens < count:
                    count, first, last = 0, 0.0, 0.0
                accepted += max(0, event.completion_tokens - count)
                count = event.completion_tokens
                first = first or token_at
                last = token_at
                work[rid] = count, first, last
            if event.finished and event.finish_reason in {"stop", "length"}:
                # A terminal event can carry zero new tokens (EOS).
                prefill = prefill_by_id.get(rid)
                with lock:
                    completed.append({
                        "id": rid, "at": monotonic(), "input": event.prompt_tokens,
                        "output": event.completion_tokens, "cached": event.cached_tokens,
                        "decode": rate_since_first(count, first, last),
                        "prefill": prefill[0] / prefill[1] if prefill and prefill[1] else None,
                        "prefillTokens": prefill[0] if prefill else None,
                        "prefillSeconds": prefill[1] if prefill else None,
                        "decodeSeconds": last - first if last > first else None,
                    })

        rows = []
        prefill_by_id.clear()
        for phase, requests in (
            ("engine wait", scheduler.waiting),
            ("prefill", scheduler.prefilling),
            ("decode", scheduler.running.values()),
        ):
            for req in requests:
                rid = req.request_id
                prefill = getattr(req, "pi_prefill", None)
                if prefill:
                    prefill_by_id[rid] = prefill
                rows.append(sequence(req, phase))
        scheduler.pi_decode = {row["id"]: work[row["id"]] for row in rows if row["id"] in work}
        snapshot = {"sequences": rows, "accepted": accepted}
        return output

    EngineCore.add_request = add
    Scheduler.step = step
    Scheduler._do_external_prefill = prefill
    Scheduler._forward_prefill_chunk = measure_forward(Scheduler._forward_prefill_chunk, False)
    Scheduler._forward_packed_prefill = measure_forward(Scheduler._forward_packed_prefill, True)


class Correlate:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("path") != "/v1/chat/completions" or scope.get("method") != "POST":
            return await self.app(scope, receive, send)
        raw = dict(scope["headers"]).get(b"x-request-id", b"")
        ref = raw.decode("ascii") if re.fullmatch(rb"[a-f0-9-]{36}", raw) else None
        token = request_ref.set(ref)
        try:
            return await self.app(scope, receive, send)
        finally:
            request_ref.reset(token)
            for rid in list(refs):
                if refs[rid] == ref:
                    del refs[rid]


@app.get("/_pi_monitor", include_in_schema=False)
async def monitor(request: Request):
    port = request.scope["server"][1]
    if request.headers.get("host") != f"127.0.0.1:{port}" or "origin" in request.headers:
        raise HTTPException(status_code=403)
    now = monotonic()
    live = snapshot
    with lock:
        done = list(completed)
    return {
        "sequences": [
            {**row, "ref": refs.get(row["id"]), "elapsed": max(0, now - row["started"])}
            for row in live["sequences"]
        ],
        "accepted": live["accepted"],
        "completed": [{**row, "age": max(0, now - row["at"])} for row in done],
    }


if __name__ == "__main__":
    # Leave normal serving available if the installed build is replaced.
    if __version__ == "0.8.6rc1":
        instrument()
        app.add_middleware(Correlate)
    main()
