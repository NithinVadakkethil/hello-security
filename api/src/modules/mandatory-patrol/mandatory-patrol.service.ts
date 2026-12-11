import { prisma } from '../../database/prisma';
import { logger } from '../../common/logger/logger';
import {
  calculateMandatoryWindow,
  getEffectiveShiftDate,
  resolveEffectiveMandatoryConfigs,
  EffectiveMandatoryConfig,
} from './mandatory-patrol.util';
import { notificationService } from '../notification/notification.service';
import { formatPatrolTime, DEFAULT_TIMEZONE } from '../../common/utils/date-formatter.util';

export class MandatoryPatrolService {
  /**
   * Ensure mandatory patrol instances exist for a guard assignment on a given shift date.
   */
  async syncMandatoryPatrolInstancesForAssignment(assignmentId: string, shiftDate: Date = new Date()) {
    const assignment = await prisma.guardAssignment.findUnique({
      where: { id: assignmentId },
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
        employee: true,
        site: true,
      },
    });

    if (!assignment || !assignment.isActive || !assignment.shift) {
      return [];
    }

    const { shift, employeeId, clientId, site } = assignment;
    const timeZone = (site as any)?.timeZone || DEFAULT_TIMEZONE;
    const dateOnly = new Date(Date.UTC(shiftDate.getUTCFullYear(), shiftDate.getUTCMonth(), shiftDate.getUTCDate()));

    const configs: EffectiveMandatoryConfig[] = resolveEffectiveMandatoryConfigs(assignment);

    const existingForDate =
      (typeof prisma.mandatoryPatrolInstance.findMany === 'function'
        ? await prisma.mandatoryPatrolInstance.findMany({
            where: {
              assignmentId,
              shiftDate: dateOnly,
            },
          })
        : []) || [];

    const instances: any[] = [];
    const configuredSequences = new Set<number>();
    const configuredConfigIds = new Set<string>();
    const preservedInstanceIds = new Set<string>();
    const now = new Date();

    for (const config of configs) {
      configuredSequences.add(config.sequence);
      if (config.id) {
        configuredConfigIds.add(config.id);
      }

      const window = calculateMandatoryWindow(
        shift.startTime,
        shift.endTime,
        dateOnly,
        config.requiredTime,
        config.windowBefore,
        config.windowAfter,
        timeZone,
      );

      if (!window) continue;

      const existingFromConfigId = existingForDate.find(
        (inst: any) => config.id && inst.configId === config.id,
      );

      let existing: any = existingFromConfigId ?? null;
      if (!existing) {
        existing = await prisma.mandatoryPatrolInstance.findUnique({
          where: {
            assignmentId_shiftDate_sequence: {
              assignmentId,
              shiftDate: dateOnly,
              sequence: config.sequence,
            },
          },
        });
      }

      // Preserve COMPLETED instances untouched so historical patrol completions never shift or mutate
      if (existing && existing.status === 'COMPLETED') {
        preservedInstanceIds.add(existing.id);
        instances.push(existing);
        continue;
      }

      const nextStatus =
        now < window.windowStart
          ? 'UPCOMING'
          : now <= window.windowEnd
          ? 'DUE'
          : 'MISSED';

      let inst: any;
      if (
        existingFromConfigId &&
        existingFromConfigId.id &&
        existingFromConfigId.sequence !== config.sequence &&
        typeof prisma.mandatoryPatrolInstance.update === 'function'
      ) {
        // Schedule was reordered on shift edit; update the matched record by id
        inst = await prisma.mandatoryPatrolInstance.update({
          where: { id: existingFromConfigId.id },
          data: {
            sequence: config.sequence,
            scheduledAt: window.scheduledAt,
            windowStart: window.windowStart,
            windowEnd: window.windowEnd,
            configId: config.id,
            status: nextStatus,
          },
        });
      } else {
        inst = await prisma.mandatoryPatrolInstance.upsert({
          where: {
            assignmentId_shiftDate_sequence: {
              assignmentId,
              shiftDate: dateOnly,
              sequence: config.sequence,
            },
          },
          create: {
            clientId,
            assignmentId,
            employeeId,
            shiftId: shift.id,
            shiftDate: dateOnly,
            sequence: config.sequence,
            configId: config.id,
            scheduledAt: window.scheduledAt,
            windowStart: window.windowStart,
            windowEnd: window.windowEnd,
            status: nextStatus,
          },
          update: {
            scheduledAt: window.scheduledAt,
            windowStart: window.windowStart,
            windowEnd: window.windowEnd,
            configId: config.id,
            status: nextStatus,
          },
        });
      }

      if (inst?.id) {
        preservedInstanceIds.add(inst.id);
      }
      instances.push(inst);
    }

    // Clean up any uncompleted future/due instances that no longer match this assignment's effective configs
    const obsoleteInstances =
      (await prisma.mandatoryPatrolInstance.findMany({
        where: {
          assignmentId,
          shiftDate: dateOnly,
          status: { in: ['UPCOMING', 'DUE'] },
          ...(configuredSequences.size > 0
            ? { sequence: { notIn: Array.from(configuredSequences) } }
            : {}),
        },
      })) || [];

    const filteredObsolete = obsoleteInstances.filter((o: any) => {
      if (preservedInstanceIds.has(o.id)) return false;
      if (o.configId && configuredConfigIds.has(o.configId)) return false;
      return true;
    });

    if (filteredObsolete.length > 0 && typeof prisma.mandatoryPatrolInstance.deleteMany === 'function') {
      await prisma.mandatoryPatrolInstance.deleteMany({
        where: { id: { in: filteredObsolete.map((o: any) => o.id) } },
      });
    }

    return instances;
  }

  /**
   * Evaluate all active assignments and update mandatory patrol instance statuses.
   * Emits MANDATORY_PATROL_MISSED notification to Client Admin when window closes.
   */
  async evaluateMandatoryPatrolStatuses() {
    const now = new Date();

    // 1. Sync instances for all active assignments today (accounting for overnight shift date)
    const activeAssignments = await prisma.guardAssignment.findMany({
      where: { isActive: true },
      include: { shift: true, site: true },
    });

    for (const assignment of activeAssignments) {
      try {
        const timeZone = (assignment.site as any)?.timeZone || DEFAULT_TIMEZONE;
        const effectiveShiftDate = getEffectiveShiftDate(
          assignment.shift?.startTime,
          assignment.shift?.endTime,
          now,
          timeZone,
        );
        await this.syncMandatoryPatrolInstancesForAssignment(assignment.id, effectiveShiftDate);
      } catch (err: any) {
        logger.error(`Failed to sync mandatory patrol instances for assignment ${assignment.id}: ${err.message}`);
      }
    }

    // 2. Fetch all non-completed instances needing status evaluation
    const pendingInstances = await prisma.mandatoryPatrolInstance.findMany({
      where: {
        status: { not: 'COMPLETED' },
      },
      include: {
        employee: true,
        assignment: {
          include: {
            site: true,
            shift: true,
          },
        },
      },
    });

    for (const inst of pendingInstances) {
      if (inst.assignment && inst.assignment.isActive === false) {
        continue;
      }
      const employeeName = `${inst.employee.firstName} ${inst.employee.lastName || ''}`.trim();
      const siteName = inst.assignment?.site?.name || 'Assigned Site';
      const shiftName = inst.assignment?.shift?.name || 'Shift';

      const siteTimeZone = (inst.assignment?.site as any)?.timeZone || DEFAULT_TIMEZONE;
      const formatTime = (d: Date) => formatPatrolTime(d, siteTimeZone, false);

      // Check transition to UPCOMING (if shift was updated or scheduled in the future)
      if (now < inst.windowStart && inst.status !== 'UPCOMING') {
        await prisma.mandatoryPatrolInstance.update({
          where: { id: inst.id },
          data: { status: 'UPCOMING' },
        });
      }

      // Check transition to DUE (informational status only, do not notify Client Admin)
      if (now >= inst.windowStart && now <= inst.windowEnd && inst.status !== 'DUE') {
        await prisma.mandatoryPatrolInstance.update({
          where: { id: inst.id },
          data: { status: 'DUE' },
        });
      }

      // Check transition to MISSED (window expired without qualifying patrol)
      if (now > inst.windowEnd && inst.status !== 'MISSED') {
        await prisma.mandatoryPatrolInstance.update({
          where: { id: inst.id },
          data: { status: 'MISSED' },
        });

        const reqTimeStr = formatTime(inst.scheduledAt);
        const winEndStr = formatTime(inst.windowEnd);

        await notificationService.createNotification({
          clientId: inst.clientId,
          type: 'MANDATORY_PATROL_MISSED',
          title: 'Mandatory Patrol Missed',
          message: `${employeeName} missed Mandatory Patrol ${inst.sequence} at ${siteName}.\nRequired: ${reqTimeStr}\nWindow ended: ${winEndStr}`,
          entityType: 'MandatoryPatrolInstance',
          entityId: inst.id,
          metadata: {
            employeeId: inst.employeeId,
            employeeName,
            siteName,
            shiftName,
            sequence: inst.sequence,
            configId: inst.configId,
            scheduledAt: inst.scheduledAt,
            windowStart: inst.windowStart,
            windowEnd: inst.windowEnd,
          },
          idempotencyKey: `MANDATORY_PATROL_MISSED_${inst.id}_${inst.employeeId}`,
        });
      }
    }
  }

  /**
   * Called when a guard completes a patrol session.
   * Checks if completed patrol falls within an active mandatory patrol window (or matches an offline
   * completion timestamp within its original window) and updates that single instance status to COMPLETED.
   * Returns true if a mandatory patrol instance was satisfied and completed, false otherwise.
   */
  async handlePatrolCompleted(
    patrolSession: any,
    options?: {
      mandatoryPatrolConfigId?: string;
      mandatoryPatrolInstanceId?: string;
    },
  ): Promise<boolean> {
    if (!patrolSession || !patrolSession.assignmentId) return false;

    // Idempotency guard: prevent a single patrol session from completing multiple instances on replay
    if (patrolSession.id) {
      const alreadyLinked =
        (await prisma.mandatoryPatrolInstance.findMany({
          where: { patrolSessionId: patrolSession.id },
          take: 1,
        })) || [];
      if (alreadyLinked.some((i: any) => i.patrolSessionId === patrolSession.id)) {
        return true;
      }
    }

    const completionTime = patrolSession.endedAt ? new Date(patrolSession.endedAt) : new Date();
    const targetConfigId =
      options?.mandatoryPatrolConfigId || patrolSession.mandatoryPatrolConfigId || undefined;
    const targetInstanceId = options?.mandatoryPatrolInstanceId || undefined;

    // Ensure instances exist for the completion timestamp's shift date (handles offline completions synced later)
    const assignmentForDate = await prisma.guardAssignment.findUnique({
      where: { id: patrolSession.assignmentId },
      include: { shift: true, site: true },
    });
    if (assignmentForDate) {
      const timeZone = (assignmentForDate.site as any)?.timeZone || DEFAULT_TIMEZONE;
      const effectiveShiftDate = getEffectiveShiftDate(
        assignmentForDate.shift?.startTime,
        assignmentForDate.shift?.endTime,
        completionTime,
        timeZone,
      );
      await this.syncMandatoryPatrolInstancesForAssignment(
        patrolSession.assignmentId,
        effectiveShiftDate,
      );
    }

    // Fetch uncompleted candidates (include MISSED with patrolSessionId=null so offline completions
    // inside the valid window can recover from premature MISSED cron evaluation during connectivity gaps)
    const rawCandidates =
      (await prisma.mandatoryPatrolInstance.findMany({
        where: {
          assignmentId: patrolSession.assignmentId,
          status: { in: ['UPCOMING', 'DUE', 'MISSED'] },
          patrolSessionId: null,
        },
        include: {
          employee: true,
          assignment: {
            include: {
              site: true,
              shift: true,
            },
          },
        },
        orderBy: { sequence: 'asc' },
      })) || [];

    const candidates = rawCandidates.filter(
      (c: any) =>
        !c.patrolSessionId &&
        (c.status === 'UPCOMING' || c.status === 'DUE' || c.status === 'MISSED'),
    );

    const orderedCandidates = [...candidates].sort((a, b) => {
      // Exact schedule ID / instance ID match takes priority; UPCOMING/DUE before MISSED
      const aExact =
        (targetInstanceId && a.id === targetInstanceId) ||
        (targetConfigId && a.configId === targetConfigId)
          ? 0
          : 1;
      const bExact =
        (targetInstanceId && b.id === targetInstanceId) ||
        (targetConfigId && b.configId === targetConfigId)
          ? 0
          : 1;
      if (aExact !== bExact) return aExact - bExact;

      const aMissed = a.status === 'MISSED' ? 1 : 0;
      const bMissed = b.status === 'MISSED' ? 1 : 0;
      if (aMissed !== bMissed) return aMissed - bMissed;

      return (a.sequence ?? 0) - (b.sequence ?? 0);
    });

    for (const inst of orderedCandidates) {
      // Strict schedule identity isolation when schedule ID / instance ID is explicitly provided
      if (targetInstanceId && inst.id !== targetInstanceId) {
        continue;
      }
      if (!targetInstanceId && targetConfigId && inst.configId && inst.configId !== targetConfigId) {
        continue;
      }

      const earlyBufferMs = 10 * 60 * 1000;
      const validStart = new Date(inst.windowStart.getTime() - earlyBufferMs);

      if (completionTime >= validStart && completionTime <= inst.windowEnd) {
        // Mark ONLY this instance as COMPLETED
        await prisma.mandatoryPatrolInstance.update({
          where: { id: inst.id },
          data: {
            status: 'COMPLETED',
            completedAt: completionTime,
            patrolSessionId: patrolSession.id,
          },
        });

        const employeeName = `${inst.employee.firstName} ${inst.employee.lastName || ''}`.trim();
        const siteName = inst.assignment?.site?.name || 'Assigned Site';
        const shiftName = inst.assignment?.shift?.name || 'Shift';

        // Emit MANDATORY_PATROL_COMPLETED notification
        await notificationService.createNotification({
          clientId: inst.clientId,
          type: 'MANDATORY_PATROL_COMPLETED',
          title: 'Mandatory patrol completed',
          message: `${employeeName} completed Mandatory Patrol ${inst.sequence} at ${siteName}.`,
          entityType: 'MandatoryPatrolInstance',
          entityId: inst.id,
          metadata: {
            employeeId: inst.employeeId,
            employeeName,
            employeeRole: inst.employee.role,
            clientId: inst.clientId,
            siteId: inst.assignment?.siteId,
            siteName,
            assignmentId: inst.assignmentId,
            shiftId: inst.assignment?.shiftId,
            shiftName,
            mandatoryPatrolNumber: inst.sequence,
            configId: inst.configId,
            requiredTime: inst.scheduledAt,
            windowStart: inst.windowStart,
            windowEnd: inst.windowEnd,
            completedAt: completionTime,
            patrolSessionId: patrolSession.id,
          },
          idempotencyKey: `MANDATORY_PATROL_COMPLETED_${inst.id}_${patrolSession.id}`,
        });

        logger.info(`✅ Marked Mandatory Patrol ${inst.sequence} as COMPLETED for employee ${inst.employeeId} and sent notification`);
        return true; // Satisfy one mandatory patrol instance per completed patrol
      }
    }

    return false;
  }

  /**
   * Get mandatory patrol schedule & compliance for mobile employee home/patrol screen.
   */
  async getEmployeeMandatorySchedule(employeeId: string, targetAssignmentId?: string) {
    const assignment = await prisma.guardAssignment.findFirst({
      where: {
        employeeId,
        isActive: true,
        ...(targetAssignmentId ? { id: targetAssignmentId } : {}),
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
        site: true,
        patrolRoute: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!assignment) {
      return {
        hasAssignment: false,
        assignment: null,
        mandatoryPatrols: [],
      };
    }

    const now = new Date();
    const timeZone = (assignment.site as any)?.timeZone || DEFAULT_TIMEZONE;
    const effectiveShiftDate = getEffectiveShiftDate(
      assignment.shift?.startTime,
      assignment.shift?.endTime,
      now,
      timeZone,
    );

    // Sync to ensure instances exist for effective shift date using employee-specific configs
    await this.syncMandatoryPatrolInstancesForAssignment(assignment.id, effectiveShiftDate);

    // Fetch instances with updated statuses
    const updatedInstances = await prisma.mandatoryPatrolInstance.findMany({
      where: {
        assignmentId: assignment.id,
        shiftDate: effectiveShiftDate,
      },
      orderBy: { sequence: 'asc' },
    });

    const effectiveConfigs = resolveEffectiveMandatoryConfigs(assignment);
    const configById = new Map(effectiveConfigs.map((c) => [c.id, c]));
    const configBySeq = new Map(effectiveConfigs.map((c) => [c.sequence, c]));
    const configuredConfigIds = new Set(effectiveConfigs.map((c) => c.id));
    const configuredSequences = new Set(effectiveConfigs.map((c) => c.sequence));

    // Only expose instances that belong to this employee assignment's effective schedules
    const visibleInstances =
      effectiveConfigs.length > 0 || assignment.useCustomMandatoryPatrols
        ? updatedInstances.filter((inst) => {
            if (inst.status === 'COMPLETED') return true;
            if (inst.configId) return configuredConfigIds.has(inst.configId);
            return configuredSequences.has(inst.sequence);
          })
        : updatedInstances;

    const formattedPatrols = visibleInstances.map((inst) => {
      let currentStatus = inst.status;

      // Realtime check for UI accuracy: accurately reflect current wall clock against window
      if (currentStatus !== 'COMPLETED') {
        if (now < inst.windowStart) {
          currentStatus = 'UPCOMING';
        } else if (now <= inst.windowEnd) {
          currentStatus = 'DUE';
        } else {
          currentStatus = 'MISSED';
        }
      }

      const matchedConfig =
        (inst.configId ? configById.get(inst.configId) : undefined) ||
        configBySeq.get(inst.sequence);

      return {
        id: inst.id,
        sequence: inst.sequence,
        configId: inst.configId || matchedConfig?.id || null,
        requiredTime: matchedConfig?.requiredTime || null,
        windowBefore: matchedConfig?.windowBefore ?? null,
        windowAfter: matchedConfig?.windowAfter ?? null,
        scheduledAt: inst.scheduledAt,
        windowStart: inst.windowStart,
        windowEnd: inst.windowEnd,
        status: currentStatus,
        completedAt: inst.completedAt,
        patrolSessionId: inst.patrolSessionId,
      };
    });

    return {
      hasAssignment: true,
      assignment: {
        id: assignment.id,
        siteName: assignment.site?.name,
        shiftName: assignment.shift?.name,
        shiftStartTime: assignment.shift?.startTime,
        shiftEndTime: assignment.shift?.endTime,
        routeName: assignment.patrolRoute?.name,
        useCustomMandatoryPatrols: Boolean((assignment as any).useCustomMandatoryPatrols),
      },
      mandatoryPatrols: formattedPatrols,
    };
  }

  async getAssignmentMandatoryPatrols(assignmentId: string) {
    const assignment = await prisma.guardAssignment.findUnique({
      where: { id: assignmentId },
      include: { shift: true, site: true },
    });

    if (assignment) {
      const timeZone = (assignment.site as any)?.timeZone || DEFAULT_TIMEZONE;
      const effectiveShiftDate = getEffectiveShiftDate(
        assignment.shift?.startTime,
        assignment.shift?.endTime,
        new Date(),
        timeZone,
      );
      await this.syncMandatoryPatrolInstancesForAssignment(assignmentId, effectiveShiftDate);
    }

    return prisma.mandatoryPatrolInstance.findMany({
      where: { assignmentId },
      orderBy: [{ shiftDate: 'desc' }, { sequence: 'asc' }],
    });
  }
}

export const mandatoryPatrolService = new MandatoryPatrolService();
