import { AsyncLocalStorage } from 'async_hooks';

/**
 * The OpenWA session an inbound message arrived on. The webhook controller runs
 * the whole bot pipeline inside this context, so every reply produced while
 * handling that message leaves from the same clinic number, without threading a
 * session id through every service.
 */
export interface OpenWaMessageContext {
  sessionId: string;
}

const storage = new AsyncLocalStorage<OpenWaMessageContext>();

export function runInOpenWaContext<T>(
  context: OpenWaMessageContext,
  fn: () => T,
): T {
  return storage.run(context, fn);
}

export function currentOpenWaSession(): string | undefined {
  return storage.getStore()?.sessionId;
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
