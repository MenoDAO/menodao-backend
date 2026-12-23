import {
  inspect,
  transition,
  score,
  gaps,
  identity,
  type Dossier,
} from './policy';
function sample() {
  const now = new Date().toISOString(),
    url = 'https://funder.test/call';
  const record = {
    opportunity_id: 'DPF-OPP-LIVE-DEMO-001',
    title: 'Test opportunity',
    funder: 'Demo funder',
    call_cycle: 'Cycle 1',
    type: 'GRANT',
    recommended_applicant: 'FOUNDATION',
    initiative: 'FOUNDATION',
    official_url: url,
    rules_url: url + '/rules',
    application_url: url + '/apply',
    call_status: 'OPEN',
    deadline_type: 'ROLLING',
    deadline_utc: '',
    verified_at: now,
    official_source_inspected: true,
    open_status_evidence: 'Open · Rolling',
    deadline_evidence: 'Rolling',
    award_min: null,
    award_max: 100,
    currency: 'USD',
    estimated_effort_hours: null,
    is_synthetic: false,
    stage: 'DISCOVERED',
    notes: 'Local regression only',
    next_action: 'Review',
    eligibility_criteria: [
      {
        rule_id: 'LEGAL',
        criterion: 'Legal status',
        mandatory: 'YES',
        result: 'UNKNOWN',
        source_url: null,
        source_excerpt: '',
        applicant_evidence: '',
      },
    ],
    fit_assessment: null,
  };
  const evidence = ['CALL', 'RULES', 'PORTAL'].map((k, i) => ({
    evidence_id: k,
    kind: 'OFFICIAL_' + k,
    url: [url, record.rules_url, record.application_url][i],
    captured_at: now,
    excerpt: 'Open · Rolling',
    sha256: null,
  }));
  return {
    schema_version: 'StageC2-ResearchPackage-v1.0.0',
    package_id: 'C2A-TEST-001',
    generated_at: now,
    researcher_identity: 'Test only',
    execution_mode: 'SUPERVISED_RESEARCH',
    opportunities: [
      {
        record,
        official_call_id: null,
        evidence,
        criterion_evidence: { LEGAL: [] as string[] },
        conflicts: [] as string[],
      },
    ],
  };
}
describe('Supervised research adapter', () => {
  it('admits a complete lead with no automatic eligibility', () =>
    expect(inspect(sample())[0].hold).toBeNull());
  it('rejects synthetic flags', () => {
    const p = sample();
    p.opportunities[0].record.is_synthetic = true;
    expect(() => inspect(p)).toThrow();
  });
  it('holds missing portal proof', () => {
    const p = sample();
    p.opportunities[0].evidence.pop();
    expect(inspect(p)[0].hold).toBeTruthy();
  });
  it('rejects stale packages', () => {
    const p = sample();
    p.generated_at = '2001-01-01T00:00:00Z';
    expect(() => inspect(p)).toThrow();
  });
  it('holds broken criterion links', () => {
    const p = sample();
    p.opportunities[0].criterion_evidence.LEGAL = ['NOWHERE'];
    expect(inspect(p)[0].hold).toBeTruthy();
  });
  it('holds conflicts', () => {
    const p = sample();
    p.opportunities[0].conflicts.push('closed notice');
    expect(inspect(p)[0].hold).toBeTruthy();
  });
  it('holds repeated leads', () => {
    const p = sample();
    p.opportunities.push(p.opportunities[0]);
    expect(inspect(p)[1].hold).toBeTruthy();
  });
});
describe('Release controls', () => {
  const d = {
    fit: [20, 15, 15, 15, 10, 10, 10, 5],
    title: 'Demo',
    funder: 'Test',
    source: 'https://funder.test/call?utm_source=mail#application',
    applicant: 'Foundation',
    rules: 'https://funder.test',
    brief: 'Call',
    rolling: true,
    criteria: [{ result: 'PASS', basis: 'Rules' }],
    evidence: [{ expires: '2099-01-01' }],
    questions: [
      { prompt: 'Project?', answer: 'Outreach', refs: [1], limit: 1 },
    ],
    rationale: 'Clinical alignment',
    checks: true,
    channel: 'PORTAL',
    portal: 'https://funder.test/apply',
  } as Dossier;
  it('canonicalizes tracked URLs', () =>
    expect(identity(d).source).toEqual('https://funder.test/call'));
  it('never treats fit as eligibility', () => {
    expect(score(d)).toBe(100);
    expect(gaps({ ...d, criteria: [] })).not.toEqual([]);
  });
  it('blocks excess words and expired claims', () =>
    expect(
      gaps({
        ...d,
        questions: [{ ...d.questions[0], answer: 'Two words' }],
        evidence: [{ ...d.evidence[0], expires: '2001-01-01' }],
      }),
    ).toHaveLength(2));
  it('blocks unapproved send and portal mail', () => {
    for (const phase of ['DRAFT', 'REVIEW', 'APPROVED'])
      expect(() => transition(phase, 'SEND', true, '', d)).toThrow();
  });
  it('requires a reviewer and a decision note', () => {
    expect(() => transition('REVIEW', 'APPROVE', false, 'yes', d)).toThrow();
    expect(() => transition('REVIEW', 'APPROVE', true, '', d)).toThrow();
  });
  it('requires receipt before award', () => {
    expect(() => transition('APPROVED', 'AWARDED', true, 'won', d)).toThrow();
    expect(transition('APPROVED', 'RECEIPT', false, 'receipt', d)).toBe(
      'SUBMITTED',
    );
  });
});
