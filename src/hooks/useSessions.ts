import { useCallback, useEffect, useState } from 'react';

import { dashboardApiFetch } from '../services/awsApi';
import { buildSummaryItem } from '../services/remoteAi';
import { readPrecomputedRound } from '../services/precomputedAi';
import {
  type CognitiveDifficulty,
  type CognitivePrediction,
  type CognitiveRound,
  type CognitiveScene,
  predictCognitivePerformance,
} from '../services/cognitiveModel';

type DataRecord = Record<string, unknown>;

export interface SessionRound extends CognitiveRound {
  id: string;
}

export interface SessionDifficulty extends CognitiveDifficulty {
  label: string;
  cognitiveScore: CognitivePrediction | null;
  rounds: SessionRound[];
}

export interface SessionScene extends CognitiveScene {
  name: string;
  cognitiveScore: CognitivePrediction | null;
  difficulties: SessionDifficulty[];
}

export interface SessionData extends DataRecord {
  session_id: string;
  session_id_short: string;
  participante_id: string;
  experiencia: string;
  scene_config_id: string;
  duracion_seg: number;
  timestamp?: string;
  tag?: string;
  status?: 'ACTIVE' | 'COMPLETED' | string;
  event_count?: number;
  completedLevels?: number;
  pendingMetrics?: number;
  metricsSyncState?: 'pending' | 'synced' | 'awaiting_vr' | string;
  closureReason?: string;
  closureNote?: string;
  endedBy?: string;
  endedAt?: string;
  scenes: SessionScene[];
  cognitiveScore: CognitivePrediction | null;
  metricas: {
    [key: string]: unknown;
    score?: number;
    detalle_escenas: DataRecord[];
  };
}

const SCENE_NAMES: Record<string, string> = {
  puzzle: 'Puzzle (Biblioteca)',
  memory: 'Memoria',
  pigeons: 'Palomas',
};

const SCENE_ORDER = ['puzzle', 'memory', 'pigeons'];
const DIFFICULTIES: Record<string, string> = { 1: 'Fácil', 2: 'Medio', 3: 'Difícil' };

function asRecord(value: unknown): DataRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as DataRecord)
    : {};
}

function stringValue(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === 'boolean' || value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'string' && !value.trim()) return undefined;

  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function dateFromValue(value: unknown): Date | null {
  if (value && typeof value === 'object' && 'toDate' in value) {
    const toDate = (value as { toDate?: unknown }).toDate;
    if (typeof toDate === 'function') {
      const date = toDate.call(value);
      return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null;
    }
  }

  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  return null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Error al consultar las sesiones en AWS.';
}

function metricsFromRound(round: DataRecord): DataRecord {
  let metrics = asRecord(round.metrics);
  const serializedMetrics =
    typeof round.metrics === 'string'
      ? round.metrics
      : typeof round.metrics_json === 'string'
        ? round.metrics_json
        : '';

  if (!Object.keys(metrics).length && serializedMetrics) {
    try {
      metrics = asRecord(JSON.parse(serializedMetrics));
    } catch {
      throw new Error('Una ronda contiene métricas con formato JSON inválido.');
    }
  }

  const requestRounds = asRecord(metrics.request).rounds;
  if (Array.isArray(requestRounds) && requestRounds.length > 0) {
    metrics = { ...metrics, ...asRecord(requestRounds[0]) };
  }

  return metrics;
}

function normalizeRound(
  round: DataRecord,
  id: string,
  sceneId: string,
  difficulty: unknown,
): SessionRound {
  const metrics = metricsFromRound(round);
  const combined = { ...round, ...metrics };

  const normalized: SessionRound = {
    ...combined,
    id,
    scenarioId: combined.scenarioId ?? combined.scenario_id ?? sceneId,
    scenario_id: sceneId,
    difficultyLevel:
      combined.difficultyLevel ?? combined.difficulty ?? difficulty,
    status: combined.status ?? round.status,
    metrics,
  };
  const input = buildSummaryItem(normalized, sceneId);
  const stored = input ? readPrecomputedRound(
    round.ai_precomputed, input, process.env.EXPO_PUBLIC_AI_MODEL_REVISION,
  ) : null;
  if (stored) {
    normalized.resumen_ia = stored.summary;
    normalized.summarySource = stored.source;
  } else if (round.ai_precomputed) {
    // A precomputed value exists but no longer matches metrics/model/contract.
    // Do not fall back to an older resumen_ia that may describe other metrics.
    normalized.resumen_ia = undefined;
    normalized.summarySource = undefined;
    normalized.metrics = { ...metrics, resumen_ia: undefined, aiSummary: undefined };
  }
  return normalized;
}

function emptyScene(id: string, name: string): SessionScene {
  return {
    id,
    scenario_id: id,
    name,
    difficulties: [],
    cognitiveScore: null,
  };
}

function createDifficulty(
  id: string,
  label: string,
  difficulty: unknown,
): SessionDifficulty {
  return {
    id,
    label,
    difficulty,
    rounds: [],
    cognitiveScore: null,
  };
}

function scoreHierarchy(scenes: SessionScene[]): SessionScene[] {
  return scenes.map((scene) => {
    const difficulties: SessionDifficulty[] = scene.difficulties.map((difficulty) => {
      const scoreScene: CognitiveScene = {
        id: scene.id,
        scenario_id: scene.scenario_id,
        difficulties: [difficulty],
      };
      return {
        ...difficulty,
        cognitiveScore: predictCognitivePerformance([scoreScene]),
      };
    });

    const scoredScene = {
      ...scene,
      difficulties,
      cognitiveScore: predictCognitivePerformance([
        { ...scene, difficulties },
      ]),
    };

    return scoredScene;
  });
}

function scenesFromRounds(rawRounds: unknown, sessionId: string): SessionScene[] {
  const scenesById = new Map<string, SessionScene>();
  const seen = new Set<string>();
  const rounds = Array.isArray(rawRounds) ? rawRounds : [];
  rounds.forEach((value, index) => {
    const rawRound = asRecord(value);
    if (rawRound.sessionId != null && rawRound.sessionId !== sessionId) return;
    const roundId = stringValue(rawRound.roundId, `round-${index}`);
    if (seen.has(roundId)) return;
    seen.add(roundId);
    const sceneId = stringValue(
      rawRound.scenarioId ?? rawRound.scenario_id,
      'other',
    );
    const difficultyValue =
      rawRound.difficultyLevel ?? rawRound.difficulty ?? 0;
    const difficultyId = String(difficultyValue);
    let scene = scenesById.get(sceneId);
    if (!scene) {
      scene = emptyScene(sceneId, SCENE_NAMES[sceneId] ?? sceneId);
      scenesById.set(sceneId, scene);
    }
    let difficulty = scene.difficulties.find((item) => item.id === difficultyId);
    if (!difficulty) {
      difficulty = createDifficulty(
        difficultyId,
        DIFFICULTIES[difficultyId] ?? `Nivel ${difficultyId}`,
        difficultyValue,
      );
      scene.difficulties.push(difficulty);
    }
    difficulty.rounds.push(
      normalizeRound(
        rawRound,
        roundId,
        sceneId,
        difficultyValue,
      ),
    );
  });

  const orderedScenes = Array.from(scenesById.values()).sort((left, right) => {
    const leftRank = SCENE_ORDER.indexOf(left.id);
    const rightRank = SCENE_ORDER.indexOf(right.id);
    if (leftRank < 0) return rightRank < 0 ? left.name.localeCompare(right.name) : 1;
    if (rightRank < 0) return -1;
    return leftRank - rightRank;
  });
  for (const scene of orderedScenes) {
    scene.difficulties.sort((left, right) => {
      const leftLevel = numberValue(left.difficulty ?? left.id);
      const rightLevel = numberValue(right.difficulty ?? right.id);
      if (leftLevel === undefined) return rightLevel === undefined ? 0 : 1;
      if (rightLevel === undefined) return -1;
      return leftLevel - rightLevel;
    });
  }
  return scoreHierarchy(orderedScenes);
}

async function loadSessions(): Promise<SessionData[]> {
  const response = await dashboardApiFetch('/sessions');
  const payload = (await response.json()) as {
    items?: DataRecord[];
    error?: string;
  };
  if (!response.ok) {
    throw new Error(payload.error ?? 'No se pudieron consultar las sesiones en AWS.');
  }
  const rawSessions = Array.isArray(payload.items) ? payload.items : [];

  return rawSessions.map((data) => {
    const sessionId = stringValue(data.sessionId, 'sesion-sin-id');
    const status = stringValue(data.status, 'ACTIVE');
    const scenes = scenesFromRounds(data.rounds, sessionId);
    const cognitiveScore = predictCognitivePerformance(scenes);
    const rounds = scenes.flatMap((scene) =>
      scene.difficulties.flatMap((difficulty) => difficulty.rounds),
    );
    const activeTimeMs = rounds.reduce((total, round) => {
      const metrics = asRecord(round.metrics);
      return total + (numberValue(round.activeTimeMs ?? metrics.activeTimeMs) ?? 0);
    }, 0);
    const sessionDate = status === 'ACTIVE'
      ? dateFromValue(data.lastActivityAt) ?? dateFromValue(data.startedAt)
      : dateFromValue(data.endedAt) ?? dateFromValue(data.lastActivityAt) ??
        dateFromValue(data.startedAt);
    const existingMetrics = asRecord(data.metricas ?? data.metrics);
    const sceneSummaries = scenes.flatMap((scene) =>
      scene.difficulties.flatMap((difficulty) =>
        difficulty.rounds.map((round) => ({
          ...round,
          escena: scene.id,
          resumen_ia:
            round.resumen_ia ??
            asRecord(round.metrics).resumen_ia ??
            asRecord(round.metrics).aiSummary,
        })),
      ),
    );
    const score = cognitiveScore?.estimatedScore0to100;
    const difficultyLabels = scenes.flatMap((scene) =>
      scene.difficulties.map((difficulty) => difficulty.label),
    );

    return {
      ...data,
      session_id: sessionId,
      session_id_short: sessionId.slice(0, 8),
      participante_id: stringValue(data.participantId, 'Sin participante'),
      experiencia: scenes.map((scene) => scene.name).join(', ') || 'Sesión VR',
      scene_config_id: [...new Set(difficultyLabels)].join(', ') || 'Evaluación',
      duracion_seg:
        numberValue(data.durationSeconds) ?? Math.round(activeTimeMs / 1000),
      timestamp: sessionDate?.toISOString(),
      status,
      event_count: numberValue(data.eventCount) ?? 0,
      completedLevels: numberValue(data.completedLevels) ?? scenes.reduce(
        (count, scene) => count + scene.difficulties.filter((difficulty) =>
          DIFFICULTIES[difficulty.id] && difficulty.rounds.some((round) =>
            round.status === 'completed' && (scene.id !== 'pigeons' || round.responseCorrect === true),
          ),
        ).length, 0,
      ),
      pendingMetrics: numberValue(data.pendingMetrics) ?? 0,
      metricsSyncState: stringValue(data.metricsSyncState, ''),
      closureReason: stringValue(data.closureReason, ''),
      closureNote: stringValue(data.closureNote, ''),
      endedBy: stringValue(data.endedBy, ''),
      endedAt: stringValue(data.endedAt, ''),
      scenes,
      cognitiveScore,
      metricas: {
        ...existingMetrics,
        score,
        detalle_escenas: sceneSummaries,
      },
    };
  });
}

export function useSessions() {
  const [sessions, setSessions] = useState<SessionData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchSessionsData = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      setSessions(await loadSessions());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const refresh = () => {
      if (inFlight) return;
      inFlight = true;
      loadSessions()
        .then((data) => {
          if (active) {
            setSessions(data);
            setError(null);
          }
        })
        .catch((err: unknown) => {
          if (active) setError(errorMessage(err));
        })
        .finally(() => {
          inFlight = false;
          if (active) setLoading(false);
        });
    };

    refresh();
    const poll = setInterval(refresh, 5000);

    return () => {
      active = false;
      clearInterval(poll);
    };
  }, []);

  return { sessions, loading, error, refetch: fetchSessionsData };
}
