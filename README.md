# NoticeCheck

A traveler sees two departure times. Which one applies today? NoticeCheck compares route, stop, direction, effective dates and revision numbers, then returns a time with its source IDs or explains why it cannot choose.

## Try it locally
Use Python 3.10 or later. No packages, credentials or network access are required.

    python3 -B notice.py < demo.json
    python3 -B evaluate.py

In the fictional example, notice 2a applies on December 17 (07:02). Change the query date to December 18 and 2b takes effect (08:07). Replace the direction with ? to get a clarification request. On December 18, set both revisions to 1 to see a conflict.

## Scope
Use ROUTE STOP DIRECTION YYYY-MM-DD with single-token route and stop identifiers. Directions are 북행, 남행, north, south or ?. Each service has one scheduled departure per day. Times are local. The input notices are structured and use the text formats 출발 HH:MM and Departure HH:MM.

The evaluator regenerates demo.json and writes runs.json. It compares a last-notice baseline with deterministic rules on 30 synthetic notice pairs in two direction languages. The test split uses 20 pairs with the same five templates as development. These checks do not measure real-world accuracy. This prototype has no live transit feed.

## Omega agent
`agent/` wraps the checker in a [Future AGI Omega](https://github.com/future-agi/omega) agent (`@future-agi/omega-core` 1.4.2). The model reads a traveler's question in Korean or English and calls one tool, `check_departure`. Omega validates the call against the tool's JSON Schema, and the tool runs `notice.py`. The time and the notice IDs therefore come from the rules, not the model. After the run, `groundingProblems` checks that the reply repeats the checked time, cites every source ID and states no time when the checker declined.

Use Node.js 22.18 or later.

    cd agent && npm install
    npm run replay     # five scenarios, no API key, network blocked
    npm test           # nine tests

The replay mode serves recorded model replies in OpenAI's wire format to Omega's real provider code, with Omega's network guard installed. The tool call, schema validation and checker run are live in every scenario, and each test asserts that the checker's real output reached the second model request. The tests also show that the grounding check flags a reply that invents a time or picks the stale notice, and that Omega rejects a call with a direction outside the schema so the model can retry. Set `OMEGA_TRACE_FILE=trace.json` to save Omega's trace events.

To ask a live model, set that vendor's key, for example `OPENAI_API_KEY`, and run `npm run ask -- "R2 Bay0 북행 버스 오늘 몇 시?" openai:gpt-4o-mini`. The agent sets `providerDefaults: false` so no billed provider extras are turned on. Live model quality has not been measured.
