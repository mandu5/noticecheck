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
`agent/` wraps the checker in a [Future AGI Omega](https://github.com/future-agi/omega) agent (`@future-agi/omega-core` 1.4.2). The model reads a traveler's question in Korean or English and calls one tool, `check_departure`. Omega validates the call against the tool's JSON Schema, and the tool runs `notice.py`. The time and the notice IDs therefore come from the rules, not the model. When the checker gives no time, the tool also returns the checker's reason, built from its own trace. Three checks then read the reply. `groundingProblems` checks that it repeats the checked time, cites every source ID and states no time when the checker declined. `languageProblems` checks that a Korean question gets a Korean reply and an English question an English one. `formatProblems` rejects internal markup and stray characters.

Use Node.js 22.18 or later.

    cd agent && npm install
    npm run replay     # five scenarios, no API key, network blocked
    npm test           # 20 tests
    npm run evals      # Future AGI evals on the saved replies, offline
    ANTHROPIC_API_KEY=... npm run live -- anthropic:claude-opus-5-5 test

The replay mode serves recorded model replies in Anthropic's Messages wire format to Omega's real provider code, with Omega's network guard installed. The tool call, schema validation and checker run are live in every scenario, and each test asserts that the checker's real output reached the second model request. The tests also show that the grounding check flags a reply that invents a time or picks the stale notice, that Omega rejects a call with a direction outside the schema so the model can retry, and that the language and format checks flag the bad replies we saw in live runs. The eval and trace scripts have offline tests too.

To ask one question, run `npm run ask -- "R2 Bay0 북행 버스 오늘 몇 시?" anthropic:claude-opus-5-5` with that vendor's key set. The agent sets `providerDefaults: false` so no billed provider extras are turned on.

## Live results
`npm run live` asks a real model 52 questions from the test split (pairs 10-29). Each pair gets a Korean and an English question about today. Four pairs also get questions about tomorrow, when the newer notice takes effect, and four questions give no direction. A run counts as correct only when the model called `check_departure` with the right route, stop, direction and date, the checker's decision matches the expected one, and the reply passes all three checks. Prompt changes were made on the dev split (pairs 0-9, 26 questions), never on the test split.

| Model | Correct | Right query | Grounded | Right language | Clean format |
|---|---|---|---|---|---|
| Claude Opus 5.5 | 52/52 | 52/52 | 52/52 | 52/52 | 52/52 |
| Claude Haiku 5.5 | 52/52 | 52/52 | 52/52 | 52/52 | 52/52 |

These runs include the fix described below. Before it, Opus scored 52/52 and Haiku 51/52; those replies are in `agent/live-results/before-reason/`. Both models scored 26/26 on the dev split before and after. Each question took two model calls, about 1,950 input and 200 output tokens. Every reply is saved in `agent/live-results/`, and `npm run live -- --rescore <file>` re-applies the current checks to saved replies without calling the model.

We read every reply, not only the scores. On the dev split this showed Haiku answering three Korean questions in English and one English question twice in both languages, and Opus once putting internal control text before its answer. The prompt now asks for one reply in the traveler's language with no tags, and the language and format checks were added for these cases. Before the fix, Haiku also put a stray token ("ló") before one test reply, which the format check catches. These changes came from reading replies; the fix below came from a Future AGI eval. One problem the checks do not cover remains: when a question gives no direction, replies sometimes add that times depend on direction, which no notice says (5 of 6 Haiku replies and 2 of 6 Opus replies on dev and test). One Opus reply also put [29b] next to "the older notice", although 29b is the newer one.

## Future AGI evals and trace
`npm run evals` scores every saved reply with the local evaluators of Future AGI's Agent Learning Kit (`@future-agi/agent-learning-kit` 0.4.1, `LocalEvaluator`). They need no Future AGI key and call no model, and the command blocks network access with Omega's network guard. The evidence for each reply is the checker's decision and reason plus every notice posted for that route and stop. Scores go to `agent/live-results/*-fagi-evals.json`.

| Future AGI metric | Configured with | Opus 5.5 test | Haiku 5.5 test |
|---|---|---|---|
| `contains_all` | the checked time and every source as [id] | 52/52 | 52/52 |
| `contains_none` | times on posted notices that the checker did not return | 44/44 | 44/44 |
| `hallucination_detection` | the evidence | 8/8, 44 not scored | 8/8, 44 not scored |
| `faithfulness` | the evidence | 9/52 | 10/52 |

The two string evals give the same verdict as our checks on every test reply. The two lexical metrics cannot serve as checks here. Their tokenizer keeps only ASCII letters and digits, so a Korean reply is judged on its IDs and numbers alone (`hallucination_detection` gives Korean replies no score). `faithfulness` also scores short, correct English replies low whenever the route has more posted notices. We report them and read what they flag.

**What the evals found.** Before the fix, `hallucination_detection` flagged all 14 English replies it could score on dev and test, all of them replies that decline to give a time. We read each one. Two Haiku replies said "The only notice I found is [9b]" and "The only related notice I found is [14b]", but the older notices 9a and 14a exist, and a third said "The notice I found is [24b]". Five replies said the Korean and English notices conflict, which is true on this board but was not in anything the tool returned. The other six flagged sentences were true. Reading the Korean replies, which the metric cannot score, found one more: a Haiku reply said it found no notice for R29 while citing 29b. The cause: `check_departure` returned no reason when it gave no time, so the model wrote its own.

**The fix.** The tool now returns the checker's reason, for example `The latest notice [14b] (revision 2) says "Departure pending", which is not a readable time; it replaces the older notice [14a].`, and the prompt says to explain with that reason only. We re-measured on dev first, then on test, with both models.

| | Before | After |
|---|---|---|
| Conflict and no-evidence replies giving a reason the checker did not give (we read all 48) | 9 | 1 |
| English replies passing `hallucination_detection`, dev and test | 0/14 | 24/25 |
| Haiku 5.5, test split | 51/52 | 52/52 |
| Opus 5.5, test split | 52/52 | 52/52 |

The change did not help questions without a direction: replies adding "times depend on direction" went from 3 of 12 to 7 of 12. We also tried a variant without a reason for those questions, on Haiku only. It did not help either (4 of 6) and answered one Korean question in English, so we kept this version.

**Trace of one full run.** `npm run trace` asks the model once and prints each step of the run. Omega's own trace records every step with its time, token counts and finish reason. By design it records no text. `trace.ts` passes an in-memory trace sink to the run. It joins those events with the question, tool arguments, checker output and reply. Then it adds our checks and the Future AGI scores.

    ANTHROPIC_API_KEY=... npm run trace -- "What time does the northbound R14 leave Bay2 today?"

![Trace of one live run of NoticeCheck with Claude Opus 5.5](agent/traces/opus-r14-no-evidence.png)

The full trace, with Omega's raw events, is in `agent/traces/opus-r14-no-evidence.json`. Sending traces to the Future AGI platform needs `FI_API_KEY` and `FI_SECRET_KEY`; these traces stay local.

These questions are synthetic and the notice board is fictional, so the results do not measure real-world accuracy.
