import { Logger } from '@nestjs/common';
import type { Server } from 'http';
import type { Queue, QueueEvents, Worker } from 'bullmq';
import type { DataSource } from 'typeorm';

export interface RedisClosable {
  quit(): Promise<unknown>;
  disconnect(): void;
}

export interface ShutdownResources {
  httpServer?: Server;
  workers?: Worker[];
  queues?: Array<Queue | QueueEvents>;
  dataSource?: DataSource;
  redisClients?: RedisClosable[];
  timeoutMs?: number;
}

export class GracefulShutdownManager {
  private readonly logger = new Logger(GracefulShutdownManager.name);
  private shutdownPromise: Promise<number> | null = null;

  registerSignals(resources: ShutdownResources): void {
    const handler = (signal: NodeJS.Signals) => {
      this.logger.warn(`Received ${signal}; starting graceful shutdown`);
      void this.shutdown(resources, signal).then((code) => {
        process.exitCode = code;
        process.exit(code);
      });
    };

    process.once('SIGTERM', () => handler('SIGTERM'));
    process.once('SIGINT', () => handler('SIGINT'));
  }

  shutdown(resources: ShutdownResources, reason = 'manual'): Promise<number> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = this.execute(resources, reason);
    return this.shutdownPromise;
  }

  private async execute(resources: ShutdownResources, reason: string): Promise<number> {
    const timeoutMs = resources.timeoutMs ?? 25_000;
    const startedAt = Date.now();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      this.logger.error(`Graceful shutdown exceeded ${timeoutMs}ms (${reason}); forcing exit`);
      process.exit(1);
    }, timeoutMs);
    timer.unref();

    try {
      // 1. Stop accepting new HTTP connections and drain in-flight requests.
      if (resources.httpServer) {
        this.logger.log('[shutdown 1/4] Closing HTTP server and draining requests');
        await this.closeHttpServer(resources.httpServer);
      }

      // 2. Pause/close BullMQ workers first so no new jobs are pulled and active jobs finish/requeue.
      if (resources.workers?.length) {
        this.logger.log(`[shutdown 2/4] Closing ${resources.workers.length} BullMQ worker(s)`);
        await Promise.all(
          resources.workers.map(async (worker) => {
            await worker.pause(true);
            await worker.close();
          }),
        );
      }

      // 3. Close BullMQ queues and event listeners.
      if (resources.queues?.length) {
        this.logger.log(`[shutdown 3/4] Closing ${resources.queues.length} queue client(s)`);
        await Promise.all(resources.queues.map((q) => q.close()));
      }

      // 4. Close TypeORM DataSource and Redis connections.
      if (resources.dataSource?.isInitialized) {
        this.logger.log('[shutdown 4/4] Closing database and Redis connections');
        await resources.dataSource.destroy();
      }

      if (resources.redisClients?.length) {
        await Promise.all(
          resources.redisClients.map(async (client) => {
            try {
              await client.quit();
            } catch {
              client.disconnect();
            }
          }),
        );
      }

      const elapsedMs = Date.now() - startedAt;
      this.logger.log(`Graceful shutdown complete in ${elapsedMs}ms (${reason})`);
      return timedOut ? 1 : 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Graceful shutdown encountered error: ${message}`);
      return 1;
    } finally {
      clearTimeout(timer);
    }
  }

  private closeHttpServer(server: Server): Promise<void> {
    if (!server.listening) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }
}