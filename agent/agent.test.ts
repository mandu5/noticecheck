import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { ask, checkDeparture, formatProblems, groundingProblems, languageProblems } from "./agent.ts";
import { MODEL, runScenario, SCENARIOS } from "./replay.ts";

for (const s of SCENARIOS) {
  test(`replay: ${s.name}`, async () => {
    const { result, requests } = await runScenario(s);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.url, "https://api.anthropic.com/v1/messages");
    assert.deepEqual(requests[0]!.view.tools, ["check_departure"]);
    // The checker really ran: its output, not a recording, reached the second model call.
    const expected = checkDeparture(s.call.route, s.call.stop, s.call.direction, s.call.date);
    assert.deepEqual(result.decision, { action: expected.action, time: expected.time, sources: expected.sources });
    assert.deepEqual(result.problems, []);
  });
}

test("a reply that invents a time is flagged", async () => {
  const s = SCENARIOS.find((x) => x.call.route === "R3")!;
  const { result } = await runScenario(s, "The northbound R3 leaves Bay0 at 08:08 [3a] [3b].");
  assert.deepEqual(result.problems, ["states 08:08 although the checker returned conflict"]);
});

test("a reply that picks the stale notice is flagged", async () => {
  const s = SCENARIOS.find((x) => x.call.date === "2026-12-18")!;
  const { result } = await runScenario(s, "Tomorrow it leaves at 07:02 [2a].");
  assert.deepEqual(result.problems, ["missing checked time 08:07", "unchecked time 07:02", "missing source 2b"]);
});

test("a tool call outside the schema is rejected by Omega and the model retries", async () => {
  const s = SCENARIOS[0]!;
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "check_departure", arguments: { ...s.call, direction: "east" } }] }),
    replyExchange(MODEL, { id: "02", toolCalls: [{ id: "call_02", name: "check_departure", arguments: s.call }] }),
    replyExchange(MODEL, { id: "03", text: s.reply }, { toolResultIncludes: s.toolSees })
  ];
  const { result } = await withReplay({ exchanges }, () => ask(s.question, MODEL));
  assert.deepEqual(result.result.toolResults.map((r) => r.ok), [false, true]);
  assert.deepEqual(result.problems, []);
});

test("grounding check accepts a declined answer with no time", () => {
  assert.deepEqual(groundingProblems("No time [4b].", { action: "no evidence", time: null, sources: ["4b"] }), []);
});

test("language check: the reply must use the traveler's language once", () => {
  assert.deepEqual(languageProblems("R2 Bay0 북행 버스 오늘 몇 시?", "오늘 R2 Bay0 북행은 07:02에 출발합니다 [2a]."), []);
  assert.deepEqual(languageProblems("R2 Bay0 북행 버스 오늘 몇 시?", "The northbound R2 leaves Bay0 at 07:02 [2a]."), ["reply is not in Korean"]);
  assert.deepEqual(languageProblems("When does R5 leave Bay1 today?", "Do you mean northbound (북행) or southbound (남행)?"), []);
  assert.deepEqual(
    languageProblems("When does the northbound R2 leave Bay0 tomorrow?", "It leaves at 08:07 [2b].\n북행 R2는 내일 08:07에 출발합니다 [2b]."),
    ["reply is not in English"]
  );
});

test("format check: internal markup in a reply is flagged", () => {
  assert.deepEqual(formatProblems("The northbound R5 leaves Bay1 at 08:10 today [5b]."), []);
  // Seen once in a live run: control text before the answer.
  assert.deepEqual(formatProblems("antml:reasoning_effort: 10\n\nThe northbound R5 leaves Bay1 at 08:10 [5b]."), ["reply contains internal markup"]);
  assert.deepEqual(formatProblems("<answer>It leaves at 08:10 [5b].</answer>"), ["reply contains internal markup"]);
  assert.deepEqual(formatProblems("Tomorrow, December 18, the northbound R22 leaves Bay4 at 08:27 [22b]."), []);
  assert.deepEqual(formatProblems("  "), ["empty reply"]);
  // Seen once in a live run: a stray token before a Korean reply.
  assert.deepEqual(formatProblems("ló 오늘 R18 Bay3 북행 버스는 공지가 서로 달라 출발 시간을 정할 수 없습니다 [18a][18b]."), ["reply contains unexpected characters"]);
  assert.deepEqual(formatProblems("오늘(2026-12-17) R10 Bay2 정류장 북행 버스는 08:15에 출발해요 [10b]."), []);
});
