// NoticeCheck as an Omega agent. The model turns a traveler's question (Korean or English) into a structured
// query and calls check_departure. That tool runs ../notice.py, the deterministic checker, so the time and its
// sources always come from the rules, never from the model. groundingProblems() then checks that the final reply
// repeats the checked time and cites its sources, and that it states no time when the checker declined.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent, tool } from "@future-agi/omega-core";
import { declineProblems, directionProblems, formatProblems, groundingProblems, languageProblems } from "./checks.ts";

export * from "./checks.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECKER = join(HERE, "..", "notice.py");
/** Fictional notices: the 30 synthetic pairs from ../evaluate.py. */
export const BOARD = JSON.parse(readFileSync(join(HERE, "board.json"), "utf8"));

/** A set of notices, with optional Korean and English names for route and stop IDs. */
export interface Board {
  /** `to` is where the train ends, when the timetable says. */
  notices: { id: string; route: string; stop: string; dir: string; trip?: string; to?: string; revision: number; text: string; from: string; until?: string }[];
  /** `toward` maps the end-station names a traveler may use for a direction, per route, to N or S. */
  aliases?: { routes?: Record<string, string[]>; stops?: Record<string, string[]>; toward?: Record<string, Record<string, string[]>> };
  /** Set on the board of a replayed older run: the tool then says what it said before the direction fix. */
  beforeDirectionFix?: true;
}
export const SYNTHETIC: Board = { notices: BOARD };
/** Real notices from Korean operators, fetched 2026-12-18 (see real/board.json for sources). */
export const REAL: Board = JSON.parse(readFileSync(join(HERE, "real", "board.json"), "utf8"));

/** The same normalization and alias lookup as notice.py, so a query can be compared with the expected one. */
export function canonical(value: string, table: Record<string, string[]> = {}): string {
  const norm = (s: string) => String(s).replace(/[\s()\[\]{}.,·\-/&'’"]/g, "").toLowerCase();
  const key = norm(value);
  for (const [id, names] of Object.entries(table)) if (key === norm(id) || names.some((n) => key === norm(n))) return id;
  return key;
}

export interface Decision {
  action: "answer" | "clarify direction" | "no evidence" | "conflict";
  time: string | null;
  sources: string[];
  trace: [string, string | number][];
  /** When the checker asks for the direction: the decision each direction in the notices would get (N, S). */
  by_direction?: Record<string, { action: string; time: string | null; sources: string[] }>;
}

const TIME_TEXT = /^(?:출발|Departure) ([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Why the checker gave no time, in one sentence built from its own trace. Without it the model wrote its own reasons,
 * such as "the only notice I found is [14b]" when the older notice 14a exists (found with Future AGI's
 * hallucination_detection on saved live replies). It never quotes a time, so the reply cannot pick one up from it.
 */
export function reasonFor(d: Decision, date: string, board: Board = SYNTHETIC): string | null {
  const ids = (list: string[]) => list.map((id) => `[${id}]`).join(" and ");
  const byId = new Map(board.notices.map((n) => [n.id, n]));
  const latest = d.trace.find(([id]) => id === "revision")?.[1];
  switch (d.action) {
    case "answer":
      return null;
    case "clarify direction": {
      // What is known per direction, without the times, so the model has no reason to guess that times differ.
      const ask = "The traveler did not say northbound or southbound, so the checker did not choose a notice.";
      const per = Object.entries(d.by_direction ?? {});
      const name: Record<string, string> = { N: "northbound", S: "southbound" };
      if (per.length === 1) {
        const [dir] = per[0]!;
        const these = d.sources.length === 1 ? `The notice ${ids(d.sources)} is` : `The notices ${ids(d.sources)} are all`;
        return `${ask} ${these} for ${name[dir]}; no notice covers ${name[dir === "N" ? "S" : "N"]}.`;
      }
      if (per.length === 2) {
        const same = new Set(per.map(([, x]) => `${x.action} ${x.time}`)).size === 1;
        return `${ask} Northbound uses ${ids(d.by_direction!.N!.sources)} and southbound uses ${ids(d.by_direction!.S!.sources)}, ` +
          `and they give ${same ? "the same time" : "different times"}.`;
      }
      return ask;
    }
    case "conflict":
      return `Notices ${ids(d.sources)} are both the latest revision (${latest}) in effect on ${date} but give different times.`;
    case "no evidence": {
      if (d.sources.length === 0) {
        // Notices for this service that ended before the date or start after it, grouped by that date.
        const status = (s: string) => d.trace.filter(([, r]) => r === s).map(([id]) => id);
        const group = (list: string[], key: "until" | "from") => {
          const dates = new Map<string, string[]>();
          for (const id of list) { const day = byId.get(id)?.[key] ?? ""; dates.set(day, [...(dates.get(day) ?? []), id]); }
          return [...dates];
        };
        return [`No posted notice for this route, stop and direction is in effect on ${date}.`,
          ...group(status("expired"), "until").map(([day, list]) => `${ids(list)} applied until ${day}.`),
          ...group(status("future"), "from").map(([day, list]) => `${ids(list)} takes effect on ${day}.`)].join(" ");
      }
      const unreadable = board.notices.find((n) => d.sources.includes(n.id) && !TIME_TEXT.test(n.text))!;
      const older = d.trace.filter(([id, status]) => status === "eligible" && !d.sources.includes(id)).map(([id]) => id);
      return `The latest notice [${unreadable.id}] (revision ${latest}) says "${unreadable.text}", which is not a readable time` +
        (older.length ? `; it replaces the older notice ${ids(older)}.` : ".");
    }
  }
}

/** Runs the Python checker on one query against a notice board. */
export function checkDeparture(route: string, stop: string, direction: string, date: string, trip?: string, board: Board = SYNTHETIC, toward?: string): Decision {
  const query = { route, stop, direction, date, ...(trip ? { trip } : {}), ...(toward ? { toward } : {}) };
  const input = JSON.stringify({ query, notices: board.notices, aliases: board.aliases ?? {} });
  return JSON.parse(execFileSync("python3", ["-B", CHECKER], { input, encoding: "utf8" })) as Decision;
}

interface ToolInput { route: string; stop: string; direction: string; date: string; trip?: string; toward?: string }

/** The check_departure tool over one board. */
export function makeCheckDepartureTool(board: Board) {
  return tool({
    name: "check_departure",
    description:
      "Check the posted Korean and English notices for one service and day. Returns action (answer, clarify direction, " +
      "conflict or no evidence), the departure time when action is answer, the notice IDs behind the decision, where the " +
      "train ends when the timetable says (ends_at), and the checker's reason when it gives no time.",
    inputSchema: {
      type: "object",
      properties: {
        route: { type: "string", description: "Route as written, e.g. R2 or 6703" },
        stop: { type: "string", description: "Stop as the traveler wrote it, e.g. Bay0 or Incheon Airport Terminal 1" },
        direction: { type: "string", enum: ["북행", "남행", "north", "south", "?"], description: "Use ? when the traveler did not say" },
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Travel date, YYYY-MM-DD" },
        trip: { type: "string", enum: ["first", "last"], description: "Set only when the traveler asks for the first or last departure of the day" },
        toward: { type: "string", description: "The end station or destination the traveler named for the direction, as written, e.g. 진접 방면 or toward Oido" }
      },
      required: ["route", "stop", "direction", "date"],
      additionalProperties: false
    },
    execute: ({ route, stop, direction, date, trip, toward }: ToolInput) => {
      const decision = checkDeparture(route, stop, direction, date, trip, board, toward);
      // Without by_direction the reason is the earlier one, which did not say what the notices cover per direction.
      if (board.beforeDirectionFix) delete decision.by_direction;
      const reason = reasonFor(decision, date, board);
      // A train that leaves toward Oido may end at Seoul Station, so the answer carries the end station when it is known.
      const ends = decision.action === "answer" ? [...new Set(decision.sources.map((id) => board.notices.find((n) => n.id === id)?.to))] : [];
      return { action: decision.action, time: decision.time, sources: decision.sources, ...(ends.length === 1 && ends[0] ? { ends_at: ends[0] } : {}), ...(reason ? { reason } : {}) };
    }
  });
}

export const checkDepartureTool = makeCheckDepartureTool(SYNTHETIC);

export const INSTRUCTIONS = [
  "You help travelers read conflicting Korean and English timetable notices.",
  "Always call check_departure once before answering. Use ? as the direction if the traveler did not give one.",
  "Cite every source ID the tool returns, like [2a].",
  "If action is answer, give that exact time.",
  "If action is clarify direction, ask whether they mean northbound or southbound.",
  "If action is conflict or no evidence, say you cannot choose a time.",
  "When the tool returns a reason, explain with that reason only. Do not add a reason of your own.",
  "Never state a departure time the tool did not return.",
  "Write the reply once, only in the language of the traveler's question (Korean or English), in at most two sentences.",
  "Reply with the answer text only, with no tags, labels or notes about your settings."
].join(" ");

export function noticeAgent(model: string, today = "2026-12-17", board: Board = SYNTHETIC) {
  const instructions = `${INSTRUCTIONS} Today is ${today}; resolve words like today, tomorrow, 오늘 and 내일 from that date.`;
  const tools = [board === SYNTHETIC ? checkDepartureTool : makeCheckDepartureTool(board)];
  return { name: "NoticeCheck", instructions, model, tools, providerDefaults: false };
}

/** Asks the agent one question and checks its reply against the tool output it received. */
export async function ask(question: string, model: string, today = "2026-12-17", options?: Parameters<typeof runAgent>[2], board: Board = SYNTHETIC) {
  const result = await runAgent(noticeAgent(model, today, board), question, options);
  const calls = result.toolResults.filter((r) => r.name === "check_departure");
  const decision = calls.at(-1)?.content as Decision | undefined;
  const reply = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
  const grounding = decision ? groundingProblems(reply, decision) : ["check_departure was not called"];
  const language = languageProblems(question, reply);
  const format = formatProblems(reply);
  // The tool shows the model only the reason; the per-direction decisions come from the same rules on the same call.
  const last = result.messages.flatMap((m) => m.toolCalls ?? []).filter((t) => t.name === "check_departure").at(-1)?.arguments as ToolInput | undefined;
  const checked = last ? checkDeparture(last.route, last.stop, last.direction, last.date, last.trip, board, last.toward) : undefined;
  const direction = checked ? directionProblems(reply, checked) : [];
  const decline = decision ? declineProblems(reply, decision) : [];
  return { result, decision, checked, grounding, language, format, direction, decline, problems: [...grounding, ...language, ...format, ...direction, ...decline] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [question, model = "anthropic:claude-opus-5-5", board] = process.argv.slice(2);
  if (!question) throw new Error('Usage: npm run ask -- "R2 Bay0 북행 버스 오늘 몇 시?" [vendor:model] [real]');
  // The real notices are asked about the actual date; the synthetic board keeps its fixed date.
  const real = board === "real";
  const today = real ? new Date().toLocaleDateString("sv-SE") : "2026-12-17";
  const { result, decision, problems } = await ask(question, model, today, undefined, real ? REAL : SYNTHETIC);
  const tokens = { input: result.usage?.inputTokens ?? 0, output: result.usage?.outputTokens ?? 0 };
  console.log(JSON.stringify({ reply: result.content, decision, passed: problems.length === 0, problems, tokens }, null, 2));
}
