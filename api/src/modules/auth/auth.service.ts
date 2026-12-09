import { addDays } from 'date-fns';
import { authRepository } from './auth.repository';
import { prisma } from '../../database/prisma';
import { isSecuritySiraExpired } from '../../common/utils/sira-expiry.util';

import { comparePassword, hashPassword } from '../../common/auth/bcrypt';
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../../common/auth/jwt';
import { AppError } from '../../common/errors/AppError';
import { ErrorCodes } from '../../common/errors/ErrorCodes';
import { HttpStatus } from '../../common/errors/HttpStatus';

import { LoginResponse } from './auth.types';

export class AuthService {
  async login(
    email: string,
    password: string,
    deviceId?: string,
    deviceInfo?: string,
  ): Promise<LoginResponse> {
    const user = await authRepository.findUserByEmail(email);

    if (!user) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.UNAUTHORIZED,
        'Invalid email or password',
      );
    }

    if (!user.isActive) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        ErrorCodes.FORBIDDEN,
        'Your account is disabled.',
      );
    }

    const passwordMatched = await comparePassword(password, user.password);

    if (!passwordMatched) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.UNAUTHORIZED,
        'Invalid email or password',
      );
    }

    const payload = {
      sub: user.id,
      tenantId: user.clientId,
      employeeId: user.employeeId,
      email: user.email,
      role: user.role,
      supervisedRole: user.supervisedRole || null,
    };

    const accessToken = signAccessToken(payload);
    const refreshToken = signRefreshToken(payload);
    const hashedRefreshToken = await hashPassword(refreshToken);

    await prisma.$transaction(async (tx) => {
      // Lock user row to prevent concurrent race conditions
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;

      if (deviceId) {
        // Single Mobile Device restriction logic
        const activeMobileSessions = await authRepository.findActiveMobileSessions(user.id, tx);
        const otherDeviceSession = activeMobileSessions.find((s: any) => s.deviceId !== deviceId);

        if (otherDeviceSession) {
          throw new AppError(
            HttpStatus.CONFLICT,
            ErrorCodes.USER_ALREADY_LOGGED_IN,
            "Your account is currently signed in on another device. Please sign out from that device, or use 'Log Out From All Devices' if you no longer have access to it.",
          );
        }

        // Revoke any previous token for this same device
        await authRepository.revokeMobileSession(user.id, deviceId, tx);

        // Create new active mobile refresh token
        await authRepository.createRefreshToken(
          {
            clientId: user.clientId,
            userId: user.id,
            tokenHash: hashedRefreshToken,
            deviceId,
            deviceInfo,
            expiresAt: addDays(new Date(), 7),
          },
          tx,
        );
      } else {
        // Web / Non-mobile login flow
        await authRepository.revokeAllRefreshTokens(user.id, tx);
        await authRepository.createRefreshToken(
          {
            clientId: user.clientId,
            userId: user.id,
            tokenHash: hashedRefreshToken,
            expiresAt: addDays(new Date(), 7),
          },
          tx,
        );
      }

      await authRepository.updateLastLogin(user.id, tx);
    });

    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        tenantId: user.clientId,
        employeeId: user.employeeId,
        email: user.email,
        role: user.role,
        supervisedRole: user.supervisedRole || null,
        firstName: (user as any).employee?.firstName || null,
        lastName: (user as any).employee?.lastName || null,
        companyName: (user as any).client?.companyName || null,
        name:
          (user as any).client?.companyName ||
          ((user as any).employee
            ? `${(user as any).employee.firstName} ${(user as any).employee.lastName}`
            : user.email.split('@')[0]),
        siraCardExpiryDate: (user as any).employee?.siraCardExpiryDate || null,
        isSiraExpired: isSecuritySiraExpired((user as any).employee),
      },
    };
  }

  async logout(userId: string, deviceId?: string): Promise<{ success: boolean }> {
    if (deviceId) {
      await authRepository.revokeMobileSession(userId, deviceId);
    } else {
      await authRepository.revokeAllRefreshTokens(userId);
    }
    return { success: true };
  }
  async refresh(refreshToken: string): Promise<LoginResponse> {
    const payload = verifyRefreshToken(refreshToken);

    const user = await authRepository.findUserById(payload.sub);

    if (!user) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.UNAUTHORIZED,
        'Invalid refresh token.',
      );
    }

    if (!user.isActive) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        ErrorCodes.FORBIDDEN,
        'Your account is disabled.',
      );
    }

    const tokens = await authRepository.findRefreshTokensByUser(user.id);

    let matched = false;

    for (const token of tokens) {
      const valid = await comparePassword(refreshToken, token.tokenHash);

      if (valid) {
        matched = true;
        break;
      }
    }

    if (!matched) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.UNAUTHORIZED,
        'Refresh token revoked.',
      );
    }

    const userPayload = {
      sub: user.id,
      tenantId: user.clientId,
      employeeId: user.employeeId,
      email: user.email,
      role: user.role,
      supervisedRole: user.supervisedRole || null,
    };

    const newAccessToken = signAccessToken(userPayload);
    const newRefreshToken = signRefreshToken(userPayload);
    const hashedRefreshToken = await hashPassword(newRefreshToken);

    await authRepository.revokeAllRefreshTokens(user.id);

    await authRepository.createRefreshToken({
      clientId: user.clientId,
      userId: user.id,
      tokenHash: hashedRefreshToken,
      expiresAt: addDays(new Date(), 7),
    });

    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      user: {
        id: user.id,
        tenantId: user.clientId,
        employeeId: user.employeeId,
        email: user.email,
        role: user.role,
        supervisedRole: user.supervisedRole || null,
        firstName: (user as any).employee?.firstName || null,
        lastName: (user as any).employee?.lastName || null,
        companyName: (user as any).client?.companyName || null,
        name: (user as any).client?.companyName ||
          ((user as any).employee
            ? `${(user as any).employee.firstName} ${(user as any).employee.lastName}`
            : user.email.split('@')[0]),
        siraCardExpiryDate: (user as any).employee?.siraCardExpiryDate || null,
        isSiraExpired: isSecuritySiraExpired((user as any).employee),
      },
    };
  }

  async getProfile(userId: string) {
    const user = await authRepository.findUserById(userId);
    if (!user) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'User not found.',
      );
    }
    const { password, ...safeUser } = user;
    return {
      ...safeUser,
      tenantId: user.clientId,
      employeeId: user.employeeId,
      email: user.email,
      role: user.role,
      supervisedRole: user.supervisedRole || null,
      firstName: (user as any).employee?.firstName || null,
      lastName: (user as any).employee?.lastName || null,
      companyName: (user as any).client?.companyName || null,
      name:
        (user as any).client?.companyName ||
        ((user as any).employee
          ? `${(user as any).employee.firstName} ${(user as any).employee.lastName}`
          : user.email.split('@')[0]),
      siraCardExpiryDate: (user as any).employee?.siraCardExpiryDate || null,
      isSiraExpired: isSecuritySiraExpired((user as any).employee),
    };
  }

  async updateProfile(userId: string, data: { email: string }) {
    const user = await authRepository.findUserById(userId);
    if (!user) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'User not found.',
      );
    }

    const normalizedEmail = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!normalizedEmail || !emailRegex.test(normalizedEmail)) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Please enter a valid email address.',
      );
    }

    let linkedEmployeeId: string | null = user.employeeId || null;
    if (!linkedEmployeeId) {
      const empByRel = await prisma.employee.findFirst({
        where: { user: { id: userId } },
        select: { id: true },
      });
      linkedEmployeeId = empByRel?.id || null;
    }

    const existingUser = await prisma.user.findFirst({
      where: {
        email: { equals: normalizedEmail, mode: 'insensitive' },
        id: { not: userId },
      },
      select: { id: true },
    });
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

    const updated = await prisma.$transaction(async (tx) => {
      if (linkedEmployeeId) {
        await tx.employee.update({
          where: { id: linkedEmployeeId },
          data: { email: normalizedEmail },
        });
      }

      return tx.user.update({
        where: { id: userId },
        data: { email: normalizedEmail },
        include: {
          client: true,
          employee: true,
        },
      });
    });

    const { password, ...safeUser } = updated;
    return safeUser;
  }

  async changePassword(
    userId: string,
    data: { currentPassword?: string; newPassword?: string },
  ) {
    if (!data.currentPassword || !data.newPassword) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Current and new password are required.',
      );
    }

    const user = await authRepository.findUserById(userId);
    if (!user) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'User not found.',
      );
    }

    const isMatch = await comparePassword(data.currentPassword, user.password);
    if (!isMatch) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.UNAUTHORIZED,
        'Invalid current password.',
      );
    }

    const hashed = await hashPassword(data.newPassword);
    await authRepository.updateUser(userId, {
      password: hashed,
    });

    return { success: true };
  }

  async logoutAllDevices(
    email: string,
    pass: string,
    deviceId?: string,
    deviceInfo?: string,
  ) {
    const user = await authRepository.findUserByEmail(email);
    if (!user) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.INVALID_CREDENTIALS,
        'Invalid email or password.',
      );
    }

    const isPassValid = await comparePassword(pass, user.password);
    if (!isPassValid) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        ErrorCodes.INVALID_CREDENTIALS,
        'Invalid email or password.',
      );
    }

    if (!user.isActive) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        ErrorCodes.FORBIDDEN,
        'Your account is disabled.',
      );
    }

    let accessToken: string | null = null;
    let refreshToken: string | null = null;
    let hashedRefreshToken: string | null = null;

    if (deviceId) {
      const payload = {
        sub: user.id,
        tenantId: user.clientId,
        employeeId: user.employeeId,
        email: user.email,
        role: user.role,
      };
      accessToken = signAccessToken(payload);
      refreshToken = signRefreshToken(payload);
      hashedRefreshToken = await hashPassword(refreshToken);
    }

    await prisma.$transaction(async (tx) => {
      // Lock user row to prevent race conditions
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;

      // Revoke ALL mobile device sessions for this user
      await authRepository.revokeMobileSession(user.id, null, tx);

      // Create new active mobile session if deviceId is provided
      if (deviceId && hashedRefreshToken) {
        await authRepository.createRefreshToken(
          {
            clientId: user.clientId,
            userId: user.id,
            tokenHash: hashedRefreshToken,
            deviceId,
            deviceInfo,
            expiresAt: addDays(new Date(), 7),
          },
          tx,
        );
      }

      await authRepository.updateLastLogin(user.id, tx);
    });

    if (deviceId && accessToken && refreshToken) {
      return {
        accessToken,
        refreshToken,
        user: {
          id: user.id,
          tenantId: user.clientId,
          employeeId: user.employeeId,
          email: user.email,
          role: user.role,
          firstName: (user as any).employee?.firstName || null,
          lastName: (user as any).employee?.lastName || null,
          companyName: (user as any).client?.companyName || null,
          name:
            (user as any).client?.companyName ||
            ((user as any).employee
              ? `${(user as any).employee.firstName} ${(user as any).employee.lastName}`
              : user.email.split('@')[0]),
        },
      };
    }

    return {
      message: 'All mobile device sessions have been revoked successfully.',
    };
  }
}

export const authService = new AuthService();
