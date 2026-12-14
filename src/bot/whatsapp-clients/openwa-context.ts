import { AsyncLocalStorage } from 'async_hooks';

/**
 * The channel an inbound message arrived on. Webhook handlers run the whole
 * bot pipeline inside this context, so every reply produced while handling
 * that message leaves from the same number, without threading a session id
 * through every service.
 *
 * - sessionId: an OpenWA clinic session.
 * - legacy: the configured legacy provider (FlareSend / Waboxapp) number.
 */
export interface OpenWaMessageContext {
  sessionId?: string;
  legacy?: boolean;
}

const storage = new AsyncLocalStorage<OpenWaMessageContext>();

export function runInOpenWaContext<T>(
  context: { sessionId: string },
  fn: () => T,
): T {
  return storage.run(context, fn);
}

/** Replies to a FlareSend/Waboxapp inbound message go back on that number. */
export function runInLegacyReplyContext<T>(fn: () => T): T {
  return storage.run({ legacy: true }, fn);
}

export function currentOpenWaSession(): string | undefined {
  return storage.getStore()?.sessionId;
}

export function inLegacyReplyContext(): boolean {
  return storage.getStore()?.legacy === true;
}

/**
 * No number this contact has talked to can carry the message. Clinic-only
 * sending: we never pick another clinic's (or a default) number instead.
 */
export class NoConversationChannelError extends Error {
  readonly code = 'NO_CONVERSATION_CHANNEL';
  constructor() {
    super('No WhatsApp conversation channel exists for this contact');
    this.name = 'NoConversationChannelError';
  }
}

export const OPENWA_PROVIDER = 'openwa';
export const OPENWA_ID_PREFIX = 'openwa:';

export function openWaProviderId(sessionId: string): string {
  return OPENWA_ID_PREFIX + sessionId;
}

export function sessionIdFromProviderId(providerId: string): string | null {
  return providerId.startsWith(OPENWA_ID_PREFIX)
    ? providerId.slice(OPENWA_ID_PREFIX.length) || null
    : null;
}
