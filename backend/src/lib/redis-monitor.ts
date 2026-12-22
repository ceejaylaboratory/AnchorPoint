import { EventEmitter } from 'events';
import type { Redis, RedisOptions } from 'ioredis';
import { config } from '../config/env';
import logger from '../utils/logger';
import { metricsService } from '../services/metrics.service';

/**
 * Sentinel event names we care about.
 */
export type SentinelEvent =
  | '+switch-master'
  | '+reboot'
  | '+sdown';

export interface SentinelEventPayload {
  event: SentinelEvent;
  /** Raw payload string from Sentinel pub/sub. */
  raw: string;
  /** Old master address (host:port) if applicable. */
  oldMaster?: string;
  /** New master address (host:port) if applicable. */
  newMaster?: string;
  /** Master name from Sentinel config. */
  masterName?: string;
  /** Failover duration in milliseconds, if derivable. */
  durationMs?: number;
  /** Timestamp when the event was observed. */
  timestamp: number;
}

export interface RedisMonitorOptions {
  /**
   * A dedicated (duplicated) Redis client used to subscribe to Sentinel
   * pub/sub channels. Must be a Sentinel-capable connection.
   */
  client: Redis;
  /**
   * Optional metrics service. Defaults to the shared `metricsService` instance.
   */
  metricsService?: Pick<typeof metricsService, 'incrementRedisFailoverEvent' | 'setRedisConnectedClients'>;
  /**
   * Optional logger. Defaults to the shared `logger`.
   */
  loggerService?: Pick<typeof logger, 'info' | 'warn' | 'error'>;
  /**
   * Master name to filter events for. Defaults to env value.
   */
  masterName?: string;
}

const SENTINEL_CHANNELS: SentinelEvent[] = ['+switch-master', '+reboot', '+sdown'];

/**
 * Parses a Sentinel pub/sub payload into a structured event.
 *
 * Sentinel payload formats:
 *  - `+switch-master`: `<master-name> <old-ip> <old-port> <new-ip> <new-port>`
 *  - `+reboot`:        `<master-name> <ip> <port>`
 *  - `+sdown`:         `<master-name> <ip> <port>`
 */
export function parseSentinelPayload(
  event: SentinelEvent,
  raw: string,
  timestamp: number = Date.now(),
): SentinelEventPayload {
  const parts = raw.trim().split(/\s+/);
  const payload: SentinelEventPayload = { event, raw, timestamp };

  if (event === '+switch-master') {
    const [masterName, oldIp, oldPort, newIp, newPort] = parts;
    payload.masterName = masterName;
    if (oldIp && oldPort) {
      payload.oldMaster = `${oldIp}:${oldPort}`;
    }
    if (newIp && newPort) {
      payload.newMaster = `${newIp}:${newPort}`;
    }
  } else {
    const [masterName, ip, port] = parts;
    payload.masterName = masterName;
    if (ip && port) {
      payload.oldMaster = `${ip}:${port}`;
    }
  }

  return payload;
}

/**
 * RedisMonitor subscribes to Sentinel pub/sub channels and reports
 * failover events via metrics and structured logs.
 */
export class RedisMonitor extends EventEmitter {
  private readonly client: Redis;
  private readonly metricsService: Pick<typeof metricsService, 'incrementRedisFailoverEvent' | 'setRedisConnectedClients'>;
  private readonly loggerService: Pick<typeof logger, 'info' | 'warn' | 'error'>;
  private readonly masterName?: string;
  private started = false;
  private readonly messageHandler: (channel: string, message: string) => void;
  private readonly errorHandler: (err: Error) => void;

  constructor(options: RedisMonitorOptions) {
    super();
    this.client = options.client;
    this.metricsService = options.metricsService ?? metricsService;
    this.loggerService = options.loggerService ?? logger;
    this.masterName = options.masterName ?? config.REDIS_SENTINEL_MASTER_NAME;

    this.messageHandler = (channel: string, message: string) => {
      this.handleMessage(channel, message);
    };
    this.errorHandler = (err: Error) => {
      this.loggerService.error('Redis monitor subscription error', {
        error: err.message,
      });
    };
  }

  /**
   * Returns true when Sentinel monitoring is enabled via env config.
   */
  static isEnabled(): boolean {
    return Boolean(config.REDIS_SENTINEL_ENABLED) && Boolean(config.REDIS_SENTINELS);
  }

  /**
   * Starts listening for Sentinel events. Idempotent.
   */
  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;

    this.client.on('message', this.messageHandler);
    this.client.on('error', this.errorHandler);

    try {
      await this.client.subscribe(...SENTINEL_CHANNELS);
      this.loggerService.info('Redis Sentinel monitor started', {
        channels: SENTINEL_CHANNELS,
        masterName: this.masterName,
      });
    } catch (err) {
      this.started = false;
      this.client.removeListener('message', this.messageHandler);
      this.client.removeListener('error', this.errorHandler);
      this.loggerService.error('Failed to subscribe to Sentinel channels', {
        error: (err as Error).message,
      });
      throw err;
    }
  }

  /**
   * Stops listening for Sentinel events. Idempotent.
   */
  async stop(): Promise<void> {
    if (!this.started) {
      return;
    }
    this.started = false;

    this.client.removeListener('message', this.messageHandler);
    this.client.removeListener('error', this.errorHandler);

    try {
      await this.client.unsubscribe(...SENTINEL_CHANNELS);
    } catch (err) {
      this.loggerService.warn('Failed to unsubscribe from Sentinel channels', {
        error: (err as Error).message,
      });
    }

    this.loggerService.info('Redis Sentinel monitor stopped');
  }

  /**
   * Reports the current number of connected clients as a gauge.
   * Safe to call periodically.
   */
  async reportConnectedClients(): Promise<void> {
    try {
      const info = await this.client.info('clients');
      const match = /connected_clients:(\d+)/.exec(info);
      if (match) {
        const connected = Number.parseInt(match[1], 10);
        this.metricsService.setRedisConnectedClients(connected);
      }
    } catch (err) {
      this.loggerService.warn('Failed to read connected clients from Redis', {
        error: (err as Error).message,
      });
    }
  }

  private handleMessage(channel: string, message: string): void {
    if (!SENTINEL_CHANNELS.includes(channel as SentinelEvent)) {
      return;
    }

    const event = channel as SentinelEvent;
    const payload = parseSentinelPayload(event, message);

    // Filter by master name when configured.
    if (this.masterName && payload.masterName && payload.masterName !== this.masterName) {
      return;
    }

    this.metricsService.incrementRedisFailoverEvent(
      event,
      payload.oldMaster ?? '',
      payload.newMaster ?? '',
    );

    if (event === '+switch-master') {
      this.loggerService.info('Redis master failover detected', {
        event,
        masterName: payload.masterName,
        oldMaster: payload.oldMaster,
        newMaster: payload.newMaster,
        durationMs: payload.durationMs,
      });
    } else if (event === '+sdown') {
      this.loggerService.warn('Redis master marked subjectively down', {
        event,
        masterName: payload.masterName,
        address: payload.oldMaster,
      });
    } else {
      this.loggerService.info('Redis Sentinel reboot event', {
        event,
        masterName: payload.masterName,
        address: payload.oldMaster,
      });
    }

    this.emit('event', payload);
    this.emit(event, payload);
  }
}
