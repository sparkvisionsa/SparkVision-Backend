import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Worker } from "bullmq";
import IORedis from "ioredis";
import { HelperToolsRecordingsService } from "./helper-tools-recordings.service";
import { HELPER_RECORDING_QUEUE } from "./helper-tools.types";
import { skipStartupMaintenance } from "@/server/startup-maintenance";

@Injectable()
export class HelperRecordingWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HelperRecordingWorker.name);
  private worker?: Worker;
  private reconcileTimer?: NodeJS.Timeout;

  constructor(@Inject(HelperToolsRecordingsService) private readonly recordings: HelperToolsRecordingsService) {}

  onModuleInit() {
    const standaloneProcess = process.env.RECORDING_WORKER_STANDALONE_PROCESS === "true";
    if (!standaloneProcess && process.env.RECORDING_WORKER_EMBEDDED?.toLowerCase() === "false") {
      this.logger.log("Embedded recording worker is disabled.");
      return;
    }
    if (!standaloneProcess && skipStartupMaintenance()) {
      this.logger.log("startup maintenance skipped (MV_SKIP_STARTUP_MAINTENANCE=1): embedded recording worker");
      return;
    }
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) throw new Error("REDIS_URL must be set to run the recording worker.");
    const connection = new IORedis(redisUrl, {
      maxRetriesPerRequest: null,
      retryStrategy: (attempt) => Math.min(attempt * 1000, 30_000),
    });
    let redisWarningShown = false;
    const reportUnavailable = () => {
      if (redisWarningShown) return;
      redisWarningShown = true;
      this.logger.warn("Redis is unavailable; the recording worker will resume when Redis reconnects.");
    };
    connection.on("error", reportUnavailable);
    connection.on("ready", () => {
      if (redisWarningShown) this.logger.log("Redis reconnected; recording worker is ready.");
      redisWarningShown = false;
    });
    this.worker = new Worker(HELPER_RECORDING_QUEUE, async (job) => {
      await this.recordings.processRecording(String(job.data.recordingId), job.attemptsMade >= Number(job.opts.attempts ?? 1) - 1);
    }, {
      connection,
      concurrency: Math.max(1, Number(process.env.RECORDING_WORKER_CONCURRENCY) || 1),
    });
    this.worker.on("error", reportUnavailable);
    this.worker.on("failed", (job, error) => this.logger.error(`Recording job ${job?.id ?? "unknown"} failed: ${error.message}`));
    void this.worker.waitUntilReady()
      .then(async () => {
        this.logger.log("Recording worker is ready.");
        await this.recordings.requeueProcessingRecordings();
        this.reconcileTimer = setInterval(() => void this.recordings.requeueProcessingRecordings(), 5 * 60_000);
        this.reconcileTimer.unref();
      })
      .catch(reportUnavailable);
  }

  async onModuleDestroy() {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    await this.worker?.close();
  }
}
