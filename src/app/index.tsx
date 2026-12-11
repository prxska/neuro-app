import { Ionicons } from '@expo/vector-icons';

import AsyncStorage from '@react-native-async-storage/async-storage';

import { LinearGradient } from 'expo-linear-gradient';

import { router } from 'expo-router';

import { useEffect, useState } from 'react';

import {
  ActivityIndicator,

  Animated,

  Easing,

  Platform,

  RefreshControl,

  ScrollView,

  StatusBar,

  StyleSheet,

  Text,

  TextInput,

  TouchableOpacity,

  View
} from 'react-native';

import { SafeAreaView } from 'react-native-safe-area-context';

import { useSessions } from '../hooks/useSessions';
import type {
  SessionData,
  SessionDifficulty,
  SessionRound,
  SessionScene,
} from '../hooks/useSessions';
import {
  buildMlDiagnostic,
  estimateRoundBreakdown,
} from '../services/cognitiveModel';
import {
  findPreviousSession,
  generateSessionSummaries,
  type GeneratedSessionSummaries,
} from '../services/remoteAi';
import { downloadSessionReport } from '../services/sessionReport';
import { confirmPreSession, DASHBOARD_SESSION_KEY, finalizeSessionFromDashboard } from '../services/awsApi';



type UserRole = 'Admin Plataforma' | 'Admin Institución' | 'Especialista' | 'Auditor';

type TabType = 'Métricas' | 'Sesiones VR' | 'Costos y Nube';
type DataRecord = Record<string, unknown>;

const SCORE_STATES = {
  positive: { label: 'POSITIVO', color: '#86EFAC', background: 'rgba(34, 197, 94, 0.18)' },
  neutral: { label: 'NEUTRO', color: '#FDE68A', background: 'rgba(234, 179, 8, 0.18)' },
  negative: { label: 'NEGATIVO', color: '#FDA4AF', background: 'rgba(244, 63, 94, 0.18)' },
} as const;

const ROUND_STATUS: Record<string, string> = {
  completed: 'Completada', abandoned: 'Parcial', interrupted: 'Interrumpida',
};
const MOVEMENT_LEVELS: Record<string, string> = { low: 'Bajo', medium: 'Medio', high: 'Alto' };
const ROUND_METRICS: Record<string, { key: string; label: string }[]> = {
  puzzle: [
    { key: 'correctPlacements', label: 'Piezas colocadas' },
    { key: 'totalPieces', label: 'Piezas totales' },
    { key: 'incorrectPlacements', label: 'Movimientos incorrectos' },
    { key: 'activeTimeMs', label: 'Tiempo activo' },
    { key: 'aidsUsed', label: 'Ayudas utilizadas' },
    { key: 'rotationEnabled', label: 'Rotación habilitada' },
  ],
  memory: [
    { key: 'pairsFound', label: 'Parejas encontradas' },
    { key: 'incorrectPairAttempts', label: 'Intentos incorrectos' },
    { key: 'matchingAccuracyPercent', label: 'Precisión' },
    { key: 'activeTimeMs', label: 'Tiempo activo' },
    { key: 'aidsUsed', label: 'Ayudas utilizadas' },
    { key: 'previewDurationMs', label: 'Tiempo de vista previa' },
  ],
  pigeons: [
    { key: 'actualPigeonCount', label: 'Cantidad correcta' },
    { key: 'userPigeonCount', label: 'Respuesta' },
    { key: 'absoluteCountError', label: 'Diferencia' },
    { key: 'responseTimeMs', label: 'Tiempo de respuesta' },
    { key: 'displayDurationMs', label: 'Tiempo de exposición' },
    { key: 'retentionDelayMs', label: 'Tiempo de retención' },
    { key: 'movementLevel', label: 'Movimiento' },
  ],
};

function recordValue(value: unknown): DataRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as DataRecord)
    : {};
}

function getRoundValue(round: SessionRound, key: string): unknown {
  const value = round[key] ?? recordValue(round.metrics)[key];
  if (value != null) return value;
  if (key === 'pairsFound') return round.correctPairAttempts;
  if (key === 'incorrectPairAttempts') return round.incorrectAttempts;
  if (key === 'correctPlacements') return round.completedPieces;
  if (key === 'incorrectPlacements') return round.incorrectMoves;
  return undefined;
}

function displayMetric(value: unknown, key: string): string {
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (key.endsWith('Ms')) return `${value / 1000} s`;
    if (key.endsWith('Percent')) return `${value}%`;
    return String(value);
  }
  if (key === 'movementLevel' && typeof value === 'string') {
    return MOVEMENT_LEVELS[value] ?? value;
  }
  if (typeof value === 'string') return value;
  return 'No registrado';
}

function RoundMeasurements({ sceneId, round }: { sceneId: string; round: SessionRound }) {
  return (
    <View style={styles.roundMetrics}>
      {ROUND_METRICS[sceneId]?.map(({ key, label }) => {
        const value = getRoundValue(round, key);
        if (value == null) return null;
        const total = key === 'pairsFound' ? getRoundValue(round, 'totalPairs') : null;
        return (
          <Text key={key} style={styles.roundMetricText}>
            {label}: {displayMetric(value, key)}{total != null ? ` / ${total}` : ''}
          </Text>
        );
      })}
    </View>
  );
}

function LiveRounds({ session }: { session: SessionData }) {
  const [expanded, setExpanded] = useState(false);
  const attempts = session.scenes.flatMap((scene) =>
    scene.difficulties.flatMap((difficulty) =>
      difficulty.rounds.map((round, index) => ({ scene, difficulty, round, index })),
    ),
  );
  const time = (round: SessionRound) =>
    Date.parse(String(round.endedAt ?? round.timestamp ?? round.startedAt)) || 0;
  attempts.sort((a, b) => time(b.round) - time(a.round));
  if (!attempts.length) {
    return <Text style={styles.sessionSubText}>Esperando el resultado de la primera ronda.</Text>;
  }
  return (
    <View>
      <Text style={styles.sessionSubText}>Dificultades superadas: {session.completedLevels ?? 0}/9</Text>
      {(expanded ? attempts : attempts.slice(0, 1)).map(({ scene, difficulty, round, index }) => (
        <View key={round.id} style={styles.roundMetricCard}>
          <Text style={styles.roundTitle}>
            {scene.name} · {difficulty.label} · Intento {index + 1}
          </Text>
          {round.status !== 'completed' && (
            <Text style={styles.roundStatus}>Resultado parcial</Text>
          )}
          <RoundMeasurements sceneId={scene.id} round={round} />
        </View>
      ))}
      {attempts.length > 1 && (
        <TouchableOpacity accessibilityRole="button" onPress={() => setExpanded(!expanded)}>
          <Text style={styles.liveRoundsToggle}>
            {expanded ? 'Ver solo la última ronda' : `Ver las ${attempts.length} rondas`}
          </Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

function formatProbability(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function sceneIcon(sceneId: string): string {
  if (sceneId === 'puzzle') return '🧩';
  if (sceneId === 'memory') return '🃏';
  if (sceneId === 'pigeons') return '🕊️';
  return '🎮';
}

function closureReasonLabel(reason?: string): string {
  if (reason === 'surrendered') return 'Retiro del participante';
  if (reason === 'completed') return 'Sesión completada';
  if (reason === 'dashboard') return 'Cierre manual del especialista';
  if (reason === 'interrupted') return 'Sesión interrumpida';
  return reason || 'Sin motivo registrado';
}

function endedByLabel(endedBy?: string): string {
  if (endedBy === 'unity') return 'Visor Unity';
  if (endedBy === 'dashboard') return 'Dashboard del especialista';
  return endedBy || 'No registrado';
}

function closureNoteLabel(note?: string): string {
  if (note === 'malestar_dolor') return 'Malestar o dolor';
  if (note === 'cansancio') return 'Cansancio';
  if (note === 'decision_participante') return 'Decisión del participante';
  if (note === 'problema_tecnico') return 'Problema técnico';
  if (note?.startsWith('Cierre desde dashboard')) return note;
  return note || '';
}

function metricsSyncLabel(session: SessionData): string {
  const pending = session.pendingMetrics ?? 0;
  if (pending > 0) return `Métricas pendientes de sincronizar: ${pending}`;
  if (session.metricsSyncState === 'awaiting_vr') {
    return 'Pendiente de confirmación del visor';
  }
  if (session.metricsSyncState === 'synced') return 'Métricas sincronizadas';
  return 'Sin métricas pendientes';
}



interface TabItem {

  key: TabType;

  label: string;

  iconActive: keyof typeof Ionicons.glyphMap;

  iconInactive: keyof typeof Ionicons.glyphMap;

}



const parseSceneSummaries = (raw: unknown): DataRecord[] => {
  if (Array.isArray(raw)) return raw.map(recordValue);



  if (typeof raw === 'string') {

    try {

      const parsed = JSON.parse(raw);

      return Array.isArray(parsed) ? parsed.map(recordValue) : [];

    } catch {

      return [];

    }

  }



  return [];

};



const getSummaryText = (escena: DataRecord) =>

  typeof escena?.resumen_ia === 'string' ? escena.resumen_ia.trim() : '';



const isSummaryReady = (summary: string) => {

  if (!summary) return false;



  const normalized = summary.toLowerCase();

  if (normalized.includes('pendiente de procesamiento')) return false;

  if (normalized.startsWith('error al generar')) return false;



  return true;

};



const getSummaryDisplayText = (summary: string) => {

  if (!summary) return 'Sin resumen generado.';

  if (summary.toLowerCase().includes('pendiente de procesamiento')) {

    return 'Análisis pendiente de procesamiento por IA.';

  }



  return summary;

};



const ROLE_CONFIG: Record<
  UserRole,
  {
    scope: string;
    summary: string;
    canManageProfiles: boolean;
    canManageGlobal: boolean;
    canCreateSessions: boolean;
    canExportPdf: boolean;
    canUseAi: boolean;
    canViewCosts: boolean;
  }
> = {
  'Admin Plataforma': {
    scope: 'Acceso global',
    summary: 'Perfiles, permisos, instituciones, sesiones y costos nube.',
    canManageProfiles: true,
    canManageGlobal: true,
    canCreateSessions: true,
    canExportPdf: true,
    canUseAi: true,
    canViewCosts: true,
  },
  'Admin Institución': {
    scope: 'CESFAM / Clínica',
    summary: 'Gestiona especialistas y auditores de su centro.',
    canManageProfiles: true,
    canManageGlobal: false,
    canCreateSessions: false,
    canExportPdf: true,
    canUseAi: true,
    canViewCosts: false,
  },
  Especialista: {
    scope: 'Clínico · Sesiones VR',
    summary: 'Crea sesiones, revisa métricas, diagnóstico ML y resumen IA.',
    canManageProfiles: false,
    canManageGlobal: false,
    canCreateSessions: true,
    canExportPdf: true,
    canUseAi: true,
    canViewCosts: false,
  },
  Auditor: {
    scope: 'Solo lectura · Auditoría',
    summary: 'Revisa métricas y descarga informes PDF de sesiones.',
    canManageProfiles: false,
    canManageGlobal: false,
    canCreateSessions: false,
    canExportPdf: true,
    canUseAi: false,
    canViewCosts: false,
  },
};

interface DemoProfile {
  id: string;
  name: string;
  role: UserRole;
  center: string;
  active: boolean;
}

const INITIAL_DEMO_PROFILES: DemoProfile[] = [
  { id: 'p-1', name: 'Dra. Sofía Rojas', role: 'Especialista', center: 'CESFAM Norte', active: true },
  { id: 'p-2', name: 'Carlos Méndez', role: 'Auditor', center: 'CESFAM Norte', active: true },
  { id: 'p-3', name: 'Ana Paredes', role: 'Admin Institución', center: 'Clínica Central', active: true },
];

export default function DashboardScreen() {

  const activeRole: UserRole = 'Especialista';

  const [activeTab, setActiveTab] = useState<TabType>('Métricas');

  const [isCheckingAuth, setIsCheckingAuth] = useState(true);

  const [userEmail, setUserEmail] = useState('');

  const [refreshing, setRefreshing] = useState(false);

  const [demoProfiles, setDemoProfiles] = useState<DemoProfile[]>(INITIAL_DEMO_PROFILES);
  const [showProfileForm, setShowProfileForm] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');
  const [newProfileRole, setNewProfileRole] = useState<UserRole>('Especialista');
  const [newProfileCenter, setNewProfileCenter] = useState('CESFAM Norte');

  const [showSessionForm, setShowSessionForm] = useState(false);
  const [newSessionPatient, setNewSessionPatient] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [pairingError, setPairingError] = useState('');
  const [confirmingPairing, setConfirmingPairing] = useState(false);

  const [confirmingFinalizeId, setConfirmingFinalizeId] = useState<string | null>(null);
  const [finalizingSessionId, setFinalizingSessionId] = useState<string | null>(null);
  const [finalizeError, setFinalizeError] = useState<{
    sessionId: string;
    message: string;
  } | null>(null);

  const roleConfig = ROLE_CONFIG[activeRole];



const { sessions, loading: sessionsLoading, error: sessionsError, refetch } = useSessions();
const activeSessions = sessions.filter((session) => session.status === 'ACTIVE');
const savedSessions = sessions.filter((session) => session.status !== 'ACTIVE');
const allSessions = savedSessions;

  // Estado para manejar qué tarjeta tiene la burbuja abierta

  const [expandedSession, setExpandedSession] = useState<string | null>(null);
  const [expandedDifficulty, setExpandedDifficulty] = useState<{
    sessionId: string;
    difficultyKey: string;
  } | null>(null);
  const [reportingSessionId, setReportingSessionId] = useState<string | null>(
    null,
  );
  const [reportError, setReportError] = useState<{
    sessionId: string;
    message: string;
  } | null>(null);
  const [aiGenerationSessionId, setAiGenerationSessionId] = useState<string | null>(null);
  const [aiProgressText, setAiProgressText] = useState('');
  const [aiRequest, setAiRequest] = useState<AbortController | null>(null);
  useEffect(() => () => aiRequest?.abort(), [aiRequest]);
  const [aiGenerationError, setAiGenerationError] = useState<{
    sessionId: string;
    message: string;
  } | null>(null);
  const [generatedAiSummaries, setGeneratedAiSummaries] = useState<
    Record<string, GeneratedSessionSummaries>
  >({});
  const [bubbleAnim] = useState(() => new Animated.Value(0));



  useEffect(() => {
    let active = true;
    const redirectToLogin = () => {
      if (active) router.replace('/login');
    };

    AsyncStorage.getItem(DASHBOARD_SESSION_KEY)
      .then(async (session) => {
        if (!active) return;
        if (!session) {
          redirectToLogin();
          return;
        }

        const parsed = JSON.parse(session);
        if (parsed.role !== 'Especialista' || !parsed.accessToken) {
          await AsyncStorage.removeItem(DASHBOARD_SESSION_KEY);
          redirectToLogin();
          return;
        }
        setUserEmail(parsed.email || '');
      })
      .catch(redirectToLogin)
      .finally(() => {
        if (active) setIsCheckingAuth(false);
      });

    return () => {
      active = false;
    };
  }, []);



  const handleLogout = async () => {

    await AsyncStorage.removeItem('user_session');

    router.replace('/login');

  };



  const onRefresh = async () => {

    setRefreshing(true);

    if (refetch) {

      await refetch();

    }

    setRefreshing(false);

  };

  const handleConfirmPairingCode = async () => {
    if (confirmingPairing) return;
    if (!pairingCode.trim() || !newSessionPatient.trim()) {
      setPairingError('Escribe el código de Unity y el ID del participante.');
      return;
    }
    setConfirmingPairing(true);
    setPairingError('');
    try {
      await confirmPreSession(pairingCode, newSessionPatient);
      setPairingCode('');
      setNewSessionPatient('');
      setShowSessionForm(false);
      await refetch();
    } catch (error) {
      setPairingError(
        error instanceof Error ? error.message : 'No se pudo vincular la sesión.',
      );
    } finally {
      setConfirmingPairing(false);
    }
  };

  const handleFinalizeSession = async (session: SessionData) => {
    if (finalizingSessionId) return;
    setFinalizingSessionId(session.session_id);
    setFinalizeError(null);
    try {
      await finalizeSessionFromDashboard(session.session_id);
      setConfirmingFinalizeId(null);
      await refetch();
    } catch (error) {
      setFinalizeError({
        sessionId: session.session_id,
        message:
          error instanceof Error
            ? error.message
            : 'No se pudo finalizar la sesión desde el dashboard.',
      });
    } finally {
      setFinalizingSessionId(null);
    }
  };



  const toggleAiBubble = (sessionId: string) => {

    if (expandedSession === sessionId) {

      // Primero anima la salida y después desmonta la burbuja.

      Animated.timing(bubbleAnim, {

        toValue: 0,

        duration: 180,

        easing: Easing.out(Easing.quad),

        useNativeDriver: Platform.OS !== 'web',

      }).start(({ finished }) => {

        if (finished) setExpandedSession(null);

      });

      return;

    }



    // Reinicia la animación al cambiar de sesión.

    bubbleAnim.stopAnimation();

    bubbleAnim.setValue(0);

    setExpandedSession(sessionId);

    Animated.timing(bubbleAnim, {

      toValue: 1,

      duration: 420,

      easing: Easing.out(Easing.cubic),

      useNativeDriver: Platform.OS !== 'web',

    }).start();

  };

  const toggleDifficulty = (sessionId: string, difficultyKey: string) => {
    setExpandedDifficulty((current) =>
      current?.sessionId === sessionId &&
      current.difficultyKey === difficultyKey
        ? null
        : { sessionId, difficultyKey },
    );
  };

  const handleDownloadReport = async (session: SessionData) => {
    setReportingSessionId(session.session_id);
    setReportError(null);
    try {
      await downloadSessionReport(session);
    } catch (error) {
      setReportError({
        sessionId: session.session_id,
        message:
          error instanceof Error
            ? error.message
            : 'No se pudo generar el informe PDF.',
      });
    } finally {
      setReportingSessionId(null);
    }
  };

  const handleGenerateAiSummaries = async (session: SessionData) => {
    if (aiRequest) return;
    const controller = new AbortController();
    setAiRequest(controller);
    setAiGenerationSessionId(session.session_id);
    setAiProgressText('Enviando métricas…');
    setAiGenerationError(null);
    try {
      const previousSession = findPreviousSession(session, allSessions);
      const result = await generateSessionSummaries(session, previousSession, {
        signal: controller.signal,
        onProgress: (progress) => {
          setAiProgressText(progress.status === 'queued'
            ? 'En cola para analizar…'
            : `Analizando: ${progress.completedRounds}/${progress.totalRounds} rondas listas`);
          if (progress.partial.summaries.length > 0) {
            setGeneratedAiSummaries((current) => ({
              ...current,
              [session.session_id]: progress.partial,
            }));
          }
        },
      });
      setGeneratedAiSummaries((current) => ({
        ...current,
        [session.session_id]: result,
      }));
    } catch (error) {
      if (controller.signal.aborted) return;
      setAiGenerationError({
        sessionId: session.session_id,
        message:
          error instanceof Error
            ? error.message
            : 'No se pudo generar el resumen con el modelo remoto.',
      });
    } finally {
      setAiRequest(null);
      if (!controller.signal.aborted) {
        setAiGenerationSessionId(null);
        setAiProgressText('');
      }
    }
  };



  const totalSesiones = savedSessions.length;

  const scorePromedio = totalSesiones > 0 

    ? Math.round(savedSessions.reduce((acc, s) => acc + (s.metricas?.score || 0), 0) / totalSesiones)

    : 0;

  const handleCreateDemoProfile = () => {
    const trimmed = newProfileName.trim();
    if (!trimmed) return;
    const assignedRole: UserRole = roleConfig.canManageGlobal
      ? 'Admin Institución'
      : newProfileRole === 'Auditor'
        ? 'Auditor'
        : 'Especialista';
    const assignedCenter = roleConfig.canManageGlobal
      ? newProfileCenter.trim() || 'Clínica Central'
      : 'CESFAM Norte';
    setDemoProfiles((current) => [
      {
        id: `p-${Date.now()}`,
        name: trimmed,
        role: assignedRole,
        center: assignedCenter,
        active: true,
      },
      ...current,
    ]);
    setNewProfileName('');
    setShowProfileForm(false);
  };

  const toggleDemoProfileActive = (id: string) => {
    setDemoProfiles((current) =>
      current.map((p) => (p.id === id ? { ...p, active: !p.active } : p)),
    );
  };

  const allTabs: TabItem[] = [

    { key: 'Métricas', label: 'Métricas', iconActive: 'stats-chart', iconInactive: 'stats-chart-outline' },

    { key: 'Sesiones VR', label: 'Sesiones VR', iconActive: 'headset', iconInactive: 'headset-outline' },

    { key: 'Costos y Nube', label: 'Costos/Nube', iconActive: 'cloudy', iconInactive: 'cloudy-outline' },

  ];

  const tabItems: TabItem[] = allTabs.filter(
    (item) => roleConfig.canViewCosts || item.key !== 'Costos y Nube',
  );



  if (isCheckingAuth) {

    return (

      <View style={styles.loadingContainer}>

        <ActivityIndicator size="large" color="#38BDF8" />

      </View>

    );

  }



  return (

    <View style={styles.mainContainer}>

      <LinearGradient

        colors={['#063B70', '#07518A', '#031A43', '#020D2B']}

        start={{ x: 0, y: 0 }}

        end={{ x: 1, y: 1 }}

        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}

      />



      <SafeAreaView style={{ flex: 1 }} edges={['top', 'bottom']}>

<StatusBar barStyle="light-content" />

        {/* Encabezado Superior */}

        <View style={styles.header}>

          <View style={{ flex: 1 }}>

            <Text style={styles.headerTitle}>NeuroFlex VR</Text>

            <Text style={styles.headerSubtitle}>{userEmail || 'Plataforma SaaS'}</Text>

          </View>



          <View style={styles.headerActions}>

            <TouchableOpacity onPress={handleLogout} style={styles.logoutButton}>

              <Ionicons name="log-out-outline" size={20} color="#EF4444" />

            </TouchableOpacity>

          </View>

        </View>



        {/* Contenido Principal */}

        <ScrollView

          style={styles.content}

          contentContainerStyle={styles.scrollPadding}

          refreshControl={

            activeTab === 'Sesiones VR' ? (

              <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#38BDF8" />

            ) : undefined

          }

        >

          {/* PESTAÑA DE MÉTRICAS */}

          {activeTab === 'Métricas' && (

            <View style={styles.tabContent}>

              <Text style={styles.cardHeaderTitle}>Rendimiento Global Real</Text>

              <View style={styles.grid}>

                <View style={styles.card}>

                  <Text style={styles.cardValue}>{totalSesiones}</Text>

                  <Text style={styles.cardLabel}>Sesiones Procesadas</Text>

                </View>

                <View style={styles.card}>

                  <Text style={styles.cardValue}>{scorePromedio}</Text>

                  <Text style={styles.cardLabel}>Puntaje Promedio</Text>

                </View>

              </View>



              <View style={styles.infoBox}>

                <Text style={styles.infoTitle}>Datos clínicos protegidos por AWS</Text>

                <Text style={styles.infoDetail}>Sesiones vinculadas al especialista autenticado.</Text>

                <Text style={styles.infoDetail}>Las sesiones activas se actualizan mientras Unity transmite eventos.</Text>

              </View>

              {roleConfig.canManageProfiles ? (
                <View style={styles.rbacCard}>
                  <View style={styles.rbacHeaderRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.rbacTitle}>
                        Gestión de Perfiles ({roleConfig.canManageGlobal ? 'Plataforma' : 'CESFAM Norte'})
                      </Text>
                      <Text style={styles.rbacSubtitle}>
                        {roleConfig.canManageGlobal
                          ? 'Crea y gestiona cuentas de Admin Institución por centro.'
                          : 'Administra especialistas y auditores de tu centro.'}
                      </Text>
                    </View>
                    <TouchableOpacity
                      style={styles.rbacAddButton}
                      onPress={() => setShowProfileForm((v) => !v)}
                      activeOpacity={0.8}
                    >
                      <Ionicons name={showProfileForm ? 'close' : 'person-add-outline'} size={14} color="#DFF5FF" />
                      <Text style={styles.rbacAddButtonText}>
                        {showProfileForm ? 'Cerrar' : 'Nuevo'}
                      </Text>
                    </TouchableOpacity>
                  </View>

                  {showProfileForm ? (
                    <View style={styles.inlineFormBox}>
                      <TextInput
                        style={styles.inlineInput}
                        placeholder="Nombre completo (ej. Dra. Laura Silva)"
                        placeholderTextColor="#94A3B8"
                        value={newProfileName}
                        onChangeText={setNewProfileName}
                      />
                      {roleConfig.canManageGlobal ? (
                        <TextInput
                          style={styles.inlineInput}
                          placeholder="CESFAM o Clínica"
                          placeholderTextColor="#94A3B8"
                          value={newProfileCenter}
                          onChangeText={setNewProfileCenter}
                        />
                      ) : null}
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginVertical: 4 }}>
                        {(roleConfig.canManageGlobal
                          ? (['Admin Institución'] as UserRole[])
                          : (['Especialista', 'Auditor'] as UserRole[])
                        ).map((roleOption) => {
                          const selectedRole = roleConfig.canManageGlobal
                            ? 'Admin Institución'
                            : newProfileRole === 'Auditor'
                              ? 'Auditor'
                              : 'Especialista';
                          return (
                            <TouchableOpacity
                              key={roleOption}
                              style={[
                                styles.miniRoleChip,
                                selectedRole === roleOption && styles.miniRoleChipActive,
                              ]}
                              onPress={() => setNewProfileRole(roleOption)}
                            >
                              <Text style={styles.miniRoleChipText}>{roleOption}</Text>
                            </TouchableOpacity>
                          );
                        })}
                      </ScrollView>
                      <TouchableOpacity
                        style={styles.inlineSubmitButton}
                        onPress={handleCreateDemoProfile}
                        activeOpacity={0.85}
                      >
                        <Text style={styles.inlineSubmitText}>Crear perfil y asignar rol</Text>
                      </TouchableOpacity>
                    </View>
                  ) : null}

                  {demoProfiles
                    .filter((p) =>
                      roleConfig.canManageGlobal
                        ? p.role === 'Admin Institución'
                        : p.center === 'CESFAM Norte' &&
                          (p.role === 'Especialista' || p.role === 'Auditor'),
                    )
                    .map((profile) => (
                      <View key={profile.id} style={styles.profileRow}>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.profileName}>{profile.name}</Text>
                          <Text style={styles.profileMeta}>
                            {profile.role} · {profile.center}
                          </Text>
                        </View>
                        <TouchableOpacity
                          style={[
                            styles.profileStatusBadge,
                            !profile.active && styles.profileStatusBadgeInactive,
                          ]}
                          onPress={() => toggleDemoProfileActive(profile.id)}
                        >
                          <Text style={styles.profileStatusText}>
                            {profile.active ? 'Activo' : 'Suspendido'}
                          </Text>
                        </TouchableOpacity>
                      </View>
                    ))}
                </View>
              ) : null}

            </View>

          )}



          {/* PESTAÑA DE SESIONES VR */}

          {activeTab === 'Sesiones VR' && (

            <View style={styles.tabContent}>

              <View style={styles.sessionsToolbar}>
                <Text style={[styles.cardHeaderTitle, { marginBottom: 0, flex: 1 }]}>
                  Sesiones VR ({sessions.length})
                </Text>
                {roleConfig.canCreateSessions ? (
                  <TouchableOpacity
                    style={styles.newSessionButton}
                    onPress={() => setShowSessionForm((v) => !v)}
                    activeOpacity={0.8}
                  >
                    <Ionicons name={showSessionForm ? 'close' : 'add-circle-outline'} size={15} color="#DFF5FF" />
                    <Text style={styles.newSessionButtonText}>
                      {showSessionForm ? 'Cancelar' : 'Vincular Unity'}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              {showSessionForm && roleConfig.canCreateSessions ? (
                <View style={[styles.inlineFormBox, { marginBottom: 14 }]}>
                  <Text style={styles.rbacTitle}>Confirmar pre-sesión de Unity</Text>
                  <Text style={styles.rbacSubtitle}>
                    Escribe el código que muestra el visor. La sesión quedará asignada a tu cuenta de especialista.
                  </Text>
                  <TextInput
                    style={styles.inlineInput}
                    placeholder="Código de emparejamiento"
                    placeholderTextColor="#94A3B8"
                    value={pairingCode}
                    onChangeText={(value) => setPairingCode(value.toUpperCase())}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    maxLength={8}
                    editable={!confirmingPairing}
                  />
                  <TextInput
                    style={styles.inlineInput}
                    placeholder="ID del participante (seudónimo)"
                    placeholderTextColor="#94A3B8"
                    value={newSessionPatient}
                    onChangeText={setNewSessionPatient}
                    autoCapitalize="none"
                    editable={!confirmingPairing}
                  />
                  {pairingError ? <Text style={styles.reportErrorText}>{pairingError}</Text> : null}
                  <TouchableOpacity
                    style={[styles.inlineSubmitButton, confirmingPairing && styles.pdfButtonDisabled]}
                    onPress={handleConfirmPairingCode}
                    disabled={confirmingPairing}
                    activeOpacity={0.85}
                  >
                    {confirmingPairing ? (
                      <ActivityIndicator size="small" color="#DFF5FF" />
                    ) : (
                      <Text style={styles.inlineSubmitText}>Confirmar y activar sesión</Text>
                    )}
                  </TouchableOpacity>
                </View>
              ) : null}

              <Text style={styles.hierarchyTitle}>
                Sesiones activas ({activeSessions.length})
              </Text>
              {activeSessions.length === 0 ? (
                <Text style={styles.noMetricsText}>
                  No hay sesiones en curso. Al confirmar un código, Unity comenzará a enviar eventos aquí.
                </Text>
              ) : (
                activeSessions.map((session) => (
                  <View key={session.session_id} style={styles.activeSessionCard}>
                    <View style={styles.activeSessionHeader}>
                      <Text style={styles.sessionCode}>EN CURSO · {session.session_id_short}</Text>
                      <View style={styles.activeBadge}>
                        <Text style={styles.activeBadgeText}>ACTIVA</Text>
                      </View>
                    </View>
                    <Text selectable style={styles.sessionFullId}>
                      ID completo: {session.session_id}
                    </Text>
                    <Text style={styles.sessionSubText}>Participante: {session.participante_id}</Text>
                    <Text style={styles.sessionSubText}>
                      Eventos recibidos: {session.event_count ?? 0} · Rondas guardadas: {session.scenes.reduce(
                        (total, scene) => total + scene.difficulties.reduce(
                          (roundTotal, difficulty) => roundTotal + difficulty.rounds.length, 0,
                        ), 0,
                      )}
                    </Text>
                    <Text style={styles.sessionSubText}>
                      Actualizada: {session.timestamp
                        ? new Date(session.timestamp).toLocaleString('es-CL')
                        : 'en espera de datos'}
                    </Text>
                    <Text
                      style={
                        (session.pendingMetrics ?? 0) > 0
                          ? styles.metricsPendingText
                          : styles.metricsSyncedText
                      }
                    >
                      {metricsSyncLabel(session)}
                    </Text>
                    <LiveRounds session={session} />

                    {confirmingFinalizeId === session.session_id ? (
                      <View style={styles.finalizeConfirmBox}>
                        <Text style={styles.finalizeConfirmText}>
                          ¿Finalizar la sesión de {session.participante_id}?
                        </Text>
                        <Text selectable style={styles.finalizeConfirmSessionId}>
                          {session.session_id}
                        </Text>
                        <Text style={styles.finalizeConfirmHint}>
                          El visor podrá sincronizar las métricas pendientes al reconectar.
                        </Text>
                        <View style={styles.finalizeConfirmActions}>
                          <TouchableOpacity
                            style={[
                              styles.finalizeConfirmButton,
                              finalizingSessionId === session.session_id &&
                                styles.finalizeButtonDisabled,
                            ]}
                            onPress={() => handleFinalizeSession(session)}
                            disabled={finalizingSessionId !== null}
                            activeOpacity={0.85}
                          >
                            {finalizingSessionId === session.session_id ? (
                              <ActivityIndicator size="small" color="#052E3F" />
                            ) : (
                              <Text style={styles.finalizeConfirmButtonText}>Confirmar cierre</Text>
                            )}
                          </TouchableOpacity>
                          <TouchableOpacity
                            style={styles.finalizeCancelButton}
                            onPress={() => setConfirmingFinalizeId(null)}
                            disabled={finalizingSessionId !== null}
                            activeOpacity={0.85}
                          >
                            <Text style={styles.finalizeCancelButtonText}>Cancelar</Text>
                          </TouchableOpacity>
                        </View>
                      </View>
                    ) : (
                      <TouchableOpacity
                        style={[
                          styles.finalizeSessionButton,
                          finalizingSessionId === session.session_id &&
                            styles.finalizeButtonDisabled,
                        ]}
                        onPress={() => {
                          setFinalizeError(null);
                          setConfirmingFinalizeId(session.session_id);
                        }}
                        disabled={finalizingSessionId !== null}
                        activeOpacity={0.85}
                        accessibilityRole="button"
                        accessibilityLabel={`Finalizar sesión ${session.session_id}`}
                      >
                        <Ionicons name="stop-circle-outline" size={15} color="#FEE2E2" />
                        <Text style={styles.finalizeSessionButtonText}>Finalizar sesión</Text>
                      </TouchableOpacity>
                    )}
                    {finalizeError?.sessionId === session.session_id ? (
                      <Text style={styles.finalizeErrorText}>{finalizeError.message}</Text>
                    ) : null}
                  </View>
                ))
              )}

              {sessionsLoading && !refreshing ? (

                <View style={styles.centerContent}>

                  <ActivityIndicator size="large" color="#38BDF8" />

                  <Text style={styles.loadingText}>Consultando sesiones en AWS...</Text>

                </View>

              ) : sessionsError && !refreshing ? (

                <View style={styles.errorBox}>

                  <Text style={styles.errorTitle}>Error de Conexión</Text>

                  <Text style={styles.errorText}>{sessionsError}</Text>

                </View>

              ) : savedSessions.length === 0 ? (

                <View style={styles.emptyCard}>

                  <Text style={styles.emptyTitle}>Sin sesiones finalizadas</Text>
                  <Text style={styles.emptySubtitle}>Las sesiones aparecerán en este apartado después de finalizar en Unity.</Text>

                </View>

              ) : (

                allSessions.map((item: SessionData, index: number) => {
                  const summaries = parseSceneSummaries(
                    item.metricas.detalle_escenas,
                  );
                  const generatedSummaries = generatedAiSummaries[item.session_id];
                  const isExpanded = expandedSession === item.session_id;
                  const sessionScore = item.cognitiveScore;
                  const sessionState = sessionScore
                    ? SCORE_STATES[sessionScore.category]
                    : null;
                  const sessionDate = item.timestamp
                    ? new Date(item.timestamp)
                    : null;

                  return (
                    <View
                      key={item.session_id || `session-${index}`}
                      style={[
                        styles.sessionCard,
                        isExpanded && styles.sessionCardExpanded,
                      ]}
                    >
                      <View style={styles.sessionHeader}>
                        <View style={styles.sessionIdentity}>
                          <Text
                            style={styles.sessionCode}
                          >
                            ID corto: {item.session_id_short}
                          </Text>
                          {item.tag ? (
                            <View style={styles.tagBadge}>
                              <Text style={styles.tagText}>{item.tag}</Text>
                            </View>
                          ) : null}
                        </View>

                        <View style={styles.sessionActions}>
                          {roleConfig.canUseAi ? (
                            <TouchableOpacity
                              style={styles.aiCardButton}
                              onPress={() => toggleAiBubble(item.session_id)}
                              activeOpacity={0.8}
                              accessibilityRole="button"
                              accessibilityLabel={`Ver resumen IA de la sesión ${item.session_id}`}
                            >
                              <Ionicons
                                name="sparkles"
                                size={14}
                                color="#38BDF8"
                              />
                              <Text style={styles.aiCardButtonText}>IA</Text>
                            </TouchableOpacity>
                          ) : null}
                          <TouchableOpacity
                            style={[
                              styles.pdfButton,
                              reportingSessionId === item.session_id &&
                                styles.pdfButtonDisabled,
                            ]}
                            onPress={() => handleDownloadReport(item)}
                            disabled={reportingSessionId !== null}
                            activeOpacity={0.8}
                            accessibilityRole="button"
                            accessibilityLabel={`Descargar informe PDF de la sesión ${item.session_id}`}
                          >
                            {reportingSessionId === item.session_id ? (
                              <ActivityIndicator size="small" color="#DFF5FF" />
                            ) : (
                              <Ionicons
                                name="document-text-outline"
                                size={14}
                                color="#DFF5FF"
                              />
                            )}
                            <Text style={styles.pdfButtonText}>
                              {reportingSessionId === item.session_id
                                ? 'Creando'
                                : 'PDF'}
                            </Text>
                          </TouchableOpacity>
                        </View>
                      </View>

                      <Text selectable style={styles.sessionFullId}>
                        ID completo: {item.session_id}
                      </Text>
                      {reportError?.sessionId === item.session_id ? (
                        <Text style={styles.reportErrorText}>
                          {reportError.message}
                        </Text>
                      ) : null}

                      <Text style={styles.sessionSubText}>
                        Experiencias: {item.experiencia || 'N/A'}
                      </Text>
                      <Text style={styles.sessionSubText}>
                        Duración: {item.duracion_seg} segundos
                      </Text>
                      <Text style={styles.sessionSubText}>
                        Participante: {item.participante_id}
                      </Text>
                      {item.closureReason ? (
                        <Text style={styles.sessionSubText}>
                          Cierre: {closureReasonLabel(item.closureReason)} · {endedByLabel(item.endedBy)}
                        </Text>
                      ) : null}
                      {item.endedAt ? (
                        <Text style={styles.sessionSubText}>
                          Finalizada: {new Date(item.endedAt).toLocaleString('es-CL')}
                        </Text>
                      ) : null}
                      {item.closureNote ? (
                        <Text style={styles.sessionSubText}>
                          Detalle del cierre: {closureNoteLabel(item.closureNote)}
                        </Text>
                      ) : null}
                      {item.metricsSyncState || (item.pendingMetrics ?? 0) > 0 ? (
                        <Text
                          style={
                            (item.pendingMetrics ?? 0) > 0
                              ? styles.metricsPendingText
                              : styles.metricsSyncedText
                          }
                        >
                          {metricsSyncLabel(item)}
                        </Text>
                      ) : null}

                      <View style={styles.modelScoreRow}>
                        <View style={styles.modelScoreContent}>
                          <Text style={styles.modelScoreTitle}>
                            Puntaje cognitivo global
                          </Text>
                          <Text style={styles.modelScoreValue}>
                            {sessionScore
                              ? `${sessionScore.estimatedScore0to100}/100`
                              : 'Sin datos'}
                          </Text>
                        </View>
                        <View
                          style={[
                            styles.scoreStateBadge,
                            {
                              backgroundColor:
                                sessionState?.background ?? 'rgba(148, 163, 184, 0.18)',
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.scoreStateText,
                              { color: sessionState?.color ?? '#CBD5E1' },
                            ]}
                          >
                            {sessionState?.label ?? 'SIN DATOS'}
                          </Text>
                        </View>
                      </View>

                      {sessionScore ? (
                        <View style={styles.modelNote}>
                          <Text style={styles.modelNoteText}>
                            Modelo {sessionScore.modelVersion} · {sessionScore.dataCompleteness.total_rounds} ronda(s) · escenas con datos {sessionScore.dataCompleteness.scenes_present.length}/3
                          </Text>
                          <Text style={styles.modelNoteText}>
                            Probabilidades: esperado {formatProbability(sessionScore.probabilities.expected)} · leve {formatProbability(sessionScore.probabilities.mild)} · significativo {formatProbability(sessionScore.probabilities.significant)}
                          </Text>
                        </View>
                      ) : null}

                      {(() => {
                        const mlDiagnostic = buildMlDiagnostic(
                          sessionScore,
                          item.scenes,
                        );
                        return mlDiagnostic ? (
                          <View style={styles.mlDiagnosticCard}>
                            <Text style={styles.mlDiagnosticTitle}>
                              Diagnóstico orientativo (ML)
                            </Text>
                            <Text style={styles.mlDiagnosticText}>
                              {mlDiagnostic}
                            </Text>
                          </View>
                        ) : null;
                      })()}

                      <Text style={styles.hierarchyTitle}>Escenas y niveles</Text>
                      {item.scenes.length === 0 ? (
                        <Text style={styles.noMetricsText}>
                          Esta sesión no tiene escenas ni niveles registrados.
                        </Text>
                      ) : (
                        item.scenes.map((scene: SessionScene) => {
                          const sceneState = scene.cognitiveScore
                            ? SCORE_STATES[scene.cognitiveScore.category]
                            : null;
                          const sceneRoundCount = scene.difficulties.reduce(
                            (total, difficulty) => total + difficulty.rounds.length,
                            0,
                          );

                          return (
                            <View key={scene.id} style={styles.sceneCard}>
                              <View style={styles.sceneHeader}>
                                <View style={styles.sceneHeading}>
                                  <Text style={styles.sceneTitle}>
                                    {sceneIcon(scene.id)} {scene.name}
                                  </Text>
                                  <Text style={styles.sceneSubText}>
                                    {sceneRoundCount} ronda(s)
                                  </Text>
                                </View>
                                <View style={styles.sceneScore}>
                                  <Text style={styles.sceneScoreValue}>
                                    {scene.cognitiveScore
                                      ? `${scene.cognitiveScore.estimatedScore0to100}/100`
                                      : '—'}
                                  </Text>
                                  <Text
                                    style={[
                                      styles.sceneScoreState,
                                      { color: sceneState?.color ?? '#CBD5E1' },
                                    ]}
                                  >
                                    {sceneState?.label ?? 'SIN DATOS'}
                                  </Text>
                                </View>
                              </View>

                              {scene.difficulties.length === 0 ? (
                                <Text style={styles.noMetricsText}>
                                  No hay niveles registrados para esta escena.
                                </Text>
                              ) : (
                                scene.difficulties.map(
                                  (difficulty: SessionDifficulty) => {
                                    const difficultyKey = `${scene.id}:${difficulty.id}`;
                                    const isLevelExpanded =
                                      expandedDifficulty?.sessionId ===
                                        item.session_id &&
                                      expandedDifficulty.difficultyKey ===
                                        difficultyKey;
                                    const levelState = difficulty.cognitiveScore
                                      ? SCORE_STATES[
                                          difficulty.cognitiveScore.category
                                        ]
                                      : null;

                                    return (
                                      <View
                                        key={difficultyKey}
                                        style={styles.difficultyGroup}
                                      >
                                        <TouchableOpacity
                                          style={[
                                            styles.difficultyButton,
                                            isLevelExpanded &&
                                              styles.difficultyButtonSelected,
                                          ]}
                                          onPress={() =>
                                            toggleDifficulty(
                                              item.session_id,
                                              difficultyKey,
                                            )
                                          }
                                          activeOpacity={0.75}
                                          accessibilityRole="button"
                                          accessibilityLabel={`Ver métricas de ${scene.name}, ${difficulty.label}`}
                                          accessibilityState={{
                                            expanded: isLevelExpanded,
                                          }}
                                        >
                                          <View style={styles.difficultyHeading}>
                                            <Text style={styles.difficultyTitle}>
                                              {difficulty.label}
                                            </Text>
                                            <Text style={styles.difficultySubText}>
                                              {difficulty.rounds.length} ronda(s)
                                              {difficulty.cognitiveScore
                                                ? ` · ${difficulty.cognitiveScore.estimatedScore0to100}/100`
                                                : ''}
                                            </Text>
                                          </View>
                                          <View style={styles.difficultyStatus}>
                                            <Text
                                              style={[
                                                styles.sceneScoreState,
                                                {
                                                  color:
                                                    levelState?.color ??
                                                    '#CBD5E1',
                                                },
                                              ]}
                                            >
                                              {levelState?.label ?? 'SIN DATOS'}
                                            </Text>
                                            <Ionicons
                                              name={
                                                isLevelExpanded
                                                  ? 'chevron-up'
                                                  : 'chevron-down'
                                              }
                                              size={17}
                                              color="#BFE8FF"
                                            />
                                          </View>
                                        </TouchableOpacity>

                                        {isLevelExpanded ? (
                                          <View style={styles.levelDetails}>
                                            {difficulty.cognitiveScore ? (
                                              <Text style={styles.modelNoteText}>
                                                Probabilidades del nivel: esperado {formatProbability(difficulty.cognitiveScore.probabilities.expected)} · leve {formatProbability(difficulty.cognitiveScore.probabilities.mild)} · significativo {formatProbability(difficulty.cognitiveScore.probabilities.significant)}
                                              </Text>
                                            ) : null}

                                            {difficulty.rounds.length === 0 ? (
                                              <Text style={styles.noMetricsText}>
                                                No hay métricas de rondas para este nivel.
                                              </Text>
                                            ) : (
                                              difficulty.rounds.map(
                                                (
                                                  round: SessionRound,
                                                  roundIndex: number,
                                                ) => {
                                                  const breakdown =
                                                    estimateRoundBreakdown(
                                                      scene.id,
                                                      round,
                                                    );
                                                  const status = ROUND_STATUS[String(round.status)] ?? 'Estado no registrado';

                                                  return (
                                                    <View
                                                      key={round.id}
                                                      style={styles.roundMetricCard}
                                                    >
                                                      <View style={styles.roundHeader}>
                                                        <Text style={styles.roundTitle}>
                                                          Ronda {roundIndex + 1}
                                                        </Text>
                                                        <Text style={styles.roundStatus}>
                                                          {status}
                                                        </Text>
                                                      </View>
                                                      <Text style={styles.roundId}>
                                                        ID: {round.id}
                                                      </Text>
                                                      <View style={styles.roundMetrics}>
                                                        {scene.id === 'pigeons' && (
                                                          <>
                                                            <Text style={styles.roundMetricText}>
                                                              {breakdown.goodLabel}: {breakdown.goodHits ?? 'No registrado'}
                                                            </Text>
                                                            <Text style={styles.roundMetricText}>
                                                              {breakdown.badLabel}: {breakdown.badHits ?? 'No registrado'}
                                                            </Text>
                                                          </>
                                                        )}
                                                        <Text style={styles.roundMetricText}>
                                                          {scene.id === 'pigeons' ? 'Tiempo de respuesta exacta' : 'Tiempo estimado en aciertos'}: {breakdown.goodTimeSeconds === null ? 'No disponible' : `${breakdown.goodTimeSeconds.toFixed(1)} s`}
                                                        </Text>
                                                        <Text style={styles.roundMetricText}>
                                                          {scene.id === 'pigeons' ? 'Tiempo de respuesta inexacta' : 'Tiempo estimado en errores'}: {breakdown.badTimeSeconds === null ? 'No disponible' : `${breakdown.badTimeSeconds.toFixed(1)} s`}
                                                        </Text>
                                                      </View>
                                                      <RoundMeasurements sceneId={scene.id} round={round} />
                                                    </View>
                                                  );
                                                },
                                              )
                                            )}
                                            <Text style={styles.estimateDisclaimer}>
                                              En Puzzle y Memoria los tiempos se estiman distribuyendo el tiempo activo según los aciertos y errores; Palomas utiliza el tiempo de respuesta registrado.
                                            </Text>
                                          </View>
                                        ) : null}
                                      </View>
                                    );
                                  },
                                )
                              )}
                            </View>
                          );
                        })
                      )}

                      <Text style={styles.modelDisclaimer}>
                        Puntaje demostrativo entrenado con datos simulados; no constituye diagnóstico clínico.
                      </Text>

                      {isExpanded ? (
                        <Animated.View
                          style={[
                            styles.inlineBubbleContainer,
                            {
                              opacity: bubbleAnim,
                              transform: [
                                {
                                  translateY: bubbleAnim.interpolate({
                                    inputRange: [0, 1],
                                    outputRange: [12, 0],
                                  }),
                                },
                                {
                                  scale: bubbleAnim.interpolate({
                                    inputRange: [0, 1],
                                    outputRange: [0.96, 1],
                                  }),
                                },
                              ],
                            },
                          ]}
                        >
                          <View style={styles.inlineBubbleArrow} />
                          <View style={styles.inlineBubbleContent}>
                            <View style={styles.bubbleHeader}>
                              <View
                                style={{
                                  flexDirection: 'row',
                                  alignItems: 'center',
                                  gap: 6,
                                }}
                              >
                                <Ionicons
                                  name="sparkles"
                                  size={16}
                                  color="#38BDF8"
                                />
                                <Text style={styles.bubbleTitle}>
                                  Resumen IA
                                </Text>
                              </View>
                              <TouchableOpacity
                                onPress={() =>
                                  toggleAiBubble(item.session_id)
                                }
                                accessibilityRole="button"
                                accessibilityLabel="Cerrar resumen IA"
                              >
                                <Ionicons
                                  name="close"
                                  size={18}
                                  color="#94A3B8"
                                />
                              </TouchableOpacity>
                            </View>

                            <TouchableOpacity
                              style={[
                                styles.remoteAiButton,
                                aiGenerationSessionId !== null &&
                                  styles.remoteAiButtonDisabled,
                              ]}
                              onPress={() => handleGenerateAiSummaries(item)}
                              disabled={aiGenerationSessionId !== null}
                              activeOpacity={0.8}
                              accessibilityRole="button"
                              accessibilityLabel={`Generar resumen IA para la sesión ${item.session_id}`}
                            >
                              {aiGenerationSessionId === item.session_id ? (
                                <ActivityIndicator size="small" color="#DFF5FF" />
                              ) : (
                                <Ionicons name="sparkles" size={14} color="#DFF5FF" />
                              )}
                              <Text style={styles.remoteAiButtonText}>
                                {aiGenerationSessionId === item.session_id
                                  ? aiProgressText || 'Analizando métricas con IA…'
                                  : 'Generar resumen'}
                              </Text>
                            </TouchableOpacity>
                            {aiGenerationSessionId === item.session_id ? (
                              <Text style={styles.bubbleSourceNote}>
                                La IA trabaja en segundo plano. Las rondas aparecerán al validarse.
                              </Text>
                            ) : null}
                            {aiGenerationError?.sessionId === item.session_id ? (
                              <Text style={styles.reportErrorText}>
                                {aiGenerationError.message}
                              </Text>
                            ) : null}

                            {generatedSummaries ? (
                              <>
                                {generatedSummaries.sessionSummary ? (
                                  <View style={styles.sessionSynthesisCard}>
                                    <Text style={styles.sessionSynthesisTitle}>
                                      Diagnóstico y síntesis (IA + ML)
                                    </Text>
                                    <Text style={styles.sessionSynthesisText}>
                                      {generatedSummaries.sessionSummary}
                                    </Text>
                                  </View>
                                ) : null}
                                {generatedSummaries.comparisonSummary ? (
                                  <View style={styles.comparisonCard}>
                                    <Text style={styles.comparisonTitle}>
                                      Comparativa con la sesión anterior
                                    </Text>
                                    <Text style={styles.comparisonText}>
                                      {generatedSummaries.comparisonSummary}
                                    </Text>
                                  </View>
                                ) : null}
                                {generatedSummaries.summaries.map((summary, summaryIndex) => (
                                  <View
                                    key={`${item.session_id}-remote-summary-${summaryIndex}`}
                                    style={styles.bubbleSceneCard}
                                  >
                                    <Text style={styles.bubbleSceneTitle}>
                                      {sceneIcon(summary.sceneId)} {summary.sceneName} · {summary.difficulty}
                                    </Text>
                                    <Text style={styles.bubbleSceneText}>
                                      {summary.summary}
                                    </Text>
                                    {summary.source === 'deterministic_fallback' ? (
                                      <Text style={styles.bubbleSourceNote}>
                                        Se mostró la descripción segura de respaldo porque la respuesta del modelo no coincidió con la referencia.
                                      </Text>
                                    ) : null}
                                  </View>
                                ))}
                                {generatedSummaries.skippedRounds > 0 ? (
                                  <Text style={styles.bubbleSourceNote}>
                                    {generatedSummaries.skippedRounds} ronda(s) se omitieron por métricas incompletas.
                                  </Text>
                                ) : null}
                              </>
                            ) : summaries.length > 0 ? (
                              summaries.map((sceneSummary, summaryIndex) => {
                                const summary = getSummaryText(sceneSummary);
                                const isReady = isSummaryReady(summary);
                                const sceneId = String(
                                  sceneSummary.escena ?? 'scene',
                                );

                                return (
                                  <View
                                    key={`${item.session_id}-summary-${summaryIndex}`}
                                    style={styles.bubbleSceneCard}
                                  >
                                    <Text style={styles.bubbleSceneTitle}>
                                      {sceneIcon(sceneId)} {sceneId}
                                    </Text>
                                    <Text
                                      style={[
                                        styles.bubbleSceneText,
                                        !isReady && styles.bubblePendingText,
                                      ]}
                                    >
                                      {getSummaryDisplayText(summary)}
                                    </Text>
                                    {sceneSummary.summarySource === 'deterministic_fallback' ? (
                                      <Text style={styles.bubbleSourceNote}>
                                        Resumen precalculado con la plantilla de respaldo.
                                      </Text>
                                    ) : null}
                                  </View>
                                );
                              })
                            ) : (
                              <View style={styles.bubbleSceneCard}>
                                <Text style={styles.bubbleSceneTitle}>
                                  Sin resúmenes registrados
                                </Text>
                                <Text
                                  style={[
                                    styles.bubbleSceneText,
                                    styles.bubblePendingText,
                                  ]}
                                >
                                  Aún no hay resúmenes IA asociados a esta sesión.
                                </Text>
                              </View>
                            )}

                            <Text style={styles.bubbleDisclaimer}>
                              Análisis descriptivo; no constituye diagnóstico médico.
                            </Text>
                          </View>
                        </Animated.View>
                      ) : null}

                      <View style={styles.sessionFooter}>
                        <Text style={styles.sessionStatus}>
                          Participante: {item.participante_id}
                        </Text>
                        <Text style={styles.sessionDate}>
                          {sessionDate &&
                          !Number.isNaN(sessionDate.getTime())
                            ? `📅 ${sessionDate.toLocaleString('es-CL', {
                                day: '2-digit',
                                month: 'short',
                                hour: '2-digit',
                                minute: '2-digit',
                              })}`
                            : 'Fecha no disponible'}
                        </Text>
                      </View>
                    </View>
                  );
                })

              )}

            </View>

          )}



          {/* PESTAÑA DE COSTOS DINÁMICOS */}

          {activeTab === 'Costos y Nube' && (

            <View style={styles.tabContent}>

              <Text style={styles.cardHeaderTitle}>Estructura de Costos SaaS</Text>



              <View style={styles.costCard}>

                <Text style={styles.costTitle}>Costos de AWS</Text>

                <Text style={styles.costAmount}>Según uso</Text>

                <Text style={styles.costDescription}>El costo depende de las solicitudes a API Gateway, las Lambdas, DynamoDB y el almacenamiento.</Text>

              </View>



              <View style={styles.costCard}>

                <Text style={styles.costTitle}>Estimación de esta demostración</Text>

                <Text style={styles.costAmount}>

                  No disponible

                </Text>

                <Text style={styles.costDescription}>

                  Esta integración temporal no calcula costos acumulados.

                </Text>

              </View>



              <View style={styles.infoBox}>

                <Text style={styles.infoTitle}>Margen y Escalabilidad</Text>

                <Text style={styles.infoDetail}>• Costo Meta por Sesión: Máximo $0.02 USD</Text>

                <Text style={styles.infoDetail}>• Estado actual: 99.9% por debajo del límite</Text>

                <Text style={styles.infoDetail}>• Impacto: El costo variable es insignificante frente a la suscripción mensual del cliente.</Text>

              </View>

            </View>

          )}

        </ScrollView>



        {/* Navbar Inferior */}

        <View style={styles.bottomNav}>

          {tabItems.map((item) => {

            const isActive = activeTab === item.key;

            return (

              <TouchableOpacity

                key={item.key}

                style={styles.navItem}

                onPress={() => setActiveTab(item.key)}

                activeOpacity={0.7}

              >

                <Ionicons

                  name={isActive ? item.iconActive : item.iconInactive}

                  size={22}

                  color={isActive ? '#38BDF8' : '#64748B'}

                />

                <Text style={[styles.navLabel, isActive && styles.navLabelActive]}>

                  {item.label}

                </Text>

              </TouchableOpacity>

            );

          })}

        </View>

      </SafeAreaView>

    </View>

  );

}



const styles = StyleSheet.create({
  mainContainer: { flex: 1, backgroundColor: '#061B38' },
  loadingContainer: { flex: 1, backgroundColor: '#061B38', justifyContent: 'center', alignItems: 'center' },
  centerContent: { padding: 30, alignItems: 'center', justifyContent: 'center' },
  loadingText: { color: '#C2D7EB', marginTop: 10, fontSize: 13 },
  errorBox: { backgroundColor: 'rgba(105, 30, 55, 0.88)', padding: 16, borderRadius: 20, borderWidth: 1, borderColor: '#F08AA5' },
  errorTitle: { color: '#FFE4EC', fontWeight: 'bold', fontSize: 14 },
  errorText: { color: '#FFF1F5', fontSize: 12, marginTop: 4 },
  emptyCard: { backgroundColor: 'rgba(20, 64, 105, 0.88)', padding: 24, borderRadius: 24, alignItems: 'center', borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.34)' },
  emptyTitle: { color: '#F4FAFF', fontWeight: 'bold', fontSize: 14 },
  emptySubtitle: { color: '#C2D7EB', fontSize: 12, textAlign: 'center', marginTop: 6 },
  scoreText: { color: '#5EEAD4', fontSize: 12, fontWeight: '800', marginTop: 6 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 22, paddingTop: 18, paddingBottom: 17, backgroundColor: 'rgba(4, 27, 58, 0.62)', borderBottomWidth: 1, borderBottomColor: 'rgba(190, 225, 255, 0.20)' },
  headerTitle: { fontSize: 25, fontWeight: '800', color: '#E3EEF6', letterSpacing: 0.3 },
  headerSubtitle: { fontSize: 12, color: '#C2D7EB', marginTop: 4 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  logoutButton: { padding: 11, borderRadius: 16, backgroundColor: 'rgba(95, 163, 215, 0.20)', borderWidth: 1, borderColor: 'rgba(195, 228, 255, 0.34)' },
  roleContainer: { paddingVertical: 14, paddingHorizontal: 18, backgroundColor: 'rgba(5, 34, 70, 0.48)', borderBottomWidth: 1, borderBottomColor: 'rgba(190, 225, 255, 0.16)' },
  sectionLabel: { fontSize: 12, color: '#D5E8F8', fontWeight: '700', marginBottom: 9, letterSpacing: 0.3 },
  roleChip: { paddingHorizontal: 15, paddingVertical: 9, borderRadius: 18, backgroundColor: 'rgba(118, 174, 218, 0.16)', marginRight: 8, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.25)' },
  roleChipActive: { backgroundColor: 'rgba(31, 139, 202, 0.48)', borderColor: '#78D5FF' },
  roleText: { color: '#D0E2F1', fontSize: 12, fontWeight: '600' },
  roleTextActive: { color: '#E3EEF6', fontWeight: '800' },
  content: { flex: 1, paddingHorizontal: 17, paddingTop: 18 },
  scrollPadding: { paddingBottom: 28 },
  tabContent: { paddingBottom: 18 },
  cardHeaderTitle: { fontSize: 19, fontWeight: '800', color: '#F5FAFF', marginBottom: 15, letterSpacing: 0.1 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' },
  card: { width: '48%', backgroundColor: 'rgba(19, 68, 111, 0.86)', padding: 18, borderRadius: 23, marginBottom: 13, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.32)', shadowColor: '#00152F', shadowOffset: { width: 0, height: 7 }, shadowOpacity: 0.18, shadowRadius: 14, elevation: 4 },
  cardValue: { fontSize: 27, fontWeight: '800', color: '#E8F0F7' },
  cardLabel: { fontSize: 11, color: '#D0E3F2', marginTop: 6, lineHeight: 16 },
  infoBox: { backgroundColor: 'rgba(19, 68, 111, 0.86)', padding: 18, borderRadius: 23, marginTop: 8, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.32)' },
  infoTitle: { fontSize: 15, fontWeight: '800', color: '#DCE7F0', marginBottom: 8 },
  infoDetail: { fontSize: 12, color: '#D0E3F2', marginTop: 4, lineHeight: 18 },
  sessionCard: { position: 'relative', backgroundColor: 'rgba(19, 65, 108, 0.88)', padding: 18, borderRadius: 24, marginBottom: 15, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.34)', overflow: 'hidden', shadowColor: '#00152F', shadowOffset: { width: 0, height: 7 }, shadowOpacity: 0.20, shadowRadius: 14, elevation: 4 },
  activeSessionCard: { backgroundColor: 'rgba(6, 78, 82, 0.58)', padding: 15, borderRadius: 18, marginBottom: 10, borderWidth: 1, borderColor: 'rgba(94, 234, 212, 0.48)' },
  activeSessionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  activeBadge: { backgroundColor: 'rgba(16, 185, 129, 0.22)', borderWidth: 1, borderColor: 'rgba(52, 211, 153, 0.5)', borderRadius: 10, paddingHorizontal: 8, paddingVertical: 4 },
  activeBadgeText: { color: '#6EE7B7', fontWeight: '900', fontSize: 9, letterSpacing: 0.4 },
  metricsPendingText: { color: '#FDE68A', fontSize: 11, fontWeight: '700', marginTop: 6, lineHeight: 16 },
  metricsSyncedText: { color: '#6EE7B7', fontSize: 11, fontWeight: '700', marginTop: 6, lineHeight: 16 },
  finalizeSessionButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, marginTop: 11, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 13, backgroundColor: 'rgba(190, 18, 60, 0.78)', borderWidth: 1, borderColor: 'rgba(251, 113, 133, 0.65)' },
  finalizeSessionButtonText: { color: '#FEE2E2', fontSize: 12, fontWeight: '800', letterSpacing: 0.2 },
  finalizeButtonDisabled: { opacity: 0.55 },
  finalizeConfirmBox: { marginTop: 11, padding: 12, borderRadius: 14, backgroundColor: 'rgba(69, 10, 30, 0.58)', borderWidth: 1, borderColor: 'rgba(251, 113, 133, 0.55)' },
  finalizeConfirmText: { color: '#FEE2E2', fontSize: 12, fontWeight: '800', lineHeight: 17 },
  finalizeConfirmSessionId: { color: '#FECDD3', fontSize: 10, lineHeight: 15, fontFamily: 'monospace', marginTop: 5 },
  finalizeConfirmHint: { color: '#FECDD3', fontSize: 10, lineHeight: 15, marginTop: 6 },
  finalizeConfirmActions: { flexDirection: 'row', gap: 8, marginTop: 10 },
  finalizeConfirmButton: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 9, borderRadius: 11, backgroundColor: '#FDA4AF' },
  finalizeConfirmButtonText: { color: '#052E3F', fontSize: 11, fontWeight: '900' },
  finalizeCancelButton: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 9, borderRadius: 11, backgroundColor: 'rgba(148, 163, 184, 0.22)', borderWidth: 1, borderColor: 'rgba(203, 213, 225, 0.35)' },
  finalizeCancelButtonText: { color: '#E2E8F0', fontSize: 11, fontWeight: '800' },
  finalizeErrorText: { color: '#FDA4AF', fontSize: 10, lineHeight: 15, marginTop: 7 },
  sessionCardExpanded: { zIndex: 100, elevation: 20 },
  sessionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  sessionIdentity: { flexDirection: 'row', alignItems: 'center', flex: 1, minWidth: 0, marginRight: 8 },
  sessionCode: { fontSize: 12, fontWeight: '800', color: '#E3EEF6', flex: 1, marginRight: 8 },
  sessionActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  sessionFullId: { color: '#9CCCE7', fontSize: 10, lineHeight: 15, fontFamily: 'monospace', marginTop: 5 },
  reportErrorText: { color: '#FDA4AF', fontSize: 10, lineHeight: 15, marginTop: 5 },
  tagBadge: { backgroundColor: 'rgba(56, 189, 248, 0.20)', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 10 },
  tagText: { color: '#38BDF8', fontSize: 10, fontWeight: 'bold' },
  badge: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 12, fontSize: 10, fontWeight: '800' },
  badgeEasy: { backgroundColor: 'rgba(16, 185, 129, 0.24)', color: '#8AF0D0' },
  badgeHard: { backgroundColor: 'rgba(251, 113, 133, 0.24)', color: '#FFD0D8' },
  sessionSubText: { fontSize: 12, color: '#D5E5F2', marginTop: 5, lineHeight: 17 },
  modelScoreRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginTop: 12, padding: 12, borderRadius: 15, backgroundColor: 'rgba(3, 25, 53, 0.50)', borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.22)' },
  modelScoreContent: { flex: 1 },
  modelScoreTitle: { color: '#D5E5F2', fontSize: 11, fontWeight: '700' },
  modelScoreValue: { color: '#5EEAD4', fontSize: 20, fontWeight: '800', marginTop: 3 },
  scoreStateBadge: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 12, alignItems: 'center' },
  scoreStateText: { fontSize: 10, fontWeight: '900', letterSpacing: 0.35 },
  modelNote: { marginTop: 7, gap: 3 },
  modelNoteText: { color: '#C5D9E9', fontSize: 10, lineHeight: 15 },
  mlDiagnosticCard: { marginTop: 10, padding: 11, borderRadius: 13, backgroundColor: 'rgba(12, 46, 82, 0.65)', borderWidth: 1, borderColor: 'rgba(125, 211, 252, 0.28)' },
  mlDiagnosticTitle: { color: '#BAE6FD', fontSize: 11, fontWeight: '800', marginBottom: 4 },
  mlDiagnosticText: { color: '#DCE7F0', fontSize: 11, lineHeight: 16 },
  hierarchyTitle: { color: '#E3EEF6', fontSize: 14, fontWeight: '800', marginTop: 15, marginBottom: 8 },
  sceneCard: { backgroundColor: 'rgba(4, 33, 65, 0.52)', borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.24)', borderRadius: 17, padding: 11, marginTop: 8 },
  sceneHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingBottom: 8 },
  sceneHeading: { flex: 1 },
  sceneTitle: { color: '#E3EEF6', fontSize: 13, fontWeight: '800' },
  sceneSubText: { color: '#BFD4E7', fontSize: 10, marginTop: 3 },
  sceneScore: { alignItems: 'flex-end' },
  sceneScoreValue: { color: '#DCE7F0', fontSize: 12, fontWeight: '800' },
  sceneScoreState: { fontSize: 9, fontWeight: '900', marginTop: 2 },
  difficultyGroup: { marginTop: 6 },
  difficultyButton: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, minHeight: 52, paddingHorizontal: 10, paddingVertical: 8, backgroundColor: 'rgba(60, 110, 153, 0.30)', borderRadius: 12, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.18)' },
  difficultyButtonSelected: { backgroundColor: 'rgba(35, 122, 176, 0.38)', borderColor: 'rgba(125, 211, 252, 0.65)' },
  difficultyHeading: { flex: 1 },
  difficultyTitle: { color: '#E3EEF6', fontSize: 12, fontWeight: '800' },
  difficultySubText: { color: '#C5D9E9', fontSize: 10, marginTop: 3 },
  difficultyStatus: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  levelDetails: { paddingHorizontal: 7, paddingTop: 8, paddingBottom: 3 },
  roundMetricCard: { backgroundColor: 'rgba(2, 18, 39, 0.45)', borderRadius: 11, padding: 9, marginTop: 7, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.16)' },
  roundHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  roundTitle: { color: '#E3EEF6', fontSize: 11, fontWeight: '800' },
  roundStatus: { color: '#BAE6FD', fontSize: 9, fontWeight: '700', textTransform: 'capitalize' },
  roundId: { color: '#94A3B8', fontSize: 9, marginTop: 2 },
  roundMetrics: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 7 },
  roundMetricText: { color: '#C5D9E9', fontSize: 12, lineHeight: 17, flexBasis: '47%' },
  liveRoundsToggle: { color: '#99F6E4', fontSize: 13, fontWeight: '600', paddingVertical: 10 },
  estimateDisclaimer: { color: '#AFC4D7', fontSize: 9, lineHeight: 13, fontStyle: 'italic', marginTop: 8 },
  modelDisclaimer: { color: '#AFC4D7', fontSize: 9, lineHeight: 13, fontStyle: 'italic', textAlign: 'center', marginTop: 12 },
  noMetricsText: { color: '#BFD4E7', fontSize: 10, lineHeight: 15, paddingVertical: 5 },
  sessionFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginTop: 11, paddingTop: 10, borderTopWidth: 1, borderTopColor: 'rgba(205, 230, 250, 0.24)' },
  sessionStatus: { flex: 1, flexShrink: 1, fontSize: 10.5, lineHeight: 15, color: '#BFE8FF', fontWeight: '600', marginRight: 10 },
  sessionDate: { width: 104, flexShrink: 0, fontSize: 10.5, lineHeight: 15, color: '#D0E2F1', textAlign: 'right' },
  costCard: { backgroundColor: 'rgba(19, 68, 111, 0.86)', padding: 19, borderRadius: 23, marginBottom: 14, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.32)' },
  costTitle: { fontSize: 14, fontWeight: '700', color: '#D0E3F2' },
  costAmount: { fontSize: 25, fontWeight: '800', color: '#5EEAD4', marginVertical: 7 },
  costDescription: { fontSize: 12, color: '#C5D9E9', lineHeight: 18 },
  bottomNav: { flexDirection: 'row', backgroundColor: 'rgba(3, 22, 49, 0.96)', borderTopWidth: 1, borderTopColor: 'rgba(190, 225, 255, 0.24)', paddingTop: 9, paddingBottom: 12, paddingHorizontal: 8 },
  navItem: { flex: 1, minHeight: 48, alignItems: 'center', justifyContent: 'center', borderRadius: 13, marginHorizontal: 3, borderWidth: 1, borderColor: 'transparent' },
  navItemActive: { backgroundColor: 'rgba(26, 112, 174, 0.30)', borderColor: 'rgba(125, 211, 252, 0.48)' },
  navLabel: { fontSize: 11, color: '#B5CBE0', marginTop: 5, fontWeight: '600' },
  navLabelActive: { color: '#DCE7F0', fontWeight: '800' },
  aiCardButton: { flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(56, 153, 207, 0.30)', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(170, 220, 250, 0.38)', gap: 4 },
  aiCardButtonText: { color: '#E2F5FF', fontWeight: '800', fontSize: 12 },
  pdfButton: { flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(20, 145, 145, 0.35)', paddingHorizontal: 9, paddingVertical: 6, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(153, 246, 228, 0.38)', gap: 4 },
  pdfButtonDisabled: { opacity: 0.65 },
  pdfButtonText: { color: '#DFF5FF', fontWeight: '800', fontSize: 11 },
  inlineBubbleContainer: { position: 'absolute', top: 42, right: 0, width: '92%', zIndex: 1000, elevation: 24 },
  inlineBubbleArrow: { position: 'absolute', top: -7, right: 28, width: 14, height: 14, backgroundColor: '#123F69', transform: [{ rotate: '45deg' }], borderTopWidth: 1, borderLeftWidth: 1, borderColor: 'rgba(190, 225, 255, 0.48)', zIndex: 2 },
  inlineBubbleContent: { backgroundColor: 'rgba(12, 48, 83, 0.99)', borderRadius: 21, borderTopRightRadius: 8, padding: 14, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.42)', shadowColor: '#00152F', shadowOffset: { width: 0, height: 7 }, shadowOpacity: 0.30, shadowRadius: 16, elevation: 8, zIndex: 1 },
  bubbleHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 11 },
  bubbleTitle: { color: '#DCE7F0', fontSize: 14, fontWeight: '800' },
  bubbleSceneCard: { backgroundColor: 'rgba(75, 132, 177, 0.22)', padding: 11, borderRadius: 13, marginBottom: 9, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.25)' },
  bubbleSceneTitle: { color: '#D4E8F7', fontSize: 11, fontWeight: '800', marginBottom: 5 },
  bubbleSceneText: { color: '#DCE7F0', fontSize: 12, lineHeight: 18 },
  remoteAiButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, minHeight: 42, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 12, marginBottom: 10, backgroundColor: 'rgba(20, 145, 145, 0.35)', borderWidth: 1, borderColor: 'rgba(153, 246, 228, 0.38)' },
  remoteAiButtonDisabled: { opacity: 0.65 },
  remoteAiButtonText: { color: '#DFF5FF', fontSize: 11, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  bubbleSourceNote: { color: '#BFD4E7', fontSize: 9, lineHeight: 13, fontStyle: 'italic', marginTop: 5 },
  bubblePendingText: { color: '#C5D9E9', fontStyle: 'italic' },
  bubbleDisclaimer: { color: '#C0D5E7', fontSize: 10, fontStyle: 'italic', textAlign: 'center', marginTop: 5 },
  roleScopeBanner: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, backgroundColor: 'rgba(14, 116, 144, 0.22)', borderWidth: 1, borderColor: 'rgba(125, 211, 252, 0.25)' },
  roleScopeText: { color: '#CBD5E1', fontSize: 11, flex: 1, lineHeight: 15 },
  roleScopeStrong: { color: '#7DD3FC', fontWeight: '800' },
  rbacCard: { marginTop: 16, backgroundColor: 'rgba(19, 65, 108, 0.78)', borderRadius: 20, padding: 16, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.28)' },
  rbacHeaderRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, marginBottom: 10 },
  rbacTitle: { color: '#E3EEF6', fontSize: 13.5, fontWeight: '800' },
  rbacSubtitle: { color: '#BFD4E7', fontSize: 11, lineHeight: 16, marginTop: 3 },
  rbacAddButton: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 11, backgroundColor: 'rgba(31, 139, 202, 0.45)', borderWidth: 1, borderColor: 'rgba(125, 211, 252, 0.5)' },
  rbacAddButtonText: { color: '#DFF5FF', fontSize: 11, fontWeight: '800' },
  inlineFormBox: { backgroundColor: 'rgba(4, 28, 56, 0.68)', borderRadius: 14, padding: 12, marginBottom: 10, borderWidth: 1, borderColor: 'rgba(125, 211, 252, 0.28)', gap: 8 },
  inlineInput: { backgroundColor: 'rgba(15, 23, 42, 0.65)', color: '#F1F5F9', fontSize: 12, paddingHorizontal: 11, paddingVertical: 8, borderRadius: 10, borderWidth: 1, borderColor: 'rgba(148, 163, 184, 0.35)' },
  miniRoleChip: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 10, backgroundColor: 'rgba(118, 174, 218, 0.16)', marginRight: 6, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.22)' },
  miniRoleChipActive: { backgroundColor: 'rgba(31, 139, 202, 0.55)', borderColor: '#7DD3FC' },
  miniRoleChipText: { color: '#E2E8F0', fontSize: 11, fontWeight: '700' },
  inlineSubmitButton: { alignItems: 'center', justifyContent: 'center', paddingVertical: 9, borderRadius: 10, backgroundColor: 'rgba(20, 145, 145, 0.48)', borderWidth: 1, borderColor: 'rgba(94, 234, 212, 0.48)' },
  inlineSubmitText: { color: '#DFF5FF', fontSize: 12, fontWeight: '800' },
  profileRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 9, borderTopWidth: 1, borderTopColor: 'rgba(190, 225, 255, 0.15)', gap: 8 },
  profileName: { color: '#E3EEF6', fontSize: 12.5, fontWeight: '700' },
  profileMeta: { color: '#9CCCE7', fontSize: 11, marginTop: 2 },
  profileStatusBadge: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 9, backgroundColor: 'rgba(16, 185, 129, 0.24)', borderWidth: 1, borderColor: 'rgba(52, 211, 153, 0.45)' },
  profileStatusBadgeInactive: { backgroundColor: 'rgba(251, 113, 133, 0.20)', borderColor: 'rgba(251, 113, 133, 0.45)' },
  profileStatusText: { color: '#E2E8F0', fontSize: 10, fontWeight: '800' },
  sessionsToolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 14 },
  newSessionButton: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 11, paddingVertical: 7, borderRadius: 12, backgroundColor: 'rgba(31, 139, 202, 0.45)', borderWidth: 1, borderColor: 'rgba(125, 211, 252, 0.55)' },
  newSessionButtonText: { color: '#DFF5FF', fontSize: 11.5, fontWeight: '800' },
  auditorBadge: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 10, backgroundColor: 'rgba(20, 184, 166, 0.18)', borderWidth: 1, borderColor: 'rgba(94, 234, 212, 0.4)' },
  auditorBadgeText: { color: '#5EEAD4', fontSize: 10.5, fontWeight: '800' },
  sessionSynthesisCard: { backgroundColor: 'rgba(14, 116, 144, 0.34)', padding: 12, borderRadius: 13, marginBottom: 10, borderWidth: 1, borderColor: 'rgba(94, 234, 212, 0.42)' },
  sessionSynthesisTitle: { color: '#5EEAD4', fontSize: 11.5, fontWeight: '900', marginBottom: 5 },
  sessionSynthesisText: { color: '#F1F5F9', fontSize: 12.5, lineHeight: 18 },
  comparisonCard: { backgroundColor: 'rgba(56, 189, 248, 0.14)', padding: 12, borderRadius: 13, marginBottom: 10, borderWidth: 1, borderColor: 'rgba(56, 189, 248, 0.38)' },
  comparisonTitle: { color: '#7DD3FC', fontSize: 11.5, fontWeight: '900', marginBottom: 5 },
  comparisonText: { color: '#E0F2FE', fontSize: 12.5, lineHeight: 18 },
});
