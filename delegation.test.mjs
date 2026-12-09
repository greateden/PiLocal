import assert from "node:assert/strict";
import { test } from "node:test";
import extension from "./delegation.ts";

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

test("session opt-in survives compaction and restoration without leaking to another session", () => {
  const h = harness();
  h.inSession("romansh", (ctx) => h.commands.get("qwen-auto").handler("on", ctx));
  h.branches.get("romansh").push({ type: "compaction", summary: "restored history" });

  h.inSession("romansh", (ctx) => h.handlers.get("before_agent_start")({ prompt: "Continue the bounded research." }, ctx));
  assert.ok(h.activeTools.get("romansh").includes("delegate_qwen"));
  const autonomous = h.inSession("romansh", (ctx) => h.handlers.get("before_provider_request")(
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
  assert.match(h.tools.get("delegate_qwen").description, /text-only/i);
  assert.match(h.tools.get("delegate_qwen").description, /Never substitute hosted research_collaboration/i);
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
  const followup = h.inSession("explicit", (ctx) => h.handlers.get("before_provider_request")(
    { payload: { ...toolPayload(), tool_choice: first.tool_choice } }, ctx));
  assert.equal(followup.tool_choice, "none");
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
    for (const callId of ["failed-1", "failed-2"]) {
      await assert.rejects(
        h.tools.get("delegate_qwen").execute(callId, { task: "Calculate 17 + 25." }, undefined, undefined,
          h.inSession("retry-limit", (ctx) => ctx)),
        /simulated Qwen outage/,
      );
    }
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
  h.inSession("romansh", (ctx) => h.commands.get("qwen-auto").handler("on", ctx));
  h.inSession("romansh", (ctx) => h.commands.get("qwen-auto").handler("off", ctx));
  h.inSession("romansh", (ctx) => h.handlers.get("before_agent_start")({ prompt: "Continue." }, ctx));
  assert.ok(!h.activeTools.get("romansh").includes("delegate_qwen"));
});