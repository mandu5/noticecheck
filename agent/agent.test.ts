import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { ask, checkDeparture, formatProblems, groundingProblems, languageProblems, reasonFor, timesIn } from "./agent.ts";
import { MODEL, runScenario, SCENARIOS } from "./replay.ts";

for (const s of SCENARIOS) {
  test(`replay: ${s.name}`, async () => {
    const { result, requests } = await runScenario(s);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.url, "https://api.anthropic.com/v1/messages");
    assert.deepEqual(requests[0]!.view.tools, ["check_departure"]);
    // The checker really ran: its output, not a recording, reached the second model call.
    const expected = checkDeparture(s.call.route, s.call.stop, s.call.direction, s.call.date);
    const reason = reasonFor(expected, s.call.date);
    assert.deepEqual(result.decision, { action: expected.action, time: expected.time, sources: expected.sources, ...(reason ? { reason } : {}) });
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

test("grounding check reads Korean time notation", () => {
  assert.deepEqual(timesIn("막차는 20시 33분에 출발해요"), ["20:33"]);
  assert.deepEqual(timesIn("오후 8시 33분, 밤 12시 24분, 새벽 4시 반, 6시"), ["20:33", "00:24", "04:30", "06:00"]);
  // Not times: a duration, 시청 (City Hall) after a route number, and dates.
  assert.deepEqual(timesIn("1시간 뒤 6701 시청 정류장, 12월 18일"), []);
  const decision = { action: "answer", time: "20:33", sources: ["K6418-4"] };
  // Seen in a live run on real notices: a correct time in Korean notation was flagged as missing.
  assert.deepEqual(groundingProblems("막차는 20시 33분에 출발해요 [K6418-4].", decision), []);
  assert.deepEqual(groundingProblems("막차는 오후 8시 3분에 출발해요 [K6418-4].", decision), ["missing checked time 20:33", "unchecked time 20:03"]);
  assert.deepEqual(groundingProblems("시간을 정할 수 없어요. 9시 10분 버스를 타세요 [4b].", { action: "no evidence", time: null, sources: ["4b"] }),
    ["states 09:10 although the checker returned no evidence"]);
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

test("the tool explains every declined answer with the checker's own reason", () => {
  const reason = (route: string, stop: string, direction: string, date = "2026-12-17") =>
    reasonFor(checkDeparture(route, stop, direction, date), date);
  assert.equal(reason("R2", "Bay0", "north"), null);
  assert.equal(reason("R2", "Bay0", "?"), "The traveler did not say northbound or southbound, so the checker did not choose a notice.");
  assert.equal(reason("R3", "Bay0", "north"), "Notices [3a] and [3b] are both the latest revision (1) in effect on 2026-12-17 but give different times.");
  // Seen in live runs before this reason existed: "The only related notice I found is [14b]" although 14a exists.
  assert.equal(reason("R14", "Bay2", "north"),
    'The latest notice [14b] (revision 2) says "Departure pending", which is not a readable time; it replaces the older notice [14a].');
  assert.equal(reason("R99", "Bay0", "north"), "No posted notice for this route, stop and direction is in effect on 2026-12-17.");
  // A reason never carries a time, so a declined reply cannot pick one up from it.
  for (let i = 0; i < 30; i++) for (const direction of ["north", "south", "?"]) for (const date of ["2026-12-17", "2026-12-18"]) {
    assert.doesNotMatch(reason(`R${i}`, `Bay${Math.floor(i / 5)}`, direction, date) ?? "", /\d:\d/);
  }
});
