import { apiClient, authClient } from '../api/api-client';
import { useOfflineStore, OfflineMutation } from '../store/offline-store';
import { QueryClient } from '@tanstack/react-query';
import { usePatrolStore } from '../../modules/patrol/store/patrol-store';
import { useAuthStore } from '../store/auth-store';
import { tokenManager } from '../utils/token-manager';
import { attendanceService } from '../../modules/attendance/services/attendance-service';

const MAX_RETRIES = 3;

export class OfflineSyncEngine {
  private static instance: OfflineSyncEngine;
  private isLocked = false;
  private syncPromise: Promise<void> | null = null;
  private queryClient: QueryClient | null = null;
  private retryTimer: any = null;

  private constructor() {}

  public static getInstance(): OfflineSyncEngine {
    if (!OfflineSyncEngine.instance) {
      OfflineSyncEngine.instance = new OfflineSyncEngine();
    }
    return OfflineSyncEngine.instance;
  }

  public setQueryClient(client: QueryClient) {
    this.queryClient = client;
  }

  private scheduleRetry(delayMs: number) {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.sync();
    }, delayMs);
  }

  private async attemptTokenRefresh(): Promise<boolean> {
    const refreshToken = tokenManager.getRefreshToken();
    if (!refreshToken) return false;

    try {
      const response: any = await authClient.post('/auth/refresh', { refreshToken });
      const authData = response?.data?.data || response?.data || response;
      const { accessToken: newAccessToken, refreshToken: newRefreshToken, user } = authData;

      if (newAccessToken) {
        tokenManager.setAccessToken(newAccessToken);
        if (newRefreshToken) {
          tokenManager.setRefreshToken(newRefreshToken);
        }
        if (user) {
          tokenManager.setUserSession(user);
          useAuthStore.getState().setAuth(user);
        }
        return true;
      }
      return false;
    } catch (err: any) {
      console.warn('[OfflineSyncEngine] Token auto-refresh during sync failed:', err.message);
      return false;
    }
  }

  public async sync(): Promise<void> {
    // Single-Flight Guard: If sync is already in progress, return the existing Promise
    if (this.syncPromise) {
      return this.syncPromise;
    }

    this.syncPromise = this.executeSync();
    try {
      await this.syncPromise;
    } finally {
      this.syncPromise = null;
    }
  }

  private async executeSync(): Promise<void> {
    const store = useOfflineStore.getState();
    const { isConnected, setSyncing, setLastSyncTime, dequeue, updateMutationStatus, setSessionMapping } = store;
    const { isAuthenticated, isLoading: isAuthLoading, user: currentUser } = useAuthStore.getState();
    const accessToken = tokenManager.getAccessToken();

    // Guard 1: Basic pre-conditions
    if (!isConnected || this.isLocked) {
      return;
    }

    // Guard 2: Auth Hydration Guard
    if (isAuthLoading) {
      console.log('[OfflineSyncEngine] Auth state is hydrating. Deferring sync.');
      return;
    }

    // Guard 3: Authentication Guard
    if (!isAuthenticated || !accessToken || !currentUser) {
      console.log('[OfflineSyncEngine] User unauthenticated or token missing. Sync paused.');
      return;
    }

    this.isLocked = true;
    setSyncing(true);

    try {
      // -------------------------------------------------------------
      // 1. Synchronize Pending Attendance Records
      // -------------------------------------------------------------
      const currentEmpId = currentUser.employeeId || (currentUser as any)?.employee?.id;
      if (currentEmpId) {
        try {
          await attendanceService.syncAllPendingAttendance(currentEmpId);
        } catch (attErr: any) {
          console.warn('[OfflineSyncEngine] Attendance sync notice:', attErr.message);
        }
      }

      // -------------------------------------------------------------
      // 2. Synchronize Offline Mutation Queue (Patrols, Scans, Snags)
      // -------------------------------------------------------------
      await store.loadQueue();
      const queueSnapshot = useOfflineStore.getState().queue;

      if (queueSnapshot.length === 0) {
        return;
      }

      const sessionMappings = { ...useOfflineStore.getState().sessionMappings };
      console.log(`[OfflineSyncEngine] Initiating sync for ${queueSnapshot.length} items (Authenticated User: ${currentUser.email})...`);

      const attemptedThisRun = new Set<string>();

      while (true) {
        const liveQueue = useOfflineStore.getState().queue;
        if (liveQueue.length === 0) break;

        // Find the next runnable mutation in liveQueue
        let itemToProcess: OfflineMutation | null = null;

        for (const item of liveQueue) {
          // Do not retry items already attempted in this pass
          if (attemptedThisRun.has(item.id)) {
            continue;
          }

          // Skip permanently failed items that exhausted retries
          if (item.retryCount >= MAX_RETRIES) {
            continue;
          }

          // Skip items whose scheduled exponential backoff has not elapsed yet
          if (item.nextRetryAt && item.nextRetryAt > Date.now()) {
            continue;
          }

          // Guard 4: Queue Ownership & Tenant Guard
          if (item.isLegacyUnowned) {
            continue;
          }

          const itemOwnerUserId = item.ownerUserId || item.userId;
          const itemOwnerEmpId = item.ownerEmployeeId || item.employeeId;
          const currentUserEmpId = currentUser.employeeId || (currentUser as any)?.employee?.id;

          const isUserMatch =
            (itemOwnerUserId && itemOwnerUserId === currentUser.id) ||
            (itemOwnerEmpId && itemOwnerEmpId === currentUserEmpId);

          if (!isUserMatch) {
            continue;
          }

          const itemOwnerClientId = item.ownerClientId;
          const currentUserClientId = (currentUser as any)?.clientId || (currentUser as any)?.client?.id;
          if (itemOwnerClientId && currentUserClientId && itemOwnerClientId !== currentUserClientId) {
            continue;
          }

          // Determine correlation ID for this item (from property, payload, or URL path)
          let itemOfflineId =
            item.offlineSessionId ||
            item.data?.offlineSessionId ||
            item.data?.patrolSessionId;

          if (!itemOfflineId && item.url.includes('/patrol-sessions/')) {
            const urlParts = item.url.split('?')[0].split('/');
            const sessionIndex = urlParts.indexOf('patrol-sessions');
            if (sessionIndex !== -1 && urlParts[sessionIndex + 1] && urlParts[sessionIndex + 1] !== 'start') {
              itemOfflineId = urlParts[sessionIndex + 1];
            }
          }

          if (!itemOfflineId) {
            const match = item.url.match(/(offline-session-\d+-\d+)/);
            if (match) {
              itemOfflineId = match[1];
            }
          }

          const isStartMutation = item.url.endsWith('/patrol-sessions/start');
          const isCompleteMutation = item.url.includes('/complete');
          const isScanMutation = item.url.includes('/patrol-checkpoints/scan');

          // Resolve server session ID if mapped
          let mappedServerSessionId = itemOfflineId ? sessionMappings[itemOfflineId] : undefined;

          // If not mapped, check if activeSession in Zustand store has a real server ID
          if (!mappedServerSessionId && itemOfflineId) {
            const activeSession = usePatrolStore.getState().activeSession;
            if (activeSession && activeSession.id && !activeSession.id.startsWith('offline-session-')) {
              mappedServerSessionId = activeSession.id;
              sessionMappings[itemOfflineId] = mappedServerSessionId;
            }
          }

          // -------------------------------------------------------------
          // CROSS-SESSION DEPENDENCY GUARD (Per-Employee Sequential Execution)
          // A START mutation for an offline session CANNOT run if an EARLIER
          // offline session for the SAME employee is STILL RUNNABLE in liveQueue.
          // CRITICAL FIX: If an earlier session has completed, or if its mutations
          // are terminal/failed, it MUST NOT block subsequent sessions!
          // -------------------------------------------------------------
          if (isStartMutation && itemOfflineId) {
            const hasEarlierUnfinishedSession = liveQueue.some((other) => {
              if (other.id === item.id) return false;
              let otherOfflineId = other.offlineSessionId || other.data?.offlineSessionId || other.data?.patrolSessionId;
              if (!otherOfflineId && other.url.includes('/patrol-sessions/')) {
                const uParts = other.url.split('?')[0].split('/');
                const sIdx = uParts.indexOf('patrol-sessions');
                if (sIdx !== -1 && uParts[sIdx + 1] && uParts[sIdx + 1] !== 'start') {
                  otherOfflineId = uParts[sIdx + 1];
                }
              }

              if (!otherOfflineId || otherOfflineId === itemOfflineId) return false;

              // Check if other belongs to the same employee
              const otherEmpId = other.ownerEmployeeId || other.employeeId;
              const matchesEmp = !otherEmpId || !itemOwnerEmpId || otherEmpId === itemOwnerEmpId;
              if (!matchesEmp) return false;

              // Earlier in queue order or created earlier
              const isEarlier =
                (other.createdAt < item.createdAt) ||
                (other.createdAt === item.createdAt && (other.sequence || 0) < (item.sequence || 0));

              if (!isEarlier) return false;

              // The earlier session is ONLY a blocker if it is still runnable and not permanently failed!
              const isRunnable = other.retryCount < MAX_RETRIES && other.status !== 'failed';
              return isRunnable;
            });

            if (hasEarlierUnfinishedSession) {
              console.log(
                `[OfflineSyncEngine] Start mutation ${item.id} (session ${itemOfflineId}) waiting for earlier offline session to finish syncing. Skipping for now.`
              );
              continue;
            }
          }

          // -------------------------------------------------------------
          // DEPENDENCY GUARD 1: SCAN/COMPLETE cannot proceed without START mapping
          // -------------------------------------------------------------
          if ((isScanMutation || isCompleteMutation) && itemOfflineId && !mappedServerSessionId) {
            const hasPendingStart = liveQueue.some(
              (m) =>
                m.url.endsWith('/patrol-sessions/start') &&
                (m.offlineSessionId === itemOfflineId || m.data?.offlineSessionId === itemOfflineId) &&
                m.retryCount < MAX_RETRIES &&
                m.status !== 'failed'
            );

            if (hasPendingStart) {
              console.log(`[OfflineSyncEngine] Item ${item.id} (${item.url}) waiting for parent START mutation to sync. Skipping for now.`);
              continue;
            }
          }

          // -------------------------------------------------------------
          // DEPENDENCY GUARD 2: COMPLETE cannot proceed while ANY SCANS for THIS SAME session are pending in liveQueue
          // -------------------------------------------------------------
          if (isCompleteMutation) {
            const hasPendingScans = liveQueue.some((m) => {
              if (m.id === item.id) return false;
              if (!m.url.includes('/patrol-checkpoints/scan')) return false;

              let mOfflineId = m.offlineSessionId || m.data?.offlineSessionId || m.data?.patrolSessionId;
              if (itemOfflineId && mOfflineId) {
                return mOfflineId === itemOfflineId && m.retryCount < MAX_RETRIES && m.status !== 'failed';
              }
              return false;
            });

            if (hasPendingScans) {
              console.log(`[OfflineSyncEngine] Complete mutation ${item.id} (session ${itemOfflineId}) waiting for pending scan mutations for the same session to sync first. Skipping.`);
              continue;
            }
          }

          itemToProcess = item;
          break; // Found the next eligible item
        }

        if (!itemToProcess) {
          // No remaining runnable items in this pass
          console.log('[OfflineSyncEngine] No further runnable items in queue for current sync pass. Exiting loop.');
          break;
        }

        const item = itemToProcess;
        attemptedThisRun.add(item.id);
        await updateMutationStatus(item.id, 'syncing');

        const isStartMutation = item.url.endsWith('/patrol-sessions/start');
        const isCompleteMutation = item.url.includes('/complete');

        try {
          let url = item.url;
          let data = item.data ? JSON.parse(JSON.stringify(item.data)) : {};

          let itemOfflineId =
            item.offlineSessionId ||
            item.data?.offlineSessionId ||
            item.data?.patrolSessionId;

          if (!itemOfflineId && item.url.includes('/patrol-sessions/')) {
            const urlParts = item.url.split('?')[0].split('/');
            const sessionIndex = urlParts.indexOf('patrol-sessions');
            if (sessionIndex !== -1 && urlParts[sessionIndex + 1] && urlParts[sessionIndex + 1] !== 'start') {
              itemOfflineId = urlParts[sessionIndex + 1];
            }
          }

          if (!itemOfflineId) {
            const match = url.match(/(offline-session-\d+-\d+)/);
            if (match) {
              itemOfflineId = match[1];
            }
          }

          let mappedServerSessionId = itemOfflineId ? sessionMappings[itemOfflineId] : undefined;

          // If mapping was not resolved from sessionMappings, check activeSession in Zustand store
          if (!mappedServerSessionId && itemOfflineId) {
            const activeSession = usePatrolStore.getState().activeSession;
            if (activeSession && activeSession.id && !activeSession.id.startsWith('offline-session-')) {
              mappedServerSessionId = activeSession.id;
              sessionMappings[itemOfflineId] = mappedServerSessionId;
              await setSessionMapping(itemOfflineId, mappedServerSessionId);
            }
          }

          // Replace local offline ID with server ID if mapping exists
          if (mappedServerSessionId && itemOfflineId) {
            url = url.split(itemOfflineId).join(mappedServerSessionId);
            if (data && typeof data === 'object') {
              data = { ...data };
              if (data.patrolSessionId === itemOfflineId) {
                data.patrolSessionId = mappedServerSessionId;
              }
              if (data.offlineSessionId === itemOfflineId) {
                data.offlineSessionId = mappedServerSessionId;
              }
            }
            if (data && !data.patrolSessionId) {
              data.patrolSessionId = mappedServerSessionId;
            }
          }

          // Safe fallback: replace known session mappings in data fields and URL path segments
          if (data && typeof data === 'object') {
            if (data.patrolSessionId && sessionMappings[data.patrolSessionId]) {
              data.patrolSessionId = sessionMappings[data.patrolSessionId];
            }
            if (data.offlineSessionId && sessionMappings[data.offlineSessionId]) {
              data.offlineSessionId = sessionMappings[data.offlineSessionId];
            }
          }
          for (const [localId, realId] of Object.entries(sessionMappings)) {
            if (localId && realId && url.includes(localId)) {
              url = url.split(localId).join(realId);
            }
          }

          const response = (await apiClient.request({
            url,
            method: item.method,
            data,
          })) as any;

          // If patrol start succeeded, persist per-session mapping permanently
          if (isStartMutation && (response?.data?.id || response?.id)) {
            const createdServerId = response?.data?.id || response?.id;
            if (itemOfflineId) {
              await setSessionMapping(itemOfflineId, createdServerId);
              sessionMappings[itemOfflineId] = createdServerId;
            }

            // Update active patrol session in Zustand store if active locally
            const { activeSession, startSession } = usePatrolStore.getState();
            if (activeSession && activeSession.id === itemOfflineId) {
              await startSession({
                ...activeSession,
                id: createdServerId,
              });
              console.log(`[OfflineSyncEngine] Updated local activeSession ID to real ID: ${createdServerId}`);
            }
          }

          await dequeue(item.id);
          console.log(`[OfflineSyncEngine] Successfully synchronized item ${item.id}`);
        } catch (err: any) {
          const statusCode = err.response?.status;
          const errMsg = err.response?.data?.message || err.message || 'Unknown network error';
          const errCode = err.response?.data?.error?.code || err.response?.data?.code;

          console.warn(`[OfflineSyncEngine] Sync failure notice for item ${item.id} (${item.url}):`, errMsg);

          if (statusCode === 401 || statusCode === 403) {
            // Attempt controlled token refresh
            const refreshed = await this.attemptTokenRefresh();
            if (refreshed) {
              console.log('[OfflineSyncEngine] Token refreshed successfully. Retrying mutation immediately.');
              attemptedThisRun.delete(item.id);
              await updateMutationStatus(item.id, 'pending', undefined, false);
              continue;
            } else {
              console.warn(`[OfflineSyncEngine] Auth block (${statusCode}) for item ${item.id}. Pausing sync until valid login.`);
              await updateMutationStatus(item.id, 'pending', `Auth Blocked (${statusCode}): ${errMsg}`, false);
              break; // Stop replaying sequence until user logs in
            }
          } else if (
            statusCode === 409 ||
            (statusCode === 400 && (errMsg.includes('already have a patrol in progress') || errCode === 'ACTIVE_PATROL_EXISTS'))
          ) {
            const conflictActiveId = err.response?.data?.error?.details?.activePatrolSessionId || err.response?.data?.details?.activePatrolSessionId;
            let itemOfflineId = item.offlineSessionId || item.data?.offlineSessionId || item.data?.patrolSessionId;
            if (!itemOfflineId && item.url.includes('/patrol-sessions/')) {
              const uParts = item.url.split('?')[0].split('/');
              const sIdx = uParts.indexOf('patrol-sessions');
              if (sIdx !== -1 && uParts[sIdx + 1] && uParts[sIdx + 1] !== 'start') {
                itemOfflineId = uParts[sIdx + 1];
              }
            }

            // Check if this employee has an earlier offline session in queue that hasn't finished COMPLETE
            const currentQueue = useOfflineStore.getState().queue;
            const itemOwnerEmpId = item.ownerEmployeeId || item.employeeId;
            const hasUnfinishedEarlierSession = currentQueue.some((other) => {
              if (other.id === item.id) return false;
              let otherOfflineId = other.offlineSessionId || other.data?.offlineSessionId || other.data?.patrolSessionId;
              if (!otherOfflineId && other.url.includes('/patrol-sessions/')) {
                const uParts = other.url.split('?')[0].split('/');
                const sIdx = uParts.indexOf('patrol-sessions');
                if (sIdx !== -1 && uParts[sIdx + 1] && uParts[sIdx + 1] !== 'start') {
                  otherOfflineId = uParts[sIdx + 1];
                }
              }

              if (!otherOfflineId || otherOfflineId === itemOfflineId) return false;

              // Check if other belongs to the same employee
              const otherEmpId = other.ownerEmployeeId || other.employeeId;
              const matchesEmp = !otherEmpId || !itemOwnerEmpId || otherEmpId === itemOwnerEmpId;
              if (!matchesEmp) return false;

              const isEarlier =
                other.createdAt < item.createdAt ||
                (other.createdAt === item.createdAt && (other.sequence || 0) < (item.sequence || 0));

              return isEarlier && other.retryCount < MAX_RETRIES && other.status !== 'failed';
            });

            if (hasUnfinishedEarlierSession) {
              console.warn(`[OfflineSyncEngine] 400/409 Session Conflict: Previous offline patrol still syncing. Re-queuing item ${item.id} as pending.`);
              await updateMutationStatus(item.id, 'pending', `Waiting for previous patrol completion: ${errMsg}`, false);
              break; // Stop loop to let earlier patrol complete first
            } else if (conflictActiveId && itemOfflineId && isStartMutation) {
              // Recover server session ID created on a previous START attempt
              await setSessionMapping(itemOfflineId, conflictActiveId);
              sessionMappings[itemOfflineId] = conflictActiveId;
              console.log(`[OfflineSyncEngine] Recovered active session ID ${conflictActiveId} for ${itemOfflineId}. Dequeuing duplicate START.`);
              await dequeue(item.id);
            } else if (conflictActiveId && isStartMutation) {
              try {
                console.log(`[OfflineSyncEngine] Retrying start with resolveExistingPatrol=true to resolve server session ${conflictActiveId}`);
                let startData = item.data ? JSON.parse(JSON.stringify(item.data)) : {};
                startData.resolveExistingPatrol = true;
                const resolveResponse = (await apiClient.request({
                  url: item.url,
                  method: item.method,
                  data: startData,
                })) as any;

                const createdServerId = resolveResponse?.data?.id || resolveResponse?.id;
                if (createdServerId && itemOfflineId) {
                  await setSessionMapping(itemOfflineId, createdServerId);
                  sessionMappings[itemOfflineId] = createdServerId;
                }
                await dequeue(item.id);
              } catch (resErr: any) {
                console.warn(`[OfflineSyncEngine] Failed auto-resolving existing patrol:`, resErr.message);
                await updateMutationStatus(item.id, 'failed', `Conflict resolution error: ${resErr.message}`, true);
                continue;
              }
            } else {
              console.warn(`[OfflineSyncEngine] 400/409 Conflict for item ${item.id}. Re-queuing as pending.`);
              await updateMutationStatus(item.id, 'pending', `Session conflict: ${errMsg}`, false);
              break;
            }
          } else if (
            (statusCode === 400 && errMsg.includes('No active patrol session')) ||
            (statusCode === 400 && errMsg.includes('Patrol is not in progress'))
          ) {
            // Reconcile: If this was a complete mutation, the server session is already finalized.
            if (isCompleteMutation) {
              console.log(`[OfflineSyncEngine] Session already completed/cancelled on server for ${item.id}. Dequeuing complete mutation idempotently.`);
              await dequeue(item.id);
            } else {
              console.warn(`[OfflineSyncEngine] Session not found/inactive on server for ${item.id}: ${errMsg}`);
              await updateMutationStatus(item.id, 'failed', `Session not active: ${errMsg}`, true);
              continue; // Don't block subsequent independent sessions!
            }
          } else if (statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 429) {
            // Permanent client validation error (400 Bad Request, 422 Validation, 404 Not Found)
            await updateMutationStatus(item.id, 'failed', `Client Error (${statusCode}): ${errMsg}`, false);
            // CRITICAL: Do NOT break the entire loop! Skip this failed mutation and let other independent sessions sync!
            continue;
          } else {
            // Transient Network/Server Error (5xx, 408, 429, timeouts, network disconnect)
            const nextAttempt = item.retryCount + 1;
            const backoffDelay = Math.min(60000, Math.pow(2, nextAttempt) * 1000 + Math.floor(Math.random() * 500));
            console.warn(`[OfflineSyncEngine] Transient error for ${item.id}: ${errMsg}. Scheduling retry after ${backoffDelay}ms.`);
            await updateMutationStatus(item.id, 'pending', `Transient Error (${statusCode || 'Network'}): ${errMsg}`, true);
            this.scheduleRetry(backoffDelay);
            break; // Pause sequential pipeline for network to stabilize
          }
        }
      }
    } finally {
      setSyncing(false);
      setLastSyncTime(Date.now());
      this.isLocked = false;

      if (this.queryClient) {
        this.queryClient.invalidateQueries();
      }
    }
  }
}

export const offlineSyncEngine = OfflineSyncEngine.getInstance();
