import { prisma } from '../../../database/prisma';
import { reportRepository } from '../report.repository';
import { reportQuerySchema } from '../report.types';

jest.mock('../../../database/prisma', () => ({
  prisma: {
    patrolSession: {
      count: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
    },
    incident: {
      findMany: jest.fn(),
    },
    snag: {
      findMany: jest.fn(),
    },
  },
}));

describe('Client Admin Patrol Reports Repository & Query Parsing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const makeMockSession = (overrides: {
    id: string;
    patrolCode: string;
    scannedGateIds: string[];
    expectedGateIds: string[];
    startedAt?: Date;
    endedAt?: Date;
    totalDuration?: number;
  }) => ({
    id: overrides.id,
    patrolCode: overrides.patrolCode,
    status: 'COMPLETED',
    startedAt: overrides.startedAt || new Date('2026-12-07T19:21:32.000Z'), // 11:21:32 PM Dubai
    endedAt: overrides.endedAt || new Date('2026-12-07T19:22:04.000Z'), // 11:22:04 PM Dubai
    createdAt: overrides.startedAt || new Date('2026-12-07T19:21:32.000Z'),
    totalDuration: overrides.totalDuration ?? 32,
    remarks: null,
    clientId: 'client-rt11',
    client: { id: 'client-rt11', companyName: 'Kaizen' },
    assignment: {
      assignmentType: 'ROUTE',
      employee: {
        id: 'emp-ikram',
        firstName: 'Ikramul',
        lastName: 'Haque',
        employeeNumber: 'EMP-000011',
        role: 'SECURITY',
        designation: null,
        emiratesId: null,
      },
      site: { id: 'site-1', name: 'RT 11 - Cleopatra Tower' },
      shift: { id: 'shift-1', name: 'Security - Night' },
      patrolRoute: {
        name: 'Technical Check Roof Top',
        routeGates: overrides.expectedGateIds.map((gid, idx) => ({
          gateId: gid,
          sequence: idx + 1,
          gate: { id: gid, name: `Gate ${gid}`, isActive: true, updatedAt: new Date('2026-01-01') },
        })),
      },
      assignmentGates: [],
    },
    managerUser: null,
    checkpoints: overrides.scannedGateIds.map((gid, idx) => ({
      id: `cp-${overrides.id}-${idx}`,
      gateId: gid,
      scannedAt: new Date('2026-12-07T19:21:50.000Z'),
      completedAt: new Date('2026-12-07T19:21:55.000Z'),
      status: 'COMPLETED',
      gate: { id: gid, name: `Gate ${gid}`, isActive: true, site: { id: 'site-1', name: 'RT 11 - Cleopatra Tower', clientId: 'client-rt11' } },
      subTaskResponses: [],
    })),
  });

  it('Parses completionStatus and numeric or "all" limit cleanly in reportQuerySchema', () => {
    const qAll = reportQuerySchema.parse({
      limit: 'all',
      completionStatus: 'COMPLETED',
      page: '1',
      sortBy: 'durationSeconds',
      sortOrder: 'asc',
    });
    expect(qAll.limit).toBe('all');
    expect(qAll.completionStatus).toBe('COMPLETED');
    expect(qAll.sortBy).toBe('durationSeconds');

    const qNum = reportQuerySchema.parse({ limit: '50', page: '3' });
    expect(qNum.limit).toBe(50);
    expect(qNum.page).toBe(3);
  });

  it('Enforces tenant isolation and returns Community Manager-aligned columns & metrics', async () => {
    const sComplete = makeMockSession({
      id: 'sess-1',
      patrolCode: 'PATROL-SESSION-001007',
      expectedGateIds: ['g-1'],
      scannedGateIds: ['g-1'],
    });

    (prisma.patrolSession.count as jest.Mock).mockResolvedValue(554);
    (prisma.patrolSession.findMany as jest.Mock).mockResolvedValue([sComplete]);
    (prisma.incident.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.snag.findMany as jest.Mock).mockResolvedValue([]);

    const query = reportQuerySchema.parse({ limit: '20', page: '1' });
    const result = await reportRepository.findInspectionReports('client-rt11', query);

    expect(prisma.patrolSession.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ clientId: 'client-rt11' }),
      }),
    );
    expect(result.pagination.total).toBe(554);
    expect(result.data[0]).toMatchObject({
      patrolCode: 'PATROL-SESSION-001007',
      employeeName: 'Ikramul Haque',
      employeeCode: 'EMP-000011',
      employeeRole: 'Security Guard',
      dateFormatted: '7 Dec 2026',
      routeName: 'Technical Check Roof Top',
      shiftName: 'Security - Night',
      durationSeconds: 32,
      durationFormatted: '32 sec',
      totalCheckpoints: 1,
      scannedCheckpoints: 1,
      missedCheckpoints: 0,
      checkpointCompletionStatus: 'COMPLETED',
    });
  });

  it('Filters server-side by completionStatus=COMPLETED and completionStatus=INCOMPLETE with accurate counts', async () => {
    const completeSession = makeMockSession({
      id: 'sess-comp',
      patrolCode: 'PATROL-SESSION-001007',
      expectedGateIds: ['g-1'],
      scannedGateIds: ['g-1'],
    });
    const incompleteSession = makeMockSession({
      id: 'sess-inc',
      patrolCode: 'PATROL-SESSION-001008',
      expectedGateIds: ['g-1', 'g-2'],
      scannedGateIds: ['g-1'],
    });

    (prisma.patrolSession.findMany as jest.Mock)
      .mockResolvedValueOnce([completeSession, incompleteSession])
      .mockResolvedValueOnce([incompleteSession]);
    (prisma.incident.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.snag.findMany as jest.Mock).mockResolvedValue([]);

    const query = reportQuerySchema.parse({
      completionStatus: 'INCOMPLETE',
      limit: 'all',
    });
    const result = await reportRepository.findInspectionReports('client-rt11', query);

    expect(result.pagination).toEqual({
      page: 1,
      limit: 'all',
      total: 1,
      totalPages: 1,
    });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].patrolCode).toBe('PATROL-SESSION-001008');
    expect(result.data[0].checkpointCompletionStatus).toBe('INCOMPLETE');
    expect(result.data[0].missedCheckpoints).toBe(1);
  });
});
