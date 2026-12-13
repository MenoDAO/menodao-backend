import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FoundationInquiryKind, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../appointments/email.service';

const DEFAULT_NOTIFY = 'menodao.org@gmail.com';
const DEFAULT_FROM = 'Dr. Papi Foundation <noreply@drpapifoundation.org>';

const FORMS: Record<
  string,
  {
    kind: FoundationInquiryKind;
    title: string;
    required: string[];
    nameFields: string[];
    emailFields: string[];
    phoneFields: string[];
    summaryFields: string[];
  }
> = {
  'form-school-intake': {
    kind: FoundationInquiryKind.SCHOOL,
    title: 'School visit request',
    required: [
      'institution',
      'county',
      'contact',
      'role',
      'whatsapp',
      'population',
      'timing',
      'dpa',
      'safeguarding',
    ],
    nameFields: ['contact'],
    emailFields: ['email'],
    phoneFields: ['whatsapp'],
    summaryFields: ['institution', 'county'],
  },
  'form-volunteer-intake': {
    kind: FoundationInquiryKind.VOLUNTEER,
    title: 'Clinical volunteer registration',
    required: [
      'fullName',
      'cadre',
      'whatsapp',
      'email',
      'location',
      'availability',
      'dpa',
    ],
    nameFields: ['fullName'],
    emailFields: ['email'],
    phoneFields: ['whatsapp'],
    summaryFields: ['cadre', 'location'],
  },
  'form-facility-inquiry': {
    kind: FoundationInquiryKind.FACILITY,
    title: 'Facility collaboration inquiry',
    required: [
      'facilityName',
      'location',
      'accreditation',
      'director',
      'classification',
      'chairs',
      'phone',
      'email',
      'dpa',
    ],
    nameFields: ['director', 'facilityName'],
    emailFields: ['email'],
    phoneFields: ['phone'],
    summaryFields: ['facilityName', 'classification'],
  },
  'form-general-contact': {
    kind: FoundationInquiryKind.CONTACT,
    title: 'General contact',
    required: ['fullName', 'email', 'phone', 'category', 'message', 'dpa'],
    nameFields: ['fullName'],
    emailFields: ['email'],
    phoneFields: ['phone'],
    summaryFields: ['category'],
  },
};

const SKIP_KEYS = new Set(['formId', 'destination']);

@Injectable()
export class FoundationInquiriesService {
  private readonly logger = new Logger(FoundationInquiriesService.name);

  constructor(
    private prisma: PrismaService,
    private email: EmailService,
    private config: ConfigService,
  ) {}

  async create(formId: string, raw: Record<string, unknown>) {
    const spec = FORMS[formId];
    if (!Object.prototype.hasOwnProperty.call(FORMS, formId)) {
      throw new BadRequestException('Unknown form');
    }

    const optional: Record<string, string[]> = {
      'form-school-intake': ['email', 'ages'],
      'form-facility-inquiry': ['procedures'],
      'form-volunteer-intake': ['license', 'mentorship'],
    };
    const allowed = new Set([...spec.required, ...(optional[formId] ?? [])]);
    for (const [key, value] of Object.entries(raw)) {
      if (SKIP_KEYS.has(key)) continue;
      const multi = key === 'ages' || key === 'procedures';
      const entries = Array.isArray(value) ? value : [value];
      if (
        !allowed.has(key) ||
        (!multi && Array.isArray(value)) ||
        entries.length > 24 ||
        entries.some(
          (item) =>
            typeof item !== 'string' ||
            item.length > (key === 'message' ? 4000 : 255) ||
            (key !== 'message' && /[\r\n]/.test(item)),
        )
      ) {
        throw new BadRequestException('Invalid form entry');
      }
    }
    const fields = this.normalize(raw);
    const missing = spec.required.filter((key) => !this.hasValue(fields[key]));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Missing required fields: ${missing.join(', ')}`,
      );
    }
    if (fields.dpa !== 'on' && fields.dpa !== 'true') {
      throw new BadRequestException('DPA 2019 consent is required.');
    }
    if (
      formId === 'form-volunteer-intake' &&
      !['chv', 'student'].includes(String(fields.cadre || '')) &&
      !this.hasValue(fields.license)
    ) {
      throw new BadRequestException('Missing required fields: license');
    }

    // Require multiple independent signs of generated text to spare unusual names.
    const generated = spec.required.filter((key) => {
      const value = this.stringify(fields[key]);
      return (
        /^[a-zA-Z]{15,}$/.test(value) &&
        (value.match(/[a-z][A-Z]/g)?.length ?? 0) >= 3
      );
    });
    if (generated.length >= 2) {
      throw new BadRequestException('Please check your form entries.');
    }

    const name = this.first(fields, spec.nameFields);
    const email = this.first(fields, spec.emailFields);
    const phone = this.first(fields, spec.phoneFields);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new BadRequestException('Invalid email');
    }
    const digits = phone?.replace(/[^0-9]/g, '') ?? '';
    if (
      !phone ||
      !/^\+?[0-9 ().-]+$/.test(phone) ||
      digits.length < 7 ||
      digits.length > 15
    ) {
      throw new BadRequestException('Invalid phone');
    }
    if (
      formId === 'form-school-intake' &&
      !['on', 'true'].includes(String(fields.safeguarding))
    ) {
      throw new BadRequestException('Safeguarding consent is required');
    }
    const summary = spec.summaryFields
      .map((key) => this.stringify(fields[key]))
      .filter(Boolean)
      .join(' · ');

    // Serialize the count and insert across API workers. The website proxy
    // shares outbound addresses, so do not treat its IP as a visitor identity.
    const record = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(71402851)`;
      const recent = await tx.foundationInquiry.findMany({
        where: { createdAt: { gte: new Date(Date.now() - 10 * 60_000) } },
        select: { phone: true, email: true },
        take: 30,
      });
      const repeats = recent.filter(
        (row) =>
          row.phone?.replace(/[^0-9]/g, '').slice(-9) === digits.slice(-9) ||
          (email && row.email?.toLowerCase() === email.toLowerCase()),
      );
      if (recent.length >= 30 || repeats.length >= 3) {
        throw new HttpException(
          'Please try again later.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      return tx.foundationInquiry.create({
        data: {
          kind: spec.kind,
          formId,
          name,
          email,
          phone,
          summary: summary || null,
          payload: fields as Prisma.InputJsonValue,
        },
      });
    });

    void this.notify(spec.title, record.id, fields).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'unknown';
      this.logger.error(`Inquiry email failed for ${record.id}: ${message}`);
    });

    return { ok: true, id: record.id };
  }

  async list(kind?: string, page = 1, limit = 20) {
    const pageNum = Math.max(Number(page) || 1, 1);
    const limitNum = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const where =
      kind &&
      Object.values(FoundationInquiryKind).includes(
        kind as FoundationInquiryKind,
      )
        ? { kind: kind as FoundationInquiryKind }
        : {};

    const [items, total] = await Promise.all([
      this.prisma.foundationInquiry.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (pageNum - 1) * limitNum,
        take: limitNum,
        select: {
          id: true,
          kind: true,
          formId: true,
          name: true,
          email: true,
          phone: true,
          summary: true,
          createdAt: true,
        },
      }),
      this.prisma.foundationInquiry.count({ where }),
    ]);

    return { items, total, page: pageNum, limit: limitNum };
  }

  async getById(id: string) {
    const record = await this.prisma.foundationInquiry.findUnique({
      where: { id },
    });
    if (!record) {
      throw new NotFoundException('Inquiry not found');
    }
    return record;
  }

  private async notify(
    title: string,
    id: string,
    fields: Record<string, string | string[]>,
  ) {
    const lines = Object.entries(fields)
      .filter(([key]) => !SKIP_KEYS.has(key))
      .map(([key, value]) => `${key}: ${this.stringify(value)}`);

    const text = [
      `A new Dr. Papi Foundation website inquiry was submitted.`,
      ``,
      `Type: ${title}`,
      `Record: ${id}`,
      ``,
      ...lines,
    ].join('\n');

    const notify = [
      this.config.get<string>('FOUNDATION_INQUIRY_TO') || DEFAULT_NOTIFY,
    ];
    const from =
      this.config.get<string>('FOUNDATION_INQUIRY_FROM') || DEFAULT_FROM;
    const sent = await this.email.send(notify, `[DPF] ${title}`, text, from);
    if (sent) {
      this.logger.log(`Notified ${notify.join(', ')} for inquiry ${id}`);
    } else {
      this.logger.error(`Failed to notify operators for inquiry ${id}`);
    }
  }

  private normalize(raw: Record<string, unknown>) {
    const fields: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (SKIP_KEYS.has(key) || value == null) continue;
      if (Array.isArray(value)) {
        const items = value.map((item) => String(item).trim()).filter(Boolean);
        if (items.length) fields[key] = items;
        continue;
      }
      if (typeof value === 'boolean') {
        fields[key] = value ? 'on' : '';
        continue;
      }
      const text = String(value).trim();
      if (text) fields[key] = text;
    }
    return fields;
  }

  private hasValue(value: string | string[] | undefined) {
    if (Array.isArray(value)) return value.length > 0;
    return Boolean(value && value !== 'false');
  }

  private first(
    fields: Record<string, string | string[]>,
    keys: string[],
  ): string | null {
    for (const key of keys) {
      const value = this.stringify(fields[key]);
      if (value) return value;
    }
    return null;
  }

  private stringify(value: string | string[] | undefined) {
    if (Array.isArray(value)) return value.join(', ');
    return value?.trim() || '';
  }
}
