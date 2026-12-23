import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { detail, search } from './discovery';

const dashboard = 'https://app.menodao.org';
export const inProduction = () =>
  process.env.NODE_ENV === 'production' &&
  process.env.ADMIN_MAIL_DASHBOARD_ORIGIN === dashboard;
const terms = [
  '"oral health"',
  '"digital health"',
  '"dental care"',
  '"artificial intelligence" AND "health care"',
  'Kenya',
  '"community health" AND "Africa"',
];
type Match = Awaited<ReturnType<typeof detail>>;
export function shortlist(matches: Match[], excluded: Set<string>) {
  const seen = new Set<string>();
  return matches
    .filter((d) => d.priority && !excluded.has(d.source))
    .sort(
      (a, b) =>
        b.reasons.length - a.reasons.length || a.closes.localeCompare(b.closes),
    )
    .filter((d) => {
      const key = d.title.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
export async function scan() {
  const ids = new Set<string>();
  let success = 0;
  for (const term of terms) {
    try {
      const rows = await search(term, true);
      for (const h of rows
        .filter(
          (r) =>
            r.status === 'posted' &&
            Date.parse(r.closes || '') > Date.now() + 6 * 86400000 &&
            Date.parse(r.closes || '') < Date.now() + 92 * 86400000,
        )
        .slice(0, 10))
        ids.add(h.id);
      success++;
    } catch {
      /* Continue with other terms. */
    }
  }
  const matches: Match[] = [];
  for (const id of ids) {
    try {
      matches.push(await detail(id));
    } catch {
      /* Never promote a result without verified details. */
    }
  }
  if (!success || (ids.size && !matches.length))
    throw Error('No usable source responses');
  return matches;
}
@Injectable()
export class GrantWatch {
  private log = new Logger(GrantWatch.name);
  constructor(private db: PrismaService) {}
  @Cron('0 15 8,11 * * *', {
    timeZone: 'Africa/Nairobi',
    waitForCompletion: true,
  })
  async run() {
    if (!inProduction() || process.env.GRANT_WATCH_DISABLED === 'true') return;
    const day = new Date().toISOString().slice(0, 10);
    if (await this.db.grantScan.findUnique({ where: { day } })) return;
    const matches = await scan();
    const tracked = await this.db.grantApplication.findMany({
      select: { source: true },
    });
    const fresh = shortlist(matches, new Set(tracked.map((x) => x.source)));
    const sent = await this.db.grantScan.findMany({
      where: { delivery: { in: ['ACCEPTED', 'PENDING', 'UNCERTAIN'] } },
      orderBy: { day: 'desc' },
      select: { day: true, alerted: true },
    });
    const notified = new Set(sent.flatMap((x) => x.alerted));
    const alerts = fresh.filter((d) => !notified.has(d.id)).slice(0, 3);
    const first = await this.db.grantScan.findFirst({
      orderBy: { day: 'asc' },
    });
    const previous = sent[0]?.day || first?.day || day;
    const due = Date.parse(day) - Date.parse(previous) >= 3 * 86400000;
    const send = alerts.length > 0 || due;
    // A unique day claims the digest before external delivery, even across workers.
    const claim = await this.db.grantScan.createMany({
      data: [
        {
          day,
          leads: fresh.map(
            ({
              id,
              source,
              number,
              title,
              funder,
              status,
              closes,
              reasons,
              amount,
            }) => ({
              id,
              source,
              number,
              title,
              funder,
              status,
              closes,
              reasons,
              amount,
            }),
          ),
          alerted: alerts.map((x) => x.id),
          delivery: send ? 'PENDING' : 'NONE',
        },
      ],
      skipDuplicates: true,
    });
    if (!claim.count || !send) return;
    const subject = alerts.length
      ? 'Dr. Papi Foundation | Priority funding opportunities'
      : 'Dr. Papi Foundation | Funding review reminder';
    const lines = alerts.length
      ? alerts
          .map((d) =>
            [
              d.title,
              d.funder,
              d.reasons.join(' · '),
              d.amount ? 'Award ceiling ' + d.amount : '',
              'Closing date ' + d.closes,
              d.source,
            ]
              .filter(Boolean)
              .join('\n'),
          )
          .join('\n\n')
      : 'Please check Discover for new calls and review deadlines in the pipeline. No new priority alerts today.';
    const body = [
      'Hello Dr. Said,',
      lines,
      'Check the official eligibility rules, Kenyan participation and any partner requirements before pursuing a call.',
      dashboard + '/admin/grants?view=discover',
      'Dr. Papi Foundation Grant Engine',
    ].join('\n\n');
    const client = new SESv2Client({
      region: process.env.ADMIN_MAIL_REGION || 'us-east-1',
      maxAttempts: 1,
    });
    let delivery = 'ACCEPTED';
    try {
      await client.send(
        new SendEmailCommand({
          FromEmailAddress:
            process.env.ADMIN_MAIL_ALERT_FROM ||
            process.env.SES_FROM ||
            'noreply@menodao.org',
          Destination: { ToAddresses: ['saruwa001@gmail.com'] },
          Content: {
            Simple: {
              Subject: { Data: subject },
              Body: { Text: { Data: body } },
            },
          },
        }),
      );
    } catch {
      delivery = 'UNCERTAIN';
      this.log.error(
        'Check grant digest delivery for ' + day + ' before any retry.',
      );
    } finally {
      client.destroy();
    }
    await this.db.grantScan.update({ where: { day }, data: { delivery } });
  }
}
