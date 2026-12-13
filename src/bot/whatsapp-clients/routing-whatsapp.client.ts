import { currentOpenWaSession } from './openwa-context';
import type { OpenWaApiClient } from './openwa-api.client';
import type { IWhatsappClient } from './whatsapp-provider.interface';

/** Patient-facing sender for code outside the bot pipeline (notices, reminders). */
export const PATIENT_WHATSAPP_CLIENT = Symbol('PATIENT_WHATSAPP_CLIENT');

/**
 * Sends each message from the number the patient talks to.
 *
 * A message goes out through OpenWA when it answers an OpenWA inbound message
 * (request context) or when the contact's latest conversation is on an OpenWA
 * session (a clinic number). Everything else uses the fallback provider, so
 * FlareSend conversations behave exactly as before and removing OpenWA is a
 * configuration change, not a code change.
 */
export class RoutingWhatsappClient implements IWhatsappClient {
  constructor(
    private readonly fallback: IWhatsappClient,
    private readonly openWa: OpenWaApiClient,
  ) {}

  async sendTextMessage(to: string, body: string): Promise<void> {
    const sessionId = await this.openWaSessionFor(to);
    if (sessionId) {
      await this.openWa.sendTextFromSession(sessionId, to, body);
      return;
    }
    await this.fallback.sendTextMessage(to, body);
  }

  isRecentlySentTextMessage(to: string, body: string): boolean {
    return this.fallback.isRecentlySentTextMessage?.(to, body) ?? false;
  }

  async markMessageAsRead(messageId: string): Promise<void> {
    if (currentOpenWaSession()) return;
    await this.fallback.markMessageAsRead(messageId);
  }

  async downloadMedia(mediaId: string): Promise<Buffer> {
    return this.fallback.downloadMedia(mediaId);
  }

  private async openWaSessionFor(to: string): Promise<string | null> {
    const fromContext = currentOpenWaSession();
    if (fromContext) return fromContext;
    try {
      return await this.openWa.sessionForContact(to);
    } catch {
      // A lookup failure must not stop the message: use the old path.
      return null;
    }
  }
}
