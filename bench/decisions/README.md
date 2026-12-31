# Decision benchmark

Runs the same decision questions through each provider and reports accuracy,
calibration, latency and cost side by side, with 95% intervals. It does not pick a winner.

Not part of the published package. It lives outside `src/` on purpose.

## Run

```bash
# Synthetic fixture, one provider (needs LEVANTO_API_KEY in the environment)
bun run bench/decisions/run.ts --providers levanto --n 12 --seed 1

# Options
#   --dataset <jsonl>   default: bench/decisions/fixtures/synthetic-support-50.jsonl
#   --providers <list>  levanto, typesafe, cloudflare, openai
#   --n <count>         items sampled (seeded)
#   --seed <int>        sampling and bootstrap seed
#   --out <dir>         default: bench/results/<timestamp> (git-ignored)
```

Each run writes `rows.jsonl` (one row per call), `manifest.json` (SDK commit,
dataset SHA-256, seed, requested and reported model names, prices, terms status)
and `report.md`.

## Dataset format

One JSON object per line. Items with the same `group` ask the same question with
reshuffled options; that is how option-order sensitivity is measured:

```json
{"id":"g01-r1","group":"g01","task":"choice","state":"...","instructions":"...","criteria":{"billing":"Billing problem","shipping":"Shipping problem","technical":"Technical fault","account":"Account access"},"gold":"billing"}
{"id":"s-n1","task":"noul","state":"...","instructions":"...","criteria":{"true":"Complaint","false":"Not a complaint"},"gold":false}
{"id":"s-s1","task":"score","state":"...","instructions":"...","criteria":["Level 1: Routine","Level 5: Critical"],"gold":5}
```

`fixtures/synthetic-support-50.jsonl` has 50 invented support messages, all with one
unambiguous gold label:

- 10 groups of 3 choice questions. Each group is one question shown in three reshuffled
  option orders (30 rows). Read the `order agree` column for these.
- 8 single choice questions, 6 noul and 6 score (20 rows).

It is synthetic. It checks the pipeline and option-order sensitivity; its accuracy says
nothing about real-world quality.

## Rules the runner keeps

- Calls run one at a time, so latency is not inflated by our own concurrency.
- Retries are off. A failed call is an incorrect row, counted separately.
- A failed row keeps the error class and a truncated message, never the reply text.
- Cost is computed from measured tokens and a price table. A provider with no verified
  price shows cost as `unknown` instead of a guess.
- Unknown terms are `INTERNAL_ONLY`. Results must not be published until the terms are read.
- Score answers are correct when they round to gold. Calibration metrics skip score answers,
  since they have no probability.

## Not built yet

- Real datasets (AG News, Banking77, and the rest). Their licences need checking first.
- Abstention. Only Levanto's `/decide` route returns `null` when unsure, and the adapter
  does not route noul or choice there yet.
- Extraction, GLiNER, and the Jev offline rescoring.
