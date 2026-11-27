import { prisma } from '../../database/prisma';
import { logger } from '../../common/logger/logger';
import { calculateMandatoryWindow, getEffectiveShiftDate } from './mandatory-patrol.util';
import { notificationService } from '../notification/notification.service';
import { formatPatrolTime, DEFAULT_TIMEZONE } from '../../common/utils/date-formatter.util';

export class MandatoryPatrolService {
  /**
   * Ensure mandatory patrol instances exist for a guard assignment on a given shift date.
   * Dynamically handles 1, 2, 3, or more mandatory patrols per shift.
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

    let configs: Array<{
      id?: string;
      sequence: number;
      requiredTime: string;
      windowBefore: number;
      windowAfter: number;
    }> = [];

    if (shift.mandatoryPatrolConfigs && shift.mandatoryPatrolConfigs.length > 0) {
      configs = shift.mandatoryPatrolConfigs.map((c: any) => ({
        id: c.id,
        sequence: c.sequence,
        requiredTime: c.requiredTime,
        windowBefore: c.windowBefore ?? 15,
        windowAfter: c.windowAfter ?? 15,
      }));
    } else {
      // Fallback for legacy shifts where configs relation is not yet populated
      if (shift.mandatoryPatrol1Time) {
        configs.push({
          id: `mpc_1_${shift.id}`,
          sequence: 1,
          requiredTime: shift.mandatoryPatrol1Time,
          windowBefore: shift.mandatoryPatrol1WindowBefore || 15,
          windowAfter: shift.mandatoryPatrol1WindowAfter || 15,
        });
      }
      if (shift.mandatoryPatrol2Time) {
        configs.push({
          id: `mpc_2_${shift.id}`,
          sequence: 2,
          requiredTime: shift.mandatoryPatrol2Time,
          windowBefore: shift.mandatoryPatrol2WindowBefore || 15,
          windowAfter: shift.mandatoryPatrol2WindowAfter || 15,
        });
      }
    }

    const instances: any[] = [];
    const configuredSequences = new Set<number>();
    const now = new Date();

    for (const config of configs) {
      configuredSequences.add(config.sequence);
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

      const existing = await prisma.mandatoryPatrolInstance.findUnique({
        where: {
          assignmentId_shiftDate_sequence: {
            assignmentId,
            shiftDate: dateOnly,
            sequence: config.sequence,
          },
        },
      });

      const nextStatus =
        existing?.status === 'COMPLETED'
          ? 'COMPLETED'
          : now < window.windowStart
          ? 'UPCOMING'
          : now <= window.windowEnd
          ? 'DUE'
          : 'MISSED';

      const configIdToSet = config.id && !config.id.startsWith('mpc_') ? config.id : undefined;

      const inst = await prisma.mandatoryPatrolInstance.upsert({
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
          configId: configIdToSet,
          scheduledAt: window.scheduledAt,
          windowStart: window.windowStart,
          windowEnd: window.windowEnd,
          status: nextStatus,
        },
        update: {
          ...(configIdToSet && { configId: configIdToSet }),
          scheduledAt: window.scheduledAt,
          windowStart: window.windowStart,
          windowEnd: window.windowEnd,
          status: nextStatus,
        },
      });

      instances.push(inst);
    }

    // Clean up any future uncompleted instances whose sequences are no longer configured
    const obsoleteInstances =
      (await prisma.mandatoryPatrolInstance.findMany({
        where: {
          assignmentId,
          shiftDate: dateOnly,
          sequence: { notIn: Array.from(configuredSequences) },
          status: { in: ['UPCOMING', 'DUE'] },
        },
      })) || [];
    if (obsoleteInstances.length > 0 && typeof prisma.mandatoryPatrolInstance.deleteMany === 'function') {
      await prisma.mandatoryPatrolInstance.deleteMany({
        where: { id: { in: obsoleteInstances.map((o) => o.id) } },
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
   * Checks if completed patrol falls within an active mandatory patrol window and updates instance status to COMPLETED.
   * Returns true if a mandatory patrol instance was satisfied and completed, false otherwise.
   */
  async handlePatrolCompleted(patrolSession: any): Promise<boolean> {
    if (!patrolSession || !patrolSession.assignmentId) return false;

    const completionTime = patrolSession.endedAt || new Date();

    // Find any UPCOMING or DUE mandatory patrol instance for this assignment
    // where completion time falls within [windowStart - 10 mins early, windowEnd]
    const candidates = await prisma.mandatoryPatrolInstance.findMany({
      where: {
        assignmentId: patrolSession.assignmentId,
        status: { in: ['UPCOMING', 'DUE'] },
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
    });

    for (const inst of candidates) {
      const earlyBufferMs = 10 * 60 * 1000;
      const validStart = new Date(inst.windowStart.getTime() - earlyBufferMs);

      if (completionTime >= validStart && completionTime <= inst.windowEnd) {
        // Mark as COMPLETED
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
  async getEmployeeMandatorySchedule(employeeId: string) {
    const assignment = await prisma.guardAssignment.findFirst({
      where: {
        employeeId,
        isActive: true,
      },
      include: {
        shift: true,
        site: true,
        patrolRoute: true,
      },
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

    // Sync to ensure instances exist for effective shift date
    await this.syncMandatoryPatrolInstancesForAssignment(assignment.id, effectiveShiftDate);

    // Fetch instances with updated statuses
    const updatedInstances = await prisma.mandatoryPatrolInstance.findMany({
      where: {
        assignmentId: assignment.id,
        shiftDate: effectiveShiftDate,
      },
      orderBy: { sequence: 'asc' },
    });

    const formattedPatrols = updatedInstances.map((inst) => {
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

      return {
        id: inst.id,
        sequence: inst.sequence,
        configId: inst.configId,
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
