const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// Load the actual service in isolation; no React renderer, model or real timers.
function service(fetch) {
  const source = fs.readFileSync(path.join(__dirname, '../src/services/aiJobs.ts'), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports = {};
  const waits = [];
  const timers = new Map();
  let id = 0;
  vm.runInNewContext(outputText, {
    exports, fetch, AbortController,
    setTimeout: (callback, ms) => {
      const key = ++id;
      timers.set(key, callback);
      if (ms === 5000) {
        waits.push(ms);
        queueMicrotask(() => { if (timers.has(key)) callback(); });
      }
      return key;
    },
    clearTimeout: (key) => timers.delete(key),
  });
  return { ...exports, waits };
}

const id = 'a'.repeat(32);
const job = (status, count = 0) => ({
  jobId: id, status, completedRounds: count, totalRounds: 2,
  summaries: Array.from({ length: count }, () => ({ summary: 'validado' })),
  ...(status === 'completed' ? { result: { sessionSummary: 'listo' } } : {}),
});
const response = (data, status = 200) => ({
  ok: status >= 200 && status < 300, status, json: async () => data,
});

test('submits once then polls, reports partial rounds and returns final result', async () => {
  const statuses = [job('queued'), job('running', 1), job('completed', 2)];
  const calls = [], progress = [];
  const api = service(async (url, options) => {
    calls.push([url, options]);
    return response(statuses.shift());
  });
  const result = await api.runSummaryJob('http://localhost:8000', { items: [] },
    { onProgress: (value) => progress.push(value.completedRounds) });
  assert.equal(result.sessionSummary, 'listo');
  assert.equal(calls[0][1].method, 'POST');
  assert.equal(calls[1][1].method, 'GET');
  assert.equal(calls[1][0], `http://localhost:8000/api/summary-jobs/${id}`);
  assert.deepEqual(progress, [0, 1, 2]);
  assert.deepEqual(api.waits, [5000, 5000]);
});

test('already completed job returns immediately without polling', async () => {
  let calls = 0;
  const api = service(async () => { calls++; return response(job('completed', 2)); });
  await api.runSummaryJob('http://localhost:8000', {});
  assert.equal(calls, 1);
  assert.equal(api.waits.length, 0);
});

test('transient GET failure resumes the same job without resubmitting', async () => {
  const methods = [];
  const api = service(async (_, options) => {
    methods.push(options.method);
    if (methods.length === 2) throw new Error('offline');
    return response(job(methods.length === 1 ? 'running' : 'completed',
      methods.length === 1 ? 0 : 2));
  });
  await api.runSummaryJob('http://localhost:8000', {});
  assert.deepEqual(methods, ['POST', 'GET', 'GET']);
});

test('lost POST response is retried with same payload for server deduplication', async () => {
  const bodies = [];
  const api = service(async (_, options) => {
    bodies.push(options.body);
    if (bodies.length === 1) throw new Error('lost response');
    return response(job('completed', 2));
  });
  await api.runSummaryJob('http://localhost:8000', { items: [{ metric: 3 }] });
  assert.equal(bodies[0], bodies[1]);
});

test('authorization, expiration and saturation errors do not retry', async () => {
  for (const status of [403, 404, 429]) {
    let calls = 0;
    const api = service(async () => { calls++; return response({ error: 'rechazado' }, status); });
    await assert.rejects(api.runSummaryJob('http://localhost:8000', {}), /rechazado/);
    assert.equal(calls, 1);
  }
});

test('invalid partial counts and failed jobs are surfaced', async () => {
  const invalid = service(async () => response({ ...job('running', 1), completedRounds: 2 }));
  await assert.rejects(invalid.runSummaryJob('http://localhost:8000', {}), /inválido/);
  const failed = service(async () => response({ ...job('failed'), error: 'falló la IA' }));
  await assert.rejects(failed.runSummaryJob('http://localhost:8000', {}), /falló la IA/);
});

test('unmount abort stops status queries, leaving server job intact', async () => {
  const controller = new AbortController();
  let calls = 0;
  const api = service(async () => { calls++; return response(job('running')); });
  await assert.rejects(api.runSummaryJob('http://localhost:8000', {}, {
    signal: controller.signal, onProgress: () => controller.abort(),
  }), /cancelada/);
  assert.equal(calls, 1);
});
