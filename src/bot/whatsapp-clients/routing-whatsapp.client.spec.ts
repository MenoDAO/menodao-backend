import {
  NoConversationChannelError,
  runInLegacyReplyContext,
  runInOpenWaContext,
} from './openwa-context';
import { RoutingWhatsappClient } from './routing-whatsapp.client';

type Route =
  | { provider: 'openwa'; sessionId: string }
  | { provider: 'legacy' }
  | null;

function setup(route: Route = null) {
  const legacy = {
    sendTextMessage: jest.fn().mockResolvedValue(undefined),
    markMessageAsRead: jest.fn().mockResolvedValue(undefined),
    downloadMedia: jest.fn(),
  };
  const openWa = {
    sendTextFromSession: jest.fn().mockResolvedValue(undefined),
    routeForContact: jest.fn().mockResolvedValue(route),
  };
  return {
    legacy,
    openWa,
    client: new RoutingWhatsappClient(legacy, openWa as never),
  };
}

describe('RoutingWhatsappClient (clinic-only sending)', () => {
  it('replies from the session the inbound message arrived on', async () => {
    const { client, legacy, openWa } = setup({
      provider: 'openwa',
      sessionId: 'other',
    });
    await runInOpenWaContext({ sessionId: 's1' }, () =>
      client.sendTextMessage('254712345678', 'hi'),
    );
    expect(openWa.sendTextFromSession).toHaveBeenCalledWith(
      's1',
      '254712345678',
      'hi',
    );
    expect(openWa.routeForContact).not.toHaveBeenCalled();
    expect(legacy.sendTextMessage).not.toHaveBeenCalled();
  });

  it('replies to a legacy inbound message on the legacy number', async () => {
    const { client, legacy, openWa } = setup({
      provider: 'openwa',
      sessionId: 's9',
    });
    await runInLegacyReplyContext(() =>
      client.sendTextMessage('254712345678', 'hi'),
    );
    expect(legacy.sendTextMessage).toHaveBeenCalledWith('254712345678', 'hi');
    expect(openWa.sendTextFromSession).not.toHaveBeenCalled();
  });

  it('sends a notice from the clinic session the contact talks to', async () => {
    const { client, legacy, openWa } = setup({
      provider: 'openwa',
      sessionId: 's9',
    });
    await client.sendTextMessage('254712345678', 'receipt');
    expect(openWa.sendTextFromSession).toHaveBeenCalledWith(
      's9',
      '254712345678',
      'receipt',
    );
    expect(legacy.sendTextMessage).not.toHaveBeenCalled();
  });

  it('sends a notice on the legacy number only when that is the conversation', async () => {
    const { client, legacy, openWa } = setup({ provider: 'legacy' });
    await client.sendTextMessage('254712345678', 'hello');
    expect(legacy.sendTextMessage).toHaveBeenCalledWith(
      '254712345678',
      'hello',
    );
    expect(openWa.sendTextFromSession).not.toHaveBeenCalled();
  });

  it('refuses when the contact has no conversation with any number', async () => {
    const { client, legacy, openWa } = setup(null);
    await expect(
      client.sendTextMessage('254712345678', 'hello'),
    ).rejects.toBeInstanceOf(NoConversationChannelError);
    expect(legacy.sendTextMessage).not.toHaveBeenCalled();
    expect(openWa.sendTextFromSession).not.toHaveBeenCalled();
  });

  it('never falls back to another number when the clinic send fails', async () => {
    const { client, legacy, openWa } = setup({
      provider: 'openwa',
      sessionId: 's9',
    });
    openWa.sendTextFromSession.mockRejectedValue(new Error('session down'));
    await expect(client.sendTextMessage('254712345678', 'x')).rejects.toThrow(
      'session down',
    );
    expect(legacy.sendTextMessage).not.toHaveBeenCalled();
  });

  it('never falls back when the route lookup fails', async () => {
    const { client, legacy, openWa } = setup();
    openWa.routeForContact.mockRejectedValue(new Error('db down'));
    await expect(client.sendTextMessage('254712345678', 'x')).rejects.toThrow(
      'db down',
    );
    expect(legacy.sendTextMessage).not.toHaveBeenCalled();
  });

  it('does not send read receipts for OpenWA conversations', async () => {
    const { client, legacy } = setup();
    await runInOpenWaContext({ sessionId: 's1' }, () =>
      client.markMessageAsRead('m1'),
    );
    expect(legacy.markMessageAsRead).not.toHaveBeenCalled();
    await client.markMessageAsRead('m2');
    expect(legacy.markMessageAsRead).toHaveBeenCalledWith('m2');
  });
});
