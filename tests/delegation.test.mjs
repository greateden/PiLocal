import assert from "node:assert/strict";
import { test } from "node:test";
import extension from "../src/delegation.ts";

function harness() {
  const handlers = new Map();
  const commands = new Map();
  const tools = new Map();
  const branches = new Map();
  const activeTools = new Map();
  let currentSession = "";
  const pi = {
    on(name, handler) { handlers.set(name, handler); },
    registerCommand(name, command) { commands.set(name, command); },
    registerTool(tool) { tools.set(tool.name, tool); },
    getActiveTools() { return activeTools.get(currentSession) ?? ["read", "research_collaboration"]; },
    setActiveTools(names) { activeTools.set(currentSession, names); },
    appendEntry(customType, data) {
      branches.get(currentSession).push({ type: "custom", customType, data });
    },
    sendUserMessage() {},
  };
  extension(pi);
  const context = (id, cwd = "/tmp") => ({
    cwd,
    model: { provider: "pi-local", id: "flash" },
    sessionManager: {
      getSessionId: () => id,
      getSessionFile: () => "/tmp/" + id + ".jsonl",
      getBranch: () => branches.get(id),
    },
    ui: { notify() {}, setStatus() {} },
  });
  const inSession = (id, callback, cwd = "/tmp") => {
    currentSession = id;
    branches.has(id) || branches.set(id, []);
    return callback(context(id, cwd));
  };
  return { handlers, commands, tools, branches, activeTools, inSession };
}

const toolPayload = () => ({ tools: [
  { function: { name: "delegate_qwen", parameters: {} } },
  { function: { name: "research_collaboration", parameters: {} } },
] });
const workspaceToolPayload = () => ({ tools: [
  { function: { name: "read", parameters: {} } },
  { function: { name: "bash", parameters: {} } },
  { function: { name: "edit", parameters: {} } },
  ...toolPayload().tools,
] });

test("Flash requests carry the project root with session affinity", () => {
  const h = harness();
  const first = {};
  const second = {};
  h.inSession("shared-session", (ctx) => h.handlers.get("before_provider_headers")({ headers: first }, ctx),
    "/tmp/project-a");
  h.inSession("shared-session", (ctx) => h.handlers.get("before_provider_headers")({ headers: second }, ctx),
    "/tmp/project-b");

  assert.equal(first["x-session-affinity"], "shared-session");
  assert.equal(second["x-session-affinity"], "shared-session");
  assert.equal(first["x-pi-project"], "/tmp/project-a");
  assert.equal(second["x-pi-project"], "/tmp/project-b");
});

test("Flash and Qwen preserve Unicode and trailing spaces in project affinity", async t => {
  const h = harness();
  const path = "/tmp/試驗 100% ";
  const ctx = h.inSession("unicode", c => c, path);
  const headers = {};
  h.handlers.get("before_provider_headers")({ headers }, ctx);
  const expected = "utf8:" + encodeURIComponent(path);
  assert.equal(new Headers(headers).get("x-pi-project"), expected);
  h.handlers.get("before_agent_start")({ prompt: "Use Qwen4 to check the arithmetic." }, ctx);
  t.mock.method(globalThis, "fetch", async (_, init) => {
    assert.equal(new Headers(init.headers).get("x-pi-project"), expected);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "42" } }] });
  });
  await h.tools.get("delegate_qwen").execute("one", { task: "6 * 7" }, undefined, undefined, ctx);
});

test("session opt-in survives compaction and restoration without leaking to another session", () => {
  const h = harness();
  h.inSession("sample", (ctx) => h.commands.get("qwen-auto").handler("on", ctx));
  h.branches.get("sample").push({ type: "compaction", summary: "restored history" });

  h.inSession("sample", (ctx) => h.handlers.get("before_agent_start")({ prompt: "Continue the bounded research." }, ctx));
  assert.ok(h.activeTools.get("sample").includes("delegate_qwen"));
  const autonomous = h.inSession("sample", (ctx) => h.handlers.get("before_provider_request")(
    { payload: toolPayload() }, ctx));
  assert.ok(autonomous.tools.some((item) => item.function.name === "delegate_qwen"));
  assert.ok(autonomous.tools.some((item) => item.function.name === "research_collaboration"));
  assert.equal(autonomous.tool_choice, undefined);

  h.inSession("psycholinguistics", (ctx) => h.handlers.get("before_agent_start")({ prompt: "Continue." }, ctx));
  assert.ok(!h.activeTools.get("psycholinguistics").includes("delegate_qwen"));
});

test("explicit Qwen4 requests force local Qwen without changing the tool schema", () => {
  const h = harness();
  const prompt = "Delegate bounded arithmetic to local Qwen4 through Pi: calculate 17 + 25.";
  h.inSession("psycholinguistics", (ctx) => h.handlers.get("input")({ source: "interactive", text: prompt }, ctx));
  h.inSession("psycholinguistics", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  const routed = h.inSession("psycholinguistics", (ctx) => h.handlers.get("before_provider_request")(
    { payload: toolPayload() }, ctx));

  assert.deepEqual(routed.tools.map((item) => item.function.name), ["delegate_qwen", "research_collaboration"]);
  assert.equal(routed.tool_choice.function.name, "delegate_qwen");
  const definition = h.tools.get("delegate_qwen");
  assert.equal(definition.defaultActive, false);
  assert.deepEqual(definition.parameters.required, ["task"]);
  assert.equal(definition.parameters.properties.task.type, "string");
  assert.equal(definition.parameters.properties.context.type, "string");
});

test("local intent survives negation of hosted tools and prompt-only CLI starts", () => {
  const h = harness();
  const prompt = "Use the local Qwen4 delegation tool for this task. Do not use research_collaboration or any hosted service.";
  h.inSession("prompt-only", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  const routed = h.inSession("prompt-only", (ctx) => h.handlers.get("before_provider_request")(
    { payload: toolPayload() }, ctx));

  assert.ok(h.activeTools.get("prompt-only").includes("delegate_qwen"));
  assert.equal(routed.tool_choice.function.name, "delegate_qwen");
  assert.equal(routed.parallel_tool_calls, false);
});

test("research requests can inspect source files before Qwen receives a task", () => {
  const h = harness();
  const prompt = "Read experiment.csv and protocol.txt first. Then delegate to Qwen4 in parallel; verify its analysis.";
  h.inSession("research", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  const first = h.inSession("research", (ctx) => h.handlers.get("before_provider_request")(
    { payload: workspaceToolPayload() }, ctx));
  assert.equal(first.tool_choice, undefined);
  assert.ok(first.tools.some((item) => item.function.name === "read"));
  assert.ok(first.tools.some((item) => item.function.name === "delegate_qwen"));
});

test("delegated work disables hidden reasoning, rejects truncated and abnormal finishes", async () => {
  const h = harness();
  const prompt = "Use Qwen4 to audit the observed counts.";
  h.inSession("output", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  const originalFetch = globalThis.fetch;
  let finish = "length";
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/status")) return new Response(JSON.stringify({ phase: "flash ready" }));
    const body = JSON.parse(init.body);
    assert.equal(body.max_tokens, 8192);
    assert.equal(body.enable_thinking, false);
    assert.equal(body.model, "qwen");
    assert.deepEqual(body.messages.map(m => m.role), ["system", "user"]);
    assert.equal(body.tools, undefined);
    calls++;
    return new Response(JSON.stringify({ choices: [{ finish_reason: finish,
      message: { content: "A partial but plausible-looking answer" } }] }));
  };
  try {
    const run = (id) => h.tools.get("delegate_qwen").execute(id,
      { task: "Check the observed counts." }, undefined, undefined, h.inSession("output", (ctx) => ctx));
    await assert.rejects(run("length"), /输出上限/);
    h.inSession("output", (ctx) => h.handlers.get("turn_start")({}, ctx));
    finish = "content_filter";
    await assert.rejects(run("abnormal"), /没有正常完成/);
    assert.equal(calls, 2);
    await assert.rejects(run("no-third-try"), /failed twice/);
  } finally { globalThis.fetch = originalFetch; }
});

test("an explicit denial of local Qwen does not expose the delegation tool", () => {
  const h = harness();
  const prompt = "Do not use local Qwen4 for this task.";
  h.inSession("deny-local", (ctx) => h.handlers.get("input")({ source: "interactive", text: prompt }, ctx));
  h.inSession("deny-local", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  assert.ok(!h.activeTools.get("deny-local").includes("delegate_qwen"));
});

test("an explicit parallel-work request routes locally and permits independent concurrent tasks", () => {
  const h = harness();
  const prompt = "Pursue the strongest publication avenues in parallel, prioritising two independent tasks.";
  h.inSession("parallel-request", (ctx) => h.handlers.get("input")({ source: "interactive", text: prompt }, ctx));
  h.inSession("parallel-request", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  const routed = h.inSession("parallel-request", (ctx) => h.handlers.get("before_provider_request")(
    { payload: toolPayload() }, ctx));

  assert.equal(routed.tool_choice.function.name, "delegate_qwen");
  assert.equal(routed.parallel_tool_calls, true);
  assert.deepEqual(routed.tools.map((item) => item.function.name), ["delegate_qwen", "research_collaboration"]);
});

test("local delegation resumes after parallel results, preserves later tools, and permits another delegation", async () => {
  const h = harness();
  const prompt = "Use local Qwen4 for two independent computations in two parallel tool calls, then inspect the results, use a later tool, delegate one follow-up check, and finish.";
  h.inSession("parallel-local", (ctx) => h.handlers.get("input")({ source: "interactive", text: prompt }, ctx));
  h.inSession("parallel-local", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  const firstRequest = h.inSession("parallel-local", (ctx) => h.handlers.get("before_provider_request")(
    { payload: workspaceToolPayload() }, ctx));
  assert.equal(firstRequest.parallel_tool_calls, true);
  assert.equal(firstRequest.tool_choice.function.name, "delegate_qwen");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => String(input).endsWith("/status")
    ? new Response(JSON.stringify({ phase: "flash ready", suspension: { paused: false, roles: [] } }))
    : new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "done" } }] }));
  try {
    await Promise.all([
      h.tools.get("delegate_qwen").execute("parallel-1", { task: "Calculate 1234 × 5678." }, undefined, undefined,
        h.inSession("parallel-local", (ctx) => ctx)),
      h.tools.get("delegate_qwen").execute("parallel-2", { task: "Calculate 2^20 + 17." }, undefined, undefined,
        h.inSession("parallel-local", (ctx) => ctx)),
    ]);

    h.inSession("parallel-local", (ctx) => h.handlers.get("turn_start")({ turnIndex: 1 }, ctx));
    const resumed = h.inSession("parallel-local", (ctx) => h.handlers.get("before_provider_request")(
      { payload: { ...workspaceToolPayload(), tool_choice: firstRequest.tool_choice } }, ctx));
    assert.equal(resumed.tool_choice, "auto");
    assert.ok(resumed.tools.some((item) => item.function.name === "read"));
    assert.ok(resumed.tools.some((item) => item.function.name === "research_collaboration"));
    assert.ok(resumed.tools.some((item) => item.function.name === "delegate_qwen"));

    // After reasoning or using read/bash, Flash can still choose a later Qwen check.
    await h.tools.get("delegate_qwen").execute("parallel-3", { task: "Verify the two computed values independently." },
      undefined, undefined, h.inSession("parallel-local", (ctx) => ctx));
    h.inSession("parallel-local", (ctx) => h.handlers.get("turn_start")({ turnIndex: 2 }, ctx));
    const afterFollowup = h.inSession("parallel-local", (ctx) => h.handlers.get("before_provider_request")(
      { payload: { ...workspaceToolPayload(), tool_choice: "auto" } }, ctx));
    assert.equal(afterFollowup.tool_choice, "auto");
    assert.ok(afterFollowup.tools.some((item) => item.function.name === "bash"));
    assert.ok(afterFollowup.tools.some((item) => item.function.name === "delegate_qwen"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the explicit delegation limit hides only Qwen after four calls", async () => {
  const h = harness();
  const prompt = "Use local Qwen4 for this bounded check.";
  h.inSession("bounded-local", (ctx) => h.handlers.get("input")({ source: "interactive", text: prompt }, ctx));
  h.inSession("bounded-local", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => String(input).endsWith("/status")
    ? new Response(JSON.stringify({ phase: "flash ready", suspension: { paused: false, roles: [] } }))
    : new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "done" } }] }));
  try {
    for (let index = 1; index <= 4; index++) {
      if (index > 1) h.inSession("bounded-local", (ctx) => h.handlers.get("turn_start")({ turnIndex: index }, ctx));
      await h.tools.get("delegate_qwen").execute("bounded-" + index, { task: "Distinct bounded check " + index },
        undefined, undefined, h.inSession("bounded-local", (ctx) => ctx));
    }
    const capped = h.inSession("bounded-local", (ctx) => h.handlers.get("before_provider_request")(
      { payload: workspaceToolPayload() }, ctx));
    assert.deepEqual(capped.tools.map((item) => item.function.name), ["read", "bash", "edit", "research_collaboration"]);
    assert.equal(capped.tool_choice, undefined);
    h.inSession("bounded-local", (ctx) => h.handlers.get("turn_start")({ turnIndex: 5 }, ctx));
    await assert.rejects(h.tools.get("delegate_qwen").execute("bounded-5", { task: "Distinct bounded check 5" },
      undefined, undefined, h.inSession("bounded-local", (ctx) => ctx)), /次数上限/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("hosted approval keeps generic parallel work on the hosted path", () => {
  const h = harness();
  const prompt = "APPROVED HOSTED: Run the two independent reviews.\nPursue the work in parallel.";
  h.inSession("hosted-approved", (ctx) => h.handlers.get("input")({ source: "interactive", text: prompt }, ctx));
  h.inSession("hosted-approved", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  assert.ok(!h.activeTools.get("hosted-approved").includes("delegate_qwen"));
  assert.ok(h.activeTools.get("hosted-approved").includes("research_collaboration"));
});

test("autonomous Flash-Next can dispatch independent Qwen tasks concurrently", () => {
  const h = harness();
  h.inSession("parallel", (ctx) => h.commands.get("qwen-auto").handler("on", ctx));
  h.inSession("parallel", (ctx) => h.handlers.get("before_agent_start")({ prompt: "Research these claims." }, ctx));
  const request = h.inSession("parallel", (ctx) => h.handlers.get("before_provider_request")(
    { payload: toolPayload() }, ctx));
  assert.equal(request.parallel_tool_calls, true);
  assert.equal(request.tool_choice, undefined);
  assert.ok(request.tools.some((item) => item.function.name === "research_collaboration"));
});

test("explicit task routing preserves its tool schema while preventing a repeated dispatch", async () => {
  const h = harness();
  const prompt = "Delegate bounded arithmetic to local Qwen4 through Pi: calculate 17 + 25.";
  h.inSession("explicit", (ctx) => h.handlers.get("input")({ source: "interactive", text: prompt }, ctx));
  h.inSession("explicit", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  const first = h.inSession("explicit", (ctx) => h.handlers.get("before_provider_request")(
    { payload: toolPayload() }, ctx));
  assert.equal(first.tool_choice.function.name, "delegate_qwen");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/status")) return new Response(JSON.stringify({ phase: "flash ready", suspension: { paused: false, roles: [] } }));
    return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "42" } }] }));
  };
  try {
    await h.tools.get("delegate_qwen").execute("call-1", { task: "Calculate 17 + 25." }, undefined, undefined,
      h.inSession("explicit", (ctx) => ctx));
  } finally {
    globalThis.fetch = originalFetch;
  }
  h.inSession("explicit", (ctx) => h.handlers.get("turn_start")({ turnIndex: 1 }, ctx));
  const followup = h.inSession("explicit", (ctx) => h.handlers.get("before_provider_request")(
    { payload: { ...toolPayload(), tool_choice: first.tool_choice } }, ctx));
  assert.equal(followup.tool_choice, "auto");
  assert.deepEqual(followup.tools.map((item) => item.function.name), ["delegate_qwen", "research_collaboration"]);
});

test("equivalent Qwen failures surface and stop after two attempts", async () => {
  const h = harness();
  const prompt = "Delegate bounded arithmetic to local Qwen4 through Pi: calculate 17 + 25.";
  h.inSession("retry-limit", (ctx) => h.handlers.get("input")({ source: "interactive", text: prompt }, ctx));
  h.inSession("retry-limit", (ctx) => h.handlers.get("before_agent_start")({ prompt }, ctx));
  const originalFetch = globalThis.fetch;
  let workerRequests = 0;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/status")) {
      return new Response(JSON.stringify({ phase: "flash ready", suspension: { paused: false, roles: [] } }));
    }
    workerRequests++;
    return new Response(JSON.stringify({ error: { message: "simulated Qwen outage" } }), { status: 503 });
  };
  try {
    for (const [index, callId] of ["failed-1", "failed-2"].entries()) {
      h.inSession("retry-limit", (ctx) => h.handlers.get("turn_start")({ turnIndex: index }, ctx));
      await assert.rejects(
        h.tools.get("delegate_qwen").execute(callId, { task: "Calculate 17 + 25." }, undefined, undefined,
          h.inSession("retry-limit", (ctx) => ctx)),
        /simulated Qwen outage/,
      );
    }
    h.inSession("retry-limit", (ctx) => h.handlers.get("turn_start")({ turnIndex: 2 }, ctx));
    await assert.rejects(
      h.tools.get("delegate_qwen").execute("failed-3", { task: "Calculate 17 + 25." }, undefined, undefined,
        h.inSession("retry-limit", (ctx) => ctx)),
      /failed twice; change the task or strategy/,
    );
    assert.equal(workerRequests, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("session opt-out persists and removes the local tool", () => {
  const h = harness();
  h.inSession("sample", (ctx) => h.commands.get("qwen-auto").handler("on", ctx));
  h.inSession("sample", (ctx) => h.commands.get("qwen-auto").handler("off", ctx));
  h.inSession("sample", (ctx) => h.handlers.get("before_agent_start")({ prompt: "Continue." }, ctx));
  assert.ok(!h.activeTools.get("sample").includes("delegate_qwen"));
});
test("worker scope excludes earlier dialogue, other projects and completed requests", async (t) => {
  const h = harness();
  const ctx = h.inSession("shared", c => c, "/tmp/a");
  const other = h.inSession("shared", c => c, "/tmp/b");
  const prompt = "First, inspect the repo. Use both Qwen4 worker slots concurrently.";
  h.branches.get("shared").push({ type: "message", message: { role: "user", content: "old-identifier" } });
  h.handlers.get("before_agent_start")({ prompt }, ctx);
  const request = h.handlers.get("before_provider_request")({ payload: workspaceToolPayload() }, ctx);
  assert.equal(request.tool_choice, undefined);
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const body = JSON.parse(init.body);
    assert.equal(init.headers["x-pi-project"], ctx.cwd);
    assert.ok(!init.body.includes("old-identifier"));
    sent.push(body.messages.at(-1).content);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
  });
  const run = (id, task, context, scope = ctx) => h.tools.get("delegate_qwen")
    .execute(id, { task, context }, undefined, undefined, scope);
  await assert.rejects(run("wrong", "compute", "1", other));
  await Promise.all([run("a", "compute", "1"), run("b", "compute", "2")]);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0], sent[1]);
  await assert.rejects(run("excess", "new task", "3"));
  h.handlers.get("turn_start")({}, ctx);
  await assert.rejects(run("duplicate", "compute", "1"));
  await Promise.all([run("plus", "1 + 2"), run("minus", "1 - 2")]);
  assert.equal(sent.length, 4);
  h.handlers.get("agent_end")({}, ctx);
  assert.ok(!h.handlers.get("before_provider_request")({ payload: workspaceToolPayload() }, ctx)
    .tools.some(item => item.function.name === "delegate_qwen"));
  h.handlers.get("before_agent_start")({ prompt }, ctx);
  h.handlers.get("agent_end")({}, ctx);
  await assert.rejects(run("after", "compute", "4"));
  assert.equal(sent.length, 4);
});

test("an explicit local denial overrides session auto mode for that request only", () => {
  const h = harness();
  const ctx = h.inSession("auto", c => c);
  h.commands.get("qwen-auto").handler("on", ctx);
  const available = prompt => {
    h.handlers.get("before_agent_start")({ prompt }, ctx);
    return h.activeTools.get("auto").includes("delegate_qwen");
  };
  assert.equal(available("Work in parallel. Do not use local Qwen4."), false);
  assert.equal(available("Continue research."), true);
});

test("cancelling one in-flight call aborts its fetch and preserves the sibling", async (t) => {
  const h = harness();
  const ctx = h.inSession("cancel", c => c);
  h.handlers.get("before_agent_start")({ prompt: "Use Qwen4 for two parallel requests." }, ctx);
  const pending = [];
  t.mock.method(globalThis, "fetch", (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    pending.push({ signal, resolve });
  }));
  const abort = new AbortController();
  const run = (id, signal) => h.tools.get("delegate_qwen").execute(id, { task: id }, signal, undefined, ctx);
  const cancelled = run("one", abort.signal);
  const other = run("two");
  assert.equal(pending.length, 2);
  abort.abort();
  await assert.rejects(cancelled);
  assert.ok(pending[0].signal.aborted && !pending[1].signal.aborted);
  pending[1].resolve(Response.json({ choices: [{ finish_reason: "stop", message: { content: "42" } }] }));
  assert.equal((await other).details.model, "qwen");
});


test("hosted sessions cannot use local delegation or receive local affinity headers", async () => {
  const h = harness();
  const ctx = h.inSession("hosted", c => c);
  ctx.model = { provider: "other", id: "flash" };
  h.handlers.get("before_agent_start")({ prompt: "Use Qwen4 for this task." }, ctx);
  assert.ok(!h.activeTools.get("hosted").includes("delegate_qwen"));
  const headers = {};
  h.handlers.get("before_provider_headers")({ headers }, ctx);
  assert.deepEqual(headers, {});
  await assert.rejects(h.tools.get("delegate_qwen").execute("call", { task: "work" }, undefined, undefined, ctx));
});

test("hiding an unavailable local tool clears only its own stale tool choice", () => {
  const h = harness();
  const ctx = h.inSession("stale", c => c);
  const choose = name => ({ type: "function", function: { name } });
  const payload = workspaceToolPayload();
  const build = (tools, tool_choice) => h.handlers.get("before_provider_request")({ payload: { tools, tool_choice } }, ctx);
  assert.equal(build(payload.tools, choose("delegate_qwen")).tool_choice, "auto");
  assert.deepEqual(build(payload.tools, choose("read")).tool_choice, choose("read"));
  assert.equal(build(payload.tools, "none").tool_choice, "none");
  const only = build([toolPayload().tools[0]], choose("delegate_qwen"));
  assert.deepEqual(only.tools, []);
  assert.equal(only.tool_choice, undefined);
});

test("optional parallelism and named inputs do not force a blind first worker call", () => {
  const h = harness();
  const ctx = h.inSession("optional", c => c);
  for (const prompt of [
    "Pursue two independent tasks in parallel where useful.",
    "Use Qwen4 to audit table.csv and observations.jsonl.",
    "Use Qwen4 if helpful to assess this claim.",
  ]) {
    h.handlers.get("before_agent_start")({ prompt }, ctx);
    assert.ok(h.activeTools.get("optional").includes("delegate_qwen"));
    const result = h.handlers.get("before_provider_request")({ payload: workspaceToolPayload() }, ctx);
    assert.equal(result.tool_choice, undefined);
    assert.equal(result.parallel_tool_calls, true);
  }
});

test("native research guidance is additive and only affects local Flash", () => {
  const h = harness();
  const ctx = h.inSession("guidance", c => c);
  const run = () => {
    const systemPromptOptions = { promptGuidelines: ["existing"] };
    h.handlers.get("before_agent_start")({ prompt: "Check this claim", systemPromptOptions }, ctx);
    return systemPromptOptions.promptGuidelines;
  };
  const local = run();
  assert.equal(local[0], "existing");
  assert.match(local.join(" "), /negative results/);
  ctx.model.provider = "other";
  assert.deepEqual(run(), ["existing"]);
});

test("session auto mode batches at most two workers per turn", async (t) => {
  const h = harness();
  const ctx = h.inSession("slots", c => c);
  h.commands.get("qwen-auto").handler("on", ctx);
  h.handlers.get("before_agent_start")({ prompt: "Continue." }, ctx);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }));
  const run = id => h.tools.get("delegate_qwen").execute(id, {task: id}, undefined, undefined, ctx);
  await Promise.all([run("a"), run("b")]);
  await assert.rejects(run("c"), /上限/);
  h.handlers.get("turn_start")({}, ctx);
  await run("d");
});
