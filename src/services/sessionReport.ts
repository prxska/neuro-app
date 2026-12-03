import { Alert, Platform } from 'react-native';
import { Directory, File } from 'expo-file-system';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';

import type {
  SessionData,
  SessionDifficulty,
  SessionScene,
} from '../hooks/useSessions';

const SCORE_STATES = {
  positive: { label: 'Positivo', color: '#13845B' },
  neutral: { label: 'Neutro', color: '#A16C00' },
  negative: { label: 'Negativo', color: '#C33852' },
} as const;

const PROBABILITY_LABELS = [
  { key: 'expected', label: 'Rendimiento esperado', color: '#21A67A' },
  { key: 'mild', label: 'Indicadores leves', color: '#E5A62D' },
  { key: 'significant', label: 'Indicadores significativos', color: '#D85068' },
] as const;

const SCENE_METRICS: Record<string, { key: string; label: string }[]> = {
  puzzle: [
    { key: 'puzzle_completion_ratio', label: 'Piezas completadas' },
    { key: 'puzzle_error_rate', label: 'Errores por pieza' },
    { key: 'puzzle_good_time_s_per_piece', label: 'Tiempo estimado por acierto' },
    { key: 'puzzle_bad_time_s_per_piece', label: 'Tiempo estimado por error' },
  ],
  memory: [
    { key: 'memory_accuracy', label: 'Precisión de emparejamiento' },
    { key: 'memory_pairs_ratio', label: 'Parejas encontradas' },
    { key: 'memory_good_time_s_per_pair', label: 'Tiempo estimado por acierto' },
    { key: 'memory_bad_time_s_per_pair', label: 'Tiempo estimado por error' },
  ],
  pigeons: [
    { key: 'pigeons_exact_accuracy', label: 'Conteos exactos' },
    { key: 'pigeons_mean_abs_error', label: 'Error medio de conteo' },
    { key: 'pigeons_good_response_time_s', label: 'Tiempo en respuestas exactas' },
    { key: 'pigeons_bad_response_time_s', label: 'Tiempo en respuestas inexactas' },
  ],
};

const OVERVIEW_METRICS = [
  { key: 'completion_rate', label: 'Rondas completadas', format: 'percent' },
  { key: 'abandonment_rate', label: 'Rondas interrumpidas', format: 'percent' },
  { key: 'mean_difficulty', label: 'Dificultad media', format: 'number' },
  {
    key: 'distraction_count_per_round',
    label: 'Distracciones por ronda',
    format: 'number',
  },
] as const;

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatNumber(value: number, maximumFractionDigits = 1): string {
  return value.toLocaleString('es-CL', { maximumFractionDigits });
}

function formatPercent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function formatDate(value?: string): string {
  if (!value) return 'Fecha no disponible';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Fecha no disponible';
  return date.toLocaleString('es-CL', {
    dateStyle: 'long',
    timeStyle: 'short',
  });
}

function displayScore(value: number | null | undefined): string {
  return value === null || value === undefined
    ? 'Sin datos'
    : `${formatNumber(value, 1)} / 100`;
}

function formatFeatureValue(key: string, value: number | null): string {
  if (value === null) return 'Sin datos';
  if (
    key.endsWith('_ratio') ||
    key.endsWith('_rate') ||
    key.endsWith('_accuracy')
  ) {
    return formatPercent(value);
  }
  if (key.endsWith('_s_per_piece') || key.endsWith('_s_per_pair')) {
    return `${formatNumber(value, 2)} s`;
  }
  return formatNumber(value, 2);
}

function summaryText(session: SessionData): string {
  const prediction = session.cognitiveScore;
  if (!prediction) {
    return 'No hay rondas suficientes para calcular una estimación con el modelo.';
  }

  const state = SCORE_STATES[prediction.category].label.toLowerCase();
  const scenes = prediction.dataCompleteness.scenes_present.length;
  const rounds = prediction.dataCompleteness.total_rounds;
  return `El modelo congelado ${prediction.modelVersion} clasificó esta sesión como “${state}”, con un puntaje demostrativo de ${displayScore(prediction.estimatedScore0to100)}. El cálculo consideró ${rounds} ronda(s) y encontró datos de ${scenes} de 3 escenas cognitivas.`;
}

function probabilityChart(session: SessionData): string {
  const probabilities = session.cognitiveScore?.probabilities;
  if (!probabilities) {
    return '<p class="muted">No hay probabilidades disponibles para esta sesión.</p>';
  }

  return PROBABILITY_LABELS.map(({ key, label, color }) => {
    const probability = probabilities[key];
    return `
      <div class="probability-row">
        <div class="chart-label"><span>${label}</span><strong>${formatPercent(probability)}</strong></div>
        <div class="track"><span style="width:${Math.min(100, Math.max(0, probability * 100))}%;background:${color}"></span></div>
      </div>
    `;
  }).join('');
}

function sceneChart(scenes: SessionScene[]): string {
  const scoredScenes = scenes.filter((scene) => scene.cognitiveScore);
  if (scoredScenes.length === 0) {
    return '<p class="muted">No hay escenas con datos suficientes para comparar.</p>';
  }

  return `
    <div class="scene-chart">
      ${scoredScenes
        .map((scene) => {
          const score = scene.cognitiveScore?.estimatedScore0to100 ?? 0;
          const color = SCORE_STATES[scene.cognitiveScore!.category].color;
          return `
            <div class="scene-column">
              <strong>${formatNumber(score, 0)}</strong>
              <div class="scene-bar-track">
                <span style="height:${Math.max(4, Math.min(100, score))}%;background:${color}"></span>
              </div>
              <span class="scene-label">${escapeHtml(scene.name)}</span>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function overviewMetrics(session: SessionData): string {
  const features = session.cognitiveScore?.features;
  if (!features) {
    return '<tr><td colspan="2" class="muted">No hay métricas calculadas.</td></tr>';
  }

  return OVERVIEW_METRICS.map(({ key, label, format }) => {
    const value = features[key];
    const formatted =
      value === null
        ? 'Sin datos'
        : format === 'percent'
          ? formatPercent(value)
          : formatNumber(value, 2);
    return `<tr><td>${label}</td><td class="table-value">${formatted}</td></tr>`;
  }).join('');
}

function sceneDetails(scenes: SessionScene[]): string {
  if (scenes.length === 0) {
    return '<p class="muted">No se registraron escenas en esta sesión.</p>';
  }

  return scenes
    .map((scene) => {
      const prediction = scene.cognitiveScore;
      const state = prediction
        ? SCORE_STATES[prediction.category]
        : null;
      const difficulties = scene.difficulties.length
        ? scene.difficulties
            .map((difficulty: SessionDifficulty) => {
              const difficultyState = difficulty.cognitiveScore
                ? SCORE_STATES[difficulty.cognitiveScore.category]
                : null;
              return `
                <tr>
                  <td>${escapeHtml(difficulty.label)}</td>
                  <td>${difficulty.rounds.length}</td>
                  <td>${displayScore(difficulty.cognitiveScore?.estimatedScore0to100)}</td>
                  <td>${difficultyState ? `<span class="status" style="color:${difficultyState.color}">${difficultyState.label}</span>` : 'Sin datos'}</td>
                </tr>
              `;
            })
            .join('')
        : '<tr><td colspan="4" class="muted">No hay niveles registrados.</td></tr>';

      const sceneMetrics = (SCENE_METRICS[scene.id] ?? [])
        .map(({ key, label }) => {
          const value = prediction?.features[key] ?? null;
          return `<div class="metric-pill"><span>${label}</span><strong>${formatFeatureValue(key, value)}</strong></div>`;
        })
        .join('');

      return `
        <article class="scene-detail">
          <div class="scene-detail-heading">
            <div><h3>${escapeHtml(scene.name)}</h3><span class="muted">${scene.difficulties.reduce((total, difficulty) => total + difficulty.rounds.length, 0)} ronda(s)</span></div>
            <div class="scene-result"><strong>${displayScore(prediction?.estimatedScore0to100)}</strong><span style="color:${state?.color ?? '#64748B'}">${state?.label ?? 'Sin datos'}</span></div>
          </div>
          ${sceneMetrics ? `<div class="metric-grid">${sceneMetrics}</div>` : ''}
          <table class="data-table">
            <thead><tr><th>Nivel</th><th>Rondas</th><th>Puntaje</th><th>Clasificación</th></tr></thead>
            <tbody>${difficulties}</tbody>
          </table>
        </article>
      `;
    })
    .join('');
}

export function createSessionReportHtml(session: SessionData): string {
  const prediction = session.cognitiveScore;
  const state = prediction ? SCORE_STATES[prediction.category] : null;
  const totalRounds =
    prediction?.dataCompleteness.total_rounds ??
    session.scenes.reduce(
      (total, scene) =>
        total +
        scene.difficulties.reduce(
          (difficultyTotal, difficulty) =>
            difficultyTotal + difficulty.rounds.length,
          0,
        ),
      0,
    );
  const sessionShortId =
    session.session_id_short || session.session_id.slice(0, 8);

  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Informe NeuroFlex - ${escapeHtml(sessionShortId)}</title>
  <style>
    @page { size: A4; margin: 15mm 14mm 17mm; }
    * { box-sizing: border-box; }
    body { margin: 0; color: #17243A; background: #fff; font-family: Inter, "Segoe UI", Arial, sans-serif; font-size: 10px; line-height: 1.5; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .report { max-width: 760px; margin: 0 auto; }
    .hero { position: relative; overflow: hidden; padding: 28px 30px 25px; border-radius: 18px; color: #fff; background: linear-gradient(125deg,#092B53,#0B5681 58%,#137D91); }
    .hero:after { content: ""; position: absolute; width: 210px; height: 210px; right: -75px; top: -105px; border: 1px solid rgba(255,255,255,.18); border-radius: 50%; box-shadow: 0 0 0 22px rgba(255,255,255,.04),0 0 0 48px rgba(255,255,255,.035); }
    .brand { display:flex; justify-content:space-between; align-items:center; position:relative; z-index:1; color:#BFE8FF; font-size:9px; font-weight:800; letter-spacing:1.6px; text-transform:uppercase; }
    .brand-mark { padding:5px 9px; border:1px solid rgba(255,255,255,.24); border-radius:999px; letter-spacing:.5px; }
    h1 { margin:22px 0 4px; position:relative; z-index:1; font-size:26px; line-height:1.15; letter-spacing:-.7px; }
    .hero-subtitle { margin:0; color:#D6EAF7; font-size:11px; position:relative; z-index:1; }
    .identity { display:flex; flex-wrap:wrap; gap:7px 20px; margin-top:17px; padding-top:13px; border-top:1px solid rgba(255,255,255,.2); color:#E1F1FA; position:relative; z-index:1; }
    .identity span { font-size:9px; overflow-wrap:anywhere; }
    .identity b { color:#9EDCF7; font-weight:700; }
    .score-panel { display:flex; justify-content:space-between; align-items:center; gap:18px; padding:17px 19px; margin:13px 0 20px; border:1px solid #DDE8F0; border-radius:15px; background:#F5F9FC; page-break-inside:avoid; }
    .eyebrow { color:#638096; font-size:8px; font-weight:800; letter-spacing:1px; text-transform:uppercase; }
    .score { margin-top:3px; color:#0D5876; font-size:27px; font-weight:800; letter-spacing:-1px; }
    .classification { padding:7px 11px; border-radius:999px; background:${state ? `${state.color}18` : '#E8EDF2'}; color:${state?.color ?? '#526174'}; font-size:9px; font-weight:900; letter-spacing:.5px; text-transform:uppercase; white-space:nowrap; }
    .score-caption { margin-top:2px; color:#65778A; font-size:9px; }
    .kpis { display:grid; grid-template-columns:repeat(3,1fr); gap:9px; margin-bottom:21px; }
    .kpi { padding:11px 12px; border:1px solid #E1EAF1; border-radius:12px; background:#fff; page-break-inside:avoid; }
    .kpi strong { display:block; color:#183B58; font-size:15px; }
    .kpi span { color:#6B7E90; font-size:8px; }
    section { margin-top:21px; }
    .section-heading { display:flex; justify-content:space-between; align-items:flex-end; gap:10px; padding-bottom:7px; border-bottom:1px solid #DCE6ED; }
    h2 { margin:0; color:#143B5A; font-size:14px; letter-spacing:-.2px; }
    .section-kicker { color:#7A8C9B; font-size:8px; }
    .summary { margin:10px 0 0; color:#40566A; font-size:10px; line-height:1.7; }
    .chart-card { padding:12px 14px; margin-top:10px; border:1px solid #E2EAF0; border-radius:12px; background:#FCFDFE; page-break-inside:avoid; }
    .chart-title { margin:0 0 10px; color:#344F65; font-size:9px; font-weight:800; }
    .probability-row + .probability-row { margin-top:9px; }
    .chart-label { display:flex; justify-content:space-between; gap:12px; margin-bottom:4px; color:#52697B; font-size:8px; }
    .chart-label strong { color:#253D53; }
    .track { height:7px; overflow:hidden; border-radius:9px; background:#E8EEF3; }
    .track span { display:block; height:100%; border-radius:inherit; }
    .scene-chart { display:flex; align-items:flex-end; justify-content:space-around; gap:18px; height:145px; padding:12px 20px 0; border-bottom:1px solid #C9D7E1; }
    .scene-column { display:flex; flex:1; flex-direction:column; align-items:center; justify-content:flex-end; gap:5px; height:100%; color:#3F566A; font-size:8px; }
    .scene-column strong { font-size:10px; }
    .scene-bar-track { display:flex; align-items:flex-end; justify-content:center; width:42px; height:94px; overflow:hidden; border-radius:8px 8px 3px 3px; background:#EEF3F6; }
    .scene-bar-track span { display:block; width:100%; min-height:4px; border-radius:8px 8px 2px 2px; }
    .scene-label { max-width:100px; text-align:center; }
    .data-table { width:100%; border-collapse:collapse; margin-top:8px; font-size:8px; }
    .data-table th { padding:6px 7px; color:#6C8090; background:#F2F6F9; text-align:left; font-size:7px; font-weight:800; text-transform:uppercase; letter-spacing:.35px; }
    .data-table td { padding:7px; color:#40566A; border-bottom:1px solid #E8EEF2; vertical-align:top; }
    .data-table tr { page-break-inside:avoid; }
    .table-value { color:#1C526D !important; font-weight:800; text-align:right; }
    .scene-detail { padding:12px 13px; margin-top:10px; border:1px solid #E1EAF0; border-radius:13px; page-break-inside:avoid; }
    .scene-detail-heading { display:flex; justify-content:space-between; align-items:center; gap:10px; }
    h3 { margin:0; color:#173F5C; font-size:11px; }
    .scene-result { display:flex; flex-direction:column; align-items:flex-end; color:#40566A; font-size:8px; }
    .scene-result strong { color:#153E5A; font-size:11px; }
    .status { font-weight:800; }
    .metric-grid { display:grid; grid-template-columns:repeat(2,1fr); gap:6px; margin-top:9px; }
    .metric-pill { display:flex; justify-content:space-between; gap:7px; padding:6px 8px; border-radius:7px; background:#F3F7FA; color:#63798A; font-size:7px; }
    .metric-pill strong { color:#244B66; text-align:right; }
    .muted { color:#8292A0; font-size:8px; }
    .note { padding:11px 13px; margin-top:15px; border-left:3px solid #1B8AA1; border-radius:0 9px 9px 0; background:#EFF8FA; color:#486576; font-size:8px; line-height:1.6; }
    .footer { display:flex; justify-content:space-between; gap:12px; padding-top:10px; margin-top:18px; border-top:1px solid #E0E8EE; color:#8594A0; font-size:7px; }
    @media print { body { background:#fff; } .report { max-width:none; } .hero, .score-panel, .chart-card, .scene-detail { break-inside:avoid; } }
    @media screen { body { padding:24px; background:#EDF2F6; } .report { padding:22px; background:white; box-shadow:0 12px 40px rgba(18,45,68,.12); } }
  </style>
</head>
<body>
  <main class="report">
    <header class="hero">
      <div class="brand"><span>NeuroFlex · Informe de sesión</span><span class="brand-mark">Análisis ML</span></div>
      <h1>Resumen de rendimiento cognitivo</h1>
      <p class="hero-subtitle">Análisis generado a partir de las métricas registradas durante la experiencia VR.</p>
      <div class="identity">
        <span><b>ID corto</b> ${escapeHtml(sessionShortId)}</span>
        <span><b>ID completo</b> ${escapeHtml(session.session_id)}</span>
        <span><b>Participante</b> ${escapeHtml(session.participante_id)}</span>
        <span><b>Fecha</b> ${escapeHtml(formatDate(session.timestamp))}</span>
      </div>
    </header>

    <div class="score-panel">
      <div>
        <div class="eyebrow">Puntaje demostrativo de la sesión</div>
        <div class="score">${prediction ? displayScore(prediction.estimatedScore0to100) : 'Sin datos'}</div>
        <div class="score-caption">Modelo congelado ${escapeHtml(prediction?.modelVersion ?? '1.1.0-frozen')}</div>
      </div>
      <div class="classification">${state?.label ?? 'Sin clasificación'}</div>
    </div>

    <div class="kpis">
      <div class="kpi"><strong>${totalRounds}</strong><span>Rondas analizadas</span></div>
      <div class="kpi"><strong>${session.scenes.length}</strong><span>Escenas registradas</span></div>
      <div class="kpi"><strong>${formatNumber(session.duracion_seg, 0)} s</strong><span>Duración de la sesión</span></div>
    </div>

    <section>
      <div class="section-heading"><h2>Resumen del modelo</h2><span class="section-kicker">Interpretación automatizada</span></div>
      <p class="summary">${escapeHtml(summaryText(session))}</p>
      <div class="chart-card">
        <p class="chart-title">Distribución de probabilidades por categoría</p>
        ${probabilityChart(session)}
      </div>
    </section>

    <section>
      <div class="section-heading"><h2>Comparación por escena</h2><span class="section-kicker">Escala estimada de 0 a 100</span></div>
      <div class="chart-card">
        <p class="chart-title">Puntaje estimado de cada escena disponible</p>
        ${sceneChart(session.scenes)}
      </div>
    </section>

    <section>
      <div class="section-heading"><h2>Indicadores de la sesión</h2><span class="section-kicker">Características incluidas en el modelo</span></div>
      <table class="data-table">
        <thead><tr><th>Indicador</th><th style="text-align:right">Resultado</th></tr></thead>
        <tbody>${overviewMetrics(session)}</tbody>
      </table>
    </section>

    <section>
      <div class="section-heading"><h2>Detalle por escena y nivel</h2><span class="section-kicker">Puntaje, rondas y métricas</span></div>
      ${sceneDetails(session.scenes)}
    </section>

    <aside class="note"><strong>Alcance del informe:</strong> este modelo fue entrenado con datos simulados y se presenta solo para demostración. Las probabilidades y puntajes son estimaciones, no constituyen una evaluación clínica ni un diagnóstico. Los tiempos de aciertos y errores en Biblioteca y Memoria se estiman distribuyendo el tiempo activo según los conteos; no son cronometrajes por acción.</aside>
    <footer class="footer"><span>NeuroFlex · Informe generado ${escapeHtml(new Date().toLocaleString('es-CL'))}</span><span>Documento individual de sesión</span></footer>
  </main>
</body>
</html>`;
}

function createFileName(session: SessionData): string {
  const safeId = (session.session_id_short || session.session_id.slice(0, 8))
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 32);
  return `neuroflex-informe-${safeId}.pdf`;
}

export async function downloadSessionReport(
  session: SessionData,
): Promise<void> {
  const html = createSessionReportHtml(session);

  if (Platform.OS === 'web') {
    const reportWindow = window.open('', '_blank');
    if (!reportWindow) {
      throw new Error(
        'El navegador bloqueó la ventana del informe. Permite ventanas emergentes e inténtalo otra vez.',
      );
    }

    reportWindow.addEventListener(
      'load',
      () => {
        reportWindow.focus();
        reportWindow.print();
      },
      { once: true },
    );
    reportWindow.document.open();
    reportWindow.document.write(html);
    reportWindow.document.close();
    return;
  }

  const file = await Print.printToFileAsync({ html });
  const fileName = createFileName(session);

  if (Platform.OS === 'android') {
    let directory: Directory;
    try {
      directory = await Directory.pickDirectoryAsync();
    } catch (error) {
      if (error instanceof Error && /cancel/i.test(error.message)) {
        return;
      }
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(file.uri, {
          mimeType: 'application/pdf',
          UTI: '.pdf',
          dialogTitle: fileName,
        });
        return;
      }
      throw error;
    }

    const destinationFile = directory.createFile(fileName, 'application/pdf');
    await new File(file.uri).copy(destinationFile);

    Alert.alert(
      'PDF descargado',
      `Se guardó "${fileName}" en la carpeta seleccionada.`,
      [
        {
          text: 'Compartir',
          onPress: () => {
            void Sharing.shareAsync(file.uri, {
              mimeType: 'application/pdf',
              UTI: '.pdf',
              dialogTitle: fileName,
            });
          },
        },
        { text: 'Cerrar', style: 'cancel' },
      ],
    );
    return;
  }

  if (!(await Sharing.isAvailableAsync())) {
    await Print.printAsync({ html });
    return;
  }

  await Sharing.shareAsync(file.uri, {
    mimeType: 'application/pdf',
    UTI: '.pdf',
    dialogTitle: fileName,
  });
}
