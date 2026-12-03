import type { SessionData, SessionRound } from '../hooks/useSessions';

type DataRecord = Record<string, unknown>;

interface SummaryRequestItem {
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
  sceneScores: Array<{ name: string; score: number }>;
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

function roundStatus(round: SessionRound): SummaryRequestItem['status'] | null {
  const status = round.status;
  return status === 'completed' || status === 'abandoned' || status === 'interrupted'
    ? status
    : null;
}

function buildSummaryItem(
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

function responseErrorMessage(status: number, body: unknown): string {
  const error = asRecord(body).error;
  return typeof error === 'string'
    ? error
    : `El servicio de IA respondió con estado HTTP ${status}.`;
}

export async function generateSessionSummaries(
  session: SessionData,
  previousSession: SessionData | null = null,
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
  if (url.protocol !== 'https:') {
    throw new Error('La API remota debe usar HTTPS de Tailscale Serve.');
  }

  const inputs: SummaryRequestItem[] = [];
  const metadata: Omit<GeneratedRoundSummary, 'summary' | 'source'>[] = [];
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

  let response: Response;
  try {
    response = await fetch(`${url.origin}/api/summaries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: inputs, mlPrediction, comparison }),
    });
  } catch (error) {
    const detail = error instanceof Error ? ` (${error.message})` : '';
    throw new Error(`No se pudo conectar con el modelo por Tailscale${detail}.`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('La API del modelo devolvió una respuesta JSON inválida.');
  }
  if (!response.ok) {
    throw new Error(responseErrorMessage(response.status, payload));
  }

  const summaries = asRecord(payload).summaries;
  if (!Array.isArray(summaries) || summaries.length !== metadata.length) {
    throw new Error('La API del modelo devolvió una cantidad inesperada de resúmenes.');
  }

  const sessionSummary =
    typeof asRecord(payload).sessionSummary === 'string'
      ? (asRecord(payload).sessionSummary as string)
      : undefined;
  const comparisonSummary =
    typeof asRecord(payload).comparisonSummary === 'string'
      ? (asRecord(payload).comparisonSummary as string)
      : undefined;

  return {
    sessionSummary,
    comparisonSummary,
    skippedRounds,
    summaries: summaries.map((value, index) => {
      const result = asRecord(value);
      if (
        typeof result.summary !== 'string' ||
        (result.source !== 'model_verified_template' &&
          result.source !== 'deterministic_fallback')
      ) {
        throw new Error('La API del modelo devolvió un resumen con formato inválido.');
      }
      return { ...metadata[index], summary: result.summary, source: result.source };
    }),
  };
}
