import { apiClient } from '../../../app/api/api-client';
import { PatrolSession } from '../../dashboard/types';

export const patrolApi = {
  authorizeStartPatrol: async (assignmentId?: string): Promise<{ faceAuthToken: string }> => {
    const res = (await apiClient.post('/patrol-sessions/authorize-start', { assignmentId })) as any;
    return res.data;
  },

  startPatrol: async (
    assignmentId?: string,
    resolveExistingPatrol?: boolean,
    startedAt?: string,
    faceAuthToken?: string,
    mandatoryPatrolConfigId?: string,
  ): Promise<PatrolSession> => {
    const res = (await apiClient.post('/patrol-sessions/start', {
      assignmentId,
      resolveExistingPatrol,
      startedAt,
      faceAuthToken,
      ...(mandatoryPatrolConfigId ? { mandatoryPatrolConfigId } : {}),
    })) as any;
    return res.data;
  },

  pausePatrol: async (id: string): Promise<PatrolSession> => {
    const res = (await apiClient.patch(`/patrol-sessions/${id}/pause`, {})) as any;
    return res.data;
  },

  resumePatrol: async (id: string): Promise<PatrolSession> => {
    const res = (await apiClient.patch(`/patrol-sessions/${id}/resume`, {})) as any;
    return res.data;
  },

  completePatrol: async (
    id: string,
    remarks?: string,
    endedAt?: string,
    mandatoryPatrolConfigId?: string,
    mandatoryPatrolInstanceId?: string,
  ): Promise<PatrolSession> => {
    const res = (await apiClient.patch(`/patrol-sessions/${id}/complete`, {
      remarks,
      endedAt,
      ...(mandatoryPatrolConfigId ? { mandatoryPatrolConfigId } : {}),
      ...(mandatoryPatrolInstanceId ? { mandatoryPatrolInstanceId } : {}),
    })) as any;
    return res.data;
  },

  cancelPatrol: async (id: string): Promise<any> => {
    const res = (await apiClient.post(`/patrol-sessions/${id}/cancel`, {})) as any;
    return res.data;
  },

  scanCheckpoint: async (
    gateId: string,
    remarks?: string,
    status?: string,
    images?: string[],
    latitude?: number,
    longitude?: number,
    subTaskResponses?: Array<{ gateSubTaskId: string; answer: 'YES' | 'NO'; remarks?: string; images?: string[]; answeredAt?: string }>,
    patrolSessionId?: string,
    scannedAt?: string,
    completedAt?: string,
  ): Promise<any> => {
    const res = (await apiClient.post('/patrol-checkpoints/scan', {
      gateId,
      patrolSessionId,
      remarks,
      status,
      images,
      latitude,
      longitude,
      scannedAt,
      completedAt,
      subTaskResponses,
    })) as any;
    return res.data;
  },

  authorizeManagerScan: async (gateId: string): Promise<{ checkpoint: any; patrolSession: PatrolSession }> => {
    const res = (await apiClient.post('/patrol-checkpoints/authorize-scan', { gateId })) as any;
    return res.data;
  },
};
