import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DomainError } from '../shared/refund.mjs';
import { openStore, ServiceError } from './store.mjs';

const COOKIE = 'refund_demo';
const PROVIDER_PATH = '/api/provider/refund-notifications';
const BODY_LIMIT = 16 * 1024;
const STATIC_FILES = new Map([
  ['/', ['web/index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['web/index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['web/styles.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['web/app.mjs', 'text/javascript; charset=utf-8']],
  ['/web/app.mjs', ['web/app.mjs', 'text/javascript; charset=utf-8']],
  ['/shared/refund.mjs', ['shared/refund.mjs', 'text/javascript; charset=utf-8']],
]);
const HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function reply(res, status, value, extraHeaders = {}) {
  const bytes = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    ...HEADERS, 'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.length, ...extraHeaders,
  });
  res.end(bytes);
}

function expectedMethod(req, res, method) {
  if (req.method === method) return true;
  reply(res, 405, { error: { code: 'method_not_allowed', message: '请求方法不受支持。' } }, { Allow: method });
  return false;
}

function readBody(req) {
  const mediaType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    req.resume();
    throw new ServiceError(415, 'json_required', '请使用 JSON 请求体。');
  }
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total <= BODY_LIMIT) chunks.push(chunk);
      else reject(new ServiceError(413, 'body_too_large', '请求内容超出大小限制。'));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function jsonObject(body) {
  try {
    const value = JSON.parse(body.toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Use the same error for malformed JSON and non-object payloads.
  }
  throw new ServiceError(400, 'invalid_json', '请求体应为 JSON 对象。');
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return url.origin === origin && (url.protocol === 'http:' || url.protocol === 'https:')
      && url.host === req.headers.host?.toLowerCase();
  } catch {
    return false;
  }
}

function sessionCookie(req) {
  return req.headers.cookie?.match(/(?:^|;\s*)refund_demo=([A-Za-z0-9_-]{43})(?:;|$)/u)?.[1];
}

function cookieHeader(token, ttlSeconds, secure) {
  return COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + ttlSeconds + (secure ? '; Secure' : '');
}

function signature(secret, body) {
  return createHmac('sha256', secret).update(body).digest();
}

function validSignature(secret, body, header) {
  return typeof header === 'string' && /^[a-f0-9]{64}$/u.test(header)
    && timingSafeEqual(signature(secret, body), Buffer.from(header, 'hex'));
}

function sanitizedRequest(body) {
  if (body.type !== 'request') throw new ServiceError(400, 'invalid_command', '此入口仅接受退款申请。');
  const { orderId, items, reason, key } = body;
  return { type: 'request', orderId, items, reason, key };
}

function sanitizedCallback(body) {
  if (body.type !== 'callback') throw new ServiceError(400, 'invalid_command', '此入口仅接受模拟支付通知。');
  const { eventId, refundId, status, amountCents } = body;
  return { type: 'callback', eventId, refundId, status, amountCents };
}

function deliver(server, secret, session, command) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTP delivery requires a bound TCP server');
  const hostname = address.address === '0.0.0.0' ? '127.0.0.1' : address.address === '::' ? '::1' : address.address;
  const body = Buffer.from(JSON.stringify({ session, command }));
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname, port: address.port, method: 'POST', path: PROVIDER_PATH,
      headers: {
        'Content-Type': 'application/json', 'Content-Length': body.length,
        'X-Demo-Signature': signature(secret, body).toString('hex'),
      },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.setTimeout(5_000, () => request.destroy(new Error('Simulator callback timed out')));
    request.end(body);
  });
}

async function serveStatic(req, res, path) {
  const file = STATIC_FILES.get(path);
  if (!file) {
    reply(res, 404, { error: { code: 'not_found', message: '找不到页面。' } });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    reply(res, 405, { error: { code: 'method_not_allowed', message: '请求方法不受支持。' } }, { Allow: 'GET, HEAD' });
    return;
  }

  let bytes;
  try {
    bytes = await readFile(new URL('../' + file[0], import.meta.url));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    reply(res, 404, { error: { code: 'not_found', message: '找不到页面。' } });
    return;
  }
  res.writeHead(200, { ...HEADERS, 'Content-Type': file[1], 'Content-Length': bytes.length });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

export function createRefundServer({
  dbPath = fileURLToPath(new URL('../.data/demo.sqlite', import.meta.url)),
  cookieSecure = false,
} = {}) {
  const store = openStore(dbPath);
  const providerSecret = randomBytes(32);
  const http = createServer({
    headersTimeout: 8_000, requestTimeout: 15_000, keepAliveTimeout: 3_000,
    maxHeaderSize: 8_192,
  }, (req, res) => {
    handle(req, res).catch(error => {
      if (res.destroyed) return;
      if (error instanceof DomainError || error instanceof ServiceError) {
        reply(res, error.status, { error: { code: error.code, message: error.message } });
      } else {
        console.error('Refund demo request failed:', error.message);
        reply(res, 500, { error: { code: 'internal_error', message: '暂时无法处理请求，请稍后重试。' } });
      }
    });
  });

  async function handle(req, res) {
    const path = req.url?.split('?', 1)[0];
    if (path === '/healthz') {
      if (expectedMethod(req, res, 'GET')) reply(res, 200, { ok: true, service: 'partial-refund-workbench' });
      return;
    }
    if (!path?.startsWith('/api/')) return serveStatic(req, res, path);
    if (path === PROVIDER_PATH) {
      if (!expectedMethod(req, res, 'POST')) return;
      const raw = await readBody(req);
      if (!validSignature(providerSecret, raw, req.headers['x-demo-signature'])) {
        throw new ServiceError(401, 'invalid_provider_signature', '模拟支付通知验签失败。');
      }
      const body = jsonObject(raw);
      reply(res, 200, store.callback(body.session, sanitizedCallback(body.command)));
      return;
    }

    const token = sessionCookie(req);
    if (path === '/api/state') {
      if (expectedMethod(req, res, 'GET')) reply(res, 200, { state: store.read(token) });
      return;
    }
    if (!['/api/session', '/api/session/reset', '/api/commands', '/api/simulator/callback'].includes(path)) {
      reply(res, 404, { error: { code: 'not_found', message: '找不到接口。' } });
      return;
    }
    if (!expectedMethod(req, res, 'POST')) return;
    if (!sameOrigin(req)) throw new ServiceError(403, 'cross_origin_denied', '请在演练工作台内提交请求。');
    const body = jsonObject(await readBody(req));

    if (path === '/api/session') {
      const opened = store.start(token);
      const headers = opened.token ? { 'Set-Cookie': cookieHeader(opened.token, store.ttlSeconds, cookieSecure) } : {};
      reply(res, opened.token ? 201 : 200, { state: opened.state }, headers);
      return;
    }
    if (path === '/api/session/reset') {
      reply(res, 200, { state: store.reset(token) });
      return;
    }
    if (path === '/api/commands') {
      const outcome = store.request(token, sanitizedRequest(body));
      reply(res, outcome.result.outcome === 'created' ? 201 : 200, outcome);
      return;
    }

    const session = store.delivery(token);
    const command = sanitizedCallback(body);
    let delivered;
    try {
      delivered = await deliver(http, providerSecret, session, command);
    } catch {
      throw new ServiceError(502, 'provider_unreachable', '模拟支付通知未送达，可用同一个事件号重试。');
    }
    res.writeHead(delivered.status, {
      ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': delivered.body.length,
    }).end(delivered.body);
  }

  let closing;
  async function close() {
    if (!closing) {
      closing = (async () => {
        if (http.listening) {
          const stopping = new Promise((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
          http.closeIdleConnections();
          await stopping;
        }
        store.close();
      })();
    }
    return closing;
  }

  return { server: http, close };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const port = Number(process.env.PORT ?? 8793);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be a valid TCP port');
  const host = process.env.HOST || '127.0.0.1';
  const dbPath = process.env.DB_PATH;
  const { server, close } = createRefundServer({ dbPath, cookieSecure: process.env.COOKIE_SECURE === '1' });

  server.on('error', error => {
    console.error('Refund server could not start:', error.message);
    close().then(() => { process.exitCode = 1; });
  });
  server.listen(port, host, () => {
    const displayHost = host.includes(':') ? '[' + host + ']' : host;
    console.log('订单部分退款 http://' + displayHost + ':' + server.address().port + '/');
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
    try {
      await close();
    } catch (error) {
      console.error('Refund server could not close:', error.message);
      process.exitCode = 1;
    }
  });
}
