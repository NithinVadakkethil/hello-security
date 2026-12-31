import { AppError } from '../../common/errors/AppError';
import { ErrorCodes } from '../../common/errors/ErrorCodes';
import { HttpStatus } from '../../common/errors/HttpStatus';

import { ENTITY } from '../../common/constants/entities';
import { PREFIX } from '../../common/constants/prefixes';

import { counterService } from '../../common/counter/counter.service';
import { generateCode } from '../../common/utils/code-generator';

import { shiftRepository } from './shift.repository';

import { CreateShiftDto, UpdateShiftDto } from './shift.types';
import { CurrentUser } from '../../common/auth/current-user';
import { assertTenantAccess } from '../../common/auth/tenant-access';

import { prisma } from '../../database/prisma';
import { normalizeTimeInput, getEffectiveShiftDate } from '../mandatory-patrol/mandatory-patrol.util';
import { mandatoryPatrolService } from '../mandatory-patrol/mandatory-patrol.service';
import { DEFAULT_TIMEZONE } from '../../common/utils/date-formatter.util';
import { logger } from '../../common/logger/logger';

export function formatShiftResponse(shift: any) {
  if (!shift) return shift;

  let mandatoryPatrols: any[] = [];
  if (shift.mandatoryPatrolConfigs && Array.isArray(shift.mandatoryPatrolConfigs) && shift.mandatoryPatrolConfigs.length > 0) {
    mandatoryPatrols = shift.mandatoryPatrolConfigs.map((c: any) => ({
      id: c.id,
      sequence: c.sequence,
      requiredTime: c.requiredTime,
      windowBefore: c.windowBefore,
      windowAfter: c.windowAfter,
    }));
  } else {
    // Backward-compatibility synthesis from legacy columns
    if (shift.mandatoryPatrol1Time) {
      mandatoryPatrols.push({
        id: `mpc_1_${shift.id}`,
        sequence: 1,
        requiredTime: shift.mandatoryPatrol1Time,
        windowBefore: shift.mandatoryPatrol1WindowBefore ?? 15,
        windowAfter: shift.mandatoryPatrol1WindowAfter ?? 15,
      });
    }
    if (shift.mandatoryPatrol2Time) {
      mandatoryPatrols.push({
        id: `mpc_2_${shift.id}`,
        sequence: 2,
        requiredTime: shift.mandatoryPatrol2Time,
        windowBefore: shift.mandatoryPatrol2WindowBefore ?? 15,
        windowAfter: shift.mandatoryPatrol2WindowAfter ?? 15,
      });
    }
  }

  // Ensure legacy columns reflect first 2 patrols if present
  const patrol1 = mandatoryPatrols[0];
  const patrol2 = mandatoryPatrols[1];

  return {
    ...shift,
    mandatoryPatrols,
    mandatoryPatrol1Time: patrol1 ? patrol1.requiredTime : shift.mandatoryPatrol1Time ?? null,
    mandatoryPatrol1WindowBefore: patrol1 ? patrol1.windowBefore : shift.mandatoryPatrol1WindowBefore ?? 15,
    mandatoryPatrol1WindowAfter: patrol1 ? patrol1.windowAfter : shift.mandatoryPatrol1WindowAfter ?? 15,
    mandatoryPatrol2Time: patrol2 ? patrol2.requiredTime : shift.mandatoryPatrol2Time ?? null,
    mandatoryPatrol2WindowBefore: patrol2 ? patrol2.windowBefore : shift.mandatoryPatrol2WindowBefore ?? 15,
    mandatoryPatrol2WindowAfter: patrol2 ? patrol2.windowAfter : shift.mandatoryPatrol2WindowAfter ?? 15,
  };
}

export class ShiftService {
  async create(clientId: string, dto: CreateShiftDto) {
    if (dto.startTime) {
      dto.startTime = normalizeTimeInput(dto.startTime) || dto.startTime;
    }
    if (dto.endTime) {
      dto.endTime = normalizeTimeInput(dto.endTime) || dto.endTime;
    }

    // Determine normalized mandatory patrols list
    let patrolsToCreate: Array<{
      sequence: number;
      requiredTime: string;
      windowBefore: number;
      windowAfter: number;
    }> = [];

    if (dto.mandatoryPatrols && Array.isArray(dto.mandatoryPatrols) && dto.mandatoryPatrols.length > 0) {
      patrolsToCreate = dto.mandatoryPatrols.map((p, idx) => ({
        sequence: p.sequence ?? idx + 1,
        requiredTime: normalizeTimeInput(p.requiredTime) || p.requiredTime,
        windowBefore: p.windowBefore ?? 15,
        windowAfter: p.windowAfter ?? 15,
      }));
    } else {
      if (dto.mandatoryPatrol1Time) {
        patrolsToCreate.push({
          sequence: 1,
          requiredTime: normalizeTimeInput(dto.mandatoryPatrol1Time) || dto.mandatoryPatrol1Time,
          windowBefore: dto.mandatoryPatrol1WindowBefore ?? 15,
          windowAfter: dto.mandatoryPatrol1WindowAfter ?? 15,
        });
      }
      if (dto.mandatoryPatrol2Time) {
        patrolsToCreate.push({
          sequence: 2,
          requiredTime: normalizeTimeInput(dto.mandatoryPatrol2Time) || dto.mandatoryPatrol2Time,
          windowBefore: dto.mandatoryPatrol2WindowBefore ?? 15,
          windowAfter: dto.mandatoryPatrol2WindowAfter ?? 15,
        });
      }
    }

    // Populate legacy columns for backward compatibility
    const p1 = patrolsToCreate[0];
    const p2 = patrolsToCreate[1];
    dto.mandatoryPatrol1Time = p1 ? p1.requiredTime : null;
    dto.mandatoryPatrol1WindowBefore = p1 ? p1.windowBefore : 15;
    dto.mandatoryPatrol1WindowAfter = p1 ? p1.windowAfter : 15;
    dto.mandatoryPatrol2Time = p2 ? p2.requiredTime : null;
    dto.mandatoryPatrol2WindowBefore = p2 ? p2.windowBefore : 15;
    dto.mandatoryPatrol2WindowAfter = p2 ? p2.windowAfter : 15;

    const existing = await shiftRepository.findByName(clientId, dto.name);
    if (existing) {
      throw new AppError(
        HttpStatus.CONFLICT,
        ErrorCodes.VALIDATION_ERROR,
        'Shift already exists.',
      );
    }

    if (dto.startTime === dto.endTime) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Start time and end time cannot be the same.',
      );
    }

    const shiftCount = await prisma.shift.count({ where: { clientId } });
    if (shiftCount === 0) {
      await prisma.counter.upsert({
        where: {
          entity_clientId: {
            entity: ENTITY.SHIFT,
            clientId,
          },
        },
        update: { value: 0 },
        create: {
          entity: ENTITY.SHIFT,
          clientId,
          value: 0,
        },
      });
    }

    let sequence = await counterService.next(ENTITY.SHIFT, clientId);
    let shiftCode = generateCode(PREFIX.SHIFT, sequence);

    let existingShiftCode = await shiftRepository.findByShiftCode(clientId, shiftCode);

    while (existingShiftCode) {
      sequence = await counterService.next(ENTITY.SHIFT, clientId);
      shiftCode = generateCode(PREFIX.SHIFT, sequence);
      existingShiftCode = await shiftRepository.findByShiftCode(clientId, shiftCode);
    }

    const created = await prisma.$transaction(async (tx) => {
      const shiftRecord = await tx.shift.create({
        data: {
          clientId,
          shiftCode,
          name: dto.name,
          startTime: dto.startTime,
          endTime: dto.endTime,
          description: dto.description,
          mandatoryPatrol1Time: dto.mandatoryPatrol1Time,
          mandatoryPatrol1WindowBefore: dto.mandatoryPatrol1WindowBefore,
          mandatoryPatrol1WindowAfter: dto.mandatoryPatrol1WindowAfter,
          mandatoryPatrol2Time: dto.mandatoryPatrol2Time,
          mandatoryPatrol2WindowBefore: dto.mandatoryPatrol2WindowBefore,
          mandatoryPatrol2WindowAfter: dto.mandatoryPatrol2WindowAfter,
        },
      });

      if (patrolsToCreate.length > 0) {
        await tx.mandatoryPatrolConfig.createMany({
          data: patrolsToCreate.map((p, idx) => ({
            shiftId: shiftRecord.id,
            sequence: idx + 1,
            requiredTime: p.requiredTime,
            windowBefore: p.windowBefore,
            windowAfter: p.windowAfter,
          })),
        });
      }

      return tx.shift.findUnique({
        where: { id: shiftRecord.id },
        include: {
          mandatoryPatrolConfigs: {
            orderBy: { sequence: 'asc' },
          },
        },
      });
    });

    return formatShiftResponse(created);
  }

  async list(clientId?: string, isActive?: boolean, siteId?: string) {
    const shifts = await shiftRepository.list(clientId, isActive, siteId);
    return shifts.map(formatShiftResponse);
  }

  async get(id: string, user?: CurrentUser) {
    const shift = await shiftRepository.findById(id);

    if (!shift) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Shift not found.',
      );
    }

    await assertTenantAccess(
      user,
      shift.clientId,
      'Access denied. Shift does not belong to your organization.',
    );

    return formatShiftResponse(shift);
  }

  async update(id: string, dto: UpdateShiftDto, user?: CurrentUser) {
    const shift = await this.get(id, user);

    if (dto.name && dto.name !== shift.name) {
      const existing = await shiftRepository.findByName(
        shift.clientId,
        dto.name,
      );

      if (existing) {
        throw new AppError(
          HttpStatus.CONFLICT,
          ErrorCodes.VALIDATION_ERROR,
          'Shift already exists.',
        );
      }
    }

    if (dto.startTime) {
      dto.startTime = normalizeTimeInput(dto.startTime) || dto.startTime;
    }
    if (dto.endTime) {
      dto.endTime = normalizeTimeInput(dto.endTime) || dto.endTime;
    }

    const effectiveStartTime = dto.startTime || shift.startTime;
    const effectiveEndTime = dto.endTime || shift.endTime;

    if (effectiveStartTime && effectiveEndTime && effectiveStartTime === effectiveEndTime) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Start time and end time cannot be the same.',
      );
    }

    let patrolsToSync: Array<{
      id?: string;
      sequence: number;
      requiredTime: string;
      windowBefore: number;
      windowAfter: number;
    }> | null = null;

    if (dto.mandatoryPatrols !== undefined) {
      patrolsToSync = dto.mandatoryPatrols.map((p, idx) => ({
        id: p.id,
        sequence: p.sequence ?? idx + 1,
        requiredTime: normalizeTimeInput(p.requiredTime) || p.requiredTime,
        windowBefore: p.windowBefore ?? 15,
        windowAfter: p.windowAfter ?? 15,
      }));
    } else if (dto.mandatoryPatrol1Time !== undefined || dto.mandatoryPatrol2Time !== undefined) {
      patrolsToSync = [];
      const existingSeq1 = Array.isArray(shift.mandatoryPatrolConfigs)
        ? shift.mandatoryPatrolConfigs.find((c: any) => c.sequence === 1)
        : undefined;
      const existingSeq2 = Array.isArray(shift.mandatoryPatrolConfigs)
        ? shift.mandatoryPatrolConfigs.find((c: any) => c.sequence === 2)
        : undefined;
      const p1Time = dto.mandatoryPatrol1Time !== undefined ? dto.mandatoryPatrol1Time : shift.mandatoryPatrol1Time;
      const p2Time = dto.mandatoryPatrol2Time !== undefined ? dto.mandatoryPatrol2Time : shift.mandatoryPatrol2Time;
      if (p1Time) {
        patrolsToSync.push({
          id: existingSeq1?.id,
          sequence: 1,
          requiredTime: normalizeTimeInput(p1Time) || p1Time,
          windowBefore: dto.mandatoryPatrol1WindowBefore ?? shift.mandatoryPatrol1WindowBefore ?? 15,
          windowAfter: dto.mandatoryPatrol1WindowAfter ?? shift.mandatoryPatrol1WindowAfter ?? 15,
        });
      }
      if (p2Time) {
        patrolsToSync.push({
          id: existingSeq2?.id,
          sequence: 2,
          requiredTime: normalizeTimeInput(p2Time) || p2Time,
          windowBefore: dto.mandatoryPatrol2WindowBefore ?? shift.mandatoryPatrol2WindowBefore ?? 15,
          windowAfter: dto.mandatoryPatrol2WindowAfter ?? shift.mandatoryPatrol2WindowAfter ?? 15,
        });
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      const shiftUpdateData: any = {
        ...(dto.name && { name: dto.name }),
        ...(dto.startTime && { startTime: dto.startTime }),
        ...(dto.endTime && { endTime: dto.endTime }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      };

      if (patrolsToSync !== null) {
        const p1 = patrolsToSync[0];
        const p2 = patrolsToSync[1];
        shiftUpdateData.mandatoryPatrol1Time = p1 ? p1.requiredTime : null;
        shiftUpdateData.mandatoryPatrol1WindowBefore = p1 ? p1.windowBefore : 15;
        shiftUpdateData.mandatoryPatrol1WindowAfter = p1 ? p1.windowAfter : 15;
        shiftUpdateData.mandatoryPatrol2Time = p2 ? p2.requiredTime : null;
        shiftUpdateData.mandatoryPatrol2WindowBefore = p2 ? p2.windowBefore : 15;
        shiftUpdateData.mandatoryPatrol2WindowAfter = p2 ? p2.windowAfter : 15;

        // Preserve existing MandatoryPatrolConfig IDs in-place so employee assignments
        // and historical MandatoryPatrolInstances keep stable references across shift edits.
        const existingConfigs =
          typeof tx.mandatoryPatrolConfig.findMany === 'function'
            ? (await tx.mandatoryPatrolConfig.findMany({
                where: { shiftId: id },
                orderBy: { sequence: 'asc' },
              })) || []
            : Array.isArray(shift.mandatoryPatrolConfigs)
            ? shift.mandatoryPatrolConfigs
            : [];

        const existingIds = new Set(existingConfigs.map((c: any) => c.id));
        const keptEntries = patrolsToSync
          .map((p, idx) => ({
            ...p,
            targetSequence: idx + 1,
          }))
          .filter((p) => p.id && existingIds.has(p.id));
        const keptIdSet = new Set(keptEntries.map((p) => p.id as string));

        const idsToDelete = existingConfigs
          .map((c: any) => c.id)
          .filter((cid: string) => !keptIdSet.has(cid));

        if (idsToDelete.length > 0 && keptIdSet.size === 0) {
          await tx.mandatoryPatrolConfig.deleteMany({
            where: { shiftId: id },
          });
        } else if (idsToDelete.length > 0) {
          await tx.mandatoryPatrolConfig.deleteMany({
            where: {
              shiftId: id,
              id: { in: idsToDelete },
            },
          });
        }

        // Temporarily move kept sequences to negative range to avoid unique constraint
        // collisions when schedules are reordered or an earlier item is deleted.
        if (keptEntries.length > 0 && typeof tx.mandatoryPatrolConfig.update === 'function') {
          for (let i = 0; i < keptEntries.length; i++) {
            const entry = keptEntries[i];
            await tx.mandatoryPatrolConfig.update({
              where: { id: entry.id as string },
              data: { sequence: -(1000 + i) },
            });
          }

          for (const entry of keptEntries) {
            await tx.mandatoryPatrolConfig.update({
              where: { id: entry.id as string },
              data: {
                sequence: entry.targetSequence,
                requiredTime: entry.requiredTime,
                windowBefore: entry.windowBefore,
                windowAfter: entry.windowAfter,
              },
            });
          }
        }

        const newEntries = patrolsToSync
          .map((p, idx) => ({
            ...p,
            targetSequence: idx + 1,
          }))
          .filter((p) => !p.id || !existingIds.has(p.id));

        if (newEntries.length > 0) {
          await tx.mandatoryPatrolConfig.createMany({
            data: newEntries.map((p) => ({
              shiftId: id,
              sequence: p.targetSequence,
              requiredTime: p.requiredTime,
              windowBefore: p.windowBefore,
              windowAfter: p.windowAfter,
            })),
          });
        }
      }

      await tx.shift.update({
        where: { id },
        data: shiftUpdateData,
      });

      return tx.shift.findUnique({
        where: { id },
        include: {
          mandatoryPatrolConfigs: {
            orderBy: { sequence: 'asc' },
          },
        },
      });
    });

    // Sync mandatory patrol instances for active assignments of this shift
    try {
      const activeAssignments = await prisma.guardAssignment.findMany({
        where: { shiftId: id, isActive: true },
        include: { shift: true, site: true },
      });
      const now = new Date();
      for (const assignment of activeAssignments) {
        const timeZone = (assignment.site as any)?.timeZone || DEFAULT_TIMEZONE;
        const effectiveDate = getEffectiveShiftDate(
          assignment.shift?.startTime,
          assignment.shift?.endTime,
          now,
          timeZone,
        );
        await mandatoryPatrolService.syncMandatoryPatrolInstancesForAssignment(assignment.id, effectiveDate);
      }
    } catch (err: any) {
      logger.warn(`Failed to auto-resync mandatory patrols after shift update: ${err.message}`);
    }

    return formatShiftResponse(updated);
  }

  async activate(id: string, user?: CurrentUser) {
    await this.get(id, user);

    await shiftRepository.activate(id);

    return {
      message: 'Shift activated successfully.',
    };
  }

  async deactivate(id: string, user?: CurrentUser) {
    await this.get(id, user);

    await shiftRepository.deactivate(id);

    return {
      message: 'Shift deactivated successfully.',
    };
  }
}

export const shiftService = new ShiftService();
