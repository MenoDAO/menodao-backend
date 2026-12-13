import { Cron } from '@nestjs/schedule';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AssemblyAiService } from '../assemblyai/assemblyai.service';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const minutes = (value: number) => new Date(Date.now() + value * 60_000);
const instructions =
  'Doctor mode. Send *cases* to see your assigned open visits, then *case* and the reference. Send notes about that visit and review them before saving.';

@Injectable()
export class DoctorWhatsappService {
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
    private readonly transcription: AssemblyAiService,
  ) {}

  @Cron('*/5 * * * *')
  async clearExpiredDrafts() {
    await this.db.doctorBotSession.updateMany({
      where: { activeUntil: { lte: new Date() } },
      data: {
        activeUntil: null,
        visitId: null,
        draft: null,
        draftSource: null,
        draftRef: null,
      },
    });
  }

  private pilot() {
    const id = this.config.get<string>('BOT_DOCTOR_PILOT_STAFF_ID');
    const rawPhone = this.config
      .get<string>('BOT_DOCTOR_PILOT_PHONE')
      ?.replace(/^\+/, '');
    const instance = this.config.get<string>('BOT_DOCTOR_PILOT_INSTANCE');
    return id && rawPhone && /^254[17]\d{8}$/.test(rawPhone) && instance
      ? { id, phone: rawPhone, instance }
      : null;
  }

  private async clinician(staffId: string) {
    return this.db.staffUser.findFirst({
      where: { id: staffId, isActive: true, clinicId: { not: null } },
      select: { clinicId: true },
    });
  }

  async pairingStatus(staffId: string) {
    const pilot = this.pilot();
    return {
      enabled: Boolean(
        pilot?.id === staffId &&
        (await this.matchSender(pilot.phone, pilot.instance)),
      ),
    };
  }

  async createPairingCode(staffId: string) {
    if (!(await this.pairingStatus(staffId)).enabled)
      throw new ForbiddenException(
        'Doctor WhatsApp access has not been enabled for this staff account.',
      );
    const code = randomBytes(16).toString('hex');
    const data = {
      pairingHash: hash(code),
      pairExpiresAt: minutes(5),
      activeUntil: null,
      visitId: null,
      draft: null,
      draftSource: null,
      draftRef: null,
    };
    await this.db.doctorBotSession.upsert({
      where: { staffId },
      create: { staffId, ...data },
      update: data,
    });
    return { command: `doctor pair ${code}`, expiresInSeconds: 300 };
  }

  async matchSender(sender: string, instance?: string) {
    const pilot = this.pilot();
    if (!pilot || pilot.phone !== sender || pilot.instance !== instance)
      return null;
    // The pilot names one exact instance. Its provider follows from the id, and
    // no other session or active instance is accepted in its place.
    const isOpenWa = pilot.instance.startsWith('openwa:');
    if (
      !isOpenWa &&
      (this.config.get('BOT_WHATSAPP_PROVIDER') ?? 'flaresend') !== 'flaresend'
    )
      return null;
    const [staff, registered] = await Promise.all([
      this.clinician(pilot.id),
      this.db.botWhatsappInstance.findFirst({
        where: isOpenWa
          ? // OpenWA sessions each reply from themselves; registration is the gate.
            { provider: 'openwa', providerId: pilot.instance }
          : {
              provider: 'flaresend',
              providerId: pilot.instance,
              isActive: true,
            },
        select: { id: true },
      }),
    ]);
    if (!registered) return null;
    return staff?.clinicId
      ? { staffId: pilot.id, clinicId: staff.clinicId }
      : null;
  }

  private whereVisit(actor: {
    staffId: string;
    clinicId: string;
  }): Prisma.VisitWhereInput {
    return {
      staffId: actor.staffId,
      status: 'OPEN',
      hasConsent: true,
      staff: { is: { isActive: true, clinicId: actor.clinicId } },
      appointment: {
        is: {
          clinicId: actor.clinicId,
          doctorId:
            this.config.get<string>('BOT_DOCTOR_PILOT_CLINIC_DOCTOR_ID') ||
            null,
        },
      },
    };
  }

  private initials(name: string | null) {
    return (
      name
        ?.trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part[0])
        .join('.')
        .toUpperCase() || 'Patient'
    );
  }

  async handleText(
    actor: { staffId: string; clinicId: string },
    message: string,
  ) {
    const text = message.trim();
    const teamCommand = /^doctor(?:\b|$)/i.test(text);
    const pair = /^doctor pair ([a-f0-9]{32})$/i.exec(text);
    const pairingHelp =
      'Open your staff account to generate a doctor pairing code. Then send the pairing command here.';
    if (pair) {
      const paired = await this.db.doctorBotSession.updateMany({
        where: {
          staffId: actor.staffId,
          pairingHash: hash(pair[1].toLowerCase()),
          pairExpiresAt: { gt: new Date() },
        },
        data: {
          pairingHash: null,
          pairExpiresAt: null,
          activeUntil: minutes(20),
        },
      });
      return paired.count
        ? instructions
        : 'That pairing code is invalid or expired. Generate a new one in the staff portal.';
    }
    const session = await this.db.doctorBotSession.findUnique({
      where: { staffId: actor.staffId },
    });
    if (!session?.activeUntil || session.activeUntil <= new Date())
      return teamCommand ? pairingHelp : null;
    if (/^doctor exit$/i.test(text)) {
      await this.db.doctorBotSession.updateMany({
        where: { staffId: actor.staffId, updatedAt: session.updatedAt },
        data: {
          activeUntil: null,
          visitId: null,
          draft: null,
          draftSource: null,
          draftRef: null,
        },
      });
      return 'Doctor session ended.';
    }
    if (/^doctor$/i.test(text)) return instructions;

    const where = this.whereVisit(actor);
    if (/^cases$/i.test(text)) {
      const rows = await this.db.visit.findMany({
        where,
        orderBy: { checkedInAt: 'desc' },
        take: 10,
        select: {
          id: true,
          checkedInAt: true,
          member: { select: { fullName: true } },
        },
      });
      return rows.length
        ? 'Your open cases\n' +
            rows
              .map(
                (row) =>
                  `${row.id.slice(0, 8)} · ${this.initials(row.member.fullName)} · ${row.checkedInAt.toLocaleTimeString('en-KE', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' })}`,
              )
              .join('\n') +
            '\n\nReply *case* and the reference.'
        : 'You have no open, consented visits assigned to your staff account.';
    }
    const reference = /^case ([a-f0-9]{8})$/i.exec(text)?.[1];
    if (reference) {
      const matches = await this.db.visit.findMany({
        where: { ...where, id: { startsWith: reference.toLowerCase() } },
        select: { id: true },
        take: 2,
      });
      if (matches.length !== 1)
        return 'That case is unavailable. Reply *cases* for your assigned visits.';
      if (session.draft)
        return 'Save or discard the current draft before changing cases.';
      const selected = await this.db.doctorBotSession.updateMany({
        where: {
          staffId: actor.staffId,
          updatedAt: session.updatedAt,
          draft: null,
          activeUntil: { gt: new Date() },
        },
        data: { visitId: matches[0].id },
      });
      return selected.count
        ? `Case ${reference} selected. Send your clinical note.`
        : 'Your session changed. Select the case again.';
    }
    if (/^discard note$/i.test(text)) {
      await this.db.doctorBotSession.updateMany({
        where: { staffId: actor.staffId, updatedAt: session.updatedAt },
        data: { draft: null, draftSource: null, draftRef: null },
      });
      return 'Draft discarded.';
    }
    const save = /^save note(?: ([a-f0-9]{8}))?$/i.exec(text);
    if (save) {
      if (!session.visitId || !session.draft || !session.draftSource)
        return 'There is no draft to save.';
      if (!session.draftRef || save[1]?.toLowerCase() !== session.draftRef)
        return 'Use the save reference shown on your current draft.';
      const { visitId, draft, draftSource } = session;
      const saved = await this.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`;
        const visit = await tx.visit.findFirst({
          where: { ...where, id: visitId },
          select: { id: true },
        });
        if (!visit) return false;
        const claim = await tx.doctorBotSession.updateMany({
          where: {
            staffId: actor.staffId,
            updatedAt: session.updatedAt,
            visitId,
            draftRef: session.draftRef,
            activeUntil: { gt: new Date() },
          },
          data: { draft: null, draftSource: null, draftRef: null },
        });
        if (!claim.count) return false;
        await tx.doctorVisitNote.create({
          data: {
            visitId,
            staffId: actor.staffId,
            body: draft,
            source: draftSource,
          },
        });
        return true;
      });
      return saved
        ? `Saved the note to case ${visitId.slice(0, 8)}.`
        : 'The visit or draft changed. Review the case before saving.';
    }
    return this.stageNote(actor, session, text, 'WHATSAPP_TEXT');
  }

  private async stageNote(
    actor: { staffId: string; clinicId: string },
    session: {
      activeUntil: Date | null;
      visitId: string | null;
      updatedAt: Date;
      draft: string | null;
    },
    text: string,
    source: string,
  ) {
    if (!session.visitId)
      return 'Select a case first. Reply *cases* for your assigned visits.';
    if (session.draft)
      return 'A draft is already open. Use the save command shown on it, or reply *discard note*.';
    if (text.length < 12 || text.length > 2500)
      return 'Send a note between 12 and 2,500 characters with the relevant findings and your decision.';
    const visit = await this.db.visit.findFirst({
      where: { ...this.whereVisit(actor), id: session.visitId },
      select: { id: true },
    });
    if (!visit) return 'This visit is no longer available.';
    const draftRef = randomBytes(4).toString('hex');
    const staged = await this.db.doctorBotSession.updateMany({
      where: {
        staffId: actor.staffId,
        updatedAt: session.updatedAt,
        visitId: session.visitId,
        draft: null,
        activeUntil: { gt: new Date() },
      },
      data: { draft: text, draftSource: source, draftRef },
    });
    return staged.count
      ? `Draft for case ${session.visitId.slice(0, 8)}\n\n${text}\n\nReply *save note ${draftRef}* to file it or *discard note* to replace it.`
      : 'The session changed. Select the case again before sending a note.';
  }

  async handleVoice(
    actor: { staffId: string; clinicId: string },
    buffer: () => Promise<Buffer | null>,
  ) {
    const session = await this.db.doctorBotSession.findUnique({
      where: { staffId: actor.staffId },
    });
    if (!session?.activeUntil || session.activeUntil <= new Date())
      return session?.visitId
        ? 'Start a verified doctor session before sending clinical notes.'
        : null;
    if (!session.visitId)
      return 'Select an assigned case before sending a voice note.';
    if (session.draft) return 'Save or discard your open draft first.';
    if (this.config.get('BOT_DOCTOR_VOICE_ENABLED') !== 'true')
      return 'Use text for clinical notes in this pilot.';
    const visit = await this.db.visit.findFirst({
      where: { ...this.whereVisit(actor), id: session.visitId },
      select: { id: true },
    });
    if (!visit) return 'This visit is no longer available.';
    const audio = await buffer();
    if (!audio) return 'Send the voice note again or type your note.';
    const result = await this.transcription.transcribeAudio(audio);
    if (!result.text?.trim() || (result.confidence ?? 0) < 0.8)
      return 'The recording wasn’t clear enough to draft a clinical note. Type it or send a clearer recording.';
    return this.stageNote(
      actor,
      session,
      result.text.trim(),
      'WHATSAPP_DICTATION',
    );
  }
}
