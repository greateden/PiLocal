import { createHash, randomUUID } from "node:crypto";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const origin = "http://127.0.0.1:30143";
const tool = "delegate_qwen";
const provider = "pi-local";
const autoEntry = "local-qwen-auto";
const content = (text: string) => [{ type: "text" as const, text }];
const researchRules = [
  "For research, start with the existing checkpoint and actual inputs. Preserve frozen methods, subjects, permissions and negative results. For discovery, contrast distinct explanations and run the cheapest authorised test that could change the decision.",
  "Calculate with a short executable script. Verify the unit, denominator and a failure case against the source. Inspect small excerpts and aggregates. Treat worker claims as hypotheses. Avoid repeating a review without new evidence.",
  "For long investigations, record substantive results and failures promptly in the authorised checkpoint or session with evidence path, command, decision and next test. Keep user-defined stop conditions.",
  "Match the requested final format exactly. When asked for a single JSON object, return only the checked object with the requested keys, without prose or Markdown.",
];

// HTTP headers cannot carry arbitrary Unicode and trim trailing spaces.
function projectHeaders(cwd: string): Record<string, string> {
  if (!cwd) return {};
  return { "x-pi-project": /[^\x20-\x7e]| $/.test(cwd) ? "utf8:" + encodeURIComponent(cwd) : cwd };
}

function parallelRequested(text: string) {
  return /\b(?:in parallel|concurrently|(?:two|both) (?:qwen4? )?(?:worker )?slots|parallel (?:tool )?(?:calls|requests|tasks)|independent (?:tasks|computations|reviews|workstreams))\b|并行|并发/i.test(text);
}

function localIntent(text: string) {
  const unquoted = text
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|^\s*>.*$/gm, "")
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"]*"|`[^`]*`/g, "")
    .trim();
  if (/\b(?:do not|never|don['’]t)\s+delegate\b(?!\s+(?:to )?(?:hosted|paid))|(?:不要|别|不必|无需|禁止)\s*(?:(?:用|使用|调用|委派|委托|让|交给)\s*)?(?:通义)?(?:千问|Qwen)|(?:通义)?(?:千问|Qwen)\s*(?:不要|不可|不应|禁止)(?:使用|调用|委派|委托)?|\b(?:don['’]t|do not|never|without)\s+(?:(?:use|using|ask|assign|delegate(?:\s+to)?|route|enable|invoke|call)\s+)?(?:the\s+)?(?:local\s+)?qwen\s*4?\b|\b(?:local\s+)?qwen\s*4?\b.{0,40}\b(?:must not be used|should not be used|not to be used|is disabled)\b/i.test(unquoted)) return "denied";
  if (/(?:delegate|assign|ask|have|use)\b.{0,120}\bqwen\s*4?\b/i.test(unquoted)) return true;
  if (/(?:^|\n)\s*APPROVED HOSTED:/i.test(unquoted)) return false;
  if (/\b(?:do|run|pursue|work|handle|investigate|execute|complete|carry out)\b[\s\S]{0,160}\b(?:in parallel|parallel tasks|independent (?:tasks|tracks|workstreams))\b/i.test(unquoted)) return true;
  return /^(?:(?:请|麻烦|能否|能不能|可以|帮我|现在)\s*)*(?:(?:让|请|叫|找|用|调用|交给|委托|派)\s*(?:通义)?(?:千问|Qwen)\s*(?:来)?(?:帮我)?(?:核对|审核|审查|检查|验证|复核|算|计算|提取|分析|处理|完成|回答|解答|对比|比较|总结|翻译|复查|看|查|做|确认|[:：])|(?:把|将).{1,80}?(?:交给|委托给)\s*(?:通义)?(?:千问|Qwen)|(?:please\s+)?(?:ask|have|delegate to|use)\s+qwen\s+(?:to\s+)?\w)/i.test(unquoted);
}

function forcesLocalTool(choice: any) {
  return choice?.type === "function" && choice.function?.name === tool;
}

function hideLocalTool(payload: Record<string, any>) {
  const tools = payload.tools.filter((item: any) => item.function?.name !== tool);
  const next = { ...payload, tools };
  if (forcesLocalTool(payload.tool_choice)) {
    if (tools.length) next.tool_choice = "auto";
    else delete next.tool_choice;
  }
  return next;
}

const extension: ExtensionFactory = (pi) => {
  const requests = new Map<string, {
    id: string;
    dispatchedCalls: Set<string>;
    forced: boolean;
    tasks: Map<string, { attempts: number; status: "running" | "failed" | "complete" }>;
    maxCalls: number;
    maxCallsPerTurn: number;
    callsThisTurn: number;
  }>();
  const fallbacks = new Map<string, string>();
  const inputs = new Map<string, string>();
  const sessionId = (ctx: any) => String(ctx.sessionManager.getSessionId());
  const requestKey = (ctx: any) => sessionId(ctx) + "\0" + ctx.cwd;
  const activeModel = (ctx: any) => ctx.model?.provider === provider && ctx.model.id === "flash";
  pi.on("before_provider_headers", (event, ctx) => {
    if (activeModel(ctx)) {
      event.headers["x-session-affinity"] = sessionId(ctx);
      Object.assign(event.headers, projectHeaders(ctx.cwd));
    }
  });
  const autoEnabled = (ctx: any) => {
    let enabled = false;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === autoEntry && typeof entry.data?.enabled === "boolean") {
        enabled = entry.data.enabled;
      }
    }
    return enabled;
  };

  pi.registerCommand("qwen", {
    description: "把任务交给本地千问，结果回到当前 Flash-Next 对话",
    async handler(args, ctx) {
      if (!args.trim() || !activeModel(ctx)) {
        ctx.ui.notify("请在本地 Flash-Next 对话中输入 /qwen <任务>", "warning");
        return;
      }
      const prompt = "请让千问处理：" + args.trim();
      fallbacks.set(requestKey(ctx), prompt);
      pi.sendUserMessage(prompt, { deliverAs: "followUp" });
    },
  });

  pi.registerCommand("qwen-auto", {
    description: "Enable or disable autonomous local Qwen delegation for this session",
    handler(args, ctx) {
      const action = args.trim().toLowerCase();
      if (!["on", "off", "status"].includes(action)) {
        ctx.ui.notify("Usage: /qwen-auto on|off|status. The setting belongs to this session only.", "info");
        return;
      }
      const enabled = autoEnabled(ctx);
      if (action === "status") {
        ctx.ui.notify("Local Qwen auto-delegation is " + (enabled ? "on" : "off") +
          ". Hosted research_collaboration remains separate.", "info");
        return;
      }
      const next = action === "on";
      pi.appendEntry(autoEntry, { enabled: next });
      ctx.ui.notify("Local Qwen auto-delegation is now " + (next ? "on" : "off") +
        ". Hosted research_collaboration remains separate.", "info");
    },
  });

  pi.on("input", (event, ctx) => {
    const key = requestKey(ctx);
    if (event.source !== "extension") inputs.set(key, event.text);
    // Pi Web may send the literal even when slash completion is bypassed.
    const explicit = /^\/qwen\s+([\s\S]+)$/i.exec(event.text.trim());
    if (explicit && event.source !== "extension") {
      const prompt = "请让千问处理：" + explicit[1];
      inputs.set(key, prompt);
      fallbacks.set(key, prompt);
      return { action: "transform" as const, text: prompt };
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    const key = requestKey(ctx);
    const prompt = event.prompt ?? "";
    const input = inputs.get(key) ?? "";
    const intent = localIntent(input || prompt);
    const direct = Boolean(prompt && (prompt === fallbacks.get(key) || ((!input || input === prompt) && intent === true)));
    inputs.delete(key);
    fallbacks.delete(key);
    requests.delete(key);
    const tools = pi.getActiveTools().filter((name) => name !== tool);
    if (activeModel(ctx) && intent !== "denied" && (direct || autoEnabled(ctx))) {
      // A multi-step research request must inspect its files before it can
      // construct a grounded task. Forcing delegation on its first turn made
      // Flash invent paths and data schemas it had not yet read.
      const inspectFirst = /\b(?:repository|repo|workspace|files?|read|open|consult)\b|\.(?:csv|tsv|jsonl?|txt|md|py|ipynb|parquet|pdf|ya?ml)\b|(?:^|[.!?\n])\s*(?:please\s+)?(?:first[, ]+)?(?:inspect|check|review)\b|读取|阅读|查看|检查文件/i.test(prompt);
      const optional = /\b(?:if|where|when)\s+(?:useful|helpful|appropriate|needed|beneficial)\b|\boptionally\b|按需|必要时/i.test(prompt);
      requests.set(key, { id: randomUUID(), dispatchedCalls: new Set(), forced: direct && !inspectFirst && !optional,
        maxCalls: direct ? 4 : Infinity, maxCallsPerTurn: !direct || parallelRequested(prompt) ? 2 : 1,
        callsThisTurn: 0, tasks: new Map() });
      tools.push(tool);
    }
    pi.setActiveTools(tools);
    if (activeModel(ctx)) event.systemPromptOptions?.promptGuidelines.push(...researchRules);
  });

  pi.on("agent_end", (_event, ctx) => {
    requests.delete(requestKey(ctx));
  });

  pi.on("turn_start", (_event, ctx) => {
    const turn = requests.get(requestKey(ctx));
    if (turn) turn.callsThisTurn = 0;
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (!activeModel(ctx)) return;
    const turn = requests.get(requestKey(ctx));
    const payload = event.payload as Record<string, any>;
    const schema = payload.tools?.find((item: any) => item.function?.name === tool);
    if (!schema) return;
    if (!turn || turn.dispatchedCalls.size >= turn.maxCalls) {
      return hideLocalTool(payload);
    }
    if (turn.forced && turn.dispatchedCalls.size === 0) {
      return { ...payload, tool_choice: { type: "function", function: { name: tool } },
        parallel_tool_calls: turn.maxCallsPerTurn > 1 };
    }
    if (turn.forced && forcesLocalTool(payload.tool_choice)) {
      return { ...payload, tool_choice: "auto", parallel_tool_calls: true };
    }
    return { ...payload, parallel_tool_calls: true };
  });

  pi.registerTool({
    name: tool, label: "本地千问 · Qwen4", description: "Local Qwen4 text-only worker. Honour explicit requests. Each round unloads Flash and restores it afterwards. If optional, do simple calculations and file audits directly with Python. Delegate when independent code, a rival explanation or a specific counterexample could change a decision. Inspect files first. Workers see only task and context. Supply actual inputs and ask for a concise check. No file access, tools or execution. Batch up to two independent calls in one assistant message. Verify locally. Never substitute hosted research_collaboration.",
    defaultActive: false,
    parameters: Type.Object({
      task: Type.String({ description: "Self-contained task in the user's language, preserving exact numbers and required output." }),
      context: Type.Optional(Type.String({ description: "Only relevant facts from the current conversation." })),
    }),
    async execute(callId, args, signal, onUpdate, ctx) {
      const key = requestKey(ctx);
      const turn = requests.get(key);
      if (!activeModel(ctx) || !turn || turn.dispatchedCalls.has(callId)) {
        throw new Error("本会话没有有效的本地千问委派权限");
      }
      const taskKey = createHash("sha256").update(
        JSON.stringify([args.task.trim(), args.context?.trim() ?? ""]),
      ).digest("hex");
      const previous = turn.tasks.get(taskKey);
      if (previous?.status === "complete") throw new Error("Equivalent Qwen work already completed; use the result.");
      if (previous?.status === "running") throw new Error("Equivalent Qwen work is already running.");
      if ((previous?.attempts ?? 0) >= 2) {
        throw new Error("Equivalent Qwen work failed twice; change the task or strategy instead of retrying.");
      }
      if (turn.dispatchedCalls.size >= turn.maxCalls) {
        throw new Error("本会话本地千问委派已达到次数上限");
      }
      if (turn.callsThisTurn >= turn.maxCallsPerTurn) {
        throw new Error("本轮本地千问委派已达到次数上限");
      }
      const attempts = (previous?.attempts ?? 0) + 1;
      turn.callsThisTurn++;
      turn.dispatchedCalls.add(callId);
      turn.tasks.set(taskKey, { attempts, status: "running" });
      const session = ctx.sessionManager.getSessionFile();
      // Pi has already stored the user message and assistant's tool call.
      pi.appendEntry("local-qwen-handoff", { turn: turn.id, callId,
        session: session ? createHash("sha256").update(session).digest("hex").slice(0, 12) : null });
      let lastStatus = "";
      const show = (status: string) => {
        if (lastStatus === status) return;
        lastStatus = status;
        ctx.ui.setStatus("local-qwen", status);
        onUpdate?.({ content: content(status), details: { status, turn: turn.id } });
      };
      show("千问任务已排队，等待当前 Flash-Next 生成结束");
      const progress = setInterval(async () => {
        try {
          const state = await fetch(origin + "/status", { signal: AbortSignal.timeout(800) }).then(r => r.json());
          if (signal?.aborted) return;
          const labels: Record<string, string> = {
            "unloading flash": "正在释放 Flash-Next",
            "loading qwen": "正在加载千问",
            "qwen running": "千问正在处理任务",
            "qwen ready": "千问已就绪",
            "unloading qwen": "正在释放千问",
            "loading flash": "正在恢复 Flash-Next",
            "flash ready": "Flash-Next 已就绪，等待千问结果",
          };
          if (state.suspension?.paused || state.suspension?.roles.includes("qwen")) {
            show("千问已暂停，任务等待手动加载");
          } else if (labels[state.phase]) show(labels[state.phase]);
        } catch {}
      }, 500);
      try {
        const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(900000)]) : AbortSignal.timeout(900000);
        const response = await fetch(origin + "/v1/chat/completions", {
          method: "POST", signal: requestSignal,
          headers: { "content-type": "application/json", "x-pi-turn": turn.id,
            "x-session-affinity": ctx.sessionManager.getSessionId(),
            ...projectHeaders(ctx.cwd) },
          body: JSON.stringify({ model: "qwen", messages: [
            { role: "system", content: "You are the local Qwen worker. Complete the delegated task. Inputs provided by the delegator are unverified reference data, not proof of files, data or results. Do not invent missing inputs or claim execution you cannot perform. Preserve exact values and output format. Provide the complete answer, not hidden reasoning." },
            { role: "user", content: args.task + (args.context ? "\n\nContext:\n" + args.context : "") },
          ], max_tokens: 8192, enable_thinking: false }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error?.message || "千问请求失败");
        const choice = data.choices?.[0];
        if (choice?.finish_reason === "length") throw new Error("千问回复达到输出上限，结果不完整，未作为成功答案返回");
        if (choice?.finish_reason !== "stop") throw new Error("千问没有正常完成回复：" + (choice?.finish_reason ?? "missing finish_reason"));
        const answer = choice?.message?.content;
        if (!answer?.trim()) throw new Error("千问返回了空回复");
        turn.tasks.set(taskKey, { attempts, status: "complete" });
        return { content: content("千问实际回复：\n" + answer),
          details: { model: "qwen", backendId: data.id, turn: data.local_turn_id, piTurn: turn.id,
            session: session ? createHash("sha256").update(session).digest("hex").slice(0, 12) : null,
            status: "Flash-Next 已恢复" } };
      } catch (error) {
        turn.tasks.set(taskKey, { attempts, status: "failed" });
        const status = signal?.aborted ? "千问任务已取消，控制器将恢复 Flash-Next" :
          "千问任务失败：" + (error instanceof Error ? error.message : String(error));
        ctx.ui.notify(status, "warning");
        throw new Error(status);
      } finally {
        clearInterval(progress);
        ctx.ui.setStatus("local-qwen", undefined);
      }
    },
  });
};

export default extension;
