import { offlineSyncEngine } from '../src/app/services/offline-sync-engine';
import { useOfflineStore } from '../src/app/store/offline-store';
import { useAuthStore } from '../src/app/store/auth-store';
import { tokenManager } from '../src/app/utils/token-manager';
import { apiClient } from '../src/app/api/api-client';
import { sqliteDb } from '../src/app/database/sqlite-db';
import {
  buildScheduleFromCachedAssignment,
  clearCachedMandatorySchedules,
  loadBestOfflineMandatorySchedule,
  loadCachedMandatorySchedule,
  reconcileScheduleWithOfflineQueue,
  saveCachedMandatorySchedule,
} from '../src/modules/patrol/utils/mandatory-patrol-offline.util';

jest.mock('../src/app/api/api-client');

describe('Mobile Employee-Specific Mandatory Patrols & Offline Sync', () => {
  const empAUser = {
    id: 'user-emp-a',
    email: 'empa@kaizen.com',
    role: 'SECURITY',
    employeeId: 'emp-a',
    employee: { id: 'emp-a', name: 'Employee A', clientId: 'client-rt11' },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    clearCachedMandatorySchedules();
    await sqliteDb.clearTable('assignments');
    await useOfflineStore.getState().clearQueue();
    useOfflineStore.setState({ sessionMappings: {}, isConnected: true });

    tokenManager.saveSession({
      accessToken: 'jwt-a',
      refreshToken: 'refresh-a',
      user: empAUser as any,
    });
    useAuthStore.setState({
      isAuthenticated: true,
      isLoading: false,
      user: empAUser as any,
    });
  });

  test('Scenarios 16 & 20: Offline cache stores employee-specific schedules and isolates schedules between employees', async () => {
    // Employee A has 2 timings (11:00, 18:00), while Employee B has only 1 (14:00)
    saveCachedMandatorySchedule('emp-a', {
      hasAssignment: true,
      assignment: { id: 'asg-a', siteName: 'RT 11', shiftName: 'Day', shiftStartTime: '08:00', shiftEndTime: '20:00' },
      mandatoryPatrols: [
        {
          id: 'inst-a-1',
          sequence: 1,
          configId: 'cfg-1100',
          scheduledAt: '2026-12-07T07:00:00.000Z',
          windowStart: '2026-12-07T06:45:00.000Z',
          windowEnd: '2026-12-07T07:15:00.000Z',
          status: 'UPCOMING',
        },
        {
          id: 'inst-a-3',
          sequence: 3,
          configId: 'cfg-1800',
          scheduledAt: '2026-12-07T14:00:00.000Z',
          windowStart: '2026-12-07T13:45:00.000Z',
          windowEnd: '2026-12-07T14:15:00.000Z',
          status: 'UPCOMING',
        },
      ],
    });

    saveCachedMandatorySchedule('emp-b', {
      hasAssignment: true,
      assignment: { id: 'asg-b', siteName: 'RT 11', shiftName: 'Day', shiftStartTime: '08:00', shiftEndTime: '20:00' },
      mandatoryPatrols: [
        {
          id: 'inst-b-2',
          sequence: 2,
          configId: 'cfg-1400',
          scheduledAt: '2026-12-07T10:00:00.000Z',
          windowStart: '2026-12-07T09:45:00.000Z',
          windowEnd: '2026-12-07T10:15:00.000Z',
          status: 'UPCOMING',
        },
      ],
    });

    const cachedA = loadCachedMandatorySchedule('emp-a');
    const cachedB = loadCachedMandatorySchedule('emp-b');

    expect(cachedA?.mandatoryPatrols).toHaveLength(2);
    expect(cachedA?.mandatoryPatrols.map((p) => p.configId)).toEqual(['cfg-1100', 'cfg-1800']);

    expect(cachedB?.mandatoryPatrols).toHaveLength(1);
    expect(cachedB?.mandatoryPatrols.map((p) => p.configId)).toEqual(['cfg-1400']);
  });

  test('Scenario 16: Fallback builds offline schedule strictly from cached assignment mandatoryPatrols', () => {
    const mockAssignment: any = {
      id: 'asg-b',
      useCustomMandatoryPatrols: true,
      site: { id: 's1', name: 'RT 11' },
      shift: { id: 'sh1', name: 'Day Shift', startTime: '08:00', endTime: '20:00', isActive: true },
      patrolRoute: { id: 'r1', name: 'Main Route' },
      mandatoryPatrols: [
        { id: 'cfg-1400', sequence: 2, requiredTime: '14:00', windowBefore: 15, windowAfter: 15 },
      ],
    };

    sqliteDb.insertSync('assignments', 'active_list', [mockAssignment]);

    const nowDue = new Date();
    nowDue.setHours(14, 5, 0, 0);

    const built = buildScheduleFromCachedAssignment(mockAssignment, nowDue);
    expect(built?.mandatoryPatrols).toHaveLength(1);
    expect(built?.mandatoryPatrols[0].configId).toBe('cfg-1400');
    expect(built?.mandatoryPatrols[0].status).toBe('DUE');

    const loaded = loadBestOfflineMandatorySchedule('emp-b', nowDue);
    expect(loaded?.mandatoryPatrols).toHaveLength(1);
    expect(loaded?.mandatoryPatrols[0].configId).toBe('cfg-1400');
  });

  test('Scenarios 17 & 18: Offline completion updates ONLY matching mandatory patrol card and syncs with preserved schedule ID', async () => {
    const scheduleData = {
      hasAssignment: true,
      assignment: { id: 'asg-a', siteName: 'RT 11', shiftName: 'Day' },
      mandatoryPatrols: [
        {
          id: 'inst-a-1',
          sequence: 1,
          configId: 'cfg-1100',
          scheduledAt: '2026-12-07T07:00:00.000Z',
          windowStart: '2026-12-07T06:45:00.000Z',
          windowEnd: '2026-12-07T07:15:00.000Z',
          status: 'DUE' as const,
        },
        {
          id: 'inst-a-3',
          sequence: 3,
          configId: 'cfg-1800',
          scheduledAt: '2026-12-07T14:00:00.000Z',
          windowStart: '2026-12-07T13:45:00.000Z',
          windowEnd: '2026-12-07T14:15:00.000Z',
          status: 'UPCOMING' as const,
        },
      ],
    };

    const offlineSessionId = 'offline-session-1795000000000-111';
    const endedAt = '2026-12-07T07:06:00.000Z';

    await useOfflineStore.getState().enqueue(
      '/patrol-sessions/start',
      'POST',
      {
        assignmentId: 'asg-a',
        startedAt: '2026-12-07T07:00:00.000Z',
        offlineSessionId,
        mandatoryPatrolConfigId: 'cfg-1100',
        mandatoryPatrolInstanceId: 'inst-a-1',
      },
      offlineSessionId,
    );

    await useOfflineStore.getState().enqueue(
      `/patrol-sessions/${offlineSessionId}/complete`,
      'PATCH',
      {
        assignmentId: 'asg-a',
        remarks: 'Completed Patrol Sweep.',
        endedAt,
        offlineSessionId,
        mandatoryPatrolConfigId: 'cfg-1100',
        mandatoryPatrolInstanceId: 'inst-a-1',
      },
      offlineSessionId,
    );

    // Offline UI reconciliation marks ONLY cfg-1100 COMPLETED and leaves cfg-1800 UPCOMING
    const reconciled = reconcileScheduleWithOfflineQueue(
      scheduleData,
      useOfflineStore.getState().queue,
      new Date('2026-12-07T07:07:00.000Z'),
    );

    expect(reconciled?.mandatoryPatrols[0].status).toBe('COMPLETED');
    expect(reconciled?.mandatoryPatrols[0].completedAt).toBe(endedAt);
    expect(reconciled?.mandatoryPatrols[1].status).toBe('UPCOMING');

    // Offline sync preserves mandatoryPatrolConfigId & mandatoryPatrolInstanceId when sending to backend
    (apiClient.request as jest.Mock)
      .mockResolvedValueOnce({ success: true, data: { id: 'server-session-99' } })
      .mockResolvedValueOnce({ success: true, data: { id: 'server-session-99', status: 'COMPLETED' } });

    await offlineSyncEngine.sync();

    expect(apiClient.request).toHaveBeenCalledTimes(2);
    expect(apiClient.request).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        url: '/patrol-sessions/start',
        method: 'POST',
        data: expect.objectContaining({
          assignmentId: 'asg-a',
          mandatoryPatrolConfigId: 'cfg-1100',
        }),
      }),
    );
    expect(apiClient.request).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        url: '/patrol-sessions/server-session-99/complete',
        method: 'PATCH',
        data: expect.objectContaining({
          endedAt,
          mandatoryPatrolConfigId: 'cfg-1100',
          mandatoryPatrolInstanceId: 'inst-a-1',
        }),
      }),
    );
    expect(useOfflineStore.getState().queue).toHaveLength(0);
  });
});
