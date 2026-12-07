import { useMutation, useQueryClient } from '@tanstack/react-query';
import { patrolApi } from '../api/patrol.api';
import { usePatrolStore } from '../store/patrol-store';
import { useOfflineStore } from '../../../app/store/offline-store';
import { useAuthStore } from '../../../app/store/auth-store';
import { useActiveAssignments } from '../../assignment/hooks/useAssignment';
import { PatrolSession } from '../../dashboard/types';
import {
  loadBestOfflineMandatorySchedule,
  reconcileScheduleWithOfflineQueue,
} from '../utils/mandatory-patrol-offline.util';

export function usePatrol() {
  const queryClient = useQueryClient();
  const isConnected = useOfflineStore((state) => state.isConnected);
  const { data: assignmentsList } = useActiveAssignments();
  const assignments = assignmentsList || [];

  const { startSession, pauseSession, resumeSession, scanGate, completeSession } = usePatrolStore();

  const startMutation = useMutation<
    PatrolSession,
    Error,
    | {
        assignmentId?: string;
        resolveExistingPatrol?: boolean;
        mandatoryPatrolConfigId?: string;
        mandatoryPatrolInstanceId?: string;
      }
    | string
    | undefined
  >({
    mutationFn: async (args) => {
      const assignmentId = typeof args === 'string' ? args : args?.assignmentId;
      const resolveExistingPatrol = typeof args === 'object' ? args?.resolveExistingPatrol : undefined;
      let mandatoryPatrolConfigId = typeof args === 'object' ? args?.mandatoryPatrolConfigId : undefined;
      let mandatoryPatrolInstanceId = typeof args === 'object' ? args?.mandatoryPatrolInstanceId : undefined;
      const startedAt = new Date().toISOString();

      // If no explicit schedule ID was passed (e.g. started from Dashboard), resolve unambiguously if single DUE item exists
      if (!mandatoryPatrolConfigId && !mandatoryPatrolInstanceId) {
        const user = useAuthStore.getState().user;
        const empId = user?.employeeId || (user as any)?.employee?.id;
        const offlineSchedule = reconcileScheduleWithOfflineQueue(
          loadBestOfflineMandatorySchedule(empId),
          useOfflineStore.getState().queue,
        );
        if (
          offlineSchedule?.hasAssignment &&
          (!assignmentId || offlineSchedule.assignment?.id === assignmentId)
        ) {
          const dueItems = (offlineSchedule.mandatoryPatrols || []).filter(
            (p) => p.status === 'DUE',
          );
          if (dueItems.length === 1) {
            mandatoryPatrolConfigId = dueItems[0].configId || undefined;
            mandatoryPatrolInstanceId = dueItems[0].id || undefined;
          }
        }
      }

      if (!isConnected) {
        // Resolve exact target assignment by ID from cached active assignments list
        const targetAssignment = assignmentId
          ? assignments.find((a: any) => a.id === assignmentId)
          : assignments[0];

        if (assignmentId && !targetAssignment) {
          throw new Error(
            'This patrol route is not available offline. Please connect to the internet and refresh your assignments.',
          );
        }

        const offlineSessionId = `offline-session-${Date.now()}-${Math.floor(Math.random() * 900) + 100}`;
        const tempSession: PatrolSession = {
          id: offlineSessionId,
          clientId: targetAssignment?.clientId || (targetAssignment as any)?.site?.clientId || 'offline-client',
          assignmentId: targetAssignment?.id || assignmentId || 'offline-assignment',
          patrolCode: `PTS-${Math.floor(Math.random() * 90000) + 10000}`,
          status: 'IN_PROGRESS',
          startedAt,
          endedAt: null,
          pauseCount: 0,
          totalDuration: null,
          remarks: null,
          mandatoryPatrolConfigId: mandatoryPatrolConfigId || null,
          mandatoryPatrolInstanceId: mandatoryPatrolInstanceId || null,
          assignment: targetAssignment || undefined,
        };
        await useOfflineStore.getState().enqueue(
          '/patrol-sessions/start',
          'POST',
          {
            assignmentId,
            resolveExistingPatrol,
            startedAt,
            offlineSessionId,
            ...(mandatoryPatrolConfigId ? { mandatoryPatrolConfigId } : {}),
            ...(mandatoryPatrolInstanceId ? { mandatoryPatrolInstanceId } : {}),
          },
          offlineSessionId,
        );
        return tempSession;
      }
      const created = await patrolApi.startPatrol(
        assignmentId,
        resolveExistingPatrol,
        startedAt,
        undefined,
        mandatoryPatrolConfigId,
      );
      return {
        ...created,
        mandatoryPatrolConfigId: created.mandatoryPatrolConfigId || mandatoryPatrolConfigId || null,
        mandatoryPatrolInstanceId: mandatoryPatrolInstanceId || null,
      };
    },
    onSuccess: async (data) => {
      await startSession(data);
      queryClient.invalidateQueries({ queryKey: ['patrol-session'] });
      queryClient.invalidateQueries({ queryKey: ['patrol-sessions'] });
      queryClient.invalidateQueries({ queryKey: ['active-assignments'] });
    },
  });

  const pauseMutation = useMutation<PatrolSession, Error, string>({
    mutationFn: async (id) => {
      const activeSessionId = id || usePatrolStore.getState().activeSession?.id || 'temp-active-session';
      if (!isConnected) {
        await useOfflineStore.getState().enqueue(`/patrol-sessions/${activeSessionId}/pause`, 'PATCH', { offlineSessionId: activeSessionId }, activeSessionId);
        return {} as PatrolSession;
      }
      return patrolApi.pausePatrol(activeSessionId);
    },
    onSuccess: async () => {
      await pauseSession();
      queryClient.invalidateQueries({ queryKey: ['patrol-session', 'current'] });
    },
  });

  const resumeMutation = useMutation<PatrolSession, Error, string>({
    mutationFn: async (id) => {
      const activeSessionId = id || usePatrolStore.getState().activeSession?.id || 'temp-active-session';
      if (!isConnected) {
        await useOfflineStore.getState().enqueue(`/patrol-sessions/${activeSessionId}/resume`, 'PATCH', { offlineSessionId: activeSessionId }, activeSessionId);
        return {} as PatrolSession;
      }
      return patrolApi.resumePatrol(activeSessionId);
    },
    onSuccess: async () => {
      await resumeSession();
      queryClient.invalidateQueries({ queryKey: ['patrol-session', 'current'] });
    },
  });

  const completeMutation = useMutation<PatrolSession, Error, { id: string; remarks?: string }>({
    mutationFn: async ({ id, remarks }) => {
      const endedAt = new Date().toISOString();
      const activeSession = usePatrolStore.getState().activeSession;
      const activeSessionId = id || activeSession?.id || 'temp-active-session';
      let mandatoryPatrolConfigId = activeSession?.mandatoryPatrolConfigId || undefined;
      let mandatoryPatrolInstanceId = activeSession?.mandatoryPatrolInstanceId || undefined;

      if (!mandatoryPatrolConfigId && !mandatoryPatrolInstanceId) {
        const user = useAuthStore.getState().user;
        const empId = user?.employeeId || (user as any)?.employee?.id;
        const offlineSchedule = reconcileScheduleWithOfflineQueue(
          loadBestOfflineMandatorySchedule(empId),
          useOfflineStore.getState().queue,
        );
        if (
          offlineSchedule?.hasAssignment &&
          (!activeSession?.assignmentId || offlineSchedule.assignment?.id === activeSession.assignmentId)
        ) {
          const compMs = new Date(endedAt).getTime();
          const matching = (offlineSchedule.mandatoryPatrols || []).filter((p) => {
            if (p.status === 'COMPLETED') return false;
            const wStart = new Date(p.windowStart).getTime() - 10 * 60 * 1000;
            const wEnd = new Date(p.windowEnd).getTime();
            return compMs >= wStart && compMs <= wEnd;
          });
          if (matching.length === 1) {
            mandatoryPatrolConfigId = matching[0].configId || undefined;
            mandatoryPatrolInstanceId = matching[0].id || undefined;
          }
        }
      }

      if (!isConnected) {
        await useOfflineStore.getState().enqueue(
          `/patrol-sessions/${activeSessionId}/complete`,
          'PATCH',
          {
            remarks,
            endedAt,
            offlineSessionId: activeSessionId,
            ...(activeSession?.assignmentId ? { assignmentId: activeSession.assignmentId } : {}),
            ...(mandatoryPatrolConfigId ? { mandatoryPatrolConfigId } : {}),
            ...(mandatoryPatrolInstanceId ? { mandatoryPatrolInstanceId } : {}),
          },
          activeSessionId,
        );
        return {} as PatrolSession;
      }
      return patrolApi.completePatrol(
        activeSessionId,
        remarks,
        endedAt,
        mandatoryPatrolConfigId,
        mandatoryPatrolInstanceId,
      );
    },
    onSuccess: async () => {
      await completeSession();
      queryClient.invalidateQueries({ queryKey: ['patrol-session', 'current'] });
      queryClient.invalidateQueries({ queryKey: ['patrol-session', 'history'] });
    },
  });

  const scanMutation = useMutation<
    any,
    Error,
    {
      gateId: string;
      remarks?: string;
      status?: string;
      images?: string[];
      latitude?: number;
      longitude?: number;
      subTaskResponses?: Array<{
        gateSubTaskId: string;
        answer: 'YES' | 'NO';
        remarks?: string;
        images?: string[];
        answeredAt?: string;
      }>;
      scannedAt?: string;
      completedAt?: string;
    }
  >({
    mutationFn: async ({
      gateId,
      remarks,
      status,
      images,
      latitude,
      longitude,
      subTaskResponses,
      scannedAt: customScannedAt,
      completedAt: customCompletedAt,
    }) => {
      const currentSessionId =
        usePatrolStore.getState().activeSession?.id || 'temp-active-session';
      const storeScanTime =
        usePatrolStore.getState().checkpointScanTimes?.[gateId];
      const completedAt = customCompletedAt || new Date().toISOString();
      const scannedAt = customScannedAt || storeScanTime || completedAt;
      const formattedResponses = subTaskResponses?.map((st) => ({
        ...st,
        answeredAt: st.answeredAt || completedAt,
      }));

      if (!isConnected) {
        await useOfflineStore.getState().enqueue(
          '/patrol-checkpoints/scan',
          'POST',
          {
            gateId,
            patrolSessionId: currentSessionId,
            offlineSessionId: currentSessionId,
            remarks,
            status,
            images,
            latitude,
            longitude,
            scannedAt,
            completedAt,
            subTaskResponses: formattedResponses,
          },
          currentSessionId,
        );
        return { success: true };
      }
      return patrolApi.scanCheckpoint(
        gateId,
        remarks,
        status,
        images,
        latitude,
        longitude,
        formattedResponses,
        currentSessionId,
        scannedAt,
        completedAt,
      );
    },
    onSuccess: async (data, variables) => {
      if (data?.patrolSession) {
        await startSession(data.patrolSession);
      }
      await scanGate(variables.gateId);
      queryClient.invalidateQueries({ queryKey: ['patrol-session'] });
      queryClient.invalidateQueries({ queryKey: ['patrol-sessions'] });
    },
  });

  const cancelMutation = useMutation<any, Error, { id: string }>({
    mutationFn: async ({ id }) => {
      const activeSessionId = id || usePatrolStore.getState().activeSession?.id || 'temp-active-session';
      if (!isConnected) {
        await useOfflineStore.getState().enqueue(`/patrol-sessions/${activeSessionId}/cancel`, 'POST', { offlineSessionId: activeSessionId }, activeSessionId);
        return { success: true };
      }
      return patrolApi.cancelPatrol(activeSessionId);
    },
    onSuccess: async () => {
      await completeSession();
      queryClient.invalidateQueries({ queryKey: ['patrol-session'] });
      queryClient.invalidateQueries({ queryKey: ['patrol-sessions'] });
      queryClient.invalidateQueries({ queryKey: ['active-assignments'] });
    },
  });

  return {
    startPatrol: startMutation.mutateAsync,
    isStarting: startMutation.isPending,
    pausePatrol: pauseMutation.mutateAsync,
    isPausing: pauseMutation.isPending,
    resumePatrol: resumeMutation.mutateAsync,
    isResuming: resumeMutation.isPending,
    completePatrol: completeMutation.mutateAsync,
    isCompleting: completeMutation.isPending,
    cancelPatrol: cancelMutation.mutateAsync,
    isCancelling: cancelMutation.isPending,
    scanCheckpoint: scanMutation.mutateAsync,
    isScanning: scanMutation.isPending,
  };
}
