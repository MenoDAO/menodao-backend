import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError, AxiosRequestConfig } from 'axios';
import { PrismaService } from '../../prisma/prisma.service';
import {
  OPENWA_PROVIDER,
  currentOpenWaSession,
  NoConversationChannelError,
  openWaProviderId,
  sessionIdFromProviderId,
} from './openwa-context';
import { normalizeGatewayUrl } from './openwa-shards';
import type { IWhatsappClient } from './whatsapp-provider.interface';

const CACHE_TTL_MS = 60_000;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

/** Gateway session as returned by GET /api/sessions/:id (OpenWA 0.34.1). */
export interface OpenWaSession {
  id: string;
  name: string;
  status: string;
  phone: string | null;
  pushName: string | null;
  connectedAt: string | null;
  lastError: string | null;
  restriction: unknown;
  engineLoaded: boolean;
}

/** Maps OpenWA session statuses onto BotWhatsappInstance.status. */
export function mapOpenWaStatus(status: string | undefined | null): string {
  switch (status) {
    case 'ready':
      return 'CONNECTED';
    case 'qr_ready':
      return 'AWAITING_SCAN';
    case 'created':
    case 'initializing':
    case 'authenticating':
      return 'INITIALIZING';
    case 'disconnected':
      return 'DISCONNECTED';
    case 'action_required':
      return 'RESTRICTED';
    case 'failed':
      return 'FAILED';
    default:
      return 'UNKNOWN';
  }
}

export class OpenWaRequestError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export type ContactRoute =
  | { provider: 'openwa'; sessionId: string }
  | { provider: 'legacy' };

const LID_RE = /^\d+@lid$/;

/** Archive contactId form: international digits, or "<id>@lid". */
export function contactKey(contact: string): string {
  const value = (contact || '').trim().toLowerCase();
  if (LID_RE.test(value)) return value;
  return value.replace(/^\+/, '');
}

type GatewayRequest = {
  method: 'GET' | 'POST';
  path: string;
  data?: unknown;
  action: string;
  extra?: AxiosRequestConfig;
};

/**
 * OpenWA gateway client. One backend talks to many sessions (one per linked
 * clinic number) spread over one or more gateway shards.
 *
 * Which session sends a message:
 *  1. the session the current inbound message arrived on (request context);
 *  2. otherwise the session of the contact's most recent conversation, so a
 *     proactive notice (OTP, payment receipt) comes from the number the
 *     patient already talks to.
 */
@Injectable()
export class OpenWaApiClient implements IWhatsappClient {
  private readonly logger = new Logger(OpenWaApiClient.name);
  private readonly gatewayCache = new Map<
    string,
    { at: number; url: string | null }
  >();
  private readonly contactCache = new Map<
    string,
    { at: number; route: ContactRoute | null }
  >();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.config.get<string>('OPENWA_API_KEY'));
  }

  // ---------------------------------------------------------------- routing

  /** The session a send to `contact` should use, or null when none applies. */
  async sessionFor(contact: string): Promise<string | null> {
    return currentOpenWaSession() ?? (await this.sessionForContact(contact));
  }

  async sessionForContact(contact: string): Promise<string | null> {
    const route = await this.routeForContact(contact);
    return route?.provider === 'openwa' ? route.sessionId : null;
  }

  /**
   * The number this contact last talked to: an OpenWA clinic session, or the
   * legacy provider's number. Null when they have no conversation with us, in
   * which case nothing may be sent (clinic-only sending).
   *
   * `contact` is a phone (+254…/254…) or a privacy id (…@lid), matching the
   * archive's contactId.
   */
  async routeForContact(contact: string): Promise<ContactRoute | null> {
    const key = contactKey(contact);
    if (!key) return null;
    const hit = this.contactCache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.route;
    const thread = await this.prisma.botChatThread.findFirst({
      where: { contactId: key, instanceId: { not: null } },
      orderBy: { lastMessageAt: 'desc' },
      select: { instance: { select: { provider: true, providerId: true } } },
    });
    let route: ContactRoute | null = null;
    if (thread?.instance?.provider === OPENWA_PROVIDER) {
      const sessionId = sessionIdFromProviderId(thread.instance.providerId);
      route = sessionId ? { provider: 'openwa', sessionId } : null;
    } else if (thread?.instance) {
      route = { provider: 'legacy' };
    }
    this.cacheContact(key, route);
    return route;
  }

  /** A new inbound message re-points the contact at the session it used. */
  rememberContactSession(contact: string, sessionId: string): void {
    this.cacheContact(contactKey(contact), { provider: 'openwa', sessionId });
  }

  private cacheContact(key: string, route: ContactRoute | null): void {
    if (!key) return;
    this.contactCache.delete(key);
    this.contactCache.set(key, { at: Date.now(), route });
    if (this.contactCache.size > 10_000) {
      const oldest = this.contactCache.keys().next();
      if (!oldest.done) this.contactCache.delete(oldest.value);
    }
  }

  /** Gateway origin for a registered session; null when it is not ours. */
  async gatewayFor(sessionId: string): Promise<string | null> {
    const hit = this.gatewayCache.get(sessionId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.url;
    const row = await this.prisma.botWhatsappInstance.findUnique({
      where: {
        provider_providerId: {
          provider: OPENWA_PROVIDER,
          providerId: openWaProviderId(sessionId),
        },
      },
      select: { gatewayUrl: true },
    });
    const fallback = this.config.get<string>('OPENWA_API_URL');
    const raw = row ? (row.gatewayUrl ?? fallback ?? null) : null;
    const url = raw ? normalizeGatewayUrl(raw) : null;
    this.gatewayCache.set(sessionId, { at: Date.now(), url });
    return url;
  }

  forgetSession(sessionId: string): void {
    this.gatewayCache.delete(sessionId);
  }

  // --------------------------------------------------------------- sending

  async sendTextMessage(to: string, body: string): Promise<void> {
    const sessionId = await this.sessionFor(to);
    if (!sessionId) throw new NoConversationChannelError();
    await this.sendTextFromSession(sessionId, to, body);
  }

  async sendTextFromSession(
    sessionId: string,
    to: string,
    body: string,
  ): Promise<void> {
    // A privacy-id contact is answered on the privacy id itself.
    const key = contactKey(to);
    let chatId: string;
    if (LID_RE.test(key)) chatId = key;
    else if (/^[1-9]\d{6,14}$/.test(key)) chatId = key + '@c.us';
    else throw new Error('Invalid OpenWA recipient');
    await this.call(sessionId, {
      method: 'POST',
      path: '/messages/send-text',
      data: { chatId, text: body, linkPreview: false },
      action: 'send a reply',
    });
  }

  /**
   * Not supported on purpose: read receipts would come from the clinic's own
   * number and hide unread chats from clinic staff on their phone.
   */
  async markMessageAsRead(): Promise<void> {}

  downloadMedia(): Promise<Buffer> {
    return Promise.reject(
      new Error(
        'OpenWA media retrieval requires the session, chat and message identifiers',
      ),
    );
  }

  async resolvePhone(
    sessionId: string,
    lid: string,
  ): Promise<string | undefined> {
    try {
      const data = await this.call<{ phone: string | null }>(sessionId, {
        method: 'GET',
        path: '/contacts/' + encodeURIComponent(lid) + '/phone',
        action: 'resolve a privacy id',
      });
      return data.phone ?? undefined;
    } catch {
      return undefined;
    }
  }

  async downloadChatMedia(
    sessionId: string,
    chatId: string,
    messageId: string,
    mimeType: string,
    originalFilename?: string,
  ) {
    try {
      const data = await this.call<ArrayBuffer>(sessionId, {
        method: 'GET',
        path:
          '/messages/' +
          encodeURIComponent(chatId) +
          '/' +
          encodeURIComponent(messageId) +
          '/media',
        action: 'download media',
        extra: {
          responseType: 'arraybuffer',
          maxContentLength: MAX_MEDIA_BYTES,
        },
      });
      return { buffer: Buffer.from(data), mimeType, originalFilename };
    } catch {
      return null;
    }
  }

  // ------------------------------------------------- session administration

  async createSession(
    gatewayUrl: string,
    name: string,
  ): Promise<OpenWaSession> {
    return this.raw<OpenWaSession>(gatewayUrl, {
      method: 'POST',
      path: '/api/sessions',
      data: { name, config: { autoRejectCalls: true } },
      action: 'create a session',
    });
  }

  async startSession(
    gatewayUrl: string,
    sessionId: string,
  ): Promise<OpenWaSession> {
    return this.raw<OpenWaSession>(gatewayUrl, {
      method: 'POST',
      path: `/api/sessions/${encodeURIComponent(sessionId)}/start`,
      action: 'start the session',
    });
  }

  async getSession(
    gatewayUrl: string,
    sessionId: string,
  ): Promise<OpenWaSession> {
    return this.raw<OpenWaSession>(gatewayUrl, {
      method: 'GET',
      path: `/api/sessions/${encodeURIComponent(sessionId)}`,
      action: 'read the session',
    });
  }

  async getQr(gatewayUrl: string, sessionId: string): Promise<string | null> {
    const data = await this.raw<{ qrCode?: string | null }>(gatewayUrl, {
      method: 'GET',
      path: `/api/sessions/${encodeURIComponent(sessionId)}/qr`,
      action: 'read the QR code',
    });
    return data.qrCode ?? null;
  }

  async requestPairingCode(
    gatewayUrl: string,
    sessionId: string,
    phoneNumber: string,
  ): Promise<unknown> {
    return this.raw(gatewayUrl, {
      method: 'POST',
      path: `/api/sessions/${encodeURIComponent(sessionId)}/pairing-code`,
      data: { phoneNumber },
      action: 'request a pairing code',
    });
  }

  async registerWebhook(
    gatewayUrl: string,
    sessionId: string,
    url: string,
    secret: string,
  ): Promise<{ id: string }> {
    return this.raw<{ id: string }>(gatewayUrl, {
      method: 'POST',
      path: `/api/sessions/${encodeURIComponent(sessionId)}/webhooks`,
      data: {
        url,
        secret,
        events: ['message.received', 'session.status'],
        retryCount: 5,
      },
      action: 'register the webhook',
    });
  }

  async listWebhooks(
    gatewayUrl: string,
    sessionId: string,
  ): Promise<
    Array<{ id: string; url: string; events: string[]; active: boolean }>
  > {
    return this.raw(gatewayUrl, {
      method: 'GET',
      path: `/api/sessions/${encodeURIComponent(sessionId)}/webhooks`,
      action: 'list webhooks',
    });
  }

  async gatewayStats(gatewayUrl: string): Promise<{
    total: number;
    active: number;
    ready: number;
    disconnected: number;
    memoryUsage?: { rss?: number };
  }> {
    return this.raw(gatewayUrl, {
      method: 'GET',
      path: '/api/sessions/stats/overview',
      action: 'read gateway stats',
    });
  }

  // ------------------------------------------------------------- transport

  private async call<T>(sessionId: string, req: GatewayRequest): Promise<T> {
    const gateway = await this.gatewayFor(sessionId);
    if (!gateway)
      throw new OpenWaRequestError(
        `OpenWA session ${sessionId} is not registered`,
      );
    return this.raw<T>(gateway, {
      ...req,
      path: `/api/sessions/${encodeURIComponent(sessionId)}${req.path}`,
    });
  }

  private async raw<T>(gatewayUrl: string, req: GatewayRequest): Promise<T> {
    try {
      const response = await axios.request<T>({
        url: normalizeGatewayUrl(gatewayUrl) + req.path,
        method: req.method,
        data: req.data,
        headers: {
          'X-API-Key': this.config.getOrThrow<string>('OPENWA_API_KEY'),
        },
        timeout: 15_000,
        maxRedirects: 0,
        ...req.extra,
      });
      return response.data;
    } catch (error) {
      const axiosError = error as AxiosError<{ message?: unknown }>;
      const status = axiosError?.response?.status;
      const detail = axiosError?.response?.data?.message;
      const suffix = typeof detail === 'string' ? `: ${detail}` : '';
      this.logger.warn(
        `OpenWA could not ${req.action} (${status ?? 'no response'})${suffix}`,
      );
      throw new OpenWaRequestError(
        `OpenWA could not ${req.action}${suffix}`,
        status,
      );
    }
  }
}
