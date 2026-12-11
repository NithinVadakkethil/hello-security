import { randomBytes } from 'crypto';

import { EmployeeStatus, Prisma } from '@prisma/client';

import { hashPassword } from '../../common/auth/bcrypt';
import { AppError } from '../../common/errors/AppError';
import { ErrorCodes } from '../../common/errors/ErrorCodes';
import { HttpStatus } from '../../common/errors/HttpStatus';
import { prisma } from '../../database/prisma';

import { ENTITY } from '../../common/constants/entities';
import { PREFIX } from '../../common/constants/prefixes';
import { counterService } from '../../common/counter/counter.service';
import { generateCode } from '../../common/utils/code-generator';

import { saveBase64Image } from '../../common/utils/file-upload.util';
import { isSiraRequiredForRole } from '../../common/utils/sira-expiry.util';
import { validateEmiratesId } from '../../common/utils/emirates-id.util';

import { employeeRepository } from './employee.repository';
import { CreateEmployeeDto, UpdateEmployeeDto } from './employee.types';
import { CurrentUser } from '../../common/auth/current-user';
import { getSupervisorScope } from '../../common/auth/supervisor-scope';
import { assertTenantAccess } from '../../common/auth/tenant-access';

export class EmployeeService {
  async create(clientId: string, dto: CreateEmployeeDto) {
    // Validate Employee Creation Limit
    const client = await prisma.client.findUnique({
      where: { id: clientId },
      select: { maxEmployees: true },
    });

    if (client && client.maxEmployees !== null && client.maxEmployees !== undefined) {
      const currentCount = await prisma.employee.count({
        where: { clientId },
      });

      if (currentCount >= client.maxEmployees) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.VALIDATION_ERROR,
          `Employee creation limit reached. Maximum allowed: ${client.maxEmployees}. Current count: ${currentCount}.`,
        );
      }
    }

    // Normalize and check duplicate employee/user email case-insensitively
    const normalizedEmail = dto.email ? dto.email.trim().toLowerCase() : undefined;
    if (normalizedEmail) {
      const existingEmployee = await employeeRepository.findByEmail(normalizedEmail);

      if (existingEmployee) {
        throw new AppError(
          HttpStatus.CONFLICT,
          ErrorCodes.VALIDATION_ERROR,
          'This email address is already registered to another employee. Please use a different email address.',
        );
      }

      const existingUser = await prisma.user.findFirst({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
        },
        select: { id: true },
      });

      if (existingUser) {
        throw new AppError(
          HttpStatus.CONFLICT,
          ErrorCodes.VALIDATION_ERROR,
          'This email address is already registered to another employee. Please use a different email address.',
        );
      }
    }

    // Validate and check duplicate Emirates ID if provided
    let normalizedEmiratesId: string | null = null;
    if (dto.emiratesId) {
      const validation = validateEmiratesId(dto.emiratesId);
      if (!validation.valid) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          ErrorCodes.VALIDATION_ERROR,
          validation.error || 'Invalid Emirates ID.',
        );
      }
      normalizedEmiratesId = validation.normalized || null;

      if (normalizedEmiratesId) {
        const existingActiveWithEid = await prisma.employee.findFirst({
          where: {
            clientId,
            emiratesId: normalizedEmiratesId,
            status: EmployeeStatus.ACTIVE,
          },
        });

        if (existingActiveWithEid) {
          throw new AppError(
            HttpStatus.CONFLICT,
            ErrorCodes.VALIDATION_ERROR,
            'An active employee with this Emirates ID already exists in this organization.',
          );
        }
      }
    }

    // Process SIRA Card images if provided (SECURITY or SUPERVISOR role)
    let siraCardFrontImage: string | null = null;
    let siraCardBackImage: string | null = null;

    if (isSiraRequiredForRole(dto.role)) {
      if (dto.siraCardFrontImage) {
        siraCardFrontImage = await saveBase64Image(dto.siraCardFrontImage, 'sira-front');
      }
      if (dto.siraCardBackImage) {
        siraCardBackImage = await saveBase64Image(dto.siraCardBackImage, 'sira-back');
      }
    }

    // Generate employee number
    const empCount = await prisma.employee.count({ where: { clientId } });
    if (empCount === 0) {
      await prisma.counter.upsert({
        where: {
          entity_clientId: {
            entity: ENTITY.EMPLOYEE,
            clientId,
          },
        },
        update: { value: 0 },
        create: {
          entity: ENTITY.EMPLOYEE,
          clientId,
          value: 0,
        },
      });
    }

    let sequence = await counterService.next(ENTITY.EMPLOYEE, clientId);
    let employeeNumber = generateCode(PREFIX.EMPLOYEE, sequence);

    let existingEmpCode = await prisma.employee.findFirst({ where: { clientId, employeeNumber } });

    while (existingEmpCode) {
      sequence = await counterService.next(ENTITY.EMPLOYEE, clientId);
      employeeNumber = generateCode(PREFIX.EMPLOYEE, sequence);
      existingEmpCode = await prisma.employee.findFirst({ where: { clientId, employeeNumber } });
    }

    // Generate temporary password
    const temporaryPassword = randomBytes(6).toString('hex');

    if (dto.role === 'SUPERVISOR' && !dto.supervisedRole) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Supervised operational role is required when creating a Supervisor.',
      );
    }

    const hashedPassword = await hashPassword(temporaryPassword);

    const employee = await prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const createdEmployee = await tx.employee.create({
          data: {
            clientId,
            employeeNumber,

            firstName: dto.firstName,
            lastName: dto.lastName || null,

            email: normalizedEmail,
            phone: dto.phone,
            emiratesId: normalizedEmiratesId,

            designation: dto.designation,
            companyName: dto.companyName || null,
            role: dto.role,
            supervisedRole: dto.role === 'SUPERVISOR' ? (dto.supervisedRole || null) : null,

            joiningDate: dto.joiningDate,
            siraCardExpiryDate: isSiraRequiredForRole(dto.role) ? (dto.siraCardExpiryDate || null) : null,
            siraCardFrontImage: isSiraRequiredForRole(dto.role) ? siraCardFrontImage : null,
            siraCardBackImage: isSiraRequiredForRole(dto.role) ? siraCardBackImage : null,

            identificationMethod: dto.identificationMethod,
          },
        });

        if (normalizedEmail) {
          await tx.user.create({
            data: {
              clientId,
              employeeId: createdEmployee.id,
              email: normalizedEmail,
              password: hashedPassword,
              rawPassword: temporaryPassword,
              role: dto.role,
              supervisedRole: dto.role === 'SUPERVISOR' ? (dto.supervisedRole || null) : null,
            },
          });
        }

        return createdEmployee;
      },
    );

    return {
      employee,
      temporaryPassword: normalizedEmail ? temporaryPassword : null,
    };
  }

  async list(clientId: string, status?: EmployeeStatus | 'ALL', user?: CurrentUser, search?: string) {
    const scope = user?.role === 'SUPERVISOR' ? getSupervisorScope(user) : null;
    return employeeRepository.list(clientId, status, scope, search);
  }

  async get(id: string, user?: CurrentUser) {
    const employee = await employeeRepository.findById(id);

    if (!employee) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        ErrorCodes.NOT_FOUND,
        'Employee not found.',
      );
    }

    await assertTenantAccess(
      user,
      employee.clientId,
      'Access denied. Employee does not belong to your organization.',
    );

    return employee;
  }

  async update(id: string, dto: UpdateEmployeeDto, user?: CurrentUser) {
    const existing = await this.get(id, user);

    // Strip email from dto to ensure email remains immutable after creation
    const { email, ...cleanDto } = dto as any;

    const targetRole = cleanDto.role !== undefined ? cleanDto.role : existing.role;
    if (targetRole === 'SUPERVISOR' && cleanDto.supervisedRole === null && !existing.supervisedRole) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        ErrorCodes.VALIDATION_ERROR,
        'Supervised operational role is required for Supervisor.',
      );
    }

    if (targetRole !== 'SUPERVISOR') {
      cleanDto.supervisedRole = null;
    }

    if (!isSiraRequiredForRole(targetRole) && cleanDto.role !== undefined) {
      cleanDto.siraCardExpiryDate = null;
      cleanDto.siraCardFrontImage = null;
      cleanDto.siraCardBackImage = null;
    }

    if (cleanDto.siraCardFrontImage) {
      cleanDto.siraCardFrontImage = await saveBase64Image(cleanDto.siraCardFrontImage, 'sira-front');
    }
    if (cleanDto.siraCardBackImage) {
      cleanDto.siraCardBackImage = await saveBase64Image(cleanDto.siraCardBackImage, 'sira-back');
    }

    // Validate Emirates ID if provided in update
    if (cleanDto.emiratesId !== undefined) {
      if (!cleanDto.emiratesId || cleanDto.emiratesId.trim() === '') {
        cleanDto.emiratesId = null;
      } else {
        const validation = validateEmiratesId(cleanDto.emiratesId);
        if (!validation.valid) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            ErrorCodes.VALIDATION_ERROR,
            validation.error || 'Invalid Emirates ID.',
          );
        }
        cleanDto.emiratesId = validation.normalized || null;
      }
    }

    const targetStatus = cleanDto.status !== undefined ? cleanDto.status : existing.status;
    const targetEmiratesId =
      cleanDto.emiratesId !== undefined ? cleanDto.emiratesId : existing.emiratesId;

    if (targetStatus === EmployeeStatus.ACTIVE && targetEmiratesId) {
      const existingActiveWithEid = await prisma.employee.findFirst({
        where: {
          clientId: existing.clientId,
          emiratesId: targetEmiratesId,
          status: EmployeeStatus.ACTIVE,
          id: { not: id },
        },
      });

      if (existingActiveWithEid) {
        throw new AppError(
          HttpStatus.CONFLICT,
          ErrorCodes.VALIDATION_ERROR,
          'An active employee with this Emirates ID already exists in this organization.',
        );
      }
    }

    return prisma.$transaction(async (tx) => {
      const updatedEmp = await tx.employee.update({
        where: { id },
        data: cleanDto,
        include: { user: true },
      });

      if (existing.user) {
        await tx.user.update({
          where: { id: existing.user.id },
          data: {
            role: updatedEmp.role,
            supervisedRole: updatedEmp.supervisedRole,
          },
        });
      }

      return updatedEmp;
    });
  }

  async activate(id: string, user?: CurrentUser) {
    await this.get(id, user);

    await prisma.$transaction(async (tx) => {
      await tx.employee.update({
        where: { id },
        data: {
          status: 'ACTIVE',
        },
      });

      await tx.user.updateMany({
        where: {
          employeeId: id,
        },
        data: {
          isActive: true,
        },
      });
    });

    return {
      message: 'Employee activated successfully.',
    };
  }

  async deactivate(id: string, user?: CurrentUser) {
    await this.get(id, user);

    await prisma.$transaction(async (tx) => {
      await tx.employee.update({
        where: { id },
        data: {
          status: 'INACTIVE',
        },
      });

      await tx.user.updateMany({
        where: {
          employeeId: id,
        },
        data: {
          isActive: false,
        },
      });
    });

    return {
      message: 'Employee deactivated successfully.',
    };
  }

  async delete(id: string, user?: CurrentUser) {
    await this.get(id, user);

    return employeeRepository.delete(id);
  }
}

export const employeeService = new EmployeeService();
