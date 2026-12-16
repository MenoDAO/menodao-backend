import { Optional } from '@nestjs/common';
import { currentOpenWaSession } from '../whatsapp-clients/openwa-context';
import { DoctorWhatsappService } from '../doctor/doctor-whatsapp.service';
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- provider payloads are untyped JSON */
import { createHash } from 'crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { VoicePipelineService } from '../voice-pipeline/voice-pipeline.service';
import type { IWhatsappClient } from '../whatsapp-clients/whatsapp-provider.interface';
import { WHATSAPP_CLIENT } from '../whatsapp-clients/whatsapp-provider.interface';
import { FlaresendApiClient } from '../whatsapp-clients/flaresend-api.client';
import { WaboxappApiClient } from '../whatsapp-clients/waboxapp-api.client';
import { WhatsappApiClient } from '../whatsapp-clients/whatsapp-api.client';
import { BotIdentityService } from '../identity/bot-identity.service';
import { BotPhoneLinkService } from '../identity/bot-phone-link.service';
import { extractSharedPhone, phoneNeededReply } from '../identity/phone-needed';
import { BotChatService } from '../chat/bot-chat.service';
import { BotMembershipPaymentService, matchMembershipConfirmation, paymentQuoteReference, type MembershipPaymentScope } from '../account/bot-membership-payment.service';
import { BotMemberDataService } from '../account/bot-member-data.service';
import { AdminWhatsappAccessService } from '../admin/admin-whatsapp-access.service';
import { FieldDataService } from '../field-data/field-data.service';
import { VoucherService } from '../../voucher/voucher.service';
import { FlaresendWebhookPayload } from './flaresend-webhook.types';
import { WaboxappWebhookPayload } from './waboxapp-webhook.types';
import { WhatsappWebhookPayload } from './whatsapp-webhook.types';
import {
  extractFlaresendAudio,
  extractFlaresendFieldMedia,
  type FlaresendMedia,
} from './flaresend-media.util';

const WABOXAPP_INBOUND_DEDUPE_TTL_MS = 30_000;
const MAX_TRACKED_WABOXAPP_INBOUND_MESSAGES = 1_000;
const MAX_TRACKED_FLARESEND_INBOUND_MESSAGES = 1_000;
const FLARESEND_INBOUND_DEDUPE_TTL_MS = 10 * 60 * 1000;

/**
 * Sent when the AI pipeline fails outright (provider outage, quota, timeout).
 * Silence looks like the bot is broken; a holding line at least tells the
 * member to try again. Deliberately carries no health or account details.
 */
const DEFAULT_FALLBACK_REPLY =
  'Samahani, kuna hitilafu ya muda kwenye mfumo wetu. Tafadhali jaribu tena baada ya dakika chache. ' +
  'Sorry, we are having a temporary problem. Please try again in a few minutes.';

/** Everything needed to attach an outbound message to its conversation. */
interface ChatContext {
  memberId: string;
  contactId: string;
  instanceProviderId?: string;
}

/**
 * BotGatewayService — port of menobot WhatsappService dispatch, backed by
 * Member (not a separate bot User). Alternate gateways (FlareSend / Waboxapp)
 * route here; Meta Cloud API stays on the existing backend
 * /whatsapp/webhook (signature-guarded) unless explicitly routed through
 * BOT_META_WEBHOOK_ENABLED.
 */
export function isWhatsappStopRequest(message: string): boolean {
  const text = message.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/[.!?]+$/, '');
  return /^(?:(?:no[,]? )?please[,]? )?(?:stop|unsubscribe|renewal reminders off|leave me alone|(?:stop|quit) (?:texting|messaging|contacting) me(?: (?:again|now|please))?|(?:stop|quit) sending (?:me|these|this)(?: .*)?|(?:do not|don't) (?:text|message|contact|send me)\b.*|no more (?:messages|texts|reminders)|acha kunitumia ujumbe|usinitumie ujumbe tena)(?:,? please)?$/.test(text);
}

@Injectable()
export class BotGatewayService {
  private readonly logger = new Logger(BotGatewayService.name);
  private readonly recentWaboxappInboundMessages = new Map<string, number>();
  private readonly recentFlaresendInboundMessages = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly voicePipelineService: VoicePipelineService,
    private readonly identity: BotIdentityService,
    private readonly phoneLink: BotPhoneLinkService,
    private readonly chatService: BotChatService,
    private readonly memberDataService: BotMemberDataService,
    private readonly membershipPayments: BotMembershipPaymentService,
    private readonly adminAccess: AdminWhatsappAccessService,
    private readonly fieldDataService: FieldDataService,
    private readonly voucherService: VoucherService,
    @Inject(WHATSAPP_CLIENT)
    private readonly whatsappClient: IWhatsappClient,
    private readonly metaApiClient: WhatsappApiClient,
    private readonly flaresendClient: FlaresendApiClient,
    private readonly waboxappClient: WaboxappApiClient,
    @Optional() private readonly doctorWhatsapp?: DoctorWhatsappService,
  ) {}

  public normalizePhoneNumber(phone: string): string {
    return (phone || '')
      .replace(/@s\.whatsapp\.net$/i, '')
      .replace(/@g\.us$/i, '')
      .replace(/[^\d]/g, '');
  }

  private normalizeWhatsappIdentity(value: string): string {
    const identity = value.trim();
    return identity.toLowerCase().endsWith('@lid')
      ? identity.toLowerCase()
      : this.normalizePhoneNumber(identity);
  }

  private isLid(identity: string): boolean {
    return identity.endsWith('@lid');
  }

  async processWebhookPayload(payload: any): Promise<void> {
    if (!payload || typeof payload !== 'object') {
      this.logger.warn('Received empty or invalid webhook payload.');
      return;
    }
    if (payload.event === 'message') {
      await this.processWaboxappWebhook(payload as WaboxappWebhookPayload);
      return;
    }
    if (payload.event === 'ack') {
      return; // acknowledgements are logged-only upstream
    }
    if (
      payload.event === 'message_received' ||
      (payload.data && payload.data.from)
    ) {
      await this.processGatewayMessage(payload as FlaresendWebhookPayload);
      return;
    }
    if (payload.object === 'whatsapp_business_account') {
      await this.processMetaWebhook(payload as WhatsappWebhookPayload);
      return;
    }
    this.logger.warn(
      `Ignoring webhook: unrecognized structure (event=${payload.event}, object=${payload.object})`,
    );
  }

  private async processWaboxappWebhook(
    payload: WaboxappWebhookPayload,
  ): Promise<void> {
    const expectedToken = this.configService.get<string>('WABOXAPP_API_TOKEN');
    if (!expectedToken) {
      this.logger.warn(
        'Rejecting Waboxapp webhook: WABOXAPP_API_TOKEN is not configured.',
      );
      return;
    }
    if (payload.token !== expectedToken) {
      this.logger.warn('Rejecting Waboxapp webhook: API token mismatch.');
      return;
    }
    const sender = payload.contact?.uid;
    if (!sender) return;
    const normalizedPhone = this.normalizePhoneNumber(sender);
    if (!normalizedPhone) return;
    const messageText = payload.message?.body?.text?.trim();
    if (!messageText) return;
    if (
      this.waboxappClient.isRecentlySentTextMessage?.(
        normalizedPhone,
        messageText,
      )
    ) {
      return;
    }
    const inboundMessageKey = createHash('sha256')
      .update(`${normalizedPhone}\0${messageText}`)
      .digest('hex');
    const now = Date.now();
    for (const [key, expiresAt] of this.recentWaboxappInboundMessages) {
      if (expiresAt <= now) this.recentWaboxappInboundMessages.delete(key);
    }
    if ((this.recentWaboxappInboundMessages.get(inboundMessageKey) ?? 0) > now)
      return;
    while (
      this.recentWaboxappInboundMessages.size >=
      MAX_TRACKED_WABOXAPP_INBOUND_MESSAGES
    ) {
      const oldestKey = this.recentWaboxappInboundMessages.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentWaboxappInboundMessages.delete(oldestKey);
    }
    this.recentWaboxappInboundMessages.set(
      inboundMessageKey,
      now + WABOXAPP_INBOUND_DEDUPE_TTL_MS,
    );
    try {
      await this.handleUserTextMessage({
        senderId: normalizedPhone,
        fallbackPhone: normalizedPhone,
        messageId: payload.message?.uid ?? '',
        messageText,
      });
    } catch (error) {
      this.recentWaboxappInboundMessages.delete(inboundMessageKey);
      throw error;
    }
  }

  async processGatewayMessage(
    payload: FlaresendWebhookPayload,
    downloadMedia: FlaresendApiClient['downloadMediaDescriptor'] = (...args) =>
      this.flaresendClient.downloadMediaDescriptor(...args),
  ): Promise<void> {
    if (payload.event && payload.event !== 'message_received') return;
    const data = payload.data;
    if (!data || !data.from) return;
    if (data.fromMe === true || data.key?.fromMe === true) return;
    if (data.from === 'status@broadcast' || data.from.endsWith('@broadcast'))
      return;
    if (data.from.endsWith('@g.us')) return;
    const whatsappId = this.normalizeWhatsappIdentity(data.from);
    if (!whatsappId) return;
    const phoneHint = this.extractPhoneHint(data);
    const contactName = data.pushName || data.name || undefined;
    const messageText = this.extractFlaresendMessageText(data as any);
    const audioMedia = extractFlaresendAudio(data as any);
    const fieldMedia = extractFlaresendFieldMedia(data as any);
    if (!audioMedia && !fieldMedia && !messageText) return;

    // FlareSend retries a delivery when it does not see a fast 2xx, and the
    // controller acknowledges before processing finishes. Drop repeats so a
    // retry cannot produce a second bot reply.
    const dedupeKey = data.id
      ? `id:${data.id}`
      : createHash('sha256')
          .update(`${whatsappId}\0${messageText ?? 'audio'}`)
          .digest('hex');
    const now = Date.now();
    for (const [key, expiresAt] of this.recentFlaresendInboundMessages) {
      if (expiresAt <= now) this.recentFlaresendInboundMessages.delete(key);
    }
    if ((this.recentFlaresendInboundMessages.get(dedupeKey) ?? 0) > now) {
      this.logger.debug(`Skipping duplicate FlareSend message ${dedupeKey}`);
      return;
    }
    while (
      this.recentFlaresendInboundMessages.size >=
      MAX_TRACKED_FLARESEND_INBOUND_MESSAGES
    ) {
      const oldestKey = this.recentFlaresendInboundMessages.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentFlaresendInboundMessages.delete(oldestKey);
    }
    this.recentFlaresendInboundMessages.set(
      dedupeKey,
      now + FLARESEND_INBOUND_DEDUPE_TTL_MS,
    );

    try {
      if (audioMedia) {
        const doctor = await this.doctorWhatsapp?.matchSender(whatsappId, payload.instanceId);
        if (doctor && this.doctorWhatsapp) {
          const reply = await this.doctorWhatsapp.handleVoice(doctor, async () => {
            const media = await downloadMedia(
              audioMedia.descriptor, data.id, audioMedia.mimeType,
            );
            return media?.buffer ?? null;
          });
          if (reply) {
            await this.sendDoctorReply(whatsappId, reply, payload.instanceId);
            return;
          }
        }

        const member = await this.identity.resolveMember({
          phoneDigitsFallback: this.isLid(whatsappId)
            ? (phoneHint ?? undefined)
            : whatsappId,
          whatsappId,
        });
        // A privacy-id (LID) contact without a number is answered on the LID.
        const recipientPhone = member?.phoneNumber ?? whatsappId;
        if (!recipientPhone) return;
        if (member) {
          await this.chatService.recordInbound({
            contactId: whatsappId,
            contactName,
            memberId: member.id,
            content: '[voice note]',
            contentType: 'AUDIO',
            providerMessageId: data.id ?? null,
            instanceProviderId: payload.instanceId ?? null,
          });
        }

        const audioSource = await downloadMedia(
          audioMedia.descriptor,
          data.id,
          audioMedia.mimeType,
        );
        if (!audioSource) {
          this.logger.warn(
            `FlareSend audio download failed for ${recipientPhone}; media keys=${Object.keys(
              audioMedia.descriptor || {},
            )
              .slice(0, 20)
              .join(',')}`,
          );
        }
        if (audioSource) {
          try {
            const result = await this.voicePipelineService.processVoicePipeline(
              audioSource.buffer,
              recipientPhone,
              undefined,
              member?.preferredLanguage,
              data.id,
            );
            await this.sendTextSafely(
              recipientPhone,
              result.patientMessage ||
                this.voiceFallback(member?.preferredLanguage),
              member
                ? {
                    memberId: member.id,
                    contactId: whatsappId,
                    instanceProviderId: payload.instanceId,
                  }
                : undefined,
            );
            return;
          } catch (error) {
            this.logger.error(
              `FlareSend audio handling failed for ${recipientPhone}: ${error}`,
            );
          }
        }

        const diagKeys = Object.keys(audioMedia.descriptor || {})
          .filter((k) => /url|id|key|direct|mime|base64|media/i.test(k))
          .slice(0, 4)
          .join('+')
          .slice(0, 24);
        await this.sendTextSafely(
          recipientPhone,
          this.voiceFallback(member?.preferredLanguage) +
            ` (ref: voice-download:${diagKeys || 'no-desc'})`,
          member
            ? {
                memberId: member.id,
                contactId: whatsappId,
                instanceProviderId: payload.instanceId,
              }
            : undefined,
        );
        return;
      }
      if (fieldMedia) {
        await this.handleFlaresendFieldMedia({
          payload,
          data,
          whatsappId,
          phoneHint,
          contactName,
          fieldMedia,
          downloadMedia,
        });
        return;
      }
      if (!messageText) return;
      await this.handleUserTextMessage({
        senderId: whatsappId,
        fallbackPhone: this.isLid(whatsappId) ? phoneHint : whatsappId,
        messageId: data.id,
        messageText,
        contactName,
        instanceProviderId: payload.instanceId,
      });
    } catch (error) {
      // Let the next retry try again rather than swallowing the message.
      this.recentFlaresendInboundMessages.delete(dedupeKey);
      throw error;
    }
  }

  private async handleFlaresendFieldMedia(params: {
    payload: FlaresendWebhookPayload;
    data: any;
    whatsappId: string;
    phoneHint?: string;
    contactName?: string;
    fieldMedia: FlaresendMedia;
    downloadMedia: FlaresendApiClient['downloadMediaDescriptor'];
  }): Promise<void> {
    const { payload, data, whatsappId, phoneHint, contactName, fieldMedia, downloadMedia } = params;
    const member = await this.identity.resolveMember({
      phoneDigitsFallback: this.isLid(whatsappId)
        ? (phoneHint ?? undefined)
        : whatsappId,
      whatsappId,
    });
    const recipientPhone = member?.phoneNumber ?? whatsappId;

    if (member) {
      await this.chatService.recordInbound({
        contactId: whatsappId,
        contactName,
        memberId: member.id,
        content: `[field ${fieldMedia.kind.toLowerCase()} received]`,
        contentType: fieldMedia.kind,
        providerMessageId: data.id ?? null,
        instanceProviderId: payload.instanceId ?? null,
      });
    }

    const media = await downloadMedia(
      fieldMedia.descriptor,
      data.id,
      fieldMedia.mimeType,
    );
    if (!media) {
      if (recipientPhone) {
        await this.sendTextSafely(
          recipientPhone,
          'Samahani, hatukuweza kupakua faili hii. Tafadhali tuma tena. ' +
            'Sorry, we could not download this file. Please send it again.',
          member
            ? {
                memberId: member.id,
                contactId: whatsappId,
                instanceProviderId: payload.instanceId,
              }
            : undefined,
        );
      }
      return;
    }

    const result = await this.fieldDataService.ingestMedia({
      phoneCandidates: [whatsappId, phoneHint, member?.phoneNumber],
      memberId: member?.id,
      providerMessageId: data.id ?? null,
      whatsappId,
      kind: fieldMedia.kind,
      mimeType: media.mimeType,
      buffer: media.buffer,
      caption: fieldMedia.caption ?? null,
      originalFilename: media.originalFilename,
    });

    if (recipientPhone) {
      await this.sendTextSafely(
        recipientPhone,
        result.reply,
        member
          ? {
              memberId: member.id,
              contactId: whatsappId,
              instanceProviderId: payload.instanceId,
            }
          : undefined,
      );
    }
  }

  private async processMetaWebhook(
    payload: WhatsappWebhookPayload,
  ): Promise<void> {
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const { value } = change;
        if (!value.messages || value.messages.length === 0) continue;
        for (const message of value.messages) {
          const contact = value.contacts?.find(
            (item: any) => item.wa_id === message.from,
          );
          await this.handleMetaInboundMessage(message as any, contact as any);
        }
      }
    }
  }

  private async handleMetaInboundMessage(
    message: any,
    contact?: any,
  ): Promise<void> {
    try {
      await this.whatsappClient.markMessageAsRead(message.id);
    } catch {
      /* non-fatal */
    }
    const normalizedPhone = this.normalizePhoneNumber(message.from);
    if (message.type === 'audio' && message.audio?.id) {
      try {
        const member = await this.identity.resolveMember({
          phoneDigitsFallback: normalizedPhone,
          whatsappId: normalizedPhone,
        });
        const audioBuffer = await this.metaApiClient.downloadMedia(
          message.audio.id,
        );
        const result = await this.voicePipelineService.processVoicePipeline(
          audioBuffer,
          normalizedPhone,
          undefined,
          member?.preferredLanguage,
          message.audio.id,
        );
        const replyText =
          result.patientMessage || 'Ujumbe wako wa sauti umepokelewa. Asante!';
        await this.sendTextSafely(normalizedPhone, replyText);
        return;
      } catch (error) {
        this.logger.error(
          `Meta audio handling failed for ${normalizedPhone}: ${error}`,
        );
        await this.sendTextSafely(
          normalizedPhone,
          'Samahani, hatukuweza kusikiliza ujumbe wako wa sauti vizuri. Tafadhali jaribu kutuma tena au uandike kwa maneno. (ref: voice-meta)',
        );
        return;
      }
    }
    const messageText = this.extractMetaMessageText(message);
    if (!messageText) return;
    await this.handleUserTextMessage({
      senderId: normalizedPhone,
      fallbackPhone: normalizedPhone,
      messageId: message.id,
      messageText,
      contactName: contact?.profile?.name,
    });
  }

  private async handleUserTextMessage(params: {
    senderId: string;
    fallbackPhone?: string;
    messageId: string;
    messageText: string;
    contactName?: string;
    instanceProviderId?: string;
  }): Promise<void> {
    const {
      senderId,
      fallbackPhone,
      messageId,
      messageText,
      contactName,
      instanceProviderId,
    } = params;
    try {
      await this.whatsappClient.markMessageAsRead(messageId);
    } catch {
      /* non-fatal */
    }

    const doctor = await this.doctorWhatsapp?.matchSender(senderId, instanceProviderId);
    if (doctor && this.doctorWhatsapp) {
      const reply = await this.doctorWhatsapp.handleText(doctor, messageText);
      if (reply) {
        await this.sendDoctorReply(senderId, reply, instanceProviderId);
        return;
      }
    } else if (/^doctor pair\b/i.test(messageText.trim())) {
      return;
    }

    // An admin can use the same phone as their member account. Admin mode is
    // explicit (`ADMIN`), and once entered all follow-ups stay in admin mode
    // until EXIT/expiry. This runs before member resolution so an admin phone
    // never creates a member stub or enters member onboarding.
    const admin = await this.adminAccess.findAdminBySender(
      senderId,
      fallbackPhone,
    );
    if (admin) {
      const wantsAdminMode = this.adminAccess.isAdminModeCommand(messageText);
      const hasAdminSession =
        wantsAdminMode || (await this.adminAccess.hasActiveSession(admin.id));
      if (hasAdminSession) {
        const reply = await this.adminAccess.handleMessage(admin, messageText);
        // Admin conversations are intentionally not written to the member chat
        // transcript; SensitiveDataAccessLog carries the access audit.
        await this.sendTextSafely(admin.phoneNumber, reply);
        return;
      }
    }

    const member = await this.identity.resolveMember({
      phoneDigitsFallback: fallbackPhone,
      whatsappId: senderId,
      contactName,
    });
    if (!member) return;
    // Privacy-id (LID) contacts without a number are answered on the LID.
    const replyTo = member.phoneNumber ?? senderId;

    const chatContext: ChatContext = {
      memberId: member.id,
      contactId: senderId,
      instanceProviderId,
    };

    const stop = isWhatsappStopRequest(messageText);
    const resume = /^renewal reminders on[.!]?$/i.test(messageText.trim());
    if (stop || resume) {
      const changed = await this.prisma.member.updateMany({
        where: { id: member.id, whatsappUnsubscribedAt: stop ? null : { not: null } },
        data: { whatsappUnsubscribedAt: stop ? new Date() : null },
      });
      if (stop && !changed.count) return;
      const sw = member.preferredLanguage === 'sw';
      const reply = stop
        ? (sw ? 'Nimesitisha ujumbe wa kiotomatiki wa WhatsApp.' : 'I’ve stopped automated WhatsApp messages.')
        : (sw ? 'Ujumbe wa kiotomatiki wa WhatsApp umewashwa.' : 'Automated WhatsApp messages are on.');
      await this.sendTextSafely(replyTo, reply, chatContext);
      return;
    }

    if (/^caption\s/i.test(messageText.trim())) {
      const reply = await this.fieldDataService.addCaption(
        [senderId, fallbackPhone, member.phoneNumber].filter(
          (value): value is string => Boolean(value),
        ),
        senderId,
        messageText,
      );
      if (reply) {
        await this.sendTextSafely(replyTo, reply);
        return;
      }
    }

    const trimmedForLink = (messageText || '').trim();
    if (!member.phoneNumber) {
      // Adding a number to a privacy-id contact: the number and the SMS code
      // are kept out of the chat archive, like payer numbers.
      const language = member.preferredLanguage;
      if (
        /^\d{6}$/.test(trimmedForLink) &&
        (await this.phoneLink.hasPending(member.id))
      ) {
        const outcome = await this.phoneLink.verify(
          member.id,
          trimmedForLink,
          language,
        );
        await this.sendTextSafely(replyTo, outcome.reply, {
          ...chatContext,
          memberId: outcome.kind === 'linked' ? outcome.memberId : member.id,
        });
        return;
      }
      const sharedPhone = extractSharedPhone(trimmedForLink);
      if (sharedPhone) {
        const reply = await this.phoneLink.start(
          member.id,
          sharedPhone,
          language,
        );
        await this.sendTextSafely(replyTo, reply, chatContext);
        return;
      }
    }

    // Sensitive personal records are OTP-gated. A 6-digit reply is treated as a
    // verification code only while a pending challenge exists for this member.
    const trimmed = (messageText || '').trim();
    if (
      /^\d{6}$/.test(trimmed) &&
      (await this.memberDataService.hasPendingVerification(member.id))
    ) {
      const result = await this.memberDataService.verify(
        { id: member.id, phoneNumber: member.phoneNumber },
        trimmed,
      );
      await this.sendTextSafely(replyTo, result.reply, chatContext);
      return;
    }

    const restartPayment = (scope: MembershipPaymentScope) =>
      this.memberDataService.handleRequest({ id: member.id, phoneNumber: member.phoneNumber }, scope);

    if (/^(?:please )?(?:retry(?: (?:my |the )?payment)?|try (?:the )?payment again)[.!]?$/i.test(trimmed)) {
      const reply = await this.membershipPayments.retry(member.id, restartPayment);
      await this.sendTextSafely(replyTo, reply, chatContext);
      return;
    }

    const confirmation = matchMembershipConfirmation(trimmed);
    const shortConfirmation = /^(?:please )?(?:pay|proceed|confirm)(?: please)?[.!]?$/i.test(trimmed);
    const latestQuote = (shortConfirmation || (confirmation && !confirmation[1]))
      ? paymentQuoteReference(await this.chatService.latestSentReply(chatContext))
      : null;
    if (confirmation || (shortConfirmation && latestQuote)) {
      const reply = await this.membershipPayments.confirm(
        member.id, confirmation?.[1] ?? latestQuote?.code, restartPayment,
      );
      await this.sendTextSafely(replyTo, reply, chatContext);
      return;
    }

    const waitingForVerification = await this.memberDataService.pendingPaymentVerificationReply(member.id, trimmed);
    if (waitingForVerification) {
      await this.sendTextSafely(replyTo, waitingForVerification, chatContext);
      return;
    }

    if (
      this.membershipPayments.isPlanFollowUp(trimmed) &&
      !this.membershipPayments.billingPeriodChoice(trimmed)
    ) {
      const quote = await this.membershipPayments.paymentPromptReply(member.id);
      if (quote) {
        await this.sendTextSafely(replyTo, quote, chatContext);
        return;
      }
    }

    // Payer numbers and confirmation codes are kept out of the chat archive.
    const payer = /^pay from(?:\s+(.+))?$/i.exec(trimmed);
    const alternative = await this.membershipPayments.acceptPayerReply(member.id, trimmed, restartPayment);
    if (payer || alternative) {
      const reply = alternative ?? await this.membershipPayments.changePayer(member.id, payer?.[1] ?? '');
      await this.sendTextSafely(replyTo, reply, chatContext);
      return;
    }

    const explicitMembershipScope = this.membershipPayments.detectRequest(trimmed);
    if (
      !explicitMembershipScope?.endsWith(':ANNUAL') &&
      /\b(?:stk|m-?pesa|payment)\b.*\bprompt\b|\b(?:send|trigger|receive|got|get)\b.*\bprompt\b/i.test(trimmed)
    ) {
      const quote = await this.membershipPayments.paymentPromptReply(member.id);
      const previous = quote ? null : await this.membershipPayments.recentPaymentRequest(member.id);
      if (quote) {
        await this.sendTextSafely(replyTo, quote, chatContext);
        return;
      }
      if (previous) {
        await this.sendTextSafely(
          replyTo,
          await restartPayment(previous),
          chatContext,
        );
        return;
      }
      if (/\b(?:stk|m-?pesa)\b/i.test(trimmed)) {
        await this.sendTextSafely(
          replyTo,
          'I can send an M-Pesa prompt once you verify and confirm the amount. Tell me your plan and billing period, for example “Bronze monthly” or “Bronze yearly”, or say “pay membership” for your existing plan.',
        );
        return;
      }
    }

    // Persist the member's side of the conversation before we reply, so a
    // failure further down still leaves an auditable transcript.
    await this.chatService.recordInbound({
      contactId: senderId,
      contactName,
      memberId: member.id,
      content: messageText,
      providerMessageId: messageId || null,
      instanceProviderId,
    });

    if (
      await this.handleVoucherMessage({
        member,
        recipientPhone: replyTo,
        messageText,
        chatContext,
      })
    ) {
      return;
    }

    if (/^(?:membership options|membership plans|vifurushi vya uanachama)[.!?]?$/i.test(trimmed)) {
      await this.sendTextSafely(
        replyTo,
        this.membershipPayments.describePlans(),
        chatContext,
      );
      return;
    }

    if (/\b(?:donate|donation|support the foundation)\b/i.test(trimmed)) {
      await this.sendTextSafely(
        replyTo,
        'Thank you for wanting to support the Dr. Papi Foundation. Donations are optional and separate from membership. You can reach the Foundation at info@drpapifoundation.org.',
        chatContext,
      );
      return;
    }

    const membershipScope = explicitMembershipScope ??
      (this.membershipPayments.isPlanFollowUp(trimmed)
        ? this.membershipPayments.planFollowUpScope(
            trimmed,
            await this.chatService.latestSentReply(chatContext),
          )
        : null);
    if (membershipScope) {
      const reply = await this.memberDataService.handleRequest(
        { id: member.id, phoneNumber: member.phoneNumber },
        membershipScope,
      );
      await this.sendTextSafely(replyTo, reply, chatContext);
      return;
    }

    const planChoice = this.membershipPayments.planChoiceReply(trimmed);
    if (planChoice) {
      await this.sendTextSafely(replyTo, planChoice, chatContext);
      return;
    }

    const scope = this.memberDataService.detectScope(messageText);
    if (scope) {
      const reply = await this.memberDataService.handleRequest(
        { id: member.id, phoneNumber: member.phoneNumber },
        scope,
      );
      await this.sendTextSafely(replyTo, reply, chatContext);
      return;
    }

    const replyText = await this.generateReplyText({
      memberId: member.id,
      recipientPhone: replyTo,
      messageText,
      senderId,
    });
    await this.sendTextSafely(replyTo, replyText, chatContext);
  }

  /** Shared reply generation: static override (if configured) or the AI pipeline. */
  private async generateReplyText(params: {
    memberId: string;
    recipientPhone: string;
    messageText: string;
    senderId: string;
  }): Promise<string> {
    const { memberId, recipientPhone, messageText, senderId } = params;
    const staticReply = this.configService
      .get<string>('BOT_WHATSAPP_STATIC_REPLY')
      ?.trim();
    if (staticReply) {
      this.logger.log(
        'Using BOT_WHATSAPP_STATIC_REPLY; skipping AI generation.',
      );
      await this.prisma.botMessageLog.createMany({
        data: [
          { memberId, role: 'user', content: messageText },
          { memberId, role: 'assistant', content: staticReply },
        ],
      });
      return staticReply;
    }
    try {
      const result = await this.voicePipelineService.processTextPipeline(
        messageText,
        recipientPhone,
        undefined,
        undefined,
        senderId,
      );
      const reply = result.patientMessage?.trim();
      if (reply) return reply;
      this.logger.warn(
        'AI pipeline returned an empty reply; sending the fallback message.',
      );
    } catch (error) {
      this.logger.error(
        `AI reply generation failed for ${recipientPhone}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error instanceof Error ? error.stack : undefined,
      );
    }
    return (
      this.configService.get<string>('BOT_FALLBACK_REPLY')?.trim() ||
      DEFAULT_FALLBACK_REPLY
    );
  }

  /** Outbound send that never breaks the conversation state machine. */
  private extractVoucherCode(messageText: string): string | null {
    const normalized = String(messageText ?? '').toUpperCase();
    const matches = normalized.match(/\b[A-Z0-9]{2,12}-[A-HJ-NP-Z2-9]{5}\b/g);
    if (!matches?.length) return null;
    return matches[0] ?? null;
  }

  private isVoucherIntent(messageText: string): boolean {
    const text = String(messageText ?? '').toLowerCase();
    return /\b(voucher|vocha|redeem|kubadilisha|tumia vocha|care code|discount code)\b/.test(
      text,
    );
  }

  private async handleVoucherMessage(params: {
    member: {
      id: string;
      phoneNumber: string | null;
      fullName?: string | null;
      name?: string | null;
      preferredLanguage?: string | null;
    };
    recipientPhone: string;
    messageText: string;
    chatContext: ChatContext;
  }): Promise<boolean> {
    const code = this.extractVoucherCode(params.messageText);
    const hasIntent = this.isVoucherIntent(params.messageText);
    if (!code && !hasIntent) return false;
    if (!code) {
      await this.sendTextSafely(
        params.recipientPhone,
        'Please send the voucher code in the format SMILE-XXXXX so I can check or redeem it.',
        params.chatContext,
      );
      return true;
    }

    try {
      const normalized = code.trim().toUpperCase();
      const verification = await this.voucherService.verifyPublic(normalized);
      const redeemRequested = /^(?:please\s+)?(?:redeem|tumia)(?:\s+(?:voucher|vocha))?\s+[a-z0-9]+-[a-z0-9]+[.!]?$/i.test(params.messageText.trim());

      if (!verification.valid || !redeemRequested) {
        const reply = verification.valid
          ? `Voucher ${normalized} is valid and unused. To use it now, reply “redeem ${normalized}”.`
          : verification.status === 'REDEEMED'
            ? `Voucher ${normalized} has already been redeemed.`
            : verification.status
              ? `Voucher ${normalized} is ${verification.status.toLowerCase()}.`
              : `I couldn’t find voucher ${normalized}. Please check the code and try again.`;
        await this.sendTextSafely(params.recipientPhone, reply, params.chatContext);
        return true;
      }

      if (!params.member.phoneNumber) {
        await this.sendTextSafely(
          params.recipientPhone,
          phoneNeededReply('voucher', params.member.preferredLanguage),
          params.chatContext,
        );
        return true;
      }
      const redeemed = await this.voucherService.redeemByCode(normalized, {
        redeemedBy:
          params.member.name ||
          params.member.fullName ||
          params.member.phoneNumber,
        notes: `Redeemed via WhatsApp bot by member ${params.member.id}`,
      });
      const status = String((redeemed as any)?.status ?? '');
      if (status === 'REDEEMED') {
        await this.sendTextSafely(
          params.recipientPhone,
          `Voucher ${normalized} is marked as redeemed. If you need help using it for care, reply “book an appointment”.`,
          params.chatContext,
        );
        return true;
      }

      await this.sendTextSafely(
        params.recipientPhone,
        `Voucher ${normalized} cannot be redeemed right now (${status.toLowerCase() || 'unavailable'}). Please contact support for help.`,
        params.chatContext,
      );
      return true;
    } catch (error) {
      this.logger.warn(
        `Voucher bot handling failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (hasIntent || params.messageText.trim().toUpperCase() === code) {
        await this.sendTextSafely(
          params.recipientPhone,
          'I could not process that voucher right now. Please try again or contact support.',
          params.chatContext,
        );
        return true;
      }
      return false;
    }
  }

  private async sendDoctorReply(phone: string, text: string, instanceId?: string) {
    // A doctor on an OpenWA session is answered from that same session.
    if (currentOpenWaSession()) {
      await this.whatsappClient.sendTextMessage(phone, text);
      return;
    }
    await this.flaresendClient.sendTextMessage(phone, text, instanceId);
  }

  private async sendTextSafely(
    recipientPhone: string,
    replyText: string,
    chatContext?: ChatContext,
  ): Promise<void> {
    try {
      await this.whatsappClient.sendTextMessage(recipientPhone, replyText);
      if (chatContext) {
        await this.chatService.recordOutbound({
          contactId: chatContext.contactId,
          memberId: chatContext.memberId,
          content: replyText,
          instanceProviderId: chatContext.instanceProviderId,
        });
      }
    } catch (error) {
      if (chatContext) {
        await this.chatService.recordOutbound({
          contactId: chatContext.contactId,
          memberId: chatContext.memberId,
          content: replyText,
          instanceProviderId: chatContext.instanceProviderId,
          deliveryStatus: 'FAILED',
        });
      }
      this.logger.error(
        `Failed to send reply to ${recipientPhone}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private extractFlaresendMessageText(data: any): string | null {
    const msg = data.message;
    if (!msg) return null;
    if (msg.conversation && typeof msg.conversation === 'string')
      return msg.conversation.trim();
    if (msg.extendedTextMessage?.text)
      return msg.extendedTextMessage.text.trim();
    if (msg.buttonsResponseMessage?.selectedDisplayText)
      return msg.buttonsResponseMessage.selectedDisplayText.trim();
    if (msg.templateButtonReplyMessage?.selectedDisplayText)
      return msg.templateButtonReplyMessage.selectedDisplayText.trim();
    if (msg.interactiveResponseMessage?.body?.text)
      return msg.interactiveResponseMessage.body.text.trim();
    if (msg.imageMessage?.caption) return msg.imageMessage.caption.trim();
    if (msg.videoMessage?.caption) return msg.videoMessage.caption.trim();
    return null;
  }

  private extractMetaMessageText(message: any): string | null {
    if (message.type === 'text' && message.text?.body)
      return message.text.body.trim();
    if (message.type === 'button' && message.button?.text)
      return message.button.text.trim();
    if (message.type === 'interactive') {
      if (message.interactive?.button_reply?.title)
        return message.interactive.button_reply.title.trim();
      if (message.interactive?.list_reply?.title)
        return message.interactive.list_reply.title.trim();
    }
    return null;
  }

  /**
   * Extract a concrete phone number (or phone JID) from a WhatsApp webhook
   * payload. Used as a fallback identity hint when the sender identifier is a
   * WhatsApp "lid" (@lid) rather than a real phone number.
   */
  private extractPhoneHint(data: any): string | undefined {
    const candidates: unknown[] = [
      data?.senderPn,
      data?.sender_pn,
      data?.senderKeyHash,
      data?.participant,
      data?.author,
      data?.key?.participant,
      data?.key?.senderPn,
      data?.from,
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      const normalized = this.normalizePhoneNumber(candidate);
      if (!normalized) continue;
      if (candidate.includes('@lid')) continue; // LIDs are not phone numbers.
      return normalized;
    }
    return undefined;
  }

  private async extractFlaresendAudioSource(
    audio: any,
  ): Promise<{ buffer: Buffer; mediaId?: string } | null> {
    if (!audio || typeof audio !== 'object') return null;

    const mediaId =
      typeof audio.id === 'string'
        ? audio.id
        : typeof audio.mediaId === 'string'
          ? audio.mediaId
          : undefined;

    if (typeof audio.data === 'string' && audio.data.trim()) {
      try {
        return { buffer: Buffer.from(audio.data.trim(), 'base64'), mediaId };
      } catch {
        return null;
      }
    }
    if (typeof audio.base64 === 'string' && audio.base64.trim()) {
      try {
        return { buffer: Buffer.from(audio.base64.trim(), 'base64'), mediaId };
      } catch {
        return null;
      }
    }

    const url =
      typeof audio.url === 'string'
        ? audio.url
        : typeof audio.mediaUrl === 'string'
          ? audio.mediaUrl
          : typeof audio.downloadUrl === 'string'
            ? audio.downloadUrl
            : null;

    if (url) {
      try {
        const response = await fetch(url);
        if (!response.ok) return null;
        const arrayBuffer = await response.arrayBuffer();
        return { buffer: Buffer.from(arrayBuffer), mediaId };
      } catch {
        return null;
      }
    }

    return null;
  }

  private voiceFallback(preferredLanguage?: string | null): string {
    if ((preferredLanguage || '').toLowerCase().startsWith('sw')) {
      return 'Samahani, hatuwezi kusikiliza ujumbe wa sauti kwa sasa. Tafadhali andika ujumbe wako kwa maneno au upige simu kliniki. Asante! (ref: voice-download)';
    }
    return 'Sorry, voice notes are not available on this channel right now. Please type your message or call the clinic. Thank you!';
  }
}
