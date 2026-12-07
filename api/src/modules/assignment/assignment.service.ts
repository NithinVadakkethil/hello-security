import { AppError } from '../../common/errors/AppError';
import { ErrorCodes } from '../../common/errors/ErrorCodes';
import { HttpStatus } from '../../common/errors/HttpStatus';
import { logger } from '../../common/logger/logger';
import { DEFAULT_TIMEZONE } from '../../common/utils/date-formatter.util';
import { prisma } from '../../database/prisma';

import { employeeRepository } from '../employee/employee.repository';
import { gateRepository } from '../gate/gate.repository';
import { mandatoryPatrolService } from '../mandatory-patrol/mandatory-patrol.service';
import {
  getEffectiveShiftDate,
  resolveEffectiveMandatoryConfigs,
  resolveShiftMandatoryConfigs,
} from '../mandatory-patrol/mandatory-patrol.util';
import { patrolRouteRepository } from '../patrol-route/patrol-route.repository';
import { shiftRepository } from '../shift/shift.repository';
import { siteRepository } from '../site/site.repository';

import { assignmentRepository } from './assignment.repository';
import { CreateAssignmentDto, UpdateAssignmentDto } from './assignment.types';

export function hydrateGateSubTasks(gate: any) {
  if (!gate) return gate;
  const directSubTasks = Array.isArray(gate.subTasks) ? gate.subTasks : [];
  const categorySubTasks = Array.isArray(gate.category?.subTasks)
    ? gate.category.subTasks.map((st: any) => ({
        id: st.id,
        gateId: gate.id,
        role: st.role,
        taskName: st.taskName,
        description: st.description,
        displayOrder: st.displayOrder,
        isRequired: st.isRequired,
        isActive: st.isActive,
        createdAt: st.createdAt,
        updatedAt: st.updatedAt,
        isCategorySubTask: true,
        categoryId: st.categoryId,
      }))
    : [];

  const effectiveSubTasks =
    gate.categoryId && categorySubTasks.length > 0
      ? categorySubTasks
      : directSubTasks;

  return {
    ...gate,
    subTasks: effectiveSubTasks,
    hasSubTasksConfigured: effectiveSubTasks.length > 0,
  };
}

export class AssignmentService {
  private async resolveAndMaterializeShiftConfigs(shift: any) {
    if (Array.isArray(shift.mandatoryPatrolConfigs) && shift.mandatoryPatrolConfigs.length > 0) {
      return shift.mandatoryPatrolConfigs;
    }
    const synthesized = resolveShiftMandatoryConfigs(shift);
    if (synthesized.length === 0) {
      return [];
    }
    if (typeof prisma.mandatoryPatrolConfig?.upsert === 'function') {
      const persisted: any[] = [];
      for (const cfg of synthesized) {
        const record = await prisma.mandatoryPatrolConfig.upsert({
          where: {
            shiftId_sequence: {
              shiftId: shift.id,
              sequence: cfg.sequence,
            },
          },
          create: {
            id: cfg.id,
            shiftId: shift.id,
            sequence: cfg.sequence,
            requiredTime: cfg.requiredTime,
            windowBefore: cfg.windowBefore,
            windowAfter: cfg.windowAfter,
          },
          update: {},
        });
        persisted.push(record);
      }
      return persisted;
    }
    return synthesized;
  }

  private async safeSyncAssignmentMandatoryPatrols(assignmentId: string, shift?: any, site?: any) {
    try {
      const timeZone = (site as any)?.timeZone || DEFAULT_TIMEZONE;
      const effectiveShiftDate = getEffectiveShiftDate(
        shift?.startTime,
        shift?.endTime,
        new Date(),
        timeZone,
      );
      await mandatoryPatrolService.syncMandatoryPatrolInstancesForAssignment(
        assignmentId,
        effectiveShiftDate,
      );
    } catch (err: any) {
      logger.warn(
        `[AssignmentService] Non-blocking mandatory patrol sync failed for assignment ${assignmentId}: ${err.message}`,
      );
    }
  }

  async create(clientId: string, dto: CreateAssignmentDto) {
    const rawEmployeeIds =
      dto.employeeIds && dto.employeeIds.length > 0
        ? dto.employeeIds
        : dto.employeeId
        ? [dto.employeeId]
        : [];
    const targetEmployeeIds = Array.from(new Set(rawEmployeeIds));

    if (targetEmployeeIds.length === 0) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'At least one guard employee must be selected.',
      );
    }

    // Site
    const site = await siteRepository.findById(dto.siteId);

    if (!site || site.clientId !== clientId) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Site not found.',
      );
    }

    if (!site.isActive) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Site is inactive.',
      );
    }

    // Shift
    const shift = await shiftRepository.findById(dto.shiftId);

    if (!shift || shift.clientId !== clientId) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Shift not found.',
      );
    }

    if (!shift.isActive) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Shift is inactive.',
      );
    }

    // Resolve and validate mandatory patrol configs for the selected shift
    const shiftConfigs = await this.resolveAndMaterializeShiftConfigs(shift);
    const validShiftConfigIds = new Set<string>(shiftConfigs.map((c: any) => c.id));
    const hasExplicitSelectionPayload =
      dto.employeeMandatoryPatrols !== undefined ||
      dto.mandatoryPatrolConfigIds !== undefined;

    // Pre-validate all target employees before creating any assignment records
    const validatedEmployees: any[] = [];
    const perEmployeeConfigIds = new Map<string, string[]>();

    for (const empId of targetEmployeeIds) {
      const employee = await employeeRepository.findById(empId);

      if (!employee || employee.clientId !== clientId) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.VALIDATION_ERROR,
          'One or more selected employees do not exist or do not belong to your organization.',
        );
      }

      if (employee.status !== 'ACTIVE') {
        const empName = `${employee.firstName} ${employee.lastName || ''}`.trim();
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.VALIDATION_ERROR,
          `Employee "${empName}" is inactive and cannot be assigned.`,
        );
      }

      if (hasExplicitSelectionPayload) {
        const rawForEmp = dto.employeeMandatoryPatrols
          ? dto.employeeMandatoryPatrols[empId]
          : dto.mandatoryPatrolConfigIds;

        const uniqueSelected = Array.from(new Set(rawForEmp || []));

        for (const cfgId of uniqueSelected) {
          if (!validShiftConfigIds.has(cfgId)) {
            throw new AppError(
              HttpStatus.BAD_REQUEST,
              ErrorCodes.VALIDATION_ERROR,
              'One or more selected mandatory patrol timings do not belong to the selected shift.',
            );
          }
        }

        if (shiftConfigs.length > 0 && uniqueSelected.length === 0) {
          const empName = `${employee.firstName} ${employee.lastName || ''}`.trim();
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            ErrorCodes.VALIDATION_ERROR,
            `Please select at least one mandatory patrol timing for ${empName}.`,
          );
        }

        perEmployeeConfigIds.set(empId, uniqueSelected);
      }

      validatedEmployees.push(employee);
    }

    const assignmentType =
      dto.assignmentType ||
      (dto.patrolRouteId || (dto.patrolRouteIds && dto.patrolRouteIds.length > 0)
        ? 'ROUTE'
        : 'DIRECT_CHECKPOINTS');

    let targetRouteIds: string[] = [];

    if (assignmentType === 'ROUTE') {
      targetRouteIds =
        dto.patrolRouteIds && dto.patrolRouteIds.length > 0
          ? dto.patrolRouteIds
          : dto.patrolRouteId
          ? [dto.patrolRouteId]
          : [];

      if (targetRouteIds.length === 0) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.VALIDATION_ERROR,
          'At least one patrol route is required for route assignments.',
        );
      }

      for (const routeId of targetRouteIds) {
        const patrolRoute = await patrolRouteRepository.findById(routeId);

        if (!patrolRoute || patrolRoute.clientId !== clientId) {
          throw new AppError(
            HttpStatus.NOT_FOUND,
            ErrorCodes.NOT_FOUND,
            'Patrol route not found.',
          );
        }

        if (!patrolRoute.isActive) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            ErrorCodes.VALIDATION_ERROR,
            `Patrol route "${patrolRoute.name}" is inactive.`,
          );
        }

        if (patrolRoute.siteId !== dto.siteId) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            ErrorCodes.VALIDATION_ERROR,
            `Patrol route "${patrolRoute.name}" does not belong to the selected site.`,
          );
        }

        const eligibleRouteGates = (patrolRoute.routeGates || []).filter(
          (rg: any) => rg.gate && rg.gate.isActive !== false,
        );
        if (patrolRoute.routeGates && patrolRoute.routeGates.length > 0 && eligibleRouteGates.length === 0) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            ErrorCodes.VALIDATION_ERROR,
            `Patrol route "${patrolRoute.name}" has no currently eligible checkpoints (all checkpoints are deactivated).`,
          );
        }
      }
    } else if (assignmentType === 'DIRECT_CHECKPOINTS') {
      if (!dto.gateIds || dto.gateIds.length === 0) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.VALIDATION_ERROR,
          'At least one checkpoint must be selected for direct assignment.',
        );
      }

      for (const gateId of dto.gateIds) {
        const gate = await gateRepository.findById(gateId);
        if (!gate) {
          throw new AppError(
            HttpStatus.NOT_FOUND,
            ErrorCodes.NOT_FOUND,
            'Checkpoint not found.',
          );
        }

        if (gate.siteId !== dto.siteId) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            ErrorCodes.VALIDATION_ERROR,
            `Checkpoint "${gate.name}" belongs to another site.`,
          );
        }

        if (!gate.isActive) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            ErrorCodes.VALIDATION_ERROR,
            'One or more selected checkpoints are inactive and cannot be assigned.',
          );
        }
      }
    }

    // Date validation
    if (dto.effectiveTo && dto.effectiveTo < dto.effectiveFrom) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Effective To must be after Effective From.',
      );
    }

    let createdCount = 0;
    let skippedCount = 0;
    const createdAssignments: any[] = [];
    const useCustomMandatoryPatrols = hasExplicitSelectionPayload && shiftConfigs.length > 0;

    for (const employee of validatedEmployees) {
      const empId = employee.id;
      const empConfigIds = perEmployeeConfigIds.get(empId) || [];

      if (assignmentType === 'ROUTE') {
        for (const routeId of targetRouteIds) {
          const existing = await assignmentRepository.findEmployeeActiveAssignmentForRoute(
            empId,
            dto.siteId,
            dto.shiftId,
            routeId,
          );

          if (existing) {
            skippedCount++;
            continue;
          }

          const created = await assignmentRepository.create({
            clientId,
            employeeId: empId,
            siteId: dto.siteId,
            shiftId: dto.shiftId,
            assignmentType,
            patrolRouteId: routeId,
            effectiveFrom: dto.effectiveFrom,
            effectiveTo: dto.effectiveTo,
            useCustomMandatoryPatrols,
            ...(useCustomMandatoryPatrols ? { mandatoryPatrolConfigIds: empConfigIds } : {}),
          });

          await this.safeSyncAssignmentMandatoryPatrols(created.id, shift, site);

          createdCount++;
          createdAssignments.push(this.formatAssignmentWithCompletion(created));
        }
      } else {
        const created = await assignmentRepository.create({
          clientId,
          employeeId: empId,
          siteId: dto.siteId,
          shiftId: dto.shiftId,
          assignmentType,
          gateIds: dto.gateIds,
          effectiveFrom: dto.effectiveFrom,
          effectiveTo: dto.effectiveTo,
          useCustomMandatoryPatrols,
          ...(useCustomMandatoryPatrols ? { mandatoryPatrolConfigIds: empConfigIds } : {}),
        });

        await this.safeSyncAssignmentMandatoryPatrols(created.id, shift, site);

        createdCount++;
        createdAssignments.push(this.formatAssignmentWithCompletion(created));
      }
    }

    const totalRequested =
      targetEmployeeIds.length * (assignmentType === 'ROUTE' ? targetRouteIds.length : 1);

    return {
      success: true,
      createdCount,
      skippedCount,
      totalRequested,
      assignments: createdAssignments,
    };
  }

  async list(clientId: string, isActive?: boolean) {
    const assignments = await assignmentRepository.list(clientId, isActive);
    return assignments.map((a: any) => this.formatAssignmentWithCompletion(a));
  }

  async get(id: string, tenantId?: string) {
    const assignment = await assignmentRepository.findById(id);

    if (!assignment) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Assignment not found.',
      );
    }

    if (tenantId && assignment.clientId !== tenantId) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        ErrorCodes.FORBIDDEN,
        'Access denied. Assignment does not belong to your organization.',
      );
    }

    return this.formatAssignmentWithCompletion(assignment);
  }

  async update(id: string, dto: UpdateAssignmentDto, tenantId?: string) {
    const existing = await this.get(id, tenantId);
    const clientId = existing.clientId;
    const targetSiteId = dto.siteId || existing.siteId;

    let targetSite = existing.site;
    if (dto.siteId && dto.siteId !== existing.siteId) {
      const site = await siteRepository.findById(dto.siteId);
      if (!site || site.clientId !== clientId) {
        throw new AppError(HttpStatus.NOT_FOUND, ErrorCodes.NOT_FOUND, 'Site not found.');
      }
      if (!site.isActive) {
        throw new AppError(HttpStatus.BAD_REQUEST, ErrorCodes.VALIDATION_ERROR, 'Site is inactive.');
      }
      targetSite = site;
    }

    let targetShift = existing.shift;
    if (dto.shiftId && dto.shiftId !== existing.shiftId) {
      const shift = await shiftRepository.findById(dto.shiftId);
      if (!shift || shift.clientId !== clientId) {
        throw new AppError(HttpStatus.NOT_FOUND, ErrorCodes.NOT_FOUND, 'Shift not found.');
      }
      if (!shift.isActive) {
        throw new AppError(HttpStatus.BAD_REQUEST, ErrorCodes.VALIDATION_ERROR, 'Shift is inactive.');
      }
      targetShift = shift;
    }

    if (dto.patrolRouteId) {
      const patrolRoute = await patrolRouteRepository.findById(dto.patrolRouteId);
      if (!patrolRoute || patrolRoute.clientId !== clientId) {
        throw new AppError(HttpStatus.NOT_FOUND, ErrorCodes.NOT_FOUND, 'Patrol route not found.');
      }
      if (patrolRoute.siteId !== targetSiteId) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.VALIDATION_ERROR,
          `Patrol route "${patrolRoute.name}" does not belong to the selected site.`,
        );
      }
    }

    if (dto.gateIds && dto.gateIds.length > 0) {
      for (const gateId of dto.gateIds) {
        const gate = await gateRepository.findById(gateId);
        if (!gate || gate.siteId !== targetSiteId) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            ErrorCodes.VALIDATION_ERROR,
            'One or more selected checkpoints do not belong to the selected site.',
          );
        }
      }
    }

    const updatePayload: any = { ...dto };
    const shiftChanged = Boolean(dto.shiftId && dto.shiftId !== existing.shiftId);

    if (dto.mandatoryPatrolConfigIds !== undefined) {
      const shiftConfigs = await this.resolveAndMaterializeShiftConfigs(targetShift);
      const validConfigIds = new Set<string>(shiftConfigs.map((c: any) => c.id));
      const uniqueSelected = Array.from(new Set(dto.mandatoryPatrolConfigIds));

      for (const cfgId of uniqueSelected) {
        if (!validConfigIds.has(cfgId)) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            ErrorCodes.VALIDATION_ERROR,
            'One or more selected mandatory patrol timings do not belong to the selected shift.',
          );
        }
      }

      if (shiftConfigs.length > 0 && uniqueSelected.length === 0) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.VALIDATION_ERROR,
          'At least one mandatory patrol timing must be selected for this shift.',
        );
      }

      updatePayload.useCustomMandatoryPatrols = shiftConfigs.length > 0;
      updatePayload.mandatoryPatrolConfigIds = uniqueSelected;
    } else if (shiftChanged) {
      // Shift changed without explicit schedule selection: clear stale selections from old shift
      updatePayload.useCustomMandatoryPatrols = false;
      updatePayload.clearMandatoryPatrolSelections = true;
    }

    const updated = await assignmentRepository.update(id, updatePayload);
    await this.safeSyncAssignmentMandatoryPatrols(id, targetShift, targetSite);
    return this.formatAssignmentWithCompletion(updated);
  }

  async activate(id: string, tenantId?: string) {
    await this.get(id, tenantId);

    await assignmentRepository.activate(id);

    return {
      message: 'Assignment activated successfully.',
    };
  }

  async deactivate(id: string, tenantId?: string) {
    await this.get(id, tenantId);

    await assignmentRepository.deactivate(id);

    return {
      message: 'Assignment deactivated successfully.',
    };
  }

  private formatAssignmentWithCompletion(assignment: any) {
    if (!assignment) return assignment;
    const latestSession = assignment.patrolSessions?.[0];
    const lastCompletedAt = latestSession?.endedAt || latestSession?.updatedAt || null;

    const filteredPatrolRoute = assignment.patrolRoute
      ? {
          ...assignment.patrolRoute,
          routeGates: (assignment.patrolRoute.routeGates || [])
            .filter((rg: any) => !rg.gate || rg.gate.isActive !== false)
            .map((rg: any) => {
              const hydratedGate = hydrateGateSubTasks(rg.gate);
              return {
                ...rg,
                gate: hydratedGate,
                subTasks: hydratedGate?.subTasks || [],
              };
            }),
        }
      : assignment.patrolRoute;

    const filteredAssignmentGates = (assignment.assignmentGates || [])
      .filter((ag: any) => !ag.gate || ag.gate.isActive !== false)
      .map((ag: any) => {
        const hydratedGate = hydrateGateSubTasks(ag.gate);
        return {
          ...ag,
          gate: hydratedGate,
          subTasks: hydratedGate?.subTasks || [],
        };
      });

    const effectiveMandatoryPatrols = resolveEffectiveMandatoryConfigs(assignment);
    const useCustomMandatoryPatrols = Boolean(assignment.useCustomMandatoryPatrols);
    const selectedMandatoryPatrolIds = useCustomMandatoryPatrols
      ? effectiveMandatoryPatrols.map((c) => c.id)
      : [];

    return {
      ...assignment,
      patrolRoute: filteredPatrolRoute,
      assignmentGates: filteredAssignmentGates,
      useCustomMandatoryPatrols,
      mandatoryPatrols: effectiveMandatoryPatrols,
      selectedMandatoryPatrolIds,
      lastCompletedAt,
    };
  }

  async getActive(employeeId: string) {
    if (!employeeId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Employee ID is required.',
      );
    }
    const assignments = await assignmentRepository.findEmployeeActiveAssignments(employeeId);

    if (!assignments || assignments.length === 0) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'No active assignment found for this employee.',
      );
    }

    return this.formatAssignmentWithCompletion(assignments[0]);
  }

  async getActiveList(employeeId: string) {
    if (!employeeId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Employee ID is required.',
      );
    }

    const assignments = await assignmentRepository.findEmployeeActiveAssignments(employeeId);
    return assignments.map((a: any) => this.formatAssignmentWithCompletion(a));
  }

  async getEmployeeAllAssignments(employeeId: string) {
    if (!employeeId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Employee ID is required.',
      );
    }

    const assignments = await assignmentRepository.findEmployeeAllAssignments(employeeId);
    return assignments.map((a: any) => this.formatAssignmentWithCompletion(a));
  }

  async listEmployeeSummaries(
    clientId: string,
    query: {
      page?: number;
      limit?: number;
      search?: string;
      status?: string;
      role?: string;
    },
  ) {
    const page = query.page ? Math.max(1, Number(query.page)) : 1;
    const limit = query.limit ? Math.max(1, Math.min(100, Number(query.limit))) : 10;
    const search = query.search ? String(query.search) : undefined;
    const status = query.status ? String(query.status) : 'ALL';
    const role = query.role ? String(query.role) : 'ALL';

    return assignmentRepository.listEmployeeSummaries(clientId, {
      page,
      limit,
      search,
      status,
      role,
    });
  }

  async getEmployeeAssignments(clientId: string, employeeId: string) {
    if (!employeeId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Employee ID is required.',
      );
    }

    const result = await assignmentRepository.getEmployeeWithAssignments(
      clientId,
      employeeId,
    );

    if (!result) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Employee not found or access denied.',
      );
    }

    const assignmentsWithCompletion = result.assignments.map((a: any) =>
      this.formatAssignmentWithCompletion(a),
    );

    return {
      employee: result.employee,
      assignments: assignmentsWithCompletion,
    };
  }

  async deactivateEmployeeAssignments(clientId: string, employeeId: string) {
    if (!employeeId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Employee ID is required.',
      );
    }

    const employee = await employeeRepository.findById(employeeId);
    if (!employee || employee.clientId !== clientId) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Employee not found or access denied.',
      );
    }

    const activePatrol = await prisma.patrolSession.findFirst({
      where: {
        clientId,
        assignment: {
          employeeId,
          clientId,
        },
        status: {
          in: ['IN_PROGRESS', 'PAUSED'],
        },
      },
    });

    if (activePatrol) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Assignments cannot be deactivated while this employee has an active patrol session in progress.',
      );
    }

    const result = await assignmentRepository.deactivateEmployeeAssignments(
      clientId,
      employeeId,
    );

    return {
      message: `${result.count} assignment(s) for ${employee.firstName} ${employee.lastName || ''}`.trim() + ' deactivated successfully.',
      deactivatedCount: result.count,
    };
  }

  async activateEmployeeAssignments(clientId: string, employeeId: string) {
    if (!employeeId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Employee ID is required.',
      );
    }

    const employee = await employeeRepository.findById(employeeId);
    if (!employee || employee.clientId !== clientId) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Employee not found or access denied.',
      );
    }

    const inactiveAssignments = await prisma.guardAssignment.findMany({
      where: {
        employeeId,
        clientId,
        isActive: false,
      },
      include: {
        site: { select: { id: true, name: true, isActive: true } },
        shift: { select: { id: true, name: true, isActive: true } },
        patrolRoute: { select: { id: true, name: true, isActive: true } },
      },
    });

    if (inactiveAssignments.length === 0) {
      return {
        message: 'No inactive assignments found for this employee.',
        activatedCount: 0,
        skippedCount: 0,
      };
    }

    const now = new Date();
    const eligibleIds: string[] = [];
    let skippedCount = 0;

    for (const asg of inactiveAssignments) {
      if (asg.effectiveTo && new Date(asg.effectiveTo) < now) {
        skippedCount++;
        continue;
      }
      if (!asg.site?.isActive || !asg.shift?.isActive) {
        skippedCount++;
        continue;
      }
      if (asg.patrolRouteId && !asg.patrolRoute?.isActive) {
        skippedCount++;
        continue;
      }
      eligibleIds.push(asg.id);
    }

    if (eligibleIds.length === 0) {
      return {
        message: 'No eligible assignments could be activated (all inactive assignments are expired or associated with inactive sites/shifts/routes).',
        activatedCount: 0,
        skippedCount,
      };
    }

    const result = await assignmentRepository.activateEmployeeAssignments(
      clientId,
      eligibleIds,
    );

    const skippedMsg = skippedCount > 0 ? ` (${skippedCount} expired/inactive assignment(s) skipped)` : '';
    return {
      message: `${result.count} assignment(s) for ${employee.firstName} ${employee.lastName || ''}`.trim() + ` activated successfully${skippedMsg}.`,
      activatedCount: result.count,
      skippedCount,
    };
  }
}

export const assignmentService = new AssignmentService();

