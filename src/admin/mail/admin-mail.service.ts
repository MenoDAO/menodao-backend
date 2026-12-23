import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import MailComposer = require('nodemailer/lib/mail-composer');
import { PrismaService } from '../../prisma/prisma.service';
import { MailStorage } from './mail-storage';
import { address, attachmentType, cleanFilename, MAX_ATTACHMENT_BYTES, MAX_MIME_BYTES } from './mail-security';

export type MailAdmin = { id: string; role: string; isActive: boolean };
export type MailUpload = { originalname: string; mimetype: string; buffer: Buffer };
export interface SendMailInput {
  operationId: string;
  aliasId?: string;
  to?: string;
  subject?: string;
  text: string;
  replyToId?: string;
}

const SUMMARY = {
  id: true, sender: true, subject: true, recipients: true, receivedAt: true,
  direction: true, folder: true, threadId: true, verdict: true, deliveryAliases: true,
} satisfies Prisma.MailMessageSelect;

@Injectable()
export class AdminMailService {
  constructor(
    private readonly db: PrismaService,
    private readonly storage: MailStorage,
    private readonly config: ConfigService,
  ) {}

  mailboxScope(admin: MailAdmin, send = false): Prisma.MailboxWhereInput {
    if (!this.storage.enabled || !admin.isActive) return { id: { in: [] } };
    return {
      active: true,
      ...(!send && admin.role === 'SUPER_ADMIN'
        ? {}
        : { memberships: { some: {
          adminId: admin.id, admin: { isActive: true },
          canRead: true, ...(send ? { canSend: true } : {}),
        } } }),
    };
  }

  async listMailboxes(admin: MailAdmin) {
    const rows = await this.db.mailbox.findMany({
      where: this.mailboxScope(admin),
      orderBy: { label: 'asc' },
      select: {
        id: true, label: true, type: true,
        aliases: { where: { active: true }, select: { id: true, address: true, isDefault: true } },
        memberships: { where: { adminId: admin.id }, select: { canRead: true, canSend: true } },
      },
    });
    return rows.map(({ memberships, ...row }) => ({
      ...row, canSend: memberships.some(({ canRead, canSend }) => canRead && canSend),
    }));
  }

  private async mailbox(admin: MailAdmin, id: string, send = false) {
    const row = await this.db.mailbox.findFirst({ where: { id, AND: [this.mailboxScope(admin, send)] } });
    if (!row) throw new NotFoundException();
    return row;
  }

  private messages(admin: MailAdmin, mailboxId: string): Prisma.MailMessageWhereInput {
    return {
      mailboxId, mailbox: this.mailboxScope(admin),
      ...(this.storage.expiryEnabled ? { expiresAt: { gt: new Date() } } : {}),
    };
  }

  async list(admin: MailAdmin, mailboxId: string, folder = 'INBOX', cursor?: string, search?: string) {
    await this.mailbox(admin, mailboxId);
    if (!['INBOX', 'SENT', 'SPAM'].includes(folder)) throw new BadRequestException('Invalid folder');
    const where: Prisma.MailMessageWhereInput = { ...this.messages(admin, mailboxId), folder };
    if (search?.trim()) {
      const contains = search.trim().slice(0, 150);
      where.OR = [{ subject: { contains, mode: 'insensitive' } }, { sender: { contains, mode: 'insensitive' } }];
    }
    const anchor = cursor ? await this.db.mailMessage.findFirst({
      where: { ...where, id: cursor }, select: { id: true, receivedAt: true },
    }) : null;
    if (cursor && !anchor) throw new NotFoundException();
    const rows = await this.db.mailMessage.findMany({
      where: anchor ? { AND: [where, { OR: [
        { receivedAt: { lt: anchor.receivedAt } }, { receivedAt: anchor.receivedAt, id: { lt: anchor.id } },
      ] }] } : where,
      take: 31, orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
      select: { ...SUMMARY, reads: { where: { adminId: admin.id }, select: { readAt: true } },
        outbox: { where: { kind: 'SEND' }, select: { state: true, deliveryOutcome: true } } },
    });
    return {
      items: rows.slice(0, 30).map(({ reads, ...row }) => ({ ...row, unread: row.direction === 'INBOUND' && !reads.length })),
      cursor: rows.length > 30 ? rows[29].id : null,
    };
  }

  async detail(admin: MailAdmin, mailboxId: string, id: string) {
    const where = this.messages(admin, mailboxId);
    const row = await this.db.mailMessage.findFirst({
      where: { ...where, id },
      select: {
        ...SUMMARY, bodyKey: true, replyTo: true,
        attachments: { select: { id: true, name: true, bytes: true, mediaType: true, scan: true } },
        outbox: { where: { kind: 'SEND' }, select: { state: true, deliveryOutcome: true } },
      },
    });
    if (!row) throw new NotFoundException();
    const { bodyKey, ...message } = row;
    const text = bodyKey ? (await this.storage.get(bodyKey)).toString('utf8') : '';
    const thread = await this.db.mailMessage.findMany({
      where: { ...where, threadId: row.threadId }, select: SUMMARY,
      take: 50, orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
    });
    return { ...message, text, thread };
  }

  async markRead(admin: MailAdmin, mailboxId: string, id: string) {
    const row = await this.db.mailMessage.findFirst({ where: { ...this.messages(admin, mailboxId), id }, select: { id: true } });
    if (!row) throw new NotFoundException();
    await this.db.mailRead.upsert({
      where: { messageId_adminId: { messageId: id, adminId: admin.id } },
      create: { messageId: id, adminId: admin.id }, update: {},
    });
    return { ok: true };
  }

  async release(admin: MailAdmin, mailboxId: string, id: string, ip: string) {
    await this.db.$transaction(async (tx) => {
      const result = await tx.mailMessage.updateMany({
        where: { ...this.messages(admin, mailboxId), id, folder: 'SPAM' },
        data: { folder: 'INBOX' },
      });
      if (!result.count) throw new NotFoundException();
      await tx.auditLog.create({ data: {
        adminId: admin.id, action: 'MAIL_RELEASE_SPAM', targetType: 'MAIL_MESSAGE',
        targetId: id, ipAddress: ip, reason: 'Moved message to Inbox',
      } });
    });
    return { ok: true };
  }

  async attachment(admin: MailAdmin, mailboxId: string, messageId: string, id: string) {
    const row = await this.db.mailAttachment.findFirst({
      where: { id, messageId, message: this.messages(admin, mailboxId) },
    });
    if (!row) throw new NotFoundException();
    if (row.scan !== 'CLEAN' || !row.key) throw new ForbiddenException('Attachment has no clean scan');
    return { ...row, data: await this.storage.get(row.key) };
  }

  async send(admin: MailAdmin, mailboxId: string, input: SendMailInput, uploads: MailUpload[], ip: string,
    onQueue?: (tx: Prisma.TransactionClient, messageId: string, sender: string) => Promise<void>,
  ) {
    await this.mailbox(admin, mailboxId, true);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.operationId ?? '')) {
      throw new BadRequestException('Invalid operation ID');
    }
    const operationId = `send:${admin.id}:${mailboxId}:${input.operationId.toLowerCase()}`;
    const existing = () => this.db.mailOutbox.findFirst({
      where: { id: operationId, message: this.messages(admin, mailboxId) },
      select: { messageId: true, state: true },
    });
    const previous = await existing();
    if (previous) return previous;
    const reply = input.replyToId ? await this.db.mailMessage.findFirst({
      where: { ...this.messages(admin, mailboxId), id: input.replyToId, direction: 'INBOUND' },
    }) : null;
    if (input.replyToId && !reply) throw new NotFoundException();
    if (reply?.folder === 'SPAM') throw new BadRequestException('Review this message before replying');
    const alias = await this.db.mailboxAlias.findFirst({
      where: { mailboxId, active: true, ...(input.aliasId ? { id: input.aliasId }
        : reply ? { canonical: { in: reply.deliveryAliases } } : {}), mailbox: this.mailboxScope(admin, true) },
      orderBy: [{ isDefault: 'desc' }, { canonical: 'asc' }],
    });
    if (!alias) throw new NotFoundException();
    const recipients = reply ? [address(reply.replyTo ?? reply.sender)] :
      [...new Set((input.to ?? '').split(',').map(address))];
    const subject = reply ? (/^re:/i.test(reply.subject) ? reply.subject : `Re: ${reply.subject}`) : input.subject?.trim();
    if (!subject || subject.length > 400 || /[\r\n]/.test(subject) || recipients.length > 20 ||
        typeof input.text !== 'string' || !input.text.trim() || input.text.length > 500_000) {
      throw new BadRequestException('Check the recipients, subject, and message');
    }
    if (uploads.length > 10 || uploads.reduce((bytes, file) => bytes + file.buffer.length, 0) > MAX_ATTACHMENT_BYTES) {
      throw new BadRequestException('Use up to 10 attachments totaling 25 MB, or share a recipient-restricted link');
    }
    const id = randomUUID();
    const rfcMessageId = `<${id}@${alias.canonical.split('@')[1]}>`;
    const attachments: Array<{ filename: string; contentType: string; content: Buffer }> = [];
    for (const file of uploads) {
      const name = cleanFilename(file.originalname);
      const mediaType = attachmentType(name, file.buffer);
      if (!mediaType || (file.mimetype !== mediaType && file.mimetype !== 'application/octet-stream')) {
        throw new BadRequestException('Attachment type could not be verified');
      }
      attachments.push({ filename: name, contentType: mediaType, content: file.buffer });
    }
    const scanResults = await Promise.all(attachments.map(({ content }) => this.storage.scanAttachment(content)));
    if (scanResults.includes(false)) {
      throw new BadRequestException('Attachment did not pass the malware scan');
    }
    const raw = await new MailComposer({
      from: alias.address, to: recipients, subject, text: input.text, messageId: rfcMessageId,
      inReplyTo: reply?.rfcMessageId ?? undefined, references: reply?.rfcMessageId ?? undefined,
      attachments, disableFileAccess: true, disableUrlAccess: true,
    }).compile().build();
    if (raw.length >= MAX_MIME_BYTES) throw new BadRequestException('Encoded message is too large');
    const prefix = `messages/${id}`;
    const keys = [`${prefix}/raw`, `${prefix}/text`];
    const now = new Date();
    try {
      await this.storage.put(keys[0], raw);
      await this.storage.put(keys[1], input.text);
      const files: Prisma.MailAttachmentCreateWithoutMessageInput[] = [];
      for (const file of attachments) {
        const key = `${prefix}/attachments/${randomUUID()}`;
        keys.push(key);
        await this.storage.put(key, file.content);
        files.push({ name: file.filename, mediaType: file.contentType, bytes: file.content.length, key, scan: 'CLEAN' });
      }
      await this.db.$transaction(async (tx) => {
        const grant = await tx.mailboxAlias.findFirst({
          where: { id: alias.id, mailboxId, active: true, mailbox: this.mailboxScope(admin, true) }, select: { id: true },
        });
        if (!grant) throw new NotFoundException();
        // Grant state and the existing outbox commit together or both roll back.
        if (onQueue) await onQueue(tx, id, alias.address);
        await tx.mailMessage.create({ data: {
          id, mailboxId, rfcMessageId, threadId: reply?.threadId ?? id,
          direction: 'OUTBOUND', folder: 'SENT', receivedAt: now,
          expiresAt: new Date(+now + 90 * 86_400_000),
          sender: alias.address, recipients, deliveryAliases: [], subject,
          rawKey: keys[0], bodyKey: keys[1], verdict: 'CLEAN',
          attachments: { create: files },
          outbox: { create: { id: operationId, actorId: admin.id, kind: 'SEND' } },
        } });
        await tx.auditLog.create({ data: {
          adminId: admin.id, action: 'MAIL_QUEUE_SEND', targetType: 'MAIL_MESSAGE',
          targetId: id, ipAddress: ip, reason: 'Queued work email',
        } });
      });
    } catch (error) {
      // A concurrent retry can have won the unique operation ID.
      const winner = await existing();
      if (winner?.messageId === id) return winner;
      await Promise.allSettled(keys.map((key) => this.storage.delete(key)));
      if (winner) return winner;
      throw error;
    }
    return { messageId: id, state: 'PENDING' };
  }

  async management(admin: MailAdmin) {
    if (!this.storage.enabled || !admin.isActive || admin.role !== 'SUPER_ADMIN') throw new ForbiddenException();
    const [mailboxes, admins] = await Promise.all([
      this.db.mailbox.findMany({
        orderBy: { label: 'asc' },
        include: { aliases: true, memberships: true, destination: true },
      }),
      this.db.adminUser.findMany({
        where: { isActive: true }, orderBy: { username: 'asc' },
        select: { id: true, username: true },
      }),
    ]);
    return { mailboxes, admins };
  }

  async provision(admin: MailAdmin, id: string | undefined, input: ProvisionMailbox, ip: string) {
    if (!this.storage.enabled || !admin.isActive || admin.role !== 'SUPER_ADMIN') throw new ForbiddenException();
    const canonical = input.alias ? address(input.alias.address) : undefined;
    if (canonical && !['menodao.org', 'drpapifoundation.org'].includes(canonical.split('@')[1])) {
      throw new BadRequestException('Choose an approved work domain');
    }
    return this.db.$transaction(async (tx) => {
      if (id && !(await tx.mailbox.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundException();
      const row = id ? await tx.mailbox.update({ where: { id }, data: { label: input.label, active: input.active } })
        : await tx.mailbox.create({ data: { label: input.label, type: input.type, active: input.active } });
      if (input.alias && canonical) {
        const { active, isDefault } = input.alias;
        const existing = await tx.mailboxAlias.findUnique({ where: { canonical } });
        if (existing && existing.mailboxId !== row.id) throw new ConflictException('Alias is already assigned');
        if (isDefault) await tx.mailboxAlias.updateMany({ where: { mailboxId: row.id }, data: { isDefault: false } });
        const data = { active, isDefault, address: input.alias.address.trim() };
        await tx.mailboxAlias.upsert({
          where: { canonical }, update: data, create: { ...data, canonical, mailboxId: row.id },
        });
      }
      if (input.membership) {
        const { adminId, canRead, canSend } = input.membership;
        const member = await tx.adminUser.findUnique({ where: { id: adminId }, select: { isActive: true } });
        if (!member || (!member.isActive && (canRead || canSend))) throw new BadRequestException('Choose an active admin');
        if (canSend && !canRead) throw new BadRequestException('Send access requires read access');
        await tx.mailboxMembership.upsert({
          where: { mailboxId_adminId: { mailboxId: row.id, adminId } },
          create: { mailboxId: row.id, adminId, canRead, canSend }, update: { canRead, canSend },
        });
      }
      if (input.destination) {
        const email = address(input.destination.address);
        const existing = await tx.notificationDestination.findUnique({ where: { mailboxId: row.id } });
        const verifiedAt = input.destination.verified ? new Date() : existing?.address === email ? existing.verifiedAt : null;
        if (input.destination.enabled && !verifiedAt) throw new BadRequestException('Verify the notification destination first');
        const data = { address: email, enabled: input.destination.enabled, verifiedAt };
        await tx.notificationDestination.upsert({ where: { mailboxId: row.id }, update: data, create: { ...data, mailboxId: row.id } });
      }
      await tx.auditLog.create({ data: {
        adminId: admin.id, action: 'MAIL_PROVISION', targetType: 'MAILBOX', targetId: row.id,
        ipAddress: ip, reason: 'Updated mailbox configuration',
        metadata: { aliasChanged: !!input.alias, membershipAdminId: input.membership?.adminId, destinationChanged: !!input.destination },
      } });
      return row;
    });
  }
}

export interface ProvisionMailbox {
  label: string;
  type: string;
  active?: boolean;
  alias?: { address: string; active: boolean; isDefault: boolean };
  membership?: { adminId: string; canRead: boolean; canSend: boolean };
  destination?: { address: string; enabled: boolean; verified: boolean };
}
