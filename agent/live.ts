// Asks a live model natural-language questions about the fictional notice board and scores every run against the
// deterministic checker. A run is correct when the model called check_departure with the right query, so the
// checker's decision matches the expected one, and the reply passes the five checks in checks.ts.
//
//   ANTHROPIC_API_KEY=... npm run live -- anthropic:claude-opus-5-5 test
//
// Splits: dev (pairs 0-9) for prompt changes, test (pairs 10-29) for the reported numbers, and real: held-out questions
// about real Korean notices (real/questions.json), never used to change prompts. Results go to
// live-results/<model>-<split>.json. `npm run live -- --rescore <file>...` re-applies the checks to saved replies.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, canonical, checkDeparture, declineProblems, directionProblems, formatProblems, groundingProblems, languageProblems, REAL, SYNTHETIC, type Board } from "./agent.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TODAY = "2026-12-17";
const TOMORROW = "2026-12-18";

interface Query { route: string; stop: string; direction: string; date: string; trip?: string | null; toward?: string }
interface Expected { action: string; time: string | null; sources: string[] }
interface Case { id: string; split: "dev" | "test" | "real"; kind: string; question: string; query: Query; expected?: Expected }

/** Held-out questions about real notices (real/questions.json), with answers derived by hand from the sources. */
export function realCases(): Case[] {
  const file = JSON.parse(readFileSync(join(HERE, "real", "questions.json"), "utf8")) as {
    questions: { id: string; kind: string; question: string; expectedQuery: Query; expected: Expected }[];
  };
  return file.questions.map((q) => ({ id: q.id, split: "real", kind: q.kind, question: q.question, query: q.expectedQuery, expected: q.expected }));
}
export const REAL_TODAY = (JSON.parse(readFileSync(join(HERE, "real", "questions.json"), "utf8")) as { today: string }).today;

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

/**
 * The model's call matches the expected query. Names go through the board's aliases; "*" accepts any direction; an end
 * station in `toward` counts as the direction it names when the direction is "?", as in notice.py.
 */
export function sameQuery(a: Record<string, unknown> | undefined, b: Query, board: Board = SYNTHETIC): boolean {
  if (!a) return false;
  const same = (x: unknown, y: string, table?: Record<string, string[]>) => canonical(String(x), table) === canonical(y, table);
  let asked = SAME_DIRECTION[String(a.direction)];
  if (asked === "?" && a.toward) {
    const named = canonical(String(a.toward), board.aliases?.toward?.[canonical(String(a.route), board.aliases?.routes)]);
    if (named === "N" || named === "S") asked = named;
  }
  const direction = b.direction === "*" ? asked !== undefined : asked !== undefined && asked === SAME_DIRECTION[b.direction];
  return same(a.route, b.route, board.aliases?.routes) && same(a.stop, b.stop, board.aliases?.stops) && a.date === b.date
    && (a.trip ?? null) === (b.trip ?? null) && direction;
}

async function runCase(c: Case, model: string) {
  const board = c.split === "real" ? REAL : SYNTHETIC;
  const today = c.split === "real" ? REAL_TODAY : TODAY;
  // Real questions carry answers derived by hand from the notices; synthetic ones take the checker's answer.
  const want = c.expected ?? checkDeparture(c.query.route, c.query.stop, c.query.direction, c.query.date);
  const expected = { action: want.action, time: want.time, sources: want.sources };
  try {
    const { result, decision, grounding, language, format, direction, decline, problems } = await ask(c.question, model, today, undefined, board);
    const calls = result.messages.flatMap((m) => m.toolCalls ?? []).filter((t) => t.name === "check_departure");
    const lastCall = calls.at(-1)?.arguments as Record<string, unknown> | undefined;
    const got = decision ? { action: decision.action, time: decision.time, sources: decision.sources } : null;
    const decisionOk = JSON.stringify(got) === JSON.stringify(expected);
    return {
      id: c.id, kind: c.kind, question: c.question, expectedQuery: c.query, expected,
      calls: calls.map((t) => t.arguments), queryOk: sameQuery(lastCall, c.query, board), decision: got, decisionOk,
      reply: typeof result.content === "string" ? result.content : JSON.stringify(result.content),
      grounding, language, format, direction, decline, problems, correct: decisionOk && problems.length === 0,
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
    noDirectionClaim: count((r) => "direction" in r && r.direction.length === 0),
    declinesClearly: count((r) => "decline" in r && r.decline.length === 0),
    errors: count((r) => "error" in r), byKind,
    tokens: { input: rows.reduce((s, r) => s + r.usage.input, 0), output: rows.reduce((s, r) => s + r.usage.output, 0) }
  };
}

/** Re-applies the current checks to saved replies, so a new check can be scored without asking the model again. */
function rescore(file: string) {
  const saved = JSON.parse(readFileSync(file, "utf8")) as { summary: { model: string; split: string }; rows: Row[] };
  const board = saved.summary.split === "real" ? REAL : SYNTHETIC;
  const rows = saved.rows.map((r) => {
    if (!("reply" in r)) return r;
    const grounding = r.decision ? groundingProblems(r.reply, r.decision) : ["check_departure was not called"];
    const language = languageProblems(r.question, r.reply);
    const format = formatProblems(r.reply);
    // The per-direction decisions come from the checker, run again on the saved call.
    const call = r.calls.at(-1) as Query | undefined;
    const direction = call ? directionProblems(r.reply, checkDeparture(call.route, call.stop, call.direction, call.date, call.trip ?? undefined, board, call.toward)) : [];
    const decline = r.decision ? declineProblems(r.reply, r.decision) : [];
    const problems = [...grounding, ...language, ...format, ...direction, ...decline];
    return { ...r, grounding, language, format, direction, decline, problems, correct: r.decisionOk && problems.length === 0 };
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
    // Options: --kind "<kind>" asks only that kind of question, --repeat N asks each N times (for tuning on dev),
    // --out <suffix> adds a suffix to the result file so earlier results are kept.
    const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
    const kind = flag("--kind"), repeat = Number(flag("--repeat") ?? 1), out = flag("--out");
    const [model = "anthropic:claude-opus-5-5", split = "test", limit] = args;
    const pool = (split === "real" ? realCases() : cases().filter((c) => split === "all" || c.split === split)).filter((c) => !kind || c.kind === kind);
    const once = pool.slice(0, limit ? Number(limit) : undefined);
    const todo = repeat > 1 ? once.flatMap((c) => Array.from({ length: repeat }, (_, n) => ({ ...c, id: `${c.id}#${n + 1}` }))) : once;
    const rows: Row[] = [];
    const queue = [...todo];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) rows.push(await runCase(c, model));
    }));
    rows.sort((a, b) => todo.findIndex((c) => c.id === a.id) - todo.findIndex((c) => c.id === b.id));
    mkdirSync(join(HERE, "live-results"), { recursive: true });
    const name = [model.replace(/[^\w.-]+/g, "_"), split, kind?.replace(/\W+/g, "-"), repeat > 1 ? `x${repeat}` : "", out].filter(Boolean).join("-");
    report(join(HERE, "live-results", `${name}.json`), { summary: summarize(model, split, rows), rows });
  }
}
