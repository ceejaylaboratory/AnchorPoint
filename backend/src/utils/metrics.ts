import { metricsService } from '../services/metrics.service';

/**
 * Narrow counter facades over the shared {@link metricsService}, so callers can
 * record a security/abuse event without depending on the whole service. Every
 * sample lands in the one registry served by `/metrics`.
 */
export const authFailuresTotal = {
  inc: ({ reason }: { reason: string }): void => metricsService.incrementAuthFailure(reason),
};

export const webhookRejectsTotal = {
  inc: ({ reason }: { reason: string }): void => metricsService.incrementWebhookReject(reason),
};

export const metrics = {
  incrementAuthFailures: (reason: string): void => metricsService.incrementAuthFailure(reason),
};
