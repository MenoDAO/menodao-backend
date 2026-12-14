import type { PrismaService } from '../../prisma/prisma.service';
import { BotIdentityService } from './bot-identity.service';

describe('BotIdentityService (phone → Member link)', () => {
  const svc = new BotIdentityService({} as unknown as PrismaService);

  it('normalizes Kenyan formats to E.164', () => {
    expect(svc.normalizeToE164('254712345678@s.whatsapp.net')).toBe(
      '+254712345678',
    );
    expect(svc.normalizeToE164('+254712345678')).toBe('+254712345678');
    expect(svc.normalizeToE164('0712345678')).toBe('+254712345678');
  });

  it('passes through @lid identities', () => {
    expect(svc.normalizeWhatsappIdentity('123456@lid')).toBe('123456@lid');
    expect(svc.isLid('123456@lid')).toBe(true);
    expect(svc.isLid('+254712345678')).toBe(false);
  });
});

describe('BotIdentityService (privacy-id contacts)', () => {
  const lidMember = {
    id: 'lid-member',
    phoneNumber: null,
    whatsappId: '456@lid',
    isVerified: false,
    preferredLanguage: null,
    fullName: null,
  };

  function prismaMock() {
    return {
      member: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue(lidMember),
        update: jest.fn().mockImplementation(({ data }: { data: object }) => ({
          ...lidMember,
          ...data,
        })),
      },
      botChatThread: { updateMany: jest.fn() },
      $transaction: jest.fn().mockResolvedValue([]),
    };
  }

  it('keeps a LID sender with no visible number as a phone-less member', async () => {
    const prisma = prismaMock();
    const svc = new BotIdentityService(prisma as unknown as PrismaService);
    const member = await svc.resolveMember({ whatsappId: '456@lid' });
    expect(member).toMatchObject({ phoneNumber: null, whatsappId: '456@lid' });
    expect(prisma.member.create).toHaveBeenCalledWith(
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher
        data: expect.objectContaining({
          phoneNumber: null,
          whatsappId: '456@lid',
        }),
      }),
    );
  });

  it('never turns a privacy id into a phone number', async () => {
    const prisma = prismaMock();
    const svc = new BotIdentityService(prisma as unknown as PrismaService);
    await svc.resolveMember({
      whatsappId: '456@lid',
      phoneDigitsFallback: '456@lid',
    });
    expect(prisma.member.findUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { phoneNumber: '+456' } }),
    );
  });

  it('adds a verified number nobody else owns', async () => {
    const prisma = prismaMock();
    prisma.member.findUnique.mockImplementation(
      ({ where }: { where: { id?: string } }) =>
        where.id
          ? { id: 'lid-member', phoneNumber: null, whatsappId: '456@lid' }
          : null,
    );
    const svc = new BotIdentityService(prisma as unknown as PrismaService);
    await expect(
      svc.linkVerifiedPhone('lid-member', '0712345678'),
    ).resolves.toEqual({
      result: 'added',
      memberId: 'lid-member',
    });
    expect(prisma.member.update).toHaveBeenCalledWith({
      where: { id: 'lid-member' },
      data: { phoneNumber: '+254712345678' },
    });
  });

  it('moves the privacy id to the member who already owns the number', async () => {
    const prisma = prismaMock();
    prisma.member.findUnique.mockImplementation(
      ({ where }: { where: { id?: string } }) =>
        where.id
          ? { id: 'lid-member', phoneNumber: null, whatsappId: '456@lid' }
          : {
              ...lidMember,
              id: 'owner',
              phoneNumber: '+254712345678',
              whatsappId: null,
            },
    );
    const svc = new BotIdentityService(prisma as unknown as PrismaService);
    await expect(
      svc.linkVerifiedPhone('lid-member', '+254712345678'),
    ).resolves.toEqual({
      result: 'linked_existing',
      memberId: 'owner',
    });
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('refuses when the owner already uses a different privacy id', async () => {
    const prisma = prismaMock();
    prisma.member.findUnique.mockImplementation(
      ({ where }: { where: { id?: string } }) =>
        where.id
          ? { id: 'lid-member', phoneNumber: null, whatsappId: '456@lid' }
          : {
              ...lidMember,
              id: 'owner',
              phoneNumber: '+254712345678',
              whatsappId: '999@lid',
            },
    );
    const svc = new BotIdentityService(prisma as unknown as PrismaService);
    await expect(
      svc.linkVerifiedPhone('lid-member', '+254712345678'),
    ).resolves.toEqual({
      result: 'conflict',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
