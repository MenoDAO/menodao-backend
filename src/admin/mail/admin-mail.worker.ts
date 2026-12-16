import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AddressObject, simpleParser } from 'mailparser';
import { PrismaService } from '../../prisma/prisma.service';
import { MailStorage } from './mail-storage';
import { address, attachmentType, cleanFilename, scanFile } from './mail-security';

const DAY_MS = 86_400_000;

export interface Receipt {
  id: string;
  receivedAt: string;
  recipients: string[];
  spam: string;
  virus: string;
  dmarc?: string;
  import?: boolean;
}

function safeAddress(input: unknown) {
  try { return address(input); } catch { return undefined; }
}

function headerAddresses(input?: AddressObject | AddressObject[]) {
  return (Array.isArray(input) ? input : input ? [input] : [])
    .flatMap(({ value }) => value.map(({ address }) => safeAddress(address)))
    .filter((item): item is string => Boolean(item));
}

@Injectable()
export class AdminMailWorker {
  private readonly logger = new Logger(AdminMailWorker.name);
  private readonly sqs: SQSClient;
  private readonly ses: SESv2Client;
  private polling = false;
  private sending = false;

  constructor(
    private readonly db: PrismaService,
    private readonly storage: MailStorage,
    private readonly config: ConfigService,
  ) {
    const region = this.config.get<string>('ADMIN_MAIL_REGION') || 'us-east-1';
    this.sqs = new SQSClient({ region });
    this.ses = new SESv2Client({ region, maxAttempts: 1 });
  }

  @Interval(10_000)
  async poll() {
    const QueueUrl = this.config.get<string>('ADMIN_MAIL_QUEUE_URL');
    if (!this.storage.enabled || !QueueUrl || this.polling) return;
    this.polling = true;
    try {
      const batch = await this.sqs.send(new ReceiveMessageCommand({
        QueueUrl, WaitTimeSeconds: 5, VisibilityTimeout: 300, MaxNumberOfMessages: 1,
      }));
      for (const item of batch.Messages ?? []) {
        if (!item.Body || !item.ReceiptHandle) continue;
        const handle = item.ReceiptHandle;
        const lease = setInterval(() => {
          void this.sqs.send(new ChangeMessageVisibilityCommand({
            QueueUrl, ReceiptHandle: handle, VisibilityTimeout: 300,
          })).catch(() => this.logger.warn('Mail queue visibility renewal failed'));
        }, 90_000);
        try {
          const event = JSON.parse(item.Body);
          if (event.kind === 'delivery') await this.delivery(event);
          else await this.ingest(event);
          await this.sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: item.ReceiptHandle }));
        } catch {
          this.logger.warn(`Mail queue item failed id=${item.MessageId ?? 'unknown'}`);
        } finally {
          clearInterval(lease);
        }
      }
    } catch {
      this.logger.warn('Mail queue poll failed');
    } finally {
      this.polling = false;
    }
  }

  async ingest(event: Receipt): Promise<number> {
    const receivedAt = new Date(event.receivedAt);
    if (
      typeof event.id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(event.id) ||
      !Number.isFinite(+receivedAt) || +receivedAt > Date.now() + 300_000 ||
      !Array.isArray(event.recipients)
    ) throw new Error('MAIL_INVALID_RECEIPT');

    const aliases = await this.db.mailboxAlias.findMany({
      where: {
        canonical: { in: [...new Set(event.recipients.map(safeAddress).filter((item): item is string => Boolean(item)))] },
        active: true, mailbox: { active: true },
      },
      include: { mailbox: { include: { destination: true } } },
      orderBy: [{ isDefault: 'desc' }, { canonical: 'asc' }],
    });
    const groups = new Map<string, typeof aliases>();
    for (const alias of aliases) {
      const group = groups.get(alias.mailboxId) ?? [];
      group.push(alias);
      groups.set(alias.mailboxId, group);
    }
    if (!groups.size) return 0;

    const rawKey = `raw/${event.id}`;
    const raw = await this.storage.get(rawKey);
    const parsed = await simpleParser(raw, { skipHtmlToText: false, skipImageLinks: true, skipTextToHtml: true });
    const sender = headerAddresses(parsed.from)[0];
    const replyTo = headerAddresses(parsed.replyTo)[0];
    const differentReplyDomain = sender && replyTo && sender.split('@')[1] !== replyTo.split('@')[1];
    const clean = !event.import && Boolean(sender) && event.spam === 'PASS' &&
      event.virus === 'PASS' && event.dmarc !== 'FAIL' && !differentReplyDomain;
    const expiresAt = new Date(+receivedAt + (clean ? 90 : 30) * DAY_MS);
    if (this.storage.expiryEnabled && +expiresAt <= Date.now()) return 0;
    const folder = clean ? 'INBOX' : 'SPAM';
    const messageId = parsed.messageId?.trim();
    const validId = (value: string) => value.length < 998 && /^<[^<>@\s]+@[^<>@\s]+>$/.test(value);
    const references = [
      ...(parsed.inReplyTo ? [parsed.inReplyTo] : []),
      ...(Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : []),
    ].map((value) => value.trim()).filter(validId).slice(-30);
    // SES supplies its own Message-ID on outbound delivery. Correlate that
    // provider ID only inside this mailbox and with a known participant.
    const sesReferences = references.flatMap((value) => {
      const match = /^<([a-z0-9-]+)@(?:[a-z0-9-]+\.)*amazonses\.com>$/i.exec(value);
      return match ? [match[1]] : [];
    });
    const text = event.virus === 'FAIL' ? '' : (parsed.text ?? '').slice(0, 1_000_000);
    const attachments: Array<{ name: string; type: string; content: Buffer; clean: boolean }> = [];
    for (const part of parsed.attachments) {
      const name = cleanFilename(part.filename);
      const type = attachmentType(name, part.content);
      const passed = type && type === part.contentType && event.virus !== 'FAIL' &&
        await scanFile(this.config.get('ADMIN_MAIL_CLAMD_SOCKET'), part.content);
      attachments.push({ name, type: type ?? 'application/octet-stream', content: part.content, clean: Boolean(passed) });
    }

    let delivered = 0;
    for (const [mailboxId, group] of groups) {
      const existing = await this.db.mailMessage.findUnique({
        where: { mailboxId_receiptId: { mailboxId, receiptId: event.id } }, select: { id: true },
      });
      if (existing) continue;
      const id = createHash('sha256').update(mailboxId).update(':').update(event.id).digest('hex');
      const prefix = `messages/${id}`;
      const bodyKey = `${prefix}/text`;
      await this.storage.put(bodyKey, text);
      const files: Prisma.MailAttachmentCreateWithoutMessageInput[] = [];
      for (const [index, part] of attachments.entries()) {
        const key = part.clean ? `${prefix}/attachments/${index}` : null;
        if (key) await this.storage.put(key, part.content);
        files.push({ name: part.name, mediaType: part.type, bytes: part.content.length, key, scan: part.clean ? 'CLEAN' : 'BLOCKED' });
      }
      try {
        const stored = await this.db.$transaction(async (tx) => {
          const active = await tx.mailboxAlias.findMany({
            where: { mailboxId, canonical: { in: group.map(({ canonical }) => canonical) }, active: true, mailbox: { active: true } },
            orderBy: [{ isDefault: 'desc' }, { canonical: 'asc' }],
            select: { canonical: true },
          });
          if (!active.length) return false;
          const destination = await tx.notificationDestination.findUnique({ where: { mailboxId } });
          const prior = references.length && sender ? await tx.mailMessage.findFirst({
            where: {
              mailboxId,
              ...(this.storage.expiryEnabled ? { expiresAt: { gt: new Date() } } : {}),
              AND: [
                { OR: [{ rfcMessageId: { in: references } }, {
                  outbox: { some: { kind: 'SEND', providerMessageId: { in: sesReferences } } },
                }] },
                { OR: [{ sender: { equals: sender, mode: 'insensitive' } }, { recipients: { has: sender } }] },
              ],
            },
            orderBy: { receivedAt: 'desc' }, select: { threadId: true },
          }) : null;
          await tx.mailMessage.create({ data: {
            id, mailboxId, receiptId: event.id, rfcMessageId: messageId && validId(messageId) ? messageId : null,
            receiptMetadata: {
              spam: event.spam ?? null, virus: event.virus ?? null, dmarc: event.dmarc ?? null, imported: !!event.import,
            },
            threadId: prior?.threadId ?? id, direction: 'INBOUND', folder, receivedAt, expiresAt,
            sender: sender ?? '', recipients: [...new Set([...headerAddresses(parsed.to), ...headerAddresses(parsed.cc), ...active.map(({ canonical }) => canonical)])],
            deliveryAliases: active.map(({ canonical }) => canonical), subject: (parsed.subject ?? '').replace(/[\r\n]/g, ' ').slice(0, 400),
            replyTo: differentReplyDomain ? null : replyTo, rawKey, bodyKey,
            verdict: clean ? 'CLEAN' : event.virus === 'FAIL' ? 'MALWARE' : 'REVIEW',
            attachments: { create: files },
            ...(clean && destination?.enabled && destination.verifiedAt
              ? { outbox: { create: { id: `alert:${id}`, kind: 'ALERT', destinationVerifiedAt: destination.verifiedAt } } } : {}),
          } });
          return true;
        });
        if (stored) delivered++;
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
      }
    }
    return delivered;
  }

  @Interval(5_000)
  async outbox() {
    if (!this.storage.enabled || this.config.get('ADMIN_MAIL_SEND_ENABLED') !== 'true' || this.sending) return;
    this.sending = true;
    try {
      const pending = await this.db.mailOutbox.findMany({
        where: {
          state: 'PENDING', nextAttemptAt: { lte: new Date() },
          ...(this.storage.expiryEnabled ? { message: { expiresAt: { gt: new Date() } } } : {}),
        },
        orderBy: { nextAttemptAt: 'asc' }, take: 10, include: { message: true },
      });
      for (const job of pending) {
        const claimed = await this.db.mailOutbox.updateMany({
          where: { id: job.id, state: 'PENDING', attempts: job.attempts },
          data: { state: 'SENDING', attempts: { increment: 1 }, nextAttemptAt: new Date() },
        });
        if (!claimed.count) continue;
        let attempted = false;
        try {
          const message = job.message;
          let command: SendEmailCommand;
          if (job.kind === 'ALERT') {
            const activeAlias = await this.db.mailboxAlias.findFirst({
              where: { mailboxId: message.mailboxId, canonical: { in: message.deliveryAliases }, active: true },
              select: { id: true },
            });
            const destination = await this.db.notificationDestination.findFirst({
              where: { mailboxId: message.mailboxId, enabled: true, verifiedAt: { not: null }, mailbox: { active: true } },
            });
            if (!activeAlias || !destination || !job.destinationVerifiedAt ||
                destination.verifiedAt?.getTime() !== job.destinationVerifiedAt.getTime() || message.folder !== 'INBOX' || message.verdict !== 'CLEAN') {
              await this.setJob(job.id, 'SKIPPED');
              continue;
            }
            const origin = new URL(this.config.getOrThrow('ADMIN_MAIL_DASHBOARD_ORIGIN'));
            if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('MAIL_ORIGIN_INVALID');
            const link = new URL(`/admin/mail/${message.mailboxId}/messages/${message.id}`, origin);
            command = new SendEmailCommand({
              FromEmailAddress: this.config.getOrThrow('ADMIN_MAIL_ALERT_FROM'),
              Destination: { ToAddresses: [destination.address] },
              Content: { Simple: {
                Subject: { Data: 'You have new mail in MenoDAO', Charset: 'UTF-8' },
                Body: { Text: { Data: `Sign in to read your message:\n${link.href}`, Charset: 'UTF-8' } },
              } },
            });
          } else {
            const alias = await this.db.mailboxAlias.findFirst({
              where: { mailboxId: message.mailboxId, canonical: address(message.sender), active: true,
                mailbox: { active: true, memberships: { some: {
                  adminId: job.actorId ?? '', canRead: true, canSend: true, admin: { isActive: true },
                } } } },
            });
            if (!alias) {
              await this.setJob(job.id, 'SKIPPED');
              continue;
            }
            command = new SendEmailCommand({
              FromEmailAddress: alias.address,
              Destination: { ToAddresses: message.recipients },
              Content: { Raw: { Data: await this.storage.get(message.rawKey) } },
              ConfigurationSetName: this.config.get('ADMIN_MAIL_SES_CONFIGURATION_SET'),
              EmailTags: [{ Name: 'mail_operation', Value: message.id }],
            });
          }
          attempted = true;
          const result = await this.ses.send(command);
          if (!result.MessageId) throw new Error('MAIL_ACCEPTANCE_UNKNOWN');
          await this.db.mailOutbox.update({ where: { id: job.id }, data: { state: 'ACCEPTED', providerMessageId: result.MessageId } });
        } catch (error) {
          const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
          if ((!attempted || status === 429) && job.attempts < 4) {
            await this.db.mailOutbox.update({ where: { id: job.id }, data: {
              state: 'PENDING', nextAttemptAt: new Date(Date.now() + 30_000 * 2 ** job.attempts),
            } });
          } else {
            await this.setJob(job.id, !attempted || (status && status >= 400 && status < 500) ? 'FAILED' : 'UNCERTAIN');
          }
          this.logger.warn(`Mail send needs attention id=${job.id}`);
        }
      }
      await this.db.mailOutbox.updateMany({
        where: { state: 'SENDING', nextAttemptAt: { lt: new Date(Date.now() - 30 * 60_000) } },
        data: { state: 'UNCERTAIN' },
      });
    } catch {
      this.logger.warn('Mail outbox processing failed');
    } finally {
      this.sending = false;
    }
  }

  private async delivery(event: { messageId?: string; outcome?: string; operationId?: string }) {
    if (!event.messageId || !event.outcome || !['Delivery', 'Bounce', 'Complaint', 'Reject', 'DeliveryDelay'].includes(event.outcome)) {
      throw new Error('MAIL_INVALID_DELIVERY_EVENT');
    }
    const priority = ['DeliveryDelay', 'Delivery', 'Reject', 'Bounce', 'Complaint'];
    await this.db.mailOutbox.updateMany({
      where: {
        kind: 'SEND',
        OR: [{ providerMessageId: event.messageId }, ...(event.operationId ? [{ messageId: event.operationId }] : [])],
        AND: [{ OR: [{ deliveryOutcome: null }, { deliveryOutcome: { in: priority.slice(0, priority.indexOf(event.outcome)) } }] }],
      },
      data: { state: 'ACCEPTED', providerMessageId: event.messageId, deliveryOutcome: event.outcome },
    });
  }

  private setJob(id: string, state: string) {
    return this.db.mailOutbox.updateMany({ where: { id, state: 'SENDING' }, data: { state } });
  }

  @Interval(60 * 60_000)
  async expire() {
    if (!this.storage.enabled || !this.storage.expiryEnabled) return;
    try {
      const now = new Date();
      const rows = await this.db.mailMessage.findMany({
        where: { expiresAt: { lte: now } }, include: { attachments: { select: { key: true } } },
        orderBy: { expiresAt: 'asc' }, take: 200,
      });
      for (const row of rows) {
        const live = await this.db.mailMessage.count({ where: { rawKey: row.rawKey, expiresAt: { gt: now } } });
        const keys = [row.bodyKey, ...row.attachments.map(({ key }) => key), ...(live ? [] : [row.rawKey])];
        for (const key of new Set(keys)) if (key) await this.storage.delete(key);
        await this.db.mailMessage.deleteMany({ where: { id: row.id, expiresAt: { lte: now } } });
      }
      await this.db.auditLog.deleteMany({
        where: { targetType: { in: ['MAIL_MESSAGE', 'MAILBOX'] }, timestamp: { lt: new Date(+now - 180 * DAY_MS) } },
      });
    } catch {
      this.logger.warn('Mail expiry processing failed');
    }
  }
}
