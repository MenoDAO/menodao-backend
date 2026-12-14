import { Injectable, Logger } from '@nestjs/common';
import { randomInt } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { SmsService } from '../../sms/sms.service';
import { hashOtpCode, verifyOtpCode } from '../../auth/otp-hash.util';
import { BotIdentityService } from './bot-identity.service';

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_SENDS_PER_HOUR = 3;
const MAX_SENDS_PER_PHONE_PER_HOUR = 10;
const MAX_ATTEMPTS = 5;

export type PhoneLinkOutcome =
  | { kind: 'linked'; memberId: string; reply: string }
  | { kind: 'reply'; reply: string };

/**
 * Lets a WhatsApp privacy-id (LID) contact add their phone number when a flow
 * needs it. The number is only stored after the 6-digit SMS code sent to it
 * is entered here, so nobody can attach (or take over) a number they do not
 * hold. Codes reuse the OTPCode table, hashed, bound to the requesting Member.
 */
@Injectable()
export class BotPhoneLinkService {
  private readonly logger = new Logger(BotPhoneLinkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sms: SmsService,
    private readonly identity: BotIdentityService,
  ) {}

  async hasPending(memberId: string): Promise<boolean> {
    const count = await this.prisma.oTPCode.count({
      where: {
        memberId,
        isUsed: false,
        expiresAt: { gt: new Date() },
        member: { phoneNumber: null },
      },
    });
    return count > 0;
  }

  async start(
    memberId: string,
    e164: string,
    language?: string | null,
  ): Promise<string> {
    const sw = language === 'sw';
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const [byMember, byPhone] = await Promise.all([
      this.prisma.oTPCode.count({
        where: { memberId, createdAt: { gte: hourAgo } },
      }),
      this.prisma.oTPCode.count({
        where: { phoneNumber: e164, createdAt: { gte: hourAgo } },
      }),
    ]);
    if (
      byMember >= MAX_SENDS_PER_HOUR ||
      byPhone >= MAX_SENDS_PER_PHONE_PER_HOUR
    ) {
      return sw
        ? 'Kwa usalama wako, siwezi kutuma msimbo mwingine sasa hivi. Tafadhali jaribu tena baada ya saa moja.'
        : 'For your security, I cannot send another code right now. Please try again in about an hour.';
    }

    await this.prisma.oTPCode.updateMany({
      where: { memberId, isUsed: false },
      data: { isUsed: true },
    });
    const code = randomInt(100000, 1000000).toString();
    const otp = await this.prisma.oTPCode.create({
      data: {
        code: hashOtpCode(code),
        phoneNumber: e164,
        memberId,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
      },
    });
    const sent = await this.sms.sendOtp(e164, code, language);
    if (!sent.success) {
      await this.prisma.oTPCode.update({
        where: { id: otp.id },
        data: { isUsed: true },
      });
      this.logger.warn(
        `Phone-link SMS failed for member ${memberId}: ${sent.error}`,
      );
      return sw
        ? 'Sikuweza kutuma SMS kwa nambari hiyo. Tafadhali angalia nambari na uitume tena.'
        : 'I could not send an SMS to that number. Please check it and send it again.';
    }
    return sw
      ? `Nimetuma msimbo wa tarakimu 6 kwa nambari inayoishia ${e164.slice(-4)}. Tafadhali nitumie msimbo huo hapa.`
      : `I have sent a 6-digit code to the number ending ${e164.slice(-4)}. Please reply here with that code.`;
  }

  async verify(
    memberId: string,
    code: string,
    language?: string | null,
  ): Promise<PhoneLinkOutcome> {
    const sw = language === 'sw';
    const otp = await this.prisma.oTPCode.findFirst({
      where: { memberId, isUsed: false, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp) {
      return {
        kind: 'reply',
        reply: sw
          ? 'Msimbo huo umekwisha muda. Tafadhali tuma nambari yako tena ili nikutumie mpya.'
          : 'That code has expired. Please send your phone number again and I will send a new one.',
      };
    }
    if (!verifyOtpCode(code, otp.code)) {
      const attempts = otp.attempts + 1;
      await this.prisma.oTPCode.update({
        where: { id: otp.id },
        data: {
          attempts,
          ...(attempts >= MAX_ATTEMPTS ? { isUsed: true } : {}),
        },
      });
      return {
        kind: 'reply',
        reply:
          attempts >= MAX_ATTEMPTS
            ? sw
              ? 'Majaribio mengi yasiyo sahihi. Tafadhali tuma nambari yako tena baadaye.'
              : 'Too many incorrect codes. Please send your number again later.'
            : sw
              ? 'Msimbo huo si sahihi. Tafadhali jaribu tena.'
              : 'That code did not match. Please try again.',
      };
    }
    await this.prisma.oTPCode.update({
      where: { id: otp.id },
      data: { isUsed: true },
    });

    const linked = await this.identity.linkVerifiedPhone(
      memberId,
      otp.phoneNumber,
    );
    if (linked.result === 'added' || linked.result === 'linked_existing') {
      return {
        kind: 'linked',
        memberId: linked.memberId,
        reply: sw
          ? 'Asante, nambari yako imethibitishwa. Tafadhali rudia ombi lako ili niendelee.'
          : 'Thank you, your number is confirmed. Please repeat your request and I will continue.',
      };
    }
    if (linked.result === 'already_set') {
      return {
        kind: 'reply',
        reply: sw
          ? 'Nambari yako tayari imehifadhiwa.'
          : 'Your number is already saved.',
      };
    }
    this.logger.warn(
      `Phone link refused for member ${memberId}: ${linked.result}`,
    );
    return {
      kind: 'reply',
      reply: sw
        ? 'Nambari hiyo tayari imeunganishwa na akaunti nyingine ya WhatsApp. Tafadhali wasiliana na kliniki yako kwa msaada.'
        : 'That number is already linked to another WhatsApp account. Please contact your clinic for help.',
    };
  }
}
