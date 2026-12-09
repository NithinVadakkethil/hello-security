import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { AnalyticsResult, ReportQueryDto } from './report.types';
import { isRoleMatching } from '../../common/utils/role-matching';
import {
  calculateSessionCheckpointMetrics,
  isCheckpointEligibleForSession,
} from '../../common/utils/checkpoint-eligibility.util';
import {
  DEFAULT_TIMEZONE,
  calculatePatrolDurationSeconds,
  formatDurationHuman,
  formatPatrolDate,
  formatPatrolDuration,
  formatPatrolTime,
} from '../../common/utils/date-formatter.util';
import { formatEmiratesId } from '../../common/utils/emirates-id.util';
import { GATE_SUBTASKS_INCLUDE } from '../assignment/assignment.repository';
import { hydrateGateSubTasks } from '../assignment/assignment.service';
import { formatRoleLabel } from './summary-report.service';

export class ReportRepository {
  private buildWhereClause(clientId: string | string[] | undefined, query: ReportQueryDto): Prisma.PatrolSessionWhereInput {
    const where: Prisma.PatrolSessionWhereInput = {};

    if (clientId) {
      if (Array.isArray(clientId)) {
        where.clientId = { in: clientId };
      } else {
        where.clientId = clientId;
      }
    }

    // Status filter
    if (query.status && query.status !== 'ALL') {
      where.status = query.status as any;
    }

    // Date Filtering
    const now = new Date();
    let fromDate: Date | undefined;
    let toDate: Date | undefined;

    if (query.startDate) {
      fromDate = new Date(query.startDate);
    }
    if (query.endDate) {
      toDate = new Date(query.endDate);
      toDate.setHours(23, 59, 59, 999);
    }

    if (!fromDate && query.datePreset) {
      switch (query.datePreset) {
        case 'TODAY':
          fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
          break;
        case 'YESTERDAY':
          fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
          toDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 59, 59, 999);
          break;
        case 'LAST_7_DAYS':
          fromDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
          break;
        case 'LAST_30_DAYS':
          fromDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
          break;
        case 'THIS_MONTH':
          fromDate = new Date(now.getFullYear(), now.getMonth(), 1);
          break;
        case 'PREVIOUS_MONTH':
          fromDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
          toDate = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
          break;
      }
    }

    if (fromDate || toDate) {
      where.startedAt = {};
      if (fromDate) where.startedAt.gte = fromDate;
      if (toDate) where.startedAt.lte = toDate;
    }

    // Assignment Level Filters (employee, site, gate)
    const assignmentWhere: Prisma.GuardAssignmentWhereInput = {};

    if (query.employeeId) {
      assignmentWhere.employeeId = query.employeeId;
    }

    if (query.siteId) {
      assignmentWhere.siteId = query.siteId;
    }

    if (Object.keys(assignmentWhere).length > 0) {
      where.assignment = assignmentWhere;
    }

    // Checkpoint gate filter
    if (query.gateId) {
      where.checkpoints = {
        some: {
          gateId: query.gateId,
        },
      };
    }

    // Global Search across Guard Name, Code, Site Name, Route Name, Remarks
    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { patrolCode: { contains: s, mode: 'insensitive' } },
        { remarks: { contains: s, mode: 'insensitive' } },
        {
          assignment: {
            employee: {
              OR: [
                { firstName: { contains: s, mode: 'insensitive' } },
                { lastName: { contains: s, mode: 'insensitive' } },
                { employeeNumber: { contains: s, mode: 'insensitive' } },
              ],
            },
          },
        },
        {
          managerUser: {
            OR: [
              { email: { contains: s, mode: 'insensitive' } },
              {
                employee: {
                  OR: [
                    { firstName: { contains: s, mode: 'insensitive' } },
                    { lastName: { contains: s, mode: 'insensitive' } },
                    { employeeNumber: { contains: s, mode: 'insensitive' } },
                  ],
                },
              },
            ],
          },
        },
        {
          assignment: {
            site: {
              name: { contains: s, mode: 'insensitive' },
            },
          },
        },
        {
          assignment: {
            patrolRoute: {
              name: { contains: s, mode: 'insensitive' },
            },
          },
        },
      ];
    }

    return where;
  }

  async getAnalytics(clientId: string | undefined, query: ReportQueryDto): Promise<AnalyticsResult> {
    const where = this.buildWhereClause(clientId, query);

    const clientFilter = clientId
      ? Array.isArray(clientId)
        ? { clientId: { in: clientId } }
        : { clientId }
      : {};

    const [
      totalInspections,
      completedInspections,
      failedInspections,
      pendingInspections,
      sessions,
      totalGuardsCount,
      totalSitesCount,
      totalCheckpointsCount,
    ] = await Promise.all([
      prisma.patrolSession.count({ where }),
      prisma.patrolSession.count({ where: { ...where, status: 'COMPLETED' } }),
      prisma.patrolSession.count({ where: { ...where, status: 'CANCELLED' } }),
      prisma.patrolSession.count({ where: { ...where, status: { in: ['IN_PROGRESS', 'PAUSED'] } } }),
      prisma.patrolSession.findMany({
        where,
        select: {
          id: true,
          totalDuration: true,
          status: true,
          startedAt: true,
          endedAt: true,
          createdAt: true,
          checkpoints: { select: { id: true, gateId: true } },
          assignment: {
            select: {
              employeeId: true,
              siteId: true,
              assignmentType: true,
              patrolRoute: {
                select: {
                  routeGates: {
                    select: {
                      gateId: true,
                      gate: {
                        select: {
                          id: true,
                          isActive: true,
                          updatedAt: true,
                          createdAt: true,
                        },
                      },
                    },
                  },
                },
              },
              assignmentGates: {
                select: {
                  gateId: true,
                  gate: {
                    select: {
                      id: true,
                      isActive: true,
                      updatedAt: true,
                      createdAt: true,
                    },
                  },
                },
              },
            },
          },
          incidents: { select: { id: true } },
          snags: { select: { id: true } },
        },
      }),
      prisma.employee.count({
        where: {
          status: 'ACTIVE',
          role: 'SECURITY',
          ...clientFilter,
          ...(query.siteId ? { assignments: { some: { siteId: query.siteId, isActive: true } } } : {}),
          ...(query.employeeId ? { id: query.employeeId } : {}),
        },
      }),
      prisma.site.count({
        where: {
          isActive: true,
          ...clientFilter,
          ...(query.siteId ? { id: query.siteId } : {}),
        },
      }),
      prisma.gate.count({
        where: {
          isActive: true,
          ...(clientId ? { site: clientFilter } : {}),
          ...(query.siteId ? { siteId: query.siteId } : {}),
          ...(query.gateId ? { id: query.gateId } : {}),
        },
      }),
    ]);

    // Calculate Average Duration for Completed Sessions
    const completedSessions = sessions.filter((s) => s.status === 'COMPLETED' && s.totalDuration && s.totalDuration > 0);
    const totalDurationSec = completedSessions.reduce((acc, curr) => acc + (curr.totalDuration || 0), 0);
    const averageDurationMins = completedSessions.length ? Math.round(totalDurationSec / completedSessions.length / 60) : 0;

    // Total Issues Reported (Incidents + Snags in filtered sessions)
    let totalIssuesReported = 0;
    for (const s of sessions) {
      totalIssuesReported += (s.incidents?.length || 0) + (s.snags?.length || 0);
    }

    // Calculate Overall Weighted Compliance Rate
    let totalExpectedSum = 0;
    let totalCompletedSum = 0;

    for (const s of sessions) {
      const isDirect =
        (s.assignment as any)?.assignmentType === 'DIRECT_CHECKPOINTS' ||
        (!s.assignment?.patrolRoute && (s.assignment?.assignmentGates?.length || 0) > 0);

      const assignedItems = isDirect
        ? (s.assignment?.assignmentGates || [])
        : (s.assignment?.patrolRoute?.routeGates || []);

      const scannedGateIds = new Set((s.checkpoints || []).map((cp) => cp.gateId).filter(Boolean));

      const eligibleGateIds = assignedItems
        .filter((item: any) => {
          const gateId = item.gateId || item.gate?.id;
          if (!gateId) return false;
          const wasScanned = scannedGateIds.has(gateId);
          return isCheckpointEligibleForSession({
            gate: item.gate || { id: gateId, isActive: true },
            session: {
              status: s.status,
              startedAt: s.startedAt,
              endedAt: s.endedAt,
              createdAt: s.createdAt,
            },
            isScanned: wasScanned,
            wasScanned,
          });
        })
        .map((item: any) => item.gateId || item.gate?.id);

      const expectedGatesSet = new Set(eligibleGateIds);
      const expectedCount = expectedGatesSet.size;

      const completedCount = new Set(Array.from(scannedGateIds).filter((id) => expectedGatesSet.has(id))).size;

      if (expectedCount > 0) {
        totalExpectedSum += expectedCount;
        totalCompletedSum += completedCount;
      }
    }

    const complianceRate = totalExpectedSum > 0
      ? Math.round((totalCompletedSum / totalExpectedSum) * 100)
      : 0;

    return {
      totalInspections,
      completedInspections,
      failedInspections,
      pendingInspections,
      totalGuards: totalGuardsCount,
      totalSites: totalSitesCount,
      totalCheckpoints: totalCheckpointsCount,
      complianceRate,
      averageDurationMins,
      totalIssuesReported,
    };
  }

  private resolveOrderByClause(sortBy?: string, sortOrder: 'asc' | 'desc' = 'desc'): any {
    const dir = sortOrder === 'asc' ? 'asc' : 'desc';
    switch (sortBy) {
      case 'patrolCode':
        return [{ patrolCode: dir }, { id: 'desc' }];
      case 'durationSeconds':
      case 'duration':
      case 'totalDuration':
        return [{ totalDuration: dir }, { startedAt: 'desc' }];
      case 'employeeName':
        return [{ assignment: { employee: { firstName: dir } } }, { startedAt: 'desc' }];
      case 'startedAt':
      case 'date':
      default:
        return [{ startedAt: dir }, { id: 'desc' }];
    }
  }

  async findInspectionReports(clientId: string | undefined, query: ReportQueryDto) {
    const where = this.buildWhereClause(clientId, query);
    const isAllLimit = query.limit === 'all';
    const page = isAllLimit ? 1 : (query.page || 1);
    const numericLimit = isAllLimit ? 10000 : Math.max(1, Number(query.limit) || 10);
    const skip = (page - 1) * numericLimit;
    const orderBy = this.resolveOrderByClause(query.sortBy, query.sortOrder);

    const compFilterRaw = (query.completionStatus || '').toUpperCase().trim();
    const hasCompletionStatusFilter = compFilterRaw === 'COMPLETED' || compFilterRaw === 'INCOMPLETE';

    const sessionInclude = {
      client: true,
      assignment: {
        include: {
          employee: true,
          site: true,
          shift: true,
          patrolRoute: {
            include: {
              routeGates: {
                include: {
                  gate: {
                    include: {
                      ...GATE_SUBTASKS_INCLUDE,
                    },
                  },
                },
                orderBy: {
                  sequence: 'asc' as const,
                },
              },
            },
          },
          assignmentGates: {
            include: {
              gate: {
                include: {
                  ...GATE_SUBTASKS_INCLUDE,
                },
              },
            },
            orderBy: {
              sequence: 'asc' as const,
            },
          },
        },
      },
      managerUser: {
        select: {
          id: true,
          email: true,
          role: true,
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeNumber: true,
              role: true,
              designation: true,
              emiratesId: true,
            },
          },
        },
      },
      checkpoints: {
        include: {
          gate: {
            include: {
              site: {
                select: {
                  id: true,
                  name: true,
                  clientId: true,
                },
              },
              ...GATE_SUBTASKS_INCLUDE,
            },
          },
          subTaskResponses: {
            include: {
              gateSubTask: true,
            },
          },
        },
        orderBy: {
          scannedAt: 'asc' as const,
        },
      },
    };

    let total = 0;
    let data: any[] = [];

    if (hasCompletionStatusFilter) {
      // If caller also restricted lifecycle status to a non-COMPLETED status, finalized completion cannot match
      if (query.status && query.status !== 'ALL' && query.status !== 'COMPLETED') {
        total = 0;
        data = [];
      } else {
        const candidateWhere: Prisma.PatrolSessionWhereInput = {
          ...where,
          status: 'COMPLETED',
        };
        const candidates = await prisma.patrolSession.findMany({
          where: candidateWhere,
          orderBy,
          select: {
            id: true,
            status: true,
            startedAt: true,
            endedAt: true,
            createdAt: true,
            assignment: {
              select: {
                assignmentType: true,
                patrolRoute: {
                  select: {
                    routeGates: {
                      select: {
                        gateId: true,
                        gate: { select: { id: true, isActive: true, updatedAt: true } },
                      },
                    },
                  },
                },
                assignmentGates: {
                  select: {
                    gateId: true,
                    gate: { select: { id: true, isActive: true, updatedAt: true } },
                  },
                },
              },
            },
            checkpoints: {
              select: {
                id: true,
                gateId: true,
                scannedAt: true,
                completedAt: true,
                status: true,
              },
            },
          },
        });

        const matchingIds: string[] = [];
        for (const cand of candidates) {
          const metrics = calculateSessionCheckpointMetrics(cand);
          if (metrics.checkpointCompletionStatus === compFilterRaw) {
            matchingIds.push(cand.id);
          }
        }

        total = matchingIds.length;
        const pagedIds = isAllLimit ? matchingIds : matchingIds.slice(skip, skip + numericLimit);
        data =
          pagedIds.length > 0
            ? await prisma.patrolSession.findMany({
                where: { ...candidateWhere, id: { in: pagedIds } },
                orderBy,
                include: sessionInclude,
              })
            : [];
      }
    } else {
      const [fetchedTotal, fetchedData] = await Promise.all([
        prisma.patrolSession.count({ where }),
        prisma.patrolSession.findMany({
          where,
          ...(isAllLimit ? {} : { skip, take: numericLimit }),
          orderBy,
          include: sessionInclude,
        }),
      ]);
      total = fetchedTotal;
      data = fetchedData;
    }

    // Fetch incidents and snags for each session
    const sessionIds = data.map((d) => d.id);
    const [incidents, snags] = await Promise.all([
      prisma.incident.findMany({
        where: {
          patrolSessionId: { in: sessionIds },
        },
      }),
      prisma.snag.findMany({
        where: {
          patrolSessionId: { in: sessionIds },
        },
        include: {
          site: { select: { id: true, name: true } },
          gate: { select: { id: true, name: true, gateCode: true } },
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeNumber: true,
              role: true,
            },
          },
          assignments: {
            orderBy: { createdAt: 'desc' },
            include: {
              assignedTo: {
                select: {
                  id: true,
                  email: true,
                  role: true,
                  employee: {
                    select: {
                      firstName: true,
                      lastName: true,
                      employeeNumber: true,
                      role: true,
                    },
                  },
                },
              },
              assignedBy: {
                select: {
                  id: true,
                  email: true,
                  role: true,
                  employee: {
                    select: {
                      firstName: true,
                      lastName: true,
                      employeeNumber: true,
                    },
                  },
                },
              },
            },
          },
          history: {
            orderBy: { createdAt: 'desc' },
            include: {
              user: {
                select: {
                  id: true,
                  email: true,
                  role: true,
                  employee: {
                    select: {
                      firstName: true,
                      lastName: true,
                      employeeNumber: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
    ]);

    const enrichedData = data.map((session) => {
      const sessionIncidents = incidents.filter((i) => i.patrolSessionId === session.id);
      const sessionSnags = snags.filter((s) => s.patrolSessionId === session.id);
      const officerRole = session.assignment?.employee?.role || 'SECURITY';
      const isManagerSession = !!session.managerUserId;

      const filterSubTasks = (subTasks: any[]) => {
        if (!Array.isArray(subTasks)) return [];
        return subTasks.filter((st) => isRoleMatching(st.role, officerRole));
      };

      const filteredCheckpoints = (session.checkpoints || []).map((cp: any) => {
        const hydratedGate = cp.gate ? hydrateGateSubTasks(cp.gate) : null;
        return {
          ...cp,
          gate: hydratedGate
            ? {
                ...hydratedGate,
                subTasks: filterSubTasks(hydratedGate.subTasks),
              }
            : null,
          subTaskResponses: (cp.subTaskResponses || []).filter((res: any) => {
            const role = res.roleSnapshot || res.gateSubTask?.role || (res as any).role;
            return role ? isRoleMatching(role, officerRole) : true;
          }),
        };
      });

      const filteredAssignment = session.assignment
        ? {
            ...session.assignment,
            patrolRoute: session.assignment.patrolRoute
              ? {
                  ...session.assignment.patrolRoute,
                  routeGates: (session.assignment.patrolRoute.routeGates || []).map((rg: any) => {
                    const hydratedGate = rg.gate ? hydrateGateSubTasks(rg.gate) : null;
                    return {
                      ...rg,
                      gate: hydratedGate
                        ? {
                            ...hydratedGate,
                            subTasks: filterSubTasks(hydratedGate.subTasks),
                          }
                        : null,
                    };
                  }),
                }
              : session.assignment.patrolRoute,
            assignmentGates: (session.assignment.assignmentGates || []).map((ag: any) => {
              const hydratedGate = ag.gate ? hydrateGateSubTasks(ag.gate) : null;
              return {
                ...ag,
                gate: hydratedGate
                  ? {
                      ...hydratedGate,
                      subTasks: filterSubTasks(hydratedGate.subTasks),
                    }
                  : null,
              };
            }),
          }
        : session.assignment;

      const metrics = calculateSessionCheckpointMetrics(session);
      const durationSec = calculatePatrolDurationSeconds(
        session.startedAt,
        session.endedAt,
        session.totalDuration,
      );
      const durationFormatted =
        session.status === 'COMPLETED' || session.endedAt
          ? durationSec !== null
            ? formatDurationHuman(durationSec)
            : '—'
          : formatPatrolDuration(session);

      const emp = session.assignment?.employee || (session.managerUser as any)?.employee;
      const cpSites = Array.from(
        new Set(
          (session.checkpoints || [])
            .map((cp: any) => cp.gate?.site?.name)
            .filter(Boolean),
        ),
      );
      const siteName = isManagerSession
        ? cpSites.length > 1
          ? `${cpSites.length} Sites (${cpSites.join(', ')})`
          : (cpSites[0] as string) || 'Manager Inspection'
        : session.assignment?.site?.name || 'N/A';

      const routeName = isManagerSession
        ? 'Manager Inspection'
        : session.assignment?.patrolRoute?.name || 'Direct Checkpoints';

      return {
        ...session,
        assignment: filteredAssignment,
        checkpoints: filteredCheckpoints,
        incidents: sessionIncidents,
        snags: sessionSnags,
        checkpointCompletionStatus: metrics.checkpointCompletionStatus,
        totalCheckpoints: metrics.totalCheckpoints,
        scannedCheckpoints: metrics.scannedCheckpoints,
        missedCheckpoints: metrics.missedCheckpoints,
        compliancePct: metrics.compliancePct,
        durationSeconds: durationSec ?? 0,
        durationFormatted,
        dateFormatted: formatPatrolDate(session.startedAt, DEFAULT_TIMEZONE),
        startTimeFormatted: formatPatrolTime(session.startedAt, DEFAULT_TIMEZONE),
        endTimeFormatted: session.endedAt ? formatPatrolTime(session.endedAt, DEFAULT_TIMEZONE) : '—',
        siteName,
        routeName,
        shiftName: session.assignment?.shift?.name || 'N/A',
        employeeId: emp?.id || null,
        employeeName: emp
          ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim()
          : (session.managerUser as any)?.email || '—',
        employeeCode: emp?.employeeNumber || (isManagerSession ? 'MGR' : '—'),
        employeeRole: emp
          ? formatRoleLabel(emp.role, (emp as any).designation)
          : isManagerSession
            ? 'Community Manager'
            : '—',
        emiratesId: formatEmiratesId(emp?.emiratesId),
      };
    });

    return {
      data: enrichedData,
      pagination: {
        page: isAllLimit ? 1 : page,
        limit: isAllLimit ? 'all' : numericLimit,
        total,
        totalPages: isAllLimit ? 1 : Math.max(1, Math.ceil(total / numericLimit)),
      },
    };
  }

  async findSingleInspectionReport(id: string, clientId?: string | string[]) {
    const session = await prisma.patrolSession.findFirst({
      where: {
        OR: [{ id }, { patrolCode: id }],
        ...(clientId ? { clientId: Array.isArray(clientId) ? { in: clientId } : clientId } : {}),
      },
      include: {
        client: true,
        assignment: {
          include: {
            employee: true,
            site: {
              include: {
                client: true,
              },
            },
            client: true,
            shift: true,
            patrolRoute: {
              include: {
                routeGates: {
                  include: {
                    gate: {
                      include: {
                        ...GATE_SUBTASKS_INCLUDE,
                      },
                    },
                  },
                  orderBy: {
                    sequence: 'asc',
                  },
                },
              },
            },
            assignmentGates: {
              include: {
                gate: {
                  include: {
                    ...GATE_SUBTASKS_INCLUDE,
                  },
                },
              },
              orderBy: {
                sequence: 'asc',
              },
            },
          },
        },
          managerUser: {
            select: {
              id: true,
              email: true,
              role: true,
              employee: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  employeeNumber: true,
                  role: true,
                  emiratesId: true,
                },
              },
            },
          },
          checkpoints: {
            include: {
              gate: {
                include: {
                  site: {
                    select: {
                      id: true,
                      name: true,
                      clientId: true,
                    },
                  },
                  ...GATE_SUBTASKS_INCLUDE,
                },
              },
              subTaskResponses: {
                include: {
                  gateSubTask: true,
                },
              },
            },
            orderBy: {
              scannedAt: 'asc',
            },
          },
        verifiedBy: {
          select: {
            id: true,
            email: true,
            role: true,
            employee: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                employeeNumber: true,
                designation: true,
              },
            },
          },
        },
        incidents: true,
        snags: {
          include: {
            site: { select: { id: true, name: true } },
            gate: { select: { id: true, name: true, gateCode: true } },
            employee: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                employeeNumber: true,
                role: true,
              },
            },
            assignments: {
              orderBy: { createdAt: 'desc' },
              include: {
                assignedTo: {
                  select: {
                    id: true,
                    email: true,
                    role: true,
                    employee: {
                      select: {
                        firstName: true,
                        lastName: true,
                        employeeNumber: true,
                        role: true,
                      },
                    },
                  },
                },
                assignedBy: {
                  select: {
                    id: true,
                    email: true,
                    role: true,
                    employee: {
                      select: {
                        firstName: true,
                        lastName: true,
                        employeeNumber: true,
                      },
                    },
                  },
                },
              },
            },
            history: {
              orderBy: { createdAt: 'desc' },
              include: {
                user: {
                  select: {
                    id: true,
                    email: true,
                    role: true,
                    employee: {
                      select: {
                        firstName: true,
                        lastName: true,
                        employeeNumber: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!session) return null;

    const officerRole = session.assignment?.employee?.role || 'SECURITY';

    const filterSubTasks = (subTasks: any[]) => {
      if (!Array.isArray(subTasks)) return [];
      return subTasks.filter((st) => isRoleMatching(st.role, officerRole));
    };

    const filteredCheckpoints = (session.checkpoints || []).map((cp) => {
      const hydratedGate = cp.gate ? hydrateGateSubTasks(cp.gate) : null;
      return {
        ...cp,
        gate: hydratedGate
          ? {
              ...hydratedGate,
              subTasks: filterSubTasks(hydratedGate.subTasks),
            }
          : null,
        subTaskResponses: (cp.subTaskResponses || []).filter((res) => {
          const role = res.roleSnapshot || res.gateSubTask?.role || (res as any).role;
          return role ? isRoleMatching(role, officerRole) : true;
        }),
      };
    });

    const filteredAssignment = session.assignment
      ? {
          ...session.assignment,
          patrolRoute: session.assignment.patrolRoute
            ? {
                ...session.assignment.patrolRoute,
                routeGates: (session.assignment.patrolRoute.routeGates || []).map((rg) => {
                  const hydratedGate = rg.gate ? hydrateGateSubTasks(rg.gate) : null;
                  return {
                    ...rg,
                    gate: hydratedGate
                      ? {
                          ...hydratedGate,
                          subTasks: filterSubTasks(hydratedGate.subTasks),
                        }
                      : null,
                  };
                }),
              }
            : session.assignment.patrolRoute,
          assignmentGates: (session.assignment.assignmentGates || []).map((ag) => {
            const hydratedGate = ag.gate ? hydrateGateSubTasks(ag.gate) : null;
            return {
              ...ag,
              gate: hydratedGate
                ? {
                    ...hydratedGate,
                    subTasks: filterSubTasks(hydratedGate.subTasks),
                  }
                : null,
            };
          }),
        }
      : session.assignment;

    return {
      ...session,
      assignment: filteredAssignment,
      checkpoints: filteredCheckpoints,
    };
  }
}

export const reportRepository = new ReportRepository();
