/**
 * Replies for a privacy-id (LID) contact whose phone number we cannot see.
 * General questions are answered without a number; it is only asked for when
 * a flow cannot work without one (booking, payment, SMS-verified records).
 */
export type PhoneNeededPurpose = 'booking' | 'records' | 'payment' | 'voucher';

const PURPOSE_EN: Record<PhoneNeededPurpose, string> = {
  booking: 'To book a visit',
  records: 'To share your records securely',
  payment: 'To send an M-Pesa prompt',
  voucher: 'To use a voucher',
};

const PURPOSE_SW: Record<PhoneNeededPurpose, string> = {
  booking: 'Ili kukuwekea miadi',
  records: 'Ili kukutumia rekodi zako kwa usalama',
  payment: 'Ili kukutumia ombi la M-Pesa',
  voucher: 'Ili kutumia vocha',
};

export function phoneNeededReply(
  purpose: PhoneNeededPurpose,
  language?: string | null,
): string {
  if (language === 'sw') {
    return (
      `${PURPOSE_SW[purpose]}, tunahitaji nambari yako ya simu. ` +
      'Tafadhali tuma nambari yako (mfano 0712345678). Tutakutumia SMS yenye msimbo wa tarakimu 6 kuithibitisha.'
    );
  }
  return (
    `${PURPOSE_EN[purpose]}, we need your phone number. ` +
    'Please reply with your number (for example 0712345678). We will send a 6-digit SMS code to confirm it is yours.'
  );
}

/**
 * A message that is only a phone number: local Kenyan (07…/01…), 254…, or an
 * international +<country><number>. Returns null for anything else so normal
 * sentences that contain digits are never treated as a number share.
 */
export function extractSharedPhone(text: string): string | null {
  const compact = (text || '').trim().replace(/[\s\-().]/g, '');
  if (/^0[17]\d{8}$/.test(compact)) return '+254' + compact.slice(1);
  if (/^254[17]\d{8}$/.test(compact)) return '+' + compact;
  if (/^\+[1-9]\d{7,14}$/.test(compact)) return compact;
  return null;
}
