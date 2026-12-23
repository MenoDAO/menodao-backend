import { noticeImage, postingImage } from './notice-media';
import { ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import { convert } from 'html-to-text';

async function request(route: string, body: object) {
  const res = await fetch('https://api.grants.gov/v1/api/' + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
    redirect: 'error',
  });
  if (!res.ok) throw Error('Grants.gov unavailable');
  return (await res.json()).data;
}
const idSchema = z.coerce.string().regex(/^\d{1,12}$/);
const hit = z
  .object({
    id: idSchema,
    title: z.string(),
    agencyName: z.string().nullish(),
    agency: z.string().nullish(),
    closeDate: z.string().nullish(),
    openDate: z.string().nullish(),
    oppStatus: z.string(),
    number: z.string().nullish(),
  })
  .passthrough();
const source = (id: string) =>
  'https://www.grants.gov/search-results-detail/' + id;
export async function search(keyword: string, posted = false) {
  try {
    const data = await request('search2', {
      rows: 25,
      keyword,
      oppStatuses: posted ? 'posted' : 'posted|forecasted',
      ...(posted ? { sortBy: 'openDate|desc' } : {}),
    });
    return hit
      .array()
      .parse(data.oppHits)
      .map((h) => ({
        id: h.id,
        title: h.title,
        image: noticeImage(h, h.id),
        funder: h.agencyName || h.agency || '',
        source: source(h.id),
        status: h.oppStatus,
        closes: h.closeDate,
        opens: h.openDate,
        number: h.number,
      }));
  } catch {
    throw new ServiceUnavailableException(
      'Search is unavailable. Retry or add the official notice manually.',
    );
  }
}
const clean = (s: unknown): string =>
  typeof s === 'string'
    ? convert(s.slice(0, 50000), {
        wordwrap: false,
        selectors: [
          { selector: 'a', options: { ignoreHref: true } },
          { selector: 'img', format: 'skip' },
        ],
      })
        .replace(/([a-z][.!?])(?=[A-Z])/g, '$1 ')
        .replace(/CollaborationsNon-domestic/g, 'Collaborations. Non-domestic')
        .trim()
        .slice(0, 11000)
    : '';
export function parseDetail(data: any, id: string) {
  const s = data.synopsis || data.forecast;
  if (!s || String(data.id) !== id || !data.opportunityTitle)
    throw Error('No detail');
  const amount = Number(s.awardCeiling);
  return {
    id,
    source: source(id),
    title: clean(data.opportunityTitle),
    funder: clean(s.agencyName || data.agencyDetails?.agencyName),
    number: clean(data.opportunityNumber),
    status: data.synopsis ? 'posted' : 'forecasted',
    closes: clean(s.responseDateStr || s.estimatedApplicationDueDateStr).slice(
      0,
      10,
    ),
    opens: clean(s.postingDateStr).slice(0, 10),
    summary: clean(s.synopsisDesc || s.forecastDesc || s.description),
    eligibility: clean(s.applicantEligibilityDesc || s.eligibilityDesc),
    applicants: (Array.isArray(s.applicantTypes) ? s.applicantTypes : [])
      .map((a: any) => clean(a?.description))
      .filter(Boolean)
      .join(' · ') as string,
    amount:
      amount > 0 && Number.isFinite(amount)
        ? 'USD ' + amount.toLocaleString('en-US')
        : '',
    costSharing:
      typeof s.costSharing === 'boolean'
        ? s.costSharing
          ? 'Required'
          : 'Not required'
        : 'Check notice',
  };
}
type Detail = ReturnType<typeof parseDetail>;
export function assess(d: Detail, now = Date.now()) {
  const text = d.title + ' ' + d.summary;
  const oral =
    /\b(oral health|dental|dentistry|caries|periodontal|teledentistry)\b/i.test(
      text,
    );
  const digital =
    /\b(digital health|artificial intelligence|machine learning|telemedicine|telehealth|health informatics|mobile health|mhealth|AI)\b/i.test(
      text,
    );
  const care =
    /\b(healthcare|health care|health|patients?|clinical|diagnos\w*|screening|primary care|prevention)\b/i.test(
      text,
    );
  const access =
    /\b(underserved|low.resource|access to care|disparities|community.based|community health|health equity|rural|affordability|low.income|LMICs?|Kenya|Africa)\b/i.test(
      text,
    );
  const rules = d.eligibility + ' ' + d.applicants;
  const blocked =
    /(?:foreign|non.domestic|international|non.us|non.u\.s\.).{0,115}?(?:not eligible|ineligible|may not apply|not allowed|cannot apply|not permitted)|(?:U\.?S\.?|domestic) (?:applicants|entities|organizations) only|must be (?:located|based|registered) in the (?:US|United States)/is.test(
      rules + ' ' + d.summary,
    );
  const open =
    /(?:foreign|international|non.domestic|kenyan?|non.u\.s\.).{0,70}?(?:are eligible to apply|may apply|can apply|are eligible applicants)|eligible (?:countries|applicants).{0,80}\bKenya\b|organizations worldwide may apply/is.test(
      rules,
    );
  const days = Math.floor((Date.parse(d.closes) - now) / 86400000);
  const reasons = [
    oral ? 'Oral health' : '',
    digital && care ? 'Digital health' : '',
    access ? 'Community access' : '',
  ].filter(Boolean);
  const geography = blocked
    ? 'Foreign applicant restrictions'
    : open
      ? 'International eligibility indicated'
      : 'Check geographic eligibility';
  const priority =
    !blocked &&
    open &&
    d.status === 'posted' &&
    !!d.summary &&
    days >= 7 &&
    days <= 90 &&
    (oral || (digital && care)) &&
    access;
  return { priority, geography, reasons };
}
export async function detail(raw: unknown, media = false) {
  const id = idSchema.parse(raw);
  try {
    const record = await request('fetchOpportunity', {
      opportunityId: Number(id),
    });
    const d = parseDetail(record, id);
    return {
      ...d,
      ...assess(d),
      image: media ? await postingImage(record, id) : noticeImage(record, id),
    };
  } catch {
    throw new ServiceUnavailableException(
      'Detailed terms unavailable. Retry or check the official notice.',
    );
  }
}
