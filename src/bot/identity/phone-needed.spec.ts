import { extractSharedPhone, phoneNeededReply } from './phone-needed';

describe('phone-needed helpers', () => {
  it('reads a message that is only a phone number', () => {
    expect(extractSharedPhone('0712 345 678')).toBe('+254712345678');
    expect(extractSharedPhone('0112345678')).toBe('+254112345678');
    expect(extractSharedPhone('254712345678')).toBe('+254712345678');
    expect(extractSharedPhone('+234 803 123 4567')).toBe('+2348031234567');
  });

  it('ignores sentences, codes and short numbers', () => {
    expect(extractSharedPhone('call me on 0712345678 tomorrow')).toBeNull();
    expect(extractSharedPhone('123456')).toBeNull();
    expect(extractSharedPhone('KES 3500')).toBeNull();
    expect(extractSharedPhone('456@lid')).toBeNull();
  });

  it('asks for the number with the reason, in the member language', () => {
    expect(phoneNeededReply('booking')).toMatch(
      /To book a visit.*6-digit SMS code/,
    );
    expect(phoneNeededReply('payment', 'sw')).toMatch(/M-Pesa.*msimbo/);
  });
});
