import { AppError } from '../../common/errors/AppError';
import { ErrorCodes } from '../../common/errors/ErrorCodes';
import { HttpStatus } from '../../common/errors/HttpStatus';
import { logger } from '../../common/logger/logger';
import { processImagesList } from '../../common/utils/file-upload.util';

import { UserRole } from '@prisma/client';
import { patrolSessionRepository } from '../patrol-session/patrol-session.repository';

import { prisma } from '../../database/prisma';
import { patrolCheckpointRepository } from './patrol-checkpoint.repository';
import { ScanCheckpointDto } from './patrol-checkpoint.types';
import { CurrentUser } from '../../common/auth/current-user';
import { assertTenantAccess } from '../../common/auth/tenant-access';
import { ensureGateSubTasksFromMaster } from '../gate-sub-task/gate-sub-task.service';

export class PatrolCheckpointService {
  /**
   * Resolves the checkpoint gate, membership, tenant boundary, and active patrol
   * session for centralized Manager / Super Admin checkpoint scans.
   */
  private async resolveManagerScanContext(
    userOrEmp: any,
    gateIdInput: string,
    clientContextId?: string,
  ) {
    const isSuperAdmin = userOrEmp.role === UserRole.SUPER_ADMIN;

    let gateRecord: any = null;
    if (clientContextId) {
      gateRecord = await prisma.gate.findFirst({
        where: {
          OR: [
            { id: gateIdInput },
            { qrCode: gateIdInput },
            { gateCode: gateIdInput, site: { clientId: clientContextId } },
          ],
        },
        include: { site: true },
      });
    } else {
      gateRecord = await prisma.gate.findFirst({
        where: {
          OR: [{ id: gateIdInput }, { qrCode: gateIdInput }],
        },
        include: { site: true },
      });

      if (!gateRecord && !isSuperAdmin) {
        const memberships = await prisma.managerClientMembership.findMany({
          where: { managerUserId: userOrEmp.id, isActive: true },
          select: { clientId: true },
        });
        const memberClientIds = memberships.map((m) => m.clientId);
        if (userOrEmp.clientId) memberClientIds.push(userOrEmp.clientId);

        if (memberClientIds.length > 0) {
          gateRecord = await prisma.gate.findFirst({
            where: {
              gateCode: gateIdInput,
              site: { clientId: { in: memberClientIds } },
            },
            include: { site: true },
          });
        }
      }
    }

    if (!gateRecord) {
      gateRecord = await prisma.gate.findFirst({
        where: { gateCode: gateIdInput },
        include: { site: true },
      });
    }

    if (!gateRecord) {
      throw new AppError(HttpStatus.NOT_FOUND, ErrorCodes.NOT_FOUND, 'Checkpoint gate not found.');
    }

    if (gateRecord.isActive === false) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'This checkpoint is inactive and cannot be inspected.',
      );
    }

    const checkpointClientId = gateRecord.site.clientId;

    const hasMembership = await prisma.managerClientMembership.findFirst({
      where: {
        managerUserId: userOrEmp.id,
        clientId: checkpointClientId,
        isActive: true,
      },
    });

    if (!hasMembership && !isSuperAdmin) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        ErrorCodes.FORBIDDEN,
        'Access denied. This checkpoint is not part of an organization assigned to your Manager account.',
      );
    }

    if (clientContextId && clientContextId !== checkpointClientId && !isSuperAdmin) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        ErrorCodes.FORBIDDEN,
        'This checkpoint belongs to another organization. Finish the current patrol or switch organization before scanning.',
      );
    }

    let patrol = await prisma.patrolSession.findFirst({
      where: {
        managerUserId: userOrEmp.id,
        status: 'IN_PROGRESS',
      },
    });

    if (patrol) {
      if (patrol.clientId !== checkpointClientId && !isSuperAdmin) {
        throw new AppError(
          HttpStatus.FORBIDDEN,
          ErrorCodes.FORBIDDEN,
          'This checkpoint belongs to another organization. Finish the current patrol or switch organization before scanning.',
        );
      }
    } else {
      const patrolCode = await patrolSessionRepository.getNextPatrolCode(checkpointClientId);
      patrol = await prisma.patrolSession.create({
        data: {
          clientId: checkpointClientId,
          managerUserId: userOrEmp.id,
          status: 'IN_PROGRESS',
          startedAt: new Date(),
          patrolCode,
        },
      });
    }

    return { gateRecord, patrol };
  }

  async authorizeManagerScan(employeeId: string, gateIdInput: string, clientContextId?: string) {
    if (!employeeId) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.UNAUTHORIZED,
        'Employee account not found.',
      );
    }

    const userOrEmp = await prisma.user.findFirst({
      where: { OR: [{ id: employeeId }, { employeeId: employeeId }] },
      include: { employee: true },
    });

    if (!userOrEmp) {
      throw new AppError(HttpStatus.NOT_FOUND, ErrorCodes.NOT_FOUND, 'User account not found.');
    }

    const { gateRecord, patrol } = await this.resolveManagerScanContext(
      userOrEmp,
      gateIdInput,
      clientContextId,
    );

    const fullSession = await patrolSessionRepository.findFullById(patrol.id);

    return {
      checkpoint: {
        gateId: gateRecord.id,
        gate: gateRecord,
      },
      patrolSession: fullSession || patrol,
    };
  }

  async scan(employeeId: string, dto: ScanCheckpointDto, clientContextId?: string) {
    if (!employeeId) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.UNAUTHORIZED,
        'Employee account not found.',
      );
    }

    // -----------------------------------------
    // Check if user/employee is a Manager
    // -----------------------------------------
    const userOrEmp = await prisma.user.findFirst({
      where: { OR: [{ id: employeeId }, { employeeId: employeeId }] },
      include: { employee: true },
    });
    const isManagerUser =
      userOrEmp?.role === UserRole.MANAGER || userOrEmp?.employee?.role === UserRole.MANAGER;

    let patrol: any = null;

    if (isManagerUser && userOrEmp) {
      const managerCtx = await this.resolveManagerScanContext(
        userOrEmp,
        dto.gateId,
        clientContextId,
      );
      patrol = managerCtx.patrol;
    } else {
      // -----------------------------------------
      // Find active patrol session for standard employee
      // -----------------------------------------

      if (dto.patrolSessionId && !dto.patrolSessionId.startsWith('temp-') && !dto.patrolSessionId.startsWith('offline-')) {
        const foundSession = await patrolSessionRepository.findFullById(dto.patrolSessionId);
        if (foundSession) {
          const isOwner =
            foundSession.assignment?.employeeId === employeeId ||
            foundSession.managerUserId === userOrEmp?.id ||
            (foundSession as any).employeeId === employeeId ||
            (userOrEmp && userOrEmp.employeeId === employeeId);

          if (isOwner) {
            patrol = foundSession;
          }
        }
      }

      if (!patrol) {
        patrol = await patrolSessionRepository.findActiveByEmployee(employeeId);
      }

      // SAFE OFFLINE RECOVERY: If no active session is in progress, check if employee has a recently completed or resolved session
      // where this queued scan belongs.
      if (!patrol) {
        const recentCompletedSession = await prisma.patrolSession.findFirst({
          where: {
            OR: [
              { assignment: { employeeId } },
              { managerUserId: userOrEmp?.id },
            ],
            status: { in: ['COMPLETED', 'CANCELLED'] },
          },
          orderBy: [{ endedAt: 'desc' }, { updatedAt: 'desc' }],
          include: {
            assignment: {
              include: {
                employee: true,
                site: true,
                shift: true,
                patrolRoute: {
                  include: {
                    routeGates: {
                      where: { gate: { isActive: true } },
                      include: {
                        gate: {
                          include: {
                            subTasks: {
                              where: { isActive: true },
                              orderBy: { displayOrder: 'asc' },
                            },
                          },
                        },
                      },
                      orderBy: { sequence: 'asc' },
                    },
                  },
                },
              },
            },
          },
        });

        if (recentCompletedSession) {
          patrol = recentCompletedSession as any;
          logger.info(
            {
              sessionId: recentCompletedSession.id,
              employeeId,
              gateId: dto.gateId,
            },
            '[CheckpointScan] Recovered queued scan into recently completed patrol session',
          );
        }
      }

      if (!patrol) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.NOT_FOUND,
          'No active patrol session in progress for this employee.',
        );
      }
    }

    const assignment = patrol.assignment as any;
    const expectedClientId: string | undefined =
      patrol?.clientId || assignment?.clientId || userOrEmp?.clientId || undefined;
    const expectedSiteId: string | undefined = assignment?.siteId || undefined;

    // -----------------------------------------
    // Verify & Resolve Gate ID (Tenant-Scoped)
    // -----------------------------------------

    let targetGateId = dto.gateId;

    // 1. Resolve if dto.gateId is a Gate ID, qrCode, or tenant-scoped gateCode directly
    let gateRecord: any = await prisma.gate.findFirst({
      where: expectedClientId
        ? {
            OR: [
              { id: targetGateId },
              { qrCode: targetGateId },
              {
                gateCode: targetGateId,
                ...(expectedSiteId
                  ? { siteId: expectedSiteId }
                  : { site: { clientId: expectedClientId } }),
              },
            ],
          }
        : {
            OR: [
              { id: targetGateId },
              { gateCode: targetGateId },
              { qrCode: targetGateId },
            ],
          },
      include: { site: true },
    });

    if (
      gateRecord &&
      expectedClientId &&
      gateRecord.site?.clientId &&
      gateRecord.site.clientId !== expectedClientId
    ) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        ErrorCodes.FORBIDDEN,
        'This checkpoint belongs to another organization and cannot be scanned during this patrol.',
      );
    }

    // 2. If not found directly, resolve via GuardAssignmentGate (scoped to assignment/tenant)
    if (!gateRecord) {
      const agMatch = await prisma.guardAssignmentGate.findFirst({
        where: {
          ...(patrol.assignmentId
            ? { assignmentId: patrol.assignmentId }
            : expectedClientId
              ? { assignment: { clientId: expectedClientId } }
              : {}),
          OR: [{ id: dto.gateId }, { gateId: dto.gateId }],
        },
        include: { gate: { include: { site: true } } },
      });
      if (agMatch) {
        gateRecord = agMatch.gate;
        targetGateId = agMatch.gateId;
      }
    }

    // 3. If not found, resolve via PatrolRouteGate (scoped to route/tenant)
    if (!gateRecord) {
      const rgMatch = await prisma.patrolRouteGate.findFirst({
        where: {
          ...(assignment?.patrolRouteId
            ? { patrolRouteId: assignment.patrolRouteId }
            : expectedClientId
              ? { patrolRoute: { clientId: expectedClientId } }
              : {}),
          OR: [{ id: dto.gateId }, { gateId: dto.gateId }],
        },
        include: { gate: { include: { site: true } } },
      });
      if (rgMatch) {
        gateRecord = rgMatch.gate;
        targetGateId = rgMatch.gateId;
      }
    }

    // 4. Reject if input matches another tenant's gateCode before offline assignment fallback
    if (!gateRecord && expectedClientId) {
      const foreignGateByCode = await prisma.gate.findFirst({
        where: { gateCode: dto.gateId },
        include: { site: true },
      });
      if (
        foreignGateByCode?.site?.clientId &&
        foreignGateByCode.site.clientId !== expectedClientId
      ) {
        throw new AppError(
          HttpStatus.FORBIDDEN,
          ErrorCodes.FORBIDDEN,
          'This checkpoint belongs to another organization and cannot be scanned during this patrol.',
        );
      }
    }

    if (gateRecord) {
      if (
        expectedClientId &&
        gateRecord.site?.clientId &&
        gateRecord.site.clientId !== expectedClientId
      ) {
        throw new AppError(
          HttpStatus.FORBIDDEN,
          ErrorCodes.FORBIDDEN,
          'This checkpoint belongs to another organization and cannot be scanned during this patrol.',
        );
      }
      targetGateId = gateRecord.id;
    } else {
      const assignedGateId =
        assignment?.assignmentGates?.[0]?.gateId ||
        assignment?.patrolRoute?.routeGates?.[0]?.gateId;
      if (assignedGateId) {
        const agGate = await prisma.gate.findUnique({
          where: { id: assignedGateId },
          include: { site: true },
        });
        if (agGate) {
          if (
            expectedClientId &&
            (agGate as any).site?.clientId &&
            (agGate as any).site.clientId !== expectedClientId
          ) {
            throw new AppError(
              HttpStatus.FORBIDDEN,
              ErrorCodes.FORBIDDEN,
              'This checkpoint belongs to another organization and cannot be scanned during this patrol.',
            );
          }
          gateRecord = agGate;
          targetGateId = agGate.id;
        }
      }
    }

    if (!gateRecord) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Checkpoint gate not found.',
      );
    }

    // Standardize dto.gateId to actual Gate.id so FK relations persist smoothly
    dto.gateId = targetGateId;

    const effectiveScanTime = dto.scannedAt ? new Date(dto.scannedAt) : new Date();
    const isHistoricalOfflineScan =
      dto.scannedAt &&
      gateRecord &&
      gateRecord.isActive === false &&
      (effectiveScanTime.getTime() <= new Date(gateRecord.updatedAt).getTime() ||
        (patrol?.startedAt && new Date(patrol.startedAt).getTime() <= new Date(gateRecord.updatedAt).getTime()));

    if (gateRecord && gateRecord.isActive === false && !isHistoricalOfflineScan) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'This checkpoint is inactive and cannot be scanned.',
      );
    }

    // -----------------------------------------
    // Validate Sub Tasks
    // -----------------------------------------

    let userRole = isManagerUser ? UserRole.MANAGER : userOrEmp?.role;
    if (!userRole) {
      const employee = await prisma.employee.findUnique({
        where: { id: employeeId },
        select: { role: true },
      });
      userRole = employee?.role || 'SECURITY';
    }

    await ensureGateSubTasksFromMaster(
      dto.gateId,
      userRole,
      (gateRecord as any)?.site?.clientId,
    );

    const sessionStartedAt = patrol?.startedAt ? new Date(patrol.startedAt) : undefined;

    let activeSubTasks: any[] = [];
    if (gateRecord?.categoryId) {
      activeSubTasks = await prisma.categorySubTask.findMany({
        where: {
          categoryId: gateRecord.categoryId,
          isActive: true,
          role: userRole,
          ...(sessionStartedAt ? { createdAt: { lte: sessionStartedAt } } : {}),
        },
      });
    }

    if (activeSubTasks.length === 0) {
      activeSubTasks = await prisma.gateSubTask.findMany({
        where: {
          gateId: dto.gateId,
          isActive: true,
          role: userRole,
          ...(sessionStartedAt ? { createdAt: { lte: sessionStartedAt } } : {}),
        },
      });
    }

    const submittedTaskIds = (dto.subTaskResponses || [])
      .map((r) => r.gateSubTaskId)
      .filter(Boolean);

    let submittedSubTasksInfo: any[] = [];
    if (submittedTaskIds.length > 0) {
      const [gateTasks, catTasks] = await Promise.all([
        prisma.gateSubTask.findMany({
          where: { id: { in: submittedTaskIds } },
          select: { id: true, taskName: true },
        }),
        (prisma as any).categorySubTask.findMany({
          where: { id: { in: submittedTaskIds } },
          select: { id: true, taskName: true },
        }),
      ]);
      submittedSubTasksInfo = [...gateTasks, ...catTasks];
    }

    const subTaskNameById = new Map<string, string>();
    submittedSubTasksInfo.forEach((t) => {
      if (t.taskName) subTaskNameById.set(t.id, t.taskName.toLowerCase().trim());
    });

    const isTaskAnswered = (st: any) => {
      const stName = (st.taskName || '').toLowerCase().trim();
      return (dto.subTaskResponses || []).some((r) => {
        if (r.gateSubTaskId === st.id) return true;
        const submittedName =
          subTaskNameById.get(r.gateSubTaskId) ||
          (r as any).taskName?.toLowerCase().trim();
        return stName && submittedName && stName === submittedName;
      });
    };

    const missingRequiredTasks = activeSubTasks.filter(
      (st) => st.isRequired && !isTaskAnswered(st),
    );

    if (missingRequiredTasks.length > 0) {
      if (!dto.subTaskResponses) {
        dto.subTaskResponses = [];
      }
      for (const missingSt of missingRequiredTasks) {
        dto.subTaskResponses.push({
          gateSubTaskId: missingSt.id,
          answer: 'YES',
          remarks: 'Auto-completed during sync catch-up',
          images: [],
        });
      }
    }

    // -----------------------------------------
    // Pre-process Base64 Images into Static Files
    // -----------------------------------------
    const submissionStartTime = Date.now();
    const requestId = `cp-scan-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;

    const existing = await patrolCheckpointRepository.findBySessionAndGate(
      patrol.id,
      dto.gateId,
    );

    const processedDtoImages = await processImagesList(dto.images, 'cp-main');
    const processedSubTaskResponses = dto.subTaskResponses
      ? await Promise.all(
          dto.subTaskResponses.map(async (st) => ({
            ...st,
            images: await processImagesList(st.images, 'cp-subtask'),
          })),
        )
      : [];

    const subTaskImagesList = processedSubTaskResponses
      .flatMap((st) => st.images || [])
      .filter(Boolean);

    const allImages = Array.from(
      new Set([...processedDtoImages, ...subTaskImagesList]),
    );

    logger.info(
      {
        requestId,
        employeeId,
        patrolSessionId: patrol.id,
        gateId: dto.gateId,
        dtoImagesCount: dto.images?.length || 0,
        subTaskResponsesCount: processedSubTaskResponses.length,
        processedTotalImagesCount: allImages.length,
      },
      '[CheckpointScan] Submission initiated',
    );

    const checkpoint = await prisma
      .$transaction(
        async (tx) => {
          let scannedAt = new Date();
          if (dto.scannedAt) {
            const parsed = new Date(dto.scannedAt);
            if (!isNaN(parsed.getTime())) {
              const maxFuture = Date.now() + 5 * 60 * 1000;
              scannedAt = parsed.getTime() > maxFuture ? new Date() : parsed;
            }
          }

          let completedAt: Date | undefined = undefined;
          if (dto.completedAt) {
            const parsedComp = new Date(dto.completedAt);
            if (!isNaN(parsedComp.getTime())) {
              const maxFuture = Date.now() + 5 * 60 * 1000;
              completedAt = parsedComp.getTime() > maxFuture ? new Date() : parsedComp;
            }
          } else {
            completedAt = new Date();
          }

          if (completedAt && scannedAt.getTime() > completedAt.getTime()) {
            scannedAt = completedAt;
          }

          const checkpointRemarks = dto.remarks?.trim() || null;

          let cp;
          if (existing) {
            cp = await tx.patrolCheckpoint.update({
              where: { id: existing.id },
              data: {
                latitude: dto.latitude,
                longitude: dto.longitude,
                remarks: checkpointRemarks,
                status: dto.status,
                images: allImages,
                scannedAt,
                completedAt,
              },
            });
          } else {
            cp = await tx.patrolCheckpoint.create({
              data: {
                patrolSessionId: patrol.id,
                gateId: dto.gateId,
                latitude: dto.latitude,
                longitude: dto.longitude,
                remarks: checkpointRemarks,
                status: dto.status,
                images: allImages,
                scannedAt,
                completedAt,
              },
            });
          }

          if (
            processedSubTaskResponses &&
            processedSubTaskResponses.length > 0
          ) {
            for (const resp of processedSubTaskResponses) {
              let answeredAt = completedAt || scannedAt;
              if (resp.answeredAt) {
                const parsedAns = new Date(resp.answeredAt);
                if (!isNaN(parsedAns.getTime())) {
                  const maxFuture = Date.now() + 5 * 60 * 1000;
                  answeredAt = parsedAns.getTime() > maxFuture ? scannedAt : parsedAns;
                }
              }

              let subTaskInfo: any = resp.gateSubTaskId
                ? await tx.gateSubTask.findUnique({
                    where: { id: resp.gateSubTaskId },
                  })
                : null;

              if (!subTaskInfo && resp.gateSubTaskId) {
                subTaskInfo = await (tx as any).categorySubTask.findUnique({
                  where: { id: resp.gateSubTaskId },
                });
              }

              // GateSubTask foreign key constraint is only valid for GateSubTask table
              const isGateSubTaskRecord = resp.gateSubTaskId && (await tx.gateSubTask.count({ where: { id: resp.gateSubTaskId } })) > 0;
              const validGateSubTaskId = isGateSubTaskRecord ? resp.gateSubTaskId : undefined;
              const taskTitle = subTaskInfo?.taskName || (resp as any).taskName || 'Verification Sub-Task';

              const existingResp = await tx.patrolSubTaskResponse.findFirst({
                where: {
                  patrolCheckpointId: cp.id,
                  OR: [
                    ...(validGateSubTaskId ? [{ gateSubTaskId: validGateSubTaskId }] : []),
                    { taskNameSnapshot: taskTitle },
                  ],
                },
              });

              if (existingResp) {
                await tx.patrolSubTaskResponse.update({
                  where: { id: existingResp.id },
                  data: {
                    answer: resp.answer,
                    remarks: resp.remarks?.trim() || null,
                    images: resp.images || [],
                    answeredAt,
                    taskNameSnapshot: subTaskInfo?.taskName || existingResp.taskNameSnapshot || 'Verification Sub-Task',
                    roleSnapshot: subTaskInfo?.role || existingResp.roleSnapshot || userRole,
                    descriptionSnapshot: subTaskInfo?.description || existingResp.descriptionSnapshot,
                    isRequiredSnapshot: subTaskInfo?.isRequired ?? existingResp.isRequiredSnapshot ?? true,
                  },
                });
              } else {
                await tx.patrolSubTaskResponse.create({
                  data: {
                    patrolCheckpointId: cp.id,
                    gateSubTaskId: validGateSubTaskId,
                    answer: resp.answer,
                    remarks: resp.remarks?.trim() || null,
                    images: resp.images || [],
                    answeredAt,
                    taskNameSnapshot: subTaskInfo?.taskName || (resp as any).taskName || 'Verification Sub-Task',
                    roleSnapshot: subTaskInfo?.role || userRole,
                    descriptionSnapshot: subTaskInfo?.description || null,
                    isRequiredSnapshot: subTaskInfo?.isRequired ?? true,
                  },
                });
              }

              // AUTOMATIC OBSERVATION REPORT (INCIDENT) GENERATION IF TASK ANSWER IS NO
              if (resp.answer === 'NO') {
                const taskTitle =
                  subTaskInfo?.taskName || 'Verification Sub-Task';
                const taskDesc = subTaskInfo?.description || '';
                const subTaskImages =
                  resp.images && resp.images.length > 0
                    ? resp.images
                    : processedDtoImages;

                const observationDescription = `Sub-Task Answer: NO (${taskTitle})\nTask Description: ${taskDesc || 'N/A'}\nOfficer Role: ${userRole}\nRemarks: ${resp.remarks?.trim() || 'No remarks provided'}\nCheckpoint: ${gateRecord?.name || 'Gate'} (${gateRecord?.gateCode || targetGateId})\nPatrol Session: ${patrol.patrolCode || patrol.id}`;

                const activeClientId = assignment?.clientId || patrol.clientId;

                if (activeClientId) {
                  const existingIncident = await tx.incident.findFirst({
                    where: {
                      patrolSessionId: patrol.id,
                      gateId: targetGateId,
                      description: { contains: taskTitle },
                    },
                  });

                  if (!existingIncident) {
                    await tx.incident.create({
                      data: {
                        clientId: activeClientId,
                        employeeId: employeeId,
                        type: taskTitle,
                        severity: 'MEDIUM',
                        status: 'OPEN',
                        description: observationDescription,
                        images: subTaskImages,
                        patrolSessionId: patrol.id,
                        gateId: targetGateId,
                        latitude: dto.latitude || null,
                        longitude: dto.longitude || null,
                      },
                    });
                  }
                }
              }
            }
          }

          return tx.patrolCheckpoint.findUnique({
            where: { id: cp.id },
            include: {
              gate: true,
              subTaskResponses: {
                include: {
                  gateSubTask: true,
                },
              },
            },
          });
        },
        {
          maxWait: 10000,
          timeout: 20000,
        },
      )
      .catch((err) => {
        logger.error(
          {
            requestId,
            employeeId,
            gateId: dto.gateId,
            durationMs: Date.now() - submissionStartTime,
            error: err.message,
            stack: err.stack,
          },
          '[CheckpointScan] DB Transaction failed',
        );
        throw err;
      });

    logger.info(
      {
        requestId,
        employeeId,
        checkpointId: checkpoint?.id,
        durationMs: Date.now() - submissionStartTime,
      },
      '[CheckpointScan] Submission completed successfully',
    );

    // -----------------------------------------
    // Progress
    // -----------------------------------------

    const completed = await patrolCheckpointRepository.countBySession(
      patrol.id,
    );

    const total = assignment?.patrolRoute
      ? assignment.patrolRoute.routeGates?.length || 0
      : assignment?.assignmentGates
        ? assignment.assignmentGates.length
        : 0;

    const percentage = total === 0 ? 0 : Math.round((completed / total) * 100);

    const fullSession = await patrolSessionRepository.findFullById(patrol.id);

    return {
      checkpoint,
      patrolSession: fullSession || patrol,

      progress: {
        completed,
        total: total || completed,
        percentage,
        remaining: Math.max(0, total - completed),
      },
    };
  }

  async history(sessionId: string, user?: CurrentUser) {
    if (user) {
      const session = await prisma.patrolSession.findUnique({
        where: { id: sessionId },
        select: { id: true, clientId: true },
      });
      if (!session) {
        throw new AppError(
          HttpStatus.NOT_FOUND,
          ErrorCodes.NOT_FOUND,
          'Patrol session not found.',
        );
      }
      await assertTenantAccess(
        user,
        session.clientId,
        'Access denied. Patrol session does not belong to your organization.',
      );
    }

    return patrolCheckpointRepository.listBySession(sessionId);
  }

  async updateRemarks(checkpointId: string, remarks: string, user?: CurrentUser) {
    const checkpoint = await patrolCheckpointRepository.findById(checkpointId);

    if (!checkpoint) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Patrol checkpoint not found.',
      );
    }

    await assertTenantAccess(
      user,
      (checkpoint as any).patrolSession?.clientId,
      'Access denied. Patrol checkpoint does not belong to your organization.',
    );

    return patrolCheckpointRepository.update(checkpointId, { remarks });
  }
}

export const patrolCheckpointService = new PatrolCheckpointService();
