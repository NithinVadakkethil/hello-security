import { NotificationStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { logger } from '../../common/logger/logger';
import { notificationQueueService } from '../../common/queue/notification-queue.service';
import { clientNotificationRepository } from '../client-notification/client-notification.repository';
import { emailProvider } from '../../common/email/SmtpEmailProvider';
import {
  buildShiftCompletionEmailHtml,
  ShiftCheckpointEmailItem,
  ShiftCompletionEmailData,
  ShiftIssueEmailItem,
  ShiftMandatoryPatrolEmailItem,
  ShiftPatrolSessionEmailItem,
} from '../../common/email/templates/shift-completion.template';
import { generateReportDownloadToken } from '../../common/auth/report-token';
import {
  DEFAULT_TIMEZONE,
  calculatePatrolDurationSeconds,
  createDateInTimezone,
  formatPatrolDate,
  formatPatrolDateTime,
  formatPatrolTime,
  formatSecondsToDuration,
  getDateComponentsInTimezone,
} from '../../common/utils/date-formatter.util';
import { calculateSessionCheckpointMetrics } from '../../common/utils/checkpoint-eligibility.util';
import { extractPatrolObservations, isSystemSyncRemark } from '../../common/utils/observation-metadata.util';
import {
  calculateMandatoryWindow,
  resolveEffectiveMandatoryConfigs,
} from '../mandatory-patrol/mandatory-patrol.util';
import { parseTimeToMinutes } from './attendance-shift.util';

export const DEFAULT_SHIFT_COMPLETION_EMAIL_DELAY_MS = 60 * 60 * 1000; // Exactly 60 minutes
export const SHIFT_COMPLETION_NOTIFICATION_TYPE = 'SHIFT_COMPLETION_REPORT';

const ROLE_LABELS: Record<string, string> = {
  SECURITY: 'Security Guard',
  SECURITY_GUARD: 'Security Guard',
  GUARD: 'Security Guard',
  CLEANER: 'House Keeping',
  HOUSE_KEEPING: 'House Keeping',
  TECHNICIAN: 'Technician',
  SUPERVISOR: 'Supervisor',
  MANAGER: 'Community Manager',
  COMMUNITY_MANAGER: 'Community Manager',
  CENTRAL_MANAGER: 'Community Manager',
  SERVICE_ENGINEER: 'Service Engineer',
  PLUMBER: 'Plumber',
  LIFE_GUARD: 'Lifeguard',
};

function formatRoleLabel(role?: string | null, designation?: string | null): string {
  if (designation && designation.trim()) {
    const dLower = designation.trim().toLowerCase();
    if (dLower === 'security' || dLower === 'security guard' || dLower === 'guard') {
      return 'Security Guard';
    }
    return designation.trim();
  }
  if (!role) return 'Security Guard';
  return ROLE_LABELS[role.toUpperCase()] || role.replace(/_/g, ' ');
}

function buildSessionCheckpointsForEmail(
  sess: any,
  eligibleItems: any[],
  timeZone: string,
): ShiftCheckpointEmailItem[] {
  const rawCheckpoints: any[] = sess?.checkpoints || [];
  const validScans = rawCheckpoints.filter(
    (cp: any) => cp && cp.status !== 'REJECTED' && cp.status !== 'INVALID',
  );

  const scannedGateMap = new Map<string, { scannedAt: Date | string; gateName?: string }>();
  for (const cp of validScans) {
    const gateId = cp.gateId || cp.gate?.id;
    if (gateId && !scannedGateMap.has(gateId)) {
      scannedGateMap.set(gateId, {
        scannedAt: cp.scannedAt,
        gateName: cp.gate?.name,
      });
    }
  }

  const isDirect =
    sess?.assignment?.assignmentType === 'DIRECT_CHECKPOINTS' ||
    (!sess?.assignment?.patrolRoute && (sess?.assignment?.assignmentGates?.length || 0) > 0);
  const assignedItems: any[] = isDirect
    ? sess?.assignment?.assignmentGates || []
    : sess?.assignment?.patrolRoute?.routeGates || [];

  if (assignedItems.length > 0) {
    const sortedEligible = [...eligibleItems].sort(
      (a, b) => (a.sequence ?? a.gate?.sequence ?? 0) - (b.sequence ?? b.gate?.sequence ?? 0),
    );
    const seenGateIds = new Set<string>();
    const items: ShiftCheckpointEmailItem[] = [];

    for (const item of sortedEligible) {
      const gateId = item.gateId || item.gate?.id;
      if (!gateId || seenGateIds.has(gateId)) continue;
      seenGateIds.add(gateId);

      const scanInfo = scannedGateMap.get(gateId);
      const sequence = item.sequence ?? item.gate?.sequence ?? items.length + 1;
      const name = item.gate?.name || scanInfo?.gateName || `Checkpoint #${items.length + 1}`;

      if (scanInfo) {
        items.push({
          name,
          sequence,
          scannedAt: formatPatrolTime(scanInfo.scannedAt, timeZone),
          isScanned: true,
        });
      } else {
        items.push({
          name,
          sequence,
          scannedAt: 'Not Scanned',
          isScanned: false,
        });
      }
    }
    return items;
  }

  // Fallback for ad-hoc / manager sweeps without pre-assigned gates
  const seenFallbackKeys = new Set<string>();
  const fallbackItems: ShiftCheckpointEmailItem[] = [];
  for (let i = 0; i < validScans.length; i++) {
    const cp = validScans[i];
    const key = cp.gateId || cp.gate?.id || cp.id || `scan-${i}`;
    if (seenFallbackKeys.has(key)) continue;
    seenFallbackKeys.add(key);

    fallbackItems.push({
      name: cp.gate?.name || `Checkpoint #${fallbackItems.length + 1}`,
      sequence: cp.gate?.sequence || fallbackItems.length + 1,
      scannedAt: formatPatrolTime(cp.scannedAt, timeZone),
      isScanned: true,
    });
  }

  return fallbackItems;
}

/**
 * Resolves the delay before sending the consolidated shift completion email.
 * In production, NEVER allows weakening below 60 minutes (3,600,000 ms).
 * Outside production, SHIFT_COMPLETION_EMAIL_DELAY_MS may be set for local testing.
 */
export function resolveShiftCompletionDelayMs(): number {
  if (process.env.NODE_ENV !== 'production' && process.env.SHIFT_COMPLETION_EMAIL_DELAY_MS !== undefined) {
    const parsed = Number(process.env.SHIFT_COMPLETION_EMAIL_DELAY_MS);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_SHIFT_COMPLETION_EMAIL_DELAY_MS;
}

export function resolveShiftWindowBoundsForAttendance(params: {
  attendanceDate: Date;
  checkInAt: Date;
  checkOutAt: Date;
  shiftStartTime?: string | null;
  shiftEndTime?: string | null;
  timeZone: string;
}): { sessionWindowStart: Date; sessionWindowEnd: Date } {
  const { attendanceDate, checkInAt, checkOutAt, shiftStartTime, shiftEndTime, timeZone } = params;

  if (shiftStartTime && shiftEndTime) {
    const yYear = attendanceDate.getUTCFullYear();
    const yMonth = attendanceDate.getUTCMonth() + 1;
    const yDay = attendanceDate.getUTCDate();

    const startMins = parseTimeToMinutes(shiftStartTime);
    const endMins = parseTimeToMinutes(shiftEndTime);
    const isOvernight = endMins <= startMins;

    const startH = Math.floor(startMins / 60);
    const startM = startMins % 60;
    const endH = Math.floor(endMins / 60);
    const endM = endMins % 60;

    const scheduledStart = createDateInTimezone(yYear, yMonth, yDay, startH, startM, 0, timeZone);

    let endYear = yYear;
    let endMonth = yMonth;
    let endDay = yDay;
    if (isOvernight) {
      const nextUtc = new Date(Date.UTC(yYear, yMonth - 1, yDay, 0, 0, 0, 0));
      nextUtc.setUTCDate(nextUtc.getUTCDate() + 1);
      const nextComp = getDateComponentsInTimezone(nextUtc, 'UTC');
      endYear = nextComp.year;
      endMonth = nextComp.month;
      endDay = nextComp.day;
    }

    const scheduledEnd = createDateInTimezone(endYear, endMonth, endDay, endH, endM, 0, timeZone);

    // Cover full shift occurrence including early check-in (2h) or overtime up to actual checkout
    const sessionWindowStart = new Date(
      Math.min(scheduledStart.getTime() - 2 * 60 * 60 * 1000, checkInAt.getTime() - 30 * 60 * 1000),
    );
    const sessionWindowEnd = new Date(
      Math.max(scheduledEnd.getTime() + 60 * 1000, checkOutAt.getTime() + 60 * 1000),
    );

    return { sessionWindowStart, sessionWindowEnd };
  }

  return {
    sessionWindowStart: new Date(checkInAt.getTime() - 30 * 60 * 1000),
    sessionWindowEnd: new Date(checkOutAt.getTime() + 60 * 1000),
  };
}

export class ShiftCompletionEmailService {
  /**
   * Schedules a persistent delayed shift completion report email 60 minutes after checkOutAt.
   * Idempotent per attendance shift occurrence.
   */
  async scheduleAfterCheckOut(attendanceRecord: {
    id: string;
    clientId: string;
    employeeId: string;
    assignmentId?: string | null;
    shiftId?: string | null;
    siteId?: string | null;
    attendanceDate: Date;
    checkOutAt?: Date | null;
    status?: string;
  }): Promise<{ scheduled: boolean; jobId?: string; dueAt?: Date; reason?: string }> {
    if (!attendanceRecord?.id || !attendanceRecord.checkOutAt || attendanceRecord.status !== 'COMPLETED') {
      return { scheduled: false, reason: 'ATTENDANCE_NOT_COMPLETED' };
    }

    const jobRepo = (prisma as any).shiftCompletionEmailJob;
    if (!jobRepo) {
      logger.warn('[ShiftCompletionEmail] Prisma model shiftCompletionEmailJob unavailable; skipping schedule.');
      return { scheduled: false, reason: 'PRISMA_MODEL_UNAVAILABLE' };
    }

    const checkOutAt = new Date(attendanceRecord.checkOutAt);
    const delayMs = resolveShiftCompletionDelayMs();
    const dueAt = new Date(checkOutAt.getTime() + delayMs);

    const existing = await jobRepo.findUnique({
      where: { attendanceId: attendanceRecord.id },
    });

    if (existing) {
      if (existing.status === 'SENT') {
        logger.info(
          `[ShiftCompletionEmail] Job for attendance ${attendanceRecord.id} already SENT. Skipping duplicate schedule.`,
        );
        return { scheduled: false, jobId: existing.id, dueAt: existing.dueAt, reason: 'ALREADY_SENT' };
      }

      const sameCheckOutTimestamp =
        existing.checkOutAt && new Date(existing.checkOutAt).getTime() === checkOutAt.getTime();

      if ((existing.status === 'PENDING' || existing.status === 'PROCESSING') && sameCheckOutTimestamp) {
        logger.info(
          `[ShiftCompletionEmail] Pending job ${existing.id} already exists for attendance ${attendanceRecord.id}. Skipping duplicate.`,
        );
        return { scheduled: false, jobId: existing.id, dueAt: existing.dueAt, reason: 'ALREADY_PENDING' };
      }
    }

    const jobRecord = await jobRepo.upsert({
      where: { attendanceId: attendanceRecord.id },
      create: {
        clientId: attendanceRecord.clientId,
        employeeId: attendanceRecord.employeeId,
        attendanceId: attendanceRecord.id,
        assignmentId: attendanceRecord.assignmentId || null,
        shiftId: attendanceRecord.shiftId || null,
        siteId: attendanceRecord.siteId || null,
        shiftDate: attendanceRecord.attendanceDate,
        checkOutAt,
        dueAt,
        status: 'PENDING',
        attempts: 0,
        maxAttempts: 3,
      },
      update: {
        assignmentId: attendanceRecord.assignmentId || null,
        shiftId: attendanceRecord.shiftId || null,
        siteId: attendanceRecord.siteId || null,
        shiftDate: attendanceRecord.attendanceDate,
        checkOutAt,
        dueAt,
        status: 'PENDING',
        attempts: 0,
        errorMessage: null,
        cancelledReason: null,
        cancelledAt: null,
      },
    });

    const bullJobId = await notificationQueueService.enqueueShiftCompletionReport({
      jobId: jobRecord.id,
      attendanceId: attendanceRecord.id,
      clientId: attendanceRecord.clientId,
      expectedCheckOutAt: checkOutAt.toISOString(),
      delayMs,
    });

    if (bullJobId && typeof jobRepo.update === 'function') {
      await Promise.resolve(
        jobRepo.update({
          where: { id: jobRecord.id },
          data: { bullJobId },
        }),
      ).catch(() => undefined);
    }

    logger.info(
      `📅 Scheduled consolidated shift report for attendance ${attendanceRecord.id} (employee ${attendanceRecord.employeeId}) at ${dueAt.toISOString()}`,
    );

    return { scheduled: true, jobId: jobRecord.id, dueAt };
  }

  /**
   * Cancels any pending/scheduled shift completion email if the shift is reopened or invalidated.
   */
  async cancelForAttendance(attendanceId: string, reason = 'SHIFT_REOPENED'): Promise<void> {
    const jobRepo = (prisma as any).shiftCompletionEmailJob;
    if (!jobRepo) return;

    await jobRepo.updateMany({
      where: {
        attendanceId,
        status: { in: ['PENDING', 'FAILED', 'PROCESSING'] },
      },
      data: {
        status: 'CANCELLED',
        cancelledReason: reason,
        cancelledAt: new Date(),
      },
    });
  }

  /**
   * Resolves active recipients using existing ClientNotificationSettings (GLOBAL + officer role).
   */
  async resolveRecipientsForEmployee(clientId: string, employeeRole?: string | null): Promise<{
    enabled: boolean;
    recipients: string[];
  }> {
    const settings = await clientNotificationRepository.getSettings(clientId);
    if (!settings.patrolCompletedEmailEnabled) {
      return { enabled: false, recipients: [] };
    }

    const normalizedRole = (employeeRole || 'SECURITY').toUpperCase();
    const globalRecipients = (settings.recipients || [])
      .filter((r: any) => r.isActive && (r.role === 'GLOBAL' || !r.role))
      .map((r: any) => r.email);

    const roleRecipients = (settings.recipients || [])
      .filter((r: any) => r.isActive && r.role && r.role.toUpperCase() === normalizedRole)
      .map((r: any) => r.email);

    const recipients = Array.from(
      new Set([...globalRecipients, ...roleRecipients].map((e: string) => e.trim().toLowerCase())),
    ).filter(Boolean);

    return { enabled: true, recipients };
  }

  /**
   * Generates the consolidated shift report payload for a completed attendance record.
   */
  async buildShiftCompletionEmailData(attendance: any, dueAt: Date): Promise<ShiftCompletionEmailData> {
    const timeZone = (attendance.site as any)?.timeZone || DEFAULT_TIMEZONE;
    const employee = attendance.employee;
    const shift = attendance.shift || attendance.assignment?.shift || null;
    const siteName = attendance.site?.name || attendance.assignment?.site?.name || 'Monitored Site';
    const officerName = `${employee?.firstName || ''} ${employee?.lastName || ''}`.trim() || 'Employee';
    const employeeIdCode = employee?.employeeNumber || employee?.id || 'N/A';
    const officerRole = formatRoleLabel(employee?.role, employee?.designation);
    const shiftName = shift ? `${shift.name} (${shift.startTime} - ${shift.endTime})` : 'Assigned Shift';

    const checkInAt = new Date(attendance.checkInAt);
    const checkOutAt = new Date(attendance.checkOutAt);
    const shiftDurationSeconds = Math.max(0, Math.round((checkOutAt.getTime() - checkInAt.getTime()) / 1000));

    const { sessionWindowStart, sessionWindowEnd } = resolveShiftWindowBoundsForAttendance({
      attendanceDate: new Date(attendance.attendanceDate),
      checkInAt,
      checkOutAt,
      shiftStartTime: shift?.startTime,
      shiftEndTime: shift?.endTime,
      timeZone,
    });

    // 1. Load employee assignments scoped to this client, site, and shift
    const activeAssignments = await prisma.guardAssignment.findMany({
      where: {
        clientId: attendance.clientId,
        employeeId: attendance.employeeId,
        ...(attendance.siteId ? { siteId: attendance.siteId } : {}),
        ...(attendance.shiftId ? { shiftId: attendance.shiftId } : {}),
        OR: [
          { isActive: true },
          ...(attendance.assignmentId ? [{ id: attendance.assignmentId }] : []),
        ],
      },
      include: {
        shift: {
          include: {
            mandatoryPatrolConfigs: {
              orderBy: { sequence: 'asc' },
            },
          },
        },
        mandatoryPatrolSelections: {
          include: {
            mandatoryPatrolConfig: true,
          },
          orderBy: {
            mandatoryPatrolConfig: {
              sequence: 'asc',
            },
          },
        },
        patrolRoute: {
          include: {
            routeGates: { include: { gate: true } },
          },
        },
        assignmentGates: { include: { gate: true } },
      },
    });

    const assignedRoutes = Array.from(
      new Set(
        activeAssignments.map((asg: any) =>
          asg.assignmentType === 'DIRECT_CHECKPOINTS'
            ? `Direct Checkpoints (${asg.assignmentGates?.length || 0})`
            : asg.patrolRoute?.name || 'Assigned Route',
        ),
      ),
    );

    // 2. Load mandatory patrol instances for this employee shift occurrence
    const mandatoryInstances = await prisma.mandatoryPatrolInstance.findMany({
      where: {
        clientId: attendance.clientId,
        employeeId: attendance.employeeId,
        shiftDate: attendance.attendanceDate,
        ...(attendance.shiftId ? { shiftId: attendance.shiftId } : {}),
      },
      include: {
        patrolSession: {
          select: {
            id: true,
            patrolCode: true,
            status: true,
          },
        },
      },
      orderBy: [{ assignmentId: 'asc' }, { sequence: 'asc' }],
    });

    const mandatoryItems: ShiftMandatoryPatrolEmailItem[] = [];
    const includedInstanceIds = new Set<string>();
    const now = new Date();

    for (const asg of activeAssignments) {
      const effectiveConfigs = resolveEffectiveMandatoryConfigs(asg);
      const asgInstances = mandatoryInstances.filter((inst: any) => inst.assignmentId === asg.id);

      for (const config of effectiveConfigs) {
        const matchedInst = asgInstances.find(
          (inst: any) =>
            (config.id && inst.configId === config.id) || inst.sequence === config.sequence,
        );
        if (matchedInst?.id) includedInstanceIds.add(matchedInst.id);

        const isCompleted =
          matchedInst?.status === 'COMPLETED' || Boolean(matchedInst?.patrolSessionId);

        let windowStart = matchedInst?.windowStart ? new Date(matchedInst.windowStart) : null;
        let windowEnd = matchedInst?.windowEnd ? new Date(matchedInst.windowEnd) : null;

        if ((!windowStart || !windowEnd) && asg.shift?.startTime && asg.shift?.endTime) {
          const calc = calculateMandatoryWindow(
            asg.shift.startTime,
            asg.shift.endTime,
            attendance.attendanceDate,
            config.requiredTime,
            config.windowBefore,
            config.windowAfter,
            timeZone,
          );
          if (calc) {
            windowStart = calc.windowStart;
            windowEnd = calc.windowEnd;
          }
        }

        let itemStatus: 'COMPLETED' | 'MISSED' | 'INCOMPLETE' = 'MISSED';
        if (isCompleted) {
          itemStatus = 'COMPLETED';
        } else if (
          matchedInst?.status === 'MISSED' ||
          (windowEnd && (checkOutAt >= windowEnd || now >= windowEnd))
        ) {
          itemStatus = 'MISSED';
        } else {
          itemStatus = 'INCOMPLETE';
        }

        const windowLabel =
          windowStart && windowEnd
            ? `${formatPatrolTime(windowStart, timeZone, false)} – ${formatPatrolTime(windowEnd, timeZone, false)}`
            : '—';

        mandatoryItems.push({
          sequence: config.sequence,
          requiredTime: config.requiredTime,
          windowLabel,
          status: itemStatus,
          completedAt:
            isCompleted && matchedInst?.completedAt
              ? formatPatrolDateTime(matchedInst.completedAt, timeZone, false)
              : null,
          patrolCode: isCompleted ? matchedInst?.patrolSession?.patrolCode || null : null,
        });
      }

      // Preserve any historical COMPLETED instance recorded on this date not already included
      for (const inst of asgInstances) {
        if (!includedInstanceIds.has(inst.id) && (inst.status === 'COMPLETED' || Boolean(inst.patrolSessionId))) {
          includedInstanceIds.add(inst.id);
          mandatoryItems.push({
            sequence: inst.sequence,
            requiredTime: formatPatrolTime(inst.scheduledAt, timeZone, false),
            windowLabel: `${formatPatrolTime(inst.windowStart, timeZone, false)} – ${formatPatrolTime(inst.windowEnd, timeZone, false)}`,
            status: 'COMPLETED',
            completedAt: inst.completedAt ? formatPatrolDateTime(inst.completedAt, timeZone, false) : null,
            patrolCode: inst.patrolSession?.patrolCode || null,
          });
        }
      }
    }

    const hasExplicitMandatorySelection =
      activeAssignments.length > 0 &&
      activeAssignments.every((asg: any) => Boolean(asg.useCustomMandatoryPatrols));

    // Fallback when assignment configs are empty (e.g. legacy shiftless) but instances exist
    if (!hasExplicitMandatorySelection && mandatoryItems.length === 0 && mandatoryInstances.length > 0) {
      for (const inst of mandatoryInstances) {
        const isCompleted = inst.status === 'COMPLETED' || Boolean(inst.patrolSessionId);
        mandatoryItems.push({
          sequence: inst.sequence,
          requiredTime: formatPatrolTime(inst.scheduledAt, timeZone, false),
          windowLabel: `${formatPatrolTime(inst.windowStart, timeZone, false)} – ${formatPatrolTime(inst.windowEnd, timeZone, false)}`,
          status: isCompleted ? 'COMPLETED' : 'MISSED',
          completedAt: isCompleted && inst.completedAt ? formatPatrolDateTime(inst.completedAt, timeZone, false) : null,
          patrolCode: isCompleted ? inst.patrolSession?.patrolCode || null : null,
        });
      }
    }

    mandatoryItems.sort((a, b) => a.sequence - b.sequence);
    const mandatoryCompleted = mandatoryItems.filter((i) => i.status === 'COMPLETED').length;
    const mandatoryMissed = mandatoryItems.filter((i) => i.status === 'MISSED').length;
    const mandatoryIncomplete = mandatoryItems.filter((i) => i.status === 'INCOMPLETE').length;
    const mandatoryTotal = mandatoryItems.length;
    const mandatoryCompliancePct =
      mandatoryTotal > 0 ? Math.round((mandatoryCompleted / mandatoryTotal) * 100) : 100;

    // 3. Load patrol sessions executed by this employee during this shift occurrence
    const sessions = await prisma.patrolSession.findMany({
      where: {
        clientId: attendance.clientId,
        assignment: {
          employeeId: attendance.employeeId,
          ...(attendance.siteId ? { siteId: attendance.siteId } : {}),
          ...(attendance.shiftId ? { shiftId: attendance.shiftId } : {}),
        },
        startedAt: {
          gte: sessionWindowStart,
          lte: sessionWindowEnd,
        },
      },
      include: {
        assignment: {
          include: {
            patrolRoute: {
              include: {
                routeGates: {
                  include: { gate: true },
                  orderBy: { sequence: 'asc' },
                },
              },
            },
            assignmentGates: {
              include: { gate: true },
              orderBy: { sequence: 'asc' },
            },
          },
        },
        checkpoints: {
          include: {
            gate: true,
            subTaskResponses: {
              include: { gateSubTask: true },
            },
          },
          orderBy: { scannedAt: 'asc' },
        },
        incidents: true,
        snags: {
          include: { gate: true },
        },
      },
      orderBy: { startedAt: 'asc' },
    });

    const defaultPublicApi = 'https://orbit.helloentry.com/api/v1';
    const baseUrl = (process.env.PUBLIC_API_URL || process.env.API_URL || defaultPublicApi).replace(/\/+$/, '');
    const defaultWebApp = 'https://orbit.helloentry.com';
    const webAppBaseUrl = (process.env.WEB_APP_URL || process.env.FRONTEND_URL || defaultWebApp).replace(/\/+$/, '');

    let totalCheckpoints = 0;
    let scannedCheckpoints = 0;
    let missedCheckpoints = 0;
    let completedPatrolsCount = 0;
    let incompletePatrolsCount = 0;

    const issues: ShiftIssueEmailItem[] = [];
    const seenIssueKeys = new Set<string>();

    const sessionItems: ShiftPatrolSessionEmailItem[] = sessions.map((sess: any) => {
      const routeName =
        sess.assignment?.patrolRoute?.name ||
        (sess.assignment?.assignmentType === 'DIRECT_CHECKPOINTS' ? 'Direct Checkpoints' : 'Assigned Route');

      const metrics = calculateSessionCheckpointMetrics(sess);
      totalCheckpoints += metrics.totalCheckpoints;
      scannedCheckpoints += metrics.scannedCheckpoints;
      missedCheckpoints += metrics.missedCheckpoints;

      const effectiveStatus =
        sess.status !== 'COMPLETED'
          ? sess.status
          : metrics.checkpointCompletionStatus === 'INCOMPLETE'
            ? 'INCOMPLETE'
            : 'COMPLETED';

      if (effectiveStatus === 'COMPLETED') {
        completedPatrolsCount++;
      } else {
        incompletePatrolsCount++;
      }

      const observations = extractPatrolObservations(sess).filter(
        (obs) => !isSystemSyncRemark(obs.title) && !isSystemSyncRemark(obs.description),
      );

      for (const obs of observations) {
        const key = `OBS|${routeName}|${obs.title.toLowerCase()}|${(obs.description || '').toLowerCase()}`;
        if (!seenIssueKeys.has(key)) {
          seenIssueKeys.add(key);
          issues.push({
            source: 'OBSERVATION',
            title: obs.title,
            description: obs.description,
            severity: obs.severity,
            routeName,
          });
        }
      }

      for (const inc of sess.incidents || []) {
        const key = `INC|${inc.id}`;
        if (!seenIssueKeys.has(key)) {
          seenIssueKeys.add(key);
          issues.push({
            source: 'INCIDENT',
            title: inc.title,
            description: inc.description,
            severity: inc.severity,
            reportedAt: inc.createdAt ? formatPatrolDateTime(inc.createdAt, timeZone, false) : undefined,
            routeName,
          });
        }
      }

      for (const snag of sess.snags || []) {
        const key = `SNAG|${snag.id}`;
        if (!seenIssueKeys.has(key)) {
          seenIssueKeys.add(key);
          issues.push({
            source: 'SNAG',
            title: snag.title,
            description: snag.description,
            severity: snag.priority,
            reportedAt: snag.createdAt ? formatPatrolDateTime(snag.createdAt, timeZone, false) : undefined,
            routeName,
            checkpointName: snag.gate?.name,
          });
        }
      }

      const durSec = calculatePatrolDurationSeconds(sess.startedAt, sess.endedAt, sess.totalDuration);
      const token = generateReportDownloadToken(sess.id, attendance.clientId);

      return {
        patrolCode: sess.patrolCode || sess.id,
        routeName,
        startedAt: formatPatrolTime(sess.startedAt, timeZone),
        completedAt: sess.endedAt ? formatPatrolTime(sess.endedAt, timeZone) : 'In Progress',
        durationFormatted: durSec !== null ? formatSecondsToDuration(durSec) : '—',
        scannedCount: metrics.scannedCheckpoints,
        totalCount: metrics.totalCheckpoints,
        missedCount: metrics.missedCheckpoints,
        compliancePct: metrics.compliancePct,
        status: effectiveStatus,
        observationsCount: observations.length + (sess.incidents?.length || 0) + (sess.snags?.length || 0),
        checkpoints: buildSessionCheckpointsForEmail(sess, metrics.eligibleItems || [], timeZone),
        reportDownloadUrl: `${baseUrl}/reports/public/download-pdf?token=${token}`,
        webAppReportsUrl: `${webAppBaseUrl}/dashboard/reports?patrolSessionId=${encodeURIComponent(sess.id)}&search=${encodeURIComponent(sess.patrolCode || sess.id)}`,
      };
    });

    const overallCompliancePct =
      totalCheckpoints > 0 ? Math.min(100, Math.round((scannedCheckpoints / totalCheckpoints) * 100)) : 0;

    let overallPatrolStatus = 'COMPLETED';
    if (sessions.length === 0) {
      overallPatrolStatus = 'NO PATROLS RECORDED';
    } else if (incompletePatrolsCount > 0 || mandatoryMissed > 0 || mandatoryIncomplete > 0) {
      overallPatrolStatus = 'INCOMPLETE';
    }

    const webAppReportsUrl = `${webAppBaseUrl}/dashboard/reports?employeeId=${encodeURIComponent(attendance.employeeId)}`;

    return {
      officerName,
      employeeId: employeeIdCode,
      officerRole,
      siteName,
      shiftName,
      shiftDateFormatted: formatPatrolDate(attendance.attendanceDate, timeZone),
      shiftStartAtFormatted: formatPatrolDateTime(checkInAt, timeZone),
      shiftCompletedAtFormatted: formatPatrolDateTime(checkOutAt, timeZone),
      shiftDurationFormatted: formatSecondsToDuration(shiftDurationSeconds),
      reportScheduledForFormatted: formatPatrolDateTime(dueAt, timeZone),
      timeZone,
      mandatorySummary: {
        scheduled: mandatoryTotal,
        completed: mandatoryCompleted,
        missed: mandatoryMissed,
        incomplete: mandatoryIncomplete,
        compliancePct: mandatoryCompliancePct,
        items: mandatoryItems,
      },
      patrolsSummary: {
        assignedRoutes,
        assignedRoutesCount: Math.max(assignedRoutes.length, sessionItems.length),
        completedPatrolsCount,
        incompletePatrolsCount,
        totalCheckpoints,
        scannedCheckpoints,
        missedCheckpoints,
        compliancePct: overallCompliancePct,
        overallStatus: overallPatrolStatus,
        sessions: sessionItems,
      },
      issues,
      webAppReportsUrl,
    };
  }

  /**
   * Processes one scheduled shift completion email job reliably and idempotently.
   */
  async processShiftCompletionJob(params: {
    jobId?: string;
    attendanceId: string;
    clientId?: string;
    expectedCheckOutAt?: string;
  }): Promise<{ status: string; recipients?: string[] }> {
    const jobRepo = (prisma as any).shiftCompletionEmailJob;
    if (!jobRepo) {
      return { status: 'PRISMA_MODEL_UNAVAILABLE' };
    }

    const job = params.jobId
      ? await jobRepo.findUnique({ where: { id: params.jobId } })
      : await jobRepo.findUnique({ where: { attendanceId: params.attendanceId } });

    if (!job) {
      return { status: 'JOB_NOT_FOUND' };
    }

    if (job.status === 'SENT') {
      logger.info(`[ShiftCompletionEmail] Job ${job.id} already SENT. Idempotent skip.`);
      return { status: 'ALREADY_SENT' };
    }

    if (job.status === 'CANCELLED') {
      logger.info(`[ShiftCompletionEmail] Job ${job.id} was CANCELLED (${job.cancelledReason}). Skipping.`);
      return { status: 'CANCELLED' };
    }

    const attendance = await prisma.attendance.findUnique({
      where: { id: job.attendanceId },
      include: {
        client: true,
        employee: true,
        site: true,
        shift: {
          include: {
            mandatoryPatrolConfigs: { orderBy: { sequence: 'asc' } },
          },
        },
        assignment: {
          include: {
            site: true,
            shift: {
              include: {
                mandatoryPatrolConfigs: { orderBy: { sequence: 'asc' } },
              },
            },
            patrolRoute: {
              include: {
                routeGates: { include: { gate: true } },
              },
            },
            assignmentGates: { include: { gate: true } },
            mandatoryPatrolSelections: {
              include: { mandatoryPatrolConfig: true },
            },
          },
        },
      },
    });

    // If shift was reopened or checkout cleared/invalidated, cancel safely without sending stale report
    if (!attendance || !attendance.checkOutAt || attendance.status !== 'COMPLETED') {
      await jobRepo.update({
        where: { id: job.id },
        data: {
          status: 'CANCELLED',
          cancelledReason: 'SHIFT_REOPENED_OR_NOT_COMPLETED',
          cancelledAt: new Date(),
        },
      });
      logger.warn(
        `[ShiftCompletionEmail] Cancelled job ${job.id} because attendance ${job.attendanceId} is no longer completed.`,
      );
      return { status: 'CANCELLED_SHIFT_REOPENED' };
    }

    const authoritativeCheckOutMs = new Date(attendance.checkOutAt).getTime();

    // If BullMQ delivered a superseded job from an earlier checkout timestamp, ignore it safely
    if (params.expectedCheckOutAt) {
      const expectedMs = new Date(params.expectedCheckOutAt).getTime();
      if (!isNaN(expectedMs) && expectedMs !== authoritativeCheckOutMs) {
        logger.info(
          `[ShiftCompletionEmail] Ignoring superseded job for attendance ${job.attendanceId} (expected=${params.expectedCheckOutAt}, actual=${attendance.checkOutAt.toISOString()}).`,
        );
        return { status: 'SUPERSEDED' };
      }
    }

    // Ensure the scheduled 60-minute delay has elapsed
    const now = new Date();
    const dueAt = new Date(job.dueAt);
    if (now.getTime() < dueAt.getTime() - 1000) {
      logger.info(
        `[ShiftCompletionEmail] Job ${job.id} is not due yet (dueAt=${dueAt.toISOString()}, now=${now.toISOString()}).`,
      );
      return { status: 'NOT_DUE_YET' };
    }

    // Atomic state transition claim (prevents duplicate execution across BullMQ & DB sweeper)
    const claimResult = await jobRepo.updateMany({
      where: {
        id: job.id,
        status: { in: ['PENDING', 'FAILED'] },
      },
      data: {
        status: 'PROCESSING',
        attempts: { increment: 1 },
      },
    });

    if (claimResult.count === 0) {
      logger.info(`[ShiftCompletionEmail] Job ${job.id} already claimed or completed by another worker.`);
      return { status: 'CONCURRENT_SKIP' };
    }

    try {
      const { enabled, recipients } = await this.resolveRecipientsForEmployee(
        attendance.clientId,
        attendance.employee?.role,
      );

      if (!enabled) {
        await jobRepo.update({
          where: { id: job.id },
          data: {
            status: 'CANCELLED',
            cancelledReason: 'EMAIL_NOTIFICATIONS_DISABLED',
            cancelledAt: new Date(),
          },
        });
        return { status: 'SKIPPED_DISABLED' };
      }

      if (recipients.length === 0) {
        await jobRepo.update({
          where: { id: job.id },
          data: {
            status: 'CANCELLED',
            cancelledReason: 'NO_ACTIVE_RECIPIENTS',
            cancelledAt: new Date(),
          },
        });
        return { status: 'SKIPPED_NO_RECIPIENTS' };
      }

      const emailData = await this.buildShiftCompletionEmailData(attendance, dueAt);
      const emailHtml = buildShiftCompletionEmailHtml(emailData);
      const subject = `Shift Completion Patrol Report — ${emailData.officerName} — ${emailData.siteName} (${emailData.shiftDateFormatted})`;

      const failedErrors: string[] = [];

      for (const recipient of recipients) {
        let delivery = await clientNotificationRepository.getDelivery(
          SHIFT_COMPLETION_NOTIFICATION_TYPE,
          attendance.id,
          recipient,
        );

        if (delivery && delivery.status === NotificationStatus.SENT) {
          logger.info(
            `⏩ Shift completion email already SENT to ${recipient} for attendance ${attendance.id}. Skipping.`,
          );
          continue;
        }

        if (!delivery) {
          delivery = await clientNotificationRepository.createDelivery({
            clientId: attendance.clientId,
            patrolSessionId: attendance.id,
            type: SHIFT_COMPLETION_NOTIFICATION_TYPE,
            recipient,
            status: NotificationStatus.PROCESSING,
          });
        } else {
          await clientNotificationRepository.updateDeliveryStatus(delivery.id, {
            status: NotificationStatus.PROCESSING,
          });
        }

        const attemptNum = (delivery.attempts || 0) + 1;
        const sendRes = await emailProvider.send({
          to: recipient,
          subject,
          html: emailHtml,
        });

        if (sendRes.success) {
          await clientNotificationRepository.updateDeliveryStatus(delivery.id, {
            status: NotificationStatus.SENT,
            attempts: attemptNum,
            providerMessageId: sendRes.providerMessageId,
            sentAt: new Date(),
          });
        } else {
          await clientNotificationRepository.updateDeliveryStatus(delivery.id, {
            status: NotificationStatus.FAILED,
            attempts: attemptNum,
            errorMessage: sendRes.error || 'Email delivery failed',
          });
          failedErrors.push(`${recipient}: ${sendRes.error || 'Unknown error'}`);
        }
      }

      if (failedErrors.length > 0) {
        const errMsg = failedErrors.join('; ');
        await jobRepo.update({
          where: { id: job.id },
          data: {
            status: 'FAILED',
            errorMessage: errMsg,
          },
        });
        throw new Error(`Shift completion email delivery failed: ${errMsg}`);
      }

      await jobRepo.update({
        where: { id: job.id },
        data: {
          status: 'SENT',
          sentAt: new Date(),
          errorMessage: null,
        },
      });

      logger.info(
        `✅ Consolidated shift completion email SENT to [${recipients.join(', ')}] for attendance ${attendance.id}`,
      );

      return { status: 'SENT', recipients };
    } catch (err: any) {
      await Promise.resolve(
        jobRepo.updateMany({
          where: { id: job.id, status: 'PROCESSING' },
          data: {
            status: 'FAILED',
            errorMessage: err.message,
          },
        }),
      ).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Sweeps persisted pending/retryable ShiftCompletionEmailJob records whose dueAt has passed.
   * Safe across restarts; never processes historical Attendance rows without an explicit job row.
   */
  async processDueJobs(now: Date = new Date()): Promise<number> {
    const jobRepo = (prisma as any).shiftCompletionEmailJob;
    if (!jobRepo) return 0;

    const dueJobs = await jobRepo.findMany({
      where: {
        dueAt: { lte: now },
        OR: [
          { status: 'PENDING' },
          { status: 'FAILED', attempts: { lt: 3 } },
        ],
      },
      orderBy: { dueAt: 'asc' },
      take: 25,
    });

    let processedCount = 0;
    for (const job of dueJobs) {
      try {
        await this.processShiftCompletionJob({
          jobId: job.id,
          attendanceId: job.attendanceId,
          clientId: job.clientId,
          expectedCheckOutAt: job.checkOutAt ? new Date(job.checkOutAt).toISOString() : undefined,
        });
        processedCount++;
      } catch (err: any) {
        logger.error(`[ShiftCompletionEmail] Error processing due job ${job.id}: ${err.message}`);
      }
    }

    return processedCount;
  }
}

export const shiftCompletionEmailService = new ShiftCompletionEmailService();
