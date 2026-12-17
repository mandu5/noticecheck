import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { ask, checkDeparture, groundingProblems } from "./agent.ts";
import { MODEL, runScenario, SCENARIOS } from "./replay.ts";

for (const s of SCENARIOS) {
  test(`replay: ${s.name}`, async () => {
    const { result, requests } = await runScenario(s);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.url, "https://api.openai.com/v1/responses");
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
