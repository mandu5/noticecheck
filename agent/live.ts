// Asks a live model natural-language questions about the fictional notice board and scores every run against the
// deterministic checker. A run is correct when the model called check_departure with the right query, so the
// checker's decision matches the expected one, and the reply passes groundingProblems(), languageProblems() and formatProblems().
//
//   ANTHROPIC_API_KEY=... npm run live -- anthropic:claude-opus-5-5 test
//
// Splits: dev (pairs 0-9) for prompt changes, test (pairs 10-29) for the reported numbers. Results go to
// live-results/<model>-<split>.json. `npm run live -- --rescore <file>...` re-applies the checks to saved replies.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, checkDeparture, formatProblems, groundingProblems, languageProblems } from "./agent.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TODAY = "2026-12-17";
const TOMORROW = "2026-12-18";

interface Query { route: string; stop: string; direction: string; date: string }
interface Case { id: string; split: "dev" | "test"; kind: string; question: string; query: Query }

/** Same 30 synthetic pairs as ../evaluate.py, asked the way a traveler would. */
export function cases(): Case[] {
  const out: Case[] = [];
  for (let i = 0; i < 30; i++) {
    const split = i < 10 ? "dev" : "test";
    const route = `R${i}`;
    const stop = `Bay${Math.floor(i / 5)}`;
    const q = (direction: string, date: string) => ({ route, stop, direction, date });
    out.push({ id: `${i}-ko`, split, kind: "today", question: `${route} ${stop} 정류장 북행 버스 오늘 몇 시에 출발해요?`, query: q("북행", TODAY) });
    out.push({ id: `${i}-en`, split, kind: "today", question: `What time does the northbound ${route} leave ${stop} today?`, query: q("north", TODAY) });
    if (i % 5 === 2) {
      // The newer notice takes effect on December 18.
      out.push({ id: `${i}-ko-tomorrow`, split, kind: "tomorrow", question: `${route} ${stop} 북행 버스 내일은 몇 시에 출발해요?`, query: q("북행", TOMORROW) });
      out.push({ id: `${i}-en-tomorrow`, split, kind: "tomorrow", question: `When does the northbound ${route} leave ${stop} tomorrow?`, query: q("north", TOMORROW) });
    }
    if (i % 5 === 0) {
      const ko = i % 10 === 0;
      out.push({
        id: `${i}-${ko ? "ko" : "en"}-no-direction`, split, kind: "no direction",
        question: ko ? `${route} ${stop} 버스 오늘 몇 시예요?` : `When does ${route} leave ${stop} today?`,
        query: q("?", TODAY)
      });
    }
  }
  return out;
}

const SAME_DIRECTION: Record<string, string> = { 북행: "N", north: "N", 남행: "S", south: "S", "?": "?" };

function sameQuery(a: Record<string, unknown> | undefined, b: Query): boolean {
  if (!a) return false;
  return a.route === b.route && a.stop === b.stop && a.date === b.date
    && SAME_DIRECTION[String(a.direction)] !== undefined && SAME_DIRECTION[String(a.direction)] === SAME_DIRECTION[b.direction];
}

async function runCase(c: Case, model: string) {
  const want = checkDeparture(c.query.route, c.query.stop, c.query.direction, c.query.date);
  const expected = { action: want.action, time: want.time, sources: want.sources };
  try {
    const { result, decision, grounding, language, format, problems } = await ask(c.question, model, TODAY);
    const calls = result.messages.flatMap((m) => m.toolCalls ?? []).filter((t) => t.name === "check_departure");
    const lastCall = calls.at(-1)?.arguments as Record<string, unknown> | undefined;
    const got = decision ? { action: decision.action, time: decision.time, sources: decision.sources } : null;
    const decisionOk = JSON.stringify(got) === JSON.stringify(expected);
    return {
      id: c.id, kind: c.kind, question: c.question, expectedQuery: c.query, expected,
      calls: calls.map((t) => t.arguments), queryOk: sameQuery(lastCall, c.query), decision: got, decisionOk,
      reply: typeof result.content === "string" ? result.content : JSON.stringify(result.content),
      grounding, language, format, problems, correct: decisionOk && problems.length === 0,
      usage: { input: result.usage?.inputTokens ?? 0, output: result.usage?.outputTokens ?? 0 }
    };
  } catch (error) {
    return { id: c.id, kind: c.kind, question: c.question, expectedQuery: c.query, expected, error: String(error), correct: false, usage: { input: 0, output: 0 } };
  }
}

type Row = Awaited<ReturnType<typeof runCase>>;

function summarize(model: string, split: string, rows: Row[]) {
  const count = (f: (r: Row) => boolean) => rows.filter(f).length;
  const byKind = Object.fromEntries([...new Set(rows.map((r) => r.kind))].map((k) => {
    const g = rows.filter((r) => r.kind === k);
    return [k, `${g.filter((r) => r.correct).length}/${g.length}`];
  }));
  return {
    model, split, cases: rows.length,
    correct: count((r) => r.correct), queryOk: count((r) => "queryOk" in r && r.queryOk === true),
    decisionOk: count((r) => "decisionOk" in r && r.decisionOk === true),
    grounded: count((r) => "grounding" in r && r.grounding.length === 0),
    rightLanguage: count((r) => "language" in r && r.language.length === 0),
    cleanFormat: count((r) => "format" in r && r.format.length === 0),
    errors: count((r) => "error" in r), byKind,
    tokens: { input: rows.reduce((s, r) => s + r.usage.input, 0), output: rows.reduce((s, r) => s + r.usage.output, 0) }
  };
}

/** Re-applies the current checks to saved replies, so a new check can be scored without asking the model again. */
function rescore(file: string) {
  const saved = JSON.parse(readFileSync(file, "utf8")) as { summary: { model: string; split: string }; rows: Row[] };
  const rows = saved.rows.map((r) => {
    if (!("reply" in r)) return r;
    const grounding = r.decision ? groundingProblems(r.reply, r.decision) : ["check_departure was not called"];
    const language = languageProblems(r.question, r.reply);
    const format = formatProblems(r.reply);
    const problems = [...grounding, ...language, ...format];
    return { ...r, grounding, language, format, problems, correct: r.decisionOk && problems.length === 0 };
  });
  return { summary: summarize(saved.summary.model, saved.summary.split, rows), rows };
}

function report(file: string, data: { summary: ReturnType<typeof summarize>; rows: Row[] }) {
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  for (const r of data.rows) if (!r.correct) console.log(`x ${r.id}: ${"error" in r ? r.error : `${JSON.stringify(r.decision)} ${r.problems.join("; ")} | ${r.reply}`}`);
  console.log(JSON.stringify(data.summary, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--rescore") {
    for (const file of args.slice(1)) report(file, rescore(file));
  } else {
    const [model = "anthropic:claude-opus-5-5", split = "test", limit] = args;
    const todo = cases().filter((c) => split === "all" || c.split === split).slice(0, limit ? Number(limit) : undefined);
    const rows: Row[] = [];
    const queue = [...todo];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) rows.push(await runCase(c, model));
    }));
    rows.sort((a, b) => todo.findIndex((c) => c.id === a.id) - todo.findIndex((c) => c.id === b.id));
    mkdirSync(join(HERE, "live-results"), { recursive: true });
    report(join(HERE, "live-results", `${model.replace(/[^\w.-]+/g, "_")}-${split}.json`), { summary: summarize(model, split, rows), rows });
  }
}
