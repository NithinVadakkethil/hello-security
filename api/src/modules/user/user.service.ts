import { randomBytes } from 'crypto';
import { hashPassword } from '../../common/auth/bcrypt';
import { AppError } from '../../common/errors/AppError';
import { ErrorCodes } from '../../common/errors/ErrorCodes';
import { HttpStatus } from '../../common/errors/HttpStatus';
import { prisma } from '../../database/prisma';
import { userRepository } from './user.repository';

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeAndValidateEmail(rawEmail: string): string {
  const normalized = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (!normalized || !EMAIL_FORMAT_REGEX.test(normalized)) {
    throw new AppError(
      HttpStatus.BAD_REQUEST,
      ErrorCodes.VALIDATION_ERROR,
      'Please enter a valid email address.',
    );
  }
  return normalized;
}

export class UserService {
  async list(page = 1, limit = 10, search?: string, role?: string, clientId?: string) {
    const skip = (page - 1) * limit;

    const [users, total] = await Promise.all([
      userRepository.list(skip, limit, search, role, clientId),
      userRepository.count(search, role, clientId),
    ]);

    return {
      items: users,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getById(id: string) {
    const user = await userRepository.findById(id);
    if (!user) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'User not found.',
      );
    }
    return user;
  }

  async create(data: { email: string; role: string; clientId?: string; employeeId?: string; password?: string }) {
    const normalizedEmail = normalizeAndValidateEmail(data.email);

    const existingUser = await userRepository.findByEmail(normalizedEmail);
    if (existingUser) {
      throw new AppError(
        HttpStatus.CONFLICT,
        ErrorCodes.VALIDATION_ERROR,
        'A user with this email already exists.',
      );
    }

    const existingEmployee = await prisma.employee.findFirst({
      where: {
        email: { equals: normalizedEmail, mode: 'insensitive' },
        ...(data.employeeId ? { id: { not: data.employeeId } } : {}),
      },
      select: { id: true },
    });
    if (existingEmployee) {
      throw new AppError(
        HttpStatus.CONFLICT,
        ErrorCodes.VALIDATION_ERROR,
        'An employee with this email already exists.',
      );
    }

    const rawPassword = data.password || randomBytes(6).toString('hex');
    const hashedPassword = await hashPassword(rawPassword);

    const user = await userRepository.create({
      email: normalizedEmail,
      role: data.role as any,
      clientId: data.clientId || null,
      employeeId: data.employeeId || null,
      password: hashedPassword,
      rawPassword: rawPassword,
      isActive: true,
    });

    return {
      user,
      temporaryPassword: data.password ? undefined : rawPassword,
    };
  }

  async update(id: string, data: { email?: string; role?: string }) {
    const user = await this.getById(id);

    // Resolve linked employee strictly via stable user/employee relationship
    let linkedEmployeeId: string | null = user.employeeId || null;
    if (!linkedEmployeeId) {
      const empByRelation = await prisma.employee.findFirst({
        where: { user: { id } },
        select: { id: true },
      });
      linkedEmployeeId = empByRelation?.id || null;
    }

    let normalizedEmail: string | undefined;
    if (data.email !== undefined) {
      normalizedEmail = normalizeAndValidateEmail(data.email);

      const existingUser = await userRepository.findByEmail(normalizedEmail, id);
      if (existingUser) {
        throw new AppError(
          HttpStatus.CONFLICT,
          ErrorCodes.VALIDATION_ERROR,
          'A user with this email already exists.',
        );
      }

      const existingEmployee = await prisma.employee.findFirst({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          ...(linkedEmployeeId ? { id: { not: linkedEmployeeId } } : {}),
        },
        select: { id: true },
      });
      if (existingEmployee) {
        throw new AppError(
          HttpStatus.CONFLICT,
          ErrorCodes.VALIDATION_ERROR,
          'This email address is already registered to another employee.',
        );
      }
    }

    return userRepository.update(
      id,
      {
        ...(normalizedEmail !== undefined ? { email: normalizedEmail } : {}),
        ...(data.role !== undefined ? { role: data.role as any } : {}),
      },
      linkedEmployeeId,
    );
  }

  async setStatus(id: string, isActive: boolean) {
    await this.getById(id);
    return userRepository.update(id, { isActive });
  }

  async resetPassword(id: string, newPassword?: string) {
    await this.getById(id);

    const rawPassword = newPassword || randomBytes(6).toString('hex');
    const hashedPassword = await hashPassword(rawPassword);

    await userRepository.update(id, {
      password: hashedPassword,
      rawPassword: rawPassword,
    });

    return {
      success: true,
      temporaryPassword: rawPassword,
    };
  }
}

export const userService = new UserService();
