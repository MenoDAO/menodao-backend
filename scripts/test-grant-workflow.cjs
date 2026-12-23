// Run after npm run build against a disposable database with the schema applied.
// This script never runs the mail worker or writes external mail storage.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { GrantService } = require('../dist/src/admin/grants/grant.service');
const {
  AdminMailService,
} = require('../dist/src/admin/mail/admin-mail.service');
const connection = new URL(process.env.GRANT_TEST_DATABASE_URL);
assert.equal(connection.hostname, 'localhost');
assert.match(
  connection.searchParams.get('host') || '',
  /^\/tmp\/papi-qa[-a-z0-9]*$/,
);
const db = new PrismaClient({ datasourceUrl: connection.href });
async function test() {
  // Exercise the one-time mailbox migration in a rolled back fixture.
  const rollback = new Error('rollback fixture');
  await assert.rejects(
    db.$transaction(async (tx) => {
      const shared = await tx.adminUser.create({
        data: {
          username: 'admin',
          role: 'SUPER_ADMIN',
          passwordHash: 'disabled-test',
        },
      });
      await tx.$executeRawUnsafe(
        require('fs').readFileSync(
          'prisma/migrations/20261223100000_grants_inbox/migration.sql',
          'utf8',
        ),
      );
      const svc = new GrantService(tx, { get: () => undefined }, {}, {});
      const rights = await svc.access(shared);
      assert.ok(rights.allowed && !rights.founder && !rights.reviewer);
      await assert.rejects(
        svc.execute(shared, { op: 'act', action: 'SEND' }, '127.0.0.1'),
        /Forbidden/,
      );
      const box = await tx.mailboxAlias.findUniqueOrThrow({
        where: { canonical: 'grants@drpapifoundation.org' },
      });
      const membership = await tx.mailboxMembership.findFirstOrThrow({
        where: { mailboxId: box.mailboxId, adminId: shared.id },
      });
      assert.ok(membership.canRead && !membership.canSend);
      await assert.rejects(
        tx.mailboxMembership.updateMany({
          where: { mailboxId: box.mailboxId },
          data: { canSend: true },
        }),
        /grants_shared_read_only/,
      );
      throw rollback;
    }),
    (e) => e === rollback,
  );
  const [founder, reviewer, editor, outsider] = await Promise.all(
    Array.from({ length: 4 }, () =>
      db.adminUser.create({
        data: {
          username: randomUUID(),
          passwordHash: 'disabled-test',
          role: 'SUPER_ADMIN',
        },
      }),
    ),
  );
  const config = {
    get: (k) =>
      k === 'GRANT_FOUNDER_ADMIN_ID'
        ? founder.id
        : k === 'GRANT_AI_ENABLED'
          ? 'true'
          : undefined,
  };
  const from = randomUUID() + '@drpapifoundation.org';
  const box = await db.mailbox.create({
    data: {
      label: 'Fixture',
      type: 'STAFF',
      active: true,
      aliases: { create: { active: true, address: from, canonical: from } },
      memberships: {
        create: { adminId: editor.id, canRead: true, canSend: true },
      },
    },
    include: { aliases: true },
  });
  const objects = new Map();
  const storage = {
    enabled: true,
    put: async (k, v) => objects.set(k, v),
    delete: async (k) => objects.delete(k),
  };
  const mail = new AdminMailService(db, storage, config);
  const ai = {
    generateCompletion: async () =>
      JSON.stringify({
        subject: 'Test',
        letter: 'Cover',
        responses: [{ answer: 'Unsupported', refs: [55], missing: '' }],
      }),
  };
  const engine = new GrantService(db, config, mail, ai);
  const exec = (actor, op, args = {}) =>
    engine.execute(actor, { op, ...args }, '127.0.0.1');
  await assert.rejects(exec(outsider, 'list'));
  const assign = (member, role) =>
    exec(founder, 'assign', { adminId: member.id, role });
  await assign(reviewer, 'REVIEWER');
  await assign(editor, 'EDITOR');
  await assert.rejects(
    exec(editor, 'assign', { adminId: outsider.id, role: 'REVIEWER' }),
  );
  const data = {
    title: randomUUID(),
    funder: 'Fixture',
    source: 'https://call.test/' + randomUUID(),
    rules: 'https://call.test/rules',
    initiative: 'MENOAI',
    applicant: 'Foundation',
    deadline: '',
    rolling: true,
    amount: 'USD 50',
    brief: 'Test',
    criteria: [{ rule: 'Eligible', result: 'PASS', basis: 'Evidence' }],
    fit: [3, 3, 3, 3, 3, 3, 3, 3],
    rationale: 'Aligned',
    evidence: [
      {
        claim: 'Approved wording',
        url: 'https://clinic.test/evidence',
        expires: '2099-01-01',
      },
    ],
    questions: [
      { prompt: 'Question', answer: 'Approved wording', limit: 2, refs: [1] },
    ],
    channel: 'EMAIL',
    portal: '',
    mailbox: box.id,
    alias: box.aliases[0].id,
    from,
    to: 'recipient@funder.test',
    subject: 'Test',
    letter: 'Cover',
    checks: true,
  };
  assert.equal((await exec(editor, 'draft', { data })).responses[0].answer, '');
  const [id] = await exec(editor, 'create', { data });
  await assert.rejects(exec(editor, 'create', { data }));
  const act = (actor, version, action) =>
    exec(actor, 'act', { id, version, action, note: 'Test decision' });
  await assert.rejects(act(editor, 1, 'SEND'));
  await act(editor, 1, 'REVIEW');
  await assert.rejects(act(editor, 2, 'APPROVE'));
  await assign(editor, 'REVIEWER');
  await assert.rejects(act(editor, 2, 'APPROVE'));
  await assign(editor, 'EDITOR');
  await act(reviewer, 2, 'APPROVE');
  await assert.rejects(
    exec(editor, 'save', {
      id,
      version: 3,
      data: { ...data, to: 'wrong@test.test' },
    }),
  );
  await assert.rejects(act(reviewer, 3, 'SEND'));
  await assign(reviewer, 'NONE');
  await assign(reviewer, 'REVIEWER');
  await assert.rejects(act(editor, 3, 'SEND'));
  assert.equal(objects.size, 0);
  await act(founder, 3, 'RETURN');
  await act(editor, 4, 'REVIEW');
  await act(reviewer, 5, 'APPROVE');
  const sends = await Promise.allSettled([
    act(editor, 6, 'SEND'),
    act(editor, 6, 'SEND'),
  ]);
  assert.equal(
    sends.filter((x) => x.status === 'fulfilled').length,
    1,
    JSON.stringify(sends),
  );
  const messages = await db.mailMessage.findMany({
    where: { mailboxId: box.id },
    include: { outbox: true },
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].outbox.length, 1);
  assert.equal(
    objects.get(messages[0].bodyKey),
    'Cover\n\nQuestion\nApproved wording',
  );
  assert.deepEqual(messages[0].recipients, [data.to]);
  await assert.rejects(act(editor, 7, 'RECEIPT'));
  await db.mailOutbox.update({
    where: { id: messages[0].outbox[0].id },
    data: { state: 'ACCEPTED' },
  });
  await act(editor, 7, 'RECEIPT');
  await act(editor, 8, 'AWARDED');
  const result = await exec(founder, 'read', { id });
  assert.equal(result.phase, 'AWARDED');
  assert.equal(result.events.length, 9);
  console.log(
    'PASS delegation, self-review, evidence, stale versions, revocation, mailbox ACL, concurrent send, receipt and outcome',
  );
}
test()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
