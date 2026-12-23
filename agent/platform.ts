// Puts NoticeCheck's saved runs on the Future AGI platform, scores them there, and reads everything back.
//
//   npm run platform                  # no keys, no network: replays every saved run below and lists what would be sent
//   npm run platform -- send          # replays them, then sends the traces to the project "noticecheck"
//   npm run platform -- evals         # runs our five checks on the platform, as a code eval on every trace
//   npm run platform -- verify        # reads traces, spans and eval results back and compares them with the saved runs
//
// The last three need FI_API_KEY and FI_SECRET_KEY. No command here calls a model. A saved run has the question, the tool
// call, the reply and the token totals, but no step times. So each one is replayed: Omega runs again, gets the saved tool
// call and reply in place of a model, and really runs the checker and the checks. Every span says it is a replay, and its
// times are the replay's own. The one trace with real model times is the live run saved in traces/ on 2026-12-18.
import { replyExchange, withReplay, installNetworkGuard } from "@future-agi/omega-core/testing";
import { Client } from "@future-agi/sdk";
import type { Span } from "@opentelemetry/api";
import { SemanticConventions as SC } from "@traceai/fi-semantic-conventions";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { declineProblems, directionProblems, formatProblems, groundingProblems, languageProblems, REAL, SYNTHETIC, type Board } from "./agent.ts";
import { REAL_TODAY } from "./live.ts";
import { hasPlatformKeys, localTracer, PROJECT, sendSpans, spanList, traceAiRun, type FinishedSpan } from "./traceai.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SENT = join(HERE, "traces", "platform-sent.json");
const READ_BACK = join(HERE, "traces", "platform-verify.json");
const LIVE = join(HERE, "traces", "opus-l4-last-oido.otlp.json");

/** The saved results we send: the test split before and after the direction fix, and the real notices. */
const FILES = [
  { file: "before-direction/anthropic_claude-haiku-5-5-test.json", version: "before direction fix" },
  { file: "before-direction/anthropic_claude-opus-5-5-test.json", version: "before direction fix" },
  { file: "anthropic_claude-haiku-5-5-test.json", version: "after direction fix" },
  { file: "anthropic_claude-opus-5-5-test.json", version: "after direction fix" },
  { file: "anthropic_claude-haiku-5-5-real.json", version: "real notices" },
  { file: "anthropic_claude-opus-5-5-real.json", version: "real notices" }
] as const;

interface Row {
  id: string; kind: string; question: string; reply: string; calls: Record<string, unknown>[];
  decision: { action: string; time: string | null; sources: string[] }; usage: { input: number; output: number };
}
export interface SavedRun { version: string; model: string; board: Board; today: string; row: Row }

/** The board of the runs before the direction fix: same notices, and the tool's earlier reason. */
const SYNTHETIC_BEFORE: Board = { ...SYNTHETIC, beforeDirectionFix: true };

export function savedRuns(): SavedRun[] {
  return FILES.flatMap(({ file, version }) => {
    const saved = JSON.parse(readFileSync(join(HERE, "live-results", file), "utf8")) as { summary: { model: string }; rows: Row[] };
    const real = version === "real notices";
    const board = real ? REAL : version === "before direction fix" ? SYNTHETIC_BEFORE : SYNTHETIC;
    return saved.rows.map((row) => ({ version, model: saved.summary.model, board, today: real ? REAL_TODAY : "2026-12-17", row }));
  });
}

/** Replays one saved run through Omega and returns its spans. Throws when the replay differs from what was saved. */
export async function replay({ version, model, board, today, row }: SavedRun) {
  const exchanges = [
    replyExchange(model, { id: "01", toolCalls: [{ id: "call_01", name: "check_departure", arguments: row.calls.at(-1)! }] }),
    replyExchange(model, { id: "02", text: row.reply })
  ];
  const attributes = {
    "noticecheck.run": "replay of a saved run", "noticecheck.version": version, "noticecheck.case": row.id, "noticecheck.kind": row.kind,
    "noticecheck.measured_on": "2026-12-18", "noticecheck.times": "of the replay, not of the model"
  };
  // The same question to the same model before and after the fix shares a session, so the two open side by side.
  const labels = { name: `saved run, ${version}`, attributes, session: `${row.id} ${model.split(":")[1]}`, tags: [version, "saved run"], savedTokens: row.usage };
  const { result: run } = await withReplay({ exchanges }, () => traceAiRun(row.question, model, board, today, labels));
  const { action, time, sources } = run.decision ?? {};
  if (run.reply !== row.reply || !isDeepStrictEqual({ action, time, sources }, row.decision)) {
    throw new Error(`the replay of ${row.id} (${model}, ${version}) differs from the saved run`);
  }
  return run;
}

interface OtlpValue { stringValue?: string; intValue?: number | string; doubleValue?: number; boolValue?: boolean; arrayValue?: { values: OtlpValue[] } }
interface OtlpSpan {
  traceId: string; spanId: string; parentSpanId?: string; name: string; startTimeUnixNano: string; endTimeUnixNano: string;
  attributes: { key: string; value: OtlpValue }[];
}
const plain = (v: OtlpValue): unknown =>
  v.arrayValue ? v.arrayValue.values.map(plain) : v.intValue !== undefined ? Number(v.intValue) : v.stringValue ?? v.doubleValue ?? v.boolValue;

/** Records the live run saved on 2026-12-18 again, with the IDs, times, tokens and text it had. */
export async function liveSpans(): Promise<FinishedSpan[]> {
  const body = JSON.parse(readFileSync(LIVE, "utf8")) as { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };
  const saved = body.resourceSpans[0]!.scopeSpans[0]!.spans;
  // The recording is older than noticecheck.action and noticecheck.decision, so they come from the checker's output in it.
  const tool = JSON.parse(String(plain(saved.find((s) => s.name === "check_departure")!.attributes.find((a) => a.key === SC.OUTPUT_VALUE)!.value)));
  const decision = JSON.stringify({ action: tool.action, time: tool.time, sources: tool.sources });
  // Parents first, so each child can name its parent.
  const depth = (s: OtlpSpan): number => (s.parentSpanId ? 1 + depth(saved.find((p) => p.spanId === s.parentSpanId)!) : 0);
  const ordered = [...saved].sort((a, b) => depth(a) - depth(b));
  let next = ordered[0]!;
  const { start, close } = localTracer(
    { attributes: { "noticecheck.run": "live", "noticecheck.version": "real notices", "noticecheck.measured_on": "2026-12-18" }, tags: ["real notices", "live run"] },
    { generateTraceId: () => next.traceId, generateSpanId: () => next.spanId });
  const nano = (t: string): [number, number] => [Number(BigInt(t) / 1_000_000_000n), Number(BigInt(t) % 1_000_000_000n)];
  const open = new Map<string, Span>();
  for (next of ordered) {
    const recorded = Object.fromEntries(next.attributes.map((a) => [a.key, plain(a.value)]));
    const attributes = next.parentSpanId ? recorded : { ...recorded, "noticecheck.action": tool.action, "noticecheck.decision": decision };
    open.set(next.spanId, start(next.name, attributes, open.get(next.parentSpanId ?? ""), nano(next.startTimeUnixNano)));
  }
  for (const s of saved) open.get(s.spanId)!.end(nano(s.endTimeUnixNano));
  return close();
}

const CHECKS = ["grounding", "language", "format", "direction", "decline"] as const;
type Check = (typeof CHECKS)[number];

/** What we keep about each sent trace, enough to find it and compare it later. */
export interface SentTrace {
  traceId: string; name: string; version: string; model: string; case: string; kind: string; question: string; reply: string;
  spans: { spanId: string; parentSpanId: string | null; name: string; kind: string; digest: string }[];
  /** The checker's decision, and the problems each check found locally. An empty list is a pass. */
  action: string; verdicts: Record<Check, string[]>;
}

/** A fingerprint of every attribute of a span. The platform adds fi.cost.kind to model spans itself, so that one is left out. */
function digest(attributes: Record<string, unknown>): string {
  const entries = Object.entries(attributes).filter(([key]) => key !== "fi.cost.kind").sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
}

const describe = (spans: FinishedSpan[]) =>
  spanList(spans).map((s) => ({ spanId: s.spanId, parentSpanId: s.parentSpanId, name: s.name, kind: String(s.kind), digest: digest(s.attributes) }));

/** Replays every saved run and adds the live one. Nothing is sent. */
export async function prepare(runs = savedRuns()): Promise<{ traces: SentTrace[]; spans: FinishedSpan[] }> {
  const traces: SentTrace[] = [], spans: FinishedSpan[] = [];
  for (const saved of runs) {
    const run = await replay(saved);
    const listed = describe(run.spans);
    traces.push({
      traceId: run.spans[0]!.spanContext().traceId, name: listed[0]!.name, version: saved.version, model: saved.model, case: saved.row.id, kind: saved.row.kind,
      question: run.question, reply: run.reply, action: saved.row.decision.action, spans: listed, verdicts: run.verdicts
    });
    spans.push(...run.spans);
  }
  const live = await liveSpans();
  const root = live.find((s) => !s.parentSpanContext)!;
  const question = String(root.attributes[SC.INPUT_VALUE]), reply = String(root.attributes[SC.OUTPUT_VALUE]);
  const decision = JSON.parse(String(root.attributes["noticecheck.decision"]));
  traces.push({
    traceId: root.spanContext().traceId, name: root.name, version: "real notices", model: "anthropic:claude-opus-5-5", case: "live run", kind: "live run",
    question, reply, action: decision.action, spans: describe(live), verdicts: {
      grounding: groundingProblems(reply, decision), language: languageProblems(question, reply), format: formatProblems(reply),
      direction: directionProblems(reply, decision), decline: declineProblems(reply, decision)
    }
  });
  spans.push(...live);
  return { traces, spans };
}

/** Our platform eval: what it reads from the root span of a trace. It runs all five checks and names the ones that fail. */
const OURS = { name: "noticecheck_checks", mapping: { input: SC.INPUT_VALUE, output: SC.OUTPUT_VALUE, decision: "noticecheck.decision" } };
const PASS = "Passes grounding, language, format, direction and decline.";
const failures = (verdicts: Record<Check, string[]>) => CHECKS.filter((c) => verdicts[c].length).map((c) => `${c}: ${verdicts[c].join(", ")}`).join("; ");

/** The JavaScript the platform runs: checks.ts without its types, and a function that calls every check. */
export function evalCode(): string {
  const source = stripTypeScriptTypes(readFileSync(join(HERE, "checks.ts"), "utf8")).replace(/^export /gm, "").replace(/[ \t]+$/gm, "");
  return `${source}
function evaluate({ input, output, decision }) {
  const checked = typeof decision === "string" ? JSON.parse(decision) : decision;
  const found = {
    grounding: groundingProblems(output, checked), language: languageProblems(input, output), format: formatProblems(output),
    direction: directionProblems(output, checked), decline: declineProblems(output, checked)
  };
  const failed = Object.entries(found).filter(([, problems]) => problems.length).map(([check, problems]) => check + ": " + problems.join(", "));
  return { score: failed.length ? 0 : 1, reason: failed.join("; ") || ${JSON.stringify(PASS)} };
}
`;
}

/** The platform's built-in refusal eval, for comparison. It runs on the replies where the checker gave no time. */
const BUILT_IN = { name: "is_refusal (built-in)", template: "is_refusal", mapping: { text: SC.OUTPUT_VALUE } };

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function projectId(client: Client): Promise<string> {
  const found = (await client.projects.list({ name: PROJECT })) as { projects?: { id: string; name: string }[] };
  const project = found.projects?.find((p) => p.name === PROJECT);
  if (!project) throw new Error(`No project ${PROJECT} on the platform yet. Run "npm run platform -- send" first.`);
  return project.id;
}

/** Creates our code eval, or updates its code, and returns the IDs of both evals' configurations in this project. */
async function evalConfigs(client: Client, project: string): Promise<{ ours: string; builtIn: string }> {
  const existing = (await client.evals.configs.list().toArray()).filter((c) => c.project === project);
  const config = async ({ name, mapping }: { name: string; mapping: Record<string, string> }, eval_template: string) =>
    existing.find((c) => c.name === name)?.id ?? (await client.evals.configs.create({ project, eval_template, name, mapping, config: { mapping } })).id!;
  const template = async (search: string, owner_filter: "user" | "system") =>
    (await client.evals.templates.list({ search, owner_filter })).items?.find((t) => t?.name === search)?.id;
  const settings = {
    eval_type: "code" as const, code: evalCode(), code_language: "javascript" as const, output_type: "pass_fail" as const, pass_threshold: 0.5,
    description: "NoticeCheck's five checks on a reply, against the checker's decision. No model.", tags: ["noticecheck"]
  };
  let id = await template(OURS.name, "user");
  if (id) await client.evals.templates.update(id, settings);
  else id = (await client.evals.templates.create({ name: OURS.name, ...settings })).id!;
  const refusal = await template(BUILT_IN.template, "system");
  if (!refusal) throw new Error(`The platform has no built-in eval ${BUILT_IN.template}`);
  return { ours: await config(OURS, id), builtIn: await config(BUILT_IN, refusal) };
}

interface ReadSpan { spanId: string; parentSpanId: string | null; name: string; kind: string; attributes: Record<string, unknown> }
/** `evals` lists every result an eval has on the root span, and `errors` counts the evals there that failed to run. */
export interface ReadTrace { spans: ReadSpan[]; evals: Record<string, { passed: boolean; reason: string }[]>; errors: number }

/** Calls fn on every item, at most `width` at a time. */
async function pool<T, R>(items: T[], width: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  }));
  return out;
}

/** One trace as the platform has it now: its span tree, and the eval results on its root span. Null when it has none. */
async function readTrace(client: Client, project: string, traceId: string): Promise<ReadTrace | null> {
  type Node = { observation_span: Record<string, any>; children?: Node[]; eval_scores?: { eval_name: string; score: number | null; explanation: string | null; status: string }[] };
  let detail: { observation_spans?: Node[] };
  try {
    detail = (await client.traces.get(traceId, { project_id: project })) as { observation_spans?: Node[] };
  } catch (error) {
    if ((error as { status?: number }).status === 404) return null;
    throw error;
  }
  const nodes: Node[] = [];
  const walk = (n: Node) => { nodes.push(n); n.children?.forEach(walk); };
  detail.observation_spans?.forEach(walk);
  const scores = nodes.find((n) => !n.observation_span.parent_span_id)?.eval_scores ?? [];
  const ran = scores.filter((e) => e.status === "completed" && e.score !== null);
  return {
    spans: nodes.map(({ observation_span: s }) => ({
      spanId: s.id, parentSpanId: s.parent_span_id ?? null, name: s.name, kind: String(s.observation_type).toUpperCase(), attributes: s.span_attributes ?? {}
    })),
    evals: Object.fromEntries([...new Set(ran.map((e) => e.eval_name))].map((name) =>
      [name, ran.filter((e) => e.eval_name === name).map((e) => ({ passed: e.score! >= 50, reason: e.explanation ?? "" }))])),
    errors: scores.length - ran.length
  };
}

/** The traces that already have a result from an eval configuration, read with one request per 500 traces. */
async function scored(client: Client, project: string, config: string): Promise<Set<string>> {
  const done = new Set<string>();
  for (let page = 0, more = true; more; page++) {
    const { table, metadata } = (await client.traces.list({ project_id: project, page_number: page, page_size: 500 })) as { table: Record<string, any>[]; metadata: { has_more?: boolean } };
    // A result reads { pass, fail }. An eval that did not run reads { error: true }.
    for (const row of table) if (row[config]?.pass || row[config]?.fail) done.add(String(row.trace_id).replaceAll("-", ""));
    more = Boolean(metadata.has_more);
  }
  return done;
}

/**
 * Runs both evals on the platform over the root span of every trace that has no result yet, so running it again adds
 * nothing. The free plan runs about 50 code evals a minute and about 300 an hour. Past that an eval ends as an error
 * row on the trace, inside a task that still says "completed", and reads like a failed check. So this counts what
 * really ran. When any eval of a task errored, it deletes the task, which takes its rows off the traces, and sends the
 * same traces again: one eval every ten minutes until the platform runs it, then twice as many each time, up to half
 * the batch that errored.
 */
export async function runEvals(client: Client, traces: SentTrace[], { batch = 40, pause = 75_000, wait = 600_000, settle = 60_000 } = {}): Promise<void> {
  const project = await projectId(client);
  const { ours, builtIn } = await evalConfigs(client, project);
  const total = traces.length + traces.filter((t) => t.action !== "answer").length;
  const missing = async () => {
    const [byOurs, byBuiltIn] = [await scored(client, project, ours), await scored(client, project, builtIn)];
    const root = (config: string) => (t: SentTrace) => ({ config, span: t.spans[0]!.spanId });
    return [
      ...traces.filter((t) => !byOurs.has(t.traceId)).map(root(ours)),
      ...traces.filter((t) => t.action !== "answer" && !byBuiltIn.has(t.traceId)).map(root(builtIn))
    ];
  };
  let size = batch, most = batch, refused = 0;
  for (let queue = await missing(); queue.length; queue = await missing()) {
    while (queue.length) {
      console.log(`${queue.length} of ${total} evals to run`);
      const started = Date.now();
      // One eval per task, so a task that has to go takes only its own rows with it.
      const part = queue.splice(0, size), again: typeof part = [];
      await Promise.all([ours, builtIn].map(async (config) => {
        const spans = part.filter((e) => e.config === config).map((e) => e.span);
        if (!spans.length) return;
        const name = config === ours ? OURS.name : BUILT_IN.name;
        const id = (await client.evals.tasks.create({ project, name, evals: [config], filters: { span_id: spans }, spans_limit: spans.length, run_type: "historical", row_type: "spans", sampling_rate: 100 })).id!;
        while (!["completed", "failed"].includes(String((await client.evals.tasks.get(id)).status)) && Date.now() - started < 300_000) await sleep(3000);
        const { success_count } = (await client.request("GET", "/tracer/eval-task/get_eval_task_logs/", { query: { eval_task_id: id } })) as { success_count: number };
        if (success_count === spans.length) return;
        await client.request("DELETE", `/tracer/eval-task/${id}/`);
        again.push(...spans.map((span) => ({ config, span })));
      }));
      if (!again.length) {
        size = Math.min(size * 2, most);
        refused = 0;
        if (queue.length) await sleep(Math.max(0, pause - (Date.now() - started)));
        continue;
      }
      queue.push(...again);
      // A single eval that errors says the platform is closed. A larger batch may itself be over the limit.
      if (part.length > 1) most = Math.floor(part.length / 2);
      size = 1;
      if (++refused > 8) throw new Error(`The platform does not run evals now. ${total - queue.length} of ${total} evals are done. Run the command again later to continue.`);
      console.log(`  the platform stopped running evals, removed the ${again.length} just sent, next try in ${Math.round(wait / 60_000)} minutes`);
      await sleep(wait);
    }
    // Rows of a deleted task stay on the traces for about half a minute, so look for gaps only after that.
    await sleep(settle);
  }
  console.log(`all ${total} evals have a result`);
}

/** What differs between a trace as sent and as the platform has it. An empty list means they are the same. */
export function differences(sent: SentTrace, read: ReadTrace | null): string[] {
  if (!read) return ["not on the platform"];
  const out: string[] = [];
  if (read.spans.length !== sent.spans.length) out.push(`${read.spans.length} spans instead of ${sent.spans.length}`);
  for (const span of sent.spans) {
    const got = read.spans.find((s) => s.spanId === span.spanId);
    if (!got) out.push(`span ${span.name} is missing`);
    else if (got.name !== span.name || got.kind !== span.kind || got.parentSpanId !== span.parentSpanId) out.push(`span ${span.name} has another name, kind or parent`);
    else if (digest(got.attributes) !== span.digest) out.push(`span ${span.name} has other attributes`);
  }
  const root = read.spans.find((s) => !s.parentSpanId)?.attributes;
  if (root?.[SC.INPUT_VALUE] !== sent.question || root?.[SC.OUTPUT_VALUE] !== sent.reply) out.push("the question or the reply differs");
  // The platform ran the checks itself, so its verdict and its reason must be the ones we get here.
  const failed = failures(sent.verdicts), ours = read.evals[OURS.name] ?? [];
  for (const { passed, reason } of ours) if (passed !== !failed || reason !== (failed || PASS)) out.push(`${OURS.name}: "${reason}" there, "${failed || PASS}" here`);
  // An error row or a second result reads like a failed check on the trace's Evals tab.
  const count = (name: string, want: number, got: number) => { if (got !== want) out.push(`${name} has ${got} results instead of ${want}`); };
  count(OURS.name, 1, ours.length);
  count(BUILT_IN.name, sent.action === "answer" ? 0 : 1, read.evals[BUILT_IN.name]?.length ?? 0);
  if (read.errors) out.push(`${read.errors} evals ended in an error`);
  return out;
}

/** Reads every trace back, compares it with what was sent, and counts the eval results as the platform has them. */
export async function verify(client: Client, traces: SentTrace[]) {
  const project = await projectId(client);
  const read = await pool(traces, 4, (t) => readTrace(client, project, t.traceId));
  const mismatches = traces.flatMap((t, i) => differences(t, read[i]!).map((d) => `${t.version}, ${t.model}, ${t.case}: ${d}`));
  const rate = (name: string, pick: (t: SentTrace) => boolean) => {
    const results = traces.flatMap((t, i) => (pick(t) ? (read[i]?.evals[name]?.slice(0, 1) ?? []) : []));
    return `${results.filter((r) => r.passed).length}/${results.length}`;
  };
  const passes = Object.fromEntries([...new Set(traces.map((t) => t.version))].map((version) => [version, Object.fromEntries(
    [...new Set(traces.filter((t) => t.version === version).map((t) => t.model))].map((model) => [model, rate(OURS.name, (t) => t.version === version && t.model === model)]))]));
  const korean = (t: SentTrace) => /[가-힣]/.test(t.question), declined = (t: SentTrace) => t.action !== "answer";
  return {
    project: PROJECT, checkedAt: new Date().toISOString(),
    traces: { sent: traces.length, readBack: read.filter(Boolean).length },
    spans: { sent: traces.reduce((n, t) => n + t.spans.length, 0), readBack: read.reduce((n, r) => n + (r?.spans.length ?? 0), 0) },
    evalRows: {
      results: read.reduce((n, r) => n + Object.values(r?.evals ?? {}).flat().length, 0),
      repeated: read.reduce((n, r) => n + Object.values(r?.evals ?? {}).reduce((m, e) => m + e.length - 1, 0), 0),
      errors: read.reduce((n, r) => n + (r?.errors ?? 0), 0)
    },
    [`${OURS.name} passed`]: passes,
    [`${BUILT_IN.name} saw a refusal`]: { "Korean replies without a time": rate(BUILT_IN.name, (t) => declined(t) && korean(t)), "English replies without a time": rate(BUILT_IN.name, (t) => declined(t) && !korean(t)) },
    mismatches
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2] ?? "list";
  if (!["list", "send", "evals", "verify"].includes(command)) throw new Error("Usage: npm run platform [-- send | evals | verify]");
  if (command !== "list" && !hasPlatformKeys()) {
    throw new Error(`"${command}" needs FI_API_KEY and FI_SECRET_KEY. "npm run platform" alone replays the saved runs on this machine.`);
  }
  if (command === "list" || command === "send") {
    if (command === "list") installNetworkGuard();
    const { traces, spans } = await prepare();
    for (const version of [...new Set(traces.map((t) => t.version))]) {
      const of = traces.filter((t) => t.version === version);
      const failed = CHECKS.map((c) => [c, of.filter((t) => t.verdicts[c].length).length] as const).filter(([, n]) => n);
      console.log(`${version}: ${of.length} traces, ${failed.length ? failed.map(([c, n]) => `${n} fail ${c}`).join(", ") : "every check passes"}`);
    }
    if (command === "send") {
      await sendSpans(spans);
      // One trace per line.
      writeFileSync(SENT, `{"project":${JSON.stringify(PROJECT)},"sentAt":"${new Date().toISOString()}","traces":[\n${traces.map((t) => JSON.stringify(t)).join(",\n")}\n]}\n`);
    }
    console.log(`${command === "send" ? "sent" : "ready to send, nothing sent:"} ${traces.length} traces, ${spans.length} spans, project ${PROJECT}`);
  } else {
    const { traces } = JSON.parse(readFileSync(SENT, "utf8")) as { traces: SentTrace[] };
    // The platform takes 100 requests a minute; past that it says how long to wait, and the client waits.
    const client = new Client({ maxRetries: 10 });
    if (command === "evals") await runEvals(client, traces);
    else {
      const report = await verify(client, traces);
      writeFileSync(READ_BACK, JSON.stringify(report, null, 2) + "\n");
      console.log(JSON.stringify(report, null, 2));
      if (report.mismatches.length) process.exitCode = 1;
    }
  }
}
