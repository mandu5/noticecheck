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
`agent/` wraps the checker in a [Future AGI Omega](https://github.com/future-agi/omega) agent (`@future-agi/omega-core` 1.4.2). The model reads a traveler's question in Korean or English and calls one tool, `check_departure`. Omega validates the call against the tool's JSON Schema, and the tool runs `notice.py`. The time and the notice IDs therefore come from the rules, not the model. Three checks then read the reply. `groundingProblems` checks that it repeats the checked time, cites every source ID and states no time when the checker declined. `languageProblems` checks that a Korean question gets a Korean reply and an English question an English one. `formatProblems` rejects internal markup and stray characters.

Use Node.js 22.18 or later.

    cd agent && npm install
    npm run replay     # five scenarios, no API key, network blocked
    npm test           # eleven tests
    ANTHROPIC_API_KEY=... npm run live -- anthropic:claude-opus-5-5 test

The replay mode serves recorded model replies in Anthropic's Messages wire format to Omega's real provider code, with Omega's network guard installed. The tool call, schema validation and checker run are live in every scenario, and each test asserts that the checker's real output reached the second model request. The tests also show that the grounding check flags a reply that invents a time or picks the stale notice, that Omega rejects a call with a direction outside the schema so the model can retry, and that the language and format checks flag the bad replies we saw in live runs. Set `OMEGA_TRACE_FILE=trace.json` to save Omega's trace events.

To ask one question, run `npm run ask -- "R2 Bay0 북행 버스 오늘 몇 시?" anthropic:claude-opus-5-5` with that vendor's key set. The agent sets `providerDefaults: false` so no billed provider extras are turned on.

## Live results
`npm run live` asks a real model 52 questions from the test split (pairs 10-29). Each pair gets a Korean and an English question about today. Four pairs also get questions about tomorrow, when the newer notice takes effect, and four questions give no direction. A run counts as correct only when the model called `check_departure` with the right route, stop, direction and date, the checker's decision matches the expected one, and the reply passes all three checks. Prompt changes were made on the dev split (pairs 0-9, 26 questions), never on the test split.

| Model | Correct | Right query | Grounded | Right language | Clean format |
|---|---|---|---|---|---|
| Claude Opus 5.5 | 52/52 | 52/52 | 52/52 | 52/52 | 52/52 |
| Claude Haiku 5.5 | 51/52 | 52/52 | 52/52 | 52/52 | 51/52 |

Each question took two model calls, about 1,900 input and 200 output tokens. Every reply is saved in `agent/live-results/`, and `npm run live -- --rescore <file>` re-applies the current checks to saved replies without calling the model.

We read every reply, not only the scores. On the dev split this showed Haiku answering three Korean questions in English and one English question twice in both languages, and Opus once putting internal control text before its answer. The prompt now asks for one reply in the traveler's language with no tags, and the language and format checks were added for these cases. On the test split, Haiku put a stray token ("ló") before one reply, which the format check catches. Three more Haiku replies have wording problems the checks do not cover: one asks the direction with a nonsense phrase (강을 타고), one says the time depends on direction although the tool gave no reason, and one says no notice was found when notice 29b exists but lists the time as pending. We saw no such problems in Opus's 52 replies.

These questions are synthetic and the notice board is fictional, so the results do not measure real-world accuracy.
