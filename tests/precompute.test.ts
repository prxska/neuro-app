import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Firestore, DocumentReference } from 'firebase-admin/firestore';
import {
  makePrecomputed, normalizeFirestoreRound, processSession, saveIfUnchanged,
} from '../scripts/firestorePrecompute';
import { buildSummaryItem, generateSessionSummaries } from '../src/services/remoteAi';
import { readPrecomputedRound } from '../src/services/precomputedAi';
import type { SessionData } from '../src/hooks/useSessions';

const revision = 'a'.repeat(64);
const raw = {
  status: 'completed', scenarioId: 'puzzle', activeTimeMs: 10000,
  incorrectPlacements: 0, correctPlacements: 4, totalPieces: 4, aidsUsed: 0,
};
const item = buildSummaryItem(normalizeFirestoreRound(raw, 'round'), 'puzzle')!;
const response = {
  modelRevision: revision,
  summaries: [{ summary: 'Puzzle: ronda completada.', source: 'model_verified_template' }],
};

test('worker uses dashboard normalization for nested and legacy serialized metrics', () => {
  const nested = normalizeFirestoreRound({ status: 'completed', metrics: JSON.stringify(raw) }, 'round');
  const legacy = normalizeFirestoreRound({
    metrics_json: JSON.stringify({ request: { rounds: [raw] } }),
  }, 'round');
  assert.deepEqual(buildSummaryItem(nested, 'puzzle'), item);
  assert.deepEqual(buildSummaryItem(legacy, 'puzzle'), item);
  assert.equal(buildSummaryItem(normalizeFirestoreRound({ ...raw, status: 'running' }, 'r'), 'puzzle'), null);
});

test('saved summary is invalidated by metrics, model or contract changes', () => {
  const stored = makePrecomputed(item, revision, response);
  assert.ok(readPrecomputedRound(stored, item, revision));
  assert.equal(readPrecomputedRound(stored, { ...item, status: 'interrupted' }, revision), null);
  assert.equal(readPrecomputedRound(stored, item, 'b'.repeat(64)), null);
  assert.equal(readPrecomputedRound({ ...stored, contractVersion: 'old' }, item, revision), null);
  assert.equal(readPrecomputedRound(stored, item, undefined), null);
  assert.throws(() => makePrecomputed(item, revision, { ...response, modelRevision: 'new' }), /cambió/);
});

test('conditional transaction skips changed or deleted rounds and preserves the document', async () => {
  const updates: unknown[] = [];
  let data = raw;
  let exists = true;
  const transaction = {
    get: async () => ({ exists, id: 'round', data: () => data }),
    update: (_ref: unknown, value: unknown) => updates.push(value),
  };
  const db = {
    runTransaction: (fn: (tx: typeof transaction) => unknown) => fn(transaction),
  } as unknown as Firestore;
  const ref = {} as DocumentReference;
  const stored = makePrecomputed(item, revision, response);
  data = { ...raw, activeTimeMs: 11000 };
  assert.equal(await saveIfUnchanged(db, ref, 'puzzle', stored), false);
  exists = false;
  assert.equal(await saveIfUnchanged(db, ref, 'puzzle', stored), false);
  assert.equal(updates.length, 0);
  data = raw;
  exists = true;
  assert.equal(await saveIfUnchanged(db, ref, 'puzzle', stored), true);
  assert.deepEqual(Object.keys(updates[0] as object), ['ai_precomputed']);
});

test('fully precomputed session returns summaries and comparison without calling the API', async () => {
  const oldUrl = process.env.EXPO_PUBLIC_AI_API_URL;
  const oldRevision = process.env.EXPO_PUBLIC_AI_MODEL_REVISION;
  process.env.EXPO_PUBLIC_AI_API_URL = 'http://127.0.0.1:8000';
  process.env.EXPO_PUBLIC_AI_MODEL_REVISION = revision;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Network must not be used'); };
  try {
    const round = { ...raw, id: 'round', ai_precomputed: makePrecomputed(item, revision, response) };
    const current: SessionData = {
      session_id: 'a', session_id_short: 'a', participante_id: 'participant',
      experiencia: 'puzzle', scene_config_id: 'puzzle', duracion_seg: 10,
      cognitiveScore: null, metricas: { score: 80, detalle_escenas: [] },
      scenes: [{
        id: 'puzzle', name: 'Biblioteca', cognitiveScore: null,
        difficulties: [{ id: '1', label: 'Nivel 1', cognitiveScore: null, rounds: [round] }],
      }],
    };
    const previous = { ...current, session_id: 'b', metricas: { score: 70, detalle_escenas: [] } };
    const result = await generateSessionSummaries(current, previous);
    assert.equal(result.summaries[0].summary, 'Puzzle: ronda completada.');
    assert.match(result.comparisonSummary!, /\+10/);
  } finally {
    globalThis.fetch = savedFetch;
    if (oldUrl === undefined) delete process.env.EXPO_PUBLIC_AI_API_URL;
    else process.env.EXPO_PUBLIC_AI_API_URL = oldUrl;
    if (oldRevision === undefined) delete process.env.EXPO_PUBLIC_AI_MODEL_REVISION;
    else process.env.EXPO_PUBLIC_AI_MODEL_REVISION = oldRevision;
  }
});

test('partially precomputed session requests only missing rounds and keeps original order', async () => {
  const oldUrl = process.env.EXPO_PUBLIC_AI_API_URL;
  const oldRevision = process.env.EXPO_PUBLIC_AI_MODEL_REVISION;
  process.env.EXPO_PUBLIC_AI_API_URL = 'http://127.0.0.1:8000';
  process.env.EXPO_PUBLIC_AI_MODEL_REVISION = revision;
  const savedFetch = globalThis.fetch;
  let sent: { items: unknown[] } | undefined;
  globalThis.fetch = async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return {
      ok: true, status: 202,
      json: async () => ({
        jobId: 'a'.repeat(32), status: 'completed', completedRounds: 1, totalRounds: 1,
        summaries: [{ summary: 'ronda completa' }],
        result: {
          modelRevision: revision,
          summaries: [{ summary: 'Puzzle: ronda completada.', source: 'model_verified_template' }],
          sessionSummary: 'Una nueva ronda.',
        },
      }),
    } as Response;
  };
  try {
    const firstRound = {
      ...raw, id: 'first', ai_precomputed: makePrecomputed(item, revision, response),
    };
    const secondRaw = { ...raw, id: 'second', activeTimeMs: 11000 };
    const current: SessionData = {
      session_id: 'a', session_id_short: 'a', participante_id: 'participant',
      experiencia: 'puzzle', scene_config_id: 'puzzle', duracion_seg: 20,
      cognitiveScore: null, metricas: { score: 80, detalle_escenas: [] },
      scenes: [{
        id: 'puzzle', name: 'Biblioteca', cognitiveScore: null,
        difficulties: [{
          id: '1', label: 'Nivel 1', cognitiveScore: null,
          rounds: [firstRound, secondRaw],
        }],
      }],
    };
    const result = await generateSessionSummaries(current);
    assert.equal(sent?.items.length, 1);
    assert.equal((sent?.items[0] as typeof item).metrics.activeTimeSeconds, 11);
    assert.deepEqual(result.summaries.map((summary) => summary.roundId), ['first', 'second']);
    assert.equal(result.summaries[0].summary, 'Puzzle: ronda completada.');
    assert.equal(result.summaries[1].summary, 'Puzzle: ronda completada.');
    assert.match(result.sessionSummary!, /Una nueva ronda\./);
    assert.match(result.sessionSummary!, /1 precalculada/);
  } finally {
    globalThis.fetch = savedFetch;
    if (oldUrl === undefined) delete process.env.EXPO_PUBLIC_AI_API_URL;
    else process.env.EXPO_PUBLIC_AI_API_URL = oldUrl;
    if (oldRevision === undefined) delete process.env.EXPO_PUBLIC_AI_MODEL_REVISION;
    else process.env.EXPO_PUBLIC_AI_MODEL_REVISION = oldRevision;
  }
});

test('worker precomputes nested and legacy rounds and preserves telemetry', async () => {
  type FakeNode = {
    id: string;
    path: string;
    data: Record<string, unknown>;
    collections: Map<string, FakeNode[]>;
  };
  const makeNode = (id: string, path: string, data: Record<string, unknown>): FakeNode => ({
    id, path, data, collections: new Map(),
  });
  const registry = new Map<string, FakeNode>();
  const register = (value: FakeNode) => {
    registry.set(value.path, value);
    return value;
  };
  const addChild = (parent: FakeNode, name: string, value: FakeNode) => {
    parent.collections.set(name, [...(parent.collections.get(name) ?? []), value]);
  };
  const session = register(makeNode('s1', 'sessions/s1', { updated_at: 'now' }));
  const scene = register(makeNode('scene1', 'sessions/s1/scenes/scene1', { scenario_id: 'puzzle' }));
  const difficulty = register(makeNode('1', 'sessions/s1/scenes/scene1/difficulties/1', { difficulty: 1 }));
  const nested = register(makeNode(
    'nested', 'sessions/s1/scenes/scene1/difficulties/1/rounds/nested',
    { ...raw, telemetry: 'keep' },
  ));
  const legacy = register(makeNode('legacy', 'sessions/s1/rounds/legacy', {
    ...raw, scenario_id: 'puzzle', telemetry: 'keep',
  }));
  addChild(session, 'scenes', scene);
  addChild(scene, 'difficulties', difficulty);
  addChild(difficulty, 'rounds', nested);
  addChild(session, 'rounds', legacy);

  function snapshot(value: FakeNode) {
    return { id: value.id, ref: reference(value), data: () => value.data };
  }
  function reference(value: FakeNode) {
    return {
      id: value.id,
      path: value.path,
      collection: (name: string) => ({
        get: async () => ({
          docs: (value.collections.get(name) ?? []).map(snapshot),
        }),
      }),
    };
  }

  const db = {
    runTransaction: async (callback: (transaction: unknown) => Promise<boolean>) =>
      callback({
        get: async (target: { path: string }) => {
          const value = registry.get(target.path);
          return {
            exists: Boolean(value),
            id: target.path.split('/').pop(),
            data: () => value!.data,
          };
        },
        update: (target: { path: string }, update: Record<string, unknown>) => {
          const value = registry.get(target.path)!;
          value.data = { ...value.data, ...update };
        },
      }),
  };

  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 202,
    json: async () => ({
      jobId: 'a'.repeat(32), status: 'completed', completedRounds: 1, totalRounds: 1,
      summaries: [{}],
      result: {
        modelRevision: revision,
        summaries: [{ summary: 'Puzzle: ronda completada.', source: 'model_verified_template' }],
      },
    }),
  }) as Response;
  try {
    const stats = await processSession(
      db as unknown as Firestore,
      reference(session) as unknown as DocumentReference,
      {
        apiUrl: 'http://127.0.0.1:8000', revision, dryRun: false,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(stats, {
      ready: 0, generated: 2, skipped: 0, changedDuringGeneration: 0, pending: 0,
    });
    for (const value of [nested, legacy]) {
      assert.equal(value.data.telemetry, 'keep');
      assert.equal(
        (value.data.ai_precomputed as { summary: string }).summary,
        'Puzzle: ronda completada.',
      );
    }
  } finally {
    globalThis.fetch = savedFetch;
  }
});
