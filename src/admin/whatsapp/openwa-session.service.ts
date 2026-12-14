import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { BotWhatsappInstance } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import {
  BotInstanceStore,
  type BotInstanceView,
} from '../../bot/instances/bot-instance.store';
import {
  OpenWaApiClient,
  OpenWaRequestError,
  mapOpenWaStatus,
} from '../../bot/whatsapp-clients/openwa-api.client';
import {
  OPENWA_PROVIDER,
  openWaProviderId,
  sessionIdFromProviderId,
} from '../../bot/whatsapp-clients/openwa-context';
import {
  normalizeGatewayUrl,
  parseShards,
  pickShard,
  type OpenWaShard,
} from '../../bot/whatsapp-clients/openwa-shards';

const DEFAULT_SHARD_CAPACITY = 100;

export interface OpenWaShardView extends OpenWaShard {
  sessions: number;
  capacity: number;
  reachable: boolean;
  live?: { total: number; ready: number; disconnected: number; rssMb?: number };
}

export interface ClinicNumberView extends BotInstanceView {
  clinic: { id: string; name: string } | null;
}

/**
 * Clinic number onboarding on the OpenWA gateway shards.
 *
 * There is deliberately no delete here: removing a session unlinks the
 * clinic's device and cannot be undone from the API, so it stays a manual,
 * documented operation on the gateway.
 */
@Injectable()
export class OpenWaSessionService {
  private readonly logger = new Logger(OpenWaSessionService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly store: BotInstanceStore,
    private readonly openWa: OpenWaApiClient,
  ) {}

  private shards(): OpenWaShard[] {
    return parseShards(
      this.config.get<string>('OPENWA_GATEWAYS'),
      this.config.get<string>('OPENWA_API_URL'),
    );
  }

  private capacity(): number {
    const raw = Number(this.config.get('OPENWA_SHARD_CAPACITY'));
    return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_SHARD_CAPACITY;
  }

  private requireConfigured(): { webhookUrl: string; secret: string } {
    const webhookUrl = this.config.get<string>('OPENWA_WEBHOOK_URL');
    const secret = this.config.get<string>('OPENWA_WEBHOOK_SECRET');
    if (
      !this.openWa.isConfigured() ||
      !webhookUrl ||
      !secret ||
      !this.shards().length
    )
      throw new ServiceUnavailableException(
        'OpenWA is not configured (OPENWA_API_KEY, OPENWA_WEBHOOK_SECRET, OPENWA_WEBHOOK_URL, OPENWA_GATEWAYS).',
      );
    return { webhookUrl, secret };
  }

  private async sessionCounts(): Promise<Map<string, number>> {
    const fallback = this.config.get<string>('OPENWA_API_URL');
    const rows = await this.prisma.botWhatsappInstance.findMany({
      where: { provider: OPENWA_PROVIDER },
      select: { gatewayUrl: true },
    });
    const counts = new Map<string, number>();
    for (const row of rows) {
      const raw = row.gatewayUrl ?? fallback;
      if (!raw) continue;
      const url = normalizeGatewayUrl(raw);
      counts.set(url, (counts.get(url) ?? 0) + 1);
    }
    return counts;
  }

  async listShards(): Promise<OpenWaShardView[]> {
    const counts = await this.sessionCounts();
    const capacity = this.capacity();
    return Promise.all(
      this.shards().map(async (shard) => {
        const view: OpenWaShardView = {
          ...shard,
          sessions: counts.get(shard.url) ?? 0,
          capacity,
          reachable: false,
        };
        try {
          const stats = await this.openWa.gatewayStats(shard.url);
          view.reachable = true;
          view.live = {
            total: stats.total,
            ready: stats.ready,
            disconnected: stats.disconnected,
            rssMb: stats.memoryUsage?.rss,
          };
        } catch {
          view.reachable = false;
        }
        return view;
      }),
    );
  }

  async list(): Promise<ClinicNumberView[]> {
    const rows = await this.prisma.botWhatsappInstance.findMany({
      where: { provider: OPENWA_PROVIDER },
      include: { clinic: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row) => ({
      ...this.store.toView(row),
      clinic: row.clinic,
    }));
  }

  /** The clinic's number with live status, or null before one is linked. */
  async forClinic(clinicId: string) {
    const row = await this.prisma.botWhatsappInstance.findUnique({
      where: { clinicId },
      select: { id: true, provider: true },
    });
    if (!row || row.provider !== OPENWA_PROVIDER) return null;
    return this.detail(row.id);
  }

  /**
   * Links a WhatsApp number for a clinic. A clinic has at most one number:
   * asking again restarts the existing session so a fresh QR code or pairing
   * code can be issued (for example after the phone logged out).
   */
  async create(input: {
    label?: string;
    clinicId?: string;
  }): Promise<ClinicNumberView> {
    const configured = this.requireConfigured();
    const { webhookUrl } = configured;
    let clinic: { id: string; name: string } | null = null;
    if (input.clinicId) {
      clinic = await this.prisma.clinic.findUnique({
        where: { id: input.clinicId },
        select: { id: true, name: true },
      });
      if (!clinic)
        throw new NotFoundException(`Clinic ${input.clinicId} not found`);
      const existing = await this.prisma.botWhatsappInstance.findUnique({
        where: { clinicId: clinic.id },
        select: { id: true, provider: true },
      });
      if (existing) {
        if (existing.provider !== OPENWA_PROVIDER)
          throw new BadRequestException(
            'This clinic is already bound to a non-OpenWA number.',
          );
        return { ...(await this.start(existing.id, configured)), clinic };
      }
    }
    const label = input.label?.trim() || clinic?.name || undefined;
    const shard = pickShard(
      this.shards(),
      await this.sessionCounts(),
      this.capacity(),
    );
    if (!shard)
      throw new ServiceUnavailableException(
        'Every OpenWA gateway shard is full. Add a shard (OPENWA_GATEWAYS) before linking more numbers.',
      );

    const created = await this.gatewayCall(() =>
      this.openWa.createSession(shard.url, this.sessionName(label)),
    );
    // Record the row before anything else can fail, so the session is never
    // orphaned on the gateway without a local owner.
    const row = await this.prisma.botWhatsappInstance.create({
      data: {
        provider: OPENWA_PROVIDER,
        providerId: openWaProviderId(created.id),
        label: label ?? null,
        clinicId: clinic?.id ?? null,
        status: mapOpenWaStatus(created.status),
        gatewayUrl: shard.url,
        webhookUrl,
        isActive: false,
        lastCheckedAt: new Date(),
      },
    });
    this.logger.log(
      `Created OpenWA session ${created.id} on shard ${shard.name}`,
    );
    return { ...(await this.start(row.id, configured)), clinic };
  }

  /** Ensures the webhook exists, then starts (or restarts) the session. */
  async start(
    id: string,
    configured = this.requireConfigured(),
  ): Promise<BotInstanceView> {
    const { row, sessionId, gatewayUrl } = await this.openWaRow(id);
    const hooks = await this.gatewayCall(() =>
      this.openWa.listWebhooks(gatewayUrl, sessionId),
    );
    if (
      !hooks.some((hook) => hook.url === configured.webhookUrl && hook.active)
    ) {
      await this.gatewayCall(() =>
        this.openWa.registerWebhook(
          gatewayUrl,
          sessionId,
          configured.webhookUrl,
          configured.secret,
        ),
      );
    }
    const live = await this.gatewayCall(() =>
      this.openWa.startSession(gatewayUrl, sessionId),
    );
    return this.store.toView(
      await this.store.updateStatus(row.id, mapOpenWaStatus(live.status)),
    );
  }

  async detail(id: string) {
    const { row, sessionId, gatewayUrl } = await this.openWaRow(id);
    try {
      const live = await this.openWa.getSession(gatewayUrl, sessionId);
      const updated = await this.store.updateStatus(
        row.id,
        mapOpenWaStatus(live.status),
        live.phone ? live.phone.replace(/\D/g, '') : undefined,
      );
      return {
        ...this.store.toView(updated),
        live: {
          status: live.status,
          lastError: live.lastError,
          restriction: live.restriction,
          engineLoaded: live.engineLoaded,
        },
      };
    } catch (error) {
      return {
        ...this.store.toView(row),
        live: null,
        liveError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async qr(id: string): Promise<{ qr: string | null }> {
    const { sessionId, gatewayUrl } = await this.openWaRow(id);
    return {
      qr: await this.gatewayCall(() =>
        this.openWa.getQr(gatewayUrl, sessionId),
      ),
    };
  }

  /**
   * Pairing code to type on the clinic phone. Without an explicit number it
   * uses the linked number, then the clinic's registered WhatsApp number.
   */
  async pairingCode(id: string, phoneNumber?: string) {
    const { row, sessionId, gatewayUrl } = await this.openWaRow(id);
    let candidate = phoneNumber ?? row.phoneNumber ?? undefined;
    if (!candidate && row.clinicId) {
      const clinic = await this.prisma.clinic.findUnique({
        where: { id: row.clinicId },
        select: { whatsappNumber: true },
      });
      candidate = clinic?.whatsappNumber ?? undefined;
    }
    const digits = toInternationalDigits(candidate ?? '');
    if (!/^[0-9]{6,15}$/.test(digits))
      throw new BadRequestException(
        'phoneNumber must be international digits, e.g. 254712345678',
      );
    return this.gatewayCall(() =>
      this.openWa.requestPairingCode(gatewayUrl, sessionId, digits),
    );
  }

  /** Throws unless the instance is an OpenWA number owned by the clinic. */
  async assertClinicOwns(id: string, clinicId: string): Promise<void> {
    const row = await this.store.get(id);
    if (row.provider !== OPENWA_PROVIDER || row.clinicId !== clinicId)
      throw new NotFoundException(`WhatsApp instance ${id} not found`);
  }

  private async openWaRow(id: string): Promise<{
    row: BotWhatsappInstance;
    sessionId: string;
    gatewayUrl: string;
  }> {
    const row = await this.store.get(id);
    const sessionId = sessionIdFromProviderId(row.providerId);
    if (row.provider !== OPENWA_PROVIDER || !sessionId)
      throw new BadRequestException(`Instance ${id} is not an OpenWA session.`);
    const raw = row.gatewayUrl ?? this.config.get<string>('OPENWA_API_URL');
    if (!raw)
      throw new ServiceUnavailableException(
        `No gateway is recorded for OpenWA session ${sessionId}.`,
      );
    return { row, sessionId, gatewayUrl: normalizeGatewayUrl(raw) };
  }

  private sessionName(label?: string): string {
    const prefix = (
      this.config.get<string>('OPENWA_SESSION_PREFIX') ?? 'menodao'
    )
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '')
      .slice(0, 16);
    const slug = (label ?? 'clinic')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 20);
    return [
      prefix || 'menodao',
      slug || 'clinic',
      randomBytes(4).toString('hex'),
    ].join('-');
  }

  private async gatewayCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof OpenWaRequestError) {
        if (error.status === 400 || error.status === 409)
          throw new BadRequestException(error.message);
        throw new BadGatewayException(error.message);
      }
      throw error;
    }
  }
}

/** Kenyan local numbers (07xx / 01xx) become 254...; everything else keeps its digits. */
export function toInternationalDigits(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (/^0[17][0-9]{8}$/.test(digits)) return `254${digits.slice(1)}`;
  return digits;
}
