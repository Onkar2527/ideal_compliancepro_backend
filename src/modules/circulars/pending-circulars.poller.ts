import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Cron } from '@nestjs/schedule';
import { Queue } from 'bullmq';
import { DatabaseService } from '../../core/database/database.service';

@Injectable()
export class PendingCircularsPollerService implements OnModuleInit {
  private readonly logger = new Logger(PendingCircularsPollerService.name);
  private isTicking = false;
  private readonly batchSize = Math.max(1, parseInt(process.env.PENDING_BATCH_SIZE || '5', 10));
  private readonly maxQueued = Math.max(5, parseInt(process.env.PENDING_MAX_QUEUED || '10', 10));

  constructor(
    private readonly db: DatabaseService,
    @InjectQueue('circulars') private readonly circularsQueue: Queue,
  ) {}

  onModuleInit() {
    if (String(process.env.AUTO_QUEUE_PENDING || 'false').trim().toLowerCase() !== 'true') {
      this.logger.log('Auto pending-circulars poller is disabled (set AUTO_QUEUE_PENDING=true to enable).');
      return;
    }
    this.logger.log(
      `Auto pending-circulars poller enabled (batchSize=${this.batchSize}, maxQueued=${this.maxQueued}).`,
    );
    // Initial run shortly after server startup
    setTimeout(() => {
      void this.queuePendingCirculars();
    }, 5000);
  }

  @Cron('*/30 * * * * *')
  async handleCron() {
    if (String(process.env.AUTO_QUEUE_PENDING || 'false').trim().toLowerCase() !== 'true') {
      return;
    }
    await this.queuePendingCirculars();
  }

  private async queuePendingCirculars(): Promise<void> {
    if (this.isTicking) return;
    this.isTicking = true;

    try {
      const [waiting, active] = await Promise.all([
        this.circularsQueue.getWaitingCount(),
        this.circularsQueue.getActiveCount(),
      ]);

      if (waiting + active >= this.maxQueued) {
        return;
      }

      const availableSlots = Math.min(this.batchSize, this.maxQueued - (waiting + active));
      if (availableSlots <= 0) return;

      // When queue is completely idle, also recover stuck QUEUED / PROCESSING circulars with no tasks
      const queueIsIdle = waiting === 0 && active === 0;
      const targetStatuses = queueIsIdle ? `('PENDING', 'QUEUED', 'PROCESSING')` : `('PENDING')`;

      const res = await this.db.query(
        `
        SELECT c.id, c.reference_no, c.pdf_url, c.ai_processing_status, a.name AS authority
        FROM circular c
        LEFT JOIN authority a ON a.id = c.authority_id
        WHERE c.ai_processing_status IN ${targetStatuses}
          AND c.pdf_url IS NOT NULL
          AND TRIM(c.pdf_url) <> ''
          AND COALESCE(c.is_withdrawn, false) = false
          AND NOT EXISTS (
            SELECT 1 FROM compliance_task t WHERE t.circular_id = c.id
          )
        ORDER BY c.id ASC
        LIMIT $1
        `,
        [availableSlots],
      );

      if (res.rows.length === 0) return;

      for (const row of res.rows) {
        const fileUrls = String(row.pdf_url || '')
          .split(',')
          .map((u) => u.trim())
          .filter(Boolean);

        if (fileUrls.length === 0) continue;

        const prevStatus = String(row.ai_processing_status || 'PENDING').toUpperCase();
        // Atomically mark PROCESSING before pushing to Redis to prevent duplicate queuing
        const locked = await this.db.query(
          `UPDATE circular
           SET ai_processing_status = 'PROCESSING'
           WHERE id = $1 AND ai_processing_status IN ('PENDING', 'QUEUED', 'PROCESSING')
           RETURNING id`,
          [row.id],
        );

        if (locked.rowCount === 0) continue;

        const jobId = `auto-pending-${row.id}`;
        // If an old failed/stalled job with the same jobId exists, remove it so BullMQ accepts the retry
        try {
          const existingJob = await this.circularsQueue.getJob(jobId);
          if (existingJob) {
            const state = await existingJob.getState();
            if (state === 'failed' || state === 'completed') {
              await existingJob.remove();
            } else if (state === 'waiting' || state === 'active' || state === 'delayed') {
              continue;
            }
          }
        } catch {
          // ignore lookup errors and proceed to enqueue
        }

        await this.circularsQueue.add(
          'processCircularFiles',
          { circularId: Number(row.id), fileUrls },
          {
            jobId,
            removeOnComplete: true,
            removeOnFail: false,
          },
        );

        this.logger.log(
          `${prevStatus === 'PENDING' ? 'Auto-queued pending' : `Recovered stuck (${prevStatus})`} circular #${row.id} [${row.authority || 'Unknown'}] ${row.reference_no || ''}`,
        );
      }
    } catch (err: any) {
      this.logger.error(`Error in pending-circulars poller: ${err?.message}`);
    } finally {
      this.isTicking = false;
    }
  }
}
