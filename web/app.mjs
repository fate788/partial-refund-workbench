import { createState, execute, snapshot } from '../shared/refund.mjs';

const $ = id => document.getElementById(id);
const preview = document.querySelector('meta[name="refund-mode"]')?.content === 'preview';
const previewKey = 'partial-refund-preview-v1';
const amountFormat = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'CNY',
  currencyDisplay: 'narrowSymbol',
  minimumFractionDigits: 2,
});
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hour12: false, timeZone: 'Asia/Shanghai',
});
const statusLabels = {
  REQUESTED: '已申请',
  PROCESSING: '处理中',
  SUCCEEDED: '已退款',
  FAILED: '退款失败',
};
const outcomeLabels = {
  created: '新申请',
  applied: '已处理',
  duplicate: '重复已识别',
  stale: '过时已保留',
  rejected: '待人工核查',
};
const eventLabels = { REQUEST: '退款申请', CALLBACK: '支付通知' };
const staleOrderCodes = new Set([
  'quantity_exceeds_available', 'amount_exceeds_available', 'idempotency_conflict', 'order_needs_review',
]);

let state = null;
let selectedOrderId = '';
let selectedRefundId = '';
let currentDraftOrderId = '';
let reconciling = false;
let busy = false;
let lastAttempt = null;
let localState = preview ? readPreview() : null;

function node(tagName, className, value) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}

function set(id, value) {
  const target = $(id);
  if (target) target.textContent = value;
}

function notice(message = '', kind = 'info') {
  const region = $('notice');
  region.hidden = message === '';
  region.dataset.kind = kind;
  region.textContent = message;
}

function token(prefix) {
  const id = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2);
  return prefix + '-' + id;
}

function money(cents) {
  return amountFormat.format(cents / 100);
}

function date(value) {
  return dateFormat.format(new Date(value));
}

function badge(status) {
  const label = node('span', 'refund-status', statusLabels[status] ?? '—');
  if (status) label.dataset.status = status;
  return label;
}

function readPreview() {
  try {
    const existing = JSON.parse(sessionStorage.getItem(previewKey) ?? 'null');
    if (existing?.version === 1 && Array.isArray(existing.orders) && Array.isArray(existing.bookEntries)) return existing;
  } catch {
    // The browser can run the preview in memory when isolated storage is unavailable.
  }
  return createState();
}

function commitPreview(data) {
  localState = data;
  try {
    sessionStorage.setItem(previewKey, JSON.stringify(data));
  } catch {
    // A private browsing policy may prevent keeping the practice after refresh.
  }
}

async function api(path, payload) {
  const init = { cache: 'no-store', signal: AbortSignal.timeout(12_000) };
  if (payload !== undefined) {
    init.method = 'POST';
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(payload);
  }
  const response = await fetch(path, init);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error('服务暂时未返回可读取结果，可再试一次。');
  }
  if (!response.ok) {
    const error = new Error(data.error?.message ?? '服务暂时未接受操作。');
    error.code = data.error?.code;
    throw error;
  }
  return data;
}

async function session() {
  return preview ? { state: snapshot(localState) } : api('/api/session', {});
}

async function dispatch(command) {
  if (!preview) {
    return api(command.type === 'callback' ? '/api/simulator/callback' : '/api/commands', command);
  }
  const draft = structuredClone(localState);
  const result = execute(draft, command);
  const state = snapshot(draft);
  commitPreview(draft);
  return { result, state };
}

function currentOrder() {
  return state?.orders.find(order => order.id === selectedOrderId) ?? null;
}

function currentRefund() {
  return state?.refunds.find(refund => refund.id === selectedRefundId && refund.orderId === selectedOrderId) ?? null;
}

function orderRefunds() {
  return state?.refunds.filter(refund => refund.orderId === selectedOrderId) ?? [];
}

function currentDraftItems() {
  return Array.from($('order-lines').querySelectorAll('[data-line-id]'), input => ({
    lineId: input.dataset.lineId,
    qty: Number(input.value),
  })).filter(item => item.qty !== 0);
}

function draftPrice() {
  if (!currentOrder()) return;
  const prices = new Map(currentOrder().lines.map(line => [line.id, line.unitCents]));
  let total = 0;
  for (const item of currentDraftItems()) {
    total += item.qty * prices.get(item.lineId);
  }
  set('requested-total', Number.isSafeInteger(total) && total >= 0 ? money(total) : '—');
}

function orderOptionText(order) {
  return order.displayNo + ' · ' + order.customer;
}

function picker(open, restoreFocus = false, focusFirst = false) {
  const toggle = $('order-picker-toggle');
  const menu = $('order-picker-options');
  if (!toggle || !menu) return;
  toggle.setAttribute('aria-expanded', String(open));
  menu.hidden = !open;
  if (restoreFocus) toggle.focus();
  if (open && focusFirst) (menu.querySelector('[aria-current="true"]') ?? menu.firstElementChild)?.focus();
}

function renderOrders() {
  const select = $('order-select');
  if (!select.options.length || select.options[0].value !== state.orders[0].id) {
    select.replaceChildren(...state.orders.map(order => {
      const option = node('option', '', orderOptionText(order));
      option.value = order.id;
      return option;
    }));
  }
  select.value = selectedOrderId;
  const toggle = $('order-picker-toggle');
  const menu = $('order-picker-options');
  if (!toggle || !menu) return;
  select.hidden = true;
  toggle.hidden = false;
  const label = toggle.querySelector('[data-picker-label]');
  (label ?? toggle).textContent = '切换订单';
  if (!menu.children.length) {
    menu.replaceChildren(...state.orders.map(order => {
      const button = node('button', 'order-choice', orderOptionText(order));
      button.type = 'button';
      button.dataset.orderChoice = order.id;
      return button;
    }));
  }
  for (const option of menu.children) {
    option.setAttribute('aria-current', String(option.dataset.orderChoice === selectedOrderId));
  }
}

function renderOrderLines(order) {
  const lines = $('order-lines');
  if (currentDraftOrderId !== order.id || !lines.children.length) {
    currentDraftOrderId = order.id;
    lines.replaceChildren(...order.lines.map(line => {
      const row = node('tr', 'line-item');
      const product = node('th', 'line-product');
      product.scope = 'row';
      product.append(node('strong', '', line.name), node('small', '', line.id));
      const bought = node('td', 'line-numbers', line.qty);
      bought.dataset.label = '已购';
      const available = node('td', 'line-numbers');
      available.dataset.lineAvailable = line.id;
      available.dataset.label = '可退';
      const unit = node('td', 'line-numbers', money(line.unitCents));
      unit.dataset.label = '成交单价';
      const quantity = node('td');
      quantity.dataset.label = '退款数量';
      const input = node('input', 'qty-input qty-field');
      input.type = 'number';
      input.min = '0';
      input.step = '1';
      input.value = '0';
      input.inputMode = 'numeric';
      input.dataset.lineId = line.id;
      input.setAttribute('aria-label', '退款数量 ' + line.name);
      quantity.append(input);
      row.append(product, bought, available, unit, quantity);
      return row;
    }));
  }
  const quantities = new Map(order.lines.map(line => [line.id, line.availableQty]));
  for (const cell of lines.querySelectorAll('[data-line-available]')) {
    const quantity = quantities.get(cell.dataset.lineAvailable);
    cell.textContent = quantity;
    cell.dataset.empty = String(quantity === 0);
  }
}

function renderRefunds() {
  const refunds = orderRefunds();
  const list = $('refund-list');
  const fragment = document.createDocumentFragment();
  if (!refunds.length) fragment.append(node('p', 'empty-inline', '这张订单还没有退款单。'));
  for (const refund of refunds) {
    const selected = refund.id === selectedRefundId;
    const button = node('button', 'refund-row');
    button.type = 'button';
    button.dataset.refundId = refund.id;
    button.setAttribute('aria-pressed', String(selected));
    const body = node('span', 'refund-body');
    const title = node('strong', 'refund-title', refund.id + ' · ' + money(refund.amountCents));
    const products = refund.items.map(item => item.name + ' × ' + item.qty).join('、');
    const details = node('small', 'refund-meta', products);
    details.title = refund.reason;
    body.append(title, details);
    button.append(body, badge(refund.status));
    fragment.append(button);
  }
  list.replaceChildren(fragment);
}

function recentCallback(refund) {
  return state.events.find(event => event.kind === 'CALLBACK' && event.refundId === refund.id && event.eventId);
}

function renderGateway({ resetAmount = false } = {}) {
  const refund = currentRefund();
  $('gateway-empty').hidden = Boolean(refund);
  $('gateway-console').hidden = !refund;
  if (!refund) return;
  set('active-refund', refund.id);
  set('active-amount', money(refund.amountCents));
  const status = $('active-status');
  status.textContent = statusLabels[refund.status];
  status.dataset.status = refund.status;
  const amountInput = $('callback-amount');
  if (amountInput && (resetAmount || amountInput.dataset.forRefund !== refund.id)) {
    amountInput.value = (refund.amountCents / 100).toFixed(2);
    amountInput.dataset.forRefund = refund.id;
  }
  $('repeat-callback').disabled = busy || !recentCallback(refund);
  $('out-of-order').disabled = busy || !['SUCCEEDED', 'FAILED'].includes(refund.status);
}

function eventEntry(event) {
  const article = node('div', 'event-row');
  article.dataset.eventKind = event.kind;
  article.dataset.outcome = event.outcome;
  const identifier = node('div', 'event-ref');
  const title = eventLabels[event.kind] + ' · ' + (statusLabels[event.status] ?? '');
  const time = node('time', 'event-time', date(event.at));
  time.dateTime = event.at;
  identifier.append(node('strong', '', title), time);
  const body = node('div', 'event-copy');
  body.append(
    node('span', 'event-outcome', outcomeLabels[event.outcome] ?? event.outcome),
    node('p', 'event-detail', event.detail),
    node('code', 'event-identity', event.refundId + ' · ' + (event.eventId ?? event.key ?? event.id)),
  );
  article.append(identifier, body);
  return article;
}

function renderEvents() {
  const events = state.events.filter(event => event.orderId === selectedOrderId);
  $('event-log').replaceChildren(...(events.length
    ? events.map(eventEntry)
    : [node('p', 'empty-inline', '提交退款或模拟通知后，这里会记录每次处理结果。')]));
}

function totalCell(label, amount, delta = false) {
  const container = node('div', 'reconcile-metric');
  const value = node('strong', 'reconcile-value', money(amount));
  if (delta) {
    value.dataset.reconcileDelta = String(amount);
    if (amount !== 0) value.dataset.mismatch = 'true';
  }
  container.append(node('span', 'reconcile-label', label), value);
  return container;
}

function renderReconciliation() {
  if (!reconciling) return;
  const rows = state.reconciliation.rows.filter(row => row.orderId === selectedOrderId);
  const book = rows.reduce((sum, row) => sum + row.bookCents, 0);
  const provider = rows.reduce((sum, row) => sum + row.providerCents, 0);
  const exceptions = rows.filter(row => !row.matched);
  const grid = node('div', 'reconcile-metrics');
  grid.append(
    totalCell('商户退款账', book),
    totalCell('模拟通道确认', provider),
    totalCell('差额（通道 − 商户）', provider - book, true),
  );
  const summary = node('p', 'reconcile-summary', exceptions.length
    ? '发现 ' + exceptions.length + ' 笔差异，按通知编号追查。'
    : rows.some(row => row.bookEventId)
      ? '已入账退款的金额一致。'
      : '目前没有已入账的退款。');
  summary.dataset.mismatch = String(exceptions.length > 0);
  const details = node('div', 'reconcile-details');
  for (const row of rows) {
    const entry = node('div', 'reconcile-row');
    const text = money(row.bookCents) + ' 商户 · ' + money(row.providerCents) + ' 通道'
      + (row.providerEventId ? ' · 通知 ' + row.providerEventId : '');
    entry.dataset.mismatch = String(!row.matched);
    entry.append(
      node('strong', '', row.refundId),
      node('span', 'reconcile-note', text),
      node('span', 'reconcile-flag', !row.matched ? '待核查' : row.bookEventId ? '已核对' : '无入账'),
    );
    details.append(entry);
  }
  const target = $('reconcile-result');
  target.hidden = false;
  target.replaceChildren(grid, summary, details);
}

function renderActions() {
  const ready = Boolean(currentOrder()) && !busy;
  const refund = currentRefund();
  $('order-select').disabled = !ready;
  const orderToggle = $('order-picker-toggle');
  if (orderToggle) orderToggle.disabled = !ready;
  if (busy && $('order-picker-options')?.hidden === false) picker(false);
  for (const field of document.querySelectorAll('#refund-form input, #callback-amount, #refund-list [data-refund-id]')) {
    field.disabled = !ready;
  }
  $('submit-refund').disabled = !ready;
  $('repeat-request').disabled = !ready || !orderRefunds().length;
  $('reset-session').disabled = !ready;
  $('reconcile-button').disabled = !ready;
  const example = $('scenario-button');
  if (example) example.disabled = !ready;
  for (const button of $('gateway-console').querySelectorAll('[data-callback]')) {
    button.disabled = !ready || !refund;
  }
}

function render(options) {
  if (!state) {
    renderActions();
    return;
  }
  if (!currentOrder()) selectedOrderId = state.orders[0].id;
  if (!currentRefund()) selectedRefundId = orderRefunds()[0]?.id ?? '';
  const order = currentOrder();
  renderOrders();
  set('order-id', order.displayNo);
  set('order-meta', order.customer + ' · 实付于 ' + date(order.paidAt));
  set('metric-paid', money(order.paidCents));
  set('metric-settled', money(order.refundedCents));
  set('metric-reserved', money(order.pendingCents));
  set('metric-available', money(order.availableCents));
  renderOrderLines(order);
  renderRefunds();
  renderGateway(options);
  renderEvents();
  renderReconciliation();
  renderActions();
  draftPrice();
}

function resetDraft() {
  for (const input of $('order-lines').querySelectorAll('[data-line-id]')) input.value = '0';
  $('refund-reason').value = '';
  $('request-key').value = token('refund');
  lastAttempt = null;
  draftPrice();
}

function resultNotice(result, type) {
  if (type === 'request') {
    notice(result.outcome === 'duplicate'
      ? '重复请求已识别，返回原退款单 ' + result.refundId + '，额度没有再次扣减。'
      : '退款单 ' + result.refundId + ' 已生成，等待模拟支付通知。', 'success');
    return;
  }
  const last = state.events.find(event => event.kind === 'CALLBACK' && event.eventId === result.eventId);
  const kind = result.outcome === 'rejected' ? 'warning' : 'success';
  notice(last?.detail ?? outcomeLabels[result.outcome], kind);
}

async function perform(command, clearDraft = false) {
  if (busy) return;
  busy = true;
  renderActions();
  renderGateway();
  notice();
  try {
    const response = await dispatch(command);
    state = response.state;
    selectedRefundId = response.result.refundId;
    if (clearDraft) resetDraft();
    resultNotice(response.result, command.type);
  } catch (error) {
    if (!preview && staleOrderCodes.has(error.code)) {
      try {
        state = (await api('/api/state')).state;
      } catch {
        // Keep the visible draft so the operator can retry.
      }
    }
    notice(error.message, 'error');
  } finally {
    busy = false;
    render();
  }
}

function submitRefund(event) {
  event.preventDefault();
  const items = currentDraftItems();
  if (!items.length || items.some(item => !Number.isSafeInteger(item.qty) || item.qty <= 0)) {
    notice('请选择商品并填写正整数退款数量。', 'error');
    return;
  }
  const reason = $('refund-reason').value.trim();
  if (!reason) {
    notice('填写退款原因后再提交。', 'error');
    $('refund-reason').focus();
    return;
  }
  const keyField = $('request-key');
  const fingerprint = JSON.stringify([selectedOrderId, items, reason]);
  let key = keyField.value.trim() || token('refund');
  if (lastAttempt?.key === key && lastAttempt.fingerprint !== fingerprint && keyField.readOnly) key = token('refund');
  keyField.value = key;
  lastAttempt = { key, fingerprint };
  void perform({ type: 'request', orderId: selectedOrderId, items, reason, key }, true);
}

function repeatRefund() {
  const refund = orderRefunds()[0];
  if (!refund) return;
  const items = refund.items.map(({ lineId, qty }) => ({ lineId, qty }));
  void perform({ type: 'request', orderId: refund.orderId, items, reason: refund.reason, key: refund.key });
}

function fromYuan(value) {
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/u.exec(value.trim());
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : null;
}

function sendCallback(status, action = 'new') {
  const refund = currentRefund();
  if (!refund) return;
  const repeated = action === 'repeat' ? recentCallback(refund) : null;
  const amountInput = $('callback-amount');
  const amount = action === 'late' || !amountInput || !amountInput.value.trim()
    ? refund.amountCents : fromYuan(amountInput.value);
  if (!repeated && (amount === null || amount > 100_000_000)) {
    notice('通知金额需要是 0 到 1,000,000 元，最多两位小数。', 'error');
    amountInput?.focus();
    return;
  }
  void perform({
    type: 'callback',
    eventId: repeated?.eventId ?? token('evt'),
    refundId: refund.id,
    status: repeated?.status ?? status,
    amountCents: repeated?.amountCents ?? amount,
  });
}

function chooseOrder() {
  if (busy) {
    $('order-select').value = selectedOrderId;
    return;
  }
  selectedOrderId = $('order-select').value;
  selectedRefundId = '';
  reconciling = false;
  resetReconciliation();
  notice();
  render();
  resetDraft();
}

function resetReconciliation() {
  $('reconcile-result').replaceChildren(node('p', 'empty', '核对后查看金额差异与相关退款单。'));
}

async function reset() {
  if (busy) return;
  busy = true;
  renderActions();
  renderGateway();
  try {
    if (preview) {
      commitPreview(createState());
      state = snapshot(localState);
    } else {
      state = (await api('/api/session/reset', {})).state;
    }
    selectedOrderId = '';
    selectedRefundId = '';
    reconciling = false;
    resetReconciliation();
    resetDraft();
    notice('已恢复初始样例订单。', 'success');
  } catch (error) {
    notice(error.message, 'error');
  } finally {
    busy = false;
    render({ resetAmount: true });
  }
}

function useExample() {
  const line = currentOrder()?.lines.find(item => item.availableQty > 0);
  if (!line) {
    notice('这张订单没有剩余可退的商品，可切换订单或恢复样例。', 'warning');
    return;
  }
  for (const input of $('order-lines').querySelectorAll('[data-line-id]')) {
    input.value = input.dataset.lineId === line.id ? '1' : '0';
  }
  $('refund-reason').value = '顾客申请退回一件商品';
  draftPrice();
  notice('已填好 ' + line.name + ' × 1。核对金额后提交退款。');
}

function bindPicker() {
  $('order-select').addEventListener('change', chooseOrder);
  const toggle = $('order-picker-toggle');
  const menu = $('order-picker-options');
  if (!toggle || !menu) return;
  toggle.addEventListener('click', () => picker(menu.hidden));
  toggle.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      picker(true, false, true);
    }
  });
  menu.addEventListener('click', event => {
    const choice = event.target.closest('[data-order-choice]');
    if (!choice) return;
    if ($('order-select').value !== choice.dataset.orderChoice) {
      $('order-select').value = choice.dataset.orderChoice;
      $('order-select').dispatchEvent(new Event('change'));
    }
    picker(false, true);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault();
      picker(false, true);
    }
  });
  document.addEventListener('click', event => {
    if (!menu.hidden && !menu.contains(event.target) && !toggle.contains(event.target)) picker(false);
  });
  document.addEventListener('focusin', event => {
    if (!menu.hidden && !menu.contains(event.target) && !toggle.contains(event.target)) picker(false);
  });
}

function bindActions() {
  bindPicker();
  $('refund-form').addEventListener('submit', submitRefund);
  $('order-lines').addEventListener('input', draftPrice);
  $('repeat-request').addEventListener('click', repeatRefund);
  $('refund-list').addEventListener('click', event => {
    const row = event.target.closest('[data-refund-id]');
    if (busy || !row || selectedRefundId === row.dataset.refundId) return;
    selectedRefundId = row.dataset.refundId;
    renderRefunds();
    renderGateway({ resetAmount: true });
    $('refund-list').querySelector('[aria-pressed="true"]')?.focus();
  });
  $('gateway-console').addEventListener('click', event => {
    const button = event.target.closest('[data-callback]');
    if (button) sendCallback(button.dataset.callback);
  });
  $('repeat-callback').addEventListener('click', () => sendCallback(null, 'repeat'));
  $('out-of-order').addEventListener('click', () => sendCallback('PROCESSING', 'late'));
  $('reconcile-button').addEventListener('click', () => {
    reconciling = true;
    renderReconciliation();
  });
  $('scenario-button')?.addEventListener('click', useExample);
  const dialog = $('reset-dialog');
  $('reset-session').addEventListener('click', () => {
    if (dialog?.showModal) dialog.showModal();
    else void reset();
  });
  $('reset-confirm')?.addEventListener('click', event => {
    event.preventDefault();
    dialog?.close();
    void reset();
  });
}

async function start() {
  set('mode-label', preview ? '网页演示 · 模拟数据' : '本机运行 · 模拟支付');
  bindActions();
  resetDraft();
  renderActions();
  try {
    state = (await session()).state;
    render();
  } catch (error) {
    notice(error.message + ' 请刷新页面重试。', 'error');
  }
}

void start();
