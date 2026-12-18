// Records one live run of the agent with Future AGI's traceAI (@traceai/fi-core 1.4.2) and keeps every span on this
// machine. register() gets our own span processor, which replaces traceAI's Future AGI exporter, so no span is sent.
//
// An Omega TraceSink opens a traceAI span when Omega starts a step (the run, each model call, each tool call) and closes
// it at the time Omega recorded for the end of that step. Omega's events carry no text, so the question, the tool
// arguments, the checker's output and the reply are attached from the run's result before the spans close. Our three
// checks and the Future AGI local evals become EVALUATOR spans. Attribute names follow traceAI's semantic conventions.
//
//   ANTHROPIC_API_KEY=... npm run traceai -- "4호선 불암산역 오이도 방면 막차 오늘 몇 시예요?" [vendor:model] [name] [synthetic]
//
// The board is the real one (real/board.json, today 2026-12-18) unless the last argument is "synthetic". Saves
// traces/<name>.traceai.json (the spans), traces/<name>.otlp.json (the same spans as an OTLP/HTTP JSON request body)
// and traces/<name>.traceai.txt (the span tree). Every HTTP request the process makes is listed in the JSON file.
import { subscribe } from "node:diagnostics_channel";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { context, trace, type Span } from "@opentelemetry/api";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { Message, TraceEvent } from "@future-agi/omega-core";
import { ProjectType, register, SimpleSpanProcessor } from "@traceai/fi-core";
import { FISpanKind, SemanticConventions as SC } from "@traceai/fi-semantic-conventions";
import { ask, INSTRUCTIONS, makeCheckDepartureTool, REAL, SYNTHETIC, type Board } from "./agent.ts";
import { scoreReply } from "./evals.ts";
import { REAL_TODAY } from "./live.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PROJECT = "noticecheck";

/** The fields of an OpenTelemetry ReadableSpan that we read. */
interface FinishedSpan {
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

const ms = (t: [number, number]) => t[0] * 1000 + t[1] / 1e6;
const columns = (s: string) => [...s].reduce((w, c) => w + (/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(c) ? 2 : 1), 0);
const json = (v: unknown) => JSON.stringify(v);
const text = (m: Message) => (typeof m.content === "string" ? m.content : json(m.content));

export async function traceAiRun(question: string, model: string, board: Board = REAL, today = board === REAL ? REAL_TODAY : "2026-12-17") {
  const requests = watchRequests();
  const exporter = new LocalExporter();
  // spanProcessors replaces the default Future AGI exporter; setGlobalTracerProvider false leaves no global state behind.
  const provider = register({
    projectName: PROJECT, projectType: ProjectType.OBSERVE, setGlobalTracerProvider: false,
    spanProcessors: [new SimpleSpanProcessor(exporter as never)]
  });
  const tracer = provider.getTracer("noticecheck");
  const under = (parent: Span) => trace.setSpan(context.active(), parent);

  // Spans open live, as Omega records each step; each keeps the end time Omega recorded and closes after the run.
  const events: TraceEvent[] = [];
  const open: { span: Span; kind: "llm" | "tool"; index: number; end?: Date; data?: Record<string, any> }[] = [];
  let root: Span | undefined, agent: Span | undefined, agentEnd: Date | undefined;
  let llmIndex = 0, toolIndex = 0;
  const sink = {
    record(e: TraceEvent) {
      events.push(e);
      const at = new Date(e.timestamp);
      const d = e.data as Record<string, any>;
      if (e.kind === "run.started") {
        root = tracer.startSpan("noticecheck question", { startTime: at, attributes: { [SC.FI_SPAN_KIND]: FISpanKind.CHAIN } });
        agent = tracer.startSpan(`${d.agentName} agent`, { startTime: at, attributes: { [SC.FI_SPAN_KIND]: FISpanKind.AGENT } }, under(root));
      } else if (e.kind === "model.requested") {
        const span = tracer.startSpan(`model call ${d.turn + 1}`, { startTime: at, attributes: { [SC.FI_SPAN_KIND]: FISpanKind.LLM } }, under(agent!));
        open.push({ span, kind: "llm", index: llmIndex++ });
      } else if (e.kind === "model.responded") {
        const s = open.findLast((x) => x.kind === "llm" && !x.end)!;
        s.end = at; s.data = d;
      } else if (e.kind === "tool.started") {
        const span = tracer.startSpan(String(d.name), { startTime: at, attributes: { [SC.FI_SPAN_KIND]: FISpanKind.TOOL } }, under(agent!));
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

  for (const s of open) {
    const d = s.data ?? {};
    if (s.kind === "llm") {
      const turn = turns[s.index];
      s.span.setAttributes({
        [SC.LLM_PROVIDER]: vendor, [SC.LLM_MODEL_NAME]: modelName,
        [SC.LLM_TOKEN_COUNT_PROMPT]: d.usage?.inputTokens ?? 0, [SC.LLM_TOKEN_COUNT_COMPLETION]: d.usage?.outputTokens ?? 0,
        [SC.LLM_TOKEN_COUNT_TOTAL]: (d.usage?.inputTokens ?? 0) + (d.usage?.outputTokens ?? 0),
        [SC.GEN_AI_RESPONSE_FINISH_REASONS]: d.finishReasons ?? [],
        [SC.GEN_AI_TOOL_DEFINITIONS]: json([{ name: tool.name, description: tool.description, input_schema: tool.inputSchema }]),
        ...(turn ? { [SC.LLM_INPUT_MESSAGES]: json(turn.input), [SC.LLM_OUTPUT_MESSAGES]: json([turn.output]), [SC.OUTPUT_VALUE]: turn.output.content } : {})
      });
    } else {
      const call = result.messages.flatMap((m) => m.toolCalls ?? [])[s.index];
      const out = result.toolResults[s.index];
      s.span.setAttributes({
        [SC.TOOL_NAME]: tool.name, [SC.TOOL_DESCRIPTION]: tool.description, [SC.TOOL_JSON_SCHEMA]: json(tool.inputSchema),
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
  const checks = tracer.startSpan("noticecheck checks", { attributes: { [SC.FI_SPAN_KIND]: FISpanKind.EVALUATOR } }, under(root!));
  checks.setAttributes({
    [SC.INPUT_VALUE]: reply, [SC.OUTPUT_VALUE]: json({ grounding: run.grounding, language: run.language, format: run.format }),
    "eval.passed": run.problems.length === 0
  });
  checks.end();
  const lastCall = result.messages.flatMap((m) => m.toolCalls ?? []).at(-1)?.arguments as never;
  const fagi = tracer.startSpan("future agi local evals", { attributes: { [SC.FI_SPAN_KIND]: FISpanKind.EVALUATOR } }, under(root!));
  const scores = run.decision && lastCall ? scoreReply(question, reply, lastCall, run.decision, board) : null;
  fagi.setAttributes({ [SC.INPUT_VALUE]: reply, [SC.OUTPUT_VALUE]: json(scores), "eval.library": "@future-agi/agent-learning-kit 0.4.1 LocalEvaluator" });
  fagi.end();
  root!.setAttributes({ [SC.INPUT_VALUE]: question, [SC.OUTPUT_VALUE]: reply, "noticecheck.today": today, "noticecheck.board": board === REAL ? "real" : "synthetic" });
  root!.end();
  await provider.forceFlush();
  await provider.shutdown();

  const otlp = JSON.parse(new TextDecoder().decode(JsonTraceSerializer.serializeRequest(exporter.spans as never)!));
  return { question, model, today, reply, problems: run.problems, scores, spans: exporter.spans, otlp, requests: [...requests].sort(), events };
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
    if (s.name === "noticecheck checks") show("result", a["eval.passed"] ? "grounding, language and format pass" : a[SC.OUTPUT_VALUE]);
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
  const [question, model = "anthropic:claude-opus-5-5", name = "latest", boardName = "real"] = process.argv.slice(2);
  if (!question) throw new Error('Usage: npm run traceai -- "4호선 불암산역 오이도 방면 막차 오늘 몇 시예요?" [vendor:model] [name] [synthetic]');
  if (question === "--from") {
    // Prints a saved trace again, without calling the model: npm run traceai -- --from traces/<name>.traceai.json
    const saved = JSON.parse(readFileSync(model, "utf8"));
    const lines = formatSpans(saved, "live run");
    writeFileSync(model.replace(/\.json$/, ".txt"), lines.join("\n") + "\n");
    console.log(lines.join("\n"));
    process.exit(0);
  }
  const r = await traceAiRun(question, model, boardName === "synthetic" ? SYNTHETIC : REAL);
  const lines = formatSpans({ ...r, spans: spanList(r.spans) }, "live run");
  console.log(lines.join("\n"));
  mkdirSync(join(HERE, "traces"), { recursive: true });
  const { spans, otlp, ...rest } = r;
  writeFileSync(join(HERE, "traces", `${name}.traceai.json`), JSON.stringify({ ...rest, project: PROJECT, exporter: "local only (spanProcessors replaces the Future AGI exporter)", spans: spanList(spans) }, null, 2) + "\n");
  writeFileSync(join(HERE, "traces", `${name}.otlp.json`), JSON.stringify(otlp, null, 2) + "\n");
  writeFileSync(join(HERE, "traces", `${name}.traceai.txt`), lines.join("\n") + "\n");
  console.log(`\nsaved traces/${name}.traceai.json, traces/${name}.otlp.json and traces/${name}.traceai.txt`);
}
