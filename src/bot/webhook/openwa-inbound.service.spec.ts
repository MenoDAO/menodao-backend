/* eslint-disable @typescript-eslint/no-unsafe-assignment -- jest matchers */
import { createHmac } from 'crypto';
import { UnauthorizedException, NotFoundException } from '@nestjs/common';
import { currentOpenWaSession } from '../whatsapp-clients/openwa-context';
import { OpenWaInboundService } from './openwa-inbound.service';
import { BotGatewayController } from './bot-gateway.controller';

const textEvent = (sessionId = 's1', id = 'm1') => ({
  event: 'message.received',
  sessionId,
  data: {
    id,
    from: '254712345678@c.us',
    chatId: '254712345678@c.us',
    kind: 'individual',
    fromMe: false,
    isGroup: false,
    isStatusBroadcast: false,
    type: 'text',
    body: 'Hi',
    timestamp: 1,
  },
});

function setup(registered = true) {
  const prisma = {
    botWhatsappInstance: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          registered ? { id: 'row-1', gatewayUrl: 'http://gw:2875' } : null,
        ),
    },
    botChatMessage: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const store = { updateStatus: jest.fn().mockResolvedValue({}) };
  const openWa = {
    resolvePhone: jest.fn(),
    rememberContactSession: jest.fn(),
    downloadChatMedia: jest.fn(),
    getSession: jest.fn().mockResolvedValue({ phone: '+254700000001' }),
  };
  let seenSession: string | undefined;
  const gateway = {
    processGatewayMessage: jest.fn(() => {
      seenSession = currentOpenWaSession();
      return Promise.resolve();
    }),
  };
  const config = { get: jest.fn() };
  const service = new OpenWaInboundService(
    prisma as never,
    store as never,
    openWa as never,
    gateway as never,
    config as never,
  );
  return { prisma, store, openWa, gateway, service, seen: () => seenSession };
}

describe('OpenWaInboundService', () => {
  it('runs the bot pipeline inside the session context', async () => {
    const t = setup();
    await expect(t.service.handle(textEvent())).resolves.toBe('received');
    expect(t.gateway.processGatewayMessage).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'openwa:s1' }),
      expect.any(Function),
    );
    expect(t.seen()).toBe('s1');
    expect(t.openWa.rememberContactSession).toHaveBeenCalledWith(
      '254712345678',
      's1',
    );
  });

  it('drops events for sessions that are not registered', async () => {
    const t = setup(false);
    await expect(t.service.handle(textEvent())).resolves.toBe(
      'unknown_session',
    );
    expect(t.gateway.processGatewayMessage).not.toHaveBeenCalled();
  });

  it('rejects malformed session ids before touching the database', async () => {
    const t = setup();
    await expect(
      t.service.handle({ ...textEvent(), sessionId: '../x' }),
    ).resolves.toBe('ignored');
    expect(t.prisma.botWhatsappInstance.findUnique).not.toHaveBeenCalled();
  });

  it('skips a redelivery whose message is already archived', async () => {
    const t = setup();
    t.prisma.botChatMessage.findFirst.mockResolvedValue({ id: 'x' });
    await expect(t.service.handle(textEvent())).resolves.toBe('duplicate');
    expect(t.prisma.botChatMessage.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { providerMessageId: 'openwa:s1:m1' },
      }),
    );
    expect(t.gateway.processGatewayMessage).not.toHaveBeenCalled();
  });

  it('records session status and the linked number on ready', async () => {
    const t = setup();
    await expect(
      t.service.handle({
        event: 'session.status',
        sessionId: 's1',
        data: { status: 'ready' },
      }),
    ).resolves.toBe('status_updated');
    expect(t.store.updateStatus).toHaveBeenCalledWith(
      'row-1',
      'CONNECTED',
      '254700000001',
    );
    await t.service.handle({
      event: 'session.status',
      sessionId: 's1',
      data: { status: 'action_required' },
    });
    expect(t.store.updateStatus).toHaveBeenLastCalledWith(
      'row-1',
      'RESTRICTED',
      undefined,
    );
  });
});

describe('BotGatewayController OpenWA endpoint', () => {
  const secret = 'test-secret';
  const body = Buffer.from(JSON.stringify(textEvent()));
  const sign = (b: Buffer) =>
    'sha256=' + createHmac('sha256', secret).update(b).digest('hex');

  function controller(configured = true) {
    const inbound = { handle: jest.fn().mockResolvedValue('received') };
    const config = {
      get: (k: string) =>
        k === 'OPENWA_WEBHOOK_SECRET' && configured ? secret : undefined,
    };
    return {
      inbound,
      ctrl: new BotGatewayController(
        config as never,
        {} as never,
        inbound as never,
      ),
    };
  }

  it('is disabled until a webhook secret is configured', async () => {
    const { ctrl } = controller(false);
    await expect(
      ctrl.handleOpenWaEvent(
        { rawBody: body } as never,
        sign(body),
        textEvent(),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects unsigned and wrongly signed deliveries', async () => {
    const { ctrl, inbound } = controller();
    await expect(
      ctrl.handleOpenWaEvent(
        { rawBody: body } as never,
        undefined,
        textEvent(),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      ctrl.handleOpenWaEvent(
        { rawBody: body } as never,
        sign(Buffer.from('tampered')),
        textEvent(),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(inbound.handle).not.toHaveBeenCalled();
  });

  it('hands a correctly signed delivery to the inbound service', async () => {
    const { ctrl, inbound } = controller();
    await expect(
      ctrl.handleOpenWaEvent(
        { rawBody: body } as never,
        sign(body),
        textEvent(),
      ),
    ).resolves.toEqual({ status: 'received' });
    expect(inbound.handle).toHaveBeenCalled();
  });
});
