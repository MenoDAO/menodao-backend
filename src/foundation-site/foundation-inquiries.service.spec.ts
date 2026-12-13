import { ConfigService } from '@nestjs/config';
import { EmailService } from '../appointments/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { FoundationInquiriesService } from './foundation-inquiries.service';

const create = jest.fn().mockResolvedValue({ id: 'test' });
const findMany = jest.fn().mockResolvedValue([]);
const tx = { $executeRaw: jest.fn(), foundationInquiry: { create, findMany } };
const send = jest.fn().mockResolvedValue(true);
const service = new FoundationInquiriesService(
  {
    $transaction: (run: (client: typeof tx) => unknown) => run(tx),
  } as unknown as PrismaService,
  { send } as unknown as EmailService,
  new ConfigService(),
);
const school = {
  institution: 'Jomvu Primary School',
  contact: 'Jane Doe',
  county: 'mombasa-jomvu',
  role: 'Teacher',
  whatsapp: '0700000000',
  population: '74',
  timing: 'Next term',
  safeguarding: 'on',
  dpa: 'on',
  ages: ['4-6', '7-10'],
};

beforeEach(() => jest.clearAllMocks());

it('blocks generated school requests before storage and notification', async () => {
  await expect(
    service.create('form-school-intake', {
      ...school,
      institution: 'UvxZtzaVAgTYkOpQuvOyvaHt',
      contact: 'chCNWbcDklZkFgZsSd',
      role: 'BdNpLqbtDQNdkqCnqihn',
      timing: 'upRkBjmNapLSJfNAuXqrwX',
    }),
  ).rejects.toThrow('Please check');
  expect(create).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('allows a school request with a single unusual name', async () => {
  await service.create('form-school-intake', {
    ...school,
    institution: 'CoastEarlyYearsSchool',
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([
  { contact: ['bad'] },
  { website: 'spam' },
  { role: 'x'.repeat(256) },
  { phone: 'abc' },
  { safeguarding: 'off' },
])('rejects malformed or unexpected fields %j', async (extra) => {
  await expect(
    service.create('form-school-intake', { ...school, ...extra }),
  ).rejects.toThrow();
  expect(create).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each(
  [Array(3).fill({ phone: '+254 700 000 000' }), Array(30).fill({})].map(
    (rows) => [rows],
  ),
)('limits repeated or high-volume submissions', async (rows) => {
  findMany.mockResolvedValueOnce(rows);
  await expect(
    service.create('form-school-intake', school),
  ).rejects.toMatchObject({ status: 429 });
  expect(create).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('checks volunteer license and location together', async () => {
  await expect(
    service.create('form-volunteer-intake', {
      fullName: 'Jane Doe',
      cadre: 'dentist',
      license: 'AbcDeFghIjKlMnoP',
      location: 'AbcDefGhiJklMnoP',
      availability: 'weekdays',
      email: 'test@example.org',
      whatsapp: '0700000000',
      dpa: 'on',
    }),
  ).rejects.toThrow('Please check');
  expect(create).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
