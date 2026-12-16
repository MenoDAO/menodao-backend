import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AdminMailService, MailAdmin } from './admin-mail.service';
import { AdminMailWorker, Receipt } from './admin-mail.worker';
import { attachmentType, cleanFilename, scanFile } from './mail-security';

const owner: MailAdmin = { id: 'founder-admin', role: 'CUSTOMER_SERVICE', isActive: true };
const superAdmin: MailAdmin = { id: 'super', role: 'SUPER_ADMIN', isActive: true };

describe('admin email authorization', () => {
  const db = { mailAttachment: { findFirst: jest.fn() } };
  const storage = { enabled: true, expiryEnabled: true, get: jest.fn() };
  const mail = new AdminMailService(db as never, storage as never, {} as never);

  beforeEach(() => jest.clearAllMocks());

  it('scopes staff and requires an explicit send grant even for a super admin', () => {
    expect(mail.mailboxScope(owner)).toEqual({
      active: true,
      memberships: { some: { adminId: owner.id, admin: { isActive: true }, canRead: true } },
    });
    expect(mail.mailboxScope(superAdmin)).toEqual({ active: true });
    expect(mail.mailboxScope(superAdmin, true)).toMatchObject({
      memberships: { some: { adminId: superAdmin.id, canRead: true, canSend: true } },
    });
    expect(mail.mailboxScope({ ...owner, isActive: false })).toEqual({ id: { in: [] } });
  });

  it('returns the same missing result for cross-mailbox and unknown attachment IDs', async () => {
    db.mailAttachment.findFirst.mockResolvedValue(null);
    await expect(mail.attachment(owner, 'support', 'message', 'file')).rejects.toBeInstanceOf(NotFoundException);
    expect(db.mailAttachment.findFirst).toHaveBeenCalledWith({ where: {
      id: 'file', messageId: 'message',
      message: { mailboxId: 'support', mailbox: mail.mailboxScope(owner), expiresAt: { gt: expect.any(Date) } },
    } });
    expect(storage.get).not.toHaveBeenCalled();
  });

  it('blocks attachments lacking a clean verdict without touching storage', async () => {
    db.mailAttachment.findFirst.mockResolvedValue({ scan: 'BLOCKED', key: 'private/key' });
    await expect(mail.attachment(owner, 'founder', 'message', 'file')).rejects.toBeInstanceOf(ForbiddenException);
    expect(storage.get).not.toHaveBeenCalled();
  });
});

describe('mail ingest and notification isolation', () => {
  const founder = 'founder';
  const support = 'support';
  const first = 'dr.said@menodao.org';
  const second = 'dr.said@drpapifoundation.org';
  const supportAddress = 'support@menodao.org';
  const mapping = [
    { canonical: first, mailboxId: founder }, { canonical: second, mailboxId: founder },
    { canonical: supportAddress, mailboxId: support },
  ];
  const verifiedAt = new Date();

  function fixtures(raw = Buffer.from(`From: person@example.org\r\nTo: ${first}\r\nSubject: Test\r\n\r\nPlain body`)) {
    const deliveries = new Map<string, unknown>();
    const storage = { enabled: true, get: jest.fn().mockResolvedValue(raw), put: jest.fn() };
    const db = {
      mailboxAlias: { findMany: jest.fn(async ({ where }) => mapping.filter((alias) =>
        (!where.mailboxId || alias.mailboxId === where.mailboxId) && where.canonical.in.includes(alias.canonical))) },
      notificationDestination: { findUnique: jest.fn(async ({ where }) => where.mailboxId === founder ? { enabled: true, verifiedAt } : null) },
      mailMessage: {
        findUnique: jest.fn(async ({ where }) => deliveries.get(`${where.mailboxId_receiptId.mailboxId}:${where.mailboxId_receiptId.receiptId}`) ?? null),
        create: jest.fn(async ({ data }) => {
          deliveries.set(`${data.mailboxId}:${data.receiptId}`, data);
          return data;
        }),
      },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    };
    const worker = new AdminMailWorker(db as never, storage as never, { get: () => undefined } as never);
    const receipt: Receipt = { id: 'test-receipt', receivedAt: new Date().toISOString(), recipients: [], spam: 'PASS', virus: 'PASS' };
    return { worker, receipt, db, storage };
  }

  it('uses envelope recipients, includes BCC, and never alerts a mailbox named only in MIME', async () => {
    const { worker, receipt, db } = fixtures();
    expect(await worker.ingest({ ...receipt, recipients: [supportAddress] })).toBe(1);
    expect(db.mailMessage.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      mailboxId: support, deliveryAliases: [supportAddress],
    }) });
    const [{ data }] = db.mailMessage.create.mock.calls[0];
    expect(data.outbox).toBeUndefined();
  });

  it('combines founder aliases, splits real cross-mailbox deliveries and deduplicates replay', async () => {
    const { worker, receipt, db } = fixtures(Buffer.from('From: person@example.org\r\nSubject: BCC test\r\n\r\nHello'));
    const event = { ...receipt, recipients: [first.toUpperCase(), second, supportAddress, 'unknown@menodao.org'] };
    expect(await worker.ingest(event)).toBe(2);
    expect(await worker.ingest(event)).toBe(0);
    const rows = db.mailMessage.create.mock.calls.map(([{ data }]) => data);
    const row = rows.find(({ mailboxId }) => mailboxId === founder);
    expect(row.deliveryAliases).toEqual([first, second]);
    expect(row.outbox.create).toMatchObject({ kind: 'ALERT', destinationVerifiedAt: verifiedAt });
    expect(rows.find(({ mailboxId }) => mailboxId === support).outbox).toBeUndefined();
  });

  it.each([{ import: true }, { spam: 'FAIL' }, { virus: 'FAIL' }])('quarantines without notifying %j', async (flag) => {
    const { worker, receipt, db } = fixtures();
    await worker.ingest({ ...receipt, recipients: [first], ...flag });
    const [{ data }] = db.mailMessage.create.mock.calls[0];
    expect(data.folder).toBe('SPAM');
    expect(data.outbox).toBeUndefined();
  });

  it('skips an unknown SMTP envelope even if MIME displays a managed address', async () => {
    const { worker, receipt, storage } = fixtures();
    expect(await worker.ingest({ ...receipt, recipients: ['unknown@menodao.org'] })).toBe(0);
    expect(storage.get).not.toHaveBeenCalled();
  });
});

describe('mail attachment safety', () => {
  it('accepts specific signatures and rejects ambiguous or unsupported content', () => {
    expect(cleanFilename('../report.pdf')).toBe('.._report.pdf');
    expect(attachmentType('report.pdf', Buffer.from('%PDF-1.7'))).toBe('application/pdf');
    expect(attachmentType('report.pdf', Buffer.from('MZ executable'))).toBeUndefined();
    expect(attachmentType('report.pdf', Buffer.from('%PDF-1.7 /Encrypt'))).toBeUndefined();
    expect(attachmentType('backup.zip', Buffer.from('PK'))).toBeUndefined();
  });

  it('fails closed when a scanner is unavailable', async () => {
    await expect(scanFile(undefined, Buffer.from('file'))).rejects.toThrow('scanner unavailable');
  });
});

describe('work email sending', () => {
  const mailboxId = 'founder';
  const operationId = '6c1df320-4db1-4996-9069-a2b65ddd58dc';
  const sender = 'Dr.Said@DrPapiFoundation.org';
  const draft = { operationId, aliasId: 'assigned-alias', replyToId: 'incoming', text: 'Asante kwa ujumbe wako.' };

  function setup() {
    let submitted: { messageId: string; state: string } | null = null;
    const storage = { enabled: true, put: jest.fn(), delete: jest.fn() };
    const db = {
      mailbox: { findFirst: jest.fn().mockResolvedValue({ id: mailboxId }) },
      mailboxAlias: { findFirst: jest.fn().mockResolvedValue({ id: 'assigned-alias', address: sender, canonical: sender.toLowerCase() }) },
      mailMessage: {
        findFirst: jest.fn().mockResolvedValue({
          threadId: 'thread', folder: 'INBOX', sender: 'sender@example.org',
          subject: 'Habari', rfcMessageId: '<original@example.org>', deliveryAliases: [sender.toLowerCase()],
        }),
        create: jest.fn(async ({ data }) => {
          submitted = { messageId: data.id, state: 'PENDING' };
        }),
      },
      mailOutbox: { findFirst: jest.fn(async () => submitted) },
      auditLog: { create: jest.fn() },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    };
    return { service: new AdminMailService(db as never, storage as never, {} as never), storage, db };
  }

  it('uses the assigned From address and thread header, and a repeated operation creates one send', async () => {
    const { service, db, storage } = setup();
    const result = await service.send(owner, mailboxId, draft, [], '127.0.0.1');
    expect(await service.send(owner, mailboxId, draft, [], '127.0.0.1')).toEqual(result);
    expect(db.mailMessage.create).toHaveBeenCalledTimes(1);
    const raw = storage.put.mock.calls[0][1].toString();
    expect(raw).toContain("From: Dr.Said@drpapifoundation.org");
    expect(raw).toContain('In-Reply-To: <original@example.org>');
    expect(raw).toContain('To: sender@example.org');
    expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ adminId: owner.id, action: 'MAIL_QUEUE_SEND' }) });
  });

  it('refuses sending under an alias outside the mailbox and current grant', async () => {
    const { service, db, storage } = setup();
    db.mailboxAlias.findFirst.mockResolvedValue(null);
    await expect(service.send(superAdmin, mailboxId, { ...draft, aliasId: 'support-alias' }, [], '')).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.put).not.toHaveBeenCalled();
  });
});

describe('mail retention', () => {
  it('deletes expired private artifacts while retaining raw MIME shared by a live delivery', async () => {
    const db = {
      mailMessage: {
        findMany: jest.fn().mockResolvedValue([{
          id: 'expired', rawKey: 'raw/shared', bodyKey: 'messages/expired/text',
          attachments: [{ key: 'messages/expired/attachments/1' }],
        }]),
        count: jest.fn().mockResolvedValue(1),
        deleteMany: jest.fn(),
      },
      auditLog: { deleteMany: jest.fn() },
    };
    const storage = { enabled: true, expiryEnabled: true, delete: jest.fn() };
    const worker = new AdminMailWorker(db as never, storage as never, {
      get: (name: string) => name === 'ADMIN_MAIL_EXPIRY_ENABLED' ? 'true' : undefined,
    } as never);
    await worker.expire();
    expect(storage.delete.mock.calls.flat()).toEqual(['messages/expired/text', 'messages/expired/attachments/1']);
    expect(db.mailMessage.deleteMany).toHaveBeenCalledWith({
      where: { id: 'expired', expiresAt: { lte: expect.any(Date) } },
    });
    expect(db.auditLog.deleteMany).toHaveBeenCalledWith({ where: {
      targetType: { in: ['MAIL_MESSAGE', 'MAILBOX'] }, timestamp: { lt: expect.any(Date) },
    } });
  });
});
