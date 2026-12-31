import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, TouchableOpacity } from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { ShieldAlert, CheckCircle2, Clock, AlertTriangle, Play } from 'lucide-react-native';
import { useTheme } from '../../../app/hooks/useTheme';
import { apiClient } from '../../../app/api/api-client';
import { useAuthStore } from '../../../app/store/auth-store';
import { useOfflineStore } from '../../../app/store/offline-store';
import { Card } from '../../dashboard/components/WidgetCard';
import { formatPatrolTime } from '../../../app/utils/date-formatter';
import {
  MandatoryPatrolItem,
  MandatoryScheduleData,
  loadBestOfflineMandatorySchedule,
  reconcileScheduleWithOfflineQueue,
  saveCachedMandatorySchedule,
} from '../utils/mandatory-patrol-offline.util';

export type { MandatoryPatrolItem, MandatoryScheduleData };

export function MandatoryPatrolWidget() {
  const { colors } = useTheme();
  const navigation = useNavigation<any>();
  const user = useAuthStore((state) => state.user);
  const employeeId = user?.employeeId || (user as any)?.employee?.id;
  const offlineQueue = useOfflineStore((state) => state.queue);
  const isConnected = useOfflineStore((state) => state.isConnected);

  const [rawData, setRawData] = useState<MandatoryScheduleData | null>(() =>
    loadBestOfflineMandatorySchedule(employeeId),
  );
  const rawDataRef = useRef<MandatoryScheduleData | null>(rawData);
  rawDataRef.current = rawData;
  const [loading, setLoading] = useState(!rawData);

  const fetchSchedule = useCallback(async () => {
    try {
      setLoading((prev) => prev || !rawDataRef.current);
      if (!isConnected) {
        const offlineData = loadBestOfflineMandatorySchedule(employeeId);
        if (offlineData) {
          setRawData(offlineData);
        }
        return;
      }
      const res = await apiClient.get('/mandatory-patrols/me');
      if (res.data) {
        setRawData(res.data);
        saveCachedMandatorySchedule(employeeId, res.data);
      }
    } catch (err) {
      console.warn('[MandatoryPatrolWidget] Failed to fetch mandatory schedule, using offline cache:', err);
      const offlineData = loadBestOfflineMandatorySchedule(employeeId);
      if (offlineData) {
        setRawData(offlineData);
      }
    } finally {
      setLoading(false);
    }
  }, [employeeId, isConnected]);

  useFocusEffect(
    useCallback(() => {
      fetchSchedule();
    }, [fetchSchedule]),
  );

  // Re-fetch when connectivity returns after offline activity
  useEffect(() => {
    if (isConnected) {
      fetchSchedule();
    }
  }, [isConnected, fetchSchedule]);

  const data = useMemo(
    () => reconcileScheduleWithOfflineQueue(rawData, offlineQueue),
    [rawData, offlineQueue],
  );

  const handleStartPatrol = (item?: MandatoryPatrolItem) => {
    navigation.navigate('Dashboard', {
      screen: 'PatrolTab',
      params: {
        assignmentId: data?.assignment?.id,
        mandatoryPatrolConfigId: item?.configId || undefined,
        mandatoryPatrolInstanceId: item?.id || undefined,
      },
    });
  };

  if (loading && !data) {
    return (
      <Card style={styles.card}>
        <ActivityIndicator size="small" color={colors.primary} />
      </Card>
    );
  }

  if (!data || !data.hasAssignment || !data.mandatoryPatrols || data.mandatoryPatrols.length === 0) {
    return null;
  }

  const formatTime = (dateStr: string) => {
    return formatPatrolTime(dateStr, undefined, false);
  };

  const getStatusBadge = (item: MandatoryPatrolItem) => {
    switch (item.status) {
      case 'COMPLETED':
        return (
          <View style={[styles.badge, { backgroundColor: '#10B98122' }]}>
            <CheckCircle2 size={12} color="#10B981" style={{ marginRight: 4 }} />
            <Text style={[styles.badgeText, { color: '#10B981' }]}>COMPLETED</Text>
          </View>
        );
      case 'DUE':
        return (
          <View style={[styles.badge, { backgroundColor: '#EF444422' }]}>
            <ShieldAlert size={12} color="#EF4444" style={{ marginRight: 4 }} />
            <Text style={[styles.badgeText, { color: '#EF4444', fontWeight: '900' }]}>PATROL DUE NOW</Text>
          </View>
        );
      case 'MISSED':
        return (
          <View style={[styles.badge, { backgroundColor: '#F59E0B22' }]}>
            <AlertTriangle size={12} color="#F59E0B" style={{ marginRight: 4 }} />
            <Text style={[styles.badgeText, { color: '#F59E0B' }]}>MISSED</Text>
          </View>
        );
      default:
        return (
          <View style={[styles.badge, { backgroundColor: colors.border + '66' }]}>
            <Clock size={12} color={colors.textSecondary} style={{ marginRight: 4 }} />
            <Text style={[styles.badgeText, { color: colors.textSecondary }]}>UPCOMING</Text>
          </View>
        );
    }
  };

  return (
    <View style={styles.container}>
      <Text style={[styles.sectionTitle, { color: colors.text }]}>MANDATORY PATROL SCHEDULE</Text>

      <Card style={styles.card}>
        {/* Header Shift Info */}
        <View style={[styles.shiftHeader, { borderColor: colors.border }]}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.shiftName, { color: colors.text }]}>
              {data.assignment?.shiftName || 'Current Shift'}
            </Text>
            <Text style={[styles.siteName, { color: colors.textSecondary }]}>
              {data.assignment?.siteName} • {data.assignment?.shiftStartTime} - {data.assignment?.shiftEndTime}
            </Text>
          </View>
          <View style={[styles.typePill, { backgroundColor: colors.primary + '18' }]}>
            <Text style={[styles.typePillText, { color: colors.primary }]}>
              {data.mandatoryPatrols.length} Mandatory Patrol{data.mandatoryPatrols.length === 1 ? '' : 's'}
            </Text>
          </View>
        </View>

        {/* Patrol Items List */}
        {data.mandatoryPatrols.map((item, idx) => {
          const isDue = item.status === 'DUE';
          const isCompleted = item.status === 'COMPLETED';

          return (
            <View
              key={item.id || `${item.configId || idx}`}
              style={[
                styles.patrolRow,
                { borderColor: colors.border },
                isDue && { backgroundColor: '#EF44440C', borderColor: '#EF444444', borderWidth: 1, borderRadius: 8 },
              ]}
            >
              <View style={styles.leftCol}>
                <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 4 }}>
                  <Text style={[styles.patrolTitle, { color: colors.text }]}>
                    Mandatory Patrol {idx + 1}
                  </Text>
                  {getStatusBadge(item)}
                </View>

                <Text style={[styles.windowText, { color: colors.textSecondary }]}>
                  Required: {formatTime(item.scheduledAt)} ({formatTime(item.windowStart)} - {formatTime(item.windowEnd)})
                </Text>

                {isCompleted && item.completedAt && (
                  <Text style={[styles.completedTime, { color: '#10B981' }]}>
                    Completed at {formatTime(item.completedAt)}
                  </Text>
                )}
              </View>

              {isDue && (
                <TouchableOpacity
                  style={[styles.patrolActionBtn, { backgroundColor: '#EF4444' }]}
                  onPress={() => handleStartPatrol(item)}
                >
                  <Play size={12} color="#fff" fill="#fff" />
                  <Text style={styles.patrolActionText}>Patrol</Text>
                </TouchableOpacity>
              )}
            </View>
          );
        })}
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginVertical: 12,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '800',
    marginBottom: 8,
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  card: {
    padding: 16,
  },
  shiftHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingBottom: 12,
    marginBottom: 12,
    borderBottomWidth: 1,
  },
  shiftName: {
    fontSize: 15,
    fontWeight: '800',
  },
  siteName: {
    fontSize: 12,
    marginTop: 2,
  },
  typePill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  typePillText: {
    fontSize: 11,
    fontWeight: '700',
  },
  patrolRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    paddingHorizontal: 8,
    borderBottomWidth: 1,
  },
  leftCol: {
    flex: 1,
  },
  patrolTitle: {
    fontSize: 14,
    fontWeight: '700',
    marginRight: 8,
  },
  windowText: {
    fontSize: 12,
    marginTop: 2,
  },
  completedTime: {
    fontSize: 11,
    fontWeight: '700',
    marginTop: 3,
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 8,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '800',
  },
  patrolActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    marginLeft: 8,
  },
  patrolActionText: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '800',
  },
});
