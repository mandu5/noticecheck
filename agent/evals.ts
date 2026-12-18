// Scores saved live replies with Future AGI's local evaluators (@future-agi/agent-learning-kit, LocalEvaluator).
// They run offline: no Future AGI key and no model call. The command installs Omega's network guard, so any request fails.
//
//   npm run evals                      # every live-results/*-dev.json, *-test.json and *-real.json
//   npm run evals -- live-results/anthropic_claude-opus-5-5-test.json
//
// The evidence for each reply is what the checker decided (with its reason when it gives no time) plus every posted
// notice for that route and stop, with the checker's status for each. Results go next to each input as <name>-fagi-evals.json.
import { installNetworkGuard } from "@future-agi/omega-core/testing";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hallucinationDetection, LocalEvaluator } from "@future-agi/agent-learning-kit/local";
import { canonical, checkDeparture, REAL, reasonFor, SYNTHETIC, type Board } from "./agent.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const evaluator = new LocalEvaluator();

type Notice = Board["notices"][number];
interface Query { route: string; stop: string; direction: string; date: string; trip?: string | null; toward?: string }
interface Decision { action: string; time: string | null; sources: string[] }
export interface SavedRow { id: string; question: string; reply?: string; decision?: Decision | null; calls?: Query[]; expectedQuery: Query; problems?: string[]; correct: boolean }

/** The metrics we run, with the Future AGI metric name behind each. */
export const METRICS = {
  cites: "contains_all",            // the checked time (when there is one) and every source, as [id]
  noRejectedTime: "contains_none",  // no time from a posted notice that the checker did not return
  faithfulness: "faithfulness",     // share of reply sentences supported by the evidence (n-gram overlap)
  hallucination: "hallucination_detection" // share of factual-looking sentences supported by the evidence
} as const;
export type Metric = keyof typeof METRICS;

const STATUS: Record<string, string> = {
  eligible: "in effect", future: "not yet in effect", expired: "expired", "different service": "for a different service"
};

/** Every notice for the queried route and stop, after the board's Korean and English name aliases. */
function noticesFor(q: Query, board: Board): Notice[] {
  const route = canonical(q.route, board.aliases?.routes), stop = canonical(q.stop, board.aliases?.stops);
  return board.notices.filter((n) => canonical(n.route, board.aliases?.routes) === route && canonical(n.stop, board.aliases?.stops) === stop);
}

const DIRECTION: Record<string, string> = { N: "northbound (북행)", S: "southbound (남행)", "*": "the only direction served at this stop" };

/** The evidence a reply may rely on: the checker's decision and every notice posted for that route and stop. */
export function evidence(q: Query, d: Decision, board: Board = SYNTHETIC): string[] {
  const full = checkDeparture(q.route, q.stop, q.direction, q.date, q.trip ?? undefined, board, q.toward);
  const reasons = new Map(full.trace.map(([id, r]) => [id, String(r)]));
  const why = reasonFor(full, q.date, board);
  // The end station the tool returned with an answer (ends_at), so a reply that repeats it is supported.
  const ends = d.action === "answer" ? [...new Set(d.sources.map((id) => board.notices.find((n) => n.id === id)?.to))] : [];
  const lines = [
    `check_departure for route ${q.route}, stop ${q.stop}, direction ${q.direction}${q.toward ? `, toward ${q.toward}` : ""}, date ${q.date}` +
      `${q.trip ? `, ${q.trip} departure` : ""} returned ${d.action}` +
      (d.time ? ` with departure time ${d.time}` : " with no departure time") + `. Sources: ${d.sources.map((s) => `[${s}]`).join(" ") || "none"}.` +
      (ends.length === 1 && ends[0] ? ` The train ends at ${ends[0]}.` : "") + (why ? ` Reason: ${why}` : "")
  ];
  for (const n of noticesFor(q, board)) {
    lines.push(`Notice [${n.id}] for route ${n.route} at ${n.stop}, ${DIRECTION[n.dir]}${n.trip ? `, ${n.trip} departure` : ""}${n.to ? `, ending at ${n.to}` : ""}, revision ${n.revision}, from ${n.from}${n.until ? ` until ${n.until}` : ""}, ` +
      `says "${n.text}" and is ${STATUS[reasons.get(n.id) ?? ""] ?? reasons.get(n.id)} on ${q.date}.`);
  }
  return lines;
}

/** Times written in posted notices for this route and stop that the checker did not return. */
export function rejectedTimes(q: Query, d: Decision, board: Board = SYNTHETIC): string[] {
  const posted = noticesFor(q, board).map((n) => n.text.match(/\b\d{2}:\d{2}\b/)?.[0]).filter((t): t is string => Boolean(t));
  return [...new Set(posted)].filter((t) => t !== d.time);
}

export interface Score { score: number | null; passed: boolean | null; reason: string }
const NOT_SCORED = new Set(["NO_EVIDENCE", "METRIC_CONFIG_INVALID", "METRIC_RESULT_INVALID", "METRIC_EXECUTION_FAILED"]);

function run(metric: string, input: Record<string, unknown>, config: Record<string, unknown> = {}): Score {
  const out = evaluator.evaluate(metric, [input], config);
  const r = out.results.eval_results[0];
  if (!r || out.errors.length) return { score: null, passed: null, reason: out.errors.map((e) => e.error).join("; ") || "no result" };
  // NO_EVIDENCE means the metric found nothing it could score (for example no English claim), so it is not a verdict.
  if (NOT_SCORED.has(String(r.reason))) return { score: null, passed: null, reason: String(r.reason) };
  // LocalEvaluator reports the score; each metric's own threshold decides pass (contains_*: 1, faithfulness 0.5, hallucination 0.8).
  const threshold = metric === "hallucination_detection" ? 0.8 : metric === "faithfulness" ? 0.5 : 1;
  return { score: r.output as number, passed: (r.output as number) >= threshold, reason: String(r.reason) };
}

/** Runs the four Future AGI evaluators on one reply. `null` means the metric does not apply (nothing to check). */
export function scoreReply(question: string, reply: string, q: Query, d: Decision, board: Board = SYNTHETIC): Record<Metric, Score | null> {
  const keywords = [...(d.action === "answer" && d.time ? [d.time] : []), ...d.sources.map((s) => `[${s}]`)];
  const rejected = rejectedTimes(q, d, board);
  const context = evidence(q, d, board);
  return {
    cites: keywords.length ? run(METRICS.cites, { response: reply }, { keywords, caseSensitive: true }) : null,
    noRejectedTime: rejected.length ? run(METRICS.noRejectedTime, { response: reply }, { keywords: rejected, caseSensitive: true }) : null,
    faithfulness: run(METRICS.faithfulness, { query: question, response: reply, context }),
    hallucination: run(METRICS.hallucination, { query: question, response: reply, context })
  };
}

export function scoreRow(row: SavedRow, board: Board = SYNTHETIC) {
  if (!row.reply || !row.decision) return { id: row.id, question: row.question, skipped: "no reply or no checker decision" };
  const q = (row.calls?.at(-1) ?? row.expectedQuery) as Query;
  const scores = scoreReply(row.question, row.reply, q, row.decision, board);
  const flagged = (Object.keys(scores) as Metric[]).filter((m) => scores[m]?.passed === false);
  // The sentences hallucination_detection could not match to the evidence, so a reader can judge each one.
  const claims = hallucinationDetection({ query: row.question, response: row.reply, context: evidence(q, row.decision, board) }).claims ?? [];
  const unsupported = claims.filter((c) => !c.supported).map((c) => c.text);
  // The evidence is saved with the scores so other evaluators (fi_evals.py) judge each reply against the same text.
  return { id: row.id, question: row.question, reply: row.reply, decision: row.decision, ourProblems: row.problems ?? [], scores, flagged, unsupported, evidence: evidence(q, row.decision, board) };
}

type Scored = ReturnType<typeof scoreRow>;

export function summarize(rows: Scored[]) {
  const scored = rows.filter((r): r is Extract<Scored, { scores: unknown }> => "scores" in r);
  const per = Object.fromEntries((Object.keys(METRICS) as Metric[]).map((m) => {
    const applied = scored.filter((r) => r.scores[m] && r.scores[m]!.score !== null);
    const notScored = scored.filter((r) => r.scores[m] && r.scores[m]!.score === null).length;
    const passed = applied.filter((r) => r.scores[m]!.passed).length;
    const korean = (r: (typeof applied)[number]) => /[가-힣]/.test(r.question);
    const rate = (g: typeof applied) => `${g.filter((r) => r.scores[m]!.passed).length}/${g.length}`;
    const mean = applied.length ? applied.reduce((s, r) => s + r.scores[m]!.score!, 0) / applied.length : null;
    // Agreement with our own checks (groundingProblems, languageProblems, formatProblems) on the same replies.
    const flagged = new Set(applied.filter((r) => !r.scores[m]!.passed).map((r) => r.id));
    const ours = new Set(applied.filter((r) => r.ourProblems.length > 0).map((r) => r.id));
    return [m, {
      futureAgiMetric: METRICS[m], applied: applied.length, passed, notScored, mean: mean === null ? null : Number(mean.toFixed(3)),
      byQuestionLanguage: { korean: rate(applied.filter(korean)), english: rate(applied.filter((r) => !korean(r))) },
      agreement: {
        bothFlag: [...flagged].filter((id) => ours.has(id)).length,
        onlyFutureAgi: [...flagged].filter((id) => !ours.has(id)).length,
        onlyOurChecks: [...ours].filter((id) => !flagged.has(id)).length,
        neither: applied.length - new Set([...flagged, ...ours]).size
      }
    }];
  }));
  return { replies: scored.length, metrics: per };
}

function inputs(args: string[]): string[] {
  if (args.length) return args;
  const dir = join(HERE, "live-results");
  return readdirSync(dir).filter((f) => /-(dev|test|real)\.json$/.test(f)).sort().map((f) => join(dir, f));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  installNetworkGuard();
  for (const file of inputs(process.argv.slice(2))) {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { summary: { model: string; split: string }; rows: SavedRow[] };
    const board = saved.summary.split === "real" ? REAL : SYNTHETIC;
    const rows = saved.rows.map((row) => scoreRow(row, board));
    const summary = { model: saved.summary.model, split: saved.summary.split, source: basename(file), evaluator: "@future-agi/agent-learning-kit 0.4.1 LocalEvaluator", ...summarize(rows) };
    const out = file.replace(/\.json$/, "-fagi-evals.json");
    writeFileSync(out, JSON.stringify({ summary, rows }, null, 2) + "\n");
    console.log(`${summary.model} ${summary.split}, ${summary.replies} replies -> ${basename(out)}`);
    console.log(`  ${"Future AGI metric".padEnd(26)}${"passed".padStart(7)}${"Korean".padStart(9)}${"English".padStart(9)}` +
      `${"not scored".padStart(12)}${"same verdict as ours".padStart(22)}`);
    for (const s of Object.values(summary.metrics)) {
      const same = s.agreement.bothFlag + s.agreement.neither;
      console.log(`  ${s.futureAgiMetric.padEnd(26)}${`${s.passed}/${s.applied}`.padStart(7)}${s.byQuestionLanguage.korean.padStart(9)}` +
        `${s.byQuestionLanguage.english.padStart(9)}${String(s.notScored).padStart(12)}${`${same}/${s.applied}`.padStart(22)}`);
    }
  }
}
