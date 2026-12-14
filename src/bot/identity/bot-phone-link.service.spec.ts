import { hashOtpCode } from '../../auth/otp-hash.util';
import { BotPhoneLinkService } from './bot-phone-link.service';

function setup() {
  const prisma = {
    oTPCode: {
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn(),
      create: jest
        .fn<Promise<{ id: string }>, [{ data: Record<string, string> }]>()
        .mockResolvedValue({ id: 'otp-1' }),
      update: jest.fn(),
      findFirst: jest.fn(),
    },
  };
  const sms = { sendOtp: jest.fn().mockResolvedValue({ success: true }) };
  const identity = {
    linkVerifiedPhone: jest
      .fn()
      .mockResolvedValue({ result: 'added', memberId: 'm1' }),
  };
  return {
    prisma,
    sms,
    identity,
    service: new BotPhoneLinkService(
      prisma as never,
      sms as never,
      identity as never,
    ),
  };
}

describe('BotPhoneLinkService', () => {
  it('sends a hashed code bound to the member and the typed number', async () => {
    const { prisma, sms, service } = setup();
    const reply = await service.start('m1', '+254712345678');
    expect(reply).toContain('ending 5678');
    const data = prisma.oTPCode.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      memberId: 'm1',
      phoneNumber: '+254712345678',
    });
    expect(data.code).not.toMatch(/^\d{6}$/);
    expect(sms.sendOtp).toHaveBeenCalledWith(
      '+254712345678',
      expect.stringMatching(/^\d{6}$/),
      undefined,
    );
  });

  it('rate limits code requests', async () => {
    const { prisma, sms, service } = setup();
    prisma.oTPCode.count.mockResolvedValue(3);
    expect(await service.start('m1', '+254712345678')).toMatch(
      /cannot send another code/,
    );
    expect(sms.sendOtp).not.toHaveBeenCalled();
  });

  it('links the number only after the right code', async () => {
    const { prisma, identity, service } = setup();
    prisma.oTPCode.findFirst.mockResolvedValue({
      id: 'otp-1',
      code: hashOtpCode('123456'),
      attempts: 0,
      phoneNumber: '+254712345678',
    });
    const wrong = await service.verify('m1', '654321');
    expect(wrong.kind).toBe('reply');
    expect(identity.linkVerifiedPhone).not.toHaveBeenCalled();

    const right = await service.verify('m1', '123456');
    expect(right).toMatchObject({ kind: 'linked', memberId: 'm1' });
    expect(identity.linkVerifiedPhone).toHaveBeenCalledWith(
      'm1',
      '+254712345678',
    );
  });

  it('burns the code after five wrong guesses', async () => {
    const { prisma, service } = setup();
    prisma.oTPCode.findFirst.mockResolvedValue({
      id: 'otp-1',
      code: hashOtpCode('123456'),
      attempts: 4,
      phoneNumber: '+254712345678',
    });
    const outcome = await service.verify('m1', '000000');
    expect(outcome.reply).toMatch(/Too many incorrect codes/);
    expect(prisma.oTPCode.update).toHaveBeenCalledWith({
      where: { id: 'otp-1' },
      data: { attempts: 5, isUsed: true },
    });
  });

  it('refuses a number that belongs to another WhatsApp account', async () => {
    const { prisma, identity, service } = setup();
    identity.linkVerifiedPhone.mockResolvedValue({ result: 'conflict' });
    prisma.oTPCode.findFirst.mockResolvedValue({
      id: 'otp-1',
      code: hashOtpCode('123456'),
      attempts: 0,
      phoneNumber: '+254712345678',
    });
    const outcome = await service.verify('m1', '123456');
    expect(outcome).toMatchObject({ kind: 'reply' });
    expect(outcome.reply).toMatch(/already linked/);
  });
});
