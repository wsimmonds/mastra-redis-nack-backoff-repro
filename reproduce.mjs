import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { OrchestrationWorker } from '@mastra/core/worker';
import { createStep, createWorkflow } from '@mastra/core/workflows/evented';
import { RedisStreamsPubSub } from '@mastra/redis-streams';
import { z } from 'zod';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

// Simulate a 150ms transient 503 blip on the Mastra API Service (e.g. during a rolling deploy)
let healthyAt = 0;
const attemptTimestampsMs = [];

const apiServer = createServer((req, res) => {
  attemptTimestampsMs.push(Math.round(performance.now()));
  if (performance.now() < healthyAt) {
    res.writeHead(503, { 'content-type': 'text/plain' });
    res.end('Service temporarily unavailable during rollout');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      status: 'success',
      output: 'step-ok',
      startedAt: Date.now(),
      endedAt: Date.now(),
    }),
  );
});

const port = await new Promise(resolve => {
  apiServer.listen(0, '127.0.0.1', () => resolve(apiServer.address().port));
});

// Enable split-deployment remote step execution (OrchestrationWorker -> HttpRemoteStrategy)
process.env.MASTRA_STEP_EXECUTION_URL = `http://127.0.0.1:${port}/api`;

const pubsub = new RedisStreamsPubSub({
  url: REDIS_URL,
  keyPrefix: `repro-${randomUUID()}`,
  blockMs: 50,
});

const workflow = createWorkflow({
  id: 'split-worker-repro',
  inputSchema: z.string(),
  outputSchema: z.string(),
})
  .then(
    createStep({
      id: 'remote-step',
      inputSchema: z.string(),
      outputSchema: z.string(),
      execute: async () => 'step-ok',
    }),
  )
  .commit();

const mastra = new Mastra({
  workflows: { workflow },
  storage: new InMemoryStore(),
  pubsub,
  workers: [new OrchestrationWorker()],
  logger: false,
});

try {
  await mastra.startWorkers();
  const run = await mastra.getWorkflow('workflow').createRun();

  // API endpoint is unavailable for only 150ms, then completely healthy
  healthyAt = performance.now() + 150;
  const result = await run.start({ inputData: 'ping' });

  const elapsedSpanMs =
    attemptTimestampsMs.length >= 2
      ? attemptTimestampsMs.at(-1) - attemptTimestampsMs[0]
      : 0;

  console.log({
    workflowStatus: result.status,
    attemptsObservedAtApi: attemptTimestampsMs.length,
    totalWindowAcrossAllAttemptsMs: elapsedSpanMs,
  });

  if (result.status !== 'success') {
    process.exitCode = 1;
  }
} finally {
  await mastra.stopWorkers();
  await pubsub.close();
  await new Promise(resolve => apiServer.close(resolve));
}
