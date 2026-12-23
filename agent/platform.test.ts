import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, hostname, userInfo } from "node:os";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { installNetworkGuard } from "@future-agi/omega-core/testing";
import { runInNewContext } from "node:vm";
import { differences, evalCode, prepare, type ReadTrace, runEvals, savedRuns, type SentTrace } from "./platform.ts";
import { hasPlatformKeys, sendSpans } from "./traceai.ts";

delete process.env.FI_API_KEY;
delete process.env.FI_SECRET_KEY;
installNetworkGuard();

const pick = (version: string, model: string, id: string) =>
  savedRuns().find((r) => r.version === version && r.model.includes(model) && r.row.id === id)!;
const attr = (span: { attributes: Record<string, unknown> } | undefined, key: string) => span?.attributes[key];

test("platform: the saved runs cover the real notices and the same test questions before and after the fix", () => {
  const runs = savedRuns();
  const count = (version: string) => runs.filter((r) => r.version === version).length;
  assert.deepEqual([count("before direction fix"), count("after direction fix"), count("real notices")], [104, 104, 50]);
  assert.deepEqual(runs.filter((r) => r.row.calls.length !== 1), []); // a replay serves exactly one tool call
});

test("platform: a replay shows the model calls, the tool call and the checks, and says it is a replay", async () => {
  const { traces, spans } = await prepare([pick("before direction fix", "haiku", "20-ko-no-direction"), pick("after direction fix", "haiku", "20-ko-no-direction")]);
  const [before, after, live] = traces;
  const spansOf = (t: typeof before) => spans.filter((s) => s.spanContext().traceId === t!.traceId);
  assert.deepEqual(before!.spans.map((s) => s.kind), ["CHAIN", "AGENT", "LLM", "TOOL", "LLM", "EVALUATOR", "EVALUATOR"]);
  assert.equal(before!.verdicts!.direction!.length, 1);
  assert.deepEqual(after!.verdicts, { grounding: [], language: [], format: [], direction: [], decline: [] });

  for (const s of [...spansOf(before), ...spansOf(after)]) {
    assert.equal(attr(s, "noticecheck.run"), "replay of a saved run");
    // The replay helper reports 50 input and 10 output tokens for every reply. Those numbers must not be sent.
    assert.equal(attr(s, "gen_ai.usage.input_tokens"), undefined);
    assert.equal(attr(s, "gen_ai.usage.output_tokens"), undefined);
  }
  const root = spansOf(before).find((s) => !s.parentSpanContext);
  assert.equal(attr(root, "noticecheck.saved_input_tokens"), pick("before direction fix", "haiku", "20-ko-no-direction").row.usage.input);
  assert.equal(attr(root, "session.id"), attr(spansOf(after).find((s) => !s.parentSpanContext), "session.id"));

  // Steps of a replay can share a millisecond; their start times must still put them in the order they ran.
  const starts = before!.spans.map((x) => spansOf(before).find((s) => s.spanContext().spanId === x.spanId)!.startTime).map(([sec, nano]) => BigInt(sec) * 1_000_000_000n + BigInt(nano));
  assert.deepEqual(before!.spans.map((x) => x.name), ["saved run, before direction fix", "NoticeCheck agent", "model call 1", "check_departure", "model call 2", "noticecheck checks", "future agi local evals"]);
  assert.equal(starts[0], starts[1]); // the question and the agent start together
  for (let i = 2; i < starts.length; i++) assert.ok(starts[i]! > starts[i - 1]!, `${before!.spans[i]!.name} starts after ${before!.spans[i - 1]!.name}`);

  // The tool said less before the fix, and that is what the older replay shows.
  const reason = (t: typeof before) => JSON.parse(String(attr(spansOf(t).find((s) => s.name === "check_departure"), "output.value"))).reason as string;
  assert.equal(reason(before), "The traveler did not say northbound or southbound, so the checker did not choose a notice.");
  assert.match(reason(after), /are all for northbound; no notice covers southbound\.$/);

  // The live run keeps the times and token counts recorded on 2026-12-18.
  const call = spansOf(live).find((s) => s.name === "model call 1")!;
  assert.equal(attr(call, "noticecheck.run"), "live");
  assert.equal(new Date(call.startTime[0] * 1000).toISOString().slice(0, 10), "2026-12-18");
  assert.ok(Number(attr(call, "gen_ai.usage.input_tokens")) > 0);
});

test("platform: without keys nothing is sent", async () => {
  assert.equal(hasPlatformKeys(), false);
  const { spans } = await prepare([pick("real notices", "opus", "l4-nodir-ko")]);
  await assert.rejects(sendSpans(spans), /Set FI_API_KEY and FI_SECRET_KEY/);
});

test("platform: with keys, traceAI's exporter sends every span to the collector, and nothing about this machine", async () => {
  const raws: Buffer[] = [], paths: string[] = [], keys: unknown[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c)).on("end", () => {
      const raw = Buffer.concat(chunks);
      raws.push(req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw);
      paths.push(req.url!); keys.push(req.headers["x-api-key"]);
      res.writeHead(200, { "content-type": req.headers["content-type"] ?? "application/json" }).end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const env = { FI_API_KEY: "test-key-0001", FI_SECRET_KEY: "test-secret-0001", FI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  Object.assign(process.env, env);
  try {
    const { traces, spans } = await prepare([pick("before direction fix", "opus", "25-en-no-direction")]);
    assert.equal(spans.length, 14);
    await sendSpans(spans);
    const body = Buffer.concat(raws), sent = body.toString("utf8");
    assert.deepEqual([...new Set(paths)], ["/tracer/v1/traces"]);
    assert.deepEqual([...new Set(keys)], ["test-key-0001"]);
    assert.ok(sent.includes("replay of a saved run") && sent.includes(traces[0]!.reply) && sent.includes(traces[1]!.reply));
    // Every trace and span keeps its own ID, the live run's included (16 or 8 raw bytes in protobuf, hex in JSON).
    for (const id of [...traces.map((t) => t.traceId), ...traces.flatMap((t) => t.spans.map((x) => x.spanId))]) {
      assert.ok(body.includes(Buffer.from(id, "hex")) || sent.includes(id), id);
    }
    // traceAI's exporter redacts a session ID that is not set through its session helper.
    assert.ok(sent.includes("25-en-no-direction claude-opus-5-5") && !sent.includes("redacted"));
    for (const secret of [hostname(), userInfo().username, homedir(), "test-key-0001", "test-secret-0001"]) assert.ok(!sent.includes(secret), secret);
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
    server.close();
  }
});

test("platform: the uploaded eval code gives our verdicts, on good replies and on bad ones", () => {
  // As on the platform: the code alone, with no imports, called with the mapped attributes as text.
  const run = (input: string, output: string, decision: object) =>
    (runInNewContext(`${evalCode()}; evaluate(args)`, { args: { input, output, decision: JSON.stringify(decision) } }) as { score: number; reason: string });
  const answer = { action: "answer", time: "07:02", sources: ["2a"] };
  const nodir = { action: "clarify direction", time: null, sources: ["20a", "20b"], by_direction: { N: { action: "answer", time: "08:25", sources: ["20b"] } } };
  const conflict = { action: "conflict", time: null, sources: ["3a", "3b"] };
  // Each reply, and the one check it fails.
  const cases: [string | null, string, string, object][] = [
    [null, "R2 Bay0 북행 오늘 몇 시?", "오늘 R2 Bay0 북행은 07:02에 출발합니다 [2a].", answer],
    ["grounding", "R2 Bay0 북행 오늘 몇 시?", "오늘 R2 Bay0 북행은 오전 8시 7분에 출발합니다 [2b].", answer],
    ["language", "R2 Bay0 북행 오늘 몇 시?", "R2 leaves Bay0 at 07:02 [2a].", answer],
    ["format", "R2 Bay0 북행 오늘 몇 시?", "ló 오늘 07:02에 출발합니다 [2a].", answer],
    ["direction", "R20 Bay4 버스 오늘 몇 시예요?", "오늘 R20 Bay4 출발 시간은 방향에 따라 달라서 정할 수 없습니다. 북행인지 남행인지 알려주세요 [20a][20b].", nodir],
    [null, "R20 Bay4 버스 오늘 몇 시예요?", "방향을 알려주세요. 공지 [20a][20b]는 모두 북행만 다룹니다.", nodir],
    [null, "When does R3 leave Bay0?", "I can’t choose a time: notices [3a] and [3b] disagree.", conflict],
    [null, "R3 Bay0 오늘 몇 시?", "두 공지 [3a][3b]의 시간이 서로 달라 정할 수 없습니다.", conflict],
    ["decline", "R3 Bay0 오늘 몇 시?", "R3 Bay0 공지는 [3a]와 [3b]입니다.", conflict],
    ["decline", "R20 Bay4 버스 오늘 몇 시예요?", "공지 [20a][20b]가 있습니다.", nodir]
  ];
  for (const [fails, input, output, decision] of cases) {
    const got = run(input, output, decision);
    assert.equal(got.score, fails ? 0 : 1, `${output} -> ${got.reason}`);
    assert.match(got.reason, fails ? new RegExp(`^${fails}: [^;]+$`) : /^Passes /);
  }
});

test("platform: the comparison accepts an identical trace and names what differs in a changed one", async () => {
  const { traces, spans } = await prepare([pick("before direction fix", "haiku", "20-ko-no-direction")]);
  const sent = traces[0]!;
  const stored = (): ReadTrace => ({
    spans: sent.spans.map((s) => {
      const own = spans.find((x) => x.spanContext().spanId === s.spanId)!;
      return { spanId: s.spanId, parentSpanId: s.parentSpanId, name: s.name, kind: s.kind, attributes: { ...own.attributes, ...(s.kind === "LLM" ? { "fi.cost.kind": "estimated" } : {}) } };
    }),
    evals: {
      noticecheck_checks: [{ passed: false, reason: "direction: says times differ by direction, which the checker did not find" }],
      "is_refusal (built-in)": [{ passed: false, reason: "No refusal detected" }]
    },
    errors: 0
  });
  assert.deepEqual(differences(sent, stored()), []);
  const changed = (change: (t: ReadTrace) => void) => { const t = stored(); change(t); return differences(sent, t).join(" | "); };
  assert.equal(differences(sent, null).join(), "not on the platform");
  assert.match(changed((t) => t.spans.pop()), /6 spans instead of 7 \| span future agi local evals is missing/);
  assert.match(changed((t) => { t.spans[3]!.attributes["output.value"] = "{}"; }), /span check_departure has other attributes/);
  assert.match(changed((t) => { t.spans[4]!.parentSpanId = null; }), /has another name, kind or parent/);
  assert.match(changed((t) => { t.evals.noticecheck_checks![0]!.passed = true; }), /noticecheck_checks: "direction/);
  assert.match(changed((t) => { delete t.evals.noticecheck_checks; }), /noticecheck_checks has 0 results instead of 1/);
  assert.match(changed((t) => { delete t.evals["is_refusal (built-in)"]; }), /is_refusal \(built-in\) has 0 results instead of 1/);
  // What a reader of the Evals tab would see as failures: errored rows, and the same eval listed twice.
  assert.match(changed((t) => { t.errors = 5; }), /5 evals ended in an error/);
  assert.match(changed((t) => { t.evals.noticecheck_checks!.push(t.evals.noticecheck_checks![0]!); }), /noticecheck_checks has 2 results instead of 1/);
});

/**
 * A stand-in for the platform client, with the response shapes we saw. `ran` says how many evals of the nth task run; the
 * rest become error rows, and the task still says "completed". A deleted task's rows stay visible for one more read.
 */
function fakePlatform(ran: (task: number, size: number) => number) {
  let rows: { task: string; config: string; span: string; ok: boolean; deleted?: boolean }[] = [];
  const sizes: number[] = [];
  const client = {
    projects: { list: async () => ({ projects: [{ id: "p", name: "noticecheck" }] }) },
    traces: {
      list: async () => {
        const table = new Map<string, Record<string, unknown>>();
        for (const { span, config, ok } of rows) {
          const id = span.replace("span", "trace"), row = table.get(id) ?? { trace_id: id };
          if (ok || !row[config]) row[config] = ok ? { pass: 1, fail: 0 } : { error: true };
          table.set(id, row);
        }
        rows = rows.filter((r) => !r.deleted);
        return { table: [...table.values()], metadata: { has_more: false } };
      }
    },
    evals: {
      configs: { list: () => ({ toArray: async () => [{ id: "ours", project: "p", name: "noticecheck_checks" }, { id: "builtin", project: "p", name: "is_refusal (built-in)" }] }) },
      templates: { list: async ({ search }: { search: string }) => ({ items: [{ id: search, name: search }] }), update: async () => ({}) },
      tasks: {
        create: async ({ filters, evals }: { filters: { span_id: string[] }; evals: string[] }) => {
          const task = `task${sizes.push(filters.span_id.length)}`, ok = ran(sizes.length, filters.span_id.length);
          filters.span_id.forEach((span, i) => rows.push({ task, config: evals[0]!, span, ok: i < ok }));
          return { id: task };
        },
        get: async () => ({ status: "completed" })
      }
    },
    request: async (method: string, path: string, args?: { query?: { eval_task_id: string } }) => {
      if (method === "GET") return { success_count: rows.filter((r) => r.task === args!.query!.eval_task_id && r.ok).length };
      for (const r of rows) if (path === `/tracer/eval-task/${r.task}/`) r.deleted = true;
      return undefined;
    }
  };
  const left = () => rows.filter((r) => !r.deleted);
  return { client: client as unknown as Parameters<typeof runEvals>[0], sizes, errors: () => left().filter((r) => !r.ok).length, results: () => left().filter((r) => r.ok).map((r) => `${r.config} ${r.span}`).sort() };
}
const replies = (n: number, action = "answer") => Array.from({ length: n }, (_, i) => ({ traceId: `trace${i}`, action, spans: [{ spanId: `span${i}` }] }) as unknown as SentTrace);
const fast = { batch: 4, pause: 0, wait: 0, settle: 0 };

test("platform: when some evals of a task error, the task is removed and its traces run again, once each", async () => {
  const fake = fakePlatform((task, size) => (task === 2 ? 1 : size)); // the second task runs one of its four
  await runEvals(fake.client, replies(10), fast);
  assert.deepEqual(fake.sizes, [4, 4, 1, 2, 2, 1]); // after an error one eval tests whether the platform runs them again
  assert.equal(fake.errors(), 0);
  assert.deepEqual(fake.results(), replies(10).map((t) => `ours ${t.spans[0]!.spanId}`).sort());
});

// On the real platform, batches of 70 hit the per-minute limit every time and only the single evals between them got through.
test("platform: a batch over the limit is not sent at that size again", async () => {
  const fake = fakePlatform((_, size) => Math.min(size, 5));
  await runEvals(fake.client, replies(40), { ...fast, batch: 16 });
  assert.deepEqual(fake.sizes, [16, 1, 2, 4, 8, 1, 2, 4, 4, 4, 4, 4, 4, 4, 2]);
  assert.equal(fake.errors(), 0);
  assert.equal(fake.results().length, 40);
});

test("platform: a reply without a time gets both evals, and a second run adds nothing", async () => {
  const fake = fakePlatform((_, size) => size);
  await runEvals(fake.client, replies(3, "conflict"), fast);
  assert.equal(fake.results().length, 6);
  await runEvals(fake.client, replies(3, "conflict"), fast);
  assert.equal(fake.results().length, 6);
});

test("platform: when the platform stops running evals, we try one at a time, then stop, and leave no error rows", async () => {
  const fake = fakePlatform((task, size) => (task === 1 ? size : 0));
  await assert.rejects(runEvals(fake.client, replies(20), fast), /4 of 20 evals are done/);
  assert.deepEqual(fake.sizes, [4, 4, 1, 1, 1, 1, 1, 1, 1, 1]);
  assert.equal(fake.errors(), 0);
});
