import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { BotInstanceStore } from '../instances/bot-instance.store';
import {
  OpenWaApiClient,
  mapOpenWaStatus,
} from '../whatsapp-clients/openwa-api.client';
import {
  OPENWA_PROVIDER,
  openWaProviderId,
  runInOpenWaContext,
} from '../whatsapp-clients/openwa-context';
import { BotGatewayService } from './bot-gateway.service';
import { normalizeOpenWaEvent, type OpenWaEvent } from './openwa-webhook';

const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

export type OpenWaInboundResult =
  | 'received'
  | 'ignored'
  | 'duplicate'
  | 'unknown_session'
  | 'status_updated';

/**
 * Handles signed OpenWA webhook deliveries for every registered session.
 *
 * A session is accepted only when it has a BotWhatsappInstance row
 * (provider=openwa, providerId=openwa:<sessionId>); anything else is dropped,
 * so a session created on the gateway by hand cannot reach the bot.
 */
@Injectable()
export class OpenWaInboundService {
  private readonly logger = new Logger(OpenWaInboundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: BotInstanceStore,
    private readonly openWa: OpenWaApiClient,
    private readonly gateway: BotGatewayService,
    private readonly config: ConfigService,
  ) {}

  async handle(event: OpenWaEvent): Promise<OpenWaInboundResult> {
    const sessionId = event?.sessionId;
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId))
      return 'ignored';

    const instance = await this.prisma.botWhatsappInstance.findUnique({
      where: {
        provider_providerId: {
          provider: OPENWA_PROVIDER,
          providerId: openWaProviderId(sessionId),
        },
      },
      select: { id: true, gatewayUrl: true },
    });
    if (!instance) {
      this.logger.warn(`OpenWA event for unregistered session ${sessionId}`);
      return 'unknown_session';
    }

    if (event.event === 'session.status') {
      await this.updateStatus(instance, sessionId, event.data?.status);
      return 'status_updated';
    }

    const incoming = await normalizeOpenWaEvent(event, sessionId, (lid) =>
      this.openWa.resolvePhone(sessionId, lid),
    );
    if (!incoming) return 'ignored';

    // Survives restarts: the archive keeps every inbound provider id. The
    // in-memory guard in BotGatewayService still covers concurrent retries.
    const providerMessageId = incoming.payload.data?.id;
    if (!providerMessageId) return 'ignored';
    const seen = await this.prisma.botChatMessage.findFirst({
      where: { providerMessageId },
      select: { id: true },
    });
    if (seen) return 'duplicate';

    this.openWa.rememberContactSession(incoming.phone, sessionId);
    runInOpenWaContext({ sessionId }, () =>
      this.gateway.processGatewayMessage(
        incoming.payload,
        (_descriptor, _id, mimeType) =>
          this.openWa.downloadChatMedia(
            sessionId,
            incoming.chatId,
            incoming.messageId,
            mimeType ?? 'application/octet-stream',
            incoming.filename,
          ),
      ),
    ).catch((error: unknown) =>
      this.logger.error(
        `OpenWA message processing failed for session ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    );
    return 'received';
  }

  private async updateStatus(
    instance: { id: string; gatewayUrl: string | null },
    sessionId: string,
    rawStatus: unknown,
  ): Promise<void> {
    const status = mapOpenWaStatus(
      typeof rawStatus === 'string' ? rawStatus : null,
    );
    let phone: string | null | undefined;
    if (status === 'CONNECTED') {
      const gatewayUrl =
        instance.gatewayUrl ?? this.config.get<string>('OPENWA_API_URL');
      if (gatewayUrl) {
        try {
          const live = await this.openWa.getSession(gatewayUrl, sessionId);
          phone = live.phone?.replace(/\D/g, '') || undefined;
        } catch {
          phone = undefined;
        }
      }
    }
    await this.store.updateStatus(instance.id, status, phone);
    this.logger.log(`OpenWA session ${sessionId} is now ${status}`);
  }
}
