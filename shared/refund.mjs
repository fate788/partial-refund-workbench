const orders = [
  {
    id: 'ORD-260328-01', displayNo: 'ORD-260328-01', customer: '顾客 A', paidAt: '2026-03-28T04:20:00.000Z',
    lines: [
      { id: 'L-01', name: '保温随行杯', unitCents: 7900, qty: 2 },
      { id: 'L-02', name: '手冲滤杯', unitCents: 8900, qty: 1 },
      { id: 'L-03', name: '滤纸套装', unitCents: 1900, qty: 3 },
    ],
  },
  {
    id: 'ORD-260328-02', displayNo: 'ORD-260328-02', customer: '顾客 B', paidAt: '2026-03-28T06:45:00.000Z',
    lines: [
      { id: 'L-01', name: '帆布托特包', unitCents: 6800, qty: 1 },
      { id: 'L-02', name: '随身收纳袋', unitCents: 2900, qty: 2 },
    ],
  },
  {
    id: 'ORD-260329-03', displayNo: 'ORD-260329-03', customer: '顾客 C', paidAt: '2026-03-29T02:10:00.000Z',
    lines: [
      { id: 'L-01', name: '钢笔礼盒', unitCents: 12800, qty: 1 },
      { id: 'L-02', name: '墨囊补充装', unitCents: 2400, qty: 2 },
      { id: 'L-03', name: '便携笔记本', unitCents: 3600, qty: 2 },
    ],
  },
];

const pending = new Set(['REQUESTED', 'PROCESSING']);
const final = new Set(['SUCCEEDED', 'FAILED']);
const providerStatuses = new Set(['PROCESSING', ...final]);
const token = /^[A-Za-z0-9._:-]{1,96}$/u;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const sum = (items, read) => items.reduce((total, item) => total + read(item), 0);

export class DomainError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = status;
  }
}

export function createState() {
  return { version: 1, orders: structuredClone(orders), refunds: [], events: [], receipts: [], bookEntries: [] };
}

function validToken(value, name) {
  if (typeof value !== 'string' || !token.test(value.trim())) {
    throw new DomainError('invalid_request', name + '需要使用 1 到 96 位字母、数字或 . _ : -。');
  }
  return value.trim();
}

function validTime(value) {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new DomainError('invalid_request', '时间格式有误。');
  }
  return new Date(value).toISOString();
}

function orderView(order, refunds) {
  const reserved = new Map();
  const refunded = new Map();
  for (const refund of refunds) {
    if (refund.orderId !== order.id) continue;
    const balance = pending.has(refund.status) ? reserved : refund.status === 'SUCCEEDED' ? refunded : null;
    if (!balance) continue;
    for (const { lineId, qty } of refund.items) balance.set(lineId, (balance.get(lineId) ?? 0) + qty);
  }
  const lines = order.lines.map(line => {
    const pendingQty = reserved.get(line.id) ?? 0;
    const refundedQty = refunded.get(line.id) ?? 0;
    return { ...line, pendingQty, refundedQty, availableQty: line.qty - pendingQty - refundedQty };
  });
  const paidCents = sum(lines, line => line.qty * line.unitCents);
  const pendingCents = sum(lines, line => line.pendingQty * line.unitCents);
  const refundedCents = sum(lines, line => line.refundedQty * line.unitCents);
  return { ...order, lines, paidCents, pendingCents, refundedCents, availableCents: paidCents - pendingCents - refundedCents };
}

function audit(state, entry) {
  state.events.push({ id: 'EV-' + String(state.events.length + 1).padStart(4, '0'), ...entry });
}

function requestedItems(value) {
  if (!Array.isArray(value) || !value.length || value.length > 32) {
    throw new DomainError('invalid_request', '请选择至少一件商品，最多提交 32 个商品条目。');
  }
  const quantities = new Map();
  for (const entry of value) {
    const id = validToken(entry?.lineId, '商品编号');
    if (!positiveInteger(entry.qty)) {
      throw new DomainError('invalid_request', '退款数量需要为正整数。');
    }
    const qty = (quantities.get(id) ?? 0) + entry.qty;
    if (!positiveInteger(qty)) throw new DomainError('invalid_request', '退款数量超出可处理范围。');
    quantities.set(id, qty);
  }
  return [...quantities].sort(([a], [b]) => a === b ? 0 : a < b ? -1 : 1);
}

function requestRefund(state, { orderId, items, reason, key }, at) {
  orderId = validToken(orderId, '订单编号');
  key = validToken(key, '退款请求键');
  reason = typeof reason === 'string' ? reason.trim().normalize('NFC') : '';
  if (!reason || [...reason].length > 120) throw new DomainError('invalid_request', '请填写 1 到 120 字的退款原因。');
  const requested = requestedItems(items);
  const intent = JSON.stringify([orderId, requested, reason]);
  const prior = state.refunds.find(refund => refund.key === key);
  if (prior) {
    if (prior.intent !== intent) {
      throw new DomainError('idempotency_conflict', '这个请求键已用于另一笔退款，请为新请求使用新键。', 409);
    }
    audit(state, { kind: 'REQUEST', refundId: prior.id, orderId, key, status: prior.status,
      amountCents: prior.amountCents, outcome: 'duplicate', detail: '已返回同一笔退款，未再次预留。', at });
    return { refundId: prior.id, outcome: 'duplicate' };
  }

  const order = state.orders.find(item => item.id === orderId);
  if (!order) throw new DomainError('order_not_found', '没有找到该订单。', 404);
  const needsReview = reconcile(state).rows.some(row => row.orderId === orderId && !row.matched);
  if (needsReview) {
    throw new DomainError('order_needs_review', '这笔订单存在未核对的渠道退款差异，需先确认渠道结果，再发起新的退款。', 409);
  }
  const balance = orderView(order, state.refunds);
  const refundItems = requested.map(([lineId, qty]) => {
    const line = balance.lines.find(item => item.id === lineId);
    if (!line) throw new DomainError('line_not_found', '所选商品不属于该订单。', 404);
    if (qty > line.availableQty) {
      throw new DomainError('quantity_exceeds_available', line.name + '当前最多还可退 ' + line.availableQty + ' 件。', 409);
    }
    return { lineId, name: line.name, qty, unitCents: line.unitCents, amountCents: qty * line.unitCents };
  });
  const amountCents = sum(refundItems, line => line.amountCents);
  if (amountCents > balance.availableCents) {
    throw new DomainError('amount_exceeds_available', '退款金额超过订单的剩余可退金额。', 409);
  }
  const id = 'RF-' + String(state.refunds.length + 1).padStart(4, '0');
  const status = 'REQUESTED';
  state.refunds.push({ id, orderId, items: refundItems, reason, key, intent, status, amountCents, createdAt: at, updatedAt: at });
  audit(state, { kind: 'REQUEST', refundId: id, orderId, key, status, amountCents,
    outcome: 'created', detail: '已为本笔申请预留商品数量和金额。', at });
  return { refundId: id, outcome: 'created' };
}

function decideCallback(refund, receipt) {
  if (receipt.amountCents !== refund.amountCents) {
    return ['rejected', '通知金额与退款申请不一致，未改变退款状态。'];
  }
  if (final.has(refund.status)) {
    return ['stale', receipt.status === refund.status
      ? '该退款已经结算，本次通知不会再次记账。'
      : '退款已处于终态，本次通知保留供复核。'];
  }
  if (receipt.status === refund.status) return ['stale', '退款已处于相同状态。'];
  return ['applied', {
    PROCESSING: '支付方已受理，预留额度继续保留。',
    SUCCEEDED: '已确认成功，预留转为入账退款。',
    FAILED: '已确认失败，商品数量和额度已返还。',
  }[receipt.status]];
}

function applyCallback(state, { eventId, refundId, status, amountCents }, at) {
  eventId = validToken(eventId, '通知编号');
  refundId = validToken(refundId, '退款编号');
  if (!providerStatuses.has(status)) throw new DomainError('invalid_request', '支付通知状态有误。');
  if (!Number.isSafeInteger(amountCents) || amountCents < 0 || amountCents > 100_000_000) {
    throw new DomainError('invalid_request', '通知金额需填写合法的整数分。');
  }
  const refund = state.refunds.find(item => item.id === refundId);
  if (!refund) throw new DomainError('refund_not_found', '没有找到此通知对应的退款单。', 404);

  const receipt = { eventId, refundId, status, amountCents, at };
  const prior = state.receipts.find(entry => entry.eventId === eventId);
  let outcome;
  let detail;
  if (prior) {
    const same = prior.refundId === refundId && prior.status === status && prior.amountCents === amountCents;
    outcome = same ? 'duplicate' : 'rejected';
    detail = same ? '支付方重发了同一条通知，本次无需再处理。' : '通知编号曾用于其他内容，已保留原通知。';
  } else {
    state.receipts.push(receipt);
    [outcome, detail] = decideCallback(refund, receipt);
    if (outcome === 'applied') {
      refund.status = status;
      refund.updatedAt = at;
      if (status === 'SUCCEEDED') {
        state.bookEntries.push({ refundId, orderId: refund.orderId, amountCents, eventId, at });
      }
    }
  }
  audit(state, { kind: 'CALLBACK', orderId: refund.orderId, ...receipt, outcome, detail });
  return { refundId, eventId, outcome };
}

export function execute(state, command) {
  if (!command || typeof command !== 'object') throw new DomainError('invalid_request', '操作内容有误。');
  const at = validTime(command.now);
  if (command.type === 'request') return requestRefund(state, command, at);
  if (command.type === 'callback') return applyCallback(state, command, at);
  throw new DomainError('unknown_command', '无法识别该操作。');
}

function reconcile(state) {
  const latest = new Map();
  const success = new Map();
  for (const receipt of state.receipts) {
    const previous = latest.get(receipt.refundId);
    if (!previous || !final.has(previous.status) || final.has(receipt.status)) {
      latest.set(receipt.refundId, receipt);
    }
    if (receipt.status === 'SUCCEEDED') success.set(receipt.refundId, receipt);
  }
  const books = new Map(state.bookEntries.map(entry => [entry.refundId, entry]));
  const rows = state.refunds.toReversed().map(refund => {
    const provider = success.get(refund.id);
    const latestReport = provider ?? latest.get(refund.id);
    const book = books.get(refund.id);
    const providerCents = provider?.amountCents ?? 0;
    const bookCents = book?.amountCents ?? 0;
    const differenceCents = providerCents - bookCents;
    // A successful provider report against a failed or unposted refund merits review even if it reports zero.
    const matched = differenceCents === 0 && Boolean(provider) === Boolean(book);
    return { refundId: refund.id, orderId: refund.orderId, status: refund.status, providerCents, bookCents,
      differenceCents, statusReported: latestReport?.status ?? null,
      providerEventId: latestReport?.eventId ?? null, bookEventId: book?.eventId ?? null, matched };
  });
  return { bookCents: sum(rows, row => row.bookCents), providerCents: sum(rows, row => row.providerCents),
    differenceCents: sum(rows, row => row.differenceCents),
    exceptionCount: rows.filter(row => !row.matched).length, rows };
}

export function snapshot(state) {
  return {
    orders: state.orders.map(order => orderView(order, state.refunds)),
    refunds: state.refunds.toReversed().map(({ intent, ...refund }) => ({ ...refund, items: refund.items.map(line => ({ ...line })) })),
    events: state.events.toReversed().map(event => ({ ...event })),
    reconciliation: reconcile(state),
  };
}
