import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

const USER_PUBLIC_SELECT = {
  id: true,
  email: true,
  role: true,
  clientId: true,
  employeeId: true,
  rawPassword: true,
  isActive: true,
  lastLogin: true,
  createdAt: true,
  updatedAt: true,
  client: {
    select: {
      id: true,
      companyName: true,
    },
  },
  employee: {
    select: {
      id: true,
      employeeNumber: true,
      firstName: true,
      lastName: true,
      email: true,
    },
  },
} satisfies Prisma.UserSelect;

export class UserRepository {
  async list(skip: number, take: number, search?: string, role?: string, clientId?: string) {
    const where: Prisma.UserWhereInput = {};

    if (search) {
      const s = search.trim();
      where.OR = [
        { email: { contains: s, mode: 'insensitive' } },
        {
          employee: {
            OR: [
              { firstName: { contains: s, mode: 'insensitive' } },
              { lastName: { contains: s, mode: 'insensitive' } },
              { employeeNumber: { contains: s, mode: 'insensitive' } },
              { email: { contains: s, mode: 'insensitive' } },
            ],
          },
        },
      ];
    }

    if (role) {
      where.role = role as any;
    }

    if (clientId) {
      where.clientId = clientId;
    }

    return prisma.user.findMany({
      where,
      skip,
      take,
      orderBy: [
        { isActive: 'desc' },
        { createdAt: 'desc' },
      ],
      select: USER_PUBLIC_SELECT,
    });
  }

  async count(search?: string, role?: string, clientId?: string) {
    const where: Prisma.UserWhereInput = {};

    if (search) {
      const s = search.trim();
      where.OR = [
        { email: { contains: s, mode: 'insensitive' } },
        {
          employee: {
            OR: [
              { firstName: { contains: s, mode: 'insensitive' } },
              { lastName: { contains: s, mode: 'insensitive' } },
              { employeeNumber: { contains: s, mode: 'insensitive' } },
              { email: { contains: s, mode: 'insensitive' } },
            ],
          },
        },
      ];
    }

    if (role) {
      where.role = role as any;
    }

    if (clientId) {
      where.clientId = clientId;
    }

    return prisma.user.count({ where });
  }

  async findById(id: string) {
    return prisma.user.findUnique({
      where: { id },
      select: USER_PUBLIC_SELECT,
    });
  }

  async findByEmail(email: string, excludeUserId?: string) {
    const clean = email.trim();
    return prisma.user.findFirst({
      where: {
        email: { equals: clean, mode: 'insensitive' },
        ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
      },
      select: {
        id: true,
        email: true,
        employeeId: true,
      },
    });
  }

  async create(data: Prisma.UserUncheckedCreateInput) {
    return prisma.user.create({
      data,
      select: USER_PUBLIC_SELECT,
    });
  }

  async update(id: string, data: Prisma.UserUncheckedUpdateInput, linkedEmployeeId?: string | null) {
    return prisma.$transaction(async (tx) => {
      if (linkedEmployeeId && typeof data.email === 'string') {
        await tx.employee.update({
          where: { id: linkedEmployeeId },
          data: { email: data.email },
        });
      }

      return tx.user.update({
        where: { id },
        data,
        select: USER_PUBLIC_SELECT,
      });
    });
  }
}

export const userRepository = new UserRepository();
