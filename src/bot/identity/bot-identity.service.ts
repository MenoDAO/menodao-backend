import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * BotIdentityService — port of menobot's phone→User linking, but backed by
 * the backend Member table so existing members/staff/admin never need a
 * separate bot signup.
 *
 * Rules:
 * - normalize to E.164 (+254…) for Member.phoneNumber lookups,
 * - if Member exists by phone → stamp whatsappId + whatsappLinkedAt,
 * - otherwise create a minimal Member (unverified) so history/leads have a FK.
 * - a sender WhatsApp only shows by privacy id (LID) with no phone number gets
 *   a Member keyed on that LID and no phone; the number is added later, when a
 *   flow actually needs it (booking, payment, OTP).
 */
export interface ResolvedBotMember {
  id: string;
  /** Null for a privacy-id (LID) contact who has not shared a number yet. */
  phoneNumber: string | null;
  whatsappId: string | null;
  isVerified: boolean;
  preferredLanguage: string | null;
  fullName: string | null;
}

const MEMBER_SELECT = {
  id: true,
  phoneNumber: true,
  whatsappId: true,
  isVerified: true,
  preferredLanguage: true,
  fullName: true,
} as const;

@Injectable()
export class BotIdentityService {
  private readonly logger = new Logger(BotIdentityService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** "254712345678@s.whatsapp.net" | "+254712345678" | "254712345678" → "+254712345678" */
  public normalizeToE164(input: string): string {
    const digits = (input || '').replace(/[^\d]/g, '');
    if (!digits) return '';
    // Local Kenyan format 07xx… → assume .ke (+254). Bare 254… → preprend +.
    if (digits.startsWith('0')) return '+254' + digits.slice(1);
    return '+' + digits;
  }

  public normalizeWhatsappIdentity(value: string): string {
    const v = (value || '').trim();
    if (v.toLowerCase().endsWith('@lid')) return v.toLowerCase();
    return this.normalizeToE164(v);
  }

  public isLid(identity: string): boolean {
    return identity.endsWith('@lid');
  }

  /** Find-or-create the Member row backing this WhatsApp sender. */
  async resolveMember(params: {
    phoneDigitsFallback?: string | null;
    whatsappId?: string | null;
    contactName?: string | null;
  }): Promise<ResolvedBotMember | null> {
    // A privacy id is never a phone number: "123@lid" must not become "+123".
    const fallbackE164 =
      params.phoneDigitsFallback &&
      !this.isLid(params.phoneDigitsFallback.toLowerCase())
        ? this.normalizeToE164(params.phoneDigitsFallback)
        : '';
    const wid = params.whatsappId ?? fallbackE164 ?? '';

    if (wid) {
      const byWid = await this.prisma.member.findUnique({
        where: { whatsappId: wid },
        select: MEMBER_SELECT,
      });
      if (byWid) return byWid;
    }

    if (fallbackE164 && wid && this.isLid(wid)) {
      const attached = await this.attachPhoneToLidStub(wid, fallbackE164);
      if (attached) return attached;
    }

    if (fallbackE164) {
      const byPhone =
        (await this.prisma.member.findUnique({
          where: { phoneNumber: fallbackE164 },
          select: MEMBER_SELECT,
        })) ?? (await this.findByPhoneSuffix(fallbackE164));
      if (byPhone) {
        // Link existing member to this whatsappId on first message — no re-signup.
        if (wid && !this.isLid(wid) && !byPhone.whatsappId) {
          await this.prisma.member.update({
            where: { id: byPhone.id },
            data: {
              whatsappId: wid,
              whatsappLinkedAt: new Date(),
              ...(params.contactName && !byPhone.phoneNumber
                ? { fullName: params.contactName }
                : {}),
            },
          });
        }
        return {
          ...byPhone,
          whatsappId: byPhone.whatsappId ?? wid ?? null,
          isVerified: byPhone.isVerified,
        };
      }
      // Unknown number → create unverified stub so leads/drafts have a FK.
      // Full OTP verification still happens via the backend auth flow.
      try {
        const created = await this.prisma.member.create({
          data: {
            phoneNumber: fallbackE164,
            whatsappId: wid && !this.isLid(wid) ? wid : null,
            whatsappLinkedAt: wid ? new Date() : null,
            isVerified: false,
            preferredLanguage: null,
          },
          select: MEMBER_SELECT,
        });
        this.logger.log(
          `Created bot-stub Member for ${this.mask(fallbackE164)} (unverified, pending OTP)`,
        );
        return { ...created, isVerified: created.isVerified };
      } catch (error) {
        // Race: two webhooks created concurrently — re-read by phone.
        this.logger.warn(
          `Stub create raced for ${this.mask(fallbackE164)}: ${
            error instanceof Error ? error.message : String(error)
          } — re-reading`,
        );
        return this.prisma.member.findUnique({
          where: { phoneNumber: fallbackE164 },
          select: MEMBER_SELECT,
        });
      }
    }

    if (wid && this.isLid(wid)) return this.createLidStub(wid);
    return null;
  }

  /**
   * A privacy-id sender whose number we cannot see: keep them as an
   * unverified Member keyed on the LID so they are answered, archived and
   * counted, instead of silently dropped.
   */
  private async createLidStub(lid: string): Promise<ResolvedBotMember | null> {
    try {
      const created = await this.prisma.member.create({
        data: {
          phoneNumber: null,
          whatsappId: lid,
          whatsappLinkedAt: new Date(),
          isVerified: false,
          preferredLanguage: null,
        },
        select: MEMBER_SELECT,
      });
      this.logger.log(
        'Created bot-stub Member for a WhatsApp privacy id (no phone yet).',
      );
      return created;
    } catch {
      // Two deliveries raced: the other one created it.
      return this.prisma.member.findUnique({
        where: { whatsappId: lid },
        select: MEMBER_SELECT,
      });
    }
  }

  /**
   * WhatsApp revealed the number behind a LID we already keep. Add it to that
   * Member when nobody else owns the number; never merge two Members here.
   */
  private async attachPhoneToLidStub(
    lid: string,
    e164: string,
  ): Promise<ResolvedBotMember | null> {
    const stub = await this.prisma.member.findUnique({
      where: { whatsappId: lid },
      select: MEMBER_SELECT,
    });
    if (!stub) return null;
    if (stub.phoneNumber) return stub;
    const owner = await this.prisma.member.findUnique({
      where: { phoneNumber: e164 },
      select: { id: true },
    });
    if (owner) return null;
    return this.prisma.member.update({
      where: { id: stub.id },
      data: { phoneNumber: e164 },
      select: MEMBER_SELECT,
    });
  }

  /**
   * Adds a number the contact typed to their Member, only after the SMS code
   * sent to that number was entered (the caller proves possession first).
   *
   * - No one owns the number: it is added to this Member.
   * - An existing Member owns it (the person already signed up on the web or
   *   at a clinic): the privacy id moves to that Member and this chat's threads
   *   follow, so they keep one record. Their existing data is never copied to
   *   or exposed through the stub.
   * - The owner is already linked to a different privacy id: refused.
   */
  async linkVerifiedPhone(
    memberId: string,
    phone: string,
  ): Promise<
    | { result: 'added' | 'linked_existing'; memberId: string }
    | { result: 'already_set' | 'invalid' | 'conflict' }
  > {
    const e164 = this.normalizeToE164(phone);
    if (!/^\+[1-9]\d{6,14}$/.test(e164)) return { result: 'invalid' };
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      select: { id: true, phoneNumber: true, whatsappId: true },
    });
    if (!member) return { result: 'invalid' };
    if (member.phoneNumber) return { result: 'already_set' };
    const owner =
      (await this.prisma.member.findUnique({
        where: { phoneNumber: e164 },
        select: MEMBER_SELECT,
      })) ?? (await this.findByPhoneSuffix(e164));
    if (!owner || owner.id === memberId) {
      await this.prisma.member.update({
        where: { id: memberId },
        data: { phoneNumber: e164 },
      });
      return { result: 'added', memberId };
    }
    const lid = member.whatsappId;
    if (!lid || !this.isLid(lid)) return { result: 'conflict' };
    if (
      owner.whatsappId &&
      this.isLid(owner.whatsappId) &&
      owner.whatsappId !== lid
    ) {
      return { result: 'conflict' };
    }
    await this.prisma.$transaction([
      this.prisma.member.update({
        where: { id: memberId },
        data: { whatsappId: null },
      }),
      this.prisma.member.update({
        where: { id: owner.id },
        data: { whatsappId: lid, whatsappLinkedAt: new Date() },
      }),
      this.prisma.botChatThread.updateMany({
        where: { memberId },
        data: { memberId: owner.id },
      }),
    ]);
    this.logger.log(
      `Linked a WhatsApp privacy id to existing member ${owner.id} after SMS verification.`,
    );
    return { result: 'linked_existing', memberId: owner.id };
  }

  /** Where to reach a contact on WhatsApp: their number, else their privacy id. */
  replyAddress(
    member: Pick<ResolvedBotMember, 'phoneNumber' | 'whatsappId'>,
  ): string | null {
    return member.phoneNumber ?? member.whatsappId ?? null;
  }

  /**
   * Read-only lookup by phone for authorised staff. Unlike resolveMember this
   * never creates a stub or links a WhatsApp id; it returns null when there is
   * no exact or unambiguous suffix match.
   */
  async lookupMemberByPhone(phone: string): Promise<ResolvedBotMember | null> {
    const e164 = this.normalizeToE164(phone);
    if (!e164) return null;
    return (
      (await this.prisma.member.findUnique({
        where: { phoneNumber: e164 },
        select: MEMBER_SELECT,
      })) ?? (await this.findByPhoneSuffix(e164))
    );
  }

  /**
   * Last-resort phone match: a Member stored as "0712 345 678" or with a
   * different country-code formatting still has the same trailing digits as
   * the WhatsApp sender. Matching the last nine avoids telling a real member
   * that the bot cannot recognise their number.
   */
  private async findByPhoneSuffix(
    e164: string,
  ): Promise<ResolvedBotMember | null> {
    const digits = e164.replace(/[^\d]/g, '');
    if (digits.length < 9) return null;
    const suffix = digits.slice(-9);
    const matches = await this.prisma.member.findMany({
      where: { phoneNumber: { endsWith: suffix } },
      select: MEMBER_SELECT,
      take: 2,
    });
    if (matches.length === 1) {
      this.logger.warn(
        `Matched ${this.mask(e164)} to an existing member by phone suffix.`,
      );
      return matches[0];
    }
    return null;
  }

  private mask(phone: string): string {
    return `***${(phone || '').slice(-4)}`;
  }
}
