import frozenModel from '../models/frozen-cognitive-model.json';

type DataRecord = Record<string, unknown>;

export interface CognitiveRound extends DataRecord {}

export interface CognitiveDifficulty extends DataRecord {
  id: string;
  difficulty?: unknown;
  rounds: CognitiveRound[];
}

export interface CognitiveScene extends DataRecord {
  id: string;
  scenario_id?: string;
  difficulties: CognitiveDifficulty[];
}

export interface CognitivePrediction {
  modelVersion: string;
  riskClass: number;
  riskKey: string;
  riskLabel: string;
  category: 'positive' | 'neutral' | 'negative';
  estimatedScore0to100: number;
  probabilities: {
    expected: number;
    mild: number;
    significant: number;
  };
  dataCompleteness: {
    total_rounds: number;
    completed_rounds: number;
    scenes_present: string[];
    scene_coverage: number;
  };
  features: Record<string, number | null>;
}

export interface RoundBreakdown {
  goodLabel: string;
  badLabel: string;
  goodHits: number | null;
  badHits: number | null;
  goodTimeSeconds: number | null;
  badTimeSeconds: number | null;
}

const INTENSITY_LEVELS: Record<string, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

const MOVEMENT_LEVELS: Record<string, number> = {
  static: 0,
  low: 1,
  medium: 2,
  high: 3,
};

function asRecord(value: unknown): DataRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as DataRecord)
    : {};
}

function safeNumber(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return null;
  }
  if (typeof value === 'string' && !value.trim()) return null;

  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mean(values: number[]): number | null {
  return values.length
    ? values.reduce((total, value) => total + value, 0) / values.length
    : null;
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function unwrapRound(
  roundDoc: CognitiveRound,
  fallbackScene = '',
  fallbackDifficulty: unknown = 0,
): DataRecord {
  let metrics = asRecord(roundDoc.metrics);
  if (!Object.keys(metrics).length && typeof roundDoc.metrics_json === 'string') {
    try {
      metrics = asRecord(JSON.parse(roundDoc.metrics_json));
    } catch {
      throw new Error('Una ronda contiene métricas con formato JSON inválido.');
    }
  }

  const requestRounds = asRecord(metrics.request).rounds;
  if (Array.isArray(requestRounds) && requestRounds.length > 0) {
    metrics = asRecord(requestRounds[0]);
  }

  const flat: DataRecord = { ...roundDoc, ...metrics };
  if (!flat.status && roundDoc.status) flat.status = roundDoc.status;
  if (!flat.scenarioId) {
    flat.scenarioId = flat.scenario_id || fallbackScene;
  }
  if (flat.difficultyLevel === undefined || flat.difficultyLevel === null) {
    flat.difficultyLevel =
      flat.difficulty !== undefined && flat.difficulty !== null
        ? flat.difficulty
        : fallbackDifficulty;
  }
  return flat;
}

function collectNormalizedRounds(
  scenes: CognitiveScene[],
  legacyRounds: CognitiveRound[],
): DataRecord[] {
  const rounds: DataRecord[] = [];

  for (const scene of scenes) {
    const sceneId = scene.scenario_id || scene.id || '';
    for (const difficulty of scene.difficulties || []) {
      const level =
        safeNumber(difficulty.difficulty ?? difficulty.id) ?? 0;
      for (const round of difficulty.rounds || []) {
        rounds.push(unwrapRound(round, sceneId, level));
      }
    }
  }

  for (const round of legacyRounds) {
    const sceneId = String(round.scenario_id || round.scenarioId || '');
    rounds.push(unwrapRound(round, sceneId));
  }

  return rounds;
}

function extractFeatures(rounds: DataRecord[]) {
  let completedCount = 0;
  let abandonedCount = 0;
  const difficulties: number[] = [];
  const distractionsFlags: number[] = [];
  const distractionCounts: number[] = [];
  const distractionDurations: number[] = [];
  const pauseDurations: number[] = [];
  const distractionIntensities: number[] = [];

  const puzzleCompletion: number[] = [];
  const puzzleErrors: number[] = [];
  const puzzleTimePerPiece: number[] = [];
  const puzzleAidsPerPiece: number[] = [];
  const puzzleCompleted: number[] = [];
  const puzzleGoodTime: number[] = [];
  const puzzleBadTime: number[] = [];
  const puzzleRotation: number[] = [];

  const memoryAccuracy: number[] = [];
  const memoryPairsRatio: number[] = [];
  const memoryIncorrectPerPair: number[] = [];
  const memoryTimePerPair: number[] = [];
  const memoryAidsPerPair: number[] = [];
  const memoryGoodTime: number[] = [];
  const memoryBadTime: number[] = [];
  const memoryPreviewPerPair: number[] = [];

  const pigeonsExactAccuracy: number[] = [];
  const pigeonsAbsoluteError: number[] = [];
  const pigeonsResponseTime: number[] = [];
  const pigeonsNoResponse: number[] = [];
  const pigeonsActualCount: number[] = [];
  const pigeonsDisplayTime: number[] = [];
  const pigeonsRetentionDelay: number[] = [];
  const pigeonsMovement: number[] = [];
  const pigeonsGoodResponseTime: number[] = [];
  const pigeonsBadResponseTime: number[] = [];
  const scenesPresent = new Set<string>();

  for (const round of rounds) {
    const scene = String(round.scenarioId || '').toLowerCase().trim();
    const status = String(round.status || '').toLowerCase().trim();
    const difficulty = safeNumber(round.difficultyLevel) ?? 0;
    const difficultyFactor = 1 + 0.15 * Math.max(0, difficulty);

    difficulties.push(difficulty);
    if (status === 'completed') completedCount += 1;
    else if (status === 'abandoned' || status === 'interrupted') abandonedCount += 1;

    if (typeof round.distractionsEnabled === 'boolean') {
      distractionsFlags.push(round.distractionsEnabled ? 1 : 0);
    }
    const distractionCount = safeNumber(round.distractionCount);
    if (distractionCount !== null) distractionCounts.push(distractionCount);
    const distractionDuration = safeNumber(round.distractionDurationMs);
    if (distractionDuration !== null) {
      distractionDurations.push(distractionDuration / 1000);
    }
    const pauseDuration = safeNumber(round.pausedDurationMs);
    if (pauseDuration !== null) pauseDurations.push(pauseDuration / 1000);

    const intensity = round.distractionIntensity;
    const intensityLevel =
      typeof intensity === 'string'
        ? INTENSITY_LEVELS[intensity.toLowerCase().trim()]
        : safeNumber(intensity);
    if (intensityLevel !== undefined && intensityLevel !== null) {
      distractionIntensities.push(intensityLevel);
    }

    if (scene === 'puzzle') {
      scenesPresent.add('puzzle');
      const totalPieces = safeNumber(round.totalPieces) ?? 0;
      const correct = safeNumber(round.correctPlacements);
      const incorrect =
        safeNumber(round.incorrectPlacements) ?? safeNumber(round.incorrectMoves);
      const aids = safeNumber(round.aidsUsed) ?? 0;
      const activeMs = safeNumber(round.activeTimeMs);

      if (totalPieces > 0) {
        if (correct !== null) {
          puzzleCompletion.push(
            Math.min(1, Math.max(0, correct / totalPieces)),
          );
          puzzleErrors.push((incorrect ?? 0) / totalPieces);
          puzzleAidsPerPiece.push(aids / totalPieces);
        }

        if (activeMs !== null) {
          puzzleTimePerPiece.push(
            (activeMs / 1000 / totalPieces) / difficultyFactor,
          );
          if (correct !== null) {
            const goodCount = Math.max(0, correct);
            const badCount = Math.max(0, incorrect ?? 0);
            const attempts = goodCount + badCount;
            if (attempts > 0) {
              const activeSeconds = activeMs / 1000;
              puzzleGoodTime.push(
                (activeSeconds * goodCount / attempts / totalPieces) /
                  difficultyFactor,
              );
              puzzleBadTime.push(
                (activeSeconds * badCount / attempts / totalPieces) /
                  difficultyFactor,
              );
            }
          }
        }
      }

      if (typeof round.rotationEnabled === 'boolean') {
        puzzleRotation.push(round.rotationEnabled ? 1 : 0);
      }
      puzzleCompleted.push(status === 'completed' ? 1 : 0);
    } else if (scene === 'memory') {
      scenesPresent.add('memory');
      const totalPairs = safeNumber(round.totalPairs) ?? 0;
      const pairsFound = safeNumber(round.pairsFound);
      const correctAttempts = safeNumber(round.correctPairAttempts);
      const incorrectAttempts = safeNumber(round.incorrectPairAttempts);
      const aids = safeNumber(round.aidsUsed) ?? 0;
      const activeMs = safeNumber(round.activeTimeMs);

      if (
        correctAttempts !== null &&
        incorrectAttempts !== null &&
        correctAttempts + incorrectAttempts > 0
      ) {
        memoryAccuracy.push(
          correctAttempts / (correctAttempts + incorrectAttempts),
        );
      }
      if (totalPairs > 0) {
        if (pairsFound !== null) {
          memoryPairsRatio.push(
            Math.min(1, Math.max(0, pairsFound / totalPairs)),
          );
        }
        if (incorrectAttempts !== null) {
          memoryIncorrectPerPair.push(incorrectAttempts / totalPairs);
        }
        memoryAidsPerPair.push(aids / totalPairs);

        if (activeMs !== null) {
          memoryTimePerPair.push(
            (activeMs / 1000 / totalPairs) / difficultyFactor,
          );
          if (correctAttempts !== null && incorrectAttempts !== null) {
            const goodCount = Math.max(0, correctAttempts);
            const badCount = Math.max(0, incorrectAttempts);
            const attempts = goodCount + badCount;
            if (attempts > 0) {
              const activeSeconds = activeMs / 1000;
              memoryGoodTime.push(
                (activeSeconds * goodCount / attempts / totalPairs) /
                  difficultyFactor,
              );
              memoryBadTime.push(
                (activeSeconds * badCount / attempts / totalPairs) /
                  difficultyFactor,
              );
            }
          }
        }

        const previewMs = safeNumber(round.previewDurationMs);
        if (previewMs !== null) {
          memoryPreviewPerPair.push(previewMs / 1000 / totalPairs);
        }
      }
    } else if (scene === 'pigeons') {
      scenesPresent.add('pigeons');
      const actual = safeNumber(round.actualPigeonCount);
      const user = safeNumber(round.userPigeonCount);
      if (actual !== null) pigeonsActualCount.push(actual);

      const displayMs = safeNumber(round.displayDurationMs);
      if (displayMs !== null) pigeonsDisplayTime.push(displayMs / 1000);
      const retentionMs = safeNumber(round.retentionDelayMs);
      if (retentionMs !== null) {
        pigeonsRetentionDelay.push(retentionMs / 1000);
      }

      if (typeof round.movementLevel === 'string') {
        const movementLevel =
          MOVEMENT_LEVELS[round.movementLevel.toLowerCase().trim()];
        if (movementLevel !== undefined) pigeonsMovement.push(movementLevel);
      }

      let responseMs = safeNumber(round.responseTimeMs);
      if (responseMs === null) {
        const enabledAt = Date.parse(String(round.answerEnabledAt || ''));
        const submittedAt = Date.parse(String(round.answerSubmittedAt || ''));
        if (
          Number.isFinite(enabledAt) &&
          Number.isFinite(submittedAt) &&
          submittedAt >= enabledAt
        ) {
          responseMs = submittedAt - enabledAt;
        }
      }

      if (user === null) {
        pigeonsNoResponse.push(1);
      } else {
        pigeonsNoResponse.push(0);
        let isExact: boolean | null = null;
        if (actual !== null) {
          isExact = Math.round(user) === Math.round(actual);
          pigeonsExactAccuracy.push(isExact ? 1 : 0);
          pigeonsAbsoluteError.push(Math.abs(user - actual));
        }
        if (responseMs !== null) {
          const responseSeconds = responseMs / 1000 / difficultyFactor;
          pigeonsResponseTime.push(responseSeconds);
          if (isExact === true) pigeonsGoodResponseTime.push(responseSeconds);
          else if (isExact === false) pigeonsBadResponseTime.push(responseSeconds);
        }
      }
    }
  }

  const features: Record<string, number | null> = {
    completion_rate: rounds.length ? completedCount / rounds.length : 0,
    abandonment_rate: rounds.length ? abandonedCount / rounds.length : 0,
    mean_difficulty: mean(difficulties),
    distraction_ratio: distractionsFlags.length ? mean(distractionsFlags) : 0,
    distraction_count_per_round: mean(distractionCounts),
    distraction_duration_s_per_round: mean(distractionDurations),
    pause_time_s_per_round: mean(pauseDurations),
    mean_distraction_intensity: mean(distractionIntensities),
    puzzle_completion_ratio: mean(puzzleCompletion),
    puzzle_error_rate: mean(puzzleErrors),
    puzzle_time_per_piece_s: mean(puzzleTimePerPiece),
    puzzle_aids_per_piece: mean(puzzleAidsPerPiece),
    puzzle_completed_flag: puzzleCompleted.length
      ? puzzleCompleted.some((value) => value > 0.5)
        ? 1
        : 0
      : null,
    puzzle_good_time_s_per_piece: mean(puzzleGoodTime),
    puzzle_bad_time_s_per_piece: mean(puzzleBadTime),
    puzzle_rotation_enabled_rate: mean(puzzleRotation),
    memory_accuracy: mean(memoryAccuracy),
    memory_pairs_ratio: mean(memoryPairsRatio),
    memory_incorrect_per_pair: mean(memoryIncorrectPerPair),
    memory_time_per_pair_s: mean(memoryTimePerPair),
    memory_aids_per_pair: mean(memoryAidsPerPair),
    memory_good_time_s_per_pair: mean(memoryGoodTime),
    memory_bad_time_s_per_pair: mean(memoryBadTime),
    memory_preview_s_per_pair: mean(memoryPreviewPerPair),
    pigeons_exact_accuracy: mean(pigeonsExactAccuracy),
    pigeons_mean_abs_error: mean(pigeonsAbsoluteError),
    pigeons_response_time_s: mean(pigeonsResponseTime),
    pigeons_no_response_rate: mean(pigeonsNoResponse),
    pigeons_mean_actual_count: mean(pigeonsActualCount),
    pigeons_display_time_s: mean(pigeonsDisplayTime),
    pigeons_retention_delay_s: mean(pigeonsRetentionDelay),
    pigeons_movement_level: mean(pigeonsMovement),
    pigeons_good_response_time_s: mean(pigeonsGoodResponseTime),
    pigeons_bad_response_time_s: mean(pigeonsBadResponseTime),
  };

  return {
    features,
    meta: {
      total_rounds: rounds.length,
      completed_rounds: completedCount,
      scenes_present: Array.from(scenesPresent).sort(),
      scene_coverage: scenesPresent.size / 3,
    },
  };
}

export function predictCognitivePerformance(
  scenes: CognitiveScene[],
  legacyRounds: CognitiveRound[] = [],
): CognitivePrediction | null {
  const rounds = collectNormalizedRounds(scenes, legacyRounds);
  if (rounds.length === 0) return null;

  const extracted = extractFeatures(rounds);
  const scaled = frozenModel.featureNames.map((name, index) => {
    const raw = extracted.features[name] ?? null;
    const value = raw === null ? frozenModel.imputerMedians[index] : raw;
    const scale = frozenModel.scalerScales[index] || 1;
    return (value - frozenModel.scalerMeans[index]) / scale;
  });

  const logits = frozenModel.intercepts.map((bias, classIndex) =>
    frozenModel.coefficients[classIndex].reduce(
      (total, weight, featureIndex) =>
        total + weight * scaled[featureIndex],
      bias,
    ),
  );
  const maxLogit = Math.max(...logits);
  const expLogits = logits.map((value) => Math.exp(value - maxLogit));
  const probabilityTotal = expLogits.reduce((total, value) => total + value, 0);
  const probabilities = expLogits.map((value) => value / probabilityTotal);
  const riskClass = probabilities.reduce(
    (bestIndex, probability, index) =>
      probability > probabilities[bestIndex] ? index : bestIndex,
    0,
  );
  const classInfo = frozenModel.classes[riskClass];
  const [expected, mild, significant] = probabilities;

  return {
    modelVersion: frozenModel.modelVersion,
    riskClass,
    riskKey: classInfo.key,
    riskLabel: classInfo.label,
    category:
      riskClass === 0 ? 'positive' : riskClass === 1 ? 'neutral' : 'negative',
    estimatedScore0to100: roundTo(expected * 100 + mild * 50, 1),
    probabilities: {
      expected: roundTo(expected, 4),
      mild: roundTo(mild, 4),
      significant: roundTo(significant, 4),
    },
    dataCompleteness: extracted.meta,
    features: Object.fromEntries(
      frozenModel.featureNames.map((name) => {
        const raw = extracted.features[name] ?? null;
        return [name, raw === null ? null : roundTo(raw, 4)];
      }),
    ),
  };
}

export function estimateRoundBreakdown(
  sceneId: string,
  round: CognitiveRound,
): RoundBreakdown {
  const normalized = unwrapRound(round, sceneId);

  if (sceneId === 'puzzle') {
    const correct = safeNumber(normalized.correctPlacements);
    const incorrect =
      safeNumber(normalized.incorrectPlacements) ??
      safeNumber(normalized.incorrectMoves);
    const activeMs = safeNumber(normalized.activeTimeMs);
    return {
      goodLabel: 'Colocaciones correctas',
      badLabel: 'Colocaciones incorrectas',
      goodHits: correct,
      badHits: incorrect,
      goodTimeSeconds:
        activeMs !== null && correct !== null && incorrect !== null
          ? (activeMs / 1000) * (Math.max(0, correct) /
              Math.max(1, Math.max(0, correct) + Math.max(0, incorrect)))
          : null,
      badTimeSeconds:
        activeMs !== null && correct !== null && incorrect !== null
          ? (activeMs / 1000) * (Math.max(0, incorrect) /
              Math.max(1, Math.max(0, correct) + Math.max(0, incorrect)))
          : null,
    };
  }

  if (sceneId === 'memory') {
    const correct = safeNumber(normalized.correctPairAttempts);
    const incorrect = safeNumber(normalized.incorrectPairAttempts);
    const activeMs = safeNumber(normalized.activeTimeMs);
    return {
      goodLabel: 'Emparejamientos correctos',
      badLabel: 'Intentos incorrectos',
      goodHits: correct,
      badHits: incorrect,
      goodTimeSeconds:
        activeMs !== null && correct !== null && incorrect !== null
          ? (activeMs / 1000) * (Math.max(0, correct) /
              Math.max(1, Math.max(0, correct) + Math.max(0, incorrect)))
          : null,
      badTimeSeconds:
        activeMs !== null && correct !== null && incorrect !== null
          ? (activeMs / 1000) * (Math.max(0, incorrect) /
              Math.max(1, Math.max(0, correct) + Math.max(0, incorrect)))
          : null,
    };
  }

  const actual = safeNumber(normalized.actualPigeonCount);
  const user = safeNumber(normalized.userPigeonCount);
  let responseMs = safeNumber(normalized.responseTimeMs);
  if (responseMs === null) {
    const enabledAt = Date.parse(String(normalized.answerEnabledAt || ''));
    const submittedAt = Date.parse(String(normalized.answerSubmittedAt || ''));
    if (
      Number.isFinite(enabledAt) &&
      Number.isFinite(submittedAt) &&
      submittedAt >= enabledAt
    ) {
      responseMs = submittedAt - enabledAt;
    }
  }
  const hasResponse = actual !== null && user !== null;
  const isExact = hasResponse && Math.round(actual) === Math.round(user);

  return {
    goodLabel: 'Respuestas exactas',
    badLabel: 'Respuestas inexactas',
    goodHits: hasResponse ? (isExact ? 1 : 0) : 0,
    badHits: hasResponse ? (isExact ? 0 : 1) : 0,
    goodTimeSeconds:
      isExact && responseMs !== null ? responseMs / 1000 : null,
    badTimeSeconds:
      hasResponse && !isExact && responseMs !== null
        ? responseMs / 1000
        : null,
  };
}

/**
 * Generates a short Spanish diagnostic summary from the ML cognitive prediction
 * and per-scene scores for display above the session levels.
 */
export function buildMlDiagnostic(
  prediction: CognitivePrediction | null,
  scenes: Array<{ name: string; cognitiveScore: CognitivePrediction | null }>,
): string | null {
  if (!prediction) return null;

  const { total_rounds: totalRounds, completed_rounds: completedRounds } =
    prediction.dataCompleteness;
  const completionPct =
    totalRounds > 0 ? Math.round((completedRounds / totalRounds) * 100) : 0;

  let profileText: string;
  if (prediction.riskClass === 0) {
    profileText = `El modelo ML estima un desempeño en rango esperado (${prediction.estimatedScore0to100}/100, ${prediction.riskLabel.toLowerCase()})`;
  } else if (prediction.riskClass === 1) {
    profileText = `El modelo ML detecta señales leves de dificultad (${prediction.estimatedScore0to100}/100, ${prediction.riskLabel.toLowerCase()})`;
  } else {
    profileText = `El modelo ML sugiere dificultad significativa en la sesión (${prediction.estimatedScore0to100}/100, ${prediction.riskLabel.toLowerCase()})`;
  }

  const scoredScenes = scenes
    .filter(
      (scene): scene is { name: string; cognitiveScore: CognitivePrediction } =>
        scene.cognitiveScore !== null,
    )
    .sort(
      (a, b) =>
        b.cognitiveScore.estimatedScore0to100 -
        a.cognitiveScore.estimatedScore0to100,
    );

  let sceneDetail = '';
  if (scoredScenes.length >= 2) {
    const best = scoredScenes[0];
    const lowest = scoredScenes[scoredScenes.length - 1];
    sceneDetail = ` Mayor rendimiento en ${best.name} (${best.cognitiveScore.estimatedScore0to100}/100) y menor en ${lowest.name} (${lowest.cognitiveScore.estimatedScore0to100}/100).`;
  } else if (scoredScenes.length === 1) {
    const only = scoredScenes[0];
    sceneDetail = ` Escena evaluada: ${only.name} (${only.cognitiveScore.estimatedScore0to100}/100).`;
  }

  return `${profileText}, con ${completedRounds} de ${totalRounds} rondas completadas (${completionPct}%).${sceneDetail} Orientación generada por ML; no constituye diagnóstico clínico.`;
}
