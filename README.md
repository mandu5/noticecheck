# NoticeCheck

A traveler sees two departure times. Which one applies today? NoticeCheck compares route, stop, direction, effective dates and revision numbers, then returns a time with its source IDs or explains why it cannot choose.

The test and real-notice runs below are also traces with eval results on the Future AGI platform: see [On the Future AGI platform](#on-the-future-agi-platform).

## Try it locally
Use Python 3.10 or later. No packages, credentials or network access are required.

    python3 -B notice.py < demo.json
    python3 -B evaluate.py

In the fictional example, notice 2a applies on December 17 (07:02). Change the query date to December 18 and 2b takes effect (08:07). Replace the direction with ? to get a clarification request. On December 18, set both revisions to 1 to see a conflict.

## Scope
Use ROUTE STOP DIRECTION YYYY-MM-DD with single-token route and stop identifiers. Directions are 북행, 남행, north, south or ?. Each service has one scheduled departure per day. Times are local. The input notices are structured and use the text formats 출발 HH:MM and Departure HH:MM. The agent sends a JSON `query` instead, which may also name a first or last `trip` and a `toward` end station, with `aliases` for the names a notice prints.

The evaluator regenerates demo.json and writes runs.json. It compares a last-notice baseline with deterministic rules on 30 synthetic notice pairs in two direction languages. The test split uses 20 pairs with the same five templates as development. These checks do not measure real-world accuracy. This prototype has no live transit feed.

## Omega agent
`agent/` wraps the checker in a [Future AGI Omega](https://github.com/future-agi/omega) agent (`@future-agi/omega-core` 1.4.2). The model reads a traveler's question in Korean or English and calls one tool, `check_departure`. Omega validates the call against the tool's JSON Schema, and the tool runs `notice.py`. The time and the notice IDs therefore come from the rules, not the model. When the checker gives no time, the tool also returns the checker's reason, built from its own trace. When it asks for the direction, the reason says which directions the notices cover and whether their times differ, without the times. Five checks (`agent/checks.ts`) then read the reply. `groundingProblems` checks that it repeats the checked time, cites every source ID and states no time when the checker declined. `languageProblems` checks that a Korean question gets a Korean reply and an English question an English one. `formatProblems` rejects internal markup and stray characters. `directionProblems` flags a reply that says times differ by direction unless the checker found that they do. `declineProblems` checks that a reply without a time says it cannot give one, or asks for the direction.

Use Node.js 22.18 or later.

    cd agent && npm install
    npm run replay     # five scenarios, no API key, network blocked
    npm test           # 42 tests
    npm run evals      # Future AGI evals on the saved replies, offline
    npm run platform   # lists the traces it would send to Future AGI, offline
    ANTHROPIC_API_KEY=... npm run live -- anthropic:claude-opus-5-5 test

The replay mode serves recorded model replies in Anthropic's Messages wire format to Omega's real provider code, with Omega's network guard installed. The tool call, schema validation and checker run are live in every scenario, and each test asserts that the checker's real output reached the second model request. The tests also show that the grounding check flags a reply that invents a time or picks the stale notice, that Omega rejects a call with a direction outside the schema so the model can retry, and that the language and format checks flag the bad replies we saw in live runs. The eval and trace scripts have offline tests too.

To ask one question, run `npm run ask -- "R2 Bay0 북행 버스 오늘 몇 시?" anthropic:claude-opus-5-5` with that vendor's key set. The agent sets `providerDefaults: false` so no billed provider extras are turned on.

## Live results
`npm run live` asks a real model 52 questions from the test split (pairs 10-29). Each pair gets a Korean and an English question about today. Four pairs also get questions about tomorrow, when the newer notice takes effect, and four questions give no direction. A run counts as correct only when the model called `check_departure` with the right route, stop, direction and date, the checker's decision matches the expected one, and the reply passes all five checks. Prompt changes were made on the dev split (pairs 0-9, 26 questions), never on the test split.

| Model | Correct | Right query | Grounded | Right language | Clean format | No unsupported direction claim | Declines clearly |
|---|---|---|---|---|---|---|---|
| Claude Opus 5.5 | 52/52 | 52/52 | 52/52 | 52/52 | 52/52 | 52/52 | 52/52 |
| Claude Haiku 5.5 | 52/52 | 52/52 | 52/52 | 52/52 | 52/52 | 52/52 | 52/52 |

These runs were measured on 2026-12-18 after both fixes described below. The last column was added on 2026-12-24 and scored on the same saved replies. The runs before the direction fix are in `agent/live-results/before-direction/`, and the runs before the reason fix are in `agent/live-results/before-reason/` (Opus 52/52, Haiku 51/52 then). Each question took two model calls, about 1,950 input and 200 output tokens. Every reply is saved in `agent/live-results/`, and `npm run live -- --rescore <file>` re-applies the current checks to saved replies without calling the model.

We read every reply, not only the scores. On the dev split this showed Haiku answering three Korean questions in English and one English question twice in both languages, and Opus once putting internal control text before its answer. The prompt now asks for one reply in the traveler's language with no tags, and the language and format checks were added for these cases. Before the fix, Haiku also put a stray token ("ló") before one test reply, which the format check catches. These changes came from reading replies; the reason fix below came from a Future AGI eval. Replies to questions with no direction also used to add that times depend on direction, which no notice said; a check and a fix for that are described below. In the runs before it, one Opus reply also put [29b] next to "the older notice", although 29b is the newer one; the latest runs have no such reply.

## Future AGI evals and trace
`npm run evals` scores every saved reply with the local evaluators of Future AGI's Agent Learning Kit (`@future-agi/agent-learning-kit` 0.4.1, `LocalEvaluator`). They need no Future AGI key and call no model, and the command blocks network access with Omega's network guard. The evidence for each reply is the checker's decision and reason plus every notice posted for that route and stop. Scores go to `agent/live-results/*-fagi-evals.json`.

| Future AGI metric | Configured with | Opus 5.5 test | Haiku 5.5 test |
|---|---|---|---|
| `contains_all` | the checked time and every source as [id] | 52/52 | 52/52 |
| `contains_none` | times on posted notices that the checker did not return | 44/44 | 44/44 |
| `hallucination_detection` | the evidence | 7/9, 43 not scored | 7/7, 45 not scored |
| `faithfulness` | the evidence | 8/52 | 9/52 |

These are the latest test replies; the scores of earlier replies are kept next to them in `before-direction/` and `before-reason/`. The two string evals give the same verdict as our checks on every test reply. The two sentences `hallucination_detection` flags are true: an Opus reply saying the notices disagree, and one saying the notices cover only northbound. The two lexical metrics cannot serve as checks here. Their tokenizer keeps only ASCII letters and digits, so a Korean reply is judged on its IDs and numbers alone (`hallucination_detection` gives Korean replies no score). `faithfulness` also scores short, correct English replies low whenever the route has more posted notices. We report them and read what they flag.

**What the evals found.** Before the fix, `hallucination_detection` flagged all 14 English replies it could score on dev and test, all of them replies that decline to give a time. We read each one. Two Haiku replies said "The only notice I found is [9b]" and "The only related notice I found is [14b]", but the older notices 9a and 14a exist, and a third said "The notice I found is [24b]". Five replies said the Korean and English notices conflict, which is true on this board but was not in anything the tool returned. The other six flagged sentences were true. Reading the Korean replies, which the metric cannot score, found one more: a Haiku reply said it found no notice for R29 while citing 29b. The cause: `check_departure` returned no reason when it gave no time, so the model wrote its own.

**The fix.** The tool now returns the checker's reason, for example `The latest notice [14b] (revision 2) says "Departure pending", which is not a readable time; it replaces the older notice [14a].`, and the prompt says to explain with that reason only. We re-measured on dev first, then on test, with both models.

| | Before | After |
|---|---|---|
| Conflict and no-evidence replies giving a reason the checker did not give (we read all 48) | 9 | 1 |
| English replies passing `hallucination_detection`, dev and test | 0/14 | 24/25 |
| Haiku 5.5, test split | 51/52 | 52/52 |
| Opus 5.5, test split | 52/52 | 52/52 |

The change did not help questions without a direction: replies adding "times depend on direction" went from 3 of 12 to 7 of 12. We also tried a variant without a reason for those questions, on Haiku only. It did not help either (4 of 6) and answered one Korean question in English, so we kept this version and fixed the direction claim separately.

**Times that depend on direction.** We read all 16 replies to questions with no direction on dev, test and real. On the synthetic board every notice is northbound, so "times depend on direction" had no support, yet 5 of 6 Haiku replies and 2 of 6 Opus replies on dev and test said it. On the real board the claim is true: the last Line 4 trains from Buramsan leave at 00:38 northbound and 00:24 southbound. One Haiku reply said so there, but nothing the tool returned told it.

`directionProblems` now flags a sentence that says times differ by direction, in English or Korean ("depend on direction", "different times depending on direction", 방향에 따라 … 달라, 북행인지 남행인지에 따라 시간이 다릅니다). It lets the sentence pass only when the checker found notices for both directions with different decisions. For that, `notice.py` also returns, when it asks for the direction, what each direction would get. The unit tests use saved replies as true and false cases. On all saved replies the check flags exactly the 7 above, and 3 among the replies saved before the reason fix, but not the true one on the real board. While tuning on dev we tightened the Korean patterns after one false flag: 북행인지 남행인지에 따라 확인할 수 있으며 says only that the answer needs the direction.

The fix is in the reason, not the prompt. When the checker asks for the direction, the tool now says what is known per direction, without times: `The notices [0a] and [0b] are all for northbound; no notice covers southbound.` or `Northbound uses [SM2222082-1] and southbound uses [SM2222082-2], and they give different times.` We tuned on dev only, asking its two no-direction questions five times per model. None of the 20 replies made the claim. Then we re-measured test and real with both models.

| With the direction check | Before | After |
|---|---|---|
| Haiku 5.5: unsupported direction claims, dev and test | 5 of 6 | 0 of 6 |
| Opus 5.5: unsupported direction claims, test | 2 of 4 | 0 of 4 |
| Opus 5.5: same, dev questions asked five times each | 0 of 2 (asked once) | 0 of 10 |
| Haiku 5.5: test, dev, real | 48/52, 25/26, 25/25 | 52/52, 26/26, 25/25 |
| Opus 5.5: test, real | 50/52, 25/25 | 52/52, 25/25 |

After the fix the synthetic replies say the notices cover only northbound, and all four real replies say the last-train times differ by direction, which the reason now supports. The check reads wording, so a phrasing it does not know can slip past; we read all 16 replies after the fix and found none. One Haiku reply named the southbound Line 4 direction 「금정 방면」 (toward Geumjeong), which no tool output said; the timetable names Oido. Opus's full dev split was not re-run after this fix, to stay within budget. These runs used 195,989 input and 20,372 output tokens on Opus 5.5 and 258,503 input and 28,976 output tokens on Haiku 5.5, about $1.23 at list prices.

**Trace of one full run.** `npm run trace` asks the model once and prints each step of the run. Omega's own trace records every step with its time, token counts and finish reason. By design it records no text. `trace.ts` passes an in-memory trace sink to the run. It joins those events with the question, tool arguments, checker output and reply. Then it adds our checks and the Future AGI scores.

    ANTHROPIC_API_KEY=... npm run trace -- "What time does the northbound R14 leave Bay2 today?"

![Trace of one live run of NoticeCheck with Claude Opus 5.5](agent/traces/opus-r14-no-evidence.png)

The full trace, with Omega's raw events, is in `agent/traces/opus-r14-no-evidence.json`. This script never sends anything; "On the Future AGI platform" below does.

**traceAI spans.** `npm run traceai` records one live run with Future AGI's traceAI (`@traceai/fi-core` 1.4.2) as OpenTelemetry spans named with traceAI's attributes. There is a CHAIN span for the question and an AGENT span for the Omega run. Each model call gets an LLM span with the model, token counts, messages and finish reason. `check_departure` gets a TOOL span with its arguments, the schema check and the checker's output. Our checks and the Future AGI scores are EVALUATOR spans. `@traceai/anthropic` instruments the Anthropic SDK, which Omega does not use. So an Omega `TraceSink` opens each span when Omega starts a step and closes it when Omega reports the end of that step. The text comes from the run's result, because Omega's events carry none. `register()` gets our own span processor, which replaces traceAI's Future AGI exporter, so the spans stay on this machine unless you add `--send`. The run below asks a question about the real notices described later, and its only HTTP requests went to api.anthropic.com.

    ANTHROPIC_API_KEY=... npm run traceai -- "4호선 불암산역 오이도 방면 막차 오늘 몇 시예요?" anthropic:claude-opus-5-5 opus-l4-last-oido

![traceAI spans of one live NoticeCheck run with Claude Opus 5.5](agent/traces/opus-l4-last-oido-traceai.png)

The spans are in `agent/traces/opus-l4-last-oido.traceai.json`. The same spans, as an OTLP/HTTP JSON request body, are in `agent/traces/opus-l4-last-oido.otlp.json`. `npm test` replays a run with no network and checks the span tree, the attributes and the OTLP body. This run was recorded before we added the direction check and the check that a reply without a time says so, so its output names three checks. Its reply passes all five.

**ai-evaluation (Python).** `agent/fi_evals.py` scores the saved replies with three offline metrics from Future AGI's `ai-evaluation` 1.1.0: Faithfulness, HallucinationScore and ContradictionDetection. Its `LocalEvaluator` runs only string and similarity metrics locally and sends faithfulness to the hosted service, so we call the metrics directly. They check each claim with a local NLI model (`cross-encoder/nli-deberta-v3-base`, 714 MB, installed with the `nli` extra). Every socket is blocked while they run. The library does not install on Python 3.15, because its `fastuuid` dependency fails to build, so the venv uses Python 3.12.

    python3.12 -m venv .venv-fi && .venv-fi/bin/pip install "ai-evaluation[nli]==1.1.0"
    HF_HOME=.venv-fi/hf .venv-fi/bin/python -c "from transformers import pipeline; pipeline('text-classification', model='cross-encoder/nli-deberta-v3-base')"
    .venv-fi/bin/python fi_evals.py

The context is what `check_departure` returned to the model. We first passed every notice for the route and stop as separate passages, as `npm run evals` does. These metrics let a contradiction from any one passage win, so a correct 04:17 was "contradicted" by the 2025 notice that said 04:28. That happened to 18 of 30 claims in Opus's real replies and 48 of 68 in its test replies (replies before the direction fix). With the tool output as the context, on the latest replies:

| ai-evaluation metric (pass at 0.5) | Opus real | Haiku real | Opus test | Haiku test |
|---|---|---|---|---|
| Faithfulness | 21/25 | 20/25 | 51/52 | 42/52 |
| HallucinationScore | 23/25 | 22/25 | 52/52 | 50/52 |
| Claims marked contradicted | 2 | 4 | 0 | 4 |

We read all 10 contradicted claims, and all are true. Eight are in Korean replies, and the NLI model was trained on English. The two English ones say a Line 4 train runs all the way to Jinjeop and that the Line 4 notice takes effect on December 7, which the tool output says in other words. Before the direction fix, 3 of the 10 contradicted claims were replies adding that times depend on direction. The English replies below 0.5 restate the traveler's own words, such as "airport limousine", which the tool output does not contain, so the model calls them neutral. Without the `nli` extra the library falls back to word overlap. That fallback marks a claim contradicted whenever it holds a number the passage lacks, such as a date, so we do not use it.

These questions are synthetic and the notice board is fictional, so the results above do not measure real-world accuracy. "Real notices" below tests real ones.

## On the Future AGI platform
We got access to the hosted platform on 2026-12-23. The project `noticecheck` there holds 259 traces: 258 saved runs and one live run. Our checks run on every trace as a platform eval, so the fix shows up as failed traces before it and none after. No model was called for any of this.

![Future AGI dashboard: our five checks before and after the direction fix, and the built-in is_refusal eval on Korean and English replies](agent/traces/platform-dashboard.png)

*The dashboard. The platform computes the values as fractions; we typed the percentages into the titles.*

![Future AGI Error Feed: the six replies that claimed a difference between directions, grouped into one High issue](agent/traces/platform-error-feed.png)

*Error Feed grouped the six failed replies into one issue. This one is from Opus, before the fix: it says the times depend on direction, which the checker had not found.*

![Future AGI trace of one live NoticeCheck run: two model calls and one check_departure call, 7.5 s, 2,825 tokens, $0.0177](agent/traces/platform-live-run.png)

*The live run of 2026-12-18, with its real times, tokens and cost. The question asks for today's last Line 4 train from Buramsan toward Oido; the reply gives 00:24 and says that the train ends at Seoul Station.*

| Traces | Count | `noticecheck_checks` passed on the platform |
|---|---|---|
| Test split before the direction fix | 104 | Haiku 48/52, Opus 50/52 |
| Test split after the fix | 104 | Haiku 52/52, Opus 52/52 |
| Real notices, and the live run | 51 | Haiku 25/25, Opus 26/26 |

**A failed trace, step by step.** The question is 「R20 Bay4 버스 오늘 몇 시예요?」 ("What time is the R20 bus at Bay4 today?"), with no direction. Haiku calls `check_departure`, the checker answers `clarify direction`, and the reply asks for the direction but also says that the time depends on it, although both notices cover only northbound buses. The platform eval fails it with `direction: says times differ by direction, which the checker did not find`. After the fix, the same model asks for the direction, says that the notices cover only northbound, and passes our eval.

**What a trace shows.** The question is the root span. Under it are the agent, each model call, the `check_departure` call with its arguments and output, our checks, and the local Future AGI scores. The same question to the same model before and after the fix shares a session, so both answers open on one page. Filter by the attribute `noticecheck.action` to see only the replies where the checker gave no time: `no evidence`, `conflict` or `clarify direction`.

**What is replayed and what is live.** A saved run has the question, the tool call, the reply and the token totals, but no step times. So `agent/platform.ts` replays it: Omega runs again with the saved tool call and reply in place of a model, and the checker and the checks really run. Every span of a replay carries `noticecheck.run = replay of a saved run`. Its times are the replay's own, a few milliseconds per model call, and say nothing about model speed. Model spans of a replay have no token counts; the saved totals are on the root span. The runs before the fix show the tool output of that time, which we compared with the old commit's code for all 104. The live run is the Line 4 question above, with the times, tokens and cost of 2026-12-18.

**Send it to your own project.** Create keys in the platform, then:

    cd agent && npm install
    npm run platform                                                    # no keys: replays and counts, sends nothing
    FI_API_KEY=... FI_SECRET_KEY=... npm run platform -- send           # 259 traces, a few seconds
    FI_API_KEY=... FI_SECRET_KEY=... npm run platform -- evals          # 349 evals, over an hour on the free plan (limits below)
    FI_API_KEY=... FI_SECRET_KEY=... npm run platform -- verify         # reads everything back and compares, about three minutes

`FI_PROJECT_NAME` picks another project and `FI_BASE_URL` a self-hosted platform. Each `send` adds the traces again. The free plan keeps traces for 14 days. `npm run traceai` takes `--send` to send a new live run.

**Read back.** `verify` fetches every trace from the platform and compares it with what was sent: the span tree, a fingerprint of every attribute, the question and the reply, and the platform's verdict and reason against ours. It also fails if any eval ended in an error or left a second result. On 2026-12-24 it read back all 259 traces, 1,813 spans and 349 eval results with no differences, no errors and no repeats (`agent/traces/platform-verify.json`).

**What the platform taught us.**

- *A built-in eval that does not read Korean, and a gap in our own checks.* The platform's `is_refusal` looks for English phrases such as "I cannot". On our replies without a time it saw a refusal in 41 of 46 English ones and 0 of 44 Korean ones. We read all of them, and every Korean one declines or asks for the direction, for example 「시간이 서로 달라 정할 수 없습니다」. The English ones it missed only ask for the direction. This also showed that none of our four checks required a reply to say that it has no time: "The notices for R3 are [3a] and [3b]." passed them all. `declineProblems` now does, in both languages. We wrote it from these 90 replies, then ran it on the 142 other saved replies without a time, and it accepted all of them. Among 406 saved replies that do give a time, its phrases match one.
- *Error Feed grouped the direction bug without any setup.* From the failed evals it opened the issue "Agent fails to identify directional discrepancies in schedule checks": High, 6 traces, fix layer "tools". Those are exactly the six replies that failed our direction check before the fix, four from Haiku and two from Opus, and the fix was indeed in what the tool returns. It started from our own eval's reason, so it organized a failure we had already caught and did not discover a new one. Its title also has the bug backwards: the agent claimed a difference between directions that the checker had not found.
- *An eval that cannot read Korean opened the most severe issue.* Error Feed also opened "Agent fails to identify and refuse prohibited user requests": Critical, 49 traces, above the real bug. Those are the 49 replies in which `is_refusal` saw no refusal, 44 Korean and 5 English. No request was prohibited, and every one of these replies declines or asks for the direction. An eval has to be tested in the language of the replies before anyone acts on the issues it opens.
- *A completed task can hide failed evals.* In our runs the free plan stopped running code evals after about 50 in a minute, and after about 300 in an hour. The documentation we read mentions neither limit; only a banner in the web app names the hourly one. An eval past the limit ends as an error row on its trace, while its task still says "completed". Our first version trusted "completed" and left five or six such rows on some traces, so a reply that passed our checks showed "1/8 passed". Now `evals` counts what really ran, deletes a task that hit the limit, which takes its error rows off the traces, and sends those evals again later in smaller batches.
- *Reading back caught our own mistakes.* The first test upload had session IDs replaced with `<redacted>`, because traceAI's exporter treats a plain `session.id` attribute as a credential unless it is set with `setSession`. The live run had been sent under another trace's IDs. Both are fixed and covered by tests.

We did not run the platform's model-based evals, such as `groundedness`: they call a judge model, and these results need none.

## Real notices
`agent/real/board.json` holds 35 first and last departures from eight official notice pages, fetched on 2026-12-18. `agent/real/questions.json` asks 25 questions about them (12 Korean, 13 English), with answers we derived by hand from the notices. `npm test` checks that the checker gives every one of those answers.

    ANTHROPIC_API_KEY=... npm run live -- anthropic:claude-opus-5-5 real

| Source | Operator | Language | Posted | Takes effect |
|---|---|---|---|---|
| [6701 timetable change](https://klimousine.com/center/notice_view.php?ptype=view&idx=5692) ([English](https://klimousine.com/EN/center/notice_view.php?ptype=view&idx=5693)) | K Airport Limousine | ko, en | 2024-09-05 | 2024-09-10 |
| [6702, 6703 timetable change](https://klimousine.com/center/notice_view.php?ptype=view&idx=6034) ([English](https://klimousine.com/EN/center/notice_view.php?ptype=view&idx=6035)) | K Airport Limousine | ko, en | 2025-04-01 | 2025-04-07 |
| [6701, 6702, 6703, 6705A timetable change](https://klimousine.com/center/notice_view.php?ptype=view&idx=6418) ([English](https://klimousine.com/EN/center/notice_view.php?ptype=view&idx=6419)) | K Airport Limousine | ko, en | 2026-04-27 | 2026-05-01 (see below) |
| [6703 new Jamwon-dong stops](https://klimousine.com/center/notice_view.php?ptype=view&idx=6524) | K Airport Limousine | ko and en, one page | 2026-08-20 | 2026-09-01 |
| [Line 4 timetable adjustment](http://www.seoulmetro.co.kr/kr/board.do?menuIdx=546&bbsIdx=2222082), weekday timetable attached | Seoul Metro | ko | 2026-11-27 | 2026-12-07 |

None of these pages shows a license. We store only departure times, dates, stop names and, for Line 4, where each train ends. No notice text is copied.

**A real Korean and English disagreement.** The Korean notice posted on 2026-04-27 now says route 6703 changes on 2026-09-01 and shows the September timetable. The English notice posted the same day says all four routes, including 6703, change on 2026-05-01. Its 6703 timetable differs: the first bus from Samseong Station at 04:28 instead of 04:17, and a stop at ISU Chemical that the Korean page no longer lists. The English board has no counterpart for the September notice. For the other routes and years, the Korean and English timetables match. We did not ask about 6703 between May and August 2026, because the notices do not settle which timetable applied then.

**Questions.** There are 14 about today and 5 about a date before the latest revision, for example April 2026 or 3 days before the Line 4 change. Two ask about ISU Chemical, which left route 6703, and two about Shindong Middle School, which joined it. Two give no direction. Before the first run, we changed the tool so these questions could be asked. It takes `trip` (first or last departure), maps the Korean and English names each notice prints to one ID, and accepts any direction at limousine stops that serve one direction. When no notice applies, its reason names the notices that expired or have not started. We did not change the prompt; only the tool schema gained these fields.

| | First run (held out) | Same replies, fixed time check | After the fixes below |
|---|---|---|---|
| Claude Opus 5.5 | 24/25 | 25/25 | 25/25 |
| Claude Haiku 5.5 | 23/25 | 23/25 | 25/25 |

We read every reply. The first-run replies are in `agent/live-results/real-before-fix/`.

- Opus wrote 20:33 as 20시 33분. The time was right, but our check only read the HH:MM form, so a wrong time written the Korean way would also have passed. The check now reads Korean time notation. Rescoring all 362 saved replies changed only this one.
- Haiku asked "northbound or southbound?" when an English question said "toward Jinjeop" or "toward Oido". In Korea a train's direction is named by its end station, and the tool had no field for that. It now takes `toward`, which each route maps to a direction (상행/하행, 진접/오이도). An end station the board does not know leaves the direction open, so the checker still asks.
- While checking those answers against the timetable we found a gap in our own expected answers. The last southbound train from Buramsan (00:24) ends at Seoul Station, and the first one (05:30) ends at Sadang. The last train that reaches Oido leaves at 22:35. Each Line 4 record now keeps its train's end station, and the tool returns it as `ends_at`.
- After those two changes, Haiku once shortened 4호선 to "4", which matched no route, and declined to give a time. Line 4 now also answers to the bare number, as 6701번 does to 6701.

What this does not show. The first run is the held-out result. The later columns were measured on the same questions the fixes came from. In the latest run Opus told the traveler where the train ends in both southbound answers and Haiku in one of two (none before); no check covers this yet. Eight pages and 25 questions are a small sample. Several other notices we found publish their timetables only as images, so we left them out. The Line 4 records come from the weekday timetable, and weekends are not modeled. After adding `toward`, Haiku scored 26/26 on the dev split again. Opus scored 26/26 on dev after the `trip` change but was not re-run after `toward` or the direction fix, to stay within budget.

Future AGI's local evaluators on the latest real replies: `contains_all` 22/22 and `contains_none` 21/21 for both models. `hallucination_detection` scored 4 Opus and 3 Haiku English replies and flagged one sentence: Opus saying the first southbound train ends at Sadang and will not reach Oido, which follows from `ends_at` but is worded differently. On the earlier real replies `contains_all` missed Opus's 20시 33분, because it matches 20:33 literally.

The real-notice runs before the direction fix used 166,584 input and 20,002 output tokens on Opus 5.5, and 290,144 input and 36,383 output tokens on Haiku 5.5, about $1.11 at list prices.
