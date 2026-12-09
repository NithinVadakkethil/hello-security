import { NextFunction, Request, Response } from 'express';
import { UserRole } from '@prisma/client';
import { prisma } from '../../../database/prisma';
import { signAccessToken } from '../../../common/auth/jwt';
import { authenticate } from '../../../common/auth/auth.middleware';
import { resolveEmployeeId } from '../../../common/auth/resolve-employee';
import { authService } from '../../auth/auth.service';
import { authRepository } from '../../auth/auth.repository';
import { userService } from '../user.service';

jest.mock('../../../database/prisma', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
    employee: {
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));

describe('User & Employee Email Consistency Fix (Peninsula 1 Case Study)', () => {
  const userId = 'cmxehc4daort6hp9h4cxu6q70';
  const employeeId = 'cmxehc4cvort2hp9hov8672g3';
  const clientId = 'cmt45w6ib002lhprgwh3g7qhx';
  const typoEmail = 'bahaduj.peninsula1@helloorbit.com';
  const correctedEmail = 'bahadur.peninsula1@helloorbit.com';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('normalizes email, verifies uniqueness, and transactionally updates BOTH User and linked Employee email via employeeId', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: userId,
      email: typoEmail,
      role: UserRole.SECURITY,
      clientId,
      employeeId,
      isActive: true,
      employee: {
        id: employeeId,
        employeeNumber: 'EMP-000041',
        firstName: 'Kul Bahadur Damai',
        lastName: '',
        email: typoEmail,
      },
    });
    (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.employee.findFirst as jest.Mock).mockResolvedValue(null);

    const txEmployeeUpdate = jest.fn().mockResolvedValue({
      id: employeeId,
      email: correctedEmail,
    });
    const txUserUpdate = jest.fn().mockResolvedValue({
      id: userId,
      email: correctedEmail,
      role: UserRole.SECURITY,
      clientId,
      employeeId,
      isActive: true,
      employee: {
        id: employeeId,
        employeeNumber: 'EMP-000041',
        firstName: 'Kul Bahadur Damai',
        lastName: '',
        email: correctedEmail,
      },
    });

    (prisma.$transaction as jest.Mock).mockImplementation(async (cb) =>
      cb({
        employee: { update: txEmployeeUpdate },
        user: { update: txUserUpdate },
      }),
    );

    const updated = await userService.update(userId, {
      email: '  Bahadur.Peninsula1@HelloOrbit.com  ',
    });

    expect(prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          email: { equals: correctedEmail, mode: 'insensitive' },
          id: { not: userId },
        }),
      }),
    );
    expect(prisma.employee.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          email: { equals: correctedEmail, mode: 'insensitive' },
          id: { not: employeeId },
        }),
      }),
    );

    expect(txEmployeeUpdate).toHaveBeenCalledWith({
      where: { id: employeeId },
      data: { email: correctedEmail },
    });
    expect(txUserUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: userId },
        data: expect.objectContaining({ email: correctedEmail }),
      }),
    );
    expect(updated.email).toBe(correctedEmail);
    expect((updated as any).employee.email).toBe(correctedEmail);
    expect((updated as any).employee.id).toBe(employeeId);
  });

  it('syncs stale Employee.email even if User.email was previously updated alone', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: userId,
      email: correctedEmail,
      role: UserRole.SECURITY,
      clientId,
      employeeId,
      isActive: true,
      employee: {
        id: employeeId,
        email: typoEmail,
      },
    });
    (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.employee.findFirst as jest.Mock).mockResolvedValue(null);

    const txEmployeeUpdate = jest.fn().mockResolvedValue({ id: employeeId, email: correctedEmail });
    const txUserUpdate = jest.fn().mockResolvedValue({
      id: userId,
      email: correctedEmail,
      employeeId,
      employee: { id: employeeId, email: correctedEmail },
    });
    (prisma.$transaction as jest.Mock).mockImplementation(async (cb) =>
      cb({ employee: { update: txEmployeeUpdate }, user: { update: txUserUpdate } }),
    );

    await userService.update(userId, { email: correctedEmail });
    expect(txEmployeeUpdate).toHaveBeenCalledWith({
      where: { id: employeeId },
      data: { email: correctedEmail },
    });
  });

  it('rejects duplicate email belonging to another user or employee (case-insensitive)', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: userId,
      email: typoEmail,
      role: UserRole.SECURITY,
      clientId,
      employeeId,
    });
    (prisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: 'other-user-id',
      email: correctedEmail,
    });

    await expect(
      userService.update(userId, { email: 'BAHADUR.PENINSULA1@HELLOORBIT.COM' }),
    ).rejects.toThrow('A user with this email already exists.');
    expect(prisma.$transaction).not.toHaveBeenCalled();

    (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
      id: 'other-emp-id',
    });

    await expect(
      userService.update(userId, { email: correctedEmail }),
    ).rejects.toThrow('This email address is already registered to another employee.');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('syncs linked Employee.email in authService.updateProfile transactionally', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: userId,
      email: typoEmail,
      employeeId,
      clientId,
      role: UserRole.SECURITY,
      client: { companyName: 'KAIZEN - PENINSULA  1' },
      employee: { id: employeeId, email: typoEmail },
    });
    (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.employee.findFirst as jest.Mock).mockResolvedValue(null);

    const txEmployeeUpdate = jest.fn().mockResolvedValue({ id: employeeId, email: correctedEmail });
    const txUserUpdate = jest.fn().mockResolvedValue({
      id: userId,
      email: correctedEmail,
      password: 'hashed-password',
      employeeId,
      clientId,
      employee: { id: employeeId, email: correctedEmail },
    });
    (prisma.$transaction as jest.Mock).mockImplementation(async (cb) =>
      cb({ employee: { update: txEmployeeUpdate }, user: { update: txUserUpdate } }),
    );

    const profile = await authService.updateProfile(userId, {
      email: ' Bahadur.peninsula1@helloorbit.com ',
    });

    expect(txEmployeeUpdate).toHaveBeenCalledWith({
      where: { id: employeeId },
      data: { email: correctedEmail },
    });
    expect(profile.email).toBe(correctedEmail);
  });

  it('supports case-insensitive lookup in authRepository.findUserByEmail', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: userId,
      email: correctedEmail,
      employeeId,
    });

    const user = await authRepository.findUserByEmail('Bahadur.Peninsula1@HelloOrbit.com ');

    expect(prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          email: {
            equals: 'Bahadur.Peninsula1@HelloOrbit.com',
            mode: 'insensitive',
          },
        },
      }),
    );
    expect(user?.id).toBe(userId);
  });

  it('authenticate middleware exposes live DB email instead of stale JWT payload email', async () => {
    const staleJwt = signAccessToken({
      sub: userId,
      tenantId: clientId,
      employeeId,
      email: typoEmail,
      role: UserRole.SECURITY,
    });

    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      isActive: true,
      clientId,
      employeeId,
      email: correctedEmail,
      role: UserRole.MANAGER, // avoid SIRA expiry DB call
      supervisedRole: null,
    });

    const req = {
      headers: { authorization: `Bearer ${staleJwt}` },
      originalUrl: '/api/v1/auth/me',
      path: '/auth/me',
    } as unknown as Request;
    const res = {} as Response;
    const next = jest.fn() as NextFunction;

    await authenticate(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect((req as any).user.email).toBe(correctedEmail);
  });

  it('resolveEmployeeId prefers user relation over email string matching', async () => {
    (prisma.employee.findFirst as jest.Mock).mockResolvedValueOnce({ id: employeeId });

    const resolved = await resolveEmployeeId({
      id: userId,
      email: correctedEmail,
      tenantId: clientId,
      role: UserRole.SECURITY,
      employeeId: null,
    });

    expect(resolved).toBe(employeeId);
    expect(prisma.employee.findFirst).toHaveBeenCalledWith({
      where: { user: { id: userId } },
      select: { id: true },
    });
  });
});
