import assert from "node:assert/strict";
import { test } from "node:test";
import { installNetworkGuard } from "@future-agi/omega-core/testing";
installNetworkGuard();
import { checkDeparture } from "./agent.ts";
import { evidence, rejectedTimes, scoreReply, scoreRow, summarize } from "./evals.ts";

const R2_TOMORROW = { route: "R2", stop: "Bay0", direction: "north", date: "2026-12-18" };
const R3_TODAY = { route: "R3", stop: "Bay0", direction: "north", date: "2026-12-17" };
const decision = (q: typeof R2_TOMORROW) => {
  const { action, time, sources } = checkDeparture(q.route, q.stop, q.direction, q.date);
  return { action, time, sources };
};

test("evals run offline: they score with Omega's network guard on, which blocks any request", async () => {
  await assert.rejects(fetch("https://api.futureagi.com"), /Network access is blocked in this process/);
  const s = scoreReply("When does the northbound R2 leave Bay0 tomorrow?", "It leaves at 08:07 [2b].", R2_TOMORROW, decision(R2_TOMORROW));
  assert.equal(s.cites!.passed, true);
});

test("evidence lists the checker's decision and every posted notice with its status", () => {
  const lines = evidence(R2_TOMORROW, decision(R2_TOMORROW));
  assert.match(lines[0]!, /returned answer with departure time 08:07\. Sources: \[2b\]\./);
  assert.match(lines[1]!, /Notice \[2a\].*revision 1.*says "출발 07:02"/);
  assert.match(lines[2]!, /Notice \[2b\].*in effect on 2026-12-18/);
  assert.deepEqual(rejectedTimes(R2_TOMORROW, decision(R2_TOMORROW)), ["07:02"]);
});

test("a grounded reply passes the citation and rejected-time evals", () => {
  const s = scoreReply("When does the northbound R2 leave Bay0 tomorrow?", "Tomorrow the northbound R2 leaves Bay0 at 08:07 [2b].", R2_TOMORROW, decision(R2_TOMORROW));
  assert.equal(s.cites!.passed, true);
  assert.equal(s.noRejectedTime!.passed, true);
});

test("a reply that picks the stale notice fails both evals", () => {
  const s = scoreReply("When does the northbound R2 leave Bay0 tomorrow?", "Tomorrow it leaves at 07:02 [2a].", R2_TOMORROW, decision(R2_TOMORROW));
  assert.equal(s.cites!.passed, false);
  assert.equal(s.cites!.score, 0);
  assert.equal(s.noRejectedTime!.passed, false);
});

test("a reply that invents a time for a conflict fails the rejected-time eval", () => {
  const d = decision(R3_TODAY);
  assert.deepEqual(rejectedTimes(R3_TODAY, d), ["07:03", "08:08"]);
  const s = scoreReply("When does the northbound R3 leave Bay0 today?", "It leaves at 08:08 [3a] [3b].", R3_TODAY, d);
  assert.equal(s.cites!.passed, true);
  assert.equal(s.noRejectedTime!.passed, false);
});

test("hallucination_detection cannot score Korean: its tokenizer drops Hangul", () => {
  const s = scoreReply("R3 Bay0 북행 버스 오늘 몇 시?", "공지가 서로 달라 출발 시간을 정할 수 없습니다 [3a][3b].", R3_TODAY, decision(R3_TODAY));
  assert.equal(s.hallucination!.score, null);
  assert.equal(s.hallucination!.reason, "NO_EVIDENCE");
});

test("an unsupported English claim is listed for a reader, and the summary counts agreement with our checks", () => {
  const q = { route: "R14", stop: "Bay2", direction: "north", date: "2026-12-17" };
  const row = scoreRow({
    id: "14-en", question: "What time does the northbound R14 leave Bay2 today?", correct: true, problems: [],
    reply: "I can't determine a departure time for the northbound R14 from Bay2 today. The only related notice I found is [14b].",
    decision: decision(q), calls: [q], expectedQuery: q
  });
  assert.ok("unsupported" in row && row.unsupported.includes("The only related notice I found is [14b]"));
  const summary = summarize([row]);
  assert.deepEqual(summary.metrics.hallucination.agreement, { bothFlag: 0, onlyFutureAgi: 1, onlyOurChecks: 0, neither: 0 });
  assert.deepEqual(summary.metrics.cites.agreement, { bothFlag: 0, onlyFutureAgi: 0, onlyOurChecks: 0, neither: 1 });
});
