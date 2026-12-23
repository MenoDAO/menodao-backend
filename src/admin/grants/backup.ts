import { Injectable, Logger } from '@nestjs/common';

import { GoogleAuth } from 'google-auth-library';
import { PrismaService } from '../../prisma/prisma.service';
import { inProduction } from './watch';
import { dossier, score } from './policy';

const book = '1PSRQs7vLxCFV4aBDz67OTWTYsxxuDAd_9BO62WmnBSI';
const sheetId = 1730071684;
export const headers = [
  'Opportunity',
  'Funder',
  'Initiative',
  'Applicant',
  'Status',
  'Deadline (UTC)',
  'Amount',
  'Fit / 100',
  'Channel',
  'Official notice',
  'Updated (UTC)',
  'Revision',
  'Application ID',
  'Outcome / receipt date',
];
const values = (cells: (string | number)[]) => ({
  values: cells.map((value) => ({
    userEnteredValue:
      typeof value === 'number'
        ? { numberValue: value }
        : { stringValue: value },
  })),
});
export function snapshot(rows: (string | number)[][], date: string) {
  return [
    ...(rows.length > 1998
      ? [
          {
            updateSheetProperties: {
              properties: {
                sheetId,
                gridProperties: { rowCount: rows.length + 2 },
              },
              fields: 'gridProperties.rowCount',
            },
          },
        ]
      : []),
    {
      updateCells: {
        start: { sheetId, rowIndex: 0, columnIndex: 0 },
        rows: [
          values([
            'Dr. Papi Foundation  /  Pipeline',
            date,
            rows.length + ' applications',
            'Synced from dashboard',
          ]),
          values(headers),
        ],
        fields: 'userEnteredValue',
      },
    },
    // Clear stale rows only in the dedicated tab. Use typed strings to prevent formula execution.
    {
      updateCells: {
        range: {
          sheetId,
          startRowIndex: 2,
          startColumnIndex: 0,
          endColumnIndex: headers.length,
        },
        rows: rows.map(values),
        fields: 'userEnteredValue',
      },
    },
  ];
}
export async function portable(db: PrismaService) {
  const records = await db.grantApplication.findMany({
    orderBy: { updatedAt: 'desc' },
    include: {
      events: {
        where: {
          action: { in: ['AWARDED', 'DECLINED', 'WITHDRAWN', 'RECEIPT'] },
        },
        select: { createdAt: true },
        orderBy: { version: 'desc' },
        take: 1,
      },
    },
  });
  return records.map((r) => {
    const d = dossier.parse(r.dossier);
    return [
      d.title,
      d.funder,
      d.initiative,
      d.applicant,
      r.phase,
      d.rolling ? 'Rolling' : d.deadline,
      d.amount,
      score(d),
      d.channel,
      r.source,
      r.updatedAt.toISOString(),
      r.version,
      r.id,
      r.events[0]?.createdAt.toISOString() || '',
    ];
  });
}
@Injectable()
export class GrantBackup {
  private log = new Logger(GrantBackup.name);
  constructor(private db: PrismaService) {}
  private timer?: NodeJS.Timeout;
  private running = false;
  private pending = false;
  private retry = 0;
  private stopped = false;
  private syncedAt?: string;
  status() {
    return {
      connected: !!this.syncedAt,
      syncedAt: this.syncedAt,
      pending: this.pending || this.running,
      retrying: !!this.retry,
    };
  }
  // A startup replay recovers commits interrupted before the Sheets write.
  onModuleInit() {
    this.changed();
  }
  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
  changed() {
    if (
      this.stopped ||
      !inProduction() ||
      !process.env.GRANT_SHEETS_SERVICE_ACCOUNT
    )
      return;
    this.pending = true;
    if (this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.retry || 600);
    this.timer.unref();
  }
  private async flush() {
    this.running = true;
    this.pending = false;
    try {
      const rows = await portable(this.db);
      const auth = new GoogleAuth({
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
      });
      if (
        (await auth.getCredentials()).client_email !==
        process.env.GRANT_SHEETS_SERVICE_ACCOUNT
      )
        throw Error();
      const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + book;
      const meta = await auth.request<{
        sheets: { properties: { sheetId: number; title: string } }[];
      }>({
        url: url + '?fields=sheets(properties(sheetId,title))',
        timeout: 15000,
      });
      if (
        !meta.data.sheets.some(
          (s) =>
            s.properties.sheetId === sheetId &&
            s.properties.title === 'Dashboard Backup',
        )
      )
        throw Error();
      await auth.request({
        url: url + ':batchUpdate',
        method: 'POST',
        data: { requests: snapshot(rows, new Date().toISOString()) },
        timeout: 30000,
      });
      this.retry = 0;
      this.syncedAt = new Date().toISOString();
      this.log.log('Dashboard Backup updated, rows ' + rows.length);
    } catch {
      this.pending = true;
      this.retry = Math.min(300000, (this.retry || 2500) * 2);
      this.log.error(
        'Dashboard Backup refresh failed. Verify Google access and the dedicated tab.',
      );
    } finally {
      this.running = false;
      if (this.pending) this.changed();
    }
  }
}
