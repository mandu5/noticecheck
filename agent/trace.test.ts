import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@future-agi/omega-core/testing";
import { exchangesFor, SCENARIOS } from "./replay.ts";
import { formatTrace, traceRun } from "./trace.ts";

test("trace: one full run, step by step, from Omega's events and the run's content", async () => {
  const s = SCENARIOS.find((x) => x.call.route === "R4")!;
  const { result: t } = await withReplay({ exchanges: exchangesFor(s) }, () => traceRun(s.question, "anthropic:claude-opus-5-5"));
  assert.deepEqual(t.steps.map((x) => x.step), [
    "run started", "model call 1", "model answered", "tool started", "tool finished", "model call 2", "model answered", "run finished"
  ]);
  const lines = Object.fromEntries(t.steps.flatMap((x) => x.lines ?? []));
  assert.equal(lines["tool call"], "check_departure route=R4 stop=Bay0 direction=north date=2026-12-17");
  assert.equal(lines["notices"], "[4a] revision 1, in effect; [4b] revision 2, in effect; 58 other notices skipped");
  assert.equal(lines["tool output"], "no evidence, time none, sources [4b]");
  assert.match(lines["reason"]!, /replaces the older notice \[4a\]/);
  assert.equal(lines["reply"], s.reply);
  assert.equal(t.checks.passed, true);
  assert.equal(t.futureAgiEvals!.cites!.passed, true);
  // Omega's trace carries structure and timing, not the text of the question or reply.
  assert.ok(!JSON.stringify(t.omegaEvents).includes("R4 Bay0 northbound today?"));
  const text = formatTrace(t, "replay");
  assert.ok(text.every((line) => line.length <= 100));
});
