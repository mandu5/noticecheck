// Records one live run of the agent with Future AGI's traceAI (@traceai/fi-core 1.4.2) and keeps every span on this
// machine. register() gets our own span processor, which replaces traceAI's Future AGI exporter, so no span is sent
// unless you ask for it: with --send, sendSpans() passes the finished spans to that exporter after the run.
//
// An Omega TraceSink opens a traceAI span when Omega starts a step (the run, each model call, each tool call) and closes
// it at the time Omega reported the end of that step. Omega's events carry no text, so the question, the tool
// arguments, the checker's output and the reply are attached from the run's result before the spans close. Our five
// checks and the Future AGI local evals become EVALUATOR spans. Attribute names follow traceAI's semantic conventions.
//
//   ANTHROPIC_API_KEY=... npm run traceai -- "4호선 불암산역 오이도 방면 막차 오늘 몇 시예요?" [vendor:model] [name] [synthetic] [--send]
//
// platform.ts uses the same code to replay saved runs and send them to Future AGI.
//
// The board is the real one (real/board.json, today 2026-12-18) unless the last argument is "synthetic". Saves
// traces/<name>.traceai.json (the spans), traces/<name>.otlp.json (the same spans as an OTLP/HTTP JSON request body)
// and traces/<name>.traceai.txt (the span tree). Every HTTP request the process makes is listed in the JSON file.
import { subscribe } from "node:diagnostics_channel";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, ROOT_CONTEXT, trace, type Span } from "@opentelemetry/api";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { Message, TraceEvent } from "@future-agi/omega-core";
import { createSpanExporter, FITracer, ProjectType, register, setAttributes, setSession, setTags, SimpleSpanProcessor } from "@traceai/fi-core";
import { FISpanKind, SemanticConventions as SC } from "@traceai/fi-semantic-conventions";
import { ask, INSTRUCTIONS, makeCheckDepartureTool, REAL, SYNTHETIC, type Board } from "./agent.ts";
import { scoreReply } from "./evals.ts";
import { REAL_TODAY } from "./live.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PROJECT = process.env.FI_PROJECT_NAME || "noticecheck";

/** The fields of an OpenTelemetry ReadableSpan that we read. */
export interface FinishedSpan {
  name: string;
  spanContext(): { traceId: string; spanId: string };
  parentSpanContext?: { spanId: string };
  startTime: [number, number];
  endTime: [number, number];
  attributes: Record<string, unknown>;
}

/** A span exporter that keeps finished spans in memory. Nothing leaves the process. */
class LocalExporter {
  readonly spans: FinishedSpan[] = [];
  export(spans: FinishedSpan[], done: (result: { code: number }) => void) {
    this.spans.push(...spans);
    done({ code: 0 });
  }
  shutdown() { return Promise.resolve(); }
  forceFlush() { return Promise.resolve(); }
}

/** Every HTTP request the process starts, by origin, from Node's diagnostics channels (fetch and http). */
function watchRequests(): Set<string> {
  const origins = new Set<string>();
  subscribe("undici:request:create", (m) => origins.add(String((m as { request: { origin: string } }).request.origin)));
  subscribe("http.client.request.start", (m) => {
    const r = (m as { request: { protocol: string; host: string } }).request;
    origins.add(`${r.protocol}//${r.host}`);
  });
  return origins;
}

/** Whether this process has Future AGI keys. Without them everything stays local. */
export const hasPlatformKeys = () => Boolean(process.env.FI_API_KEY && process.env.FI_SECRET_KEY);

/** Sends finished spans to Future AGI with traceAI's own exporter, which reads the keys from the environment. */
export async function sendSpans(spans: FinishedSpan[]): Promise<void> {
  if (!hasPlatformKeys()) throw new Error("Set FI_API_KEY and FI_SECRET_KEY to send spans to Future AGI.");
  const exporter = createSpanExporter();
  try {
    for (let i = 0; i < spans.length; i += 100) {
      await new Promise<void>((resolve, reject) => exporter.export(spans.slice(i, i + 100) as never,
        (r) => (r.code === 0 ? resolve() : reject(r.error ?? new Error("Future AGI did not accept the spans")))));
    }
  } finally {
    await exporter.shutdown();
  }
}

/** Labels for a trace. A replay of a saved run also carries that run's own token totals, because no model is called. */
export interface TraceLabels {
  name?: string;
  /** Set on every span of the trace, as are the session and the tags. */
  attributes?: Record<string, string>;
  session?: string;
  tags?: string[];
  savedTokens?: { input: number; output: number };
}

/**
 * A traceAI tracer whose finished spans stay in memory, and the context that puts the labels on every span. The session
 * goes through setSession(): traceAI's exporter redacts a session.id that was set as a plain attribute.
 */
export function localTracer(labels: TraceLabels = {}, idGenerator?: { generateTraceId(): string; generateSpanId(): string }) {
  const exporter = new LocalExporter();
  // spanProcessors replaces the default Future AGI exporter; setGlobalTracerProvider false leaves no global state behind.
  const provider = register({
    projectName: PROJECT, projectType: ProjectType.OBSERVE, setGlobalTracerProvider: false, ...(idGenerator ? { idGenerator } : {}),
    resource: resourceFromAttributes({ "service.name": "noticecheck" }),
    spanProcessors: [new SimpleSpanProcessor(exporter as never)]
  });
  let context: Context = setAttributes(ROOT_CONTEXT, labels.attributes ?? {});
  if (labels.session) context = setSession(context, { sessionId: labels.session });
  if (labels.tags) context = setTags(context, labels.tags);
  const tracer = new FITracer({ tracer: provider.getTracer("noticecheck") });
  const start = (name: string, attributes: Record<string, unknown>, parent?: Span, startTime?: number | [number, number]): Span =>
    tracer.startSpan(name, { startTime, attributes: attributes as never }, parent ? trace.setSpan(context, parent) : context);
  const close = async () => { await provider.forceFlush(); await provider.shutdown(); return exporter.spans; };
  return { start, close };
}

/** Now, in milliseconds with a fraction. Omega's timestamps are whole milliseconds, which cannot order steps of a replay. */
const now = () => performance.timeOrigin + performance.now();

const ms = (t: [number, number]) => t[0] * 1000 + t[1] / 1e6;
const columns = (s: string) => [...s].reduce((w, c) => w + (/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(c) ? 2 : 1), 0);
const json = (v: unknown) => JSON.stringify(v);
const text = (m: Message) => (typeof m.content === "string" ? m.content : json(m.content));

export async function traceAiRun(question: string, model: string, board: Board = REAL, today = board === REAL ? REAL_TODAY : "2026-12-17", labels: TraceLabels = {}) {
  const requests = watchRequests();
  const { start: startSpan, close } = localTracer(labels);
  const start = (name: string, kind: FISpanKind, parent?: Span, at?: number) => startSpan(name, { [SC.FI_SPAN_KIND]: kind }, parent, at);

  // Spans open live, as Omega records each step; each keeps the time its step ended and closes after the run.
  const events: TraceEvent[] = [];
  const open: { span: Span; kind: "llm" | "tool"; index: number; end?: number; data?: Record<string, any> }[] = [];
  let root: Span | undefined, agent: Span | undefined, agentEnd: number | undefined;
  let llmIndex = 0, toolIndex = 0;
  const sink = {
    record(e: TraceEvent) {
      events.push(e);
      const at = now();
      const d = e.data as Record<string, any>;
      if (e.kind === "run.started") {
        root = start(labels.name ?? "noticecheck question", FISpanKind.CHAIN, undefined, at);
        agent = start(`${d.agentName} agent`, FISpanKind.AGENT, root, at);
      } else if (e.kind === "model.requested") {
        const span = start(`model call ${d.turn + 1}`, FISpanKind.LLM, agent, at);
        open.push({ span, kind: "llm", index: llmIndex++ });
      } else if (e.kind === "model.responded") {
        const s = open.findLast((x) => x.kind === "llm" && !x.end)!;
        s.end = at; s.data = d;
      } else if (e.kind === "tool.started") {
        const span = start(String(d.name), FISpanKind.TOOL, agent, at);
        open.push({ span, kind: "tool", index: toolIndex++ });
      } else if (e.kind === "tool.finished") {
        const s = open.findLast((x) => x.kind === "tool" && !x.end)!;
        s.end = at; s.data = d;
      } else if (e.kind === "run.finished") {
        agentEnd = at;
      }
    }
  };

  const run = await ask(question, model, today, { trace: sink }, board);
  const result = run.result;
  const reply = String(result.content);
  const [vendor, modelName] = model.includes(":") ? model.split(":") : ["", model];
  const tool = makeCheckDepartureTool(board) as unknown as { name: string; description: string; inputSchema: unknown };
  const instructions = `${INSTRUCTIONS} Today is ${today}; resolve words like today, tomorrow, 오늘 and 내일 from that date.`;

  // What each model call saw and said: Omega's messages, in order, after the system instructions.
  const history: { role: string; content: string }[] = [{ role: "system", content: instructions }];
  const turns: { input: { role: string; content: string }[]; output: { role: string; content: string } }[] = [];
  for (const m of result.messages) {
    const entry = { role: m.role, content: m.toolCalls?.length ? json(m.toolCalls.map((c) => ({ name: c.name, arguments: c.arguments }))) : text(m) };
    if (m.role === "assistant") turns.push({ input: [...history], output: entry });
    history.push(entry);
  }

  // A replay reports the recording's placeholder usage, so it gets no token counts. The tool also had fewer inputs when
  // the older runs were made, so their replays leave out its current definition.
  const tokens = (u?: { inputTokens?: number; outputTokens?: number }) => labels.savedTokens ? {} : {
    [SC.LLM_TOKEN_COUNT_PROMPT]: u?.inputTokens ?? 0, [SC.LLM_TOKEN_COUNT_COMPLETION]: u?.outputTokens ?? 0,
    [SC.LLM_TOKEN_COUNT_TOTAL]: (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0)
  };
  const sameTool = !board.beforeDirectionFix;
  for (const s of open) {
    const d = s.data ?? {};
    if (s.kind === "llm") {
      const turn = turns[s.index];
      s.span.setAttributes({
        [SC.LLM_PROVIDER]: vendor, [SC.LLM_MODEL_NAME]: modelName, ...tokens(d.usage),
        [SC.GEN_AI_RESPONSE_FINISH_REASONS]: d.finishReasons ?? [],
        ...(sameTool ? { [SC.GEN_AI_TOOL_DEFINITIONS]: json([{ name: tool.name, description: tool.description, input_schema: tool.inputSchema }]) } : {}),
        ...(turn ? { [SC.LLM_INPUT_MESSAGES]: json(turn.input), [SC.LLM_OUTPUT_MESSAGES]: json([turn.output]), [SC.OUTPUT_VALUE]: turn.output.content } : {})
      });
    } else {
      const call = result.messages.flatMap((m) => m.toolCalls ?? [])[s.index];
      const out = result.toolResults[s.index];
      s.span.setAttributes({
        [SC.TOOL_NAME]: tool.name, ...(sameTool ? { [SC.TOOL_DESCRIPTION]: tool.description, [SC.TOOL_JSON_SCHEMA]: json(tool.inputSchema) } : {}),
        [SC.INPUT_VALUE]: json(call?.arguments ?? null), [SC.INPUT_MIME_TYPE]: "application/json",
        [SC.OUTPUT_VALUE]: json(out?.content ?? null), [SC.OUTPUT_MIME_TYPE]: "application/json",
        "tool.duration_ms": d.durationMs ?? 0, "tool.schema_check": out?.ok ? "passed" : "rejected"
      });
    }
    s.span.end(s.end);
  }
  agent!.setAttributes({ [SC.INPUT_VALUE]: question, [SC.OUTPUT_VALUE]: reply, [SC.LLM_MODEL_NAME]: modelName });
  agent!.end(agentEnd);

  // Our checks and the Future AGI local evals on the reply, timed as they run.
  const verdicts = { grounding: run.grounding, language: run.language, format: run.format, direction: run.direction, decline: run.decline };
  const checks = start("noticecheck checks", FISpanKind.EVALUATOR, root, now());
  checks.setAttributes({
    [SC.INPUT_VALUE]: reply, [SC.OUTPUT_VALUE]: json(verdicts),
    "eval.passed": run.problems.length === 0
  });
  checks.end(now());
  const lastCall = result.messages.flatMap((m) => m.toolCalls ?? []).at(-1)?.arguments as never;
  const fagi = start("future agi local evals", FISpanKind.EVALUATOR, root, now());
  const scores = run.decision && lastCall ? scoreReply(question, reply, lastCall, run.decision, board) : null;
  fagi.setAttributes({ [SC.INPUT_VALUE]: reply, [SC.OUTPUT_VALUE]: json(scores), "eval.library": "@future-agi/agent-learning-kit 0.4.1 LocalEvaluator" });
  fagi.end(now());
  // The checker's decision with what each direction would get, so a check that runs on the platform has all it needs.
  const { action, time, sources, by_direction } = run.checked ?? {};
  root!.setAttributes({
    [SC.INPUT_VALUE]: question, [SC.OUTPUT_VALUE]: reply, "noticecheck.today": today, "noticecheck.board": board === REAL ? "real" : "synthetic",
    ...(run.checked ? { "noticecheck.action": action, "noticecheck.decision": json({ action, time, sources, ...(by_direction ? { by_direction } : {}) }) } : {}),
    ...(labels.savedTokens ? { "noticecheck.saved_input_tokens": labels.savedTokens.input, "noticecheck.saved_output_tokens": labels.savedTokens.output } : {})
  });
  root!.end(now());
  const spans = await close();

  const otlp = JSON.parse(new TextDecoder().decode(JsonTraceSerializer.serializeRequest(spans as never)!));
  return { question, model, today, reply, decision: run.decision, verdicts, problems: run.problems, scores, spans, otlp, requests: [...requests].sort(), events };
}

type Run = Awaited<ReturnType<typeof traceAiRun>>;

/** The spans as plain JSON, in start order (a parent before a child that starts at the same time), times relative to the first. */
export function spanList(spans: FinishedSpan[]) {
  const parent = new Map(spans.map((s) => [s.spanContext().spanId, s.parentSpanContext?.spanId]));
  const depth = (id: string | undefined): number => (id ? 1 + depth(parent.get(id)) : 0);
  const sorted = [...spans].sort((a, b) => ms(a.startTime) - ms(b.startTime) || depth(a.spanContext().spanId) - depth(b.spanContext().spanId));
  const t0 = ms(sorted[0]!.startTime);
  return sorted.map((s) => ({
    name: s.name, kind: s.attributes[SC.FI_SPAN_KIND], spanId: s.spanContext().spanId, parentSpanId: s.parentSpanContext?.spanId ?? null,
    traceId: s.spanContext().traceId, startMs: Math.round(ms(s.startTime) - t0), durationMs: Math.round(ms(s.endTime) - ms(s.startTime)),
    attributes: s.attributes
  }));
}

type Listed = ReturnType<typeof spanList>;

/** The span tree as terminal text, about 100 columns wide. Takes the spans as listed by spanList(), as saved. */
export function formatSpans(r: Pick<Run, "question" | "model" | "reply" | "requests" | "problems"> & { spans: Listed }, label: string): string[] {
  const list = r.spans;
  const depth = (id: string | null): number => (id ? 1 + depth(list.find((s) => s.spanId === id)?.parentSpanId ?? null) : 0);
  const out = [`NoticeCheck traceAI spans, ${label}, ${r.model}, project ${PROJECT}`, `question: ${r.question}`, ""];
  for (const s of list) {
    const a = s.attributes as Record<string, any>;
    const pad = "  ".repeat(depth(s.parentSpanId));
    const extra = s.kind === "LLM" ? `${a[SC.LLM_TOKEN_COUNT_PROMPT]} in / ${a[SC.LLM_TOKEN_COUNT_COMPLETION]} out, ${(a[SC.GEN_AI_RESPONSE_FINISH_REASONS] ?? []).join(", ")}`
      : s.kind === "TOOL" ? `schema ${a["tool.schema_check"]}` : "";
    out.push(`${`+${s.startMs.toLocaleString("en-US")} ms`.padStart(10)}  ${`${pad}${s.kind}`.padEnd(13)}${s.name.padEnd(24)}${`${s.durationMs.toLocaleString("en-US")} ms`.padStart(9)}  ${extra}`);
    // Long values wrap after a space or comma at 76 columns (Hangul takes two), up to four lines.
    const show = (k: string, v: unknown) => {
      const lines: string[] = [""];
      for (const piece of String(v).split(/(?<=[ ,])/)) {
        if (lines.at(-1) && columns(lines.at(-1)! + piece) > 76) lines.push("");
        lines[lines.length - 1] += piece;
      }
      if (lines.length > 4) lines.splice(4, lines.length, "…");
      lines.forEach((line, i) => out.push(`${" ".repeat(25)}${(i ? "" : k).padEnd(8)}${line.trimEnd()}`));
    };
    if (s.kind === "TOOL") { show("input", a[SC.INPUT_VALUE]); show("output", a[SC.OUTPUT_VALUE]); }
    if (s.kind === "LLM") show("output", a[SC.OUTPUT_VALUE]);
    if (s.name === "noticecheck checks") {
      const names = Object.keys(JSON.parse(String(a[SC.OUTPUT_VALUE])));
      show("result", a["eval.passed"] ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)} pass` : a[SC.OUTPUT_VALUE]);
    }
    if (s.name === "future agi local evals") {
      const scores = JSON.parse(String(a[SC.OUTPUT_VALUE])) as Record<string, { score: number | null; passed: boolean | null } | null> | null;
      show("result", Object.entries(scores ?? {}).map(([k, v]) => (v === null ? `${k} n/a` : v.score === null ? `${k} not scored` : `${k} ${v.passed ? "pass" : "flag"}`)).join(", "));
    }
  }
  out.push("", `reply: ${r.reply}`, `checks: ${r.problems.length ? r.problems.join("; ") : "pass"}`,
    `HTTP requests by this process: ${r.requests.join(", ") || "none"}`);
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const send = args.includes("--send");
  const [question, model = "anthropic:claude-opus-5-5", name = "latest", boardName = "real"] = args.filter((a) => a !== "--send");
  if (!question) throw new Error('Usage: npm run traceai -- "4호선 불암산역 오이도 방면 막차 오늘 몇 시예요?" [vendor:model] [name] [synthetic]');
  if (question === "--from") {
    // Prints a saved trace again, without calling the model: npm run traceai -- --from traces/<name>.traceai.json
    const saved = JSON.parse(readFileSync(model, "utf8"));
    const lines = formatSpans(saved, "live run");
    writeFileSync(model.replace(/\.json$/, ".txt"), lines.join("\n") + "\n");
    console.log(lines.join("\n"));
    process.exit(0);
  }
  if (send && !hasPlatformKeys()) throw new Error("--send needs FI_API_KEY and FI_SECRET_KEY. Without --send the spans stay on this machine.");
  const r = await traceAiRun(question, model, boardName === "synthetic" ? SYNTHETIC : REAL, undefined, { attributes: { "noticecheck.run": "live" } });
  const lines = formatSpans({ ...r, spans: spanList(r.spans) }, "live run");
  console.log(lines.join("\n"));
  mkdirSync(join(HERE, "traces"), { recursive: true });
  const { spans, otlp, decision, verdicts, ...rest } = r;
  writeFileSync(join(HERE, "traces", `${name}.traceai.json`), JSON.stringify({ ...rest, project: PROJECT, exporter: send ? "local, then sent to Future AGI" : "local only (spanProcessors replaces the Future AGI exporter)", spans: spanList(spans) }, null, 2) + "\n");
  writeFileSync(join(HERE, "traces", `${name}.otlp.json`), JSON.stringify(otlp, null, 2) + "\n");
  writeFileSync(join(HERE, "traces", `${name}.traceai.txt`), lines.join("\n") + "\n");
  console.log(`\nsaved traces/${name}.traceai.json, traces/${name}.otlp.json and traces/${name}.traceai.txt`);
  if (send) {
    await sendSpans(spans);
    console.log(`sent ${spans.length} spans to the Future AGI project ${PROJECT}, trace ${spans[0]!.spanContext().traceId}`);
  }
}
