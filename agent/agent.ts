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
  trace: unknown[];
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
    "conflict or no evidence), the departure time when action is answer, and the notice IDs behind the decision.",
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
    const { action, time, sources } = checkDeparture(route, stop, direction, date);
    return { action, time, sources };
  }
});

export const INSTRUCTIONS = [
  "You help travelers read conflicting Korean and English timetable notices.",
  "Always call check_departure once before answering. Use ? as the direction if the traveler did not give one.",
  "If action is answer, give that exact time and cite every source ID like [2a].",
  "If action is clarify direction, ask which direction. If conflict or no evidence, say you cannot choose a time and cite the source IDs.",
  "Never state a departure time the tool did not return. Reply in the traveler's language, in at most two sentences."
].join(" ");

export function noticeAgent(model: string) {
  return { name: "NoticeCheck", instructions: INSTRUCTIONS, model, tools: [checkDepartureTool], providerDefaults: false };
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

/** Asks the agent one question and checks its reply against the tool output it received. */
export async function ask(question: string, model: string, today = "2026-12-17") {
  const result = await runAgent(noticeAgent(model), `Today is ${today}. ${question}`);
  const calls = result.toolResults.filter((r) => r.name === "check_departure");
  const decision = calls.at(-1)?.content as Decision | undefined;
  const problems = decision ? groundingProblems(result.content, decision) : ["check_departure was not called"];
  return { result, decision, problems };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [question, model = "openai:gpt-4o-mini"] = process.argv.slice(2);
  if (!question) throw new Error('Usage: npm run ask -- "R2 Bay0 북행 버스 오늘 몇 시?" [vendor:model]');
  const { result, decision, problems } = await ask(question, model);
  console.log(JSON.stringify({ reply: result.content, decision, grounded: problems.length === 0, problems }, null, 2));
}
