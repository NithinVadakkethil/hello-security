import { prisma } from '../../../database/prisma';
import { assignmentService } from '../assignment.service';
import { assignmentRepository } from '../assignment.repository';
import { employeeRepository } from '../../employee/employee.repository';
import { siteRepository } from '../../site/site.repository';
import { shiftRepository } from '../../shift/shift.repository';
import { patrolRouteRepository } from '../../patrol-route/patrol-route.repository';
import { mandatoryPatrolService } from '../../mandatory-patrol/mandatory-patrol.service';
import { resolveEffectiveMandatoryConfigs } from '../../mandatory-patrol/mandatory-patrol.util';
import { summaryReportService } from '../../report/summary-report.service';
import { shiftService } from '../../shift/shift.service';

jest.mock('../../../database/prisma', () => {
  const mPrisma: any = {
    guardAssignment: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    mandatoryPatrolConfig: {
      findMany: jest.fn(),
      createMany: jest.fn(),
      deleteMany: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
    },
    mandatoryPatrolInstance: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    shift: {
      findUnique: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    client: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    employee: {
      count: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
    patrolSession: {
      findMany: jest.fn(),
    },
    incident: {
      findMany: jest.fn(),
    },
    attendance: {
      findMany: jest.fn(),
    },
    managerClientMembership: {
      findMany: jest.fn(),
    },
    $transaction: jest.fn(async (cb) => cb(mPrisma)),
  };
  return { prisma: mPrisma };
});

jest.mock('../../notification/notification.service', () => ({
  notificationService: {
    createNotification: jest.fn(),
  },
}));

describe('Employee-Specific Mandatory Patrol Selection — Comprehensive Suite', () => {
  const clientId = 'client-kaizen-rt11';
  const otherClientId = 'client-other-tenant';
  const siteId = 'site-rt11';
  const shiftId = 'shift-day-3patrols';
  const routeId = 'route-main';

  const shift3Patrols = {
    id: shiftId,
    clientId,
    name: 'Day Shift (3 Patrols)',
    startTime: '08:00',
    endTime: '20:00',
    isActive: true,
    mandatoryPatrolConfigs: [
      { id: 'mpc-1100', shiftId, sequence: 1, requiredTime: '11:00', windowBefore: 15, windowAfter: 15 },
      { id: 'mpc-1400', shiftId, sequence: 2, requiredTime: '14:00', windowBefore: 15, windowAfter: 15 },
      { id: 'mpc-1800', shiftId, sequence: 3, requiredTime: '18:00', windowBefore: 15, windowAfter: 15 },
    ],
  };

  const mockSite = {
    id: siteId,
    clientId,
    name: 'RT 11 - Cleopatra Tower',
    isActive: true,
    timeZone: 'Asia/Dubai',
  };

  const mockRoute = {
    id: routeId,
    clientId,
    siteId,
    name: 'Perimeter Route',
    isActive: true,
    routeGates: [{ gateId: 'g-1', gate: { id: 'g-1', isActive: true } }],
  };

  const employeesById: Record<string, any> = {
    'emp-a': { id: 'emp-a', clientId, firstName: 'Employee', lastName: 'A', status: 'ACTIVE', role: 'SECURITY', employeeNumber: 'E001' },
    'emp-b': { id: 'emp-b', clientId, firstName: 'Employee', lastName: 'B', status: 'ACTIVE', role: 'SECURITY', employeeNumber: 'E002' },
    'emp-c': { id: 'emp-c', clientId, firstName: 'Employee', lastName: 'C', status: 'ACTIVE', role: 'SECURITY', employeeNumber: 'E003' },
    'emp-other': { id: 'emp-other', clientId: otherClientId, firstName: 'Other', lastName: 'Guard', status: 'ACTIVE', role: 'SECURITY', employeeNumber: 'E999' },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(siteRepository, 'findById').mockResolvedValue(mockSite as any);
    jest.spyOn(shiftRepository, 'findById').mockResolvedValue(shift3Patrols as any);
    jest.spyOn(patrolRouteRepository, 'findById').mockResolvedValue(mockRoute as any);
    jest.spyOn(employeeRepository, 'findById').mockImplementation(async (id: string) => employeesById[id] || null);
    jest.spyOn(assignmentRepository, 'findEmployeeActiveAssignmentForRoute').mockResolvedValue(null);
  });

  it('Scenarios 5, 6, 12: Assigns different combinations of mandatory patrol timings to Employees A, B, C on the same shift', async () => {
    const createSpy = jest.spyOn(assignmentRepository, 'create').mockImplementation(async (data: any) => {
      const selected = (data.mandatoryPatrolConfigIds || []).map((cid: string) => ({
        mandatoryPatrolConfigId: cid,
        mandatoryPatrolConfig: shift3Patrols.mandatoryPatrolConfigs.find((c) => c.id === cid),
      }));
      return {
        id: `asg-${data.employeeId}`,
        ...data,
        site: mockSite,
        shift: shift3Patrols,
        employee: employeesById[data.employeeId],
        patrolRoute: mockRoute,
        mandatoryPatrolSelections: selected,
        assignmentGates: [],
        patrolSessions: [],
      };
    });

    (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(null);

    const res = await assignmentService.create(clientId, {
      employeeIds: ['emp-a', 'emp-b', 'emp-c'],
      siteId,
      shiftId,
      assignmentType: 'ROUTE',
      patrolRouteIds: [routeId],
      employeeMandatoryPatrols: {
        'emp-a': ['mpc-1100', 'mpc-1800'],
        'emp-b': ['mpc-1400'],
        'emp-c': ['mpc-1100', 'mpc-1400'],
      },
      effectiveFrom: new Date('2026-12-07T00:00:00.000Z'),
    });

    expect(res.createdCount).toBe(3);
    expect(createSpy).toHaveBeenCalledTimes(3);

    expect(createSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        employeeId: 'emp-a',
        useCustomMandatoryPatrols: true,
        mandatoryPatrolConfigIds: ['mpc-1100', 'mpc-1800'],
      }),
    );
    expect(createSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        employeeId: 'emp-b',
        useCustomMandatoryPatrols: true,
        mandatoryPatrolConfigIds: ['mpc-1400'],
      }),
    );
    expect(createSpy).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        employeeId: 'emp-c',
        useCustomMandatoryPatrols: true,
        mandatoryPatrolConfigIds: ['mpc-1100', 'mpc-1400'],
      }),
    );

    expect(res.assignments[0].mandatoryPatrols.map((m: any) => m.id)).toEqual(['mpc-1100', 'mpc-1800']);
    expect(res.assignments[1].mandatoryPatrols.map((m: any) => m.id)).toEqual(['mpc-1400']);
    expect(res.assignments[2].mandatoryPatrols.map((m: any) => m.id)).toEqual(['mpc-1100', 'mpc-1400']);
  });

  it('Scenarios 10 & 20: Rejects schedule IDs from an unrelated shift and enforces tenant/employee isolation', async () => {
    // 1. Invalid schedule ID from another shift
    await expect(
      assignmentService.create(clientId, {
        employeeIds: ['emp-a'],
        siteId,
        shiftId,
        assignmentType: 'ROUTE',
        patrolRouteIds: [routeId],
        employeeMandatoryPatrols: {
          'emp-a': ['mpc-from-another-shift'],
        },
        effectiveFrom: new Date('2026-12-07T00:00:00.000Z'),
      }),
    ).rejects.toThrow(/do not belong to the selected shift/i);

    // 2. Explicit empty selection is now allowed (optional mandatory patrols per employee)
    const createSpy = jest.spyOn(assignmentRepository, 'create').mockImplementation(async (data: any) => ({
      id: `asg-${data.employeeId}-empty`,
      ...data,
      site: mockSite,
      shift: shift3Patrols,
      employee: employeesById[data.employeeId],
      patrolRoute: mockRoute,
      mandatoryPatrolSelections: [],
      assignmentGates: [],
      patrolSessions: [],
    }));
    (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(null);

    const emptyRes = await assignmentService.create(clientId, {
      employeeIds: ['emp-a'],
      siteId,
      shiftId,
      assignmentType: 'ROUTE',
      patrolRouteIds: [routeId],
      employeeMandatoryPatrols: {
        'emp-a': [],
      },
      effectiveFrom: new Date('2026-12-07T00:00:00.000Z'),
    });
    expect(emptyRes.createdCount).toBe(1);
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        employeeId: 'emp-a',
        useCustomMandatoryPatrols: true,
        mandatoryPatrolConfigIds: [],
      }),
    );
    expect(emptyRes.assignments[0].mandatoryPatrols).toEqual([]);

    // 3. Cross-tenant employee rejected
    await expect(
      assignmentService.create(clientId, {
        employeeIds: ['emp-other'],
        siteId,
        shiftId,
        assignmentType: 'ROUTE',
        patrolRouteIds: [routeId],
        employeeMandatoryPatrols: {
          'emp-other': ['mpc-1100'],
        },
        effectiveFrom: new Date('2026-12-07T00:00:00.000Z'),
      }),
    ).rejects.toThrow(/do not belong to your organization/i);

    // 4. Cross-tenant assignment access/update rejected
    jest.spyOn(assignmentRepository, 'findById').mockResolvedValue({
      id: 'asg-foreign',
      clientId: otherClientId,
      siteId: 'site-foreign',
      shiftId: 'shift-foreign',
    } as any);

    await expect(assignmentService.get('asg-foreign', clientId)).rejects.toThrow(/Access denied/i);
    await expect(
      assignmentService.update('asg-foreign', { mandatoryPatrolConfigIds: ['mpc-1100'] }, clientId),
    ).rejects.toThrow(/Access denied/i);
  });

  it('Scenario 11: Legacy assignment without explicit selection preserves all shift mandatory patrols', async () => {
    const legacyAssignment = {
      id: 'asg-legacy',
      clientId,
      employeeId: 'emp-a',
      siteId,
      shiftId,
      isActive: true,
      useCustomMandatoryPatrols: false,
      mandatoryPatrolSelections: [],
      shift: shift3Patrols,
      site: mockSite,
      employee: employeesById['emp-a'],
    };

    const resolved = resolveEffectiveMandatoryConfigs(legacyAssignment);
    expect(resolved.map((c) => c.id)).toEqual(['mpc-1100', 'mpc-1400', 'mpc-1800']);
  });

  it('Scenarios 8 & 13: Editing assignment updates mandatory patrols and clears stale selections when shift changes', async () => {
    const existingAssignment = {
      id: 'asg-edit-1',
      clientId,
      employeeId: 'emp-a',
      siteId,
      shiftId,
      isActive: true,
      useCustomMandatoryPatrols: true,
      mandatoryPatrolSelections: [
        { mandatoryPatrolConfigId: 'mpc-1100', mandatoryPatrolConfig: shift3Patrols.mandatoryPatrolConfigs[0] },
      ],
      shift: shift3Patrols,
      site: mockSite,
      employee: employeesById['emp-a'],
    };

    const newShift = {
      id: 'shift-night-2',
      clientId,
      name: 'Night Shift',
      startTime: '20:00',
      endTime: '08:00',
      isActive: true,
      mandatoryPatrolConfigs: [
        { id: 'mpc-2300', shiftId: 'shift-night-2', sequence: 1, requiredTime: '23:00', windowBefore: 15, windowAfter: 15 },
      ],
    };

    jest.spyOn(assignmentRepository, 'findById').mockResolvedValue(existingAssignment as any);
    const updateSpy = jest.spyOn(assignmentRepository, 'update').mockImplementation(async (_id, data: any) => ({
      ...existingAssignment,
      ...data,
    }));

    // 1. Editing schedules on same shift
    await assignmentService.update('asg-edit-1', {
      mandatoryPatrolConfigIds: ['mpc-1100', 'mpc-1800'],
    }, clientId);

    expect(updateSpy).toHaveBeenCalledWith(
      'asg-edit-1',
      expect.objectContaining({
        useCustomMandatoryPatrols: true,
        mandatoryPatrolConfigIds: ['mpc-1100', 'mpc-1800'],
      }),
    );

    // 2. Rejecting stale schedule ID from old shift when changing to newShift
    jest.spyOn(shiftRepository, 'findById').mockResolvedValue(newShift as any);
    await expect(
      assignmentService.update(
        'asg-edit-1',
        {
          shiftId: 'shift-night-2',
          mandatoryPatrolConfigIds: ['mpc-1100'], // belongs to old shift!
        },
        clientId,
      ),
    ).rejects.toThrow(/do not belong to the selected shift/i);

    // 3. Changing shift without explicit selections clears stale selections safely
    await assignmentService.update('asg-edit-1', { shiftId: 'shift-night-2' }, clientId);
    expect(updateSpy).toHaveBeenLastCalledWith(
      'asg-edit-1',
      expect.objectContaining({
        shiftId: 'shift-night-2',
        useCustomMandatoryPatrols: false,
        clearMandatoryPatrolSelections: true,
      }),
    );
  });

  it('Scenarios 15, 17, 18 & Shift Edit Isolation: Mobile API & sync create/complete ONLY employee-specific schedules and preserve stable IDs across shift edits', async () => {
    // 1. Mobile schedule for Employee B (only 14:00 selected out of 11:00, 14:00, 18:00)
    const empBAssignment = {
      id: 'asg-b',
      clientId,
      employeeId: 'emp-b',
      siteId,
      shiftId,
      isActive: true,
      useCustomMandatoryPatrols: true,
      mandatoryPatrolSelections: [
        { mandatoryPatrolConfigId: 'mpc-1400', mandatoryPatrolConfig: shift3Patrols.mandatoryPatrolConfigs[1] },
      ],
      shift: shift3Patrols,
      site: mockSite,
      patrolRoute: mockRoute,
    };

    (prisma.guardAssignment.findFirst as jest.Mock).mockResolvedValue(empBAssignment);
    (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(empBAssignment);
    (prisma.mandatoryPatrolInstance.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.mandatoryPatrolInstance.upsert as jest.Mock).mockImplementation((args) => Promise.resolve({ id: 'inst-b-1400', ...args.create }));
    (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'inst-b-1400',
        sequence: 2,
        configId: 'mpc-1400',
        scheduledAt: new Date('2026-12-07T10:00:00.000Z'), // 14:00 Dubai
        windowStart: new Date('2026-12-07T09:45:00.000Z'),
        windowEnd: new Date('2026-12-07T10:15:00.000Z'),
        status: 'DUE',
        completedAt: null,
        patrolSessionId: null,
      },
    ]);

    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-07T10:02:00.000Z')); // 14:02 Dubai
    const scheduleB = await mandatoryPatrolService.getEmployeeMandatorySchedule('emp-b');
    jest.useRealTimers();

    expect(scheduleB.mandatoryPatrols).toHaveLength(1);
    expect(scheduleB.mandatoryPatrols[0].configId).toBe('mpc-1400');

    // 2. Offline completion synced AFTER window expired still completes ONLY the matching schedule ID
    const candidate1100 = {
      id: 'inst-a-1100',
      sequence: 1,
      configId: 'mpc-1100',
      status: 'MISSED', // cron marked MISSED while offline
      patrolSessionId: null,
      scheduledAt: new Date('2026-12-07T07:00:00.000Z'),
      windowStart: new Date('2026-12-07T06:45:00.000Z'),
      windowEnd: new Date('2026-12-07T07:15:00.000Z'),
      employeeId: 'emp-a',
      clientId,
      assignmentId: 'asg-a',
      employee: employeesById['emp-a'],
      assignment: { siteId, shiftId, site: mockSite, shift: shift3Patrols },
    };
    const candidate1800 = {
      id: 'inst-a-1800',
      sequence: 3,
      configId: 'mpc-1800',
      status: 'UPCOMING',
      patrolSessionId: null,
      scheduledAt: new Date('2026-12-07T14:00:00.000Z'),
      windowStart: new Date('2026-12-07T13:45:00.000Z'),
      windowEnd: new Date('2026-12-07T14:15:00.000Z'),
      employeeId: 'emp-a',
      clientId,
      assignmentId: 'asg-a',
      employee: employeesById['emp-a'],
      assignment: { siteId, shiftId, site: mockSite, shift: shift3Patrols },
    };

    (prisma.mandatoryPatrolInstance.findMany as jest.Mock)
      .mockResolvedValueOnce([]) // idempotency check
      .mockResolvedValueOnce([]) // sync findMany
      .mockResolvedValueOnce([]) // cleanup findMany
      .mockResolvedValueOnce([candidate1100, candidate1800]); // handlePatrolCompleted candidates
    (prisma.mandatoryPatrolInstance.update as jest.Mock).mockResolvedValue({ ...candidate1100, status: 'COMPLETED' });

    const offlineCompleted = await mandatoryPatrolService.handlePatrolCompleted(
      {
        id: 'session-offline-1',
        assignmentId: 'asg-a',
        endedAt: new Date('2026-12-07T07:08:00.000Z'), // 11:08 AM Dubai (inside 11:00 window!)
        mandatoryPatrolConfigId: 'mpc-1100',
      },
      { mandatoryPatrolConfigId: 'mpc-1100' },
    );

    expect(offlineCompleted).toBe(true);
    expect(prisma.mandatoryPatrolInstance.update).toHaveBeenCalledTimes(1);
    expect(prisma.mandatoryPatrolInstance.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'inst-a-1100' },
        data: expect.objectContaining({ status: 'COMPLETED', patrolSessionId: 'session-offline-1' }),
      }),
    );

    // 3. Shift editing preserves existing MandatoryPatrolConfig IDs in place
    (prisma.mandatoryPatrolConfig.findMany as jest.Mock).mockResolvedValue(shift3Patrols.mandatoryPatrolConfigs);
    (prisma.mandatoryPatrolConfig.update as jest.Mock).mockResolvedValue({});
    (prisma.mandatoryPatrolConfig.createMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.mandatoryPatrolConfig.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
    (prisma.shift.update as jest.Mock).mockResolvedValue(shift3Patrols);
    (prisma.shift.findUnique as jest.Mock).mockResolvedValue(shift3Patrols);
    (prisma.guardAssignment.findMany as jest.Mock).mockResolvedValue([]);

    await shiftService.update(shiftId, {
      mandatoryPatrols: [
        { id: 'mpc-1100', requiredTime: '11:00', windowBefore: 15, windowAfter: 15 },
        { id: 'mpc-1400', requiredTime: '14:30', windowBefore: 20, windowAfter: 20 },
        { id: 'mpc-1800', requiredTime: '18:00', windowBefore: 15, windowAfter: 15 },
        { requiredTime: '19:30', windowBefore: 15, windowAfter: 15 }, // newly added 4th schedule
      ],
    });

    // Existing IDs mpc-1100, mpc-1400, mpc-1800 were updated in place rather than deleted!
    expect(prisma.mandatoryPatrolConfig.deleteMany).not.toHaveBeenCalled();
    expect(prisma.mandatoryPatrolConfig.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'mpc-1400' },
        data: expect.objectContaining({ requiredTime: '14:30', windowBefore: 20, windowAfter: 20 }),
      }),
    );
    expect(prisma.mandatoryPatrolConfig.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          shiftId,
          sequence: 4,
          requiredTime: '19:30',
        }),
      ],
    });
  });

  it('Scenario 19: Employee-specific reporting uses effective employee scheduled counts (A=2, B=1, C=2) instead of shift total (3)', async () => {
    (prisma.managerClientMembership.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.client.findFirst as jest.Mock).mockResolvedValue({ companyName: 'Kaizen Security', clientCode: 'KZ', clientLogoUrl: null });
    (prisma.employee.count as jest.Mock).mockResolvedValue(3);
    (prisma.shift.count as jest.Mock).mockResolvedValue(1);
    (prisma.patrolSession.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.incident.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.attendance.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.guardAssignment.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.employee.findMany as jest.Mock).mockResolvedValue([
      { ...employeesById['emp-a'], assignments: [{ site: mockSite, shift: shift3Patrols }] },
      { ...employeesById['emp-b'], assignments: [{ site: mockSite, shift: shift3Patrols }] },
      { ...employeesById['emp-c'], assignments: [{ site: mockSite, shift: shift3Patrols }] },
    ]);

    // 5 employee-specific instances total for a 3-patrol shift:
    // Employee A (2): 1 completed, 1 missed
    // Employee B (1): 1 completed -> 100%!
    // Employee C (2): 2 completed -> 100%!
    (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'i1', employeeId: 'emp-a', sequence: 1, status: 'COMPLETED',
        scheduledAt: new Date('2026-12-07T07:00:00Z'), windowStart: new Date('2026-12-07T06:45:00Z'), windowEnd: new Date('2026-12-07T07:15:00Z'),
        completedAt: new Date('2026-12-07T07:05:00Z'), patrolSessionId: 'ps-1',
        employee: employeesById['emp-a'], shift: shift3Patrols, assignment: { siteId, site: mockSite, shift: shift3Patrols },
      },
      {
        id: 'i2', employeeId: 'emp-a', sequence: 3, status: 'MISSED',
        scheduledAt: new Date('2026-12-07T14:00:00Z'), windowStart: new Date('2026-12-07T13:45:00Z'), windowEnd: new Date('2026-12-07T14:15:00Z'),
        completedAt: null, patrolSessionId: null,
        employee: employeesById['emp-a'], shift: shift3Patrols, assignment: { siteId, site: mockSite, shift: shift3Patrols },
      },
      {
        id: 'i3', employeeId: 'emp-b', sequence: 2, status: 'COMPLETED',
        scheduledAt: new Date('2026-12-07T10:00:00Z'), windowStart: new Date('2026-12-07T09:45:00Z'), windowEnd: new Date('2026-12-07T10:15:00Z'),
        completedAt: new Date('2026-12-07T10:05:00Z'), patrolSessionId: 'ps-2',
        employee: employeesById['emp-b'], shift: shift3Patrols, assignment: { siteId, site: mockSite, shift: shift3Patrols },
      },
      {
        id: 'i4', employeeId: 'emp-c', sequence: 1, status: 'COMPLETED',
        scheduledAt: new Date('2026-12-07T07:00:00Z'), windowStart: new Date('2026-12-07T06:45:00Z'), windowEnd: new Date('2026-12-07T07:15:00Z'),
        completedAt: new Date('2026-12-07T07:03:00Z'), patrolSessionId: 'ps-3',
        employee: employeesById['emp-c'], shift: shift3Patrols, assignment: { siteId, site: mockSite, shift: shift3Patrols },
      },
      {
        id: 'i5', employeeId: 'emp-c', sequence: 2, status: 'COMPLETED',
        scheduledAt: new Date('2026-12-07T10:00:00Z'), windowStart: new Date('2026-12-07T09:45:00Z'), windowEnd: new Date('2026-12-07T10:15:00Z'),
        completedAt: new Date('2026-12-07T10:08:00Z'), patrolSessionId: 'ps-4',
        employee: employeesById['emp-c'], shift: shift3Patrols, assignment: { siteId, site: mockSite, shift: shift3Patrols },
      },
    ]);

    const report = await summaryReportService.generateReportDataset({
      periodType: 'DAILY',
      date: '2026-12-07',
      clientId,
      user: { id: 'user-admin', role: 'CLIENT_ADMIN', clientId },
    });

    // Overall summary: 5 scheduled (NOT 9!), 4 completed, 1 missed -> 80%
    expect(report.summary.mandatoryScheduled).toBe(5);
    expect(report.summary.mandatoryCompleted).toBe(4);
    expect(report.summary.mandatoryMissed).toBe(1);
    expect(report.summary.mandatoryCompliancePct).toBe(80);

    // Site summary: aggregates employee-specific values
    expect(report.siteSummary[0].mandatoryScheduled).toBe(5);
    expect(report.siteSummary[0].mandatoryCompleted).toBe(4);
    expect(report.siteSummary[0].mandatoryMissed).toBe(1);
    expect(report.siteSummary[0].mandatoryCompliancePct).toBe(80);

    // Employee-specific summary
    const empA = report.employeeSummary.find((e) => e.employeeId === 'emp-a')!;
    const empB = report.employeeSummary.find((e) => e.employeeId === 'emp-b')!;
    const empC = report.employeeSummary.find((e) => e.employeeId === 'emp-c')!;

    expect(empA.mandatoryScheduled).toBe(2);
    expect(empA.mandatoryCompleted).toBe(1);
    expect(empA.mandatoryMissed).toBe(1);
    expect(empA.mandatoryCompliancePct).toBe(50);

    expect(empB.mandatoryScheduled).toBe(1);
    expect(empB.mandatoryCompleted).toBe(1);
    expect(empB.mandatoryMissed).toBe(0);
    expect(empB.mandatoryCompliancePct).toBe(100);

    expect(empC.mandatoryScheduled).toBe(2);
    expect(empC.mandatoryCompleted).toBe(2);
    expect(empC.mandatoryMissed).toBe(0);
    expect(empC.mandatoryCompliancePct).toBe(100);
  });
});
