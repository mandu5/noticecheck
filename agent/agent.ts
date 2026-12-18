// NoticeCheck as an Omega agent. The model turns a traveler's question (Korean or English) into a structured
// query and calls check_departure. That tool runs ../notice.py, the deterministic checker, so the time and its
// sources always come from the rules, never from the model. groundingProblems() then checks that the final reply
// repeats the checked time and cites its sources, and that it states no time when the checker declined.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent, tool } from "@future-agi/omega-core";

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECKER = join(HERE, "..", "notice.py");
/** Fictional notices: the 30 synthetic pairs from ../evaluate.py. */
export const BOARD = JSON.parse(readFileSync(join(HERE, "board.json"), "utf8"));

export interface Decision {
  action: "answer" | "clarify direction" | "no evidence" | "conflict";
  time: string | null;
  sources: string[];
  trace: [string, string | number][];
}

interface Notice { id: string; text: string; revision: number }
const TIME_TEXT = /^(?:출발|Departure) ([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Why the checker gave no time, in one sentence built from its own trace. Without it the model wrote its own reasons,
 * such as "the only notice I found is [14b]" when the older notice 14a exists (found with Future AGI's
 * hallucination_detection on saved live replies). It never quotes a time, so the reply cannot pick one up from it.
 */
export function reasonFor(d: Decision, date: string): string | null {
  const ids = (list: string[]) => list.map((id) => `[${id}]`).join(" and ");
  const latest = d.trace.find(([id]) => id === "revision")?.[1];
  switch (d.action) {
    case "answer":
      return null;
    case "clarify direction":
      return "The traveler did not say northbound or southbound, so the checker did not choose a notice.";
    case "conflict":
      return `Notices ${ids(d.sources)} are both the latest revision (${latest}) in effect on ${date} but give different times.`;
    case "no evidence": {
      if (d.sources.length === 0) return `No posted notice for this route, stop and direction is in effect on ${date}.`;
      const unreadable = (BOARD as Notice[]).find((n) => d.sources.includes(n.id) && !TIME_TEXT.test(n.text))!;
      const older = d.trace.filter(([id, status]) => status === "eligible" && !d.sources.includes(id)).map(([id]) => id);
      return `The latest notice [${unreadable.id}] (revision ${latest}) says "${unreadable.text}", which is not a readable time` +
        (older.length ? `; it replaces the older notice ${ids(older)}.` : ".");
    }
  }
}

/** Runs the Python checker on one query against the notice board. */
export function checkDeparture(route: string, stop: string, direction: string, date: string): Decision {
  const question = `${route} ${stop} ${direction} ${date}`;
  const out = execFileSync("python3", ["-B", CHECKER], { input: JSON.stringify({ question, notices: BOARD }), encoding: "utf8" });
  return JSON.parse(out) as Decision;
}

export const checkDepartureTool = tool({
  name: "check_departure",
  description:
    "Check the posted Korean and English notices for one service and day. Returns action (answer, clarify direction, " +
    "conflict or no evidence), the departure time when action is answer, the notice IDs behind the decision, and the " +
    "checker's reason when it gives no time.",
  inputSchema: {
    type: "object",
    properties: {
      route: { type: "string", description: "Route ID as written, e.g. R2" },
      stop: { type: "string", description: "Stop ID as written, e.g. Bay0" },
      direction: { type: "string", enum: ["북행", "남행", "north", "south", "?"], description: "Use ? when the traveler did not say" },
      date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Travel date, YYYY-MM-DD" }
    },
    required: ["route", "stop", "direction", "date"],
    additionalProperties: false
  },
  execute: ({ route, stop, direction, date }: { route: string; stop: string; direction: string; date: string }) => {
    const decision = checkDeparture(route, stop, direction, date);
    const reason = reasonFor(decision, date);
    return { action: decision.action, time: decision.time, sources: decision.sources, ...(reason ? { reason } : {}) };
  }
});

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

export function noticeAgent(model: string, today = "2026-12-17") {
  const instructions = `${INSTRUCTIONS} Today is ${today}; resolve words like today, tomorrow, 오늘 and 내일 from that date.`;
  return { name: "NoticeCheck", instructions, model, tools: [checkDepartureTool], providerDefaults: false };
}

/** Problems with a reply, given the checker's decision. An empty list means the reply is grounded. */
export function groundingProblems(reply: string, decision: { action: string; time: string | null; sources: string[] }): string[] {
  const problems: string[] = [];
  const times = reply.match(/\b([01]?\d|2[0-3]):[0-5]\d\b/g) ?? [];
  if (decision.action === "answer") {
    if (!reply.includes(decision.time!)) problems.push(`missing checked time ${decision.time}`);
    for (const t of times) if (t !== decision.time) problems.push(`unchecked time ${t}`);
  } else if (times.length > 0) problems.push(`states ${times.join(", ")} although the checker returned ${decision.action}`);
  for (const id of decision.sources) if (!reply.includes(id)) problems.push(`missing source ${id}`);
  return problems;
}

/** Share of Hangul among the letters of a text. Route and notice IDs are Latin, so Korean text stays well above 0.3. */
function hangulShare(text: string): number {
  const letters = text.match(/[A-Za-z가-힣]/g) ?? [];
  return letters.length ? letters.filter((c) => /[가-힣]/.test(c)).length / letters.length : 0;
}

/** A Korean question needs a Korean reply and an English question an English one, written once. */
export function languageProblems(question: string, reply: string): string[] {
  if (hangulShare(question) >= 0.3) return hangulShare(reply) >= 0.3 ? [] : ["reply is not in Korean"];
  return hangulShare(reply) <= 0.2 ? [] : ["reply is not in English"];
}

/** Internal markup or control text must never reach the traveler, and the reply must not be empty. */
export function formatProblems(reply: string): string[] {
  if (reply.trim() === "") return ["empty reply"];
  // A control line such as "namespace:key: value", or an XML-style tag.
  if (/^\s*[a-z]+:[a-z_]+:|<\/?[A-Za-z_][\w:-]*[^<>]*>/m.test(reply)) return ["reply contains internal markup"];
  // Korean, English, digits and common punctuation only: a stray token such as "ló" is a generation glitch.
  return /[^\x00-\x7F가-힣\s‘’“”·…–—]/.test(reply) ? ["reply contains unexpected characters"] : [];
}

/** Asks the agent one question and checks its reply against the tool output it received. */
export async function ask(question: string, model: string, today = "2026-12-17", options?: Parameters<typeof runAgent>[2]) {
  const result = await runAgent(noticeAgent(model, today), question, options);
  const calls = result.toolResults.filter((r) => r.name === "check_departure");
  const decision = calls.at(-1)?.content as Decision | undefined;
  const reply = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
  const grounding = decision ? groundingProblems(reply, decision) : ["check_departure was not called"];
  const language = languageProblems(question, reply);
  const format = formatProblems(reply);
  return { result, decision, grounding, language, format, problems: [...grounding, ...language, ...format] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [question, model = "anthropic:claude-opus-5-5"] = process.argv.slice(2);
  if (!question) throw new Error('Usage: npm run ask -- "R2 Bay0 북행 버스 오늘 몇 시?" [vendor:model]');
  const { result, decision, problems } = await ask(question, model);
  const tokens = { input: result.usage?.inputTokens ?? 0, output: result.usage?.outputTokens ?? 0 };
  console.log(JSON.stringify({ reply: result.content, decision, passed: problems.length === 0, problems, tokens }, null, 2));
}
