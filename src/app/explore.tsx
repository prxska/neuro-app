import { useState } from 'react';
import { ActivityIndicator, Platform, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { BottomTabInset, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { useSessions } from '../hooks/useSessions';

export default function TabTwoScreen() {
  const safeAreaInsets = useSafeAreaInsets();
  const insets = {
    ...safeAreaInsets,
    bottom: safeAreaInsets.bottom + BottomTabInset + Spacing.three,
  };
  const theme = useTheme();

  const [refreshing, setRefreshing] = useState(false);
  const { sessions, loading, error, refetch } = useSessions();
  const activeSessions = sessions.filter((session) => session.status === 'ACTIVE');
  const savedSessions = sessions.filter((session) => session.status !== 'ACTIVE');

  const onRefresh = async () => {
    setRefreshing(true);
    if (refetch) {
      await refetch();
    }
    setRefreshing(false);
  };

  const contentPlatformStyle = Platform.select({
    android: {
      paddingTop: insets.top,
      paddingLeft: insets.left,
      paddingRight: insets.right,
      paddingBottom: insets.bottom,
    },
    web: {
      paddingTop: Spacing.six,
      paddingBottom: Spacing.four,
    },
  });

  if (loading && !refreshing) {
    return (
      <ThemedView style={[styles.scrollView, styles.centerContent, { backgroundColor: theme.background }]}>
        <ActivityIndicator size="large" color="#0284c7" />
        <ThemedText style={{ marginTop: Spacing.two }} themeColor="textSecondary">
          Consultando sesiones en AWS...
        </ThemedText>
      </ThemedView>
    );
  }

  if (error && !refreshing) {
    return (
      <ThemedView style={[styles.scrollView, styles.centerContent, { backgroundColor: theme.background }]}>
        <ThemedText type="subtitle" style={{ color: '#f87171' }}>
          Error al consultar AWS
        </ThemedText>
        <ThemedText style={{ marginTop: Spacing.one, textAlign: 'center' }} themeColor="textSecondary">
          {error}
        </ThemedText>
      </ThemedView>
    );
  }

  return (
    <ThemedView style={[styles.scrollView, { backgroundColor: theme.background }]}>
      <ThemedView style={[styles.container, contentPlatformStyle]}>
        <ThemedView style={styles.titleContainer}>
          <ThemedText type="subtitle">Sesiones VR</ThemedText>
          <ThemedText style={styles.centerText} themeColor="textSecondary">
            AWS • {activeSessions.length} activa(s) · {savedSessions.length} finalizada(s)
          </ThemedText>
        </ThemedView>

        <ScrollView
          contentContainerStyle={styles.listContainer}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#0284c7" />
          }
        >
          <ThemedText type="subtitle">Sesiones activas ({activeSessions.length})</ThemedText>
          {activeSessions.map((item) => (
            <ThemedView key={item.session_id} type="backgroundElement" style={styles.card}>
              <View style={styles.cardHeader}>
                <ThemedText style={styles.cardTitle}>{item.session_id}</ThemedText>
                <ThemedText style={[styles.badge, { color: '#4ade80' }]}>ACTIVA</ThemedText>
              </View>
              <ThemedText style={styles.regularText}>Participante: {item.participante_id}</ThemedText>
              <ThemedText style={styles.regularText}>Eventos recibidos: {item.event_count ?? 0}</ThemedText>
            </ThemedView>
          ))}
          {activeSessions.length === 0 ? (
            <ThemedView type="backgroundElement" style={styles.emptyCard}>
              <ThemedText style={styles.emptyCardText}>No hay sesiones en curso.</ThemedText>
            </ThemedView>
          ) : null}

          <ThemedText type="subtitle" style={{ marginTop: Spacing.three }}>
            Sesiones finalizadas ({savedSessions.length})
          </ThemedText>
          {savedSessions.map((item) => {
            const isHard = item.scene_config_id?.includes('HARD');
            const score = item.metricas?.score;
            const averageHeartRate = item.metricas?.avg_hr;
            const tenantId =
              typeof item.tenant_id === 'string' ? item.tenant_id : '';
            return (
              <ThemedView key={item.session_id} type="backgroundElement" style={styles.card}>
                <View style={styles.cardHeader}>
                  <ThemedText style={styles.cardTitle}>
                    {item.session_id}
                  </ThemedText>
                  <ThemedText style={[styles.badge, { color: isHard ? '#f87171' : '#4ade80' }]}>
                    {item.scene_config_id || 'Nivel Base'}
                  </ThemedText>
                </View>

                <ThemedText style={styles.regularText}>Experiencia: {item.experiencia || 'N/A'}</ThemedText>
                <ThemedText style={styles.regularText}>Duración: {item.duracion_seg ?? 0} seg</ThemedText>

                <View style={styles.metricsRow}>
                  {typeof score === 'number' && (
                    <ThemedText style={styles.scoreText}>
                      Puntaje: {score} pts
                    </ThemedText>
                  )}
                  {typeof averageHeartRate === 'number' && (
                    <ThemedText style={styles.hrText}>
                      FC Promedio: {averageHeartRate} bpm
                    </ThemedText>
                  )}
                </View>

                {tenantId ? (
                  <ThemedText style={styles.tenantFooter}>
                    Tenant: {tenantId}
                  </ThemedText>
                ) : null}
              </ThemedView>
            );
          })}
          {savedSessions.length === 0 ? (
            <ThemedView type="backgroundElement" style={styles.emptyCard}>
              <ThemedText style={styles.emptyCardText}>
                Las sesiones aparecerán aquí al finalizar en Unity.
              </ThemedText>
            </ThemedView>
          ) : null}
        </ScrollView>
      </ThemedView>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  scrollView: {
    flex: 1,
  },
  centerContent: {
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.four,
  },
  container: {
    maxWidth: MaxContentWidth,
    flexGrow: 1,
    alignSelf: 'center',
    width: '100%',
  },
  titleContainer: {
    gap: Spacing.one,
    alignItems: 'center',
    paddingHorizontal: Spacing.four,
    paddingVertical: Spacing.four,
  },
  centerText: {
    textAlign: 'center',
  },
  listContainer: {
    paddingHorizontal: Spacing.four,
    paddingBottom: Spacing.six,
    gap: Spacing.three,
  },
  card: {
    padding: Spacing.three,
    borderRadius: Spacing.two,
    gap: Spacing.one,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.one,
  },
  cardTitle: {
    color: '#38bdf8',
    fontWeight: 'bold',
    fontSize: 14,
  },
  badge: {
    fontSize: 12,
    fontWeight: 'bold',
  },
  regularText: {
    fontSize: 14,
  },
  metricsRow: {
    flexDirection: 'row',
    gap: Spacing.three,
    marginTop: Spacing.one,
    alignItems: 'center',
  },
  scoreText: {
    color: '#4ade80',
    fontWeight: 'bold',
    fontSize: 14,
  },
  hrText: {
    color: '#fbbf24',
    fontSize: 14,
  },
  tenantFooter: {
    color: '#64748b',
    fontSize: 11,
    marginTop: Spacing.one,
  },
  emptyCard: {
    padding: Spacing.five,
    borderRadius: Spacing.two,
    alignItems: 'center',
    marginTop: Spacing.four,
  },
  emptyCardTitle: {
    color: '#94a3b8',
    textAlign: 'center',
    fontWeight: 'bold',
    fontSize: 14,
  },
  emptyCardText: {
    color: '#64748b',
    textAlign: 'center',
    marginTop: Spacing.one,
    fontSize: 14,
  },
});
