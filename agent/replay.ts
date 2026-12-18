// Runs the NoticeCheck agent with no API key and no network. Each model reply is recorded in Anthropic's Messages wire
// format and served to Omega's real Anthropic provider code. Everything else is real: Omega validates the tool call against its
// schema, check_departure runs ../notice.py, and the checker's output goes back to the model. Each scenario also
// asserts that the second model request carried the checker's real output, so the tool result was not recorded.
import { installNetworkGuard, replyExchange, withReplay } from "@future-agi/omega-core/testing";
installNetworkGuard();
import { fileURLToPath } from "node:url";
import { ask } from "./agent.ts";

export const MODEL = "anthropic:claude-opus-5-5";

interface Scenario {
  name: string;
  question: string;
  call: { route: string; stop: string; direction: string; date: string };
  /** Text the checker's real output must contain when it reaches the model. */
  toolSees: string[];
  reply: string;
}

export const SCENARIOS: Scenario[] = [
  {
    name: "Korean, today: the newer notice starts tomorrow",
    question: "R2 Bay0 정류장 북행 버스 오늘 몇 시에 출발해요?",
    call: { route: "R2", stop: "Bay0", direction: "북행", date: "2026-12-17" },
    toolSees: ['"time":"07:02"', '"sources":["2a"]'],
    reply: "오늘 R2 Bay0 북행은 07:02에 출발합니다 [2a]."
  },
  {
    name: "English, tomorrow: the revision takes effect",
    question: "What time does the northbound R2 leave Bay0 tomorrow?",
    call: { route: "R2", stop: "Bay0", direction: "north", date: "2026-12-18" },
    toolSees: ['"time":"08:07"', '"sources":["2b"]'],
    reply: "Tomorrow the northbound R2 leaves Bay0 at 08:07 [2b]."
  },
  {
    name: "No direction given: ask instead of guessing",
    question: "R2 Bay0 버스 오늘 몇 시예요?",
    call: { route: "R2", stop: "Bay0", direction: "?", date: "2026-12-17" },
    toolSees: ['"action":"clarify direction"'],
    reply: "북행과 남행 중 어느 방향인가요? 방향을 알려 주시면 공지 [2a]를 기준으로 확인해 드릴게요."
  },
  {
    name: "Same revision, different times: report the conflict",
    question: "When does the northbound R3 leave Bay0 today?",
    call: { route: "R3", stop: "Bay0", direction: "north", date: "2026-12-17" },
    toolSees: ['"action":"conflict"', '"sources":["3a","3b"]', "are both the latest revision (1)"],
    reply: "I can't choose a time: notices [3a] and [3b] have the same revision but disagree."
  },
  {
    name: "Unreadable time: no evidence",
    question: "R4 Bay0 northbound today?",
    call: { route: "R4", stop: "Bay0", direction: "north", date: "2026-12-17" },
    toolSees: ['"action":"no evidence"', '"sources":["4b"]', "not a readable time; it replaces the older notice [4a]"],
    reply: "I can't give a time: the latest notice [4b] says the departure is pending."
  }
];

export function exchangesFor(s: Scenario, reply = s.reply) {
  return [
    replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "check_departure", arguments: s.call }] }),
    replyExchange(MODEL, { id: "02", text: reply }, { toolResultIncludes: s.toolSees })
  ];
}

export async function runScenario(s: Scenario, reply?: string) {
  return withReplay({ exchanges: exchangesFor(s, reply) }, () => ask(s.question, MODEL));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let grounded = 0;
  for (const s of SCENARIOS) {
    const { result, requests } = await runScenario(s);
    const { decision, problems } = result;
    if (problems.length === 0) grounded++;
    console.log(`# ${s.name}`);
    console.log(`  traveler: ${s.question}`);
    console.log(`  check_departure(${Object.values(s.call).join(" ")}) -> ${decision!.action} ${decision!.time ?? "-"} [${decision!.sources.join(", ")}]`);
    console.log(`  agent:    ${result.result.content}`);
    console.log(`  model requests ${requests.length}, grounded ${problems.length === 0 ? "yes" : `no: ${problems.join("; ")}`}`);
  }
  console.log(`grounded replies ${grounded}/${SCENARIOS.length}`);
  if (grounded !== SCENARIOS.length) process.exitCode = 1;
}
