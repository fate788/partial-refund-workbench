import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRefundServer } from '../server/index.mjs';

async function start(dbPath) {
  const { server, close } = createRefundServer({ dbPath });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { base: 'http://127.0.0.1:' + server.address().port, close };
}

async function exchange(base, path, { cookie, command, headers = {} } = {}) {
  const init = { headers: { ...headers } };
  if (cookie) init.headers.Cookie = cookie;
  if (command !== undefined) {
    init.method = 'POST';
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(command);
  }
  const response = await fetch(base + path, init);
  return { response, status: response.status, body: await response.json() };
}

async function newSession(base) {
  const { response, status, body } = await exchange(base, '/api/session', { command: {} });
  assert.equal(status, 201);
  const header = response.headers.get('set-cookie');
  assert.match(header, /; HttpOnly; SameSite=Strict;/);
  return { cookie: header.split(';', 1)[0], order: body.state.orders[0] };
}

function refund(order, key, qty, reason = '客服测试') {
  return { type: 'request', orderId: order.id, key, reason, items: [{ lineId: order.lines[0].id, qty }] };
}

function balance(state, order) {
  const { paidCents, refundedCents, pendingCents, availableCents } = state.orders.find(item => item.id === order.id);
  assert.equal(paidCents, refundedCents + pendingCents + availableCents);
  return [refundedCents, pendingCents, availableCents];
}

test('HTTP refund reservation serializes requests and restart preserves idempotency', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'partial-refund-'));
  let running;
  try {
    const dbPath = join(directory, 'payments.sqlite');
    running = await start(dbPath);
    const health = await exchange(running.base, '/healthz');
    assert.deepEqual(health.body, { ok: true, service: 'partial-refund-workbench' });
    assert.equal((await exchange(running.base, '/api/state')).status, 401);
    const { cookie, order } = await newSession(running.base);
    const withOtherCookie = await exchange(running.base, '/api/state', { cookie: 'workspace=demo; ' + cookie });
    assert.equal(withOtherCookie.status, 200);
    const other = await newSession(running.base);
    const unit = order.lines[0].unitCents;

    const attempts = [refund(order, 'request-a', 2), refund(order, 'request-b', 2)];
    const pair = await Promise.all(attempts.map(command => exchange(running.base, '/api/commands', { cookie, command })));
    assert.deepEqual(pair.map(entry => entry.status).sort(), [201, 409]);
    const winning = pair.findIndex(entry => entry.status === 201);
    const refundId = pair[winning].body.result.refundId;
    assert.equal(pair[1 - winning].body.error.code, 'quantity_exceeds_available');
    assert.deepEqual(balance(pair[winning].body.state, order), [0, unit * 2, order.paidCents - unit * 2]);
    const isolated = await exchange(running.base, '/api/state', other);
    assert.equal(isolated.body.state.refunds.length, 0);
    assert.deepEqual(balance(isolated.body.state, order), [0, 0, order.paidCents]);

    await running.close();
    running = await start(dbPath);
    const repeated = await exchange(running.base, '/api/commands', { cookie, command: attempts[winning] });
    assert.equal(repeated.status, 200);
    assert.deepEqual(repeated.body.result, { refundId, outcome: 'duplicate' });
    assert.equal(repeated.body.state.refunds.length, 1);
    assert.deepEqual(balance(repeated.body.state, order), [0, unit * 2, order.paidCents - unit * 2]);
    const conflicting = await exchange(running.base, '/api/commands', {
      cookie, command: { ...attempts[winning], reason: '更改请求意图' },
    });
    assert.equal(conflicting.status, 409);
    assert.equal(conflicting.body.error.code, 'idempotency_conflict');

    const success = { type: 'callback', eventId: 'gateway-one', refundId, status: 'SUCCEEDED', amountCents: unit * 2 };
    const notify = command => exchange(running.base, '/api/simulator/callback', { cookie, command });
    const applied = await notify(success);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.result.outcome, 'applied');
    const delayed = await notify({ ...success, eventId: 'gateway-delayed', status: 'PROCESSING' });
    assert.equal(delayed.body.result.outcome, 'stale');
    assert.deepEqual(balance(delayed.body.state, order), [unit * 2, 0, order.paidCents - unit * 2]);

    await running.close();
    running = await start(dbPath);
    const replay = await notify(success);
    assert.equal(replay.body.result.outcome, 'duplicate');
    assert.deepEqual(balance(replay.body.state, order), [unit * 2, 0, order.paidCents - unit * 2]);
    assert.equal(replay.body.state.reconciliation.bookCents, unit * 2);
    assert.equal(replay.body.state.reconciliation.providerCents, unit * 2);
    assert.equal(replay.body.state.reconciliation.differenceCents, 0);
    assert.equal(replay.body.state.reconciliation.exceptionCount, 0);
  } finally {
    await running?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('simulator signs delivery, failure releases reservation, and mismatch is visible', async () => {
  const running = await start(':memory:');
  try {
    const { cookie, order } = await newSession(running.base);
    const requested = await exchange(running.base, '/api/commands', { cookie, command: refund(order, 'fail-request', 1) });
    const { refundId } = requested.body.result;
    const unit = order.lines[0].unitCents;
    const notify = command => exchange(running.base, '/api/simulator/callback', { cookie, command });
    const event = { type: 'callback', eventId: 'gateway-fails', refundId, status: 'FAILED', amountCents: unit };

    const unsigned = await exchange(running.base, '/api/provider/refund-notifications', { cookie, command: event });
    assert.equal(unsigned.status, 401);
    assert.equal(unsigned.body.error.code, 'invalid_provider_signature');
    const direct = await exchange(running.base, '/api/commands', { cookie, command: event });
    assert.equal(direct.status, 400);
    const cross = await exchange(running.base, '/api/session/reset', {
      cookie, command: {}, headers: { Origin: 'https://outside.example' },
    });
    assert.equal(cross.status, 403);
    const intact = await exchange(running.base, '/api/state', { cookie });
    assert.equal(intact.body.state.refunds[0].status, 'REQUESTED');
    assert.deepEqual(balance(intact.body.state, order), [0, unit, order.paidCents - unit]);

    const failed = await notify(event);
    assert.equal(failed.body.result.outcome, 'applied');
    assert.equal(failed.body.state.refunds[0].status, 'FAILED');
    assert.deepEqual(balance(failed.body.state, order), [0, 0, order.paidCents]);

    const retry = await exchange(running.base, '/api/commands', { cookie, command: refund(order, 'retry-request', 1) });
    const mismatch = await notify({
      type: 'callback', eventId: 'abnormal-amount', refundId: retry.body.result.refundId,
      status: 'SUCCEEDED', amountCents: unit + 100,
    });
    assert.equal(mismatch.body.result.outcome, 'rejected');
    assert.deepEqual(balance(mismatch.body.state, order), [0, unit, order.paidCents - unit]);
    assert.equal(mismatch.body.state.reconciliation.exceptionCount, 1);
    assert.equal(mismatch.body.state.reconciliation.differenceCents, unit + 100);

    const reset = await exchange(running.base, '/api/session/reset', { cookie, command: {} });
    assert.deepEqual(balance(reset.body.state, order), [0, 0, order.paidCents]);
    assert.equal(reset.body.state.refunds.length, 0);
    const reopened = await exchange(running.base, '/api/session', { cookie, command: {} });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.response.headers.get('set-cookie'), null);
  } finally {
    await running.close();
  }
});
