import {
  currentOpenWaSession,
  inLegacyReplyContext,
  NoConversationChannelError,
} from './openwa-context';
import type { OpenWaApiClient } from './openwa-api.client';
import type { IWhatsappClient } from './whatsapp-provider.interface';

/** Patient-facing sender for code outside the bot pipeline (notices, reminders). */
export const PATIENT_WHATSAPP_CLIENT = Symbol('PATIENT_WHATSAPP_CLIENT');

/**
 * Clinic-only sending: each message leaves from the number the patient talks
 * to, and from no other.
 *
 * 1. A reply to an OpenWA inbound message uses that session (request context).
 * 2. A reply to a FlareSend/Waboxapp inbound message uses that provider.
 * 3. Otherwise (notices, reminders) the contact's latest conversation decides:
 *    an OpenWA clinic session, or the legacy provider when that conversation
 *    was on the legacy number.
 * 4. No conversation: NoConversationChannelError. A failed send or lookup is
 *    an error too. Nothing ever falls back to a different number.
 */
export class RoutingWhatsappClient implements IWhatsappClient {
  constructor(
    private readonly legacy: IWhatsappClient,
    private readonly openWa: OpenWaApiClient,
  ) {}

  async sendTextMessage(to: string, body: string): Promise<void> {
    const fromContext = currentOpenWaSession();
    if (fromContext) {
      await this.openWa.sendTextFromSession(fromContext, to, body);
      return;
    }
    if (inLegacyReplyContext()) {
      await this.legacy.sendTextMessage(to, body);
      return;
    }
    const route = await this.openWa.routeForContact(to);
    if (!route) throw new NoConversationChannelError();
    if (route.provider === 'openwa') {
      await this.openWa.sendTextFromSession(route.sessionId, to, body);
      return;
    }
    await this.legacy.sendTextMessage(to, body);
  }

  isRecentlySentTextMessage(to: string, body: string): boolean {
    if (currentOpenWaSession()) return false;
    return this.legacy.isRecentlySentTextMessage?.(to, body) ?? false;
  }

  async markMessageAsRead(messageId: string): Promise<void> {
    if (currentOpenWaSession()) return;
    await this.legacy.markMessageAsRead(messageId);
  }

  async downloadMedia(mediaId: string): Promise<Buffer> {
    return this.legacy.downloadMedia(mediaId);
  }
}
