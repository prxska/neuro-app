import type { SessionData, SessionRound } from '../hooks/useSessions';
import { runSummaryJob } from './aiJobs';
import { readPrecomputedRound } from './precomputedAi';

type DataRecord = Record<string, unknown>;

export interface SummaryRequestItem {
  scenarioId: 'puzzle' | 'memory' | 'pigeons';
  status: 'completed' | 'abandoned' | 'interrupted';
  metrics: Record<string, number | boolean | null>;
}

export interface GeneratedRoundSummary {
  sceneId: string;
  sceneName: string;
  difficulty: string;
  roundId: string;
  summary: string;
  source: 'model_verified_template' | 'deterministic_fallback';
}

export interface ComparisonSnapshot {
  score: number | null;
  durationSeconds: number | null;
  completedRounds: number;
  sceneScores: { name: string; score: number }[];
}

export interface SessionComparison {
  current: ComparisonSnapshot;
  previous: ComparisonSnapshot;
}

export interface GeneratedSessionSummaries {
  sessionSummary?: string;
  comparisonSummary?: string;
  summaries: GeneratedRoundSummary[];
  skippedRounds: number;
}

export interface SummaryProgress {
  status: 'queued' | 'running' | 'completed' | 'failed';
  completedRounds: number;
  totalRounds: number;
  partial: GeneratedSessionSummaries;
}

function asRecord(value: unknown): DataRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as DataRecord)
    : {};
}

function valueOf(round: SessionRound, key: string): unknown {
  return round[key] ?? asRecord(round.metrics)[key];
}

function numberOf(round: SessionRound, key: string): number | null {
  const value = valueOf(round, key);
  if (typeof value === 'boolean' || value === null || value === undefined) {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timestampMillis(value: unknown): number | null {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value !== null && typeof value === 'object' && 'toDate' in value) {
    const toDate = (value as { toDate?: unknown }).toDate;
    if (typeof toDate === 'function') {
      const date = toDate.call(value);
      return date instanceof Date && Number.isFinite(date.getTime())
        ? date.getTime()
        : null;
    }
  }
  return null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'boolean' || value === null || value === undefined) {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function sessionTimestamp(session: SessionData): number | null {
  const value =
    session.timestamp ??
    (typeof session.fecha_inicio === 'string' ? session.fecha_inicio : null);
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function findPreviousSession(
  current: SessionData,
  sessions: SessionData[],
): SessionData | null {
  const currentTimestamp = sessionTimestamp(current);
  const participant = current.participante_id?.trim();
  if (currentTimestamp === null || !participant) return null;

  let previous: { session: SessionData; timestamp: number } | null = null;
  for (const candidate of sessions) {
    if (candidate.session_id === current.session_id) continue;
    if (candidate.participante_id !== participant) continue;
    const candidateTimestamp = sessionTimestamp(candidate);
    if (candidateTimestamp === null || candidateTimestamp >= currentTimestamp) {
      continue;
    }
    if (!previous || candidateTimestamp > previous.timestamp) {
      previous = { session: candidate, timestamp: candidateTimestamp };
    }
  }
  return previous?.session ?? null;
}

function buildComparisonSnapshot(session: SessionData): ComparisonSnapshot {
  const metricScore = finiteNumber(session.metricas?.score);
  const score = metricScore ?? finiteNumber(session.cognitiveScore?.estimatedScore0to100);

  let completedRounds = 0;
  const sceneScores: ComparisonSnapshot['sceneScores'] = [];
  const scenes = Array.isArray(session.scenes) ? session.scenes : [];
  for (const scene of scenes) {
    const sceneScore = finiteNumber(scene.cognitiveScore?.estimatedScore0to100);
    if (sceneScore !== null && sceneScores.length < 3) {
      sceneScores.push({
        name: (scene.name || scene.scenario_id || scene.id).slice(0, 40),
        score: Math.round(sceneScore * 100) / 100,
      });
    }
    const difficulties = Array.isArray(scene.difficulties) ? scene.difficulties : [];
    for (const difficulty of difficulties) {
      const rounds = Array.isArray(difficulty.rounds) ? difficulty.rounds : [];
      completedRounds += rounds.filter((round) => round.status === 'completed').length;
    }
  }

  const duration = finiteNumber(session.duracion_seg);
  return {
    score: score === null ? null : Math.round(score * 100) / 100,
    durationSeconds: duration === null ? null : Math.round(duration * 10) / 10,
    completedRounds,
    sceneScores,
  };
}

export function buildSessionComparison(
  current: SessionData,
  previous: SessionData | null,
): SessionComparison | null {
  if (!previous) return null;
  return {
    current: buildComparisonSnapshot(current),
    previous: buildComparisonSnapshot(previous),
  };
}

export function describeSessionComparison(comparison: SessionComparison | null): string | undefined {
  if (!comparison) return undefined;
  const { current, previous } = comparison;
  const format = (value: number) => String(Math.round(value * 10) / 10);
  const delta = (value: number) => `${value > 0 ? '+' : ''}${format(value)}`;
  const parts: string[] = [];
  if (current.score !== null && previous.score !== null) {
    parts.push(`Puntaje: ${format(previous.score)} → ${format(current.score)}/100 (${delta(current.score - previous.score)}).`);
  }
  if (current.durationSeconds !== null && previous.durationSeconds !== null) {
    parts.push(`Duración: ${format(previous.durationSeconds)} → ${format(current.durationSeconds)} s (${delta(current.durationSeconds - previous.durationSeconds)} s).`);
  }
  parts.push(`Rondas completadas: ${previous.completedRounds} → ${current.completedRounds}.`);
  for (const scene of current.sceneScores) {
    const prior = previous.sceneScores.find((candidate) => candidate.name === scene.name);
    if (prior) {
      parts.push(`${scene.name}: ${format(prior.score)} → ${format(scene.score)}/100 (${delta(scene.score - prior.score)}).`);
    }
  }
  parts.push('Diferencia descriptiva, sin interpretación clínica.');
  return parts.join(' ');
}

function roundStatus(round: SessionRound): SummaryRequestItem['status'] | null {
  const status = round.status;
  return status === 'completed' || status === 'abandoned' || status === 'interrupted'
    ? status
    : null;
}

export function buildSummaryItem(
  round: SessionRound,
  sceneId: string,
): SummaryRequestItem | null {
  const status = roundStatus(round);
  if (!status || (sceneId !== 'puzzle' && sceneId !== 'memory' && sceneId !== 'pigeons')) {
    return null;
  }

  if (sceneId === 'puzzle') {
    const activeTimeMs = numberOf(round, 'activeTimeMs');
    const totalPieces = numberOf(round, 'totalPieces');
    const completedPieces = numberOf(round, 'correctPlacements');
    const incorrectMoves = numberOf(round, 'incorrectPlacements');
    const aidsUsed = numberOf(round, 'aidsUsed');
    if (
      activeTimeMs === null ||
      totalPieces === null ||
      completedPieces === null ||
      incorrectMoves === null ||
      aidsUsed === null
    ) {
      return null;
    }
    return {
      scenarioId: 'puzzle',
      status,
      metrics: {
        resolutionTimeSeconds: status === 'completed' ? activeTimeMs / 1000 : null,
        activeTimeSeconds: activeTimeMs / 1000,
        incorrectMoves,
        completedPieces,
        totalPieces,
        aidsUsed,
      },
    };
  }

  if (sceneId === 'memory') {
    const activeTimeMs = numberOf(round, 'activeTimeMs');
    const correctAttempts = numberOf(round, 'correctPairAttempts');
    const incorrectAttempts = numberOf(round, 'incorrectPairAttempts');
    const cardsShown = numberOf(round, 'totalCards');
    const pairsFound = numberOf(round, 'pairsFound');
    const totalPairs = numberOf(round, 'totalPairs');
    const aidsUsed = numberOf(round, 'aidsUsed');
    if (
      activeTimeMs === null ||
      correctAttempts === null ||
      incorrectAttempts === null ||
      cardsShown === null ||
      pairsFound === null ||
      totalPairs === null ||
      aidsUsed === null
    ) {
      return null;
    }
    const attempts = correctAttempts + incorrectAttempts;
    return {
      scenarioId: 'memory',
      status,
      metrics: {
        matchingAccuracyPercent:
          attempts > 0
            ? Math.round((10000 * correctAttempts) / attempts) / 100
            : null,
        incorrectAttempts,
        resolutionTimeSeconds: status === 'completed' ? activeTimeMs / 1000 : null,
        activeTimeSeconds: activeTimeMs / 1000,
        cardsShown,
        pairsFound,
        totalPairs,
        aidsUsed,
      },
    };
  }

  const actualCount = numberOf(round, 'actualPigeonCount');
  const userCount = numberOf(round, 'userPigeonCount');
  const responseTimeMs = numberOf(round, 'responseTimeMs');
  if (actualCount === null) return null;
  if (userCount === null) {
    return {
      scenarioId: 'pigeons',
      status,
      metrics: {
        responseCorrect: null,
        signedCountError: null,
        absoluteCountError: null,
        actualPigeonCount: actualCount,
        userPigeonCount: null,
        responseTimeSeconds: null,
        enabledResponseActiveSeconds: null,
      },
    };
  }

  const hiddenAt = timestampMillis(valueOf(round, 'pigeonsHiddenAt'));
  const submittedAt = timestampMillis(valueOf(round, 'answerSubmittedAt'));
  if (responseTimeMs === null || hiddenAt === null || submittedAt === null || submittedAt < hiddenAt) {
    return null;
  }

  const signedCountError = userCount - actualCount;
  return {
    scenarioId: 'pigeons',
    status,
    metrics: {
      responseCorrect: signedCountError === 0,
      signedCountError,
      absoluteCountError: Math.abs(signedCountError),
      actualPigeonCount: actualCount,
      userPigeonCount: userCount,
      responseTimeSeconds: (submittedAt - hiddenAt) / 1000,
      enabledResponseActiveSeconds: responseTimeMs / 1000,
    },
  };
}

export async function generateSessionSummaries(
  session: SessionData,
  previousSession: SessionData | null = null,
  options: { signal?: AbortSignal; onProgress?: (progress: SummaryProgress) => void } = {},
): Promise<GeneratedSessionSummaries> {
  const endpoint = process.env.EXPO_PUBLIC_AI_API_URL;
  if (!endpoint) {
    throw new Error('Falta configurar EXPO_PUBLIC_AI_API_URL en el build.');
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('EXPO_PUBLIC_AI_API_URL no es una URL válida.');
  }
  const isLoopbackHttp =
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (url.protocol !== 'https:' && !isLoopbackHttp) {
    throw new Error(
      'La API remota debe usar HTTPS de Tailscale Serve; HTTP sólo se permite en localhost.',
    );
  }

  const inputs: SummaryRequestItem[] = [];
  const metadata: Omit<GeneratedRoundSummary, 'summary' | 'source'>[] = [];
  const precomputed: (GeneratedRoundSummary | null)[] = [];
  let skippedRounds = 0;

  for (const scene of session.scenes) {
    for (const difficulty of scene.difficulties) {
      for (const round of difficulty.rounds) {
        const item = buildSummaryItem(round, scene.scenario_id || scene.id);
        if (!item) {
          skippedRounds += 1;
          continue;
        }
        inputs.push(item);
        metadata.push({
          sceneId: scene.scenario_id || scene.id,
          sceneName: scene.name,
          difficulty: difficulty.label,
          roundId: round.id,
        });
        const stored = readPrecomputedRound(
          round.ai_precomputed, item, process.env.EXPO_PUBLIC_AI_MODEL_REVISION,
        );
        if (stored) {
          precomputed[metadata.length - 1] = {
            ...metadata[metadata.length - 1], summary: stored.summary, source: stored.source,
          };
        } else precomputed[metadata.length - 1] = null;
      }
    }
  }

  if (inputs.length === 0) {
    throw new Error('No hay rondas con métricas suficientes para resumir.');
  }
  if (inputs.length > 24) {
    throw new Error('La sesión tiene más de 24 rondas; resume una sesión más pequeña.');
  }

  const mlPrediction = session.cognitiveScore
    ? {
        estimatedScore0to100: session.cognitiveScore.estimatedScore0to100,
        riskClass: session.cognitiveScore.riskClass,
        riskLabel: session.cognitiveScore.riskLabel,
        probabilities: session.cognitiveScore.probabilities,
        dataCompleteness: session.cognitiveScore.dataCompleteness,
      }
    : null;

  const comparison = buildSessionComparison(session, previousSession);

  const missingIndexes = precomputed
    .map((summary, index) => summary === null ? index : -1)
    .filter((index) => index >= 0);
  if (missingIndexes.length === 0) {
    const scoreText = mlPrediction
      ? ` Puntaje ML: ${mlPrediction.estimatedScore0to100}/100 (${mlPrediction.riskLabel}).`
      : '';
    return {
      summaries: precomputed.filter((summary): summary is GeneratedRoundSummary => summary !== null),
      skippedRounds,
      sessionSummary: `${precomputed.length} ronda(s) preprocesadas y verificadas.${scoreText}`,
      comparisonSummary: describeSessionComparison(comparison),
    };
  }

  const missingInputs = missingIndexes.map((index) => inputs[index]);
  const mapGeneratedSummaries = (values: unknown[]): GeneratedRoundSummary[] =>
    values.map((value, index) => {
      const result = asRecord(value);
      const metadataIndex = missingIndexes[index];
      if (
        metadataIndex === undefined || !metadata[metadataIndex] ||
        typeof result.summary !== 'string' ||
        (result.source !== 'model_verified_template' && result.source !== 'deterministic_fallback')
      ) {
        throw new Error('La API del modelo devolvió un resumen con formato inválido.');
      }
      return { ...metadata[metadataIndex], summary: result.summary, source: result.source };
    });

  const mergeSummaries = (
    values: unknown[], complete = false,
  ): GeneratedRoundSummary[] => {
    if (values.length > missingIndexes.length ||
        (complete && values.length !== missingIndexes.length)) {
      throw new Error('La API del modelo devolvió una cantidad inesperada de resúmenes.');
    }
    const merged = [...precomputed];
    mapGeneratedSummaries(values).forEach((summary, index) => {
      merged[missingIndexes[index]] = summary;
    });
    return merged.filter((summary): summary is GeneratedRoundSummary => summary !== null);
  };

  const payload = await runSummaryJob(url.origin, {
    items: missingInputs, mlPrediction, comparison,
  }, {
    signal: options.signal,
    onProgress: (job) => {
      if (job.totalRounds !== missingInputs.length) {
        throw new Error('El trabajo no coincide con la cantidad de rondas enviadas.');
      }
      options.onProgress?.({
        status: job.status,
        completedRounds: job.completedRounds,
        totalRounds: job.totalRounds,
        partial: {
          summaries: mergeSummaries(job.summaries, job.status === 'completed'),
          skippedRounds,
        },
      });
    },
  });

  const summaries = asRecord(payload).summaries;
  if (!Array.isArray(summaries)) {
    throw new Error('La API del modelo devolvió una cantidad inesperada de resúmenes.');
  }

  const serverSummary =
    typeof asRecord(payload).sessionSummary === 'string'
      ? (asRecord(payload).sessionSummary as string)
      : undefined;
  const comparisonSummary =
    typeof asRecord(payload).comparisonSummary === 'string'
      ? (asRecord(payload).comparisonSummary as string)
      : undefined;
  const precomputedCount = precomputed.filter((summary) => summary !== null).length;
  const partialContext =
    precomputedCount > 0 && missingInputs.length > 0
      ? `Síntesis de ${missingInputs.length} ronda(s) nueva(s); ${precomputedCount} precalculada(s) se muestran por separado.`
      : undefined;

  return {
    sessionSummary: serverSummary
      ? `${serverSummary}${partialContext ? ` ${partialContext}` : ''}`
      : partialContext,
    comparisonSummary,
    skippedRounds,
    summaries: mergeSummaries(summaries, true),
  };
}
