import {
  calculateMandatoryPatrolMetrics,
  calculateMandatoryWindow,
  getEffectiveShiftDate,
} from '../mandatory-patrol.util';
import { summaryReportService } from '../../report/summary-report.service';
import { centralManagerService } from '../../central-manager/central-manager.service';
import { prisma } from '../../../database/prisma';

jest.mock('../../../database/prisma', () => ({
  prisma: {
    client: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
    employee: {
      findFirst: jest.fn(),
      count: jest.fn(),
      groupBy: jest.fn(),
    },
    guardAssignment: {
      findMany: jest.fn(),
    },
    site: {
      count: jest.fn(),
    },
    incident: {
      count: jest.fn(),
      findMany: jest.fn(),
    },
    snag: {
      count: jest.fn(),
      findMany: jest.fn(),
      groupBy: jest.fn(),
    },
    gate: {
      count: jest.fn(),
    },
    patrolSession: {
      count: jest.fn(),
      findMany: jest.fn(),
    },
    mandatoryPatrolInstance: {
      findMany: jest.fn(),
    },
    managerClientMembership: {
      findMany: jest.fn(),
    },
  },
}));

describe('Mandatory Patrol Completed & Missed KPI Aggregation — Scenarios A-I', () => {
  const baseNow = new Date('2026-11-26T12:00:00.000Z');

  describe('Core Aggregation Logic — calculateMandatoryPatrolMetrics', () => {
    it('Scenario A — Completed mandatory patrols: marks as completed if status=COMPLETED or patrolSessionId exists', () => {
      const instances = [
        {
          status: 'COMPLETED',
          windowEnd: new Date('2026-11-26T10:00:00.000Z'),
          patrolSessionId: 'session-1',
        },
        {
          status: 'UPCOMING',
          windowEnd: new Date('2026-11-26T14:00:00.000Z'),
          patrolSessionId: 'session-2', // Even if status was UPCOMING, session link counts as completed
        },
      ];

      const metrics = calculateMandatoryPatrolMetrics(instances, baseNow);
      expect(metrics.totalScheduled).toBe(2);
      expect(metrics.completed).toBe(2);
      expect(metrics.missed).toBe(0);
      expect(metrics.totalDue).toBe(2);
      expect(metrics.completedPercentage).toBe(100);
      expect(metrics.missedPercentage).toBe(0);
    });

    it('Scenario B — Missed mandatory patrols: marks as missed if window has elapsed without completion', () => {
      const instances = [
        {
          status: 'MISSED',
          windowEnd: new Date('2026-11-26T09:00:00.000Z'),
          patrolSessionId: null,
        },
        {
          status: 'DUE', // status not yet updated by worker, but windowEnd has elapsed
          windowEnd: new Date('2026-11-26T11:00:00.000Z'), // Past baseNow (12:00)
          patrolSessionId: null,
        },
      ];

      const metrics = calculateMandatoryPatrolMetrics(instances, baseNow);
      expect(metrics.totalScheduled).toBe(2);
      expect(metrics.completed).toBe(0);
      expect(metrics.missed).toBe(2);
      expect(metrics.totalDue).toBe(2);
      expect(metrics.completedPercentage).toBe(0);
      expect(metrics.missedPercentage).toBe(100);
    });

    it('Scenario C — Upcoming mandatory patrols: future occurrences must NOT be counted as missed', () => {
      const instances = [
        {
          status: 'UPCOMING',
          windowEnd: new Date('2026-11-26T16:00:00.000Z'), // Future (16:00 > 12:00)
          patrolSessionId: null,
        },
        {
          status: 'UPCOMING',
          windowEnd: new Date('2026-11-26T18:00:00.000Z'), // Future (18:00 > 12:00)
          patrolSessionId: null,
        },
      ];

      const metrics = calculateMandatoryPatrolMetrics(instances, baseNow);
      expect(metrics.totalScheduled).toBe(2);
      expect(metrics.completed).toBe(0);
      expect(metrics.missed).toBe(0);
      expect(metrics.upcoming).toBe(2);
      expect(metrics.due).toBe(0);
      // Denominator should be 0 because neither is due yet
      expect(metrics.totalDue).toBe(0);
      expect(metrics.completedPercentage).toBe(0);
      expect(metrics.missedPercentage).toBe(0);
    });

    it('Scenario D — Active mandatory patrol: open window must NOT be prematurely marked missed or completed', () => {
      const instances = [
        {
          status: 'DUE',
          windowEnd: new Date('2026-11-26T12:30:00.000Z'), // Currently active (12:30 > 12:00)
          patrolSessionId: null,
        },
      ];

      const metrics = calculateMandatoryPatrolMetrics(instances, baseNow);
      expect(metrics.totalScheduled).toBe(1);
      expect(metrics.completed).toBe(0);
      expect(metrics.missed).toBe(0);
      expect(metrics.due).toBe(1);
      expect(metrics.totalDue).toBe(0);
      expect(metrics.completedPercentage).toBe(0);
      expect(metrics.missedPercentage).toBe(0);
    });

    it('Scenario E — Mixed occurrences: completed, missed, and active/upcoming share consistent totalDue denominator', () => {
      const instances = [
        // 2 Completed
        { status: 'COMPLETED', windowEnd: new Date('2026-11-26T08:00:00.000Z'), patrolSessionId: 's1' },
        { status: 'COMPLETED', windowEnd: new Date('2026-11-26T10:00:00.000Z'), patrolSessionId: 's2' },
        // 1 Missed (explicit status)
        { status: 'MISSED', windowEnd: new Date('2026-11-26T09:00:00.000Z'), patrolSessionId: null },
        // 1 Missed (window expired at 11:30)
        { status: 'DUE', windowEnd: new Date('2026-11-26T11:30:00.000Z'), patrolSessionId: null },
        // 1 Active window (ends 12:45)
        { status: 'DUE', windowEnd: new Date('2026-11-26T12:45:00.000Z'), patrolSessionId: null },
        // 1 Upcoming (ends 18:00)
        { status: 'UPCOMING', windowEnd: new Date('2026-11-26T18:00:00.000Z'), patrolSessionId: null },
      ];

      const metrics = calculateMandatoryPatrolMetrics(instances, baseNow);
      expect(metrics.totalScheduled).toBe(6);
      expect(metrics.completed).toBe(2);
      expect(metrics.missed).toBe(2);
      expect(metrics.due).toBe(1);
      expect(metrics.upcoming).toBe(1);
      // totalDue = completed (2) + missed (2) = 4
      expect(metrics.totalDue).toBe(4);
      // Completed % = 2 / 4 * 100 = 50%
      expect(metrics.completedPercentage).toBe(50);
      // Missed % = 2 / 4 * 100 = 50%
      expect(metrics.missedPercentage).toBe(50);
      // Completed % + Missed % = 100%
      expect(metrics.completedPercentage + metrics.missedPercentage).toBe(100);
    });

    it('Zero division safety: totalDue === 0 yields 0% without NaN or Infinity', () => {
      const instances: any[] = [];
      const metrics = calculateMandatoryPatrolMetrics(instances, baseNow);
      expect(metrics.totalDue).toBe(0);
      expect(metrics.completedPercentage).toBe(0);
      expect(metrics.missedPercentage).toBe(0);
    });
  });

  describe('Scenario H — Timezone and Overnight Shift Calculations', () => {
    it('calculates overnight shift dates and mandatory patrol windows across midnight', () => {
      // Overnight shift 19:00 to 07:00 next day
      const shiftStart = '19:00';
      const shiftEnd = '07:00';
      const refTimeAt2AM = new Date('2026-11-27T02:00:00.000Z'); // 6 AM GST (same overnight shift starting 26 Nov)

      const effectiveDate = getEffectiveShiftDate(shiftStart, shiftEnd, refTimeAt2AM, 'Asia/Dubai');
      expect(effectiveDate.toISOString().startsWith('2026-11-26')).toBe(true);

      // Window for patrol at 23:00 (11 PM) on 2026-11-26
      const window1 = calculateMandatoryWindow(
        shiftStart,
        shiftEnd,
        '2026-11-26',
        '23',
        15,
        15,
        'Asia/Dubai',
      );
      expect(window1).toBeTruthy();
      expect(window1!.scheduledAt).toBeInstanceOf(Date);
      expect(window1!.windowStart.getTime()).toBeLessThan(window1!.windowEnd.getTime());
    });
  });

  describe('Scenario F & I — Service Integration & Regression Preservation', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      (prisma.managerClientMembership.findMany as jest.Mock).mockResolvedValue([
        { clientId: 'client-1', isActive: true },
      ]);
    });

    it('summaryReportService.getEmployeeCompletedPatrols includes mandatory patrol metrics in summary and mandatoryPatrols object', async () => {
      (prisma.client.findUnique as jest.Mock).mockResolvedValue({
        id: 'client-1',
        companyName: 'Marina 101',
        clientCode: 'M101',
        clientLogoUrl: null,
      });

      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.guardAssignment.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.patrolSession.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'ps-1',
          patrolCode: 'PATROL-001',
          startedAt: new Date('2026-11-26T08:00:00.000Z'),
          endedAt: new Date('2026-11-26T09:00:00.000Z'),
          totalDuration: 3600,
          status: 'COMPLETED',
          checkpoints: [
            { id: 'cp-1', gateId: 'g-1', status: 'VERIFIED', scannedAt: new Date('2026-11-26T08:15:00.000Z') },
            { id: 'cp-2', gateId: 'g-2', status: 'VERIFIED', scannedAt: new Date('2026-11-26T08:30:00.000Z') },
          ],
          assignment: {
            site: { name: 'Marina Tower 1' },
            shift: { name: 'Day Shift' },
            patrolRoute: { routeGates: [{ gateId: 'g-1', gate: { id: 'g-1', isActive: true } }, { gateId: 'g-2', gate: { id: 'g-2', isActive: true } }] },
            assignmentGates: [],
            employee: { id: 'emp-1', firstName: 'John', lastName: 'Doe', role: 'SECURITY', employeeNumber: 'EMP-1', emiratesId: null },
          },
        },
      ]);

      (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'mpi-1',
          sequence: 1,
          status: 'COMPLETED',
          patrolSessionId: 'ps-1',
          scheduledAt: new Date('2026-11-26T08:30:00.000Z'),
          windowStart: new Date('2026-11-26T08:15:00.000Z'),
          windowEnd: new Date('2026-11-26T08:45:00.000Z'),
          completedAt: new Date('2026-11-26T08:35:00.000Z'),
          employee: { firstName: 'John', lastName: 'Doe', role: 'SECURITY', designation: null },
          shift: { name: 'Day Shift' },
          assignment: { site: { name: 'Marina Tower 1' }, shift: { name: 'Day Shift' } },
        },
        {
          id: 'mpi-2',
          sequence: 2,
          status: 'MISSED',
          patrolSessionId: null,
          scheduledAt: new Date('2026-11-26T10:00:00.000Z'),
          windowStart: new Date('2026-11-26T09:45:00.000Z'),
          windowEnd: new Date('2026-11-26T10:15:00.000Z'),
          completedAt: null,
          employee: { firstName: 'John', lastName: 'Doe', role: 'SECURITY', designation: null },
          shift: { name: 'Day Shift' },
          assignment: { site: { name: 'Marina Tower 1' }, shift: { name: 'Day Shift' } },
        },
      ]);

      const result = await summaryReportService.getEmployeeCompletedPatrols({
        periodType: 'DAILY',
        date: '2026-11-26',
        clientId: 'client-1',
        user: { id: 'cm-1', role: 'CENTRAL_MANAGER', clientId: null, tenantId: null },
      });

      // Verify the 8 existing KPI metrics are preserved
      expect(result.summary.totalPatrolSessions).toBe(1);
      expect(result.summary.completedPatrolSessions).toBe(1);
      expect(result.summary.incompletePatrolSessions).toBe(0);
      expect(result.summary.totalPatrolDurationSeconds).toBe(3600);
      expect(result.summary.totalCheckpoints).toBe(2);
      expect(result.summary.totalCheckpointsScanned).toBe(2);
      expect(result.summary.totalCheckpointsMissed).toBe(0);
      expect(result.summary.averageCompliancePct).toBe(100);

      // Verify the new mandatory patrol KPIs are accurately populated
      expect(result.summary.mandatoryScheduled).toBe(2);
      expect(result.summary.mandatoryCompleted).toBe(1);
      expect(result.summary.mandatoryMissed).toBe(1);
      expect(result.summary.mandatoryTotalDue).toBe(2);
      expect(result.summary.mandatoryCompletedPercentage).toBe(50);
      expect(result.summary.mandatoryMissedPercentage).toBe(50);
      expect(result.summary.mandatoryCompliancePct).toBe(50);

      // Verify future drill-down rows
      expect(result.mandatoryPatrols).toBeDefined();
      expect(result.mandatoryPatrols.rows.length).toBe(2);
      expect(result.mandatoryPatrols.rows[0].sequence).toBe(1);
    });

    it('centralManagerService.getDashboard includes mandatory patrol metrics across all authorized projects and selected client', async () => {
      (prisma.client.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'client-1',
          companyName: 'Marina 101',
          clientCode: 'M101',
          clientLogoUrl: null,
          dashboardImageUrl: null,
          address: 'Dubai Marina',
          authorizedPerson: 'Manager',
          email: 'admin@m101.com',
          phone: '+971500000000',
        },
      ]);

      (prisma.site.count as jest.Mock).mockResolvedValue(1);
      (prisma.employee.count as jest.Mock).mockResolvedValue(10);
      (prisma.patrolSession.count as jest.Mock).mockResolvedValue(5);
      (prisma.incident.count as jest.Mock).mockResolvedValue(0);
      (prisma.snag.count as jest.Mock).mockResolvedValue(0);
      (prisma.gate.count as jest.Mock).mockResolvedValue(20);
      (prisma.patrolSession.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.snag.groupBy as jest.Mock).mockResolvedValue([]);
      (prisma.employee.groupBy as jest.Mock).mockResolvedValue([]);
      (prisma.snag.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.incident.findMany as jest.Mock).mockResolvedValue([]);

      // Mock mandatory instances
      (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'mpi-c1',
          clientId: 'client-1',
          status: 'COMPLETED',
          windowEnd: new Date('2026-11-26T08:00:00.000Z'),
          patrolSessionId: 'ps-c1',
        },
        {
          id: 'mpi-c2',
          clientId: 'client-1',
          status: 'MISSED',
          windowEnd: new Date('2026-11-26T10:00:00.000Z'),
          patrolSessionId: null,
        },
      ]);

      const dashboard = await centralManagerService.getDashboard(
        { id: 'cm-1', role: 'CENTRAL_MANAGER' },
        { clientId: 'client-1' },
      );

      // Verify global mandatory metrics
      expect(dashboard.global.mandatoryCompleted).toBe(1);
      expect(dashboard.global.mandatoryMissed).toBe(1);
      expect(dashboard.global.mandatoryTotalDue).toBe(2);
      expect(dashboard.global.mandatoryCompletedPercentage).toBe(50);
      expect(dashboard.global.mandatoryMissedPercentage).toBe(50);
      expect(dashboard.global.mandatoryComplianceRate).toBe(50);

      // Verify selectedClient metrics
      expect(dashboard.selectedClient).toBeTruthy();
      expect(dashboard.selectedClient!.metrics.mandatoryCompleted).toBe(1);
      expect(dashboard.selectedClient!.metrics.mandatoryMissed).toBe(1);
      expect(dashboard.selectedClient!.metrics.mandatoryTotalDue).toBe(2);
      expect(dashboard.selectedClient!.metrics.mandatoryCompletedPercentage).toBe(50);
      expect(dashboard.selectedClient!.metrics.mandatoryMissedPercentage).toBe(50);
    });
  });
});
