import assert from "node:assert/strict";
import { test } from "node:test";
import { installNetworkGuard, replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { REAL } from "./agent.ts";
import { formatSpans, spanList, traceAiRun } from "./traceai.ts";

installNetworkGuard();
const MODEL = "anthropic:claude-opus-5-5";

test("traceAI: a replayed run on the real board becomes local spans in traceAI's conventions", async () => {
  const call = { route: "4호선", stop: "불암산역", direction: "?", toward: "오이도 방면", date: "2026-12-18", trip: "last" };
  const reply = "오늘 불암산역 오이도 방면 막차는 00:24에 출발하고 서울역까지만 갑니다 [SM2222082-2].";
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "check_departure", arguments: call }] }),
    // The checker's real output, with the end station, must reach the second model request.
    replyExchange(MODEL, { id: "02", text: reply }, { toolResultIncludes: ['"time":"00:24"', '"ends_at":"서울역 (Seoul Station)"'] })
  ];
  const { result: r } = await withReplay({ exchanges }, () => traceAiRun("4호선 불암산역 오이도 방면 막차 오늘 몇 시예요?", MODEL, REAL));
  const spans = spanList(r.spans);
  assert.deepEqual(spans.map((s) => [s.kind, s.name]), [
    ["CHAIN", "noticecheck question"], ["AGENT", "NoticeCheck agent"], ["LLM", "model call 1"], ["TOOL", "check_departure"],
    ["LLM", "model call 2"], ["EVALUATOR", "noticecheck checks"], ["EVALUATOR", "future agi local evals"]
  ]);
  const by = (name: string) => spans.find((s) => s.name === name)!;
  assert.equal(new Set(spans.map((s) => s.traceId)).size, 1);
  assert.equal(by("NoticeCheck agent").parentSpanId, by("noticecheck question").spanId);
  for (const name of ["model call 1", "check_departure", "model call 2"]) assert.equal(by(name).parentSpanId, by("NoticeCheck agent").spanId);
  for (const name of ["noticecheck checks", "future agi local evals"]) assert.equal(by(name).parentSpanId, by("noticecheck question").spanId);

  const tool = by("check_departure").attributes as Record<string, string>;
  assert.deepEqual(JSON.parse(tool["input.value"]!), call);
  assert.deepEqual(JSON.parse(tool["output.value"]!), { action: "answer", time: "00:24", sources: ["SM2222082-2"], ends_at: "서울역 (Seoul Station)" });
  const first = by("model call 1").attributes as Record<string, unknown>;
  assert.equal(first["gen_ai.provider.name"], "anthropic");
  assert.equal(first["gen_ai.request.model"], "claude-opus-5-5");
  assert.match(String(first["output.value"]), /check_departure/);
  assert.equal(by("model call 2").attributes["output.value"], reply);
  assert.equal(by("noticecheck checks").attributes["eval.passed"], true);
  assert.deepEqual(r.problems, []);

  // The same spans as an OTLP/HTTP JSON request body, ready for any OTLP collector.
  const otlp = r.otlp.resourceSpans[0].scopeSpans[0].spans as { name: string; attributes: { key: string }[] }[];
  assert.equal(otlp.length, 7);
  assert.ok(otlp.every((s) => s.attributes.some((a) => a.key === "fi.span.kind")));
  // Replay serves the model from recordings, so nothing at all goes out; in a live run only the model vendor does.
  assert.deepEqual(r.requests.filter((o) => !o.includes("api.anthropic.com")), []);
  assert.ok(formatSpans({ ...r, spans }, "replay").some((line) => line.includes("TOOL") && line.includes("check_departure")));
});
