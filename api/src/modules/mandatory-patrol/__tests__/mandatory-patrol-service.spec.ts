import { prisma } from '../../../database/prisma';
import { mandatoryPatrolService } from '../mandatory-patrol.service';

jest.mock('../../../database/prisma', () => ({
  prisma: {
    guardAssignment: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    mandatoryPatrolInstance: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
  },
}));

jest.mock('../../../modules/notification/notification.service', () => ({
  notificationService: {
    createNotification: jest.fn(),
  },
}));

describe('MandatoryPatrolService — End-to-End Schedule & Sync Verification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const mockAssignment = {
    id: 'asgn-rt11-day',
    clientId: 'client-kaizen-ct',
    employeeId: 'emp-jithin',
    isActive: true,
    site: {
      id: 'site-rt11',
      name: 'RT 11 - Cleopatra Tower',
      timeZone: 'Asia/Dubai',
    },
    shift: {
      id: 'shift-day-rt11',
      name: 'Security - Day',
      startTime: '08:00',
      endTime: '20:00',
      // Bare hours entered by client admin
      mandatoryPatrol1Time: '11',
      mandatoryPatrol1WindowBefore: 15,
      mandatoryPatrol1WindowAfter: 60,
      mandatoryPatrol2Time: '18',
      mandatoryPatrol2WindowBefore: 15,
      mandatoryPatrol2WindowAfter: 60,
    },
    patrolRoute: {
      id: 'route-rt11-perimeter',
      name: 'Cleopatra Full Perimeter',
    },
  };

  it('syncMandatoryPatrolInstancesForAssignment creates correct instances in Asia/Dubai for bare-hour shift', async () => {
    (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(mockAssignment);
    (prisma.mandatoryPatrolInstance.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.mandatoryPatrolInstance.upsert as jest.Mock).mockImplementation((args) => Promise.resolve(args.create));

    const shiftDate = new Date('2026-11-16T00:00:00.000Z');
    const instances = await mandatoryPatrolService.syncMandatoryPatrolInstancesForAssignment(
      'asgn-rt11-day',
      shiftDate,
    );

    expect(instances).toHaveLength(2);

    // Patrol 1: 11:00 AM Dubai (07:00 UTC), Window: 10:45 AM - 12:00 PM (06:45 - 08:00 UTC)
    const p1 = instances[0];
    expect(p1.sequence).toBe(1);
    expect(p1.scheduledAt.toISOString()).toBe('2026-11-16T07:00:00.000Z');
    expect(p1.windowStart.toISOString()).toBe('2026-11-16T06:45:00.000Z');
    expect(p1.windowEnd.toISOString()).toBe('2026-11-16T08:00:00.000Z');

    // Patrol 2: 6:00 PM Dubai (14:00 UTC), Window: 5:45 PM - 7:00 PM (13:45 - 15:00 UTC)
    const p2 = instances[1];
    expect(p2.sequence).toBe(2);
    expect(p2.scheduledAt.toISOString()).toBe('2026-11-16T14:00:00.000Z');
    expect(p2.windowStart.toISOString()).toBe('2026-11-16T13:45:00.000Z');
    expect(p2.windowEnd.toISOString()).toBe('2026-11-16T15:00:00.000Z');
  });

  it('getEmployeeMandatorySchedule returns accurate schedule and statuses at 4:05 PM Dubai time', async () => {
    (prisma.guardAssignment.findFirst as jest.Mock).mockResolvedValue(mockAssignment);
    (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(mockAssignment);
    (prisma.mandatoryPatrolInstance.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.mandatoryPatrolInstance.upsert as jest.Mock).mockImplementation((args) => Promise.resolve(args.create));

    // Instances in database
    const dbInstances = [
      {
        id: 'inst-1',
        sequence: 1,
        scheduledAt: new Date('2026-11-16T07:00:00.000Z'), // 11:00 AM Dubai
        windowStart: new Date('2026-11-16T06:45:00.000Z'), // 10:45 AM Dubai
        windowEnd: new Date('2026-11-16T08:00:00.000Z'),   // 12:00 PM Dubai
        status: 'UPCOMING',
        completedAt: null,
        patrolSessionId: null,
      },
      {
        id: 'inst-2',
        sequence: 2,
        scheduledAt: new Date('2026-11-16T14:00:00.000Z'), // 6:00 PM Dubai
        windowStart: new Date('2026-11-16T13:45:00.000Z'), // 5:45 PM Dubai
        windowEnd: new Date('2026-11-16T15:00:00.000Z'),   // 7:00 PM Dubai
        status: 'UPCOMING',
        completedAt: null,
        patrolSessionId: null,
      },
    ];
    (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue(dbInstances);

    // Mock Date.now / system clock to 4:05 PM Dubai time (12:05 UTC)
    const fixedNow = new Date('2026-11-16T12:05:00.000Z');
    jest.useFakeTimers();
    jest.setSystemTime(fixedNow);

    const schedule = await mandatoryPatrolService.getEmployeeMandatorySchedule('emp-jithin');

    expect(schedule.hasAssignment).toBe(true);
    expect(schedule.mandatoryPatrols).toHaveLength(2);

    const patrol1 = schedule.mandatoryPatrols[0];
    const patrol2 = schedule.mandatoryPatrols[1];

    // Patrol 1 window (ended at 08:00 UTC) has passed -> marked MISSED
    expect(patrol1.sequence).toBe(1);
    expect(patrol1.status).toBe('MISSED');
    expect(patrol1.scheduledAt.toISOString()).toBe('2026-11-16T07:00:00.000Z');

    // Patrol 2 window (starts at 13:45 UTC) has not yet started -> marked UPCOMING
    expect(patrol2.sequence).toBe(2);
    expect(patrol2.status).toBe('UPCOMING');
    expect(patrol2.scheduledAt.toISOString()).toBe('2026-11-16T14:00:00.000Z');

    jest.useRealTimers();
  });

  it('updates previously corrupted midnight records upon sync without losing data', async () => {
    (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(mockAssignment);

    // Existing corrupted instance in DB from old bug (scheduledAt was 00:00 Dubai)
    const oldCorruptedRecord = {
      id: 'inst-corrupted-1',
      sequence: 1,
      scheduledAt: new Date('2026-11-15T20:00:00.000Z'), // 12:00 AM Dubai
      windowStart: new Date('2026-11-15T19:45:00.000Z'), // 11:45 PM
      windowEnd: new Date('2026-11-15T21:00:00.000Z'),   // 1:00 AM
      status: 'MISSED',
    };
    (prisma.mandatoryPatrolInstance.findUnique as jest.Mock).mockResolvedValue(oldCorruptedRecord);

    const upsertCalls: any[] = [];
    (prisma.mandatoryPatrolInstance.upsert as jest.Mock).mockImplementation((args) => {
      upsertCalls.push(args);
      return Promise.resolve({ ...oldCorruptedRecord, ...args.update });
    });

    const shiftDate = new Date('2026-11-16T00:00:00.000Z');
    await mandatoryPatrolService.syncMandatoryPatrolInstancesForAssignment('asgn-rt11-day', shiftDate);

    // Verify upsert update was called for sequence 1 with the corrected 11:00 AM Dubai time
    expect(upsertCalls[0].update.scheduledAt.toISOString()).toBe('2026-11-16T07:00:00.000Z');
    expect(upsertCalls[0].update.windowStart.toISOString()).toBe('2026-11-16T06:45:00.000Z');
    expect(upsertCalls[0].update.windowEnd.toISOString()).toBe('2026-11-16T08:00:00.000Z');

    // Verify upsert update was called for sequence 2 with the corrected 6:00 PM Dubai time
    expect(upsertCalls[1].update.scheduledAt.toISOString()).toBe('2026-11-16T14:00:00.000Z');
    expect(upsertCalls[1].update.windowStart.toISOString()).toBe('2026-11-16T13:45:00.000Z');
    expect(upsertCalls[1].update.windowEnd.toISOString()).toBe('2026-11-16T15:00:00.000Z');
  });

  describe('Dynamic Mandatory Patrol Configurations (1, 2, 3, 4+ Patrols)', () => {
    it('Scenario A: Handles single (1) mandatory patrol correctly', async () => {
      const assignment1Patrol = {
        ...mockAssignment,
        id: 'asgn-1-patrol',
        shift: {
          id: 'shift-1-patrol',
          name: 'Day - 1 Patrol',
          startTime: '08:00',
          endTime: '20:00',
          mandatoryPatrolConfigs: [
            {
              id: 'mpc-1',
              sequence: 1,
              requiredTime: '11:00',
              windowBefore: 15,
              windowAfter: 60,
            },
          ],
        },
      };

      (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(assignment1Patrol);
      (prisma.mandatoryPatrolInstance.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.mandatoryPatrolInstance.upsert as jest.Mock).mockImplementation((args) => Promise.resolve(args.create));
      (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([]);

      const shiftDate = new Date('2026-11-16T00:00:00.000Z');
      const instances = await mandatoryPatrolService.syncMandatoryPatrolInstancesForAssignment(
        'asgn-1-patrol',
        shiftDate,
      );

      expect(instances).toHaveLength(1);
      expect(instances[0].sequence).toBe(1);
      expect(instances[0].configId).toBe('mpc-1');
      expect(instances[0].scheduledAt.toISOString()).toBe('2026-11-16T07:00:00.000Z'); // 11:00 AM Dubai (UTC+4)
    });

    it('Scenario C: Handles three (3) mandatory patrols independently', async () => {
      const assignment3Patrols = {
        ...mockAssignment,
        id: 'asgn-3-patrols',
        shift: {
          id: 'shift-3-patrols',
          name: 'Day - 3 Patrols',
          startTime: '08:00',
          endTime: '20:00',
          mandatoryPatrolConfigs: [
            { id: 'mpc-1', sequence: 1, requiredTime: '10:00', windowBefore: 15, windowAfter: 60 },
            { id: 'mpc-2', sequence: 2, requiredTime: '14:00', windowBefore: 15, windowAfter: 60 },
            { id: 'mpc-3', sequence: 3, requiredTime: '18:00', windowBefore: 15, windowAfter: 60 },
          ],
        },
      };

      (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(assignment3Patrols);
      (prisma.mandatoryPatrolInstance.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.mandatoryPatrolInstance.upsert as jest.Mock).mockImplementation((args) => Promise.resolve(args.create));
      (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([]);

      const shiftDate = new Date('2026-11-16T00:00:00.000Z');
      const instances = await mandatoryPatrolService.syncMandatoryPatrolInstancesForAssignment(
        'asgn-3-patrols',
        shiftDate,
      );

      expect(instances).toHaveLength(3);
      expect(instances[0].sequence).toBe(1);
      expect(instances[0].scheduledAt.toISOString()).toBe('2026-11-16T06:00:00.000Z'); // 10:00 AM Dubai
      expect(instances[1].sequence).toBe(2);
      expect(instances[1].scheduledAt.toISOString()).toBe('2026-11-16T10:00:00.000Z'); // 14:00 Dubai
      expect(instances[2].sequence).toBe(3);
      expect(instances[2].scheduledAt.toISOString()).toBe('2026-11-16T14:00:00.000Z'); // 18:00 Dubai
    });

    it('Scenario D: Handles four (4) mandatory patrols independently', async () => {
      const assignment4Patrols = {
        ...mockAssignment,
        id: 'asgn-4-patrols',
        shift: {
          id: 'shift-4-patrols',
          name: 'Day - 4 Patrols',
          startTime: '08:00',
          endTime: '20:00',
          mandatoryPatrolConfigs: [
            { id: 'mpc-1', sequence: 1, requiredTime: '09:00', windowBefore: 15, windowAfter: 30 },
            { id: 'mpc-2', sequence: 2, requiredTime: '12:00', windowBefore: 15, windowAfter: 30 },
            { id: 'mpc-3', sequence: 3, requiredTime: '15:00', windowBefore: 15, windowAfter: 30 },
            { id: 'mpc-4', sequence: 4, requiredTime: '18:00', windowBefore: 15, windowAfter: 30 },
          ],
        },
      };

      (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(assignment4Patrols);
      (prisma.mandatoryPatrolInstance.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.mandatoryPatrolInstance.upsert as jest.Mock).mockImplementation((args) => Promise.resolve(args.create));
      (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([]);

      const shiftDate = new Date('2026-11-16T00:00:00.000Z');
      const instances = await mandatoryPatrolService.syncMandatoryPatrolInstancesForAssignment(
        'asgn-4-patrols',
        shiftDate,
      );

      expect(instances).toHaveLength(4);
      expect(instances[0].sequence).toBe(1);
      expect(instances[1].sequence).toBe(2);
      expect(instances[2].sequence).toBe(3);
      expect(instances[3].sequence).toBe(4);
    });

    it('Scenario E: Handles overnight shift with 3 mandatory patrols crossing midnight', async () => {
      const assignmentNight = {
        ...mockAssignment,
        id: 'asgn-night',
        shift: {
          id: 'shift-night',
          name: 'Night Shift Multi',
          startTime: '22:00',
          endTime: '09:00',
          mandatoryPatrolConfigs: [
            { id: 'mpc-1', sequence: 1, requiredTime: '23:30', windowBefore: 15, windowAfter: 45 },
            { id: 'mpc-2', sequence: 2, requiredTime: '02:00', windowBefore: 15, windowAfter: 45 },
            { id: 'mpc-3', sequence: 3, requiredTime: '06:00', windowBefore: 15, windowAfter: 45 },
          ],
        },
      };

      (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(assignmentNight);
      (prisma.mandatoryPatrolInstance.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.mandatoryPatrolInstance.upsert as jest.Mock).mockImplementation((args) => Promise.resolve(args.create));
      (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([]);

      const shiftDate = new Date('2026-11-16T00:00:00.000Z');
      const instances = await mandatoryPatrolService.syncMandatoryPatrolInstancesForAssignment(
        'asgn-night',
        shiftDate,
      );

      expect(instances).toHaveLength(3);

      // Patrol 1: Nov 16 23:30 Dubai = Nov 16 19:30 UTC
      expect(instances[0].scheduledAt.toISOString()).toBe('2026-11-16T19:30:00.000Z');

      // Patrol 2: Nov 17 02:00 Dubai = Nov 16 22:00 UTC (advances day across midnight)
      expect(instances[1].scheduledAt.toISOString()).toBe('2026-11-16T22:00:00.000Z');

      // Patrol 3: Nov 17 06:00 Dubai = Nov 17 02:00 UTC
      expect(instances[2].scheduledAt.toISOString()).toBe('2026-11-17T02:00:00.000Z');
    });

    it('Scenario F: Cleans up obsolete future instances when shift is reduced from 3 to 1 patrol', async () => {
      const assignmentReduced = {
        ...mockAssignment,
        id: 'asgn-reduced',
        shift: {
          id: 'shift-reduced',
          name: 'Day - Reduced to 1',
          startTime: '08:00',
          endTime: '20:00',
          mandatoryPatrolConfigs: [
            { id: 'mpc-1', sequence: 1, requiredTime: '11:00', windowBefore: 15, windowAfter: 60 },
          ],
        },
      };

      (prisma.guardAssignment.findUnique as jest.Mock).mockResolvedValue(assignmentReduced);
      (prisma.mandatoryPatrolInstance.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.mandatoryPatrolInstance.upsert as jest.Mock).mockImplementation((args) => Promise.resolve(args.create));

      // Obsolete instances found for sequence 2 and 3
      const obsoleteMock = [
        { id: 'inst-obsolete-2', sequence: 2, status: 'UPCOMING' },
        { id: 'inst-obsolete-3', sequence: 3, status: 'DUE' },
      ];
      (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue(obsoleteMock);
      (prisma.mandatoryPatrolInstance.deleteMany as jest.Mock).mockResolvedValue({ count: 2 });

      const shiftDate = new Date('2026-11-16T00:00:00.000Z');
      const instances = await mandatoryPatrolService.syncMandatoryPatrolInstancesForAssignment(
        'asgn-reduced',
        shiftDate,
      );

      expect(instances).toHaveLength(1);
      expect(prisma.mandatoryPatrolInstance.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['inst-obsolete-2', 'inst-obsolete-3'] } },
      });
    });

    it('Scenario G: handlePatrolCompleted satisfies only ONE mandatory patrol per patrol completion', async () => {
      const now = new Date('2026-11-16T07:10:00.000Z'); // 11:10 AM Dubai (within Patrol 1 window: 10:45 - 12:00)
      const mockSession = {
        id: 'session-123',
        assignmentId: 'asgn-rt11-day',
        endedAt: now,
        clientId: 'client-kaizen-ct',
      };

      const candidates = [
        {
          id: 'inst-p1',
          sequence: 1,
          status: 'DUE',
          scheduledAt: new Date('2026-11-16T07:00:00.000Z'),
          windowStart: new Date('2026-11-16T06:45:00.000Z'),
          windowEnd: new Date('2026-11-16T08:00:00.000Z'),
          employeeId: 'emp-jithin',
          clientId: 'client-kaizen-ct',
          employee: { firstName: 'Jithin', lastName: '', role: 'SECURITY' },
          assignment: { siteId: 'site-rt11', shiftId: 'shift-day-rt11' },
        },
        {
          id: 'inst-p2',
          sequence: 2,
          status: 'UPCOMING',
          scheduledAt: new Date('2026-11-16T14:00:00.000Z'),
          windowStart: new Date('2026-11-16T13:45:00.000Z'),
          windowEnd: new Date('2026-11-16T15:00:00.000Z'),
          employeeId: 'emp-jithin',
          clientId: 'client-kaizen-ct',
          employee: { firstName: 'Jithin', lastName: '', role: 'SECURITY' },
          assignment: { siteId: 'site-rt11', shiftId: 'shift-day-rt11' },
        },
      ];

      (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue(candidates);
      (prisma.mandatoryPatrolInstance.update as jest.Mock).mockResolvedValue({ ...candidates[0], status: 'COMPLETED' });

      const satisfied = await mandatoryPatrolService.handlePatrolCompleted(mockSession);

      expect(satisfied).toBe(true);
      // Ensure only Patrol 1 was marked as COMPLETED
      expect(prisma.mandatoryPatrolInstance.update).toHaveBeenCalledTimes(1);
      expect(prisma.mandatoryPatrolInstance.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'inst-p1' },
          data: expect.objectContaining({ status: 'COMPLETED' }),
        }),
      );
    });
  });
});
