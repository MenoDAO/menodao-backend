import { contactKey, OpenWaApiClient } from './openwa-api.client';
import { NoConversationChannelError } from './openwa-context';

function setup(thread: unknown = null) {
  const prisma = {
    botChatThread: { findFirst: jest.fn().mockResolvedValue(thread) },
  };
  const config = {
    get: (key: string) => (key === 'OPENWA_API_KEY' ? 'k' : undefined),
  };
  const client = new OpenWaApiClient(config as never, prisma as never);
  const call = jest
    .spyOn(client as unknown as { call: () => Promise<unknown> }, 'call')
    .mockResolvedValue({});
  return { client, prisma, call };
}

describe('OpenWaApiClient routing and recipients', () => {
  it('normalises phones and privacy ids to the archive contact id', () => {
    expect(contactKey('+254712345678')).toBe('254712345678');
    expect(contactKey('456@LID')).toBe('456@lid');
  });

  it('routes to the clinic session of the latest conversation', async () => {
    const { client, prisma } = setup({
      instance: { provider: 'openwa', providerId: 'openwa:s1' },
    });
    await expect(client.routeForContact('+254712345678')).resolves.toEqual({
      provider: 'openwa',
      sessionId: 's1',
    });
    expect(prisma.botChatThread.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { contactId: '254712345678', instanceId: { not: null } },
      }),
    );
  });

  it('routes a legacy conversation to the legacy provider', async () => {
    const { client } = setup({
      instance: { provider: 'flaresend', providerId: 'abc' },
    });
    await expect(client.routeForContact('254712345678')).resolves.toEqual({
      provider: 'legacy',
    });
  });

  it('has no route, and refuses to send, without a conversation', async () => {
    const { client, call } = setup(null);
    await expect(client.routeForContact('456@lid')).resolves.toBeNull();
    await expect(
      client.sendTextMessage('456@lid', 'hi'),
    ).rejects.toBeInstanceOf(NoConversationChannelError);
    expect(call).not.toHaveBeenCalled();
  });

  it('sends to a privacy id as-is and to a phone as @c.us', async () => {
    const { client, call } = setup();
    await client.sendTextFromSession('s1', '456@lid', 'hello');
    await client.sendTextFromSession('s1', '+254712345678', 'hello');
    expect(call).toHaveBeenNthCalledWith(
      1,
      's1',
      expect.objectContaining({
        data: { chatId: '456@lid', text: 'hello', linkPreview: false },
      }),
    );
    expect(call).toHaveBeenNthCalledWith(
      2,
      's1',
      expect.objectContaining({
        data: {
          chatId: '254712345678@c.us',
          text: 'hello',
          linkPreview: false,
        },
      }),
    );
    await expect(client.sendTextFromSession('s1', 'abc', 'x')).rejects.toThrow(
      'Invalid OpenWA recipient',
    );
  });
});
