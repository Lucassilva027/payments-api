import type { PrismaClient } from '@prisma/client';
import { isUniqueViolation } from './payment.repository';

export type WebhookOutcome = 'applied' | 'ignored';

export interface NewWebhookEvent {
  provider: string;
  eventKey: string;
  paymentId: string | null;
  rawStatus: string;
  outcome: WebhookOutcome;
}

/** Registro das notificações já processadas (idempotência dos webhooks). */
export class WebhookEventRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async exists(provider: string, eventKey: string): Promise<boolean> {
    const event = await this.prisma.webhookEvent.findUnique({
      where: { provider_eventKey: { provider, eventKey } },
      select: { id: true },
    });
    return event !== null;
  }

  /**
   * Grava o evento. Devolve false se outro processamento simultâneo do mesmo
   * evento já o gravou (UNIQUE em provider + event_key).
   */
  async record(event: NewWebhookEvent): Promise<boolean> {
    try {
      await this.prisma.webhookEvent.create({ data: event });
      return true;
    } catch (error) {
      if (isUniqueViolation(error, 'event_key')) return false;
      throw error;
    }
  }
}
