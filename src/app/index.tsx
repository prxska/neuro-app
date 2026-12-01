import { Ionicons } from '@expo/vector-icons';

import AsyncStorage from '@react-native-async-storage/async-storage';

import { LinearGradient } from 'expo-linear-gradient';

import { router } from 'expo-router';

import { useEffect, useRef, useState } from 'react';

import {
  ActivityIndicator,

  Alert,

  Animated,

  Easing,

  Platform,

  RefreshControl,

  ScrollView,

  StatusBar,

  StyleSheet,

  Text,

  TouchableOpacity,

  View
} from 'react-native';

import { SafeAreaView } from 'react-native-safe-area-context';

import { API_BASE_URL, useSessions } from '../hooks/useSessions';



type UserRole = 'Admin Plataforma' | 'Admin Institución' | 'Especialista' | 'Auditor';

type TabType = 'Métricas' | 'Sesiones VR' | 'Costos y Nube';



interface TabItem {

  key: TabType;

  label: string;

  iconActive: keyof typeof Ionicons.glyphMap;

  iconInactive: keyof typeof Ionicons.glyphMap;

}



const parseSceneSummaries = (raw: unknown): any[] => {

  if (Array.isArray(raw)) return raw;



  if (typeof raw === 'string') {

    try {

      const parsed = JSON.parse(raw);

      return Array.isArray(parsed) ? parsed : [];

    } catch {

      return [];

    }

  }



  return [];

};



const getSummaryText = (escena: any) =>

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



export default function DashboardScreen() {

  const [activeRole, setActiveRole] = useState<UserRole>('Admin Plataforma');

  const [activeTab, setActiveTab] = useState<TabType>('Métricas');

  const [isCheckingAuth, setIsCheckingAuth] = useState(true);

  const [userEmail, setUserEmail] = useState('');

  const [refreshing, setRefreshing] = useState(false);



const { sessions, loading: sessionsLoading, error: sessionsError, refetch } = useSessions('p-375e5705f6924bb698be36037ca249d6');

  // Estado para manejar qué tarjeta tiene la burbuja abierta

  const [expandedSession, setExpandedSession] = useState<string | null>(null);

  const bubbleAnim = useRef(new Animated.Value(0)).current;



  useEffect(() => {

    checkSession();

  }, []);



  const checkSession = async () => {

    try {

      const session = await AsyncStorage.getItem('user_session');

      if (!session) {

        router.replace('/login');

      } else {

        const parsed = JSON.parse(session);

        setUserEmail(parsed.email || '');

      }

    } catch (e) {

      router.replace('/login');

    } finally {

      setIsCheckingAuth(false);

    }

  };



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



  const handleDeleteSession = (sessionId: string) => {

    Alert.alert(

      "Eliminar Sesión",

      "¿Seguro que quieres eliminar esta sesión de la base de datos?",

      [

        { text: "Cancelar", style: "cancel" },

        {

          text: "Eliminar",

          style: "destructive",

          onPress: async () => {

            try {

              const storedSession = await AsyncStorage.getItem('user_session');

              if (!storedSession) return;

              const { token } = JSON.parse(storedSession);



              const targetSession = sessions.find((s) => s.session_id === sessionId);

              const participanteId = targetSession?.participante_id;

              if (!participanteId) {

                Alert.alert("Error", "No se encontró el participante de la sesión");

                return;

              }



const response = await fetch(`${API_BASE_URL}/scenes?participantId=${participanteId}&tenantId=habA&sessionId=${sessionId}`,  {

                method: 'DELETE',

                headers: { 'Authorization': `Bearer ${token}` }

              });



              if (response.ok) {

                Alert.alert("Éxito", "Sesión eliminada correctamente");

                onRefresh();

              } else {

                Alert.alert("Error", "Error al eliminar en AWS");

              }

            } catch (error) {

              console.error(error);

              Alert.alert("Error", "Error de conexión");

            }

          }

        }

      ]

    );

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



  const totalSesiones = sessions.length;

  const scorePromedio = totalSesiones > 0 

    ? Math.round(sessions.reduce((acc, s) => acc + (s.metricas?.score || 0), 0) / totalSesiones) 

    : 0;



  const roles: UserRole[] = ['Admin Plataforma', 'Admin Institución', 'Especialista', 'Auditor'];



  const tabItems: TabItem[] = [

    { key: 'Métricas', label: 'Métricas', iconActive: 'stats-chart', iconInactive: 'stats-chart-outline' },

    { key: 'Sesiones VR', label: 'Sesiones VR', iconActive: 'headset', iconInactive: 'headset-outline' },

    { key: 'Costos y Nube', label: 'Costos/Nube', iconActive: 'cloudy', iconInactive: 'cloudy-outline' },

  ];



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



        {/* Selector de Rol */}

        <View style={styles.roleContainer}>

          <Text style={styles.sectionLabel}>Rol Activo:</Text>

          <ScrollView horizontal showsHorizontalScrollIndicator={false}>

            {roles.map((role) => (

              <TouchableOpacity

                key={role}

                style={[styles.roleChip, activeRole === role && styles.roleChipActive]}

                onPress={() => setActiveRole(role)}

              >

                <Text style={[styles.roleText, activeRole === role && styles.roleTextActive]}>

                  {role}

                </Text>

              </TouchableOpacity>

            ))}

          </ScrollView>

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

                <Text style={styles.infoTitle}>Aislamiento Multi-tenant</Text>

                <Text style={styles.infoDetail}>Infraestructura: 100% Serverless AWS</Text>

                <Text style={styles.infoDetail}>Seguridad: Aislamiento por Institución</Text>

                <Text style={styles.infoDetail}>Ley 21.719: Datos cifrados en DynamoDB y S3.</Text>

              </View>

            </View>

          )}



          {/* PESTAÑA DE SESIONES VR */}

          {activeTab === 'Sesiones VR' && (

            <View style={styles.tabContent}>

              <Text style={styles.cardHeaderTitle}>

                Registro de Sesiones (P001) ({sessions.length})

              </Text>



              {sessionsLoading && !refreshing ? (

                <View style={styles.centerContent}>

                  <ActivityIndicator size="large" color="#38BDF8" />

                  <Text style={styles.loadingText}>Consultando telemetría...</Text>

                </View>

              ) : sessionsError && !refreshing ? (

                <View style={styles.errorBox}>

                  <Text style={styles.errorTitle}>Error de Conexión</Text>

                  <Text style={styles.errorText}>{sessionsError}</Text>

                </View>

              ) : sessions.length === 0 ? (

                <View style={styles.emptyCard}>

                  <Text style={styles.emptyTitle}>Sin registros en DynamoDB</Text>

                  <Text style={styles.emptySubtitle}>Inyecta una sesión para validar.</Text>

                </View>

              ) : (

                sessions.map((item: any, index: number) => {

                  const isHard = Boolean(item.scene_config_id?.includes('HARD'));

                  const scenes = parseSceneSummaries(item.metricas?.detalle_escenas);

                  const isExpanded = expandedSession === item.session_id;



                  return (

                    <View

                      key={item.session_id || `session-${index}`}

                      style={[styles.sessionCard, isExpanded && styles.sessionCardExpanded]}

                    >



                      {/* Cabecera: ID, Tag, Botón IA, Basurero */}

                      <View style={styles.sessionHeader}>

                        <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 8 }}>

                          <Text 

                            style={[styles.sessionCode, { flex: 0, marginRight: 8 }]} 

                            numberOfLines={1} 

                            ellipsizeMode="tail"

                          >

                            {item.session_id}

                          </Text>



                          {/* ETIQUETA DEL TAG */}

                          {item.tag && (

                            <View style={{ backgroundColor: 'rgba(56, 189, 248, 0.2)', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 10 }}>

                              <Text style={{ color: '#38BDF8', fontSize: 10, fontWeight: 'bold' }}>

                                {item.tag}

                              </Text>

                            </View>

                          )}

                        </View>



                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>

                          <TouchableOpacity

                            style={styles.aiCardButton}

                            onPress={() => toggleAiBubble(item.session_id)}

                            activeOpacity={0.8}

                            accessibilityRole="button"

                            accessibilityLabel={`Ver análisis IA de la sesión ${item.session_id}`}

                          >

                            <Ionicons name="sparkles" size={14} color="#38BDF8" />

                            <Text style={styles.aiCardButtonText}>IA</Text>

                          </TouchableOpacity>

                          <TouchableOpacity onPress={() => handleDeleteSession(item.session_id)}>

                            <Ionicons name="trash-outline" size={20} color="#EF4444" />

                          </TouchableOpacity>

                        </View>

                      </View>



                      {/* Badge verde */}

                      <View style={{ flexDirection: 'row', marginBottom: 8, marginTop: 4 }}>

                        <Text style={[styles.badge, isHard ? styles.badgeHard : styles.badgeEasy]}>

                          {item.scene_config_id || 'Nivel Base'}

                        </Text>

                      </View>



                      <Text style={styles.sessionSubText}>Experiencia: {item.experiencia || 'N/A'}</Text>

                      <Text style={styles.sessionSubText}>Duración: {item.duracion_seg ?? 0} segundos</Text>



                      {item.metricas?.score !== undefined && (

                        <Text style={styles.scoreText}>Puntaje Cognitivo: {item.metricas.score} pts</Text>

                      )}



                      {/* BURBUJA IA SOBREPUESTA: flota sobre la sesión sin modificar su altura */}

                      {isExpanded && (

                        <Animated.View

                          style={[

                            styles.inlineBubbleContainer,

                            {

                              opacity: bubbleAnim,

                              transform: [

                                { translateY: bubbleAnim.interpolate({ inputRange: [0, 1], outputRange: [12, 0] }) },

                                { scale: bubbleAnim.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) },

                              ],

                            },

                          ]}

                        >

                          <View style={styles.inlineBubbleArrow} />



                          <View style={styles.inlineBubbleContent}>

                            <View style={styles.bubbleHeader}>

                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>

                                <Ionicons name="sparkles" size={16} color="#38BDF8" />

                                <Text style={styles.bubbleTitle}>Análisis Clínico IA</Text>

                              </View>

                              <TouchableOpacity onPress={() => toggleAiBubble(item.session_id)}>

                                <Ionicons name="close" size={18} color="#94A3B8" />

                              </TouchableOpacity>

                            </View>



                            {scenes.length > 0 ? (

                              scenes.map((escena: any, idx: number) => {

                                const summary = getSummaryText(escena);

                                const isReady = isSummaryReady(summary);



                                return (

                                  <View

                                    key={`${item.session_id}-escena-${idx}`}

                                    style={styles.bubbleSceneCard}

                                  >

                                    <Text style={styles.bubbleSceneTitle}>

                                      {escena.escena === 'puzzle' ? '🧩 Puzzle' :

                                       escena.escena === 'memory' ? '🃏 Memoria' : '🕊️ Palomas'}

                                    </Text>

                                    <Text

                                      style={[

                                        styles.bubbleSceneText,

                                        !isReady && styles.bubblePendingText,

                                      ]}

                                    >

                                      {getSummaryDisplayText(summary)}

                                    </Text>

                                  </View>

                                );

                              })

                            ) : (

                              <View style={styles.bubbleSceneCard}>

                                <Text style={styles.bubbleSceneTitle}>Sin escenas registradas</Text>

                                <Text style={[styles.bubbleSceneText, styles.bubblePendingText]}>

                                  Aún no hay datos de escenas para esta sesión. El análisis

                                  aparecerá cuando estén disponibles.

                                </Text>

                              </View>

                            )}



                            <Text style={styles.bubbleDisclaimer}>

                              * Análisis descriptivo. No constituye diagnóstico médico.

                            </Text>

                          </View>

                        </Animated.View>

                      )}



                      <View style={styles.sessionFooter}>

                        <Text style={styles.sessionStatus}>Participante: {item.participante_id}</Text>

                        <Text style={styles.sessionDate}>

                          📅 {new Date(item.timestamp || Date.now()).toLocaleString('es-CL', { 

                            day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' 

                          })}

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

                <Text style={styles.costTitle}>Costo Estimado por Sesión</Text>

                <Text style={styles.costAmount}>$0.000011 USD</Text>

                <Text style={styles.costDescription}>Basado en el pricing de AWS (Lambda + SQS + DynamoDB + S3 + API Gateway).</Text>

              </View>



              <View style={styles.costCard}>

                <Text style={styles.costTitle}>Costo Acumulado de Infraestructura</Text>

                <Text style={styles.costAmount}>

                  ${(totalSesiones * 0.000011).toFixed(6)} USD

                </Text>

                <Text style={styles.costDescription}>

                  Calculado sobre las {totalSesiones} sesiones registradas en tu base de datos.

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
  sessionCardExpanded: { zIndex: 100, elevation: 20 },
  sessionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  sessionCode: { fontSize: 14, fontWeight: '800', color: '#E3EEF6', flex: 1, marginRight: 8 },
  badge: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 12, fontSize: 10, fontWeight: '800' },
  badgeEasy: { backgroundColor: 'rgba(16, 185, 129, 0.24)', color: '#8AF0D0' },
  badgeHard: { backgroundColor: 'rgba(251, 113, 133, 0.24)', color: '#FFD0D8' },
  sessionSubText: { fontSize: 12, color: '#D5E5F2', marginTop: 5, lineHeight: 17 },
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
  inlineBubbleContainer: { position: 'absolute', top: 42, right: 0, width: '92%', zIndex: 1000, elevation: 24 },
  inlineBubbleArrow: { position: 'absolute', top: -7, right: 28, width: 14, height: 14, backgroundColor: '#123F69', transform: [{ rotate: '45deg' }], borderTopWidth: 1, borderLeftWidth: 1, borderColor: 'rgba(190, 225, 255, 0.48)', zIndex: 2 },
  inlineBubbleContent: { backgroundColor: 'rgba(12, 48, 83, 0.99)', borderRadius: 21, borderTopRightRadius: 8, padding: 14, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.42)', shadowColor: '#00152F', shadowOffset: { width: 0, height: 7 }, shadowOpacity: 0.30, shadowRadius: 16, elevation: 8, zIndex: 1 },
  bubbleHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 11 },
  bubbleTitle: { color: '#DCE7F0', fontSize: 14, fontWeight: '800' },
  bubbleSceneCard: { backgroundColor: 'rgba(75, 132, 177, 0.22)', padding: 11, borderRadius: 13, marginBottom: 9, borderWidth: 1, borderColor: 'rgba(190, 225, 255, 0.25)' },
  bubbleSceneTitle: { color: '#D4E8F7', fontSize: 11, fontWeight: '800', marginBottom: 5 },
  bubbleSceneText: { color: '#DCE7F0', fontSize: 12, lineHeight: 18 },
  bubblePendingText: { color: '#C5D9E9', fontStyle: 'italic' },
  bubbleDisclaimer: { color: '#C0D5E7', fontSize: 10, fontStyle: 'italic', textAlign: 'center', marginTop: 5 },
});
