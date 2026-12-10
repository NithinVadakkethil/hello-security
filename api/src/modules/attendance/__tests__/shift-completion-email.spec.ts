import { NotificationStatus, UserRole } from '@prisma/client';
import { prisma } from '../../../database/prisma';
import { notificationQueueService } from '../../../common/queue/notification-queue.service';
import { clientNotificationRepository } from '../../client-notification/client-notification.repository';
import { emailProvider } from '../../../common/email/SmtpEmailProvider';
import { buildShiftCompletionEmailHtml } from '../../../common/email/templates/shift-completion.template';
import { attendanceService } from '../attendance.service';
import {
  DEFAULT_SHIFT_COMPLETION_EMAIL_DELAY_MS,
  resolveShiftCompletionDelayMs,
  resolveShiftWindowBoundsForAttendance,
  shiftCompletionEmailService,
} from '../shift-completion-email.service';

jest.mock('../../../database/prisma', () => ({
  prisma: {
    client: { findUnique: jest.fn(), findMany: jest.fn() },
    employee: { findUnique: jest.fn(), findMany: jest.fn() },
    guardAssignment: { findUnique: jest.fn(), findMany: jest.fn() },
    attendance: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    mandatoryPatrolInstance: { findMany: jest.fn() },
    patrolSession: { findMany: jest.fn() },
    shiftCompletionEmailJob: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}));

jest.mock('../../../common/queue/notification-queue.service', () => ({
  notificationQueueService: {
    enqueueCompletedPatrol: jest.fn(),
    enqueueShiftCompletionReport: jest.fn(),
    close: jest.fn(),
  },
}));

jest.mock('../../client-notification/client-notification.repository', () => ({
  clientNotificationRepository: {
    getSettings: jest.fn(),
    getDelivery: jest.fn(),
    createDelivery: jest.fn(),
    updateDeliveryStatus: jest.fn(),
  },
}));

jest.mock('../../../common/email/SmtpEmailProvider', () => ({
  emailProvider: {
    send: jest.fn(),
  },
}));

jest.mock('../../../modules/notification/notification.service', () => ({
  notificationService: {
    createNotification: jest.fn(),
  },
}));

describe('ShiftCompletionEmailService & Attendance Checkout Trigger', () => {
  const clientId = 'client-kaizen-rt11';
  const siteId = 'site-cleopatra';
  const shiftId = 'shift-night-1';

  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    process.env = { ...originalEnv };
    delete process.env.SHIFT_COMPLETION_EMAIL_DELAY_MS;
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = originalEnv;
  });

  it('1 & 2. Schedules persistent job for checkOutAt + 60 minutes when employee checks out', async () => {
    const checkInTime = new Date('2026-12-07T18:00:00.000Z'); // 10:00 PM Dubai
    const checkOutTime = new Date('2026-12-08T03:00:00.000Z'); // 07:00 AM Dubai
    jest.setSystemTime(checkOutTime);

    const mockEmp = {
      id: 'emp-ikram',
      clientId,
      firstName: 'Ikramul',
      lastName: 'Haque',
      employeeNumber: 'EMP-000011',
      role: 'SECURITY',
      designation: null,
      assignments: [
        {
          id: 'asg-ikram-1',
          clientId,
          employeeId: 'emp-ikram',
          siteId,
          shiftId,
          isActive: true,
          site: { id: siteId, name: 'RT 11 - Cleopatra Tower' },
          shift: { id: shiftId, name: 'Security - Night', startTime: '22:00', endTime: '07:00' },
        },
      ],
    };

    (prisma.employee.findUnique as jest.Mock).mockResolvedValue(mockEmp);
    (prisma.attendance.findFirst as jest.Mock).mockResolvedValue({
      id: 'att-ikram-1',
      clientId,
      employeeId: 'emp-ikram',
      siteId,
      shiftId,
      assignmentId: 'asg-ikram-1',
      attendanceDate: new Date('2026-12-07T00:00:00.000Z'),
      checkInAt: checkInTime,
      checkOutAt: null,
      status: 'PRESENT',
    });
    (prisma.attendance.update as jest.Mock).mockImplementation(({ data }) =>
      Promise.resolve({
        id: 'att-ikram-1',
        clientId,
        employeeId: 'emp-ikram',
        siteId,
        shiftId,
        assignmentId: 'asg-ikram-1',
        attendanceDate: new Date('2026-12-07T00:00:00.000Z'),
        checkInAt: checkInTime,
        checkOutAt: data.checkOutAt,
        status: data.status,
        site: mockEmp.assignments[0].site,
        shift: mockEmp.assignments[0].shift,
        assignment: mockEmp.assignments[0],
      }),
    );
    ((prisma as any).shiftCompletionEmailJob.findUnique as jest.Mock).mockResolvedValue(null);
    ((prisma as any).shiftCompletionEmailJob.upsert as jest.Mock).mockImplementation(({ create }) =>
      Promise.resolve({ id: 'job-ikram-1', ...create }),
    );
    (notificationQueueService.enqueueShiftCompletionReport as jest.Mock).mockResolvedValue(
      'shift-completion-att-ikram-1-1796698800000',
    );

    await attendanceService.recordCheckOut(
      { id: 'user-ikram', role: UserRole.SECURITY, tenantId: clientId },
      { employeeId: 'emp-ikram' },
    );

    const expectedDueAt = new Date(checkOutTime.getTime() + DEFAULT_SHIFT_COMPLETION_EMAIL_DELAY_MS);
    expect((prisma as any).shiftCompletionEmailJob.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { attendanceId: 'att-ikram-1' },
        create: expect.objectContaining({
          attendanceId: 'att-ikram-1',
          employeeId: 'emp-ikram',
          checkOutAt: checkOutTime,
          dueAt: expectedDueAt, // 08:00 AM Dubai (04:00:00.000Z)
          status: 'PENDING',
        }),
      }),
    );

    expect(notificationQueueService.enqueueShiftCompletionReport).toHaveBeenCalledWith(
      expect.objectContaining({
        attendanceId: 'att-ikram-1',
        clientId,
        expectedCheckOutAt: checkOutTime.toISOString(),
        delayMs: 3600000,
      }),
    );
    // Existing patrol-cycle queue is untouched by shift checkout
    expect(notificationQueueService.enqueueCompletedPatrol).not.toHaveBeenCalled();
  });

  it('Never weakens 60-minute production delay even if SHIFT_COMPLETION_EMAIL_DELAY_MS is set', () => {
    process.env.NODE_ENV = 'production';
    process.env.SHIFT_COMPLETION_EMAIL_DELAY_MS = '5000';
    expect(resolveShiftCompletionDelayMs()).toBe(3600000);

    process.env.NODE_ENV = 'test';
    process.env.SHIFT_COMPLETION_EMAIL_DELAY_MS = '5000';
    expect(resolveShiftCompletionDelayMs()).toBe(5000);
  });

  it('4. Schedules independent jobs for two different employees in the same shift', async () => {
    const checkOutA = new Date('2026-12-08T03:00:00.000Z');
    const checkOutB = new Date('2026-12-08T03:15:00.000Z');

    ((prisma as any).shiftCompletionEmailJob.findUnique as jest.Mock).mockResolvedValue(null);
    ((prisma as any).shiftCompletionEmailJob.upsert as jest.Mock).mockImplementation(({ create }) =>
      Promise.resolve({ id: `job-${create.attendanceId}`, ...create }),
    );
    (notificationQueueService.enqueueShiftCompletionReport as jest.Mock).mockResolvedValue('bull-id');

    const resA = await shiftCompletionEmailService.scheduleAfterCheckOut({
      id: 'att-emp-a',
      clientId,
      employeeId: 'emp-a',
      shiftId,
      siteId,
      attendanceDate: new Date('2026-12-07T00:00:00.000Z'),
      checkOutAt: checkOutA,
      status: 'COMPLETED',
    });

    const resB = await shiftCompletionEmailService.scheduleAfterCheckOut({
      id: 'att-emp-b',
      clientId,
      employeeId: 'emp-b',
      shiftId,
      siteId,
      attendanceDate: new Date('2026-12-07T00:00:00.000Z'),
      checkOutAt: checkOutB,
      status: 'COMPLETED',
    });

    expect(resA.scheduled).toBe(true);
    expect(resB.scheduled).toBe(true);
    expect(resA.dueAt?.getTime()).toBe(checkOutA.getTime() + 3600000);
    expect(resB.dueAt?.getTime()).toBe(checkOutB.getTime() + 3600000);
    expect(notificationQueueService.enqueueShiftCompletionReport).toHaveBeenCalledTimes(2);
  });

  it('5. Prevents duplicate job creation when called repeatedly for same completion timestamp', async () => {
    const checkOutAt = new Date('2026-12-08T03:00:00.000Z');
    ((prisma as any).shiftCompletionEmailJob.findUnique as jest.Mock).mockResolvedValue({
      id: 'job-existing',
      attendanceId: 'att-dup-1',
      status: 'PENDING',
      checkOutAt,
      dueAt: new Date(checkOutAt.getTime() + 3600000),
    });

    const res = await shiftCompletionEmailService.scheduleAfterCheckOut({
      id: 'att-dup-1',
      clientId,
      employeeId: 'emp-1',
      attendanceDate: new Date('2026-12-07T00:00:00.000Z'),
      checkOutAt,
      status: 'COMPLETED',
    });

    expect(res.scheduled).toBe(false);
    expect(res.reason).toBe('ALREADY_PENDING');
    expect((prisma as any).shiftCompletionEmailJob.upsert).not.toHaveBeenCalled();
    expect(notificationQueueService.enqueueShiftCompletionReport).not.toHaveBeenCalled();
  });

  it('6, 9, 10, 11, 12. Sends consolidated report after delay with employee-specific mandatory patrols, missed patrols, overnight bounds, and configured recipients', async () => {
    const checkInAt = new Date('2026-12-07T18:00:00.000Z'); // Dec 7 10:00 PM Dubai
    const checkOutAt = new Date('2026-12-08T03:00:00.000Z'); // Dec 8 07:00 AM Dubai
    const dueAt = new Date(checkOutAt.getTime() + 3600000); // Dec 8 08:00 AM Dubai
    jest.setSystemTime(new Date(dueAt.getTime() + 2000)); // Simulate post-restart sweep after 60 mins

    const mockJob = {
      id: 'job-night-1',
      clientId,
      employeeId: 'emp-ikram',
      attendanceId: 'att-night-1',
      assignmentId: 'asg-1',
      shiftId,
      siteId,
      shiftDate: new Date('2026-12-07T00:00:00.000Z'),
      checkOutAt,
      dueAt,
      status: 'PENDING',
      attempts: 0,
    };

    const mockAttendance = {
      id: 'att-night-1',
      clientId,
      employeeId: 'emp-ikram',
      assignmentId: 'asg-1',
      siteId,
      shiftId,
      attendanceDate: new Date('2026-12-07T00:00:00.000Z'),
      checkInAt,
      checkOutAt,
      status: 'COMPLETED',
      client: { id: clientId, companyName: 'Kaizen' },
      employee: {
        id: 'emp-ikram',
        firstName: 'Ikramul',
        lastName: 'Haque',
        employeeNumber: 'EMP-000011',
        role: 'SECURITY',
        designation: null,
      },
      site: { id: siteId, name: 'RT 11 - Cleopatra Tower' },
      shift: {
        id: shiftId,
        name: 'Security - Night',
        startTime: '22:00',
        endTime: '07:00',
        mandatoryPatrolConfigs: [
          { id: 'cfg-1', sequence: 1, requiredTime: '23:00', windowBefore: 15, windowAfter: 15 },
          { id: 'cfg-2', sequence: 2, requiredTime: '02:00', windowBefore: 15, windowAfter: 15 },
          { id: 'cfg-3', sequence: 3, requiredTime: '05:00', windowBefore: 15, windowAfter: 15 },
        ],
      },
      assignment: null,
    };

    ((prisma as any).shiftCompletionEmailJob.findUnique as jest.Mock).mockResolvedValue(mockJob);
    (prisma.attendance.findUnique as jest.Mock).mockResolvedValue(mockAttendance);
    ((prisma as any).shiftCompletionEmailJob.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    ((prisma as any).shiftCompletionEmailJob.update as jest.Mock).mockResolvedValue({
      ...mockJob,
      status: 'SENT',
    });

    (clientNotificationRepository.getSettings as jest.Mock).mockResolvedValue({
      patrolCompletedEmailEnabled: true,
      recipients: [
        { email: 'global@kaizen.ae', role: 'GLOBAL', isActive: true },
        { email: 'security-lead@kaizen.ae', role: 'SECURITY', isActive: true },
        { email: 'cleaner-lead@kaizen.ae', role: 'CLEANER', isActive: true },
      ],
    });
    (clientNotificationRepository.getDelivery as jest.Mock).mockResolvedValue(null);
    (clientNotificationRepository.createDelivery as jest.Mock).mockImplementation((d) =>
      Promise.resolve({ id: `del-${d.recipient}`, ...d, attempts: 0 }),
    );

    // Employee-specific selection: only cfg-1 (23:00) and cfg-3 (05:00), NOT cfg-2 (02:00)!
    (prisma.guardAssignment.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'asg-1',
        assignmentType: 'ROUTE',
        useCustomMandatoryPatrols: true,
        shift: mockAttendance.shift,
        mandatoryPatrolSelections: [
          { mandatoryPatrolConfigId: 'cfg-1', mandatoryPatrolConfig: mockAttendance.shift.mandatoryPatrolConfigs[0] },
          { mandatoryPatrolConfigId: 'cfg-3', mandatoryPatrolConfig: mockAttendance.shift.mandatoryPatrolConfigs[2] },
        ],
        patrolRoute: {
          name: 'Technical Check Roof Top',
          routeGates: [{ gateId: 'g-1', gate: { id: 'g-1', isActive: true } }],
        },
        assignmentGates: [],
      },
    ]);

    // Only slot #1 completed; slot #3 is MISSED
    (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'mpi-1',
        assignmentId: 'asg-1',
        configId: 'cfg-1',
        sequence: 1,
        status: 'COMPLETED',
        completedAt: new Date('2026-12-07T19:05:00.000Z'),
        windowStart: new Date('2026-12-07T18:45:00.000Z'),
        windowEnd: new Date('2026-12-07T19:15:00.000Z'),
        patrolSessionId: 'ps-1',
        patrolSession: { id: 'ps-1', patrolCode: 'PATROL-SESSION-001007', status: 'COMPLETED' },
      },
      {
        id: 'mpi-3',
        assignmentId: 'asg-1',
        configId: 'cfg-3',
        sequence: 3,
        status: 'MISSED',
        completedAt: null,
        windowStart: new Date('2026-12-08T00:45:00.000Z'),
        windowEnd: new Date('2026-12-08T01:15:00.000Z'),
        patrolSessionId: null,
        patrolSession: null,
      },
    ]);

    // One patrol completed crossing midnight cleanly included
    (prisma.patrolSession.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'ps-1',
        patrolCode: 'PATROL-SESSION-001007',
        status: 'COMPLETED',
        startedAt: new Date('2026-12-07T19:21:32.000Z'),
        endedAt: new Date('2026-12-07T19:22:04.000Z'),
        totalDuration: 32,
        assignment: {
          assignmentType: 'ROUTE',
          patrolRoute: {
            name: 'Technical Check Roof Top',
            routeGates: [{ gateId: 'g-1', gate: { id: 'g-1', isActive: true } }],
          },
          assignmentGates: [],
        },
        checkpoints: [{ id: 'cp-1', gateId: 'g-1', scannedAt: new Date('2026-12-07T19:21:50.000Z') }],
        incidents: [],
        snags: [],
      },
    ]);

    (emailProvider.send as jest.Mock).mockResolvedValue({ success: true, providerMessageId: 'smtp-ok' });

    const res = await shiftCompletionEmailService.processShiftCompletionJob({
      jobId: mockJob.id,
      attendanceId: mockJob.attendanceId,
    });

    expect(res.status).toBe('SENT');
    expect(res.recipients).toEqual(['global@kaizen.ae', 'security-lead@kaizen.ae']);
    // Must send to global + SECURITY, NOT CLEANER
    expect(emailProvider.send).toHaveBeenCalledTimes(2);

    const emailData = await shiftCompletionEmailService.buildShiftCompletionEmailData(
      mockAttendance as any,
      dueAt,
    );
    expect(emailData.mandatorySummary.scheduled).toBe(2);
    expect(emailData.mandatorySummary.completed).toBe(1);
    expect(emailData.mandatorySummary.missed).toBe(1);
    expect(emailData.mandatorySummary.compliancePct).toBe(50);
    // Respects employee-specific mandatory patrol timings (23:00 and 05:00 present; 02:00 excluded)
    expect(emailData.mandatorySummary.items.map((item) => item.requiredTime)).toEqual([
      '23:00',
      '05:00',
    ]);
    expect(emailData.patrolsSummary.sessions[0].patrolCode).toBe('PATROL-SESSION-001007');
    expect(emailData.patrolsSummary.assignedRoutes).toContain('Technical Check Roof Top');

    const html = (emailProvider.send as jest.Mock).mock.calls[0][0].html as string;
    expect(html).toContain('Shift Completion Summary');
    expect(html).toContain('Patrol &amp; Compliance Overview');
    expect(html).toContain('Ikramul Haque (EMP-000011)');
    expect(html).toContain('RT 11 - Cleopatra Tower');
    expect(html).toContain('Security - Night (22:00 - 07:00)');
    expect(html).toContain('1 Completed · 0 Incomplete');
    expect(html).toContain('(50%)');
    // Detailed route chips, schedule table, session breakdown, issues, and CTA are removed
    expect(html).not.toContain('Assigned Patrol Routes / Targets');
    expect(html).not.toContain('Assigned Mandatory Patrol Schedules');
    expect(html).not.toContain('Patrol Sessions During Shift');
    expect(html).not.toContain('PATROL-SESSION-001007');
    expect(html).not.toContain('Technical Check Roof Top');
    // Overnight session window spanned across midnight cleanly
    const bounds = resolveShiftWindowBoundsForAttendance({
      attendanceDate: new Date('2026-12-07T00:00:00.000Z'),
      checkInAt,
      checkOutAt,
      shiftStartTime: '22:00',
      shiftEndTime: '07:00',
      timeZone: 'Asia/Dubai',
    });
    expect(bounds.sessionWindowStart.toISOString()).toBe('2026-12-07T16:00:00.000Z'); // Dec 7 20:00 Dubai
    expect(bounds.sessionWindowEnd.toISOString()).toBe('2026-12-08T03:01:00.000Z');   // Dec 8 07:01 Dubai
  });

  it('7 & 8. Retries cleanly on transient SMTP failure without duplicate deliveries to already-SENT recipients', async () => {
    const checkOutAt = new Date('2026-12-08T03:00:00.000Z');
    const dueAt = new Date(checkOutAt.getTime() + 3600000);
    jest.setSystemTime(dueAt);

    const mockJob = {
      id: 'job-retry-1',
      clientId,
      employeeId: 'emp-1',
      attendanceId: 'att-retry-1',
      shiftDate: new Date('2026-12-07T00:00:00.000Z'),
      checkOutAt,
      dueAt,
      status: 'PENDING',
      attempts: 0,
    };

    const mockAttendance = {
      id: 'att-retry-1',
      clientId,
      employeeId: 'emp-1',
      attendanceDate: new Date('2026-12-07T00:00:00.000Z'),
      checkInAt: new Date('2026-12-07T18:00:00.000Z'),
      checkOutAt,
      status: 'COMPLETED',
      employee: { id: 'emp-1', firstName: 'Guard', lastName: 'One', employeeNumber: 'E-1', role: 'SECURITY' },
      site: { id: siteId, name: 'Site A' },
      shift: { id: shiftId, name: 'Night', startTime: '22:00', endTime: '07:00', mandatoryPatrolConfigs: [] },
    };

    ((prisma as any).shiftCompletionEmailJob.findUnique as jest.Mock).mockResolvedValue(mockJob);
    (prisma.attendance.findUnique as jest.Mock).mockResolvedValue(mockAttendance);
    ((prisma as any).shiftCompletionEmailJob.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.guardAssignment.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.mandatoryPatrolInstance.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.patrolSession.findMany as jest.Mock).mockResolvedValue([]);

    (clientNotificationRepository.getSettings as jest.Mock).mockResolvedValue({
      patrolCompletedEmailEnabled: true,
      recipients: [
        { email: 'ok@kaizen.ae', role: 'GLOBAL', isActive: true },
        { email: 'flaky@kaizen.ae', role: 'GLOBAL', isActive: true },
      ],
    });

    // Attempt 1: ok@ succeeds, flaky@ fails
    (clientNotificationRepository.getDelivery as jest.Mock).mockResolvedValue(null);
    (clientNotificationRepository.createDelivery as jest.Mock).mockImplementation((d) =>
      Promise.resolve({ id: `del-${d.recipient}`, ...d, attempts: 0 }),
    );
    (emailProvider.send as jest.Mock)
      .mockResolvedValueOnce({ success: true, providerMessageId: 'msg-ok' })
      .mockResolvedValueOnce({ success: false, error: 'SMTP timeout' });

    await expect(
      shiftCompletionEmailService.processShiftCompletionJob({
        jobId: mockJob.id,
        attendanceId: mockJob.attendanceId,
      }),
    ).rejects.toThrow('SMTP timeout');

    // Attempt 2: Retry -> ok@ already SENT in NotificationDelivery, only flaky@ is retried!
    (emailProvider.send as jest.Mock).mockClear();
    ((prisma as any).shiftCompletionEmailJob.findUnique as jest.Mock).mockResolvedValue({
      ...mockJob,
      status: 'FAILED',
      attempts: 1,
    });
    (clientNotificationRepository.getDelivery as jest.Mock).mockImplementation((_t, _id, recipient) =>
      recipient === 'ok@kaizen.ae'
        ? Promise.resolve({ id: 'del-ok', status: NotificationStatus.SENT, attempts: 1 })
        : Promise.resolve({ id: 'del-flaky', status: NotificationStatus.FAILED, attempts: 1 }),
    );
    (emailProvider.send as jest.Mock).mockResolvedValueOnce({ success: true, providerMessageId: 'msg-retry-ok' });

    const retryRes = await shiftCompletionEmailService.processShiftCompletionJob({
      jobId: mockJob.id,
      attendanceId: mockJob.attendanceId,
    });

    expect(retryRes.status).toBe('SENT');
    expect(emailProvider.send).toHaveBeenCalledTimes(1);
    expect(emailProvider.send).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'flaky@kaizen.ae' }),
    );
  });

  it('13. Cancels safely and does not send stale email if shift is reopened or checkout is corrected', async () => {
    const originalCheckOut = new Date('2026-12-08T03:00:00.000Z');
    const dueAt = new Date(originalCheckOut.getTime() + 3600000);
    jest.setSystemTime(dueAt);

    ((prisma as any).shiftCompletionEmailJob.findUnique as jest.Mock).mockResolvedValue({
      id: 'job-reopen-1',
      attendanceId: 'att-reopen-1',
      status: 'PENDING',
      checkOutAt: originalCheckOut,
      dueAt,
    });

    // Shift was reopened (checkOutAt cleared)
    (prisma.attendance.findUnique as jest.Mock).mockResolvedValue({
      id: 'att-reopen-1',
      status: 'PRESENT',
      checkOutAt: null,
    });

    const reopenedRes = await shiftCompletionEmailService.processShiftCompletionJob({
      jobId: 'job-reopen-1',
      attendanceId: 'att-reopen-1',
      expectedCheckOutAt: originalCheckOut.toISOString(),
    });

    expect(reopenedRes.status).toBe('CANCELLED_SHIFT_REOPENED');
    expect((prisma as any).shiftCompletionEmailJob.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'CANCELLED',
          cancelledReason: 'SHIFT_REOPENED_OR_NOT_COMPLETED',
        }),
      }),
    );
    expect(emailProvider.send).not.toHaveBeenCalled();

    // Superseded queue job when checkout was corrected to 03:30 UTC
    (prisma.attendance.findUnique as jest.Mock).mockResolvedValue({
      id: 'att-reopen-1',
      status: 'COMPLETED',
      checkOutAt: new Date('2026-12-08T03:30:00.000Z'),
    });
    const supersededRes = await shiftCompletionEmailService.processShiftCompletionJob({
      jobId: 'job-reopen-1',
      attendanceId: 'att-reopen-1',
      expectedCheckOutAt: originalCheckOut.toISOString(),
    });
    expect(supersededRes.status).toBe('SUPERSEDED');
    expect(emailProvider.send).not.toHaveBeenCalled();
  });

  it('14. Historical shift completions without a persisted job row never trigger emails during sweep', async () => {
    ((prisma as any).shiftCompletionEmailJob.findMany as jest.Mock).mockResolvedValue([]);

    const count = await shiftCompletionEmailService.processDueJobs(new Date());

    expect(count).toBe(0);
    expect(prisma.attendance.findMany).not.toHaveBeenCalled();
    expect(emailProvider.send).not.toHaveBeenCalled();
  });

  it('Refuses premature delivery if invoked before 60 minutes have elapsed', async () => {
    const checkOutAt = new Date('2026-12-08T03:00:00.000Z');
    const dueAt = new Date(checkOutAt.getTime() + 3600000);
    jest.setSystemTime(new Date(checkOutAt.getTime() + 30 * 60 * 1000)); // Only 30 mins elapsed

    ((prisma as any).shiftCompletionEmailJob.findUnique as jest.Mock).mockResolvedValue({
      id: 'job-early',
      attendanceId: 'att-early',
      status: 'PENDING',
      checkOutAt,
      dueAt,
    });
    (prisma.attendance.findUnique as jest.Mock).mockResolvedValue({
      id: 'att-early',
      status: 'COMPLETED',
      checkOutAt,
    });

    const res = await shiftCompletionEmailService.processShiftCompletionJob({
      jobId: 'job-early',
      attendanceId: 'att-early',
    });

    expect(res.status).toBe('NOT_DUE_YET');
    expect(emailProvider.send).not.toHaveBeenCalled();
  });

  it('Renders only Shift Completion Summary and Patrol & Compliance Overview in simplified shift email HTML', () => {
    const html = buildShiftCompletionEmailHtml({
      officerName: 'Ikramul Haque',
      employeeId: 'EMP-000011',
      officerRole: 'Security Guard',
      siteName: 'RT 11 - Cleopatra Tower',
      shiftName: 'Security - Night (22:00 - 07:00)',
      shiftDateFormatted: '7 Dec 2026',
      shiftStartAtFormatted: '10:00:00 PM',
      shiftCompletedAtFormatted: '07:00:00 AM',
      shiftDurationFormatted: '9 hr 0 min',
      reportScheduledForFormatted: '08:00:00 AM',
      timeZone: 'Asia/Dubai',
      mandatorySummary: {
        scheduled: 39,
        completed: 35,
        missed: 4,
        incomplete: 0,
        compliancePct: 90,
        items: [
          {
            sequence: 1,
            requiredTime: '23:00',
            windowLabel: '22:45 - 23:15',
            status: 'COMPLETED',
            completedAt: '11:05:00 PM',
            patrolCode: 'PATROL-SESSION-001007',
          },
        ],
      },
      patrolsSummary: {
        assignedRoutes: ['Route Alpha Roof Top', 'Route Beta Basement'],
        assignedRoutesCount: 39,
        completedPatrolsCount: 35,
        incompletePatrolsCount: 1,
        totalCheckpoints: 120,
        scannedCheckpoints: 114,
        missedCheckpoints: 6,
        compliancePct: 95,
        overallStatus: 'COMPLETED',
        sessions: [
          {
            patrolCode: 'PATROL-SESSION-001007',
            routeName: 'Route Alpha Roof Top',
            startedAt: '11:00 PM',
            completedAt: '11:05 PM',
            durationFormatted: '5 min',
            scannedCount: 4,
            totalCount: 4,
            missedCount: 0,
            compliancePct: 100,
            status: 'COMPLETED',
            observationsCount: 1,
            reportDownloadUrl: 'https://example.com/report.pdf',
            webAppReportsUrl: 'https://example.com/reports',
          },
        ],
      },
      issues: [
        {
          source: 'SNAG',
          title: 'Broken Door Closer',
          description: 'Door does not latch properly',
          severity: 'HIGH',
          reportedAt: '11:03 PM',
          routeName: 'Route Alpha Roof Top',
        },
      ],
      webAppReportsUrl: 'https://example.com/reports',
    });

    // Header & branding
    expect(html).toContain('Hello Orbit');
    expect(html).toContain('CONSOLIDATED EMPLOYEE SHIFT REPORT');
    expect(html).toContain('Powered by Atlabs');

    // Kept Section A: Shift Completion Summary
    expect(html).toContain('Shift Completion Summary');
    expect(html).toContain('Ikramul Haque (EMP-000011)');
    expect(html).toContain('Security Guard');
    expect(html).toContain('RT 11 - Cleopatra Tower');
    expect(html).toContain('Security - Night (22:00 - 07:00)');
    expect(html).toContain('7 Dec 2026');
    expect(html).toContain('10:00:00 PM');
    expect(html).toContain('07:00:00 AM');
    expect(html).toContain('9 hr 0 min');
    expect(html).toContain('08:00:00 AM (Asia/Dubai)');

    // Kept Section B: Patrol & Compliance Overview (including Mandatory Patrols summary row)
    expect(html).toContain('Patrol &amp; Compliance Overview');
    expect(html).toContain('Patrol Completion Status');
    expect(html).toContain('Patrol Sessions (Completed / Incomplete)');
    expect(html).toContain('35 Completed · 1 Incomplete');
    expect(html).toContain('Checkpoints (Total / Scanned / Missed)');
    expect(html).toContain('120 / 114 / 6');
    expect(html).toContain('Checkpoint Compliance');
    expect(html).toContain('95%');
    expect(html).toContain('Mandatory Patrols (Completed / Missed / Scheduled)');
    expect(html).toContain('/ 39 (90%)');

    // Removed detailed sections
    expect(html).not.toContain('Assigned Patrol Routes / Targets');
    expect(html).not.toContain('Route Alpha Roof Top');
    expect(html).not.toContain('Route Beta Basement');
    expect(html).not.toContain('Assigned Mandatory Patrol Schedules');
    expect(html).not.toContain('22:45 - 23:15');
    expect(html).not.toContain('11:05:00 PM');
    expect(html).not.toContain('Patrol Sessions During Shift');
    expect(html).not.toContain('PATROL-SESSION-001007');
    expect(html).not.toContain('Recorded Issues, Observations &amp; Snags');
    expect(html).not.toContain('Broken Door Closer');
    expect(html).not.toContain('Open Reports &amp; Analytics');
  });
});
