// Records one full run of the agent as a readable, step-by-step trace. Omega's own trace (an InMemoryTraceSink passed
// to the run) gives every step with its time, token counts and finish reason, but by design it records no text. This
// joins those events with what each step carried (question, tool arguments, checker output, reply), then adds our
// three checks and the Future AGI evals on the reply.
//
//   ANTHROPIC_API_KEY=... npm run trace -- "What time does the northbound R14 leave Bay2 today?" [vendor:model] [name]
//
// Prints the trace and saves traces/<name>.json (with Omega's raw events) and traces/<name>.txt.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryTraceSink } from "@future-agi/omega-core";
import { ask, BOARD, checkDeparture } from "./agent.ts";
import { scoreReply } from "./evals.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const WIDTH = 96;

interface Step { ms: number; step: string; detail: string; lines?: [string, string][] }
interface Args { route: string; stop: string; direction: string; date: string }

/** Display width in a terminal: Hangul takes two columns. */
function width(s: string): number {
  let w = 0;
  for (const c of s) w += /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(c) ? 2 : 1;
  return w;
}

function wrap(text: string, room: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && width(line) + 1 + width(word) > room) { out.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

const STATUS: Record<string, string> = { eligible: "in effect", future: "not yet in effect", expired: "expired", "different service": "other service" };

export async function traceRun(question: string, model: string, today = "2026-12-17") {
  const sink = new InMemoryTraceSink();
  const run = await ask(question, model, today, { trace: sink });
  const events = await sink.list(run.result.traceId);
  const t0 = Date.parse(events[0]!.timestamp);
  const ms = (e: { timestamp: string }) => Date.parse(e.timestamp) - t0;
  const calls = run.result.messages.flatMap((m) => m.toolCalls ?? []);
  const results = run.result.toolResults;
  const steps: Step[] = [];
  let tokensIn = 0, tokensOut = 0, toolIndex = 0;
  for (const e of events) {
    const d = e.data as Record<string, any>;
    if (e.kind === "run.started") steps.push({ ms: ms(e), step: "run started", detail: `agent ${d.agentName}, model ${model}` });
    if (e.kind === "model.requested") steps.push({ ms: ms(e), step: `model call ${d.turn + 1}`, detail: `${d.messageCount} messages, ${d.toolCount} tool` });
    if (e.kind === "model.responded") {
      tokensIn += d.usage?.inputTokens ?? 0;
      tokensOut += d.usage?.outputTokens ?? 0;
      const step: Step = { ms: ms(e), step: "model answered", detail: `${d.finishReasons?.join(", ")}, ${d.usage?.inputTokens} in / ${d.usage?.outputTokens} out tokens` };
      if (d.hasToolCalls) {
        const call = calls[toolIndex]!;
        const a = call.arguments as unknown as Args;
        step.lines = [["tool call", `${call.name} route=${a.route} stop=${a.stop} direction=${a.direction} date=${a.date}`]];
      } else {
        step.lines = [["reply", String(run.result.content)]];
      }
      steps.push(step);
    }
    if (e.kind === "tool.started") steps.push({ ms: ms(e), step: "tool started", detail: `${d.name}, arguments match its JSON Schema` });
    if (e.kind === "tool.finished" && (d.preflightDenied || !results[toolIndex]?.ok)) {
      steps.push({ ms: ms(e), step: "tool rejected", detail: `${d.name}: arguments do not match its JSON Schema, so the model retries` });
      toolIndex++;
    } else if (e.kind === "tool.finished") {
      const call = calls[toolIndex]!;
      const result = results[toolIndex]!;
      const a = call.arguments as unknown as Args;
      // The tool gives the model only action, time, sources and reason. The checker's per-notice status comes from the
      // same deterministic rules on the same arguments.
      const status = new Map(checkDeparture(a.route, a.stop, a.direction, a.date).trace.map(([id, r]) => [id, String(r)]));
      const here = (BOARD as { id: string; route: string; stop: string; revision: number }[]).filter((n) => n.route === a.route && n.stop === a.stop);
      const checker = [...here.map((n) => `[${n.id}] revision ${n.revision}, ${STATUS[status.get(n.id)!] ?? status.get(n.id)}`),
        `${status.size - 1 - here.length} other notices skipped`].join("; ");
      const out = result.content as { action: string; time: string | null; sources: string[]; reason?: string };
      const lines: [string, string][] = [
        ["notices", checker],
        ["tool output", `${out.action}, time ${out.time ?? "none"}, sources ${out.sources.map((s) => `[${s}]`).join(" ")}`]
      ];
      if (out.reason) lines.push(["reason", out.reason]);
      steps.push({ ms: ms(e), step: "tool finished", detail: `${result.ok ? "ok" : "rejected"} in ${d.durationMs} ms`, lines });
      toolIndex++;
    }
    if (e.kind === "run.finished") steps.push({ ms: ms(e), step: "run finished", detail: `${tokensIn} in / ${tokensOut} out tokens in total` });
  }
  const reply = String(run.result.content);
  const lastCall = calls.at(-1)!.arguments as unknown as Args;
  const evals = run.decision ? scoreReply(question, reply, lastCall, run.decision) : null;
  return {
    question, model, today, traceId: run.result.traceId, reply, decision: run.decision,
    checks: { grounding: run.grounding, language: run.language, format: run.format, passed: run.problems.length === 0 },
    futureAgiEvals: evals, tokens: { input: tokensIn, output: tokensOut }, steps, omegaEvents: events
  };
}

type Trace = Awaited<ReturnType<typeof traceRun>>;

/** The trace as terminal text, at most WIDTH columns. */
export function formatTrace(t: Trace, label: string): string[] {
  const out = [`NoticeCheck trace, ${label}, ${t.model}`, ...wrap(`question: ${t.question}`, WIDTH), ""];
  for (const s of t.steps) {
    out.push(`${`+${s.ms.toLocaleString("en-US")} ms`.padStart(10)}  ${s.step.padEnd(15)} ${s.detail}`);
    for (const [k, v] of s.lines ?? []) {
      const room = WIDTH - 28;
      wrap(v, room).forEach((line, i) => out.push(`${" ".repeat(12)}${(i === 0 ? k : "").padEnd(16)}${line}`));
    }
  }
  const mark = (problems: string[]) => (problems.length ? `FAIL (${problems.join("; ")})` : "pass");
  out.push("", `${"checks".padEnd(12)}grounding ${mark(t.checks.grounding)}, language ${mark(t.checks.language)}, format ${mark(t.checks.format)}`);
  if (t.futureAgiEvals) {
    const e = t.futureAgiEvals;
    const show = (name: string, s: { score: number | null; passed: boolean | null } | null) =>
      s === null ? `${name} n/a` : s.score === null ? `${name} not scored` : `${name} ${s.score.toFixed(2)} ${s.passed ? "pass" : "flag"}`;
    const parts = [show("cites", e.cites), show("no rejected time", e.noRejectedTime), show("faithfulness", e.faithfulness), show("hallucination", e.hallucination)];
    wrap(parts.join(", "), WIDTH - 12).forEach((line, i) => out.push(`${(i === 0 ? "Future AGI" : "").padEnd(12)}${line}`));
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [question, model = "anthropic:claude-opus-5-5", name = "latest"] = process.argv.slice(2);
  if (!question) throw new Error('Usage: npm run trace -- "What time does the northbound R14 leave Bay2 today?" [vendor:model] [name]');
  const t = await traceRun(question, model);
  const text = formatTrace(t, "live run");
  console.log(text.join("\n"));
  mkdirSync(join(HERE, "traces"), { recursive: true });
  writeFileSync(join(HERE, "traces", `${name}.json`), JSON.stringify({ ...t, text }, null, 2) + "\n");
  writeFileSync(join(HERE, "traces", `${name}.txt`), text.join("\n") + "\n");
  console.log(`\nsaved traces/${name}.json and traces/${name}.txt`);
}
