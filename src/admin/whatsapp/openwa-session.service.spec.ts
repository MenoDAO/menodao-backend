/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment -- jest mocks stand in for async gateway and Prisma calls */
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  OpenWaSessionService,
  toInternationalDigits,
} from './openwa-session.service';
import { ClinicWhatsappController } from './clinic-whatsapp.controller';

const GATEWAY = 'http://172.31.44.154:2875';

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inst-1',
    provider: 'openwa',
    providerId: 'openwa:11111111-2222-3333-4444-555555555555',
    label: 'Smile Dental',
    phoneNumber: null,
    status: 'AWAITING_SCAN',
    apiKeyCipher: null,
    webhookUrl: 'https://dev-api.menodao.org/bot/webhook/openwa',
    gatewayUrl: GATEWAY,
    clinicId: 'clinic-1',
    isActive: false,
    lastCheckedAt: null,
    lastConnectedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

function setup(config: Record<string, string> = {}) {
  const env: Record<string, string> = {
    OPENWA_API_KEY: 'k',
    OPENWA_WEBHOOK_SECRET: 's',
    OPENWA_WEBHOOK_URL: 'https://dev-api.menodao.org/bot/webhook/openwa',
    OPENWA_GATEWAYS: `menodao-openwa-1=${GATEWAY}`,
    OPENWA_SESSION_PREFIX: 'dev',
    ...config,
  };
  const prisma = {
    clinic: { findUnique: jest.fn() },
    botWhatsappInstance: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }) => row({ ...data, id: 'inst-new' })),
    },
  };
  const store = {
    get: jest.fn(async () => row()),
    toView: jest.fn((r: ReturnType<typeof row>) => ({ ...r })),
    updateStatus: jest.fn(async (id: string, status: string) =>
      row({ id, status }),
    ),
  };
  const openWa = {
    isConfigured: jest.fn(() => true),
    createSession: jest.fn(async () => ({
      id: '99999999-2222-3333-4444-555555555555',
      status: 'created',
    })),
    listWebhooks: jest.fn(async () => []),
    registerWebhook: jest.fn(async () => ({})),
    startSession: jest.fn(async () => ({ status: 'qr_ready' })),
    requestPairingCode: jest.fn(async () => ({ code: 'ABCD-EFGH' })),
    getSession: jest.fn(async () => ({ status: 'qr_ready' })),
    getQr: jest.fn(async () => 'data:image/png;base64,AAAA'),
  };
  const service = new OpenWaSessionService(
    { get: (key: string) => env[key] } as never,
    prisma as never,
    store as never,
    openWa as never,
  );
  return { service, prisma, store, openWa };
}

describe('OpenWaSessionService clinic numbers', () => {
  it('creates a session owned by the clinic, labelled with its name', async () => {
    const { service, prisma, openWa } = setup();
    prisma.clinic.findUnique.mockResolvedValue({
      id: 'clinic-1',
      name: 'Smile Dental',
    });
    prisma.botWhatsappInstance.findUnique.mockResolvedValue(null);

    const result = await service.create({ clinicId: 'clinic-1' });

    expect(openWa.createSession).toHaveBeenCalledWith(
      GATEWAY,
      expect.stringMatching(/^dev-smile-dental-[0-9a-f]{8}$/),
    );
    expect(prisma.botWhatsappInstance.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        provider: 'openwa',
        clinicId: 'clinic-1',
        label: 'Smile Dental',
        gatewayUrl: GATEWAY,
        isActive: false,
      }),
    });
    expect(openWa.registerWebhook).toHaveBeenCalled();
    expect(openWa.startSession).toHaveBeenCalled();
    expect(result.clinic).toEqual({ id: 'clinic-1', name: 'Smile Dental' });
  });

  it('restarts the existing number instead of creating a second one', async () => {
    const { service, prisma, openWa } = setup();
    prisma.clinic.findUnique.mockResolvedValue({
      id: 'clinic-1',
      name: 'Smile Dental',
    });
    prisma.botWhatsappInstance.findUnique.mockResolvedValue({
      id: 'inst-1',
      provider: 'openwa',
    });

    await service.create({ clinicId: 'clinic-1' });

    expect(openWa.createSession).not.toHaveBeenCalled();
    expect(prisma.botWhatsappInstance.create).not.toHaveBeenCalled();
    expect(openWa.startSession).toHaveBeenCalledWith(
      GATEWAY,
      '11111111-2222-3333-4444-555555555555',
    );
  });

  it('rejects an unknown clinic before touching the gateway', async () => {
    const { service, prisma, openWa } = setup();
    prisma.clinic.findUnique.mockResolvedValue(null);

    await expect(service.create({ clinicId: 'nope' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(openWa.createSession).not.toHaveBeenCalled();
  });

  it("falls back to the clinic's registered WhatsApp number for a pairing code", async () => {
    const { service, prisma, openWa } = setup();
    prisma.clinic.findUnique.mockResolvedValue({
      whatsappNumber: '0712 345 678',
    });

    await service.pairingCode('inst-1');

    expect(openWa.requestPairingCode).toHaveBeenCalledWith(
      GATEWAY,
      '11111111-2222-3333-4444-555555555555',
      '254712345678',
    );
  });

  it('refuses a pairing code without any usable number', async () => {
    const { service, prisma } = setup();
    prisma.clinic.findUnique.mockResolvedValue({ whatsappNumber: '' });

    await expect(service.pairingCode('inst-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("hides another clinic's number", async () => {
    const { service } = setup();
    await expect(
      service.assertClinicOwns('inst-1', 'clinic-2'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.assertClinicOwns('inst-1', 'clinic-1'),
    ).resolves.toBeUndefined();
  });

  it('normalises Kenyan local numbers only', () => {
    expect(toInternationalDigits('0712345678')).toBe('254712345678');
    expect(toInternationalDigits('0112345678')).toBe('254112345678');
    expect(toInternationalDigits('+254 712 345 678')).toBe('254712345678');
    expect(toInternationalDigits('+1 415 555 0100')).toBe('14155550100');
  });
});

describe('ClinicWhatsappController', () => {
  const staff = (role: string, clinicId?: string | null) =>
    ({ staff: { id: 'staff-1', role, clinicId } }) as never;

  it('scopes linking to the signed-in clinic admin and hides gateway details', async () => {
    const sessions = {
      create: jest.fn(async () => ({
        ...row(),
        clinic: { id: 'clinic-1', name: 'Smile Dental' },
      })),
    };
    const controller = new ClinicWhatsappController(sessions as never);

    const result = await controller.link(staff('ADMIN', 'clinic-1'));

    expect(sessions.create).toHaveBeenCalledWith({ clinicId: 'clinic-1' });
    expect(result.session).not.toHaveProperty('gatewayUrl');
    expect(result.session).not.toHaveProperty('webhookUrl');
    expect(result.session).not.toHaveProperty('providerId');
  });

  it('lets only a clinic admin link, and only staff with a clinic', async () => {
    const sessions = { create: jest.fn(), forClinic: jest.fn() };
    const controller = new ClinicWhatsappController(sessions as never);

    await expect(
      controller.link(staff('STAFF', 'clinic-1')),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.status(staff('ADMIN', null)),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('checks ownership before issuing a QR code', async () => {
    const sessions = {
      assertClinicOwns: jest.fn(async () => {
        throw new NotFoundException();
      }),
      qr: jest.fn(),
    };
    const controller = new ClinicWhatsappController(sessions as never);

    await expect(
      controller.qr('inst-9', staff('ADMIN', 'clinic-1')),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(sessions.assertClinicOwns).toHaveBeenCalledWith(
      'inst-9',
      'clinic-1',
    );
    expect(sessions.qr).not.toHaveBeenCalled();
  });
});
