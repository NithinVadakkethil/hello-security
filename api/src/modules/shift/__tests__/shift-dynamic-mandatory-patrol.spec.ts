import { prisma } from '../../../database/prisma';
import { shiftService } from '../shift.service';

jest.mock('../../../database/prisma', () => {
  const mPrisma: any = {
    shift: {
      count: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    counter: {
      upsert: jest.fn(),
    },
    guardAssignment: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    mandatoryPatrolConfig: {
      createMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    mandatoryPatrolInstance: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    $transaction: jest.fn(async (cb) => cb(mPrisma)),
  };
  return { prisma: mPrisma };
});

jest.mock('../../../common/counter/counter.service', () => ({
  counterService: {
    next: jest.fn().mockResolvedValue(1),
  },
}));

jest.mock('../shift.repository', () => {
  const original = jest.requireActual('../shift.repository');
  return {
    shiftRepository: {
      ...original.shiftRepository,
      findByName: jest.fn().mockResolvedValue(null),
      findByShiftCode: jest.fn().mockResolvedValue(null),
      findById: jest.fn(),
      list: jest.fn(),
    },
  };
});

describe('ShiftService — Dynamic Mandatory Patrol Configuration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('creates a shift with 1 mandatory patrol and mirrors to legacy field', async () => {
    const shiftData = {
      id: 'shift-1',
      clientId: 'client-1',
      shiftCode: 'SHF-000001',
      name: 'Morning Single Patrol',
      startTime: '08:00',
      endTime: '20:00',
      mandatoryPatrol1Time: '11:00',
      mandatoryPatrol1WindowBefore: 15,
      mandatoryPatrol1WindowAfter: 60,
      mandatoryPatrol2Time: null,
      mandatoryPatrol2WindowBefore: 15,
      mandatoryPatrol2WindowAfter: 15,
      mandatoryPatrolConfigs: [
        {
          id: 'mpc-1',
          shiftId: 'shift-1',
          sequence: 1,
          requiredTime: '11:00',
          windowBefore: 15,
          windowAfter: 60,
        },
      ],
    };

    (prisma.shift.count as jest.Mock).mockResolvedValue(1);
    (prisma.shift.create as jest.Mock).mockResolvedValue(shiftData);
    (prisma.shift.findUnique as jest.Mock).mockResolvedValue(shiftData);

    const created = await shiftService.create('client-1', {
      name: 'Morning Single Patrol',
      startTime: '08:00',
      endTime: '20:00',
      mandatoryPatrols: [
        { requiredTime: '11:00', windowBefore: 15, windowAfter: 60 },
      ],
    });

    expect(created.mandatoryPatrols).toHaveLength(1);
    expect(created.mandatoryPatrols[0].requiredTime).toBe('11:00');
    expect(created.mandatoryPatrol1Time).toBe('11:00');
    expect(created.mandatoryPatrol2Time).toBeNull();
  });

  it('creates a shift with 3 mandatory patrols and mirrors first 2 to legacy fields', async () => {
    const shiftData = {
      id: 'shift-3',
      clientId: 'client-1',
      shiftCode: 'SHF-000003',
      name: 'Day Three Patrols',
      startTime: '08:00',
      endTime: '20:00',
      mandatoryPatrol1Time: '10:00',
      mandatoryPatrol1WindowBefore: 15,
      mandatoryPatrol1WindowAfter: 60,
      mandatoryPatrol2Time: '14:00',
      mandatoryPatrol2WindowBefore: 15,
      mandatoryPatrol2WindowAfter: 60,
      mandatoryPatrolConfigs: [
        {
          id: 'mpc-1',
          shiftId: 'shift-3',
          sequence: 1,
          requiredTime: '10:00',
          windowBefore: 15,
          windowAfter: 60,
        },
        {
          id: 'mpc-2',
          shiftId: 'shift-3',
          sequence: 2,
          requiredTime: '14:00',
          windowBefore: 15,
          windowAfter: 60,
        },
        {
          id: 'mpc-3',
          shiftId: 'shift-3',
          sequence: 3,
          requiredTime: '18:00',
          windowBefore: 15,
          windowAfter: 60,
        },
      ],
    };

    (prisma.shift.count as jest.Mock).mockResolvedValue(1);
    (prisma.shift.create as jest.Mock).mockResolvedValue(shiftData);
    (prisma.shift.findUnique as jest.Mock).mockResolvedValue(shiftData);

    const created = await shiftService.create('client-1', {
      name: 'Day Three Patrols',
      startTime: '08:00',
      endTime: '20:00',
      mandatoryPatrols: [
        { requiredTime: '10:00', windowBefore: 15, windowAfter: 60 },
        { requiredTime: '14:00', windowBefore: 15, windowAfter: 60 },
        { requiredTime: '18:00', windowBefore: 15, windowAfter: 60 },
      ],
    });

    expect(created.mandatoryPatrols).toHaveLength(3);
    expect(created.mandatoryPatrol1Time).toBe('10:00');
    expect(created.mandatoryPatrol2Time).toBe('14:00');
    expect(created.mandatoryPatrols[2].requiredTime).toBe('18:00');
  });

  it('updates an existing shift from 2 to 4 mandatory patrols', async () => {
    const existingShift = {
      id: 'shift-edit',
      clientId: 'client-1',
      name: 'Day Patrol',
      startTime: '08:00',
      endTime: '20:00',
      mandatoryPatrol1Time: '11:00',
      mandatoryPatrol2Time: '18:00',
      mandatoryPatrolConfigs: [
        {
          id: 'mpc-1',
          sequence: 1,
          requiredTime: '11:00',
          windowBefore: 15,
          windowAfter: 60,
        },
        {
          id: 'mpc-2',
          sequence: 2,
          requiredTime: '18:00',
          windowBefore: 15,
          windowAfter: 60,
        },
      ],
    };

    const updatedShift = {
      ...existingShift,
      mandatoryPatrolConfigs: [
        {
          id: 'mpc-1',
          sequence: 1,
          requiredTime: '09:00',
          windowBefore: 15,
          windowAfter: 30,
        },
        {
          id: 'mpc-2',
          sequence: 2,
          requiredTime: '12:00',
          windowBefore: 15,
          windowAfter: 30,
        },
        {
          id: 'mpc-3',
          sequence: 3,
          requiredTime: '15:00',
          windowBefore: 15,
          windowAfter: 30,
        },
        {
          id: 'mpc-4',
          sequence: 4,
          requiredTime: '18:00',
          windowBefore: 15,
          windowAfter: 30,
        },
      ],
    };

    const { shiftRepository } = require('../shift.repository');
    (shiftRepository.findById as jest.Mock).mockResolvedValue(existingShift);
    (prisma.shift.update as jest.Mock).mockResolvedValue(updatedShift);
    (prisma.shift.findUnique as jest.Mock).mockResolvedValue(updatedShift);

    const result = await shiftService.update('shift-edit', {
      mandatoryPatrols: [
        { requiredTime: '09:00', windowBefore: 15, windowAfter: 30 },
        { requiredTime: '12:00', windowBefore: 15, windowAfter: 30 },
        { requiredTime: '15:00', windowBefore: 15, windowAfter: 30 },
        { requiredTime: '18:00', windowBefore: 15, windowAfter: 30 },
      ],
    });

    expect(result.mandatoryPatrols).toHaveLength(4);
    expect(result.mandatoryPatrol1Time).toBe('09:00');
    expect(result.mandatoryPatrol2Time).toBe('12:00');
    expect(prisma.mandatoryPatrolConfig.deleteMany).toHaveBeenCalledWith({
      where: { shiftId: 'shift-edit' },
    });
    expect(prisma.mandatoryPatrolConfig.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({ sequence: 1, requiredTime: '09:00' }),
        expect.objectContaining({ sequence: 2, requiredTime: '12:00' }),
        expect.objectContaining({ sequence: 3, requiredTime: '15:00' }),
        expect.objectContaining({ sequence: 4, requiredTime: '18:00' }),
      ]),
    });
  });
});
