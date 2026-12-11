# Mastra Split Workers: 150ms API Blip Permanently Fails Workflows (`0ms` Redis Retry Loop)

Minimal reproduction for `mastra-ai/mastra` ([CONTRIBUTING.md#minimal-reproduction](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md#minimal-reproduction)). No API keys required.

---

## What Happens

When you run Mastra's split-deployment workers (`MASTRA_WORKERS=orchestration` + `MASTRA_STEP_EXECUTION_URL`) with `@mastra/redis-streams`, **a tiny 150 ms `503` hiccup on your API server permanently fails active workflows**.

Why? The test simulates a **150 ms** API blip (`503` for the first 150 ms, then `200 OK` from 150 ms onward). Mastra gives each step **3 attempts**—so waiting even 100 ms between tries would hit the healthy server and succeed.

* **Expected:** The worker backs off between its 3 attempts (just like single-process Mastra does), rides out the 150 ms blip, and finishes with `workflowStatus: 'success'`.
* **Actual:** Redis Streams fires all **3** attempts back-to-back in **~14 ms total** (`0 ms` wait between tries), hits the `503` three times before the 150 ms blip clears, and permanently marks the workflow **`failed`**.

---

## Run It (1 Command)

```bash
docker compose up --build --abort-on-container-exit
```

*(Clean up afterwards with `docker compose down`.)*

### Output (Exits with Code `1`)

```text
{
  workflowStatus: 'failed',
  attemptsObservedAtApi: 3,
  totalWindowAcrossAllAttemptsMs: 11
}
```

<details>
<summary><strong>Run without Docker Compose (local Node 22+ & Redis 7+)</strong></summary>

```bash
npm ci
REDIS_URL=redis://127.0.0.1:6379 npm run repro
```

</details>

---

## Environment

* **Docker Compose:** `redis:7-alpine` + `node:22-slim` (Node `22.24.0`, npm `10.9.9`)
* **Pinned Packages:** `@mastra/core@1.89.0`, `@mastra/redis-streams@0.10.0`, `zod@3.25.76`
* **When it happens:** Runtime (distributed workers using `RedisStreamsPubSub` or `ValkeyStreamsPubSub`)

---

## Local Fix & Test Verification

In `pubsub/redis-streams/src/index.ts` and `pubsub/valkey-streams/src/index.ts`:
* **In-process `nack()` (`lines 2236–2238`)** already backs off normal events exponentially (`1s → 2s → 4s … 30s`).
* **Consumer-group `nack()` (`lines 1957–1960`)** only slept inside `if (sub.uncappedEventTypes?.includes(event.type))` (`workflow.end` / `workflow.fail`), leaving normal `workflow.step.run` events with `0 ms` delay.

Verification steps completed locally:
* Created failing Vitest regression test cases for `@mastra/redis-streams` and `@mastra/valkey-streams` covering transient API blip recovery, exponential redelivery spacing, and immediate `close()` backoff cancellation after reader teardown.
* Working branch with minimal fix + regression tests: https://github.com/wsimmonds/mastra/tree/fix/redis-streams-nack-backoff
* Applied the existing `50 ms → 1,000 ms` jittered exponential backoff to all consumer-group `nack()` deliveries and verified both the new regression tests and existing package test suites pass alongside `tsc`, `oxlint --type-aware`, `oxfmt`, and `tsdown` build.
