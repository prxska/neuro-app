import { createHash } from 'node:crypto';
import type { Firestore, DocumentReference, DocumentSnapshot } from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import type { SessionRound } from '../src/hooks/useSessions';
import { runSummaryJob } from '../src/services/aiJobs';
import { buildSummaryItem } from '../src/services/remoteAi';
import {
  canonicalJson, readPrecomputedRound, SUMMARY_CONTRACT, type PrecomputedRound,
} from '../src/services/precomputedAi';

type Data = Record<string, unknown>;
function record(value: unknown): Data {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
}

function stringValue(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

// Same merge order used by useSessions for legacy and nested Firestore rounds.
export function normalizeFirestoreRound(data: Data, id: string): SessionRound {
  let metrics = record(data.metrics);
  const serialized = typeof data.metrics === 'string' ? data.metrics
    : typeof data.metrics_json === 'string' ? data.metrics_json : '';
  if (!Object.keys(metrics).length && serialized) metrics = record(JSON.parse(serialized));
  const rounds = record(metrics.request).rounds;
  if (Array.isArray(rounds) && rounds.length) metrics = { ...metrics, ...record(rounds[0]) };
  return { ...data, ...metrics, id, status: metrics.status ?? data.status, metrics };
}

export function makePrecomputed(
  input: NonNullable<ReturnType<typeof buildSummaryItem>>, revision: string, result: unknown,
): PrecomputedRound & { inputHash: string } {
  if (record(result).modelRevision !== revision) {
    throw new Error('La API cambió de modelo; reinicia el trabajador antes de guardar resultados.');
  }
  const summaries = record(result).summaries;
  const summary = Array.isArray(summaries) && summaries.length === 1 ? record(summaries[0]) : {};
  if (typeof summary.summary !== 'string' || !summary.summary ||
      (summary.source !== 'model_verified_template' && summary.source !== 'deterministic_fallback')) {
    throw new Error('El trabajo devolvió una ronda inválida.');
  }
  return {
    contractVersion: SUMMARY_CONTRACT, modelRevision: revision, input,
    inputHash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
    summary: summary.summary, source: summary.source,
  };
}

export async function saveIfUnchanged(
  db: Firestore, ref: DocumentReference, sceneId: string, value: PrecomputedRound,
): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const current = await transaction.get(ref);
    if (!current.exists) return false;
    const data = current.data()!;
    const input = buildSummaryItem(normalizeFirestoreRound(data, current.id), sceneId);
    if (!input || canonicalJson(input) !== canonicalJson(value.input)) return false;
    transaction.update(ref, {
      ai_precomputed: { ...value, generatedAt: FieldValue.serverTimestamp() },
    });
    return true;
  });
}

export async function sessionRounds(session: DocumentReference) {
  const rounds: { snapshot: DocumentSnapshot; sceneId: string }[] = [];
  const scenes = await session.collection('scenes').get();
  for (const scene of scenes.docs) {
    const data = scene.data();
    const sceneId = stringValue(data.scenario_id ?? data.scenarioId, scene.id);
    const difficulties = await scene.ref.collection('difficulties').get();
    for (const difficulty of difficulties.docs) {
      const snapshot = await difficulty.ref.collection('rounds').get();
      rounds.push(...snapshot.docs.map((snapshot) => ({ snapshot, sceneId })));
    }
  }
  const legacy = await session.collection('rounds').get();
  for (const snapshot of legacy.docs) {
    const normalized = normalizeFirestoreRound(snapshot.data(), snapshot.id);
    rounds.push({
      snapshot,
      sceneId: stringValue(normalized.scenarioId ?? normalized.scenario_id, ''),
    });
  }
  return rounds;
}

export async function processSession(
  db: Firestore, ref: DocumentReference,
  options: { apiUrl: string; revision: string; dryRun: boolean; signal: AbortSignal },
) {
  const stats = { ready: 0, generated: 0, skipped: 0, changedDuringGeneration: 0, pending: 0 };
  const url = new URL(options.apiUrl);
  const headers: Record<string, string> =
    url.protocol === 'http:' ? { Origin: 'http://localhost:8082' } : {};
  const rounds = await sessionRounds(ref);
  for (const { snapshot, sceneId } of rounds) {
    if (options.signal.aborted) break;
    const data = snapshot.data()!;
    const normalized = normalizeFirestoreRound(data, snapshot.id);
    const input = buildSummaryItem(normalized, sceneId);
    if (!input) {
      stats.skipped++;
      if (!['completed', 'abandoned', 'interrupted'].includes(String(normalized.status))) {
        stats.pending++;
      }
      continue;
    }
    if (readPrecomputedRound(data.ai_precomputed, input, options.revision)) {
      stats.ready++;
      continue;
    }
    if (options.dryRun) {
      stats.skipped++;
      continue;
    }
    const result = await runSummaryJob(options.apiUrl, { items: [input] }, {
      signal: options.signal, headers,
    });
    const value = makePrecomputed(input, options.revision, result);
    if (await saveIfUnchanged(db, snapshot.ref, sceneId, value)) stats.generated++;
    else {
      stats.changedDuringGeneration++;
      stats.pending++;
    }
  }
  return stats;
}
