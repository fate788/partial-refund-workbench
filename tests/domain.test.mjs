import test from 'node:test';
import assert from 'node:assert/strict';
import { createState, execute, snapshot, DomainError } from '../shared/refund.mjs';

const orderId = 'ORD-260328-01';
const now = '2026-03-28T11:00:00.000Z';
const request = (key, items, order = orderId, reason = '退回部分商品') => ({
  type: 'request', now, orderId: order, items, reason, key,
});
const units = (qty, lineId = 'L-01') => ({ lineId, qty });
const notice = (refundId, eventId, status, amountCents = 7900) => ({
  type: 'callback', now, refundId, eventId, status, amountCents,
});
const rejectsCode = (fn, code, status) => assert.throws(fn, error => (
  error instanceof DomainError && error.code === code && error.status === status
));
const money = order => [order.paidCents, order.pendingCents, order.refundedCents, order.availableCents];
const totals = view => [view.reconciliation.providerCents, view.reconciliation.bookCents, view.reconciliation.differenceCents, view.reconciliation.exceptionCount];

test('partially refund a selected paid line, reserving it and posting once on success', () => {
  const state = createState();
  assert.deepEqual(money(snapshot(state).orders[0]), [30400, 0, 0, 30400]);

  const { refundId } = execute(state, request('req-1', [units(1)]));
  assert.deepEqual(money(snapshot(state).orders[0]), [30400, 7900, 0, 22500]);
  assert.equal(snapshot(state).orders[0].lines[0].availableQty, 1);
  assert.equal(snapshot(state).refunds[0].items[0].amountCents, 7900);

  const processing = notice(refundId, 'provider-1', 'PROCESSING');
  assert.equal(execute(state, processing).outcome, 'applied');
  assert.deepEqual(money(snapshot(state).orders[0]), [30400, 7900, 0, 22500]);

  const success = notice(refundId, 'provider-2', 'SUCCEEDED');
  assert.equal(execute(state, success).outcome, 'applied');
  assert.deepEqual(money(snapshot(state).orders[0]), [30400, 0, 7900, 22500]);
  assert.equal(execute(state, success).outcome, 'duplicate');
  assert.equal(execute(state, notice(refundId, 'provider-3', 'SUCCEEDED')).outcome, 'stale');
  assert.equal(execute(state, notice(refundId, 'provider-4', 'PROCESSING')).outcome, 'stale');
  assert.equal(execute(state, notice(refundId, 'provider-5', 'FAILED')).outcome, 'stale');

  const view = snapshot(state);
  assert.equal(view.refunds[0].status, 'SUCCEEDED');
  assert.deepEqual(money(view.orders[0]), [30400, 0, 7900, 22500]);
  assert.deepEqual(totals(view), [7900, 7900, 0, 0]);
  assert.equal(view.reconciliation.rows[0].bookEventId, 'provider-2');
  assert.equal(view.reconciliation.rows[0].providerEventId, 'provider-3');
  assert.equal(state.bookEntries.length, 1);
  assert.equal(view.events.length, 7);
});

test('normalized request copies reuse original result and conflicting keys cannot change it', () => {
  const state = createState();
  const first = execute(state, request('req-1', [units(1, 'L-03'), units(1), units(1, 'L-03')]));
  const replay = execute(state, request(' req-1 ', [units(2, 'L-03'), units(1)], orderId, ' 退回部分商品 '));
  assert.deepEqual(replay, { refundId: first.refundId, outcome: 'duplicate' });
  const view = snapshot(state);
  assert.equal(view.refunds.length, 1);
  assert.equal(view.refunds[0].amountCents, 11700);

  const baseline = JSON.stringify(state);
  rejectsCode(() => execute(state, request('req-1', [units(2)])), 'idempotency_conflict', 409);
  rejectsCode(() => execute(state, request('req-1', [units(1)], 'ORD-260328-02')), 'idempotency_conflict', 409);
  assert.equal(JSON.stringify(state), baseline);
});

test('pending reservations reject excess quantity and failure releases exactly one reservation', () => {
  const state = createState();
  const { refundId } = execute(state, request('req-1', [units(2)]));
  const baseline = JSON.stringify(state);
  rejectsCode(() => execute(state, request('req-2', [units(1)])), 'quantity_exceeds_available', 409);
  assert.equal(JSON.stringify(state), baseline);
  assert.equal(execute(state, notice(refundId, 'fail', 'FAILED', 15800)).outcome, 'applied');
  assert.deepEqual(money(snapshot(state).orders[0]), [30400, 0, 0, 30400]);
  const second = execute(state, request('req-2', [units(2)]));
  assert.notEqual(second.refundId, refundId);
  assert.deepEqual(money(snapshot(state).orders[0]), [30400, 15800, 0, 14600]);
  assert.equal(execute(state, notice(refundId, 'late-success', 'SUCCEEDED', 15800)).outcome, 'stale');
  assert.deepEqual(money(snapshot(state).orders[0]), [30400, 15800, 0, 14600]);
  assert.deepEqual(totals(snapshot(state)), [15800, 0, 15800, 1]);
  assert.equal(state.bookEntries.length, 0);
});

test('wrong provider amounts and event-ID reuse stay auditable and can be reconciled', () => {
  const state = createState();
  const { refundId } = execute(state, request('req-1', [units(1)]));
  const wrong = notice(refundId, 'evt-1', 'SUCCEEDED', 7999);
  assert.equal(execute(state, wrong).outcome, 'rejected');
  assert.equal(execute(state, wrong).outcome, 'duplicate');
  assert.deepEqual(money(snapshot(state).orders[0]), [30400, 7900, 0, 22500]);
  assert.deepEqual(totals(snapshot(state)), [7999, 0, 7999, 1]);
  assert.equal(execute(state, notice(refundId, 'evt-1', 'SUCCEEDED')).outcome, 'rejected');
  assert.equal(snapshot(state).reconciliation.rows[0].providerCents, 7999);

  assert.equal(execute(state, notice(refundId, 'evt-2', 'SUCCEEDED')).outcome, 'applied');
  assert.deepEqual(totals(snapshot(state)), [7900, 7900, 0, 0]);

  assert.equal(execute(state, notice(refundId, 'evt-3', 'SUCCEEDED', 8200)).outcome, 'rejected');
  assert.deepEqual(totals(snapshot(state)), [8200, 7900, 300, 1]);
  assert.equal(execute(state, notice(refundId, 'evt-4', 'SUCCEEDED')).outcome, 'stale');
  assert.deepEqual(totals(snapshot(state)), [7900, 7900, 0, 0]);
  assert.equal(state.bookEntries.length, 1);
  assert.deepEqual(snapshot(state).events.map(item => item.outcome), [
    'stale', 'rejected', 'applied', 'rejected', 'duplicate', 'rejected', 'created',
  ]);
});

test('unresolved channel discrepancies block new requests on that order only', () => {
  const state = createState();
  const first = request('first', [units(1)]);
  const { refundId } = execute(state, first);
  execute(state, notice(refundId, 'wrong', 'SUCCEEDED', 7999));
  const before = JSON.stringify(state);
  rejectsCode(() => execute(state, request('other-item', [units(1, 'L-03')])), 'order_needs_review', 409);
  assert.equal(JSON.stringify(state), before);
  assert.deepEqual(execute(state, first), { refundId, outcome: 'duplicate' });
  assert.equal(execute(state, request('elsewhere', [units(1)], 'ORD-260328-02')).outcome, 'created');
  execute(state, notice(refundId, 'correct', 'SUCCEEDED'));
  assert.equal(execute(state, request('other-item', [units(1, 'L-03')])).outcome, 'created');

  const failed = execute(state, request('last-try', [units(1)]));
  execute(state, notice(failed.refundId, 'failed', 'FAILED'));
  execute(state, notice(failed.refundId, 'late-success', 'SUCCEEDED'));
  rejectsCode(() => execute(state, request('next', [units(1)])), 'order_needs_review', 409);
});

test('validates quantities and does not mutate on invalid requests or leak internal state', () => {
  const state = createState();
  const before = JSON.stringify(state);
  rejectsCode(() => execute(state, request('bad', [units(1.2)])), 'invalid_request', 400);
  rejectsCode(() => execute(state, request('bad', [units(-1)])), 'invalid_request', 400);
  rejectsCode(() => execute(state, request('bad', [units('1')])), 'invalid_request', 400);
  rejectsCode(() => execute(state, request('bad', [units(1, '__proto__')])), 'line_not_found', 404);
  rejectsCode(() => execute(state, request('bad', [units(1)], 'other-order')), 'order_not_found', 404);
  rejectsCode(() => execute(state, notice('RF-0000', 'missing', 'SUCCEEDED')), 'refund_not_found', 404);
  assert.equal(JSON.stringify(state), before);

  execute(state, request('req-1', [units(1)]));
  const view = snapshot(state);
  view.orders[0].lines[0].qty = 77;
  view.refunds[0].items[0].qty = 99;
  view.events[0].detail = '';
  assert.equal(snapshot(state).orders[0].lines[0].qty, 2);
  assert.equal(snapshot(state).refunds[0].items[0].qty, 1);
  assert.notEqual(snapshot(state).events[0].detail, '');
  assert.equal(snapshot(state).refunds[0].intent, undefined);
  assert.deepEqual(snapshot(JSON.parse(JSON.stringify(state))), snapshot(state));
});
