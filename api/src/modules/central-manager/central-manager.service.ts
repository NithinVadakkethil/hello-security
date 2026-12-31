import { Prisma } from '@prisma/client';
import { assertCentralManagerClientAccess } from '../../common/auth/central-manager-auth';
import { AppError } from '../../common/errors/AppError';
import { ErrorCodes } from '../../common/errors/ErrorCodes';
import { HttpStatus } from '../../common/errors/HttpStatus';
import { compareEmployeesByRoleOrder } from '../../common/utils/role-order.util';
import { calculatePatrolSessionsAggregate } from '../../common/utils/checkpoint-eligibility.util';
import { calculateMandatoryPatrolMetrics } from '../mandatory-patrol/mandatory-patrol.util';
import { prisma } from '../../database/prisma';
import { reportService } from '../report/report.service';
import { summaryReportService } from '../report/summary-report.service';
import { ReportQueryDto } from '../report/report.types';

export interface CentralManagerFilterParams {
  dateFrom?: string;
  dateTo?: string;
  clientId?: string;
  siteId?: string;
  shiftId?: string;
  role?: string;
  status?: string;
  category?: string;
  search?: string;
  page?: number;
  limit?: number;
}

export class CentralManagerService {
  private parseDateRange(dateFrom?: string, dateTo?: string) {
    let from: Date | undefined = dateFrom ? new Date(dateFrom) : undefined;
    let to: Date | undefined = dateTo ? new Date(dateTo) : undefined;

    if (from && isNaN(from.getTime())) from = undefined;
    if (to && isNaN(to.getTime())) to = undefined;

    if (to && dateTo && !dateTo.includes('T')) {
      to.setHours(23, 59, 59, 999);
    }

    return { from, to };
  }


  private async calculateWeightedCompliance(
    clientIds: string[],
    dateFilter?: any,
  ): Promise<number> {
    const hasDateFilter = dateFilter && Object.keys(dateFilter).length > 0;
    const sessions = await prisma.patrolSession.findMany({
      where: {
        clientId: { in: clientIds },
        status: 'COMPLETED',
        ...(hasDateFilter ? { endedAt: dateFilter } : {}),
      },
      select: {
        assignment: {
          select: {
            assignmentType: true,
            patrolRoute: { select: { routeGates: { select: { gateId: true } } } },
            assignmentGates: { select: { gateId: true } },
          },
        },
        checkpoints: { select: { gateId: true } },
      },
    });

    let totalExpectedSum = 0;
    let totalCompletedSum = 0;

    for (const s of sessions) {
      const isDirect =
        (s.assignment as any)?.assignmentType === 'DIRECT_CHECKPOINTS' ||
        (!s.assignment?.patrolRoute && (s.assignment?.assignmentGates?.length || 0) > 0);

      const expectedGateIds: string[] = isDirect
        ? (s.assignment?.assignmentGates || []).map((ag) => ag.gateId).filter(Boolean)
        : (s.assignment?.patrolRoute?.routeGates || []).map((rg) => rg.gateId).filter(Boolean);

      const expectedGatesSet = new Set(expectedGateIds);
      const expectedCount = expectedGatesSet.size;

      const scannedGateIds = (s.checkpoints || []).map((cp) => cp.gateId).filter(Boolean);
      const completedCount = new Set(scannedGateIds.filter((id) => expectedGatesSet.has(id))).size;

      if (expectedCount > 0) {
        totalExpectedSum += expectedCount;
        totalCompletedSum += completedCount;
      }
    }

    return totalExpectedSum > 0
      ? Math.round((totalCompletedSum / totalExpectedSum) * 100)
      : 0;
  }

  private async calculateCheckpointMetrics(
    clientIds: string[],
    dateFilter?: any,
    siteId?: string,
  ): Promise<{ scanned: number; missed: number; total: number }> {
    const hasDateFilter = dateFilter && Object.keys(dateFilter).length > 0;
    const sessions = await prisma.patrolSession.findMany({
      where: {
        clientId: { in: clientIds },
        ...(siteId ? { assignment: { siteId } } : {}),
        ...(hasDateFilter ? { startedAt: dateFilter } : {}),
      },
      select: {
        managerUserId: true,
        status: true,
        assignment: {
          select: {
            assignmentType: true,
            patrolRoute: { select: { routeGates: { select: { gateId: true } } } },
            assignmentGates: { select: { gateId: true } },
          },
        },
        checkpoints: { select: { id: true, gateId: true } },
      },
    });

    let totalScanned = 0;
    let totalRequired = 0;

    for (const s of sessions) {
      const isDirect =
        (s.assignment as any)?.assignmentType === 'DIRECT_CHECKPOINTS' ||
        (!s.assignment?.patrolRoute && (s.assignment?.assignmentGates?.length || 0) > 0);

      const reqGates = s.managerUserId
        ? s.checkpoints.length
        : isDirect
        ? s.assignment?.assignmentGates?.length || 0
        : s.assignment?.patrolRoute?.routeGates?.length || 0;

      const requiredForSession = reqGates > 0 ? reqGates : s.checkpoints.length;
      const scannedForSession = s.checkpoints.length;

      totalScanned += scannedForSession;
      totalRequired += requiredForSession;
    }

    const totalMissed = Math.max(0, totalRequired - totalScanned);

    return {
      scanned: totalScanned,
      missed: totalMissed,
      total: totalRequired,
    };
  }

  async getClientDashboard(
    user: { id: string; role: string },
    clientId: string,
    params: CentralManagerFilterParams,
  ) {
    await assertCentralManagerClientAccess(user, clientId);
    const { from, to } = this.parseDateRange(params.dateFrom, params.dateTo);
    const dateFilter: any = {};
    if (from) dateFilter.gte = from;
    if (to) dateFilter.lte = to;
    const hasDateFilter = Object.keys(dateFilter).length > 0;

    const client = await prisma.client.findUnique({
      where: { id: clientId },
      include: {
        sites: { where: { isActive: true } },
      },
    });

    if (!client) {
      throw new AppError(HttpStatus.NOT_FOUND, ErrorCodes.NOT_FOUND, 'Organization not found.');
    }

    const [
      employeesCount,
      activePatrolsCount,
      _completedPatrolsCount,
      openObservationsCount,
      openSnagsCount,
      snagCategoriesGroup,
      recentPatrols,
      recentObservations,
      recentSnags,
      complianceRate,
      clientCheckpoints,
      totalConfiguredCheckpoints,
      finalizedClientSessions,
    ] = await Promise.all([
      prisma.employee.count({ where: { clientId, status: 'ACTIVE' } }),
      prisma.patrolSession.count({ where: { clientId, status: 'IN_PROGRESS' } }),
      prisma.patrolSession.count({
        where: { clientId, status: 'COMPLETED', ...(hasDateFilter ? { endedAt: dateFilter } : {}) },
      }),
      prisma.incident.count({
        where: { clientId, status: 'OPEN', ...(hasDateFilter ? { createdAt: dateFilter } : {}) },
      }),
      prisma.snag.count({
        where: { clientId, status: 'OPEN', ...(hasDateFilter ? { createdAt: dateFilter } : {}) },
      }),
      prisma.snag.groupBy({
        by: ['category'],
        where: { clientId, ...(hasDateFilter ? { createdAt: dateFilter } : {}) },
        _count: { _all: true },
      }),
      prisma.patrolSession.findMany({
        where: { clientId },
        include: {
          assignment: { include: { employee: true, site: true } },
          managerUser: true,
          checkpoints: { include: { gate: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
      prisma.incident.findMany({
        where: { clientId },
        include: { employee: true, gate: true },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
      prisma.snag.findMany({
        where: { clientId },
        include: { employee: true, site: true, gate: true },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
      this.calculateWeightedCompliance([clientId], hasDateFilter ? dateFilter : undefined),
      this.calculateCheckpointMetrics([clientId], hasDateFilter ? dateFilter : undefined),
      prisma.gate.count({ where: { site: { clientId } } }),
      prisma.patrolSession.findMany({
        where: { clientId, status: 'COMPLETED', ...(hasDateFilter ? { endedAt: dateFilter } : {}) },
        select: {
          id: true,
          clientId: true,
          patrolCode: true,
          status: true,
          startedAt: true,
          endedAt: true,
          totalDuration: true,
          assignment: {
            select: {
              assignmentType: true,
              patrolRoute: {
                select: {
                  routeGates: {
                    select: { gateId: true, gate: { select: { id: true, isActive: true, updatedAt: true } } },
                  },
                },
              },
              assignmentGates: {
                select: { gateId: true, gate: { select: { id: true, isActive: true, updatedAt: true } } },
              },
            },
          },
          checkpoints: {
            select: {
              id: true,
              gateId: true,
              status: true,
            },
          },
        },
      }),
    ]);

    const clientPatrolAggregates = calculatePatrolSessionsAggregate(finalizedClientSessions);

    return {
      client,
      metrics: {
        sitesCount: client.sites.length,
        employeesCount,
        totalPatrolSessionsCount: clientPatrolAggregates.totalPatrolSessions,
        completedPatrolSessionsCount: clientPatrolAggregates.completedPatrolSessions,
        incompletePatrolSessionsCount: clientPatrolAggregates.incompletePatrolSessions,
        activePatrolsCount,
        completedPatrolsCount: clientPatrolAggregates.completedPatrolSessions,
        openObservationsCount,
        openSnagsCount,
        totalCheckpointsScanned: clientCheckpoints.scanned,
        totalCheckpointsMissed: clientCheckpoints.missed,
        totalCheckpoints: totalConfiguredCheckpoints,
        totalConfiguredCheckpoints,
        complianceRate,
      },
      checkpointSummary: clientCheckpoints,
      snagCategoryBreakdown: snagCategoriesGroup.map((g) => ({
        category: g.category || 'General',
        count: g._count._all,
      })),
      recentPatrols,
      recentObservations,
      recentSnags,
    };
  }

  async getEmployees(
    user: { id: string; role: string },
    params: CentralManagerFilterParams,
  ) {
    const authorizedClientIds = await assertCentralManagerClientAccess(
      user,
      params.clientId,
    );

    const page = params.page || 1;
    const limit = params.limit || 25;
    const skip = (page - 1) * limit;

    const where: Prisma.EmployeeWhereInput = {
      clientId: { in: authorizedClientIds },
      ...(params.siteId || params.shiftId
        ? {
            assignments: {
              some: {
                ...(params.siteId ? { siteId: params.siteId } : {}),
                ...(params.shiftId ? { shiftId: params.shiftId } : {}),
                isActive: true,
              },
            },
          }
        : {}),
      ...(params.role ? { role: params.role as any } : {}),
      ...(params.status ? { status: params.status as any } : {}),
      ...(params.search
        ? {
            OR: [
              { firstName: { contains: params.search, mode: 'insensitive' } },
              { lastName: { contains: params.search, mode: 'insensitive' } },
              { employeeNumber: { contains: params.search, mode: 'insensitive' } },
              { email: { contains: params.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const allMatchingEmployees = await prisma.employee.findMany({
      where,
      include: {
        client: { select: { id: true, companyName: true, clientCode: true } },
        assignments: {
          where: { isActive: true },
          include: {
            site: { select: { id: true, name: true } },
            shift: { select: { id: true, name: true, startTime: true, endTime: true } },
          },
        },
      },
    });

    allMatchingEmployees.sort(compareEmployeesByRoleOrder);

    const total = allMatchingEmployees.length;
    const data = params.limit ? allMatchingEmployees.slice(skip, skip + limit) : allMatchingEmployees;

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getEmployeeDetails(
    user: { id: string; role: string },
    employeeId: string,
  ) {
    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      include: {
        client: { select: { id: true, companyName: true, clientCode: true } },
        assignments: {
          include: { site: true, shift: true, patrolRoute: true },
        },
        incidents: { take: 10, orderBy: { createdAt: 'desc' } },
        snags: { take: 10, orderBy: { createdAt: 'desc' } },
      },
    });

    if (!employee) {
      throw new AppError(HttpStatus.NOT_FOUND, ErrorCodes.NOT_FOUND, 'Employee record not found.');
    }

    await assertCentralManagerClientAccess(user, employee.clientId);

    return employee;
  }

  async getDashboard(
    user: { id: string; role: string },
    params: CentralManagerFilterParams,
  ) {
    // 1. Resolve ALL assigned client IDs for this Centralized Manager
    const authorizedClientIds = await assertCentralManagerClientAccess(user);

    // If a specific clientId was requested, verify authorization
    if (params.clientId && !authorizedClientIds.includes(params.clientId)) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        ErrorCodes.FORBIDDEN,
        'Access denied. You are not authorized to view operations for this Client Admin organization.',
      );
    }

    const { from, to } = this.parseDateRange(params.dateFrom, params.dateTo);
    const dateFilter: any = {};
    if (from) dateFilter.gte = from;
    if (to) dateFilter.lte = to;
    const hasDateFilter = Object.keys(dateFilter).length > 0;

    // Fetch ALL assigned clients details
    const clients = await prisma.client.findMany({
      where: {
        id: { in: authorizedClientIds },
        isActive: true,
      },
      select: {
        id: true,
        companyName: true,
        clientCode: true,
        clientLogoUrl: true,
        dashboardImageUrl: true,
        address: true,
        authorizedPerson: true,
        email: true,
        phone: true,
      },
      orderBy: { companyName: 'asc' },
    });

    if (clients.length === 0) {
      return {
        global: {
          organizationsCount: 0,
          totalEmployees: 0,
          totalPatrolSessions: 0,
          completedPatrolSessions: 0,
          incompletePatrolSessions: 0,
          completedPatrols: 0,
          openObservations: 0,
          openSnags: 0,
          totalCheckpointsScanned: 0,
          totalCheckpointsMissed: 0,
          totalCheckpoints: 0,
          totalConfiguredCheckpoints: 0,
          avgCompliance: 0,
          mandatoryCompleted: 0,
          mandatoryMissed: 0,
          mandatoryScheduled: 0,
          mandatoryTotalDue: 0,
          mandatoryComplianceRate: 0,
          mandatoryCompletedPercentage: 0,
          mandatoryMissedPercentage: 0,
        },
        overview: {
          totalSites: 0,
          totalEmployees: 0,
          totalPatrolSessions: 0,
          completedPatrolSessions: 0,
          incompletePatrolSessions: 0,
          activePatrols: 0,
          completedPatrols: 0,
          openObservations: 0,
          openSnags: 0,
          totalSnags: 0,
          closedSnags: 0,
          totalCheckpointsScanned: 0,
          totalCheckpointsMissed: 0,
          totalCheckpoints: 0,
          totalConfiguredCheckpoints: 0,
          globalComplianceRate: 0,
          mandatoryCompleted: 0,
          mandatoryMissed: 0,
          mandatoryScheduled: 0,
          mandatoryTotalDue: 0,
          mandatoryComplianceRate: 0,
          mandatoryCompletedPercentage: 0,
          mandatoryMissedPercentage: 0,
        },
        organizations: [],
        clients: [],
        selectedClient: null,
      };
    }

    // Determine target selected client
    const targetClientId =
      params.clientId && authorizedClientIds.includes(params.clientId)
        ? params.clientId
        : clients[0].id;

    // 2. Global Aggregated Counts across ALL authorized clients
    const [
      sitesCount,
      employeesCount,
      activePatrolsCount,
      _completedPatrolsCount,
      openObservationsCount,
      openSnagsCount,
      totalSnagsCount,
      closedSnagsCount,
      globalComplianceRate,
      globalCheckpoints,
      totalConfiguredCheckpoints,
      finalizedPatrolSessions,
      allMandatoryInstances,
    ] = await Promise.all([
      prisma.site.count({
        where: { clientId: { in: authorizedClientIds }, isActive: true },
      }),
      prisma.employee.count({
        where: { clientId: { in: authorizedClientIds }, status: 'ACTIVE' },
      }),
      prisma.patrolSession.count({
        where: {
          clientId: { in: authorizedClientIds },
          status: 'IN_PROGRESS',
        },
      }),
      prisma.patrolSession.count({
        where: {
          clientId: { in: authorizedClientIds },
          status: 'COMPLETED',
          ...(hasDateFilter ? { endedAt: dateFilter } : {}),
        },
      }),
      prisma.incident.count({
        where: {
          clientId: { in: authorizedClientIds },
          status: 'OPEN',
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.snag.count({
        where: {
          clientId: { in: authorizedClientIds },
          status: 'OPEN',
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.snag.count({
        where: {
          clientId: { in: authorizedClientIds },
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.snag.count({
        where: {
          clientId: { in: authorizedClientIds },
          status: { in: ['RESOLVED', 'CLOSED'] },
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      this.calculateWeightedCompliance(authorizedClientIds, hasDateFilter ? dateFilter : undefined),
      this.calculateCheckpointMetrics(authorizedClientIds, hasDateFilter ? dateFilter : undefined),
      prisma.gate.count({
        where: {
          site: {
            clientId: { in: authorizedClientIds },
          },
        },
      }),
      prisma.patrolSession.findMany({
        where: {
          clientId: { in: authorizedClientIds },
          status: 'COMPLETED',
          ...(hasDateFilter ? { endedAt: dateFilter } : {}),
        },
        select: {
          id: true,
          clientId: true,
          patrolCode: true,
          status: true,
          startedAt: true,
          endedAt: true,
          totalDuration: true,
          assignment: {
            select: {
              assignmentType: true,
              patrolRoute: {
                select: {
                  routeGates: {
                    select: { gateId: true, gate: { select: { id: true, isActive: true, updatedAt: true } } },
                  },
                },
              },
              assignmentGates: {
                select: { gateId: true, gate: { select: { id: true, isActive: true, updatedAt: true } } },
              },
            },
          },
          checkpoints: {
            select: {
              id: true,
              gateId: true,
              status: true,
            },
          },
        },
      }),
      prisma.mandatoryPatrolInstance.findMany({
        where: {
          clientId: { in: authorizedClientIds },
          ...(hasDateFilter ? { shiftDate: dateFilter } : {}),
        },
        select: {
          id: true,
          clientId: true,
          status: true,
          windowEnd: true,
          patrolSessionId: true,
        },
      }),
    ]);

    const globalPatrolAggregates = calculatePatrolSessionsAggregate(finalizedPatrolSessions);

    const clientFinalizedSessions = finalizedPatrolSessions.filter(
      (s) => s.clientId === targetClientId,
    );
    const clientPatrolAggregates = calculatePatrolSessionsAggregate(clientFinalizedSessions);

    const globalMandatoryMetrics = calculateMandatoryPatrolMetrics(allMandatoryInstances);
    const clientMandatoryInstances = allMandatoryInstances.filter(
      (m: any) => m.clientId === targetClientId,
    );
    const clientMandatoryMetrics = calculateMandatoryPatrolMetrics(clientMandatoryInstances);

    // 3. Deep Analytics for Selected Client
    const targetClientObj = clients.find((c) => c.id === targetClientId) || clients[0];

    const [
      cEmps,
      cActivePatrols,
      _cCompletedPatrols,
      cOpenObs,
      cReviewedObs,
      cTotalObs,
      cOpenSnags,
      cWipSnags,
      cClosedSnags,
      cTotalSnags,
      snagCategoriesGroup,
      employeeRolesGroup,
      urgentSnags,
      urgentIncidents,
      cCompliance,
      clientCheckpoints,
      clientConfiguredCheckpoints,
    ] = await Promise.all([
      prisma.employee.count({
        where: { clientId: targetClientId, status: 'ACTIVE' },
      }),
      prisma.patrolSession.count({
        where: { clientId: targetClientId, status: 'IN_PROGRESS' },
      }),
      prisma.patrolSession.count({
        where: {
          clientId: targetClientId,
          status: 'COMPLETED',
          ...(hasDateFilter ? { endedAt: dateFilter } : {}),
        },
      }),
      prisma.incident.count({
        where: {
          clientId: targetClientId,
          status: 'OPEN',
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.incident.count({
        where: {
          clientId: targetClientId,
          status: 'REVIEWED',
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.incident.count({
        where: {
          clientId: targetClientId,
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.snag.count({
        where: {
          clientId: targetClientId,
          status: 'OPEN',
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.snag.count({
        where: {
          clientId: targetClientId,
          status: 'IN_PROGRESS',
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.snag.count({
        where: {
          clientId: targetClientId,
          status: { in: ['RESOLVED', 'CLOSED'] },
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.snag.count({
        where: {
          clientId: targetClientId,
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
      }),
      prisma.snag.groupBy({
        by: ['category'],
        where: {
          clientId: targetClientId,
          ...(hasDateFilter ? { createdAt: dateFilter } : {}),
        },
        _count: { _all: true },
        orderBy: { _count: { category: 'desc' } },
      }),
      prisma.employee.groupBy({
        by: ['role'],
        where: {
          clientId: targetClientId,
          status: 'ACTIVE',
        },
        _count: { _all: true },
        orderBy: { _count: { role: 'desc' } },
      }),
      prisma.snag.findMany({
        where: {
          clientId: targetClientId,
          status: { in: ['OPEN', 'IN_PROGRESS'] },
        },
        include: { site: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        take: 4,
      }),
      prisma.incident.findMany({
        where: {
          clientId: targetClientId,
          status: 'OPEN',
        },
        include: { gate: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        take: 4,
      }),
      this.calculateWeightedCompliance([targetClientId], hasDateFilter ? dateFilter : undefined),
      this.calculateCheckpointMetrics([targetClientId], hasDateFilter ? dateFilter : undefined),
      prisma.gate.count({
        where: {
          site: {
            clientId: targetClientId,
          },
        },
      }),
    ]);

    const snagDistribution = snagCategoriesGroup.map((g) => ({
      category: g.category || 'General',
      count: g._count._all,
      percentage: cTotalSnags > 0 ? Math.round((g._count._all / cTotalSnags) * 100) : 0,
    }));

    const employeeRoles = employeeRolesGroup.map((g) => ({
      role: g.role,
      count: g._count._all,
    }));

    const attentionRequired = [
      ...urgentIncidents.map((inc) => ({
        id: inc.id,
        type: 'OBSERVATION',
        title: inc.type || 'Operational Observation',
        subtitle: `Checkpoint: ${inc.gate?.name || 'Gate'}`,
        createdAt: inc.createdAt,
        status: inc.status,
      })),
      ...urgentSnags.map((snag) => ({
        id: snag.id,
        type: 'SNAG',
        title: `${snag.category} Snag`,
        subtitle: `Site: ${snag.site?.name || 'General Site'}`,
        createdAt: snag.createdAt,
        status: snag.status,
      })),
    ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, 6);

    return {
      global: {
        organizationsCount: clients.length,
        totalEmployees: employeesCount,
        totalPatrolSessions: globalPatrolAggregates.totalPatrolSessions,
        completedPatrolSessions: globalPatrolAggregates.completedPatrolSessions,
        incompletePatrolSessions: globalPatrolAggregates.incompletePatrolSessions,
        completedPatrols: globalPatrolAggregates.completedPatrolSessions,
        openObservations: openObservationsCount,
        openSnags: openSnagsCount,
        totalCheckpointsScanned: globalCheckpoints.scanned,
        totalCheckpointsMissed: globalCheckpoints.missed,
        totalCheckpoints: totalConfiguredCheckpoints,
        totalConfiguredCheckpoints,
        avgCompliance: globalComplianceRate,
        mandatoryCompleted: globalMandatoryMetrics.completed,
        mandatoryMissed: globalMandatoryMetrics.missed,
        mandatoryScheduled: globalMandatoryMetrics.totalScheduled,
        mandatoryTotalDue: globalMandatoryMetrics.totalDue,
        mandatoryComplianceRate: globalMandatoryMetrics.completedPercentage,
        mandatoryCompletedPercentage: globalMandatoryMetrics.completedPercentage,
        mandatoryMissedPercentage: globalMandatoryMetrics.missedPercentage,
      },
      overview: {
        totalSites: sitesCount,
        totalEmployees: employeesCount,
        totalPatrolSessions: globalPatrolAggregates.totalPatrolSessions,
        completedPatrolSessions: globalPatrolAggregates.completedPatrolSessions,
        incompletePatrolSessions: globalPatrolAggregates.incompletePatrolSessions,
        activePatrols: activePatrolsCount,
        completedPatrols: globalPatrolAggregates.completedPatrolSessions,
        openObservations: openObservationsCount,
        openSnags: openSnagsCount,
        totalSnags: totalSnagsCount,
        closedSnags: closedSnagsCount,
        totalCheckpointsScanned: globalCheckpoints.scanned,
        totalCheckpointsMissed: globalCheckpoints.missed,
        totalCheckpoints: totalConfiguredCheckpoints,
        totalConfiguredCheckpoints,
        globalComplianceRate,
        mandatoryCompleted: globalMandatoryMetrics.completed,
        mandatoryMissed: globalMandatoryMetrics.missed,
        mandatoryScheduled: globalMandatoryMetrics.totalScheduled,
        mandatoryTotalDue: globalMandatoryMetrics.totalDue,
        mandatoryComplianceRate: globalMandatoryMetrics.completedPercentage,
        mandatoryCompletedPercentage: globalMandatoryMetrics.completedPercentage,
        mandatoryMissedPercentage: globalMandatoryMetrics.missedPercentage,
      },
      organizations: clients,
      clients,
      selectedClient: targetClientObj
        ? {
            id: targetClientObj.id,
            name: targetClientObj.companyName,
            companyName: targetClientObj.companyName,
            code: targetClientObj.clientCode,
            clientCode: targetClientObj.clientCode,
            clientLogoUrl: targetClientObj.clientLogoUrl,
            dashboardImageUrl: targetClientObj.dashboardImageUrl,
            address: targetClientObj.address,
            metrics: {
              employeesCount: cEmps,
              totalPatrolSessionsCount: clientPatrolAggregates.totalPatrolSessions,
              completedPatrolSessionsCount: clientPatrolAggregates.completedPatrolSessions,
              incompletePatrolSessionsCount: clientPatrolAggregates.incompletePatrolSessions,
              completedPatrolsCount: clientPatrolAggregates.completedPatrolSessions,
              activePatrolsCount: cActivePatrols,
              totalObservationsCount: cTotalObs,
              openObservationsCount: cOpenObs,
              reviewedObservationsCount: cReviewedObs,
              totalSnagsCount: cTotalSnags,
              openSnagsCount: cOpenSnags,
              wipSnagsCount: cWipSnags,
              closedSnagsCount: cClosedSnags,
              totalCheckpointsScanned: clientCheckpoints.scanned,
              totalCheckpointsMissed: clientCheckpoints.missed,
              totalCheckpoints: clientConfiguredCheckpoints,
              totalConfiguredCheckpoints: clientConfiguredCheckpoints,
              complianceRate: cCompliance,
              mandatoryCompleted: clientMandatoryMetrics.completed,
              mandatoryMissed: clientMandatoryMetrics.missed,
              mandatoryScheduled: clientMandatoryMetrics.totalScheduled,
              mandatoryTotalDue: clientMandatoryMetrics.totalDue,
              mandatoryComplianceRate: clientMandatoryMetrics.completedPercentage,
              mandatoryCompletedPercentage: clientMandatoryMetrics.completedPercentage,
              mandatoryMissedPercentage: clientMandatoryMetrics.missedPercentage,
            },
            checkpointSummary: clientCheckpoints,
            snagDistribution,
            snagStatusSummary: {
              total: cTotalSnags,
              open: cOpenSnags,
              wip: cWipSnags,
              closed: cClosedSnags,
            },
            employeeRoles,
            observationSummary: {
              total: cTotalObs,
              open: cOpenObs,
              reviewed: cReviewedObs,
            },
            patrolSummary: {
              totalPatrolSessions: clientPatrolAggregates.totalPatrolSessions,
              completedPatrolSessions: clientPatrolAggregates.completedPatrolSessions,
              incompletePatrolSessions: clientPatrolAggregates.incompletePatrolSessions,
              completedPatrols: clientPatrolAggregates.completedPatrolSessions,
              activePatrols: cActivePatrols,
              issuesDetected: cOpenObs + cOpenSnags,
              avgCompliance: cCompliance,
            },
            attentionRequired,
          }
        : null,
    };
  }

  async getPatrols(
    user: { id: string; role: string },
    type: 'ACTIVE' | 'COMPLETED',
    params: CentralManagerFilterParams,
  ) {
    const authorizedClientIds = await assertCentralManagerClientAccess(
      user,
      params.clientId,
    );

    const { from, to } = this.parseDateRange(params.dateFrom, params.dateTo);
    const page = params.page || 1;
    const limit = params.limit || 25;
    const skip = (page - 1) * limit;

    const dateFilter: any = {};
    if (from) dateFilter.gte = from;
    if (to) dateFilter.lte = to;
    const hasDateFilter = Object.keys(dateFilter).length > 0;

    const where: Prisma.PatrolSessionWhereInput = {
      clientId: { in: authorizedClientIds },
      status: type === 'ACTIVE' ? 'IN_PROGRESS' : 'COMPLETED',
      ...(type === 'COMPLETED' && hasDateFilter ? { endedAt: dateFilter } : {}),
      ...(params.siteId ? { assignment: { siteId: params.siteId } } : {}),
      ...(params.search
        ? {
            OR: [
              { patrolCode: { contains: params.search, mode: 'insensitive' } },
              { assignment: { employee: { firstName: { contains: params.search, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    };

    const [total, data] = await Promise.all([
      prisma.patrolSession.count({ where }),
      prisma.patrolSession.findMany({
        where,
        include: {
          client: { select: { id: true, companyName: true } },
          assignment: {
            include: {
              employee: { select: { id: true, firstName: true, lastName: true, role: true } },
              site: { select: { id: true, name: true } },
              patrolRoute: { select: { id: true, name: true } },
            },
          },
          managerUser: { select: { id: true, email: true, role: true } },
          checkpoints: { include: { gate: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getObservations(
    user: { id: string; role: string },
    params: CentralManagerFilterParams,
  ) {
    const authorizedClientIds = await assertCentralManagerClientAccess(
      user,
      params.clientId,
    );

    const { from, to } = this.parseDateRange(params.dateFrom, params.dateTo);
    const page = params.page || 1;
    const limit = params.limit || 25;
    const skip = (page - 1) * limit;

    const dateFilter: any = {};
    if (from) dateFilter.gte = from;
    if (to) dateFilter.lte = to;
    const hasDateFilter = Object.keys(dateFilter).length > 0;

    const where: Prisma.IncidentWhereInput = {
      clientId: { in: authorizedClientIds },
      ...(hasDateFilter ? { createdAt: dateFilter } : {}),
      ...(params.status && params.status !== 'ALL' ? { status: params.status } : {}),
      ...(params.search
        ? {
            OR: [
              { type: { contains: params.search, mode: 'insensitive' } },
              { description: { contains: params.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, data] = await Promise.all([
      prisma.incident.count({ where }),
      prisma.incident.findMany({
        where,
        include: {
          client: { select: { id: true, companyName: true } },
          employee: { select: { id: true, firstName: true, lastName: true, role: true } },
          gate: {
            select: {
              id: true,
              name: true,
              gateCode: true,
              site: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getSnags(
    user: { id: string; role: string },
    params: CentralManagerFilterParams,
  ) {
    const authorizedClientIds = await assertCentralManagerClientAccess(
      user,
      params.clientId,
    );

    const { from, to } = this.parseDateRange(params.dateFrom, params.dateTo);
    const page = params.page || 1;
    const limit = params.limit || 25;
    const skip = (page - 1) * limit;

    const dateFilter: any = {};
    if (from) dateFilter.gte = from;
    if (to) dateFilter.lte = to;
    const hasDateFilter = Object.keys(dateFilter).length > 0;

    const where: Prisma.SnagWhereInput = {
      clientId: { in: authorizedClientIds },
      ...(hasDateFilter ? { createdAt: dateFilter } : {}),
      ...(params.siteId ? { siteId: params.siteId } : {}),
      ...(params.status && params.status !== 'ALL' ? { status: params.status } : {}),
      ...(params.category ? { category: { equals: params.category, mode: 'insensitive' } } : {}),
      ...(params.search
        ? {
            OR: [
              { category: { contains: params.search, mode: 'insensitive' } },
              { description: { contains: params.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, data] = await Promise.all([
      prisma.snag.count({ where }),
      prisma.snag.findMany({
        where,
        include: {
          client: { select: { id: true, companyName: true } },
          site: { select: { id: true, name: true } },
          gate: { select: { id: true, name: true } },
          employee: { select: { id: true, firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getOrganizations(user: { id: string; role: string }, options?: { lite?: boolean }) {
    const authorizedClientIds = await assertCentralManagerClientAccess(user);

    const clients = await prisma.client.findMany({
      where: {
        id: { in: authorizedClientIds },
        isActive: true,
      },
      select: {
        id: true,
        companyName: true,
        clientCode: true,
        clientLogoUrl: true,
        dashboardImageUrl: true,
        address: true,
        email: true,
        phone: true,
      },
      orderBy: { companyName: 'asc' },
    });

    if (options?.lite) {
      return clients.map((client) => ({
        id: client.id,
        companyName: client.companyName,
        clientCode: client.clientCode,
        clientLogoUrl: client.clientLogoUrl,
        dashboardImageUrl: client.dashboardImageUrl,
        address: client.address,
        email: client.email,
        phone: client.phone,
        metrics: {
          employeesCount: 0,
          observations: { open: 0, reviewed: 0, total: 0 },
          snags: { open: 0, inProgress: 0, resolved: 0, closed: 0, total: 0 },
          reports: { completedPatrols: 0, totalPatrols: 0 },
        },
      }));
    }

    const organizations = await Promise.all(
      clients.map(async (client) => {
        const [
          employeesCount,
          openObsCount,
          reviewedObsCount,
          totalObsCount,
          openSnagsCount,
          inProgressSnagsCount,
          resolvedSnagsCount,
          closedSnagsCount,
          totalSnagsCount,
          completedPatrolsCount,
          totalPatrolsCount,
        ] = await Promise.all([
          prisma.employee.count({
            where: { clientId: client.id, status: 'ACTIVE' },
          }),
          prisma.incident.count({
            where: { clientId: client.id, status: 'OPEN' },
          }),
          prisma.incident.count({
            where: { clientId: client.id, status: 'REVIEWED' },
          }),
          prisma.incident.count({
            where: { clientId: client.id },
          }),
          prisma.snag.count({
            where: { clientId: client.id, status: 'OPEN' },
          }),
          prisma.snag.count({
            where: { clientId: client.id, status: 'IN_PROGRESS' },
          }),
          prisma.snag.count({
            where: { clientId: client.id, status: 'RESOLVED' },
          }),
          prisma.snag.count({
            where: { clientId: client.id, status: 'CLOSED' },
          }),
          prisma.snag.count({
            where: { clientId: client.id },
          }),
          prisma.patrolSession.count({
            where: { clientId: client.id, status: 'COMPLETED' },
          }),
          prisma.patrolSession.count({
            where: { clientId: client.id },
          }),
        ]);

        return {
          id: client.id,
          companyName: client.companyName,
          clientCode: client.clientCode,
          clientLogoUrl: client.clientLogoUrl,
          dashboardImageUrl: client.dashboardImageUrl,
          address: client.address,
          email: client.email,
          phone: client.phone,
          metrics: {
            employeesCount,
            observations: {
              open: openObsCount,
              reviewed: reviewedObsCount,
              total: totalObsCount,
            },
            snags: {
              open: openSnagsCount,
              inProgress: inProgressSnagsCount,
              resolved: resolvedSnagsCount,
              closed: closedSnagsCount,
              total: totalSnagsCount,
            },
            reports: {
              completedPatrols: completedPatrolsCount,
              totalPatrols: totalPatrolsCount,
            },
          },
        };
      }),
    );

    return organizations;
  }

  async getEmployeeRoleCounts(user: { id: string; role: string }, clientId: string) {
    await assertCentralManagerClientAccess(user, clientId);

    const group = await prisma.employee.groupBy({
      by: ['role'],
      where: { clientId, status: 'ACTIVE' },
      _count: { _all: true },
    });

    const total = group.reduce((acc, curr) => acc + curr._count._all, 0);

    const byRole = group.map((g) => ({
      role: g.role,
      count: g._count._all,
    }));

    return {
      total,
      byRole,
    };
  }

  async getReports(
    user: { id: string; role: string },
    params: CentralManagerFilterParams & ReportQueryDto,
  ) {
    const authorizedClientIds = await assertCentralManagerClientAccess(user, params.clientId);

    const query: ReportQueryDto = {
      page: params.page || 1,
      limit: params.limit || 25,
      sortBy: (params as any).sortBy || 'createdAt',
      sortOrder: (params as any).sortOrder || 'desc',
      datePreset: params.datePreset,
      startDate: params.startDate,
      endDate: params.endDate,
      siteId: params.siteId,
      employeeId: params.employeeId,
      gateId: params.gateId,
      status: params.status,
      search: params.search,
    };

    const targetClientId = params.clientId || (authorizedClientIds.length === 1 ? authorizedClientIds[0] : authorizedClientIds as any);

    return reportService.getInspectionReports(targetClientId as any, query);
  }

  async getSingleReport(user: { id: string; role: string }, id: string, clientId?: string) {
    const authorizedClientIds = await assertCentralManagerClientAccess(user, clientId);
    const targetClientId = clientId || (authorizedClientIds.length === 1 ? authorizedClientIds[0] : (authorizedClientIds as any));
    return reportService.getSingleInspectionReport(id, targetClientId as any);
  }

  async getPatrolMissedCheckpoints(user: { id: string; role: string }, id: string, clientId?: string) {
    const authorizedClientIds = await assertCentralManagerClientAccess(user, clientId);
    const targetClientId = clientId || (authorizedClientIds.length === 1 ? authorizedClientIds[0] : (authorizedClientIds as any));
    return reportService.getPatrolMissedCheckpoints(id, targetClientId as any);
  }

  async getReportPdf(user: { id: string; role: string }, id: string, clientId?: string) {
    const authorizedClientIds = await assertCentralManagerClientAccess(user, clientId);
    const targetClientId = clientId || (authorizedClientIds.length === 1 ? authorizedClientIds[0] : (authorizedClientIds as any));
    return reportService.getPatrolPdf(id, targetClientId as any);
  }

  async getEmployeePatrols(
    user: { id: string; role: string; clientId?: string | null; tenantId?: string | null },
    params: any,
  ) {
    return summaryReportService.getEmployeeCompletedPatrols({
      ...params,
      user,
    });
  }
}

export const centralManagerService = new CentralManagerService();
