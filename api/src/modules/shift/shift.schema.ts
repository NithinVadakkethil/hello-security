import { z } from 'zod';
import { normalizeTimeInput, isTimeWithinShift } from '../mandatory-patrol/mandatory-patrol.util';

const timeInputSchema = z
  .string()
  .nullable()
  .optional()
  .transform((val, ctx) => {
    if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
      return null;
    }
    const normalized = normalizeTimeInput(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must be a valid time (e.g. 11:00, 18:00, or 11)',
      });
      return z.NEVER;
    }
    return normalized;
  });

const requiredTimeSchema = z
  .string()
  .transform((val, ctx) => {
    const normalized = normalizeTimeInput(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must be a valid time (e.g. 08:00, 20:00, or 8)',
      });
      return z.NEVER;
    }
    return normalized;
  });

const optionalRequiredTimeSchema = z
  .string()
  .optional()
  .transform((val, ctx) => {
    if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
      return undefined;
    }
    const normalized = normalizeTimeInput(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must be a valid time (e.g. 08:00, 20:00, or 8)',
      });
      return z.NEVER;
    }
    return normalized;
  });

export const mandatoryPatrolConfigSchema = z.object({
  id: z.string().optional(),
  sequence: z.number().int().positive().optional(),
  requiredTime: requiredTimeSchema,
  windowBefore: z.number().int().min(1).max(120).optional().default(15),
  windowAfter: z.number().int().min(1).max(120).optional().default(15),
});

export const createShiftSchema = z
  .object({
    name: z.string().min(2).max(100),

    startTime: requiredTimeSchema,
    endTime: requiredTimeSchema,

    mandatoryPatrols: z.array(mandatoryPatrolConfigSchema).optional(),

    mandatoryPatrol1Time: timeInputSchema,
    mandatoryPatrol1WindowBefore: z.number().int().min(1).max(120).optional(),
    mandatoryPatrol1WindowAfter: z.number().int().min(1).max(120).optional(),

    mandatoryPatrol2Time: timeInputSchema,
    mandatoryPatrol2WindowBefore: z.number().int().min(1).max(120).optional(),
    mandatoryPatrol2WindowAfter: z.number().int().min(1).max(120).optional(),

    description: z.string().optional(),
  })
  .refine((data) => data.startTime !== data.endTime, {
    message: 'Start time and end time cannot be the same.',
    path: ['endTime'],
  })
  .superRefine((data, ctx) => {
    let patrolsToCheck: Array<{ requiredTime: string; path: (string | number)[] }> = [];

    if (data.mandatoryPatrols && data.mandatoryPatrols.length > 0) {
      patrolsToCheck = data.mandatoryPatrols.map((p, idx) => ({
        requiredTime: p.requiredTime,
        path: ['mandatoryPatrols', idx, 'requiredTime'],
      }));
    } else {
      if (data.mandatoryPatrol1Time) {
        patrolsToCheck.push({ requiredTime: data.mandatoryPatrol1Time, path: ['mandatoryPatrol1Time'] });
      }
      if (data.mandatoryPatrol2Time) {
        patrolsToCheck.push({ requiredTime: data.mandatoryPatrol2Time, path: ['mandatoryPatrol2Time'] });
      }
    }

    const seenTimes = new Set<string>();
    for (const p of patrolsToCheck) {
      if (seenTimes.has(p.requiredTime)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate mandatory patrol time: ${p.requiredTime}`,
          path: p.path,
        });
      }
      seenTimes.add(p.requiredTime);

      if (data.startTime && data.endTime) {
        if (!isTimeWithinShift(p.requiredTime, data.startTime, data.endTime)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Mandatory patrol time ${p.requiredTime} falls outside shift operational hours (${data.startTime} - ${data.endTime})`,
            path: p.path,
          });
        }
      }
    }
  });

export const updateShiftSchema = z
  .object({
    name: z.string().min(2).max(100).optional(),

    startTime: optionalRequiredTimeSchema,
    endTime: optionalRequiredTimeSchema,

    mandatoryPatrols: z.array(mandatoryPatrolConfigSchema).optional(),

    mandatoryPatrol1Time: timeInputSchema,
    mandatoryPatrol1WindowBefore: z.number().int().min(1).max(120).optional(),
    mandatoryPatrol1WindowAfter: z.number().int().min(1).max(120).optional(),

    mandatoryPatrol2Time: timeInputSchema,
    mandatoryPatrol2WindowBefore: z.number().int().min(1).max(120).optional(),
    mandatoryPatrol2WindowAfter: z.number().int().min(1).max(120).optional(),

    description: z.string().optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (data) => {
      if (data.startTime && data.endTime) {
        return data.startTime !== data.endTime;
      }
      return true;
    },
    {
      message: 'Start time and end time cannot be the same.',
      path: ['endTime'],
    },
  )
  .superRefine((data, ctx) => {
    let patrolsToCheck: Array<{ requiredTime: string; path: (string | number)[] }> = [];

    if (data.mandatoryPatrols && data.mandatoryPatrols.length > 0) {
      patrolsToCheck = data.mandatoryPatrols.map((p, idx) => ({
        requiredTime: p.requiredTime,
        path: ['mandatoryPatrols', idx, 'requiredTime'],
      }));
    } else {
      if (data.mandatoryPatrol1Time) {
        patrolsToCheck.push({ requiredTime: data.mandatoryPatrol1Time, path: ['mandatoryPatrol1Time'] });
      }
      if (data.mandatoryPatrol2Time) {
        patrolsToCheck.push({ requiredTime: data.mandatoryPatrol2Time, path: ['mandatoryPatrol2Time'] });
      }
    }

    const seenTimes = new Set<string>();
    for (const p of patrolsToCheck) {
      if (seenTimes.has(p.requiredTime)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate mandatory patrol time: ${p.requiredTime}`,
          path: p.path,
        });
      }
      seenTimes.add(p.requiredTime);

      if (data.startTime && data.endTime) {
        if (!isTimeWithinShift(p.requiredTime, data.startTime, data.endTime)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Mandatory patrol time ${p.requiredTime} falls outside shift operational hours (${data.startTime} - ${data.endTime})`,
            path: p.path,
          });
        }
      }
    }
  });
