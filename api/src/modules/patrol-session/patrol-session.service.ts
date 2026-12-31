import { PatrolStatus } from '@prisma/client';

import { AppError } from '../../common/errors/AppError';
import { ErrorCodes } from '../../common/errors/ErrorCodes';
import { HttpStatus } from '../../common/errors/HttpStatus';
import { logger } from '../../common/logger/logger';
import { notificationQueueService } from '../../common/queue/notification-queue.service';
import { prisma } from '../../database/prisma';

import { assignmentRepository } from '../assignment/assignment.repository';
import { patrolSessionRepository } from './patrol-session.repository';
import { mandatoryPatrolService } from '../mandatory-patrol/mandatory-patrol.service';
import { notificationService } from '../notification/notification.service';
import { CurrentUser } from '../../common/auth/current-user';
import { getSupervisorScope } from '../../common/auth/supervisor-scope';
import { resolveEmployeeId } from '../../common/auth/resolve-employee';
import { assertTenantAccess } from '../../common/auth/tenant-access';
import { ListPatrolSessionsQuery } from './patrol-session.types';

export class PatrolSessionService {
  async start(
    clientId: string,
    employeeId: string,
    targetAssignmentId?: string,
    resolveExistingPatrol?: boolean,
    customStartedAt?: string | Date,
    mandatoryPatrolConfigId?: string,
  ) {
    if (!employeeId) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.UNAUTHORIZED,
        'Employee account not found.',
      );
    }

    let assignment;
    if (targetAssignmentId) {
      assignment = await assignmentRepository.findById(targetAssignmentId);
      if (!assignment || assignment.employeeId !== employeeId || !assignment.isActive) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.NOT_FOUND,
          'Specified active assignment not found for this employee.',
        );
      }
    } else {
      assignment = await assignmentRepository.findEmployeeActiveAssignment(employeeId);
    }

    if (!assignment) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.NOT_FOUND,
        'No active assignment found.',
      );
    }

    const isDirect =
      (assignment as any)?.assignmentType === 'DIRECT_CHECKPOINTS' ||
      (!assignment?.patrolRoute && (assignment?.assignmentGates?.length || 0) > 0);

    const totalConfigured = isDirect
      ? (assignment?.assignmentGates?.length || 0)
      : ((assignment?.patrolRoute as any)?.routeGates?.length || 0);

    const activeGates = isDirect
      ? (assignment?.assignmentGates || []).filter((ag: any) => !ag.gate || ag.gate.isActive !== false)
      : ((assignment?.patrolRoute as any)?.routeGates || []).filter((rg: any) => !rg.gate || rg.gate.isActive !== false);

    if (totalConfigured > 0 && activeGates.length === 0) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Cannot start patrol session: all assigned checkpoints are deactivated.',
      );
    }

    // Parse provided event timestamp or fallback to server time
    let startedAt = new Date();
    if (customStartedAt) {
      const parsed = new Date(customStartedAt);
      if (!isNaN(parsed.getTime())) {
        // Sanity check: allow up to 5 mins in future for minor clock skew
        const maxFuture = Date.now() + 5 * 60 * 1000;
        startedAt = parsed.getTime() > maxFuture ? new Date() : parsed;
      }
    }

    // Single active patrol rule: Check for ANY active session for this employee
    const running = await patrolSessionRepository.findActiveByEmployee(employeeId);

    if (running) {
      // 1. Idempotency Guard for offline retry:
      // If the running session is for the exact same assignment, and startedAt is close or customStartedAt matches
      if (running.assignmentId === assignment.id) {
        const timeDiff = customStartedAt
          ? Math.abs(new Date(customStartedAt).getTime() - running.startedAt.getTime())
          : Math.abs(Date.now() - running.startedAt.getTime());
        // If within 10 minutes or matching timestamp, treat as idempotent replay of the same start
        if (timeDiff < 10 * 60 * 1000) {
          logger.info(
            `[PatrolSessionService] Idempotent start request for employee ${employeeId} on assignment ${assignment.id}. Returning existing running session ${running.id}.`,
          );
          return running;
        }
      }

      const scannedCount = await prisma.patrolCheckpoint.count({
        where: { patrolSessionId: running.id },
      });

      // 2. Offline Synchronization Auto-Resolution Guard:
      // If request has customStartedAt (replaying an offline patrol session), or resolveExistingPatrol is true,
      // safely auto-resolve the prior session so that offline queues can drain sequentially without deadlocking on 409.
      const shouldAutoResolve = resolveExistingPatrol || Boolean(customStartedAt);

      if (!shouldAutoResolve) {
        // Return structured conflict error payload (whether 0 scans or >0 scans)
        throw new AppError(
          HttpStatus.CONFLICT,
          'ACTIVE_PATROL_EXISTS',
          'You already have a patrol in progress.',
          {
            activePatrolSessionId: running.id,
            patrolCode: running.patrolCode,
            routeName: running.assignment?.patrolRoute?.name || 'Direct Checkpoints',
            siteName: running.assignment?.site?.name || 'Monitored Site',
            scannedCheckpointCount: scannedCount,
          },
        );
      } else {
        // User confirmed resolution or offline sync auto-resolution
        if (scannedCount >= 1) {
          const lastCheckpoint = await prisma.patrolCheckpoint.findFirst({
            where: { patrolSessionId: running.id },
            orderBy: [{ completedAt: 'desc' }, { scannedAt: 'desc' }],
          });

          let endedAt = lastCheckpoint?.completedAt || lastCheckpoint?.scannedAt || new Date();
          if (startedAt && startedAt.getTime() > running.startedAt.getTime() && endedAt.getTime() > startedAt.getTime()) {
            endedAt = startedAt;
          }

          const totalDuration = Math.max(
            0,
            Math.round((endedAt.getTime() - running.startedAt.getTime()) / 1000),
          );
          await patrolSessionRepository.update(running.id, {
            status: PatrolStatus.COMPLETED,
            endedAt,
            totalDuration,
            remarks: 'Auto-completed upon starting a new patrol session.',
          });

          // Enqueue completed patrol email notification asynchronously
          notificationQueueService
            .enqueueCompletedPatrol(running.id, running.clientId)
            .catch((err) => {
              logger.error(
                `Failed to enqueue completed patrol notification for session ${running.id}: ${err.message}`,
              );
            });
        } else {
          // Cancel/discard abandoned 0-scan patrol session
          await patrolSessionRepository.cancel(running.id);
        }
      }
    }

    // Generate Patrol Code based on highest existing valid DB record
    const patrolCode = await patrolSessionRepository.getNextPatrolCode(clientId);

    // Only persist mandatoryPatrolConfigId if it exists on the assignment's shift
    let validMandatoryConfigId: string | undefined;
    if (mandatoryPatrolConfigId && assignment?.shiftId) {
      const cfg =
        typeof prisma.mandatoryPatrolConfig?.findFirst === 'function'
          ? await prisma.mandatoryPatrolConfig.findFirst({
              where: { id: mandatoryPatrolConfigId, shiftId: assignment.shiftId },
              select: { id: true },
            })
          : null;
      if (cfg) {
        validMandatoryConfigId = cfg.id;
      }
    }

    return patrolSessionRepository.create({
      clientId,
      assignmentId: assignment.id,
      patrolCode,
      startedAt,
      status: PatrolStatus.IN_PROGRESS,
      ...(validMandatoryConfigId ? { mandatoryPatrolConfigId: validMandatoryConfigId } : {}),
    });
  }

  async current(employeeId: string) {
    const assignment =
      await assignmentRepository.findEmployeeActiveAssignment(employeeId);

    if (!assignment) {
      return null;
    }

    return patrolSessionRepository.findActiveByAssignment(assignment.id);
  }

  async history(clientId: string, query?: ListPatrolSessionsQuery) {
    return patrolSessionRepository.list(clientId, query);
  }

  async pause(id: string, user?: CurrentUser) {
    const patrol = await patrolSessionRepository.findById(id);

    if (!patrol) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Patrol not found.',
      );
    }

    await assertTenantAccess(
      user,
      patrol.clientId,
      'Access denied. Patrol session does not belong to your organization.',
    );

    if (patrol.status !== PatrolStatus.IN_PROGRESS) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Patrol is not in progress.',
      );
    }

    return patrolSessionRepository.update(id, {
      status: PatrolStatus.PAUSED,
      pauseCount: patrol.pauseCount + 1,
    });
  }

  async resume(id: string, user?: CurrentUser) {
    const patrol = await patrolSessionRepository.findById(id);

    if (!patrol) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Patrol not found.',
      );
    }

    await assertTenantAccess(
      user,
      patrol.clientId,
      'Access denied. Patrol session does not belong to your organization.',
    );

    if (patrol.status !== PatrolStatus.PAUSED) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Patrol is not paused.',
      );
    }

    return patrolSessionRepository.update(id, {
      status: PatrolStatus.IN_PROGRESS,
    });
  }

  async complete(
    id: string,
    remarks?: string,
    customEndedAt?: string | Date,
    employeeId?: string,
    tenantId?: string,
    mandatoryOptions?: {
      mandatoryPatrolConfigId?: string;
      mandatoryPatrolInstanceId?: string;
    },
  ) {
    let patrol = await patrolSessionRepository.findById(id);

    // Resilient fallback for offline synchronization (Backward compatibility with distributed APKs):
    // If id is not found by ID (e.g. distributed APK sent an offline-session-* temp ID or unmapped CUID),
    // and employeeId is provided, resolve the employee's active running session unambiguously.
    if (!patrol && employeeId) {
      const activeSessions = await prisma.patrolSession.findMany({
        where: {
          status: { in: [PatrolStatus.IN_PROGRESS, PatrolStatus.PAUSED] },
          assignment: { employeeId },
          ...(tenantId ? { clientId: tenantId } : {}),
        },
        include: {
          assignment: {
            include: {
              employee: true,
              site: true,
              shift: true,
              patrolRoute: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      if (activeSessions.length > 1) {
        // Ambiguity Guard: multiple active sessions found; reject to prevent completing the wrong patrol
        throw new AppError(
          HttpStatus.CONFLICT,
          ErrorCodes.VALIDATION_ERROR,
          'Multiple active patrol sessions found for employee. Cannot resolve offline session unambiguously.',
        );
      } else if (activeSessions.length === 1) {
        const running = activeSessions[0];
        const fullPatrol = await patrolSessionRepository.findById(running.id);
        const resolvedSession = fullPatrol || running;
        patrol = resolvedSession as any;
        id = resolvedSession.id;
        logger.info(
          `[PatrolSessionService] Patrol session resolved: unambiguous active running patrol session ${resolvedSession.id} (${resolvedSession.patrolCode}) for employee ${employeeId}.`,
        );
      } else {
        // Idempotency: Check if the employee already completed a session recently matching this client
        const recentlyCompleted = await prisma.patrolSession.findFirst({
          where: {
            status: PatrolStatus.COMPLETED,
            assignment: { employeeId },
            ...(tenantId ? { clientId: tenantId } : {}),
          },
          orderBy: { endedAt: 'desc' },
        });

        if (recentlyCompleted) {
          logger.info(
            `[PatrolSessionService] Offline complete requested for ${id}, but employee ${employeeId} already completed session ${recentlyCompleted.id} (${recentlyCompleted.patrolCode}). Returning completed record idempotently.`,
          );
          const fullRecent = await patrolSessionRepository.findById(recentlyCompleted.id);
          return fullRecent || (recentlyCompleted as any);
        }
      }
    }

    if (!patrol) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Patrol not found.',
      );
    }

    // Strict Tenant and Client Isolation
    if (tenantId && patrol.clientId !== tenantId) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        ErrorCodes.FORBIDDEN,
        'Unauthorized access to patrol session.',
      );
    }

    if (patrol.status !== PatrolStatus.IN_PROGRESS && patrol.status !== PatrolStatus.PAUSED) {
      if (patrol.status === PatrolStatus.COMPLETED || patrol.status === PatrolStatus.CANCELLED) {
        logger.info(
          `[PatrolSessionService] Idempotent complete requested for session ${id} with status ${patrol.status}. Returning existing record.`,
        );
        return patrol;
      }
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Patrol is not in progress.',
      );
    }

    const checkpointCount = await prisma.patrolCheckpoint.count({
      where: { patrolSessionId: id },
    });

    if (checkpointCount === 0 && !customEndedAt) {
      return patrolSessionRepository.cancel(id);
    }

    let endedAt = new Date();
    if (customEndedAt) {
      const parsed = new Date(customEndedAt);
      if (!isNaN(parsed.getTime())) {
        const maxFuture = Date.now() + 5 * 60 * 1000;
        endedAt = parsed.getTime() > maxFuture ? new Date() : parsed;
      }
    }

    const totalDuration = Math.max(
      0,
      Math.round((endedAt.getTime() - patrol.startedAt.getTime()) / 1000),
    );

    const completedPatrol = await patrolSessionRepository.update(id, {
      status: PatrolStatus.COMPLETED,
      endedAt,
      totalDuration,
      remarks,
    });

    // Check if patrol completion satisfies an active mandatory patrol window
    try {
      const isMandatory = await mandatoryPatrolService.handlePatrolCompleted(
        completedPatrol,
        mandatoryOptions,
      );
      if (!isMandatory) {
        // Emit general PATROL_COMPLETED notification
        const sessionWithDetails = await patrolSessionRepository.findFullById(id);
        const employee = sessionWithDetails?.assignment?.employee;
        const site = sessionWithDetails?.assignment?.site;
        const shift = sessionWithDetails?.assignment?.shift;
        const employeeName = employee
          ? `${employee.firstName} ${employee.lastName || ''}`.trim()
          : 'Employee';
        const siteName = site?.name || 'Assigned Site';

        await notificationService.createNotification({
          clientId: completedPatrol.clientId,
          type: 'PATROL_COMPLETED',
          title: 'Patrol completed',
          message: `${employeeName} completed the assigned patrol at ${siteName}.`,
          entityType: 'PatrolSession',
          entityId: completedPatrol.id,
          metadata: {
            employeeId: employee?.id,
            employeeName,
            employeeRole: employee?.role,
            clientId: completedPatrol.clientId,
            siteId: site?.id,
            siteName,
            assignmentId: sessionWithDetails?.assignmentId,
            assignmentName: sessionWithDetails?.assignment?.patrolRoute?.name || 'Assigned Patrol',
            shiftId: shift?.id,
            shiftName: shift?.name,
            patrolSessionId: completedPatrol.id,
            completedAt: completedPatrol.endedAt,
          },
          idempotencyKey: `PATROL_COMPLETED_${completedPatrol.id}`,
        });
      }
    } catch (err: any) {
      logger.error(`Failed to process patrol completion notification: ${err.message}`);
    }

    // Asynchronously queue completed patrol email notification (non-blocking)
    notificationQueueService
      .enqueueCompletedPatrol(id, patrol.clientId)
      .catch((err) => {
        logger.error(
          `Failed to enqueue completed patrol notification for session ${id}: ${err.message}`,
        );
      });

    return completedPatrol;
  }

  async cancel(id: string, user?: CurrentUser) {
    if (user) {
      const patrol = await patrolSessionRepository.findById(id);
      if (patrol) {
        await assertTenantAccess(
          user,
          patrol.clientId,
          'Access denied. Patrol session does not belong to your organization.',
        );
      }
    }
    return patrolSessionRepository.cancel(id);
  }

  async findById(id: string, user?: CurrentUser) {
    const session = await patrolSessionRepository.findFullById(id);
    if (!session) return null;

    await assertTenantAccess(
      user,
      session.clientId,
      'Access denied. Patrol session does not belong to your organization.',
    );

    if (user && user.role === 'SUPERVISOR') {
      const scope = getSupervisorScope(user);
      const officerRole = session.assignment?.employee?.role;
      if (scope && officerRole && officerRole !== scope.supervisedRole) {
        throw new AppError(
          HttpStatus.FORBIDDEN,
          ErrorCodes.FORBIDDEN,
          'You are not authorized to view patrol details for this employee role.',
        );
      }
    } else if (
      user &&
      !['SUPER_ADMIN', 'CLIENT_ADMIN', 'MANAGER'].includes(user.role)
    ) {
      const authenticatedEmployeeId = await resolveEmployeeId(user);
      if (
        !session.assignment?.employeeId ||
        session.assignment.employeeId !== authenticatedEmployeeId
      ) {
        throw new AppError(
          HttpStatus.FORBIDDEN,
          ErrorCodes.FORBIDDEN,
          'You are not authorized to view patrol details for another employee.',
        );
      }
    }

    return session;
  }

  async verify(
    id: string,
    userId: string,
    dto: {
      verificationStatus: 'VERIFIED' | 'NOT_VERIFIED';
      supervisorRemarks?: string;
    },
    user?: CurrentUser,
  ) {
    const patrol = await patrolSessionRepository.findById(id);

    if (!patrol) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Patrol session not found.',
      );
    }

    await assertTenantAccess(
      user,
      patrol.clientId,
      'Access denied. Patrol session does not belong to your organization.',
    );

    if (user && user.role === 'SUPERVISOR') {
      const scope = getSupervisorScope(user);
      const officerRole = patrol.assignment?.employee?.role;
      if (scope && officerRole && officerRole !== scope.supervisedRole) {
        throw new AppError(
          HttpStatus.FORBIDDEN,
          ErrorCodes.FORBIDDEN,
          'You are not authorized to verify patrols for this employee role.',
        );
      }
    }

    if (
      dto.verificationStatus !== 'VERIFIED' &&
      dto.verificationStatus !== 'NOT_VERIFIED'
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Invalid verification status. Must be VERIFIED or NOT_VERIFIED.',
      );
    }

    const updateData: any = {
      verificationStatus: dto.verificationStatus,
      verifiedById: userId,
      verificationTime: new Date(),
      supervisorRemarks: dto.supervisorRemarks,
    };

    if (patrol.status === PatrolStatus.IN_PROGRESS || patrol.status === PatrolStatus.PAUSED) {
      updateData.status = PatrolStatus.COMPLETED;
      updateData.endedAt = patrol.endedAt || new Date();
      updateData.remarks = patrol.remarks || 'Completed & verified by supervisor.';
    }

    return patrolSessionRepository.verifyPatrolSession(id, updateData);
  }
}

export const patrolSessionService = new PatrolSessionService();
