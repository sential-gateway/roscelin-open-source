import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, req, target } from './helpers.ts';
import { CAPS } from '../packages/adapters/src/reference-tasks/ops.ts';

test('low-risk update executes and is verified by independent read-back', async () => {
  const { broker, app } = setup();
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.equal(r.status, 'verified', r.message);
  assert.equal(app.tasks[0].fields.status, 'done');
  assert.equal(r.afterRevision, 2);
});

test('stale revision is rejected and nothing is written', async () => {
  const { broker, app } = setup();
  app.tasks[0].revision = 5; // changed in the original app
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.equal(r.errorCode, 'STALE_REVISION');
  assert.equal(app.writes, 0);
});

test('changed document instance is rejected as target mismatch', async () => {
  const { broker, app } = setup();
  app.doc = 'doc-2';
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.equal(r.errorCode, 'TARGET_MISMATCH');
  assert.equal(app.writes, 0);
});

test('unknown / invented capability is rejected', async () => {
  const { broker } = setup();
  const r = await broker.execute(req({ capabilityId: 'reference-tasks.email.send', target: target(null), args: {} }));
  assert.equal(r.errorCode, 'UNKNOWN_CAPABILITY');
});

test('invalid args (unknown field, bad enum, too long) rejected', async () => {
  const { broker, app } = setup();
  for (const args of [{ status: 'archived' }, { assignee: 'x' }, { title: 'x'.repeat(201) }]) {
    const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: args as never }));
    assert.equal(r.errorCode, 'INVALID_ARGS', JSON.stringify(args));
  }
  assert.equal(app.writes, 0);
});

test('medium-risk create requires an approval token', async () => {
  const { broker, app } = setup();
  const r = await broker.execute(req({ capabilityId: CAPS.create.id, target: target(null), args: { title: 'New' } }));
  assert.equal(r.errorCode, 'APPROVAL_REQUIRED');
  assert.equal(app.writes, 0);
});

test('model-supplied approval boolean / forged token is not accepted', async () => {
  const { broker, app } = setup();
  const r = await broker.execute({ ...req({ capabilityId: CAPS.create.id, target: target(null), args: { title: 'New' } }), approved: true, approvalToken: 'tok-forged' });
  assert.equal(r.errorCode, 'APPROVAL_INVALID');
  assert.equal(app.writes, 0);
});

test('approval is bound to exact material args; changing title invalidates it', async () => {
  const { broker, app } = setup();
  const base = req({ capabilityId: CAPS.create.id, target: target(null), args: { title: 'Buy paper', priority: 'low' } });
  const a = await broker.issueApproval(base);
  assert.ok(a.ok && a.token);
  const tampered = { ...base, actionId: base.actionId + 'x', args: { title: 'Buy paper NOW', priority: 'low' }, approvalToken: a.token! };
  const r1 = await broker.execute(tampered);
  assert.equal(r1.errorCode, 'APPROVAL_INVALID');
  const r2 = await broker.execute({ ...base, approvalToken: a.token! });
  assert.equal(r2.status, 'verified', r2.message);
  assert.equal(app.writes, 1);
});

test('approval tokens are single-use', async () => {
  const { broker } = setup();
  const base = req({ capabilityId: CAPS.create.id, target: target(null), args: { title: 'One' } });
  const a = await broker.issueApproval(base);
  await broker.execute({ ...base, approvalToken: a.token! });
  const again = await broker.execute({ ...base, actionId: base.actionId + 'b', expectedRevision: 2, approvalToken: a.token! });
  assert.equal(again.errorCode, 'APPROVAL_INVALID');
});

test('expired approval is rejected', async () => {
  const { broker } = setup();
  // The request itself is still open (100 s); only the approval (60 s) has run out.
  const base = req({ capabilityId: CAPS.create.id, target: target(null), args: { title: 'Late' }, expiresAt: Date.now() + 100_000 });
  const a = await broker.issueApproval(base);
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    const r = await broker.execute({ ...base, expiresAt: Date.now() + 1000, approvalToken: a.token! });
    assert.equal(r.errorCode, 'APPROVAL_EXPIRED');
  } finally {
    Date.now = realNow;
  }
});

test('duplicate actionId is never executed twice', async () => {
  const { broker, app } = setup();
  const r = req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } });
  await broker.execute(r);
  const again = await broker.execute(r);
  assert.equal(again.errorCode, 'DUPLICATE_ACTION');
  assert.equal(app.writes, 1);
});

test('dispatch that claims success but changes nothing is NOT verified', async () => {
  const { broker, app } = setup();
  app.mode = 'drop';
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.equal(r.status, 'unknown');
  assert.equal(r.errorCode, 'POSTCONDITION_NOT_OBSERVED');
});

test('timeout yields UNKNOWN, locks target, and is not retried', async () => {
  const { broker, app } = setup();
  app.mode = 'hang';
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.equal(r.status, 'unknown');
  app.mode = 'ok';
  const next = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'doing' } }));
  assert.equal(next.errorCode, 'TARGET_LOCKED');
  assert.equal(app.writes, 0);
});

test('worker restart: executing/unknown entries reconcile without re-dispatch', async () => {
  const { broker, app, restart } = setup();
  app.mode = 'apply-then-crash'; // write lands, but we never hear back or read back
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.equal(r.status, 'unknown');
  const writesBefore = app.writes;
  app.mode = 'ok';
  const fresh = restart(); // new Broker instance, same persisted journal
  const changed = await fresh.reconcile();
  assert.equal(changed.length, 1);
  assert.equal(changed[0].status, 'verified');
  assert.equal(app.writes, writesBefore, 'reconcile must not re-dispatch');
});

test('reconcile marks still-missing change as unknown; dismiss frees the lock', async () => {
  const { broker, app } = setup();
  app.mode = 'hang';
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  app.mode = 'ok';
  const changed = await broker.reconcile();
  assert.equal(changed[0].status, 'unknown');
  assert.ok(await broker.dismiss(r.actionId));
  const next = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'doing' } }));
  assert.equal(next.status, 'verified');
});

test('paused app: stop takes effect immediately at the broker boundary', async () => {
  const { broker, app, setPaused } = setup();
  setPaused(true);
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.equal(r.errorCode, 'APP_PAUSED');
  assert.equal(app.writes, 0);
});

test('revoked host permission blocks execution', async () => {
  const { broker, app } = setup({ permitted: false });
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.equal(r.errorCode, 'PERMISSION_MISSING');
  assert.equal(app.writes, 0);
});

test('expired request rejected', async () => {
  const { broker } = setup();
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' }, expiresAt: Date.now() - 1 }));
  assert.equal(r.errorCode, 'REQUEST_EXPIRED');
});

test('malformed request shapes rejected', async () => {
  const { broker } = setup();
  for (const bad of [null, 'x', { actionId: '!!' }, { actionId: 'abcdefgh', capabilityId: 1 }]) {
    const r = await broker.execute(bad);
    assert.equal(r.status, 'failed');
  }
});

test('create verifies the specific new object, not just any change', async () => {
  const { broker, app } = setup();
  const base = req({ capabilityId: CAPS.create.id, target: target(null), args: { title: 'Draft outline' } }); // same title exists
  const a = await broker.issueApproval(base);
  const r = await broker.execute({ ...base, approvalToken: a.token! });
  assert.equal(r.status, 'verified', r.message);
  assert.equal(app.tasks.filter((t) => t.fields.title === 'Draft outline').length, 2);
});

test('preview shows exact diff and approval requirement', async () => {
  const { broker } = setup();
  const p = await broker.preview(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.ok(p.ok);
  assert.equal(p.requiresApproval, false);
  assert.deepEqual(p.lines, ['status: "todo" → "done"']);
  const p2 = await broker.preview(req({ capabilityId: CAPS.create.id, target: target(null), args: { title: 'X' } }));
  assert.equal(p2.requiresApproval, true);
});

test('late read-back that observes the write marks it verified (timeout is not failure)', async () => {
  const { broker, app } = setup();
  app.mode = 'apply-then-hang';
  const r = await broker.execute(req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }));
  assert.equal(r.status, 'verified');
  assert.equal(app.writes, 1);
});

// ---- review time (WCAG 2.2.1): the broker owns the deadline; "More time" is checked and capped there ----
async function at<T>(offsetMs: number, run: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base + offsetMs;
  try { return await run(); } finally { Date.now = realNow; }
}

test('the panel cannot move a request deadline: the broker keeps the one it first saw', async () => {
  const { broker, app } = setup();
  const r = req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } }); // 60 s
  assert.ok((await broker.preview(r)).ok);
  const late = await at(61_000, () => broker.execute({ ...r, expiresAt: Date.now() + 60_000 }));
  assert.equal(late.errorCode, 'REQUEST_EXPIRED');
  assert.equal(app.writes, 0);
});

test('a request is never open longer than one review period, whatever expiresAt says', async () => {
  const { broker, app } = setup();
  const r = req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' }, expiresAt: Date.now() + 3_600_000 });
  assert.ok((await broker.preview(r)).ok);
  const late = await at(121_000, () => broker.execute(r));
  assert.equal(late.errorCode, 'REQUEST_EXPIRED');
  assert.equal(app.writes, 0);
});

test('More time: re-checks the request, adds one review period, and the change still applies', async () => {
  const { broker, app } = setup();
  const r = req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' }, expiresAt: Date.now() + 120_000 });
  assert.ok((await broker.preview(r)).ok);
  const x = await at(100_000, () => broker.extend(r));
  assert.ok(x.ok, x.message);
  assert.equal(x.extensionsLeft, 9);
  const done = await at(200_000, () => broker.execute({ ...r, expiresAt: x.expiresAt! }));
  assert.equal(done.status, 'verified', done.message);
  assert.equal(app.writes, 1);
});

test('More time is refused once the request expired, or when the item changed underneath', async () => {
  const { broker, app } = setup();
  const r = req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } });
  assert.ok((await broker.preview(r)).ok);
  const tooLate = await at(61_000, () => broker.extend(r));
  assert.equal(tooLate.ok, false);
  assert.equal(tooLate.errorCode, 'REQUEST_EXPIRED');
  const r2 = req({ capabilityId: CAPS.update.id, target: target('t2'), args: { status: 'done' } });
  assert.ok((await broker.preview(r2)).ok);
  app.tasks[1].revision = 9;
  const stale = await broker.extend(r2);
  assert.equal(stale.ok, false);
  assert.equal(stale.errorCode, 'STALE_REVISION');
});

test('More time is capped at ten; after that the person reviews again (a fresh request)', async () => {
  const { broker } = setup();
  const r = req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } });
  assert.ok((await broker.preview(r)).ok);
  let cur = { ...r };
  for (let i = 0; i < 10; i++) {
    const x = await broker.extend(cur);
    assert.ok(x.ok, `extension ${i + 1}: ${x.message}`);
    cur = { ...cur, expiresAt: x.expiresAt! };
  }
  const eleventh = await broker.extend(cur);
  assert.equal(eleventh.ok, false);
  assert.equal(eleventh.extensionsLeft, 0);
  const fresh = req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' } });
  assert.ok((await broker.extend(fresh)).ok, 'a fresh request gets its own review time');
});

test('the review period comes from the requestTtlMs port', async () => {
  const { app, kv } = setup();
  const { Broker } = await import('../packages/broker/src/broker.ts');
  const { makeAdapter } = await import('../packages/adapters/src/reference-tasks/ops.ts');
  const broker = new Broker({ kv, adapters: [makeAdapter({ readState: async () => app.state(), execute: (q) => app.execute(q) })], hasPermission: async () => true, isPaused: async () => false, now: () => Date.now(), randomId: () => crypto.randomUUID(), requestTtlMs: () => 5_000 });
  const r = req({ capabilityId: CAPS.update.id, target: target('t1'), args: { status: 'done' }, expiresAt: Date.now() + 120_000 });
  assert.ok((await broker.preview(r)).ok);
  const x = await at(4_000, () => broker.extend(r));
  assert.ok(x.ok);
  assert.ok(Math.abs(x.expiresAt! - (Date.now() + 9_000)) < 500, `${x.expiresAt! - Date.now()}`);
  assert.equal((await at(15_000, () => broker.execute({ ...r, expiresAt: x.expiresAt! }))).errorCode, 'REQUEST_EXPIRED');
});
