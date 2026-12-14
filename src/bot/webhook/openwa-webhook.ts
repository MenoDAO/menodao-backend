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
  const lid = /^\d+@lid$/.test(data.from) ? data.from.toLowerCase() : undefined;
  const resolved =
    directPhone ??
    (lid ? (data.senderPhone ?? (await resolvePhone(lid))) : undefined);
  const phone =
    typeof resolved === 'string' && /^[1-9]\d{6,14}$/.test(resolved)
      ? resolved
      : undefined;
  // A privacy id whose number WhatsApp does not reveal is still a patient:
  // keep the message, keyed on the LID, and reply to the LID.
  const contact = phone ?? lid;
  if (!contact) return null;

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
      from: phone ? phone + '@c.us' : contact,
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
  return {
    payload,
    /** International digits, or "<id>@lid" when the number is unknown. */
    phone: contact,
    chatId: data.from,
    messageId: data.id,
    filename,
  };
}
