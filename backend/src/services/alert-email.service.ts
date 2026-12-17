import { config } from '../config/env';
import { renderHotWalletLowBalanceAlert, renderSystemAlert } from '../lib/email/alert-email.templates';
import type { SystemAlertTemplateInput } from '../lib/email/alert-email.templates';
import {
  createSmtpTransporter,
  isSmtpConfigured,
  parseEmailRecipients,
} from '../lib/smtp/create-transporter';
import type { AlertPayload } from '../types/alerts';
import logger from '../utils/logger';

export interface AlertEmailService {
  sendHotWalletLowBalanceAlert(recipients: string, alert: AlertPayload): Promise<void>;
  sendSystemAlert(recipients: string, alert: SystemAlertTemplateInput): Promise<void>;
}

type SloReferenceFields = {
  sloId?: string;
  sloName?: string;
  runbookUrl?: string;
};

const extractSloReference = (alert: unknown): SloReferenceFields => {
  const source = (alert ?? {}) as Record<string, unknown>;
  const slo = (source.slo ?? {}) as Record<string, unknown>;

  const pick = (...candidates: unknown[]): string | undefined => {
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
    return undefined;
  };

  return {
    sloId: pick(source.sloId, source.slo_id, slo.id, slo.sloId),
    sloName: pick(source.sloName, source.slo_name, slo.name, slo.sloName),
    runbookUrl: pick(source.runbookUrl, source.runbook_url, slo.runbookUrl, slo.runbook_url),
  };
};

const buildSloLogMetadata = (alert: unknown): Record<string, string> => {
  const { sloId, sloName, runbookUrl } = extractSloReference(alert);
  const metadata: Record<string, string> = {};

  if (sloId) metadata.sloId = sloId;
  if (sloName) metadata.sloName = sloName;
  if (runbookUrl) metadata.runbookUrl = runbookUrl;

  return metadata;
};

export class SmtpAlertEmailService implements AlertEmailService {
  async sendHotWalletLowBalanceAlert(recipients: string, alert: AlertPayload): Promise<void> {
    const content = renderHotWalletLowBalanceAlert(alert);
    await this.sendAlertEmail(recipients, content, {
      logContext: 'hot wallet low balance',
      walletLabel: alert.walletLabel,
      ...buildSloLogMetadata(alert),
    });
  }

  async sendSystemAlert(recipients: string, alert: SystemAlertTemplateInput): Promise<void> {
    const content = renderSystemAlert(alert);
    await this.sendAlertEmail(recipients, content, {
      logContext: 'system alert',
      metric: alert.metric,
      ...buildSloLogMetadata(alert),
    });
  }

  private async sendAlertEmail(
    recipients: string,
    content: { subject: string; text: string; html: string },
    metadata: Record<string, string>,
  ): Promise<void> {
    const to = parseEmailRecipients(recipients);

    if (to.length === 0) {
      logger.warn('[AlertEmail] No valid email recipients provided', metadata);
      return;
    }

    if (!isSmtpConfigured()) {
      logger.info('[AlertEmail] SMTP not configured; alert logged for development', {
        ...metadata,
        to,
        subject: content.subject,
      });
      return;
    }

    const transporter = createSmtpTransporter();

    await transporter.sendMail({
      from: config.SMTP_FROM!,
      to: to.join(', '),
      subject: content.subject,
      text: content.text,
      html: content.html,
    });

    logger.info('[AlertEmail] Alert email sent', { ...metadata, to, subject: content.subject });
  }
}

export const alertEmailService = new SmtpAlertEmailService();
