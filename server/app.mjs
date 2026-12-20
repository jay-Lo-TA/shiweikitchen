import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initialConfig, initialProducts } from './seed.mjs';
import { createWechatPay } from './wechat-pay.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY = 64 * 1024;
const mimeTypes = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const hash = (value) => createHash('sha256').update(value).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });

function text(value, label, max, { required = true, min = 0 } = {}) {
  if (typeof value !== 'string' || value.trim().length < (required ? Math.max(1, min) : min) || value.trim().length > max) {
    throw fail(400, `${label}格式不正确`);
  }
  return value.trim();
}
function money(value, label, min = 0, max = 10000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || Math.abs(value * 100 - Math.round(value * 100)) > 0.000001) {
    throw fail(400, `${label}须为有效金额，最多两位小数`);
  }
  return Math.round(value * 100);
}
function validateProduct(input, id) {
  const product = { id };
  for (const [key, label, max] of [
    ['name', '餐品名称', 40], ['englishName', '英文名称', 80], ['subtitle', '餐品简介', 80],
    ['description', '餐品详情', 2000], ['category', '餐品分类', 20], ['unit', '餐品单位', 10],
    ['weight', '规格', 40], ['ingredients', '食材', 500], ['allergens', '过敏原提示', 500],
  ]) product[key] = text(input[key], label, max, { required: ['name', 'category', 'unit'].includes(key) });
  product.price = money(input.price, '价格', 0.01) / 100;
  product.image = text(input.image, '餐品图片', 1000);
  if (!/^\/assets\/[\w./-]+$/.test(product.image) && !/^https:\/\/[^\s]+$/.test(product.image)) throw fail(400, '图片须使用 /assets/ 路径或 HTTPS 地址');
  if (!Array.isArray(input.tags) || input.tags.length > 5) throw fail(400, '标签最多填写五个');
  product.tags = input.tags.map((tag) => text(tag, '标签', 20));
  if (!Number.isInteger(input.stock) || input.stock < 0 || input.stock > 100000) throw fail(400, '库存须为 0 到 100000 的整数');
  if (typeof input.active !== 'boolean') throw fail(400, '上架状态格式不正确');
  product.stock = input.stock;
  product.active = input.active;
  return product;
}

export function createApp(options = {}) {
  const env = options.env || process.env;
  const production = (options.environment || env.NODE_ENV) === 'production';
  const demoMode = options.demoMode ?? (env.DEMO_MODE ? env.DEMO_MODE === 'true' : !production);
  const adminUsername = options.adminUsername || env.ADMIN_USERNAME || 'admin';
  const adminPassword = options.adminPassword || env.ADMIN_PASSWORD || (production ? '' : 'Shiwei2026!');
  const publicOrigin = options.publicOrigin || env.PUBLIC_ORIGIN || '';
  const wxAppid = options.wxAppid || env.WX_APPID || '';
  const wxSecret = options.wxSecret || env.WX_SECRET || '';
  const fetchImpl = options.fetchImpl || fetch;
  const now = options.now || Date.now;
  if (production) {
    if (demoMode) throw new Error('生产环境不能启用 DEMO_MODE');
    if (adminPassword.length < 16 || adminPassword === 'Shiwei2026!') throw new Error('生产环境必须设置至少 16 位的独立 ADMIN_PASSWORD');
    let validOrigin = false;
    try { validOrigin = new URL(publicOrigin).protocol === 'https:' && new URL(publicOrigin).origin === publicOrigin; } catch {}
    if (!validOrigin) throw new Error('生产环境必须设置 HTTPS PUBLIC_ORIGIN，且不能包含路径或结尾斜杠');
    if (!wxAppid || !wxSecret) throw new Error('生产环境必须设置 WX_APPID 与 WX_SECRET');
    const requiredPay = ['MCH_ID', 'MCH_SERIAL_NO', 'MCH_PRIVATE_KEY_PATH', 'API_V3_KEY', 'WX_PAY_NOTIFY_URL', 'WX_PAY_PLATFORM_PUBLIC_KEY_PATH', 'WX_PAY_PLATFORM_SERIAL'];
    if (requiredPay.some((key) => !env[key])) throw new Error('生产环境缺少微信支付参数，请参照 .env.example');
    if (Buffer.byteLength(env.API_V3_KEY) !== 32 || !env.WX_PAY_NOTIFY_URL.startsWith('https://')) throw new Error('API_V3_KEY 必须为 32 字节，支付通知地址必须为 HTTPS');
  }
  const paymentProvider = options.paymentProvider || (!demoMode && env.MCH_ID ? createWechatPay({
    appid: wxAppid, mchId: env.MCH_ID, serialNo: env.MCH_SERIAL_NO,
    privateKey: readFileSync(env.MCH_PRIVATE_KEY_PATH), apiV3Key: env.API_V3_KEY,
    platformPublicKey: readFileSync(env.WX_PAY_PLATFORM_PUBLIC_KEY_PATH),
    platformSerial: env.WX_PAY_PLATFORM_SERIAL, notifyUrl: env.WX_PAY_NOTIFY_URL, fetchImpl, now,
  }) : null);
  const dbPath = options.dbPath || env.DB_PATH || resolve(projectRoot, 'data', 'shiwei.sqlite');
  if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, data TEXT NOT NULL, stock INTEGER NOT NULL CHECK(stock >= 0), active INTEGER NOT NULL, price_cents INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, openid TEXT UNIQUE NOT NULL, nickname TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, principal_id TEXT NOT NULL, kind TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), idempotency_key TEXT NOT NULL, data TEXT NOT NULL, status TEXT NOT NULL, payment_status TEXT NOT NULL, total_cents INTEGER NOT NULL, payment_attempted INTEGER NOT NULL DEFAULT 0, transaction_id TEXT UNIQUE, created_at TEXT NOT NULL, UNIQUE(user_id, idempotency_key));
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, created_at);
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);`);
  for (const [key, value] of Object.entries(initialConfig)) db.prepare('INSERT OR IGNORE INTO config VALUES (?, ?)').run(key, JSON.stringify(value));
  if (!db.prepare("SELECT value FROM config WHERE key = 'initialized'").get()) {
    for (const product of initialProducts) db.prepare('INSERT OR IGNORE INTO products VALUES (?, ?, ?, ?, ?)').run(product.id, JSON.stringify(product), product.stock, Number(product.active), Math.round(product.price * 100));
    db.prepare('INSERT INTO config VALUES (?, ?)').run('initialized', 'true');
  }
  const adminSalt = randomBytes(16);
  const passwordHash = scryptSync(adminPassword, adminSalt, 64);
  const rateLimits = new Map();
  const locks = new Map();
  function rateLimit(key, max, windowMs) {
    const time = now();
    if (rateLimits.size > 10000) for (const [item, rate] of rateLimits) if (rate.until <= time) rateLimits.delete(item);
    const record = rateLimits.get(key);
    if (!record || record.until <= time) { rateLimits.set(key, { count: 1, until: time + windowMs }); return; }
    if (++record.count > max) throw fail(429, '操作太频繁，请稍后再试');
  }
  async function orderLock(id, callback) {
    const previous = locks.get(id) || Promise.resolve();
    const current = previous.catch(() => {}).then(callback);
    locks.set(id, current);
    try { return await current; } finally { if (locks.get(id) === current) locks.delete(id); }
  }
  function transaction(callback) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = callback(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function config() {
    return { ...Object.fromEntries(db.prepare("SELECT * FROM config WHERE key != 'initialized'").all().map((row) => [row.key, JSON.parse(row.value)])), demo: demoMode };
  }
  function productFrom(row) { return row && { ...JSON.parse(row.data), stock: row.stock, active: Boolean(row.active), price: row.price_cents / 100 }; }
  function userFrom(row) { return row && { id: row.id, nickname: row.nickname, createdAt: row.created_at }; }
  function orderFrom(row) {
    if (!row) return undefined;
    return { ...JSON.parse(row.data), status: row.status, paymentStatus: row.payment_status, total: row.total_cents / 100 };
  }
  function orderRow(id, userId) {
    const row = userId ? db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(id, userId) : db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!row) throw fail(404, '订单不存在');
    return row;
  }
  function issueSession(principalId, kind) {
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
    const token = randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(hash(token), principalId, kind, now() + SESSION_MS);
    return token;
  }
  function session(req, kind) {
    const cookieMatch = req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith('admin_session='));
    const token = kind === 'admin' ? cookieMatch?.slice(14) : req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (!token || !/^[a-f0-9]{64}$/.test(token)) throw fail(401, kind === 'admin' ? '请先登录管理后台' : '请先登录');
    const found = db.prepare('SELECT * FROM sessions WHERE token_hash = ? AND kind = ? AND expires_at > ?').get(hash(token), kind, now());
    if (!found) throw fail(401, '登录已过期，请重新登录');
    return found;
  }
  function authenticatedUser(req) {
    const found = session(req, 'user');
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(found.principal_id);
    if (!user) throw fail(401, '用户不存在，请重新登录');
    return user;
  }
  function authenticate(openid, nickname) {
    let user = db.prepare('SELECT * FROM users WHERE openid = ?').get(openid);
    if (!user) {
      const id = randomUUID();
      db.prepare('INSERT INTO users VALUES (?, ?, ?, ?)').run(id, openid, nickname, new Date(now()).toISOString());
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    } else if (user.nickname !== nickname) {
      db.prepare('UPDATE users SET nickname = ? WHERE id = ?').run(nickname, user.id);
      user.nickname = nickname;
    }
    return { token: issueSession(user.id, 'user'), user: userFrom(user) };
  }
  function adminCookie(token, expire = false) {
    return `admin_session=${token}; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=${expire ? 0 : SESSION_MS / 1000}${production ? '; Secure' : ''}`;
  }
  async function readBody(req, rawOnly = false) {
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw fail(415, '请求须使用 application/json');
    if (Number(req.headers['content-length']) > MAX_BODY) { req.resume(); throw fail(413, '请求内容过大'); }
    const raw = await new Promise((resolveBody, reject) => {
      const chunks = []; let size = 0; let overflow = false;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) { overflow = true; chunks.length = 0; }
        else if (!overflow) chunks.push(chunk);
      });
      req.on('end', () => overflow ? reject(fail(413, '请求内容过大')) : resolveBody(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
    if (rawOnly) return raw;
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      return data;
    } catch { throw fail(400, 'JSON 请求格式错误'); }
  }
  function originCheck(req) {
    if (!req.headers.origin) return;
    const allowed = publicOrigin || `http://${req.headers.host}`;
    if (req.headers.origin !== allowed) throw fail(403, '禁止跨站请求');
  }
  function json(res, status, data, extra = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
    res.end(JSON.stringify(data));
  }
  function markPaid(payment) {
    const row = orderRow(payment.out_trade_no);
    const user = db.prepare('SELECT openid FROM users WHERE id = ?').get(row.user_id);
    if (payment.appid !== wxAppid || payment.mchid !== env.MCH_ID || payment.trade_state !== 'SUCCESS'
      || payment.amount?.total !== row.total_cents || payment.amount?.currency !== 'CNY'
      || !payment.transaction_id || payment.payer?.openid !== user.openid) throw fail(400, '支付通知与订单信息不一致');
    if (row.payment_status === 'paid') {
      if (row.transaction_id !== payment.transaction_id) throw fail(409, '订单支付流水不一致');
      return orderFrom(row);
    }
    if (row.status !== 'unpaid') throw fail(409, '订单状态不允许确认付款，请人工核对');
    db.prepare("UPDATE orders SET status = 'pending', payment_status = 'paid', transaction_id = ? WHERE id = ?").run(payment.transaction_id, row.id);
    return orderFrom(orderRow(row.id));
  }
  function releaseOrder(row) {
    if (row.status !== 'unpaid' || row.payment_status !== 'unpaid') throw fail(409, '仅未付款订单可以取消；已付款订单请联系门店处理');
    return transaction(() => {
      for (const item of orderFrom(row).items) db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(item.quantity, item.productId);
      db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(row.id);
      return orderFrom(orderRow(row.id));
    });
  }
  async function cancelOrder(id, userId) {
    return orderLock(id, async () => {
      const row = orderRow(id, userId);
      if (row.status !== 'unpaid' || row.payment_status !== 'unpaid') throw fail(409, '仅未付款订单可以取消；已付款订单请联系门店处理');
      if (row.payment_attempted && !demoMode) {
        if (!paymentProvider) throw fail(503, '微信支付尚未配置，暂不能关闭支付订单');
        try { await paymentProvider.closeOrder(row.id); }
        catch (error) {
          // 关单失败可能是付款已完成或上次关单成功但响应丢失。
          // 通过独立验签的查单结果恢复状态，不信任错误文字或客户端回报。
          let payment;
          try { payment = await paymentProvider.queryOrder(row.id); } catch { throw error; }
          if (payment.trade_state === 'SUCCESS') {
            markPaid(payment);
            throw fail(409, '订单已付款，不能取消，请联系门店');
          }
          if (payment.trade_state === 'CLOSED' && payment.out_trade_no === row.id
            && payment.appid === wxAppid && payment.mchid === env.MCH_ID) return releaseOrder(orderRow(id, userId));
          // 预支付请求超时后结果可能仍在处理中；不能把一次“订单不存在”
          // 当作已经关单，防止稍后到账却提前归还库存。
          throw error;
        }
      }
      return releaseOrder(orderRow(id, userId));
    });
  }
  function createOrder(user, body) {
    const idempotencyKey = text(body.idempotencyKey, '请求编号', 100, { min: 8 });
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) throw fail(400, '请先选择餐品');
    const deliveryName = text(body.deliveryName, '收货人', 30);
    const deliveryPhone = text(body.deliveryPhone, '联系电话', 11);
    if (!/^1[3-9]\d{9}$/.test(deliveryPhone)) throw fail(400, '请填写有效的 11 位手机号码');
    const deliveryAddress = text(body.deliveryAddress, '配送地址', 300, { min: 5 });
    const note = text(body.note ?? '', '备注', 300, { required: false });
    const quantities = new Map();
    for (const item of body.items) {
      if (!item || typeof item.productId !== 'string' || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) throw fail(400, '餐品数量须为 1 到 99 的整数');
      const quantity = (quantities.get(item.productId) || 0) + item.quantity;
      if (quantity > 99) throw fail(400, '同一餐品最多购买 99 份');
      quantities.set(item.productId, quantity);
    }
    const existing = db.prepare('SELECT * FROM orders WHERE user_id = ? AND idempotency_key = ?').get(user.id, idempotencyKey);
    if (existing) {
      const order = orderFrom(existing);
      if (order.deliveryName !== deliveryName || order.deliveryPhone !== deliveryPhone
        || order.deliveryAddress !== deliveryAddress || order.note !== note
        || order.items.length !== quantities.size
        || order.items.some((item) => quantities.get(item.productId) !== item.quantity)) {
        throw fail(409, '该请求已创建订单，请到我的订单确认原配送信息后付款');
      }
      return order;
    }
    return transaction(() => {
      const items = []; let subtotalCents = 0;
      for (const [productId, quantity] of quantities) {
        const row = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
        if (!row || !row.active) throw fail(409, '部分餐品已下架，请重新选择');
        const product = productFrom(row);
        if (row.stock < quantity) throw fail(409, `${product.name}库存不足，请调整数量`);
        subtotalCents += row.price_cents * quantity;
        items.push({ productId, name: product.name, price: product.price, quantity, image: product.image });
      }
      const settings = config();
      if (subtotalCents < Math.round(settings.minimumOrder * 100)) throw fail(400, `餐品满 ¥${settings.minimumOrder} 起送`);
      const deliveryFeeCents = Math.round(settings.deliveryFee * 100);
      const totalCents = subtotalCents + deliveryFeeCents;
      if (totalCents > 1000000) throw fail(400, '单笔订单金额不可超过 ¥10000');
      const id = `SW${randomBytes(12).toString('hex')}`;
      const order = {
        id, items, status: 'unpaid', paymentStatus: 'unpaid',
        subtotal: subtotalCents / 100, deliveryFee: deliveryFeeCents / 100, total: totalCents / 100,
        deliveryName, deliveryPhone, deliveryAddress, note,
        createdAt: new Date(now()).toISOString(), paymentMethod: '微信支付',
        paymentDescription: `${settings.brand}餐品订单`.slice(0, 100),
      };
      db.prepare('INSERT INTO orders (id, user_id, idempotency_key, data, status, payment_status, total_cents, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, user.id, idempotencyKey, JSON.stringify(order), order.status, order.paymentStatus, totalCents, order.createdAt);
      for (const item of items) db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?').run(item.quantity, item.productId);
      return order;
    });
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    if (production) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method;
      if (!path.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') throw fail(405, '不支持的请求方式');
        let base = resolve(projectRoot, 'web', 'dist');
        let relative = path;
        if (path.startsWith('/assets/')) { base = resolve(projectRoot, 'public'); }
        const file = resolve(base, `.${decodeURIComponent(relative)}`);
        if (file !== base && !file.startsWith(base + sep)) throw fail(403, '禁止访问');
        let actual = file;
        try { if (!statSync(actual).isFile()) throw new Error(); }
        catch {
          // Vite 的构建资源也在 /assets/，食品图从公共目录读取，其余从 dist 读取。
          if (path.startsWith('/assets/')) {
            actual = resolve(projectRoot, 'web', 'dist', `.${decodeURIComponent(path)}`);
            if (!actual.startsWith(resolve(projectRoot, 'web', 'dist') + sep)) throw fail(403, '禁止访问');
          } else if (!extname(path)) actual = resolve(projectRoot, 'web', 'dist', 'index.html');
          else throw fail(404, '文件不存在');
        }
        let content;
        try { content = readFileSync(actual); } catch { throw fail(404, '请先运行 npm run build 生成网页预览'); }
        res.writeHead(200, { 'Content-Type': mimeTypes[extname(actual)] || 'application/octet-stream', 'Cache-Control': extname(actual) === '.html' ? 'no-cache' : 'public, max-age=3600' });
        res.end(method === 'HEAD' ? undefined : content);
        return;
      }
      rateLimit(`general:${req.socket.remoteAddress}`, 500, 60000);
      if (!['GET', 'HEAD'].includes(method) && path !== '/api/payments/wechat/notify') originCheck(req);
      if (path.startsWith('/api/admin/') && path !== '/api/admin/login') session(req, 'admin');
      if (method === 'GET' && path === '/api/config') return json(res, 200, config());
      if (method === 'GET' && path === '/api/products') return json(res, 200, db.prepare('SELECT * FROM products WHERE active = 1 ORDER BY rowid').all().map(productFrom));
      const productMatch = path.match(/^\/api\/products\/([^/]+)$/);
      if (method === 'GET' && productMatch) {
        const row = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(productMatch[1]);
        if (!row) throw fail(404, '餐品不存在或已下架');
        return json(res, 200, productFrom(row));
      }
      if (method === 'POST' && ['/api/auth/demo', '/api/auth/wechat'].includes(path)) {
        rateLimit(`login:${req.socket.remoteAddress}`, 30, 300000);
        const body = await readBody(req);
        if (body.consent !== true) throw fail(400, '请先阅读并同意隐私政策与用户协议');
        const nickname = text(body.nickname || '食客', '昵称', 30);
        if (path.endsWith('/demo')) {
          if (!demoMode) throw fail(404, '演示登录未启用');
          // 每次演示登录创建独立身份，不能用昵称猜测或冒用另一用户。
          return json(res, 200, authenticate(`demo:${randomUUID()}`, nickname));
        }
        if (!wxAppid || !wxSecret) throw fail(503, '微信登录尚未配置，请先设置 AppID 和 AppSecret');
        const code = text(body.code, '微信登录凭证', 200);
        let data;
        try {
          const response = await fetchImpl(`https://api.weixin.qq.com/sns/jscode2session?${new URLSearchParams({ appid: wxAppid, secret: wxSecret, js_code: code, grant_type: 'authorization_code' })}`, { signal: AbortSignal.timeout(10000) });
          if (!response.ok) throw new Error();
          data = await response.json();
        } catch { throw fail(502, '微信登录暂时不可用，请稍后重试'); }
        if (data.errcode || typeof data.openid !== 'string' || !data.openid) throw fail(401, '微信登录凭证已失效，请重新登录');
        return json(res, 200, authenticate(data.openid, nickname));
      }
      if (method === 'GET' && path === '/api/me') return json(res, 200, userFrom(authenticatedUser(req)));
      if (method === 'POST' && path === '/api/auth/logout') {
        const found = session(req, 'user');
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(found.token_hash);
        return json(res, 200, { ok: true });
      }
      if (path === '/api/orders') {
        const user = authenticatedUser(req);
        if (method === 'GET') return json(res, 200, db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC, rowid DESC').all(user.id).map(orderFrom));
        if (method === 'POST') return json(res, 201, createOrder(user, await readBody(req)));
      }
      const orderMatch = path.match(/^\/api\/orders\/([^/]+)(?:\/(cancel|pay|demo-pay))?$/);
      if (orderMatch) {
        const user = authenticatedUser(req);
        const [, id, action] = orderMatch;
        if (method === 'GET' && !action) return json(res, 200, orderFrom(orderRow(id, user.id)));
        if (method === 'POST' && action === 'cancel') return json(res, 200, await cancelOrder(id, user.id));
        if (method === 'POST' && action === 'pay') {
          const result = await orderLock(id, async () => {
            const row = orderRow(id, user.id);
            if (row.status !== 'unpaid') throw fail(409, '订单状态不允许付款，请刷新订单');
            if (demoMode) return { mode: 'demo' };
            if (!paymentProvider || user.openid.startsWith('demo:')) throw fail(503, '微信支付尚未配置或当前账号不是微信账号');
            db.prepare('UPDATE orders SET payment_attempted = 1 WHERE id = ?').run(id);
            const payment = await paymentProvider.createPayment({ order: { ...orderFrom(row), totalCents: row.total_cents }, openid: user.openid });
            return { mode: 'wechat', payment };
          });
          return json(res, 200, result);
        }
        if (method === 'POST' && action === 'demo-pay') {
          if (!demoMode) throw fail(404, '模拟支付未启用');
          const result = await orderLock(id, () => {
            const row = orderRow(id, user.id);
            if (row.payment_status === 'paid') return orderFrom(row);
            if (row.status !== 'unpaid') throw fail(409, '订单状态不允许付款');
            db.prepare("UPDATE orders SET status = 'pending', payment_status = 'paid', transaction_id = ? WHERE id = ?").run(`demo_${randomUUID()}`, id);
            return orderFrom(orderRow(id));
          });
          return json(res, 200, result);
        }
      }
      if (method === 'POST' && path === '/api/payments/wechat/notify') {
        if (!paymentProvider || demoMode) throw fail(503, '真实微信支付尚未启用');
        const raw = await readBody(req, true);
        const payment = paymentProvider.decryptNotification(req.headers, raw);
        await orderLock(payment.out_trade_no, () => markPaid(payment));
        return json(res, 200, { code: 'SUCCESS', message: '成功' });
      }
      if (method === 'POST' && path === '/api/admin/login') {
        rateLimit(`admin-login:${req.socket.remoteAddress}`, 8, 300000);
        const body = await readBody(req);
        const candidate = typeof body.password === 'string' && body.password.length <= 500 ? body.password : '';
        const validPassword = timingSafeEqual(passwordHash, scryptSync(candidate, adminSalt, 64));
        if (body.username !== adminUsername || !validPassword) throw fail(401, '用户名或密码不正确');
        return json(res, 200, { user: { username: adminUsername } }, { 'Set-Cookie': adminCookie(issueSession(adminUsername, 'admin')) });
      }
      if (method === 'POST' && path === '/api/admin/logout') {
        const found = session(req, 'admin');
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(found.token_hash);
        return json(res, 200, { ok: true }, { 'Set-Cookie': adminCookie('', true) });
      }
      if (method === 'GET' && path === '/api/admin/overview') {
        const row = db.prepare("SELECT COUNT(*) AS orderCount, COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN total_cents ELSE 0 END), 0) AS revenue, COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pendingCount FROM orders").get();
        return json(res, 200, { ...row, revenue: row.revenue / 100, userCount: db.prepare('SELECT COUNT(*) AS count FROM users').get().count });
      }
      if (method === 'GET' && path === '/api/admin/products') return json(res, 200, db.prepare('SELECT * FROM products ORDER BY rowid').all().map(productFrom));
      const adminProduct = path.match(/^\/api\/admin\/products\/([^/]+)$/);
      if ((method === 'PUT' && adminProduct) || (method === 'POST' && path === '/api/admin/products')) {
        const input = await readBody(req);
        const id = adminProduct ? adminProduct[1] : `p_${randomBytes(8).toString('hex')}`;
        if (adminProduct && !db.prepare('SELECT id FROM products WHERE id = ?').get(id)) throw fail(404, '餐品不存在');
        const product = validateProduct(input, id);
        db.prepare('INSERT INTO products VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, stock = excluded.stock, active = excluded.active, price_cents = excluded.price_cents').run(id, JSON.stringify(product), product.stock, Number(product.active), Math.round(product.price * 100));
        return json(res, adminProduct ? 200 : 201, product);
      }
      if (method === 'GET' && path === '/api/admin/orders') return json(res, 200, db.prepare('SELECT * FROM orders ORDER BY created_at DESC, rowid DESC').all().map(orderFrom));
      const adminOrder = path.match(/^\/api\/admin\/orders\/([^/]+)$/);
      if (method === 'PATCH' && adminOrder) {
        const body = await readBody(req);
        const id = adminOrder[1];
        if (body.status === 'cancelled') return json(res, 200, await cancelOrder(id));
        const result = await orderLock(id, () => {
          const row = orderRow(id);
          const nextStatus = { pending: 'preparing', preparing: 'delivering', delivering: 'completed' }[row.status];
          if (body.status !== nextStatus || !nextStatus || row.payment_status !== 'paid') throw fail(409, '订单状态不能跳过步骤或重复变更');
          db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(nextStatus, id);
          return orderFrom(orderRow(id));
        });
        return json(res, 200, result);
      }
      if (method === 'GET' && path === '/api/admin/users') {
        return json(res, 200, db.prepare('SELECT users.*, COUNT(orders.id) AS order_count FROM users LEFT JOIN orders ON users.id = orders.user_id GROUP BY users.id ORDER BY users.created_at DESC').all().map((row) => ({ ...userFrom(row), orderCount: row.order_count })));
      }
      if (method === 'PUT' && path === '/api/admin/config') {
        const body = await readBody(req); const updates = {};
        for (const [key, label, max] of [['brand', '品牌名称', 30], ['tagline', '品牌介绍', 100], ['storeName', '门店名称', 50], ['address', '门店地址', 300], ['hours', '营业时间', 100], ['phone', '门店电话', 30], ['deliveryArea', '配送范围', 300]]) {
          if (Object.hasOwn(body, key)) updates[key] = text(body[key], label, max, { required: !['phone', 'tagline'].includes(key) });
        }
        for (const [key, label] of [['deliveryFee', '配送费'], ['minimumOrder', '起送金额']]) if (Object.hasOwn(body, key)) updates[key] = money(body[key], label) / 100;
        transaction(() => { for (const [key, value] of Object.entries(updates)) db.prepare('UPDATE config SET value = ? WHERE key = ?').run(JSON.stringify(value), key); });
        return json(res, 200, config());
      }
      throw fail(404, '接口不存在');
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (!error.status) console.error('[server]', error.message);
      json(res, error.status || 500, { error: error.status ? error.message : '服务暂时不可用，请稍后重试' });
    }
  });
  server.on('close', () => db.close());
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  return server;
}
