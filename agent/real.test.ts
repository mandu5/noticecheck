import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canonical, checkDeparture, makeCheckDepartureTool, REAL, reasonFor } from "./agent.ts";
import { realCases, REAL_TODAY, sameQuery } from "./live.ts";

const board = JSON.parse(readFileSync(new URL("./real/board.json", import.meta.url), "utf8")) as {
  sources: { id: string; url: string; fetched: string; license: string; language: string }[];
};

test("real board: every notice names a source with a URL, a fetch date and the page's license line", () => {
  const sources = new Map(board.sources.map((s) => [s.id, s]));
  assert.equal(sources.size, 8);
  for (const s of board.sources) {
    assert.match(s.url, /^https?:\/\//);
    assert.equal(s.fetched, "2026-12-18");
    assert.ok(s.license.length > 0);
  }
  const ids = REAL.notices.map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const n of REAL.notices) assert.ok(sources.has((n as unknown as { source: string }).source), n.id);
});

test("real board: Korean and English stop names resolve to one stop", () => {
  const stops = REAL.aliases!.stops!;
  assert.equal(canonical("인천공항 1터미널", stops), "T1");
  assert.equal(canonical("Incheon Airport Terminal 1", stops), "T1");
  assert.equal(canonical("삼성역(그랜드인터컨티넨탈서울파르나스)", stops), "Samseong-GIC");
  assert.equal(canonical("Samseong Station (Grand InterContinental)", stops), "Samseong-GIC");
  assert.equal(canonical("시청역(서소문)", stops), "시청역서소문"); // a different 6701 stop stays unmatched
});

test("real board: the checker gives the hand-derived answer to every real question", () => {
  const cases = realCases();
  assert.equal(cases.length, 25);
  for (const c of cases) {
    const directions = c.query.direction === "*" ? ["?", "north", "남행"] : [c.query.direction];
    for (const direction of directions) {
      const d = checkDeparture(c.query.route, c.query.stop, direction, c.query.date, c.query.trip ?? undefined, REAL);
      assert.deepEqual({ action: d.action, time: d.time, sources: d.sources }, c.expected, `${c.id} ${direction}`);
    }
  }
});

test("real board: Korean and English versions agree except the 6703 rows of the May 2026 notice", () => {
  const time = (id: string) => REAL.notices.find((n) => n.id === id)!;
  for (const [ko, en] of [["K5692-2", "K5693-2"], ["K6034-2", "K6035-2"], ["K6418-2", "K6419-2"], ["K6418-4", "K6419-4"]]) {
    assert.equal(time(ko).text.slice(3), time(en).text.slice(10));
    assert.equal(time(ko).from, time(en).from);
  }
  // The Korean page shows route 6703's September timetable; the English page still shows the May one.
  assert.deepEqual([time("K6418-6").text, time("K6418-6").from], ["출발 04:17", "2026-09-01"]);
  assert.deepEqual([time("K6419-6").text, time("K6419-6").from], ["Departure 04:28", "2026-05-01"]);
});

test("real board: a stop that left the route and a date before the notice get reasons, not times", () => {
  const isu = checkDeparture("6703", "ISU Chemical", "?", REAL_TODAY, "first", REAL);
  assert.equal(reasonFor(isu, REAL_TODAY, REAL),
    "No posted notice for this route, stop and direction is in effect on 2026-12-18. [K6034-5] and [K6035-5] and [K6419-7] applied until 2026-08-31.");
  const early = checkDeparture("4호선", "불암산", "남행", "2026-12-04", "last", REAL);
  assert.equal(reasonFor(early, "2026-12-04", REAL),
    "No posted notice for this route, stop and direction is in effect on 2026-12-04. [SM2222082-2] takes effect on 2026-12-07.");
  assert.doesNotMatch(reasonFor(isu, REAL_TODAY, REAL)! + reasonFor(early, "2026-12-04", REAL)!, /\d:\d/);
});

test("real split: a call naming the stop in either language matches the expected query", () => {
  const c = realCases().find((x) => x.id === "6703-samseong-en")!;
  const call = { route: "6703번", stop: "삼성역", direction: "?", date: REAL_TODAY, trip: "first" };
  assert.equal(sameQuery(call, c.query, REAL), true);
  assert.equal(sameQuery({ ...call, stop: "Samseong Station" }, c.query, REAL), true);
  assert.equal(sameQuery({ ...call, trip: "last" }, c.query, REAL), false);
  assert.equal(sameQuery({ ...call, stop: "Seolleung Station" }, c.query, REAL), false);
});

test("real board: an end station the traveler names sets the direction, and an unknown one still asks", () => {
  const last = (toward: string, direction = "?") => {
    const d = checkDeparture("Line 4", "Buramsan", direction, REAL_TODAY, "last", REAL, toward);
    return [d.action, d.time, ...d.sources];
  };
  assert.deepEqual(last("toward Jinjeop"), ["answer", "00:38", "SM2222082-1"]);
  assert.deepEqual(last("오이도 방면"), ["answer", "00:24", "SM2222082-2"]);
  // Seoul Station is south of Buramsan, but the board has no station order, so the checker asks instead of guessing.
  assert.deepEqual(last("toward Seoul Station"), ["clarify direction", null, "SM2222082-1", "SM2222082-2"]);
  // A direction the traveler gave wins over the end station.
  assert.deepEqual(last("toward Oido", "north"), ["answer", "00:38", "SM2222082-1"]);
  const c = realCases().find((x) => x.id === "l4-north-en")!;
  assert.equal(sameQuery({ route: "Line 4", stop: "Buramsan", direction: "?", toward: "Jinjeop", date: REAL_TODAY, trip: "last" }, c.query, REAL), true);
  assert.equal(sameQuery({ route: "Line 4", stop: "Buramsan", direction: "?", toward: "Oido", date: REAL_TODAY, trip: "last" }, c.query, REAL), false);
});

test("real board: the tool says where the train ends when the timetable does", async () => {
  const run = (makeCheckDepartureTool(REAL) as unknown as { execute: (i: Record<string, string>) => unknown }).execute;
  const south = await run({ route: "4호선", stop: "불암산역", direction: "남행", date: REAL_TODAY, trip: "last" });
  assert.deepEqual(south, { action: "answer", time: "00:24", sources: ["SM2222082-2"], ends_at: "서울역 (Seoul Station)" });
  const limousine = await run({ route: "6703", stop: "삼성역", direction: "?", date: REAL_TODAY, trip: "first" });
  assert.deepEqual(limousine, { action: "answer", time: "04:17", sources: ["K6524-2"] });
});

test("real board: asked without a direction, the reason says whether the two directions differ", () => {
  const ask = "The traveler did not say northbound or southbound, so the checker did not choose a notice.";
  const last = checkDeparture("4호선", "불암산역", "?", REAL_TODAY, "last", REAL);
  assert.equal(reasonFor(last, REAL_TODAY, REAL), `${ask} Northbound uses [SM2222082-1] and southbound uses [SM2222082-2], and they give different times.`);
  const first = checkDeparture("4호선", "불암산역", "?", REAL_TODAY, "first", REAL);
  assert.equal(reasonFor(first, REAL_TODAY, REAL), `${ask} Northbound uses [SM2222082-3] and southbound uses [SM2222082-4], and they give the same time.`);
  // The reason never carries a time, so the reply cannot pick one up from it.
  assert.doesNotMatch(reasonFor(last, REAL_TODAY, REAL)! + reasonFor(first, REAL_TODAY, REAL)!, /\d:\d/);
});
