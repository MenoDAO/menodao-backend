import { parseDetail, assess } from './discovery';
import { shortlist } from './watch';
import { snapshot } from './backup';
const now = Date.parse('2026-12-01');
const data = {
  id: 12,
  opportunityTitle: 'Oral health for Kenya',
  synopsis: {
    synopsisDesc: '<b>Community health access</b>',
    responseDateStr: '2027-01-30-00-00-00',
    applicantEligibilityDesc: 'Foreign organizations are eligible to apply.',
  },
};
const d = parseDetail(data, '12');
test('strips markup and recognizes time-sensitive matches', () => {
  expect(d.summary).toBe('Community health access');
  expect(assess(d, now).priority).toBe(true);
});
test.each([
  { status: 'forecasted' },
  { closes: '2026-12-05' },
  { closes: '2026-10-01' },
  { closes: '' },
  { closes: '2028-01-01' },
  { title: 'Agriculture' },
  { eligibility: 'Foreign organizations are not eligible to apply.' },
  { eligibility: 'Check the notice.' },
  { eligibility: 'Foreign organizations may apply. US applicants only.' },
])('holds weak or excluded leads %j', (change) =>
  expect(assess({ ...d, ...change }, now).priority).toBe(false),
);
test('prevents duplicate or tracked opportunities', () => {
  const item = { ...d, ...assess(d, now) };
  expect(shortlist([item, item], new Set())).toHaveLength(1);
  expect(shortlist([item], new Set([item.source]))).toHaveLength(0);
});
test('sheet updates are confined to backup and formulas remain literal', () => {
  const s = JSON.stringify(snapshot([['=1+1']], 'today'));
  expect(s).toContain('"stringValue":"=1+1"');
  expect(s).not.toContain('formulaValue');
  expect(s).toContain('"sheetId":1730071684');
});
