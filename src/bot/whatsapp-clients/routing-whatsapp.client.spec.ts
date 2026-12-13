import { runInOpenWaContext } from './openwa-context';
import { RoutingWhatsappClient } from './routing-whatsapp.client';

function setup(contactSession: string | null = null) {
  const fallback = {
    sendTextMessage: jest.fn().mockResolvedValue(undefined),
    markMessageAsRead: jest.fn().mockResolvedValue(undefined),
    downloadMedia: jest.fn(),
  };
  const openWa = {
    sendTextFromSession: jest.fn().mockResolvedValue(undefined),
    sessionForContact: jest.fn().mockResolvedValue(contactSession),
  };
  return {
    fallback,
    openWa,
    client: new RoutingWhatsappClient(fallback, openWa as never),
  };
}

describe('RoutingWhatsappClient', () => {
  it('replies from the session the inbound message arrived on', async () => {
    const { client, fallback, openWa } = setup();
    await runInOpenWaContext({ sessionId: 's1' }, () =>
      client.sendTextMessage('254712345678', 'hi'),
    );
    expect(openWa.sendTextFromSession).toHaveBeenCalledWith(
      's1',
      '254712345678',
      'hi',
    );
    expect(openWa.sessionForContact).not.toHaveBeenCalled();
    expect(fallback.sendTextMessage).not.toHaveBeenCalled();
  });

  it('sends a proactive notice from the contact’s clinic session', async () => {
    const { client, fallback, openWa } = setup('s9');
    await client.sendTextMessage('254712345678', 'receipt');
    expect(openWa.sendTextFromSession).toHaveBeenCalledWith(
      's9',
      '254712345678',
      'receipt',
    );
    expect(fallback.sendTextMessage).not.toHaveBeenCalled();
  });

  it('keeps everyone else on the fallback provider', async () => {
    const { client, fallback, openWa } = setup(null);
    await client.sendTextMessage('254712345678', 'hello');
    expect(fallback.sendTextMessage).toHaveBeenCalledWith(
      '254712345678',
      'hello',
    );
    expect(openWa.sendTextFromSession).not.toHaveBeenCalled();
  });

  it('falls back when the session lookup fails', async () => {
    const { client, fallback, openWa } = setup();
    openWa.sessionForContact.mockRejectedValue(new Error('db down'));
    await client.sendTextMessage('254712345678', 'hello');
    expect(fallback.sendTextMessage).toHaveBeenCalled();
  });

  it('does not send read receipts for OpenWA conversations', async () => {
    const { client, fallback } = setup();
    await runInOpenWaContext({ sessionId: 's1' }, () =>
      client.markMessageAsRead('m1'),
    );
    expect(fallback.markMessageAsRead).not.toHaveBeenCalled();
    await client.markMessageAsRead('m2');
    expect(fallback.markMessageAsRead).toHaveBeenCalledWith('m2');
  });
});
