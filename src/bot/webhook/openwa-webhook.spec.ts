import { createHmac } from 'crypto';
import { normalizeOpenWaEvent, verifyOpenWaSignature } from './openwa-webhook';

const session = 'test-session';
const event = {
  event: 'message.received',
  sessionId: session,
  data: {
    from: '254700000001@c.us',
    chatId: '254700000001@c.us',
    fromMe: false,
    kind: 'individual',
    id: 'msg-1',
    type: 'text',
    body: 'Can I book a consultation?',
  },
};

describe('OpenWA webhook', () => {
  const resolvePhone = jest.fn().mockResolvedValue('254700000001');

  it('verifies the exact signed bytes', () => {
    const body = Buffer.from(JSON.stringify(event));
    const signature =
      'sha256=' + createHmac('sha256', 'test').update(body).digest('hex');
    expect(verifyOpenWaSignature(body, signature, 'test')).toBe(true);
    expect(
      verifyOpenWaSignature(
        Buffer.concat([body, Buffer.from(' ')]),
        signature,
        'test',
      ),
    ).toBe(false);
    expect(verifyOpenWaSignature(body, 'sha256=bad', 'test')).toBe(false);
  });

  it('maps text and keeps the original transport coordinates', async () => {
    expect(
      await normalizeOpenWaEvent(event, session, resolvePhone),
    ).toMatchObject({
      payload: {
        data: {
          id: 'openwa:test-session:msg-1',
          message: { conversation: event.data.body },
        },
      },
      chatId: event.data.chatId,
      messageId: event.data.id,
    });
  });

  it.each([
    ['voice', 'audio', 'audio/ogg'],
    ['image', 'image', 'image/jpeg'],
    ['document', 'document', 'application/pdf'],
    ['video', 'video', 'video/mp4'],
  ])(
    'passes %s captions and media metadata through',
    async (type, kind, mime) => {
      const upload = {
        ...event,
        data: {
          ...event.data,
          type,
          body: 'Synthetic caption',
          media: { mimetype: mime, filename: 'sample' },
        },
      };
      expect(
        await normalizeOpenWaEvent(upload, session, resolvePhone),
      ).toMatchObject({
        payload: {
          data: {
            message: {
              [kind + 'Message']: {
                caption: 'Synthetic caption',
                mimetype: mime,
                id: 'msg-1',
              },
            },
          },
        },
        filename: 'sample',
      });
    },
  );

  it('resolves privacy IDs without treating them as phone numbers', async () => {
    const lid = {
      ...event,
      data: { ...event.data, from: '456@lid', chatId: '456@lid' },
    };
    expect(
      await normalizeOpenWaEvent(lid, session, resolvePhone),
    ).toMatchObject({
      payload: { data: { from: '254700000001@c.us' } },
      chatId: '456@lid',
    });
  });

  it('keeps a privacy ID whose number is hidden, keyed on the LID', async () => {
    const lid = {
      ...event,
      data: { ...event.data, from: '456@lid', chatId: '456@lid' },
    };
    expect(
      await normalizeOpenWaEvent(lid, session, () =>
        Promise.resolve(undefined),
      ),
    ).toMatchObject({
      payload: { data: { from: '456@lid' } },
      phone: '456@lid',
      chatId: '456@lid',
    });
  });

  it('never turns a malformed sender into a contact', async () => {
    const odd = {
      ...event,
      data: { ...event.data, from: 'abc@lid', chatId: 'abc@lid' },
    };
    expect(await normalizeOpenWaEvent(odd, session, resolvePhone)).toBeNull();
  });

  it('ignores self-messages, groups and other sessions', async () => {
    expect(await normalizeOpenWaEvent(event, 'other', resolvePhone)).toBeNull();
    for (const change of [
      { fromMe: true },
      { kind: 'group' },
      { isStatusBroadcast: true },
    ]) {
      expect(
        await normalizeOpenWaEvent(
          { ...event, data: { ...event.data, ...change } },
          session,
          resolvePhone,
        ),
      ).toBeNull();
    }
  });
});
