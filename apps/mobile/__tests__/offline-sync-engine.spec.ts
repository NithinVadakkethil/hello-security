import { offlineSyncEngine } from '../src/app/services/offline-sync-engine';
import { useOfflineStore } from '../src/app/store/offline-store';
import { useAuthStore } from '../src/app/store/auth-store';
import { tokenManager } from '../src/app/utils/token-manager';
import { apiClient, authClient } from '../src/app/api/api-client';
import { usePatrolStore } from '../src/modules/patrol/store/patrol-store';
import { sqliteDb } from '../src/app/database/sqlite-db';

jest.mock('../src/app/api/api-client');

describe('OfflineSyncEngine P0 Critical Regression Tests', () => {
  const mockUser = {
    id: 'cmuwpqz5l01xmhp87s6242s6w',
    email: 'binyapalsing.101@helloorbit.com',
    role: 'SECURITY',
    employeeId: 'cmuwpqz5g01xkhp87mi8wnydh',
    employee: {
      id: 'cmuwpqz5g01xkhp87mi8wnydh',
      name: 'Binyapal Singh',
      clientId: 'cmuckz7o1051ghpt04rm8z5wf',
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    await useOfflineStore.getState().clearQueue();
    useOfflineStore.setState({ sessionMappings: {}, isConnected: true });
    tokenManager.saveSession({
      accessToken: 'valid-test-jwt-token',
      refreshToken: 'valid-refresh-token',
      user: mockUser as any,
    });
    useAuthStore.setState({
      isAuthenticated: true,
      isLoading: false,
      user: mockUser as any,
    });
  });

  afterEach(async () => {
    await useOfflineStore.getState().clearQueue();
  });

  test('1. Checkpoint complete mutation maps offline ID in URL to server CUID', async () => {
    const offlineSessionId = 'offline-session-1794026574949-735';
    const serverSessionId = 'cmw8psnua6a82hpxu8zid97p9';

    // Simulate already saved mapping from previous start
    await useOfflineStore.getState().setSessionMapping(offlineSessionId, serverSessionId);

    // Enqueue complete mutation with offline session ID in URL
    await useOfflineStore.getState().enqueue(
      `/patrol-sessions/${offlineSessionId}/complete`,
      'PATCH',
      { remarks: 'Completed Patrol Sweep.', offlineSessionId },
      offlineSessionId,
    );

    (apiClient.request as jest.Mock).mockResolvedValueOnce({
      success: true,
      data: { id: serverSessionId, status: 'COMPLETED' },
    });

    await offlineSyncEngine.sync();

    // Verify the URL was replaced with server session ID
    expect(apiClient.request).toHaveBeenCalledTimes(1);
    expect(apiClient.request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: `/patrol-sessions/${serverSessionId}/complete`,
        method: 'PATCH',
      }),
    );

    // Verify queue was drained
    expect(useOfflineStore.getState().queue.length).toBe(0);
  });

  test('2. 409 Conflict with activePatrolSessionId recovers session mapping and dequeues duplicate START', async () => {
    const offlineSessionId = 'offline-session-start-duplicate';
    const serverSessionId = 'cmw8psnua6a82hpxu8zid97p9';

    await useOfflineStore.getState().enqueue(
      '/patrol-sessions/start',
      'POST',
      { assignmentId: 'assign-1', offlineSessionId },
      offlineSessionId,
    );

    // Mock 409 Conflict returning activePatrolSessionId
    const conflictError: any = new Error('You already have a patrol in progress.');
    conflictError.response = {
      status: 409,
      data: {
        error: {
          code: 'ACTIVE_PATROL_EXISTS',
          message: 'You already have a patrol in progress.',
          details: { activePatrolSessionId: serverSessionId },
        },
      },
    };

    (apiClient.request as jest.Mock).mockRejectedValueOnce(conflictError);

    await offlineSyncEngine.sync();

    // Duplicate START should be dequeued, NOT stuck in loop
    expect(useOfflineStore.getState().queue.length).toBe(0);
    // Session mapping should be persisted
    expect(useOfflineStore.getState().sessionMappings[offlineSessionId]).toBe(serverSessionId);
  });

  test('3. hasUnfinishedEarlierSession strictly checks earlier items and does not block when newer items exist', async () => {
    const session1Offline = 'offline-session-1';
    const session2Offline = 'offline-session-2';

    // Enqueue session 2 START
    await useOfflineStore.getState().enqueue(
      '/patrol-sessions/start',
      'POST',
      { assignmentId: 'assign-2', offlineSessionId: session2Offline },
      session2Offline,
    );

    // Enqueue a subsequent scan for session 2
    await useOfflineStore.getState().enqueue(
      '/patrol-checkpoints/scan',
      'POST',
      { gateId: 'gate-2', patrolSessionId: session2Offline, offlineSessionId: session2Offline },
      session2Offline,
    );

    // Both belong to session 2, but notice no earlier session 1 exists.
    // If start gets 409, it should recover and not falsely consider session 2 scans as "earlier unfinished sessions"
    const conflictError: any = new Error('Conflict');
    conflictError.response = {
      status: 409,
      data: {
        error: {
          code: 'ACTIVE_PATROL_EXISTS',
          details: { activePatrolSessionId: 'server-session-2' },
        },
      },
    };

    (apiClient.request as jest.Mock).mockRejectedValueOnce(conflictError);

    await offlineSyncEngine.sync();

    // START should be dequeued as duplicate, and mapping created
    expect(useOfflineStore.getState().sessionMappings[session2Offline]).toBe('server-session-2');
  });

  test('4. Circular deadlock resolved: Earlier session complete unblocks when subsequent session scans exist', async () => {
    const session1RealId = 'cmwok54i78c9zhpxlukk08u9b';
    const session2Offline = 'offline-session-1511';
    const session2RealId = 'cmwok50bq8c6hhpxlrvxsr6dz';

    // Session 1: complete mutation
    await useOfflineStore.getState().enqueue(
      `/patrol-sessions/${session1RealId}/complete`,
      'PATCH',
      { remarks: 'Patrol 1 completed.', offlineSessionId: session1RealId },
      session1RealId,
    );

    // Session 2: start mutation
    await useOfflineStore.getState().enqueue(
      '/patrol-sessions/start',
      'POST',
      { assignmentId: 'assign-2', offlineSessionId: session2Offline, startedAt: '2026-11-20T05:22:00.000Z' },
      session2Offline,
    );

    // Session 2: scan mutation
    await useOfflineStore.getState().enqueue(
      '/patrol-checkpoints/scan',
      'POST',
      { gateId: 'gate-2', patrolSessionId: session2Offline, offlineSessionId: session2Offline },
      session2Offline,
    );

    // Session 2: complete mutation
    await useOfflineStore.getState().enqueue(
      `/patrol-sessions/${session2Offline}/complete`,
      'PATCH',
      { remarks: 'Patrol 2 completed.', offlineSessionId: session2Offline },
      session2Offline,
    );

    // Ensure queue has 4 items
    expect(useOfflineStore.getState().queue.length).toBe(4);

    // Mock API requests sequentially:
    // 1. Session 1 complete -> 200 OK
    (apiClient.request as jest.Mock).mockResolvedValueOnce({
      success: true,
      data: { id: session1RealId, status: 'COMPLETED' },
    });
    // 2. Session 2 start -> 201 Created
    (apiClient.request as jest.Mock).mockResolvedValueOnce({
      success: true,
      data: { id: session2RealId, status: 'IN_PROGRESS' },
    });
    // 3. Session 2 scan -> 201 Created
    (apiClient.request as jest.Mock).mockResolvedValueOnce({
      success: true,
      data: { id: 'scan-cp-1', status: 'VERIFIED' },
    });
    // 4. Session 2 complete -> 200 OK
    (apiClient.request as jest.Mock).mockResolvedValueOnce({
      success: true,
      data: { id: session2RealId, status: 'COMPLETED' },
    });

    await offlineSyncEngine.sync();

    // Verify all 4 mutations were successfully processed and queue is drained to 0
    expect(apiClient.request).toHaveBeenCalledTimes(4);
    expect(useOfflineStore.getState().queue.length).toBe(0);
  });

  test('5. Large Queue Simulation (390 items across 15 sessions drains cleanly to 0)', async () => {
    const sessionCount = 15;
    const scansPerSession = 24;
    let expectedTotalMutations = 0;

    // Enqueue 15 sessions with 26 items each = 390 mutations
    for (let s = 1; s <= sessionCount; s++) {
      const offlineSessionId = `offline-session-batch-${s}`;

      // 1. Start mutation
      await useOfflineStore.getState().enqueue(
        '/patrol-sessions/start',
        'POST',
        { assignmentId: `assign-${s}`, offlineSessionId, startedAt: new Date(Date.now() + s * 1000).toISOString() },
        offlineSessionId,
      );
      expectedTotalMutations++;

      // 2. 24 Checkpoint scans
      for (let c = 1; c <= scansPerSession; c++) {
        await useOfflineStore.getState().enqueue(
          '/patrol-checkpoints/scan',
          'POST',
          {
            gateId: `gate-${s}-${c}`,
            patrolSessionId: offlineSessionId,
            offlineSessionId,
            scannedAt: new Date(Date.now() + s * 1000 + c * 100).toISOString(),
          },
          offlineSessionId,
        );
        expectedTotalMutations++;
      }

      // 3. Complete mutation
      await useOfflineStore.getState().enqueue(
        `/patrol-sessions/${offlineSessionId}/complete`,
        'PATCH',
        { remarks: `Completed Session ${s}`, offlineSessionId },
        offlineSessionId,
      );
      expectedTotalMutations++;
    }

    expect(expectedTotalMutations).toBe(390);
    expect(useOfflineStore.getState().queue.length).toBe(390);

    // Dynamic mock for all 390 requests
    (apiClient.request as jest.Mock).mockImplementation((config: any) => {
      const { url, method, data } = config;

      if (url.endsWith('/patrol-sessions/start')) {
        const offId = data.offlineSessionId;
        const sNum = offId.replace('offline-session-batch-', '');
        return Promise.resolve({
          success: true,
          data: { id: `server-session-${sNum}`, status: 'IN_PROGRESS' },
        });
      }

      if (url.includes('/patrol-checkpoints/scan')) {
        expect(data.patrolSessionId).toMatch(/^server-session-\d+$/);
        return Promise.resolve({
          success: true,
          data: { id: `server-checkpoint-${data.gateId}`, status: 'VERIFIED' },
        });
      }

      if (url.includes('/complete')) {
        expect(url).toMatch(/\/patrol-sessions\/server-session-\d+\/complete$/);
        return Promise.resolve({
          success: true,
          data: { id: 'completed-session', status: 'COMPLETED' },
        });
      }

      return Promise.reject(new Error(`Unexpected URL ${url}`));
    });

    await offlineSyncEngine.sync();

    // Verify all 390 mutations processed and queue is drained to 0
    expect(apiClient.request).toHaveBeenCalledTimes(390);
    expect(useOfflineStore.getState().queue.length).toBe(0);

    // Verify all 15 session mappings exist
    for (let s = 1; s <= sessionCount; s++) {
      expect(useOfflineStore.getState().sessionMappings[`offline-session-batch-${s}`]).toBe(
        `server-session-${s}`,
      );
    }
  });

  test('6. Process crash recovery: loadQueue resets stale "syncing" records to "pending"', async () => {
    const offlineSessionId = 'offline-session-crash-recovery';
    await useOfflineStore.getState().enqueue(
      `/patrol-sessions/${offlineSessionId}/complete`,
      'PATCH',
      { offlineSessionId },
      offlineSessionId,
    );

    // Simulate item stuck in 'syncing' when process was killed
    const item = useOfflineStore.getState().queue[0];
    await sqliteDb.insert('offline_mutations', item.id, {
      ...item,
      status: 'syncing',
    });

    // Re-load queue (as happens on app restart)
    await useOfflineStore.getState().loadQueue();

    const recovered = useOfflineStore.getState().queue.find((m) => m.id === item.id);
    expect(recovered).toBeDefined();
    expect(recovered?.status).toBe('pending');
  });

  test('7. 401 Unauthorized triggers auto token refresh and successfully retries', async () => {
    const offlineSessionId = 'offline-session-401-recovery';
    await useOfflineStore.getState().enqueue(
      `/patrol-sessions/${offlineSessionId}/complete`,
      'PATCH',
      { offlineSessionId },
      offlineSessionId,
    );

    // Mock 401 error on first request
    const unauthorizedErr: any = new Error('Unauthorized');
    unauthorizedErr.response = { status: 401, data: { message: 'jwt expired' } };
    (apiClient.request as jest.Mock).mockRejectedValueOnce(unauthorizedErr);

    // Mock auth refresh returning new tokens
    (authClient.post as jest.Mock).mockResolvedValueOnce({
      data: {
        data: {
          accessToken: 'fresh-new-jwt-token',
          refreshToken: 'fresh-refresh-token',
          user: mockUser,
        },
      },
    });

    // Mock second request succeeding
    (apiClient.request as jest.Mock).mockResolvedValueOnce({
      success: true,
      data: { id: offlineSessionId, status: 'COMPLETED' },
    });

    await offlineSyncEngine.sync();

    expect(authClient.post).toHaveBeenCalledWith('/auth/refresh', expect.any(Object));
    expect(useOfflineStore.getState().queue.length).toBe(0);
  });

  test('8. Permanent 400 validation error fails cleanly without deadlocking subsequent sessions', async () => {
    const badSessionOffline = 'offline-session-bad';
    const goodSessionOffline = 'offline-session-good';

    // Session 1: Bad start mutation
    await useOfflineStore.getState().enqueue(
      '/patrol-sessions/start',
      'POST',
      { assignmentId: 'invalid-assignment-id', offlineSessionId: badSessionOffline },
      badSessionOffline,
    );

    // Session 2: Good start mutation
    await useOfflineStore.getState().enqueue(
      '/patrol-sessions/start',
      'POST',
      { assignmentId: 'valid-assignment-id', offlineSessionId: goodSessionOffline },
      goodSessionOffline,
    );

    // Mock 400 for bad start
    const validationErr: any = new Error('Bad Request: Invalid assignment');
    validationErr.response = { status: 400, data: { message: 'Invalid assignment' } };
    (apiClient.request as jest.Mock).mockRejectedValueOnce(validationErr);

    // Mock 201 for good start
    (apiClient.request as jest.Mock).mockResolvedValueOnce({
      success: true,
      data: { id: 'server-good-session', status: 'IN_PROGRESS' },
    });

    await offlineSyncEngine.sync();

    // Bad session is marked 'failed'
    const badItem = useOfflineStore.getState().queue.find((m) => m.offlineSessionId === badSessionOffline);
    expect(badItem?.status).toBe('failed');

    // Good session was successfully processed and dequeued
    const goodItem = useOfflineStore.getState().queue.find((m) => m.offlineSessionId === goodSessionOffline);
    expect(goodItem).toBeUndefined();
    expect(useOfflineStore.getState().sessionMappings[goodSessionOffline]).toBe('server-good-session');
  });

  test('9. Multi-tenant & employee isolation: other employees mutations are not processed by current user', async () => {
    const otherEmployeeId = 'other-guard-emp-999';
    const myOfflineId = 'my-offline-session';

    // 1. Enqueue other employee's mutation
    const otherMutationId = 'other-item-1';
    await sqliteDb.insert('offline_mutations', otherMutationId, {
      id: otherMutationId,
      url: '/patrol-sessions/start',
      method: 'POST',
      data: { assignmentId: 'other-assign' },
      createdAt: Date.now() - 5000,
      sequence: 1,
      status: 'pending',
      retryCount: 0,
      ownerEmployeeId: otherEmployeeId,
      ownerUserId: 'other-user-999',
    });

    // 2. Enqueue current employee's mutation
    await useOfflineStore.getState().enqueue(
      '/patrol-sessions/start',
      'POST',
      { assignmentId: 'my-assign', offlineSessionId: myOfflineId },
      myOfflineId,
    );

    // Mock success for current employee
    (apiClient.request as jest.Mock).mockResolvedValueOnce({
      success: true,
      data: { id: 'server-my-session', status: 'IN_PROGRESS' },
    });

    await offlineSyncEngine.sync();

    // Only my mutation was sent to apiClient
    expect(apiClient.request).toHaveBeenCalledTimes(1);
    expect(apiClient.request).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ assignmentId: 'my-assign' }),
      }),
    );

    // Other employee's mutation remains untouched in SQLite
    const remainingInDb = await sqliteDb.list<any>('offline_mutations');
    expect(remainingInDb.some((m) => m.id === otherMutationId)).toBe(true);
  });
});

