import { createHmac, timingSafeEqual } from 'crypto';
import type { FlaresendWebhookPayload } from './flaresend-webhook.types';

export interface OpenWaEvent {
  event?: string;
  sessionId?: string;
  idempotencyKey?: string;
  deliveryId?: string;
  data?: {
    /** session.status only. */
    status?: string;
    id?: string;
    from?: string;
    chatId?: string;
    senderPhone?: string;
    kind?: string;
    fromMe?: boolean;
    isGroup?: boolean;
    isStatusBroadcast?: boolean;
    type?: string;
    body?: string;
    timestamp?: number;
    media?: { mimetype?: string; filename?: string };
  };
}

export function verifyOpenWaSignature(
  body: Buffer,
  signature: string,
  secret: string,
): boolean {
  if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  return timingSafeEqual(
    Buffer.from(signature.slice(7), 'hex'),
    createHmac('sha256', secret).update(body).digest(),
  );
}

export async function normalizeOpenWaEvent(
  event: OpenWaEvent,
  sessionId: string,
  resolvePhone: (lid: string) => Promise<string | undefined>,
) {
  const data = event?.data;
  if (
    event?.event !== 'message.received' ||
    event.sessionId !== sessionId ||
    !data ||
    data.fromMe !== false ||
    data.kind !== 'individual' ||
    data.isGroup ||
    data.isStatusBroadcast ||
    typeof data.id !== 'string' ||
    !data.id ||
    typeof data.from !== 'string' ||
    data.chatId !== data.from
  )
    return null;
  const directPhone = /^([1-9]\d{6,14})@(?:c\.us|s\.whatsapp\.net)$/.exec(
    data.from,
  )?.[1];
  const phone =
    directPhone ??
    (/^\d+@lid$/.test(data.from)
      ? (data.senderPhone ?? (await resolvePhone(data.from)))
      : undefined);
  if (typeof phone !== 'string' || !/^[1-9]\d{6,14}$/.test(phone)) return null;

  const body = typeof data.body === 'string' ? data.body : '';
  const mediaKind = data.type === 'voice' ? 'audio' : data.type;
  const isMedia = ['audio', 'image', 'document', 'video'].includes(
    mediaKind ?? '',
  );
  if (!isMedia && (data.type !== 'text' || !body.trim())) return null;
  const filename =
    typeof data.media?.filename === 'string' ? data.media.filename : undefined;
  const payload: FlaresendWebhookPayload = {
    event: 'message_received',
    instanceId: 'openwa:' + sessionId,
    data: {
      from: phone + '@c.us',
      id: 'openwa:' + sessionId + ':' + data.id,
      timestamp: typeof data.timestamp === 'number' ? data.timestamp : 0,
      message: isMedia
        ? {
            [mediaKind + 'Message']: {
              id: data.id,
              caption: body,
              mimetype:
                typeof data.media?.mimetype === 'string'
                  ? data.media.mimetype
                  : undefined,
              filename,
            },
          }
        : { conversation: body },
    },
  };
  return { payload, phone, chatId: data.from, messageId: data.id, filename };
}
