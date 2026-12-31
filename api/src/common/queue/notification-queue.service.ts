import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { redisConfig } from '../../config/redis.config';
import { logger } from '../logger/logger';
import { processCompletedPatrolNotification } from '../../workers/notification-worker';

export const COMPLETED_PATROL_QUEUE_NAME = 'completed-patrol-notifications';
export const SHIFT_COMPLETION_QUEUE_NAME = 'shift-completion-notifications';

export interface ShiftCompletionQueuePayload {
  jobId: string;
  attendanceId: string;
  clientId: string;
  expectedCheckOutAt: string;
  delayMs: number;
}

export class NotificationQueueService {
  private queue: Queue | null = null;
  private shiftQueue: Queue | null = null;
  private redisConnection: Redis | null = null;

  constructor() {
    try {
      if (redisConfig.url) {
        this.redisConnection = new Redis(redisConfig.url, {
          maxRetriesPerRequest: null,
          lazyConnect: true,
        });

        this.queue = new Queue(COMPLETED_PATROL_QUEUE_NAME, {
          connection: this.redisConnection as any,
          defaultJobOptions: {
            attempts: 3,
            backoff: {
              type: 'exponential',
              delay: 5000,
            },
            removeOnComplete: 100,
            removeOnFail: 500,
          },
        });

        this.shiftQueue = new Queue(SHIFT_COMPLETION_QUEUE_NAME, {
          connection: this.redisConnection as any,
          defaultJobOptions: {
            attempts: 3,
            backoff: {
              type: 'exponential',
              delay: 5000,
            },
            removeOnComplete: 200,
            removeOnFail: 500,
          },
        });
        logger.info(`🔄 Redis Notification Queue initialized on: ${redisConfig.url}`);
      }
    } catch (err: any) {
      logger.warn(`⚠️ Redis queue initialization error: ${err.message}. Falling back to async/persistent handler.`);
    }
  }

  async enqueueCompletedPatrol(patrolSessionId: string, clientId: string): Promise<void> {
    try {
      if (this.queue) {
        await this.queue.add('send-completed-patrol-email', {
          patrolSessionId,
          clientId,
        });
        logger.info(`📥 Queued completed patrol notification job for session ${patrolSessionId}`);
        return;
      }
    } catch (err: any) {
      logger.warn(`⚠️ Failed to push job to Redis queue: ${err.message}. Running async fallback process.`);
    }

    // Async non-blocking fallback execution if Redis Queue unavailable
    setImmediate(() => {
      processCompletedPatrolNotification(patrolSessionId, clientId).catch((err) => {
        logger.error(`❌ Notification worker process failed: ${err.message}`);
      });
    });
  }

  async enqueueShiftCompletionReport(payload: ShiftCompletionQueuePayload): Promise<string | null> {
    const checkOutMs = new Date(payload.expectedCheckOutAt).getTime();
    const deterministicJobId = `shift-completion-${payload.attendanceId}-${isNaN(checkOutMs) ? Date.now() : checkOutMs}`;
    const delay = Math.max(0, Math.round(payload.delayMs));

    try {
      if (this.shiftQueue) {
        const job = await this.shiftQueue.add(
          'send-shift-completion-report',
          {
            jobId: payload.jobId,
            attendanceId: payload.attendanceId,
            clientId: payload.clientId,
            expectedCheckOutAt: payload.expectedCheckOutAt,
          },
          {
            delay,
            jobId: deterministicJobId,
            attempts: 3,
            backoff: {
              type: 'exponential',
              delay: 5000,
            },
          },
        );
        logger.info(
          `📥 Queued delayed shift completion email job ${job.id || deterministicJobId} for attendance ${payload.attendanceId} (delay=${delay}ms)`,
        );
        return job.id || deterministicJobId;
      }
    } catch (err: any) {
      logger.warn(
        `⚠️ Failed to push shift completion job to Redis queue: ${err.message}. PostgreSQL scheduler will pick it up at due time.`,
      );
    }

    // Persistent DB row + background sweeper handles delivery at dueAt without sending early.
    return null;
  }

  async close(): Promise<void> {
    try {
      await Promise.all([
        this.queue?.close(),
        this.shiftQueue?.close(),
        this.redisConnection?.quit(),
      ]);
    } catch {
      // ignore close errors
    }
  }
}

export const notificationQueueService = new NotificationQueueService();
