import { OfflineMutation } from '../../../app/store/offline-store';
import { storage } from '../../../app/utils/mmkv-storage';
import { sqliteDb } from '../../../app/database/sqlite-db';
import { GuardAssignment } from '../../dashboard/types';

export interface MandatoryPatrolItem {
  id: string;
  sequence: number;
  configId?: string | null;
  requiredTime?: string | null;
  windowBefore?: number | null;
  windowAfter?: number | null;
  scheduledAt: string;
  windowStart: string;
  windowEnd: string;
  status: 'UPCOMING' | 'DUE' | 'COMPLETED' | 'MISSED';
  completedAt?: string | null;
  patrolSessionId?: string | null;
}

export interface MandatoryScheduleData {
  hasAssignment: boolean;
  assignment?: {
    id: string;
    siteName?: string;
    shiftName?: string;
    shiftStartTime?: string;
    shiftEndTime?: string;
    routeName?: string;
    useCustomMandatoryPatrols?: boolean;
  } | null;
  mandatoryPatrols: MandatoryPatrolItem[];
}

const LEGACY_CACHE_KEY = 'cached_mandatory_patrol_schedule';

export function getMandatoryScheduleCacheKey(employeeId?: string | null): string {
  return employeeId
    ? `cached_mandatory_patrol_schedule_${employeeId}`
    : LEGACY_CACHE_KEY;
}

export function saveCachedMandatorySchedule(
  employeeId: string | null | undefined,
  schedule: MandatoryScheduleData,
) {
  try {
    const payload = JSON.stringify({
      employeeId: employeeId || null,
      savedAt: Date.now(),
      schedule,
    });
    storage.set(getMandatoryScheduleCacheKey(employeeId), payload);
  } catch {
    // Ignore storage write error
  }
}

export function loadCachedMandatorySchedule(
  employeeId?: string | null,
): MandatoryScheduleData | null {
  try {
    if (employeeId) {
      const scopedRaw = storage.getString(getMandatoryScheduleCacheKey(employeeId));
      if (scopedRaw) {
        const parsed = JSON.parse(scopedRaw);
        if (parsed?.schedule) return parsed.schedule as MandatoryScheduleData;
        if (parsed?.hasAssignment !== undefined) return parsed as MandatoryScheduleData;
      }
    }

    const legacyRaw = storage.getString(LEGACY_CACHE_KEY);
    if (legacyRaw) {
      const parsed = JSON.parse(legacyRaw);
      if (parsed?.employeeId && employeeId && parsed.employeeId !== employeeId) {
        return null;
      }
      if (parsed?.schedule) return parsed.schedule as MandatoryScheduleData;
      if (parsed?.hasAssignment !== undefined) return parsed as MandatoryScheduleData;
    }
  } catch {
    // Ignore storage read error
  }
  return null;
}

export function clearCachedMandatorySchedules() {
  try {
    storage.delete(LEGACY_CACHE_KEY);
    const keys = storage.getAllKeys();
    for (const k of keys) {
      if (k.startsWith('cached_mandatory_patrol_schedule')) {
        storage.delete(k);
      }
    }
  } catch {
    // Ignore storage delete error
  }
}

function parseTimeHM(timeStr?: string | null): { hours: number; minutes: number } | null {
  if (!timeStr) return null;
  const trimmed = String(timeStr).trim();
  const ampm = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (ampm) {
    let h = parseInt(ampm[1], 10);
    const m = ampm[2] ? parseInt(ampm[2], 10) : 0;
    const p = ampm[3].toUpperCase();
    if (h < 1 || h > 12 || m < 0 || m > 59) return null;
    if (p === 'AM') h = h === 12 ? 0 : h;
    else h = h === 12 ? 12 : h + 12;
    return { hours: h, minutes: m };
  }
  const std = trimmed.match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (std) {
    const h = parseInt(std[1], 10);
    const m = std[2] ? parseInt(std[2], 10) : 0;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return { hours: h, minutes: m };
    }
  }
  return null;
}

/**
 * Builds an offline schedule fallback directly from a cached GuardAssignment's
 * employee-specific `mandatoryPatrols` array (when `/mandatory-patrols/me` cache is missing).
 */
export function buildScheduleFromCachedAssignment(
  assignment: GuardAssignment | null | undefined,
  now: Date = new Date(),
): MandatoryScheduleData | null {
  if (!assignment || !assignment.shift) return null;

  const configs = Array.isArray(assignment.mandatoryPatrols)
    ? assignment.mandatoryPatrols
    : [];

  if (configs.length === 0) {
    return {
      hasAssignment: true,
      assignment: {
        id: assignment.id,
        siteName: assignment.site?.name,
        shiftName: assignment.shift?.name,
        shiftStartTime: assignment.shift?.startTime,
        shiftEndTime: assignment.shift?.endTime,
        routeName: assignment.patrolRoute?.name,
        useCustomMandatoryPatrols: assignment.useCustomMandatoryPatrols,
      },
      mandatoryPatrols: [],
    };
  }

  const startHM = parseTimeHM(assignment.shift.startTime);
  const endHM = parseTimeHM(assignment.shift.endTime);
  const startMins = startHM ? startHM.hours * 60 + startHM.minutes : 0;
  const endMins = endHM ? endHM.hours * 60 + endHM.minutes : 0;
  const isOvernight = endMins <= startMins;
  const nowMins = now.getHours() * 60 + now.getMinutes();

  const shiftBase = new Date(now);
  shiftBase.setHours(0, 0, 0, 0);
  if (isOvernight && nowMins < endMins + 60) {
    shiftBase.setDate(shiftBase.getDate() - 1);
  }

  const nowMs = now.getTime();
  const items: MandatoryPatrolItem[] = [];

  for (const cfg of configs) {
    const hm = parseTimeHM(cfg.requiredTime);
    if (!hm) continue;
    const cfgMins = hm.hours * 60 + hm.minutes;
    const scheduled = new Date(shiftBase);
    if (isOvernight && cfgMins < startMins) {
      scheduled.setDate(scheduled.getDate() + 1);
    }
    scheduled.setHours(hm.hours, hm.minutes, 0, 0);

    const beforeMs = (cfg.windowBefore ?? 15) * 60 * 1000;
    const afterMs = (cfg.windowAfter ?? 15) * 60 * 1000;
    const windowStart = new Date(scheduled.getTime() - beforeMs);
    const windowEnd = new Date(scheduled.getTime() + afterMs);

    let status: MandatoryPatrolItem['status'] = 'UPCOMING';
    if (nowMs >= windowStart.getTime() && nowMs <= windowEnd.getTime()) {
      status = 'DUE';
    } else if (nowMs > windowEnd.getTime()) {
      status = 'MISSED';
    }

    items.push({
      id: `offline-cfg-${assignment.id}-${cfg.id}`,
      sequence: cfg.sequence,
      configId: cfg.id,
      requiredTime: cfg.requiredTime,
      windowBefore: cfg.windowBefore,
      windowAfter: cfg.windowAfter,
      scheduledAt: scheduled.toISOString(),
      windowStart: windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
      status,
      completedAt: null,
      patrolSessionId: null,
    });
  }

  items.sort((a, b) => a.sequence - b.sequence);

  return {
    hasAssignment: true,
    assignment: {
      id: assignment.id,
      siteName: assignment.site?.name,
      shiftName: assignment.shift?.name,
      shiftStartTime: assignment.shift?.startTime,
      shiftEndTime: assignment.shift?.endTime,
      routeName: assignment.patrolRoute?.name,
      useCustomMandatoryPatrols: assignment.useCustomMandatoryPatrols,
    },
    mandatoryPatrols: items,
  };
}

/**
 * Loads best available offline schedule (scoped MMKV cache or cached assignment fallback).
 */
export function loadBestOfflineMandatorySchedule(
  employeeId?: string | null,
  now: Date = new Date(),
): MandatoryScheduleData | null {
  const cached = loadCachedMandatorySchedule(employeeId);
  const cachedList = sqliteDb.getSync<GuardAssignment[]>('assignments', 'active_list');
  const cachedSingle = sqliteDb.getSync<GuardAssignment>('assignments', 'active_single');
  const activeAssignment =
    (cachedList && cachedList.length > 0 ? cachedList[0] : null) || cachedSingle;

  if (cached && cached.hasAssignment) {
    // If active cached assignment changed to a different assignmentId or config list updated,
    // verify alignment with assignment's employee-specific mandatoryPatrols when available.
    if (activeAssignment && cached.assignment?.id === activeAssignment.id) {
      if (Array.isArray(activeAssignment.mandatoryPatrols)) {
        const allowedConfigIds = new Set(activeAssignment.mandatoryPatrols.map((m) => m.id));
        const filteredPatrols = cached.mandatoryPatrols.filter(
          (p) => !p.configId || allowedConfigIds.has(p.configId) || p.status === 'COMPLETED',
        );
        if (
          filteredPatrols.length === activeAssignment.mandatoryPatrols.length ||
          filteredPatrols.length > 0
        ) {
          return {
            ...cached,
            mandatoryPatrols: filteredPatrols,
          };
        }
      }
      return cached;
    }
    if (!activeAssignment) {
      return cached;
    }
  }

  return buildScheduleFromCachedAssignment(activeAssignment, now);
}

/**
 * Reconciles cached/live mandatory patrol statuses with:
 * 1) Real-time wall clock (UPCOMING -> DUE -> MISSED when offline)
 * 2) Pending offline patrol completion events in the sync queue, strictly preserving
 *    schedule identity (mandatoryPatrolConfigId / mandatoryPatrolInstanceId) and preventing
 *    a single offline completion from completing multiple mandatory patrols.
 */
export function reconcileScheduleWithOfflineQueue(
  scheduleData: MandatoryScheduleData | null,
  queue: OfflineMutation[],
  now: Date = new Date(),
): MandatoryScheduleData | null {
  if (!scheduleData || !scheduleData.hasAssignment) return scheduleData;

  const targetAssignmentId = scheduleData.assignment?.id;
  const nowMs = now.getTime();

  // Map offlineSessionId -> assignmentId & configId from queued START mutations
  const startMetadataBySession = new Map<
    string,
    { assignmentId?: string; configId?: string; instanceId?: string }
  >();
  for (const m of queue) {
    if (m.url.endsWith('/patrol-sessions/start')) {
      const sid = m.offlineSessionId || m.data?.offlineSessionId;
      if (sid) {
        startMetadataBySession.set(sid, {
          assignmentId: m.data?.assignmentId,
          configId: m.data?.mandatoryPatrolConfigId,
          instanceId: m.data?.mandatoryPatrolInstanceId,
        });
      }
    }
  }

  // Gather queued COMPLETE mutations that have not permanently failed
  const pendingCompletions = queue.filter(
    (m) => m.url.includes('/complete') && m.status !== 'failed',
  );

  // Clone items so we never mutate state objects in-place
  const updatedPatrols: MandatoryPatrolItem[] = scheduleData.mandatoryPatrols.map((item) => {
    if (item.status === 'COMPLETED') {
      return { ...item };
    }
    const winStartMs = new Date(item.windowStart).getTime();
    const winEndMs = new Date(item.windowEnd).getTime();
    let liveStatus: MandatoryPatrolItem['status'] = item.status;
    if (!isNaN(winStartMs) && !isNaN(winEndMs)) {
      if (nowMs < winStartMs) liveStatus = 'UPCOMING';
      else if (nowMs <= winEndMs) liveStatus = 'DUE';
      else liveStatus = 'MISSED';
    }
    return {
      ...item,
      status: liveStatus,
    };
  });

  const consumedCompletionIds = new Set<string>();

  // Apply each pending offline completion to AT MOST ONE matching uncompleted mandatory patrol
  for (const comp of pendingCompletions) {
    if (consumedCompletionIds.has(comp.id)) continue;

    const sid = comp.offlineSessionId || comp.data?.offlineSessionId || comp.data?.patrolSessionId;
    const startMeta = sid ? startMetadataBySession.get(sid) : undefined;
    const compAssignmentId = comp.data?.assignmentId || startMeta?.assignmentId;

    // Skip completion events belonging to a different assignment
    if (targetAssignmentId && compAssignmentId && compAssignmentId !== targetAssignmentId) {
      continue;
    }

    const explicitInstanceId = comp.data?.mandatoryPatrolInstanceId || startMeta?.instanceId;
    const explicitConfigId = comp.data?.mandatoryPatrolConfigId || startMeta?.configId;
    const compTimeStr = comp.data?.endedAt || new Date(comp.createdAt).toISOString();
    const compTimeMs = new Date(compTimeStr).getTime();

    let matchedIdx = -1;

    if (explicitInstanceId) {
      matchedIdx = updatedPatrols.findIndex(
        (p) => p.id === explicitInstanceId && p.status !== 'COMPLETED',
      );
    }

    if (matchedIdx === -1 && explicitConfigId) {
      matchedIdx = updatedPatrols.findIndex(
        (p) => p.configId === explicitConfigId && p.status !== 'COMPLETED',
      );
    }

    // Fallback timestamp match only when no explicit schedule/instance ID was recorded
    if (matchedIdx === -1 && !explicitInstanceId && !explicitConfigId && !isNaN(compTimeMs)) {
      matchedIdx = updatedPatrols.findIndex((p) => {
        if (p.status === 'COMPLETED') return false;
        const winStartMs = new Date(p.windowStart).getTime() - 10 * 60 * 1000;
        const winEndMs = new Date(p.windowEnd).getTime();
        return compTimeMs >= winStartMs && compTimeMs <= winEndMs;
      });
    }

    if (matchedIdx !== -1) {
      consumedCompletionIds.add(comp.id);
      updatedPatrols[matchedIdx] = {
        ...updatedPatrols[matchedIdx],
        status: 'COMPLETED',
        completedAt: compTimeStr,
      };
    }
  }

  return {
    ...scheduleData,
    mandatoryPatrols: updatedPatrols,
  };
}
