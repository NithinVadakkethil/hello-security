import React, { useEffect } from 'react';
import { AppState, AppStateStatus } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useOfflineStore } from '../store/offline-store';
import { useAuthStore } from '../store/auth-store';
import { useQueryClient } from '@tanstack/react-query';
import { offlineSyncEngine } from '../services/offline-sync-engine';

export function OfflineProvider({ children }: { children: React.ReactNode }) {
  const { setConnected, loadQueue } = useOfflineStore();
  const queryClient = useQueryClient();

  useEffect(() => {
    // Register query client in the sync engine
    offlineSyncEngine.setQueryClient(queryClient);

    loadQueue();

    // 1. Initial connectivity fetch and sync trigger
    NetInfo.fetch().then((state) => {
      const isOnline = Boolean(state.isConnected && state.isInternetReachable !== false);
      setConnected(isOnline);
      if (isOnline) {
        const { isAuthenticated, isLoading } = useAuthStore.getState();
        if (isAuthenticated && !isLoading) {
          offlineSyncEngine.sync();
        }
      }
    });

    // 2. Network connectivity transition listener
    const unsubscribeNetInfo = NetInfo.addEventListener((state) => {
      const isOnline = Boolean(state.isConnected && state.isInternetReachable !== false);
      setConnected(isOnline);

      if (isOnline) {
        const { isAuthenticated, isLoading } = useAuthStore.getState();
        if (isAuthenticated && !isLoading) {
          offlineSyncEngine.sync();
        }
      }
    });

    // 3. Foreground / Background AppState listener
    const handleAppStateChange = (nextAppState: AppStateStatus) => {
      if (nextAppState === 'active') {
        const { isConnected } = useOfflineStore.getState();
        const { isAuthenticated, isLoading } = useAuthStore.getState();
        if (isConnected && isAuthenticated && !isLoading) {
          offlineSyncEngine.sync();
        }
      }
    };

    const appStateSubscription = AppState.addEventListener('change', handleAppStateChange);

    // 4. Periodic background sync safety interval (every 60 seconds)
    const intervalTimer = setInterval(() => {
      const { isConnected, queue, isSyncing } = useOfflineStore.getState();
      const { isAuthenticated, isLoading } = useAuthStore.getState();
      if (isConnected && isAuthenticated && !isLoading && !isSyncing && queue.length > 0) {
        offlineSyncEngine.sync();
      }
    }, 60000);

    return () => {
      unsubscribeNetInfo();
      appStateSubscription.remove();
      clearInterval(intervalTimer);
    };
  }, [setConnected, loadQueue, queryClient]);

  return <>{children}</>;
}
