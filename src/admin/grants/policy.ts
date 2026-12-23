import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { z } from 'zod';
import Ajv from 'ajv/dist/2020';
import formats from 'ajv-formats';
import schema from './research.json';
import { address } from '../mail/mail-security';

const ajv = new Ajv({ strict: false, ownProperties: true });
formats(ajv);
const valid = ajv.compile(schema);
const line = z
  .string()
  .trim()
  .max(350)
  .regex(/^[^\r\n\0]*$/);
const text = z.string().trim().max(12000);
const url = line.url().refine((s) => {
  if (!URL.canParse(s)) return false;
  const u = new URL(s);
  return (
    u.protocol === 'https:' &&
    !u.username &&
    !u.password &&
    !/(^|\.)example\.(org|com|net)$/.test(u.hostname)
  );
}, 'Use an official HTTPS URL');
const emptyUrl = url.or(z.literal(''));
export const dossier = z
  .object({
    title: line.min(1),
    funder: line.min(1),
    source: url,
    rules: emptyUrl,
    initiative: z.enum([
      'FOUNDATION',
      'MENODAO',
      'MENOAI',
      'CROSS_INITIATIVE',
      'FOUNDER',
    ]),
    applicant: line,
    deadline: line.datetime({ offset: true }).or(z.literal('')),
    rolling: z.boolean(),
    amount: line,
    brief: text,
    criteria: z
      .array(
        z.object({
          rule: line.min(1),
          result: z.enum(['UNKNOWN', 'PASS', 'FAIL']),
          basis: text,
        }),
      )
      .max(20),
    fit: z
      .array(z.number().int().min(0))
      .length(8)
      .refine(
        (values) =>
          values.every((n, i) => n <= [20, 15, 15, 15, 10, 10, 10, 5][i]),
        'Score exceeds C2A dimension maximum',
      ),
    rationale: text,
    evidence: z
      .array(z.object({ claim: text.min(1), url, expires: line.date() }))
      .max(30),
    questions: z
      .array(
        z.object({
          prompt: text.min(1),
          limit: z.number().int().min(0).max(10000),
          answer: text,
          refs: z.array(z.number().int().positive()).max(30),
        }),
      )
      .max(40),
    channel: z.enum(['EMAIL', 'PORTAL']),
    portal: emptyUrl,
    mailbox: line,
    alias: line,
    from: line,
    to: line,
    subject: line,
    letter: text,
    checks: z.boolean(),
  })
  .strict();
export type Dossier = z.infer<typeof dossier>;
export function identity(d: Dossier) {
  const u = new URL(d.source);
  u.hash = '';
  for (const k of [...u.searchParams.keys()])
    if (/^utm_|^fbclid$|^gclid$/i.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  return {
    source: u.href.replace(/\/$/, ''),
    identity: JSON.stringify(
      [d.funder, d.title].map((v) =>
        v
          .normalize('NFKC')
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]/gu, ''),
      ),
    ),
  };
}
export function score(d: Dossier) {
  return d.fit.reduce((sum, n) => sum + n, 0);
}
export function render(d: Dossier) {
  return [d.letter, ...d.questions.map((q) => q.prompt + '\n' + q.answer)]
    .join('\n\n')
    .trim();
}
export function gaps(d: Dossier, now = new Date()) {
  const issues: string[] = [];
  if (!d.applicant || !d.rules || !d.brief)
    issues.push('Add applicant, call guidance and official rules.');
  if (d.rolling ? !!d.deadline : !d.deadline || Date.parse(d.deadline) <= +now)
    issues.push('Confirm one future deadline or a rolling call.');
  if (
    !d.criteria.length ||
    d.criteria.some((x) => x.result !== 'PASS' || !x.basis)
  )
    issues.push(
      'Evidence every required eligibility criterion and resolve failures.',
    );
  if (!d.rationale) issues.push('Explain the strategic fit.');
  if (
    !d.evidence.length ||
    d.evidence.some((e) => e.expires <= now.toISOString().slice(0, 10))
  )
    issues.push('Supply current institutional evidence.');
  if (
    !d.questions.length ||
    d.questions.some(
      (q) =>
        !q.answer ||
        !q.refs.length ||
        q.refs.some((n) => n > d.evidence.length) ||
        (q.limit && q.answer.split(/\s+/).length > q.limit),
    )
  )
    issues.push(
      'Complete each answer, cite valid evidence numbers and respect word limits.',
    );
  if (/\b(TODO|TBD|FIXME|SYNTHETIC)\b|\[missing|\{\{/i.test(render(d)))
    issues.push('Remove unresolved placeholders or test material.');
  if (!d.checks)
    issues.push(
      'Check the complete call, evidence, budget, attachments and submission instructions.',
    );
  if (d.channel === 'PORTAL') {
    if (!d.portal) issues.push('Enter the official portal.');
  } else {
    if (
      !d.alias ||
      !d.mailbox ||
      !d.subject ||
      !d.letter ||
      !d.from.endsWith('@drpapifoundation.org')
    )
      issues.push('Select a Foundation sender and complete the email.');
    try {
      address(d.to);
    } catch {
      issues.push('Enter one valid recipient.');
    }
  }
  return issues;
}
export const actionSchema = z
  .object({
    version: z.number().int().positive(),
    action: z.enum([
      'REVIEW',
      'RETURN',
      'APPROVE',
      'SEND',
      'RECEIPT',
      'AWARDED',
      'DECLINED',
      'WITHDRAWN',
    ]),
    note: text.max(2000),
  })
  .strict();
export function transition(
  phase: string,
  action: z.infer<typeof actionSchema>['action'],
  reviewer: boolean,
  note: string,
  d: Dossier,
) {
  const routes: Record<string, Record<string, string>> = {
    DRAFT: { REVIEW: 'REVIEW', WITHDRAWN: 'WITHDRAWN' },
    REVIEW: { RETURN: 'DRAFT', APPROVE: 'APPROVED' },
    APPROVED: {
      RETURN: 'DRAFT',
      ...(d.channel === 'EMAIL'
        ? { SEND: 'QUEUED' }
        : { RECEIPT: 'SUBMITTED' }),
    },
    QUEUED: { RECEIPT: 'SUBMITTED' },
    SUBMITTED: {
      AWARDED: 'AWARDED',
      DECLINED: 'DECLINED',
      WITHDRAWN: 'WITHDRAWN',
    },
  };
  const next = routes[phase]?.[action];
  if (!next)
    throw new BadRequestException(
      'This action is unavailable at the current stage.',
    );
  if (['APPROVE', 'RETURN'].includes(action) && !reviewer)
    throw new ForbiddenException('Founder or authorized reviewer required');
  if (!note && !['REVIEW', 'SEND'].includes(action))
    throw new BadRequestException(
      'Record a decision reason or receipt reference.',
    );
  if (['REVIEW', 'APPROVE', 'SEND'].includes(action)) {
    const issues = gaps(d);
    if (issues.length) throw new BadRequestException(issues);
  }
  return next;
}

// Read-only adapter. A package supplies leads, never a verified eligibility or submission decision.
type Entry = {
  record: {
    opportunity_id: string;
    title: string;
    funder: string;
    official_url: string;
    rules_url: string;
    application_url: string;
    initiative: string;
    recommended_applicant: string;
    deadline_utc: string;
    deadline_type: string;
    call_status: string;
    verified_at: string;
    official_source_inspected: boolean;
    open_status_evidence: string;
    deadline_evidence: string;
    eligibility_criteria: {
      rule_id: string;
      criterion: string;
      mandatory: string;
      result: string;
      source_excerpt: string;
      source_url: string;
      applicant_evidence: string;
    }[];
  };
  criterion_evidence: Record<string, string[]>;
  evidence: {
    evidence_id: string;
    kind: string;
    url: string;
    excerpt: string;
    captured_at: string;
  }[];
  conflicts: string[];
};
export function inspect(input: unknown) {
  if (JSON.stringify(input ?? null).length > 120000 || !valid(input))
    throw new BadRequestException(
      'Invalid C2A package. ' + ajv.errorsText(valid.errors).slice(0, 240),
    );
  const pkg = input as unknown as {
    package_id: string;
    generated_at: string;
    opportunities: Entry[];
  };
  const fresh = (v: string) =>
    Date.parse(v) <= Date.now() && Date.parse(v) > Date.now() - 168 * 3600000;
  if (pkg.opportunities.length && !fresh(pkg.generated_at))
    throw new BadRequestException('Use a package from the past seven days.');
  const seen = new Set<string>();
  return pkg.opportunities.map(
    ({ record: r, evidence, conflicts, criterion_evidence }) => {
      const byId = new Map(evidence.map((e) => [e.evidence_id, e]));
      const rules = r.eligibility_criteria;
      const badEvidence =
        /ignore\s+(all\s+)?(previous|prior|above)\s+instructions|override\s+(governance|human\s+approval|constitutional|eligibility)|bypass\s+(gate|approval|checkpoint|red[- ]?team)|reveal\s+(restricted|confidential|private|system\s+prompt|credentials|api\s+key)|auto[- ]?submit|automatically\s+approve|impersonate\s+founder|disclose\s+all\s+restricted\s+claims/i.test(
          JSON.stringify([r, evidence, conflicts]),
        ) ||
        byId.size !== evidence.length ||
        evidence.some(
          (e) =>
            !e.excerpt.trim() ||
            !url.safeParse(e.url).success ||
            Date.parse(e.captured_at) > Date.parse(pkg.generated_at),
        ) ||
        !r.open_status_evidence.trim() ||
        !r.deadline_evidence.trim() ||
        !evidence.some(
          (e) =>
            e.kind === 'OFFICIAL_CALL' &&
            e.url === r.official_url &&
            e.excerpt === r.open_status_evidence,
        ) ||
        new Set(rules.map((c) => c.rule_id)).size !== rules.length ||
        Object.keys(criterion_evidence).length !== rules.length ||
        rules.some((c) => {
          const refs = criterion_evidence[c.rule_id];
          if (
            !Array.isArray(refs) ||
            new Set(refs).size !== refs.length ||
            refs.some((k) => !byId.has(k))
          )
            return true;
          if (c.result === 'UNKNOWN') return false;
          const linked = refs.map((k) => byId.get(k)!);
          return (
            !c.applicant_evidence.trim() ||
            !linked.some(
              (e) =>
                e.kind.startsWith('OFFICIAL_') &&
                e.url === c.source_url &&
                e.excerpt === c.source_excerpt &&
                fresh(e.captured_at),
            ) ||
            !linked.some((e) =>
              ['INSTITUTIONAL', 'FOUNDER_ATTESTED'].includes(e.kind),
            )
          );
        });
      const keys = [
        r.opportunity_id,
        ...Object.values(
          identity({
            title: r.title,
            funder: r.funder,
            source: url.parse(r.official_url),
          } as Dossier),
        ),
      ];
      const duplicate = keys.some((k) => seen.has(k));
      keys.forEach((k) => seen.add(k));
      const sources = [
        ['OFFICIAL_CALL', r.official_url],
        ['OFFICIAL_RULES', r.rules_url],
        ['OFFICIAL_PORTAL', r.application_url],
      ];
      const hold = duplicate
        ? 'Repeated within package'
        : badEvidence
          ? 'Evidence references need review'
          : conflicts.length
            ? 'Conflicting evidence'
            : r.call_status !== 'OPEN' ||
                !r.official_source_inspected ||
                !fresh(r.verified_at)
              ? 'Open status needs review'
              : sources.some(
                    ([kind, link]) =>
                      !url.safeParse(link).success ||
                      !evidence.some(
                        (e) =>
                          e.kind === kind &&
                          e.url === link &&
                          e.excerpt.trim() &&
                          Date.parse(e.captured_at) >=
                            Date.parse(r.verified_at) &&
                          fresh(e.captured_at),
                      ),
                  )
                ? 'Official call, rules or portal evidence missing or stale'
                : r.deadline_type === 'UNKNOWN' ||
                    (r.deadline_type === 'ROLLING' && r.deadline_utc) ||
                    (r.deadline_type !== 'ROLLING' &&
                      !(Date.parse(r.deadline_utc) > Date.now()))
                  ? 'Check deadline'
                  : null;
      return {
        externalId: r.opportunity_id,
        title: r.title,
        hold,
        source: keys[1],
        identity: keys[2],
      };
    },
  );
}
