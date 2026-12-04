import {
  collection,
  getDocs,
  limit,
  orderBy,
  query,
  type DocumentReference,
} from 'firebase/firestore';
import { useCallback, useEffect, useState } from 'react';

import { firestore, missingFirebaseConfig } from '../services/firebase';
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
  scenes: SessionScene[];
  cognitiveScore: CognitivePrediction | null;
  metricas: {
    [key: string]: unknown;
    score?: number;
    detalle_escenas: DataRecord[];
  };
}

const SCENE_NAMES: Record<string, string> = {
  puzzle: 'Biblioteca',
  memory: 'Memoria',
  pigeons: 'Palomas',
};

const SCENE_ORDER = ['puzzle', 'memory', 'pigeons'];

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
  if (error instanceof Error) {
    const code = 'code' in error ? String(error.code) : '';
    if (code.includes('permission-denied')) {
      return 'Firestore denegó la lectura. Revisa las reglas de acceso.';
    }
    if (code.includes('unavailable') || code.includes('network-request-failed')) {
      return 'No se pudo conectar con Firebase. Comprueba internet e inténtalo de nuevo.';
    }
    return error.message;
  }

  return 'Error al consultar Firestore.';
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

async function fetchSessionDetails(
  sessionRef: DocumentReference,
): Promise<SessionScene[]> {
  const sceneSnapshots = await getDocs(collection(sessionRef, 'scenes'));

  const scenes = await Promise.all(
    sceneSnapshots.docs.map(async (sceneSnapshot) => {
      const sceneData = sceneSnapshot.data();
      const sceneId = stringValue(
        sceneData.scenario_id ?? sceneData.scenarioId,
        sceneSnapshot.id,
      );
      const sceneName = stringValue(
        sceneData.scenario_name ?? sceneData.name,
        SCENE_NAMES[sceneId] ?? sceneId,
      );
      const difficultySnapshots = await getDocs(
        collection(sceneSnapshot.ref, 'difficulties'),
      );

      const difficulties = await Promise.all(
        difficultySnapshots.docs.map(async (difficultySnapshot) => {
          const difficultyData = difficultySnapshot.data();
          const level =
            difficultyData.difficulty ??
            difficultyData.difficultyLevel ??
            difficultySnapshot.id;
          const difficultyId = stringValue(
            difficultyData.id,
            difficultySnapshot.id,
          );
          const difficultyLabel = stringValue(
            difficultyData.difficulty_name ?? difficultyData.name,
            `Nivel ${String(level)}`,
          );
          const roundSnapshots = await getDocs(
            collection(difficultySnapshot.ref, 'rounds'),
          );
          const rounds = roundSnapshots.docs.map((roundSnapshot) =>
            normalizeRound(
              roundSnapshot.data(),
              roundSnapshot.id,
              sceneId,
              level,
            ),
          );

          return {
            ...createDifficulty(difficultyId, difficultyLabel, level),
            ...difficultyData,
            id: difficultyId,
            label: difficultyLabel,
            rounds,
            cognitiveScore: null,
          };
        }),
      );

      return {
        ...emptyScene(sceneId, sceneName),
        ...sceneData,
        id: sceneId,
        scenario_id: sceneId,
        name: sceneName,
        difficulties,
      };
    }),
  );

  const scenesById = new Map<string, SessionScene>(
    scenes.map((scene) => [scene.id, scene]),
  );
  const legacyRoundsSnapshot = await getDocs(collection(sessionRef, 'rounds'));

  for (const roundSnapshot of legacyRoundsSnapshot.docs) {
    const rawRound = roundSnapshot.data();
    const metrics = metricsFromRound(rawRound);
    const sceneId = stringValue(
      metrics.scenarioId ?? metrics.scenario_id ?? rawRound.scenarioId ?? rawRound.scenario_id,
      'other',
    );
    const difficultyValue =
      metrics.difficultyLevel ?? metrics.difficulty ?? rawRound.difficulty ?? 0;
    const difficultyId = String(difficultyValue);
    let scene: SessionScene | undefined = scenesById.get(sceneId);

    if (!scene) {
      scene = emptyScene(sceneId, SCENE_NAMES[sceneId] ?? sceneId);
      scenesById.set(sceneId, scene);
    }

    let difficulty: SessionDifficulty | undefined = scene.difficulties.find(
      (item) => item.id === difficultyId,
    );
    if (!difficulty) {
      difficulty = createDifficulty(
        difficultyId,
        `Nivel ${difficultyId}`,
        difficultyValue,
      );
      scene.difficulties.push(difficulty);
    }

    difficulty.rounds.push(
      normalizeRound(rawRound, roundSnapshot.id, sceneId, difficultyValue),
    );
  }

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
  if (!firestore) {
    throw new Error(
      `Falta configuración de Firebase: ${missingFirebaseConfig.join(', ')}`,
    );
  }

  const snapshot = await getDocs(
    query(collection(firestore, 'sessions'), orderBy('updated_at', 'desc'), limit(50)),
  );

  return Promise.all(
    snapshot.docs.map(async (sessionSnapshot) => {
      const data = sessionSnapshot.data();
      const scenes = await fetchSessionDetails(sessionSnapshot.ref);
      const cognitiveScore = predictCognitivePerformance(scenes);
      const rounds = scenes.flatMap((scene) =>
        scene.difficulties.flatMap((difficulty) => difficulty.rounds),
      );
      const activeTimeMs = rounds.reduce((total, round) => {
        const metrics = asRecord(round.metrics);
        return total + (numberValue(round.activeTimeMs ?? metrics.activeTimeMs) ?? 0);
      }, 0);
      const sessionDate =
        dateFromValue(data.session_started_at) ?? dateFromValue(data.updated_at);
      const experience = scenes.map((scene) => scene.name);
      const difficultyLabels = scenes.flatMap((scene) =>
        scene.difficulties.map((difficulty) => difficulty.label),
      );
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

      return {
        ...data,
        session_id: sessionSnapshot.id,
        session_id_short: stringValue(
          data.session_id_short ??
            data.short_id ??
            data.shortId ??
            data.id_corto,
          sessionSnapshot.id.slice(0, 8),
        ),
        participante_id: stringValue(
          data.participantId ?? data.participant_id,
          'Sin participante',
        ),
        experiencia: experience.join(', ') || 'Sesión VR',
        scene_config_id: stringValue(
          data.scene_config_id,
          [...new Set(difficultyLabels)].join(', ') || 'Evaluación',
        ),
        duracion_seg:
          numberValue(data.duracion_seg ?? data.duration_seconds) ??
          Math.round(activeTimeMs / 1000),
        timestamp: sessionDate?.toISOString(),
        tag: typeof data.tag === 'string' ? data.tag : undefined,
        scenes,
        cognitiveScore,
        metricas: {
          ...existingMetrics,
          score,
          detalle_escenas: sceneSummaries,
        },
      };
    }),
  );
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
    loadSessions()
      .then((data) => {
        if (active) setSessions(data);
      })
      .catch((err: unknown) => {
        if (active) setError(errorMessage(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  return { sessions, loading, error, refetch: fetchSessionsData };
}
