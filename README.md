# NoticeCheck

A traveler sees two departure times. Which one applies today? NoticeCheck compares route, stop, direction, effective dates and revision numbers, then returns a time with its source IDs or explains why it cannot choose.

## Try it locally
Use Python 3.10 or later. No packages, credentials or network access are required.

    python3 -B notice.py < demo.json
    python3 -B evaluate.py

In the fictional example, notice 2a applies on December 17 (07:02). Change the query date to December 18 and 2b takes effect (08:07). Replace the direction with ? to get a clarification request. On December 18, set both revisions to 1 to see a conflict.

## Scope
Use ROUTE STOP DIRECTION YYYY-MM-DD with single-token route and stop identifiers. Directions are 북행, 남행, north, south or ?. Each service has one scheduled departure per day. Times are local. The input notices are structured and use the text formats 출발 HH:MM and Departure HH:MM.

The evaluator regenerates demo.json and writes runs.json. It compares a last-notice baseline with deterministic rules on 30 synthetic notice pairs in two direction languages. The test split uses 20 pairs with the same five templates as development. These checks do not measure real-world accuracy. This prototype has no live transit feed, model or hosted evaluation integration.
