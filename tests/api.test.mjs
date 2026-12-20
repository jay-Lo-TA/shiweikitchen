import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';

async function fixture(t, options = {}) {
  const server = createApp({ dbPath: ':memory:', env: {}, demoMode: true, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, { method = 'GET', body, token, cookie, headers = {} } = {}) {
    const response = await fetch(base + path, {
      method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie'), headers: response.headers };
  }
  async function login(nickname = '测试食客') {
    const response = await request('/api/auth/demo', { method: 'POST', body: { nickname, consent: true } });
    assert.equal(response.status, 200);
    return response.data;
  }
  async function admin() {
    const response = await request('/api/admin/login', { method: 'POST', body: { username: 'admin', password: 'Shiwei2026!' } });
    assert.equal(response.status, 200);
    return response.cookie.split(';')[0];
  }
  return { server, request, login, admin, base };
}

const delivery = { deliveryName: '林女士', deliveryPhone: '13800138000', deliveryAddress: '上海市静安区测试路 12 号 302', note: '少放辣椒' };
const orderBody = (key = 'request-first', quantity = 1) => ({ ...delivery, items: [{ productId: 'chicken', quantity }], idempotencyKey: key });

test('餐品公开浏览，管理和订单需要各自有效身份', async (t) => {
  const { request, login } = await fixture(t);
  assert.equal((await request('/api/config')).data.paymentMode, '微信支付');
  const products = await request('/api/products');
  assert.equal(products.data.length, 4);
  assert.equal(products.data[0].price, 32);
  assert.equal((await request('/api/orders')).status, 401);
  assert.equal((await request('/api/admin/orders')).status, 401);
  const { token } = await login();
  assert.equal((await request('/api/admin/orders', { token })).status, 401);
  assert.equal((await request('/api/me', { token })).data.nickname, '测试食客');
  await request('/api/auth/logout', { method: 'POST', token });
  assert.equal((await request('/api/me', { token })).status, 401);
});

test('登录要求同意；相同演示昵称无法冒用另一用户身份', async (t) => {
  const { request, login } = await fixture(t);
  assert.equal((await request('/api/auth/demo', { method: 'POST', body: { nickname: '测试' } })).status, 400);
  const first = await login('同名用户');
  const second = await login('同名用户');
  assert.notEqual(first.user.id, second.user.id);
});

test('服务端计价并计入配送费，幂等重试不会重复扣库存', async (t) => {
  const { request, login } = await fixture(t);
  const { token } = await login();
  const body = { ...orderBody(), price: 0.01, total: 0.01, deliveryFee: 0 };
  const first = await request('/api/orders', { method: 'POST', token, body });
  assert.equal(first.status, 201);
  assert.equal(first.data.subtotal, 32);
  assert.equal(first.data.deliveryFee, 5);
  assert.equal(first.data.total, 37);
  assert.equal(first.data.status, 'unpaid');
  const repeated = await request('/api/orders', { method: 'POST', token, body });
  assert.equal(repeated.data.id, first.data.id);
  assert.equal((await request('/api/products/chicken')).data.stock, 29);
  assert.equal((await request('/api/orders', { token })).data.length, 1);
});

test('同一幂等编号仅重放相同配送信息和归一化餐品，变更不得静默复用原单', async (t) => {
  const { request, login } = await fixture(t);
  const { token } = await login();
  const body = { ...orderBody(), items: [{ productId: 'chicken', quantity: 2 }, { productId: 'beef', quantity: 1 }] };
  const original = await request('/api/orders', { method: 'POST', token, body });
  assert.equal(original.status, 201);
  const equivalent = await request('/api/orders', { method: 'POST', token, body: {
    ...body, deliveryName: ` ${body.deliveryName} `, note: ` ${body.note} `,
    items: [{ productId: 'beef', quantity: 1 }, { productId: 'chicken', quantity: 1 }, { productId: 'chicken', quantity: 1 }],
  } });
  assert.equal(equivalent.status, 201);
  assert.equal(equivalent.data.id, original.data.id);
  for (const change of [
    { deliveryAddress: '上海市静安区另一条路 88 号 101' },
    { deliveryName: '王女士' }, { deliveryPhone: '13900139000' }, { note: '新备注' },
    { items: [{ productId: 'chicken', quantity: 1 }, { productId: 'beef', quantity: 1 }] },
    { items: [{ productId: 'rice', quantity: 2 }, { productId: 'beef', quantity: 1 }] },
  ]) {
    const rejected = await request('/api/orders', { method: 'POST', token, body: { ...body, ...change } });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.data.error, '该请求已创建订单，请到我的订单确认原配送信息后付款');
  }
  assert.equal((await request('/api/products/chicken')).data.stock, 28);
  assert.equal((await request('/api/products/beef')).data.stock, 19);
  assert.equal((await request('/api/products/rice')).data.stock, 30);
  const orders = (await request('/api/orders', { token })).data;
  assert.equal(orders.length, 1);
  assert.equal(orders[0].deliveryAddress, body.deliveryAddress);
});

test('数量、起送金额、配送信息和库存校验失败不会部分扣库存', async (t) => {
  const { request, login } = await fixture(t);
  const { token } = await login();
  const cases = [
    { ...orderBody(), items: [{ productId: 'chicken', quantity: -1 }] },
    { ...orderBody(), items: [{ productId: 'chicken', quantity: 1.5 }] },
    { ...orderBody(), items: [{ productId: 'lotus', quantity: 1 }] },
    { ...orderBody(), deliveryPhone: '123' },
    { ...orderBody(), deliveryAddress: '家' },
    { ...orderBody(), items: [{ productId: 'chicken', quantity: 1 }, { productId: 'beef', quantity: 21 }] },
  ];
  for (const body of cases) {
    const result = await request('/api/orders', { method: 'POST', token, body });
    assert.ok([400, 409].includes(result.status), JSON.stringify(result));
  }
  assert.equal((await request('/api/products/chicken')).data.stock, 30);
  assert.equal((await request('/api/orders', { token })).data.length, 0);
});

test('库存竞争只有一笔成功，未付款取消仅退还一次库存', async (t) => {
  const { request, login, admin } = await fixture(t);
  const { token } = await login();
  const cookie = await admin();
  const product = (await request('/api/products/chicken')).data;
  await request('/api/admin/products/chicken', { method: 'PUT', cookie, body: { ...product, stock: 1 } });
  const attempts = await Promise.all(['request-A', 'request-B'].map((key) => request('/api/orders', { method: 'POST', token, body: orderBody(key) })));
  assert.deepEqual(attempts.map((response) => response.status).sort(), [201, 409]);
  const order = attempts.find((response) => response.status === 201).data;
  assert.equal((await request('/api/products/chicken')).data.stock, 0);
  assert.equal((await request(`/api/orders/${order.id}/cancel`, { method: 'POST', token })).status, 200);
  assert.equal((await request(`/api/orders/${order.id}/cancel`, { method: 'POST', token })).status, 409);
  assert.equal((await request('/api/products/chicken')).data.stock, 1);
});

test('订单隔离、模拟付款幂等、已付款禁止取消、管理状态不可跳步', async (t) => {
  const { request, login, admin } = await fixture(t);
  const first = await login(); const second = await login(); const cookie = await admin();
  const order = (await request('/api/orders', { method: 'POST', token: first.token, body: orderBody() })).data;
  assert.equal((await request(`/api/orders/${order.id}`, { token: second.token })).status, 404);
  assert.equal((await request(`/api/orders/${order.id}/demo-pay`, { method: 'POST', token: second.token })).status, 404);
  assert.equal((await request(`/api/orders/${order.id}/pay`, { method: 'POST', token: first.token })).data.mode, 'demo');
  const paid = await request(`/api/orders/${order.id}/demo-pay`, { method: 'POST', token: first.token });
  assert.equal(paid.data.status, 'pending');
  assert.equal(paid.data.paymentStatus, 'paid');
  assert.equal((await request(`/api/orders/${order.id}/demo-pay`, { method: 'POST', token: first.token })).status, 200);
  assert.equal((await request(`/api/orders/${order.id}/cancel`, { method: 'POST', token: first.token })).status, 409);
  assert.equal((await request(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie, body: { status: 'cancelled' } })).status, 409);
  assert.equal((await request(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie, body: { status: 'completed' } })).status, 409);
  for (const status of ['preparing', 'delivering', 'completed']) {
    assert.equal((await request(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie, body: { status } })).data.status, status);
  }
  const overview = (await request('/api/admin/overview', { cookie })).data;
  assert.equal(overview.revenue, 37);
  assert.equal(overview.orderCount, 1);
  assert.equal(overview.userCount, 2);
  assert.equal(overview.pendingCount, 0);
});

test('后台密码、Cookie 属性、跨站请求、JSON 与金额检查', async (t) => {
  const { request, base } = await fixture(t);
  const wrong = await request('/api/admin/login', { method: 'POST', body: { username: 'admin', password: 'wrong' } });
  assert.equal(wrong.status, 401);
  const loggedIn = await request('/api/admin/login', { method: 'POST', body: { username: 'admin', password: 'Shiwei2026!' } });
  assert.match(loggedIn.cookie, /HttpOnly; SameSite=Strict/);
  const cookie = loggedIn.cookie.split(';')[0];
  assert.equal((await request('/api/admin/config', { method: 'PUT', cookie, body: { brand: '新店名' }, headers: { Origin: 'https://other.example' } })).status, 403);
  assert.equal((await request('/api/admin/config', { method: 'PUT', cookie, body: { deliveryFee: 0.001 } })).status, 400);
  assert.equal((await request('/api/admin/config', { method: 'PUT', cookie, body: { minimumOrder: -1 } })).status, 400);
  const config = await request('/api/admin/config', { method: 'PUT', cookie, body: { brand: '巷里食铺', deliveryFee: 3.5, minimumOrder: 15 } });
  assert.equal(config.data.brand, '巷里食铺');
  assert.equal(config.data.deliveryFee, 3.5);
  const raw = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(raw.status, 415);
  const invalid = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(invalid.status, 400);
  const big = await request('/api/admin/config', { method: 'PUT', cookie, body: { brand: 'a'.repeat(70000) } });
  assert.equal(big.status, 413);
  await request('/api/admin/logout', { method: 'POST', cookie });
  assert.equal((await request('/api/admin/overview', { cookie })).status, 401);
});

test('下架餐品不能购买；后台新增和配置经持久化保存', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'shiwei-api-'));
  const dbPath = join(dir, 'store.sqlite');
  const one = await fixture(t, { dbPath });
  const cookie = await one.admin(); const { token } = await one.login();
  const product = (await one.request('/api/products/chicken')).data;
  assert.equal((await one.request('/api/admin/products/chicken', { method: 'PUT', cookie, body: { ...product, active: false } })).status, 200);
  assert.equal((await one.request('/api/products/chicken')).status, 404);
  assert.equal((await one.request('/api/orders', { method: 'POST', token, body: orderBody() })).status, 409);
  const added = await one.request('/api/admin/products', { method: 'POST', cookie, body: { ...product, name: '新品手撕鸡' } });
  assert.equal(added.status, 201);
  await one.request('/api/admin/config', { method: 'PUT', cookie, body: { brand: '测试门店' } });
  const two = await fixture(t, { dbPath });
  // after hooks run in registration order. Close both servers before deleting SQLite on Windows.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal((await two.request('/api/config')).data.brand, '测试门店');
  assert.ok((await two.request('/api/products')).data.some((entry) => entry.name === '新品手撕鸡'));
});

test('生产环境拒绝模拟模式、缺失凭据和默认弱密码', () => {
  assert.throws(() => createApp({ environment: 'production', dbPath: ':memory:', demoMode: true, env: {} }), /DEMO_MODE/);
  assert.throws(() => createApp({ environment: 'production', dbPath: ':memory:', demoMode: false, env: {} }), /ADMIN_PASSWORD/);
  assert.throws(() => createApp({ environment: 'production', dbPath: ':memory:', demoMode: false, adminPassword: 'a-long-independent-password', env: {} }), /PUBLIC_ORIGIN/);
  assert.throws(() => createApp({ environment: 'production', dbPath: ':memory:', demoMode: false, adminPassword: 'a-long-independent-password', publicOrigin: 'https://example.com/path', env: {} }), /PUBLIC_ORIGIN/);
});

test('真实微信登录仅信任服务端换取的 openid；模拟入口关闭', async (t) => {
  let exchanges = 0;
  const { request } = await fixture(t, {
    demoMode: false, wxAppid: 'wx-test', wxSecret: 'server-secret',
    fetchImpl: async (url) => { exchanges++; assert.ok(String(url).startsWith('https://api.weixin.qq.com/sns/jscode2session?')); return Response.json({ openid: 'server-verified-openid', session_key: 'private-session-key' }); },
  });
  assert.equal((await request('/api/auth/demo', { method: 'POST', body: { consent: true } })).status, 404);
  const first = await request('/api/auth/wechat', { method: 'POST', body: { code: 'valid-code', openid: 'forged-openid', consent: true, nickname: '微信用户' } });
  const second = await request('/api/auth/wechat', { method: 'POST', body: { code: 'new-code', consent: true, nickname: '微信用户' } });
  assert.equal(first.data.user.id, second.data.user.id);
  assert.equal(exchanges, 2);
  assert.ok(!JSON.stringify(first.data).includes('openid'));
  assert.ok(!JSON.stringify(first.data).includes('session_key'));
  const order = (await request('/api/orders', { method: 'POST', token: first.data.token, body: orderBody() })).data;
  assert.equal((await request(`/api/orders/${order.id}/demo-pay`, { method: 'POST', token: first.data.token })).status, 404);
});

test('支付回调金额与付款人核对、重复回调幂等、取消必须先微信关单', async (t) => {
  let closeCount = 0;
  let payment;
  const paymentProvider = {
    createPayment: async ({ order, openid }) => {
      assert.equal(order.totalCents, 3700);
      assert.equal(openid, 'wx-openid');
      return { timeStamp: '123', nonceStr: 'nonce', package: 'prepay_id=test', signType: 'RSA', paySign: 'signature' };
    },
    decryptNotification: () => payment,
    closeOrder: async () => { closeCount++; },
  };
  const { request } = await fixture(t, {
    demoMode: false, wxAppid: 'wx-test', wxSecret: 'secret', env: { MCH_ID: 'mch-test' }, paymentProvider,
    fetchImpl: async () => Response.json({ openid: 'wx-openid' }),
  });
  const auth = await request('/api/auth/wechat', { method: 'POST', body: { consent: true, code: 'wxcode', nickname: '测试' } });
  const token = auth.data.token;
  const order = (await request('/api/orders', { method: 'POST', token, body: orderBody() })).data;
  assert.equal((await request(`/api/orders/${order.id}/pay`, { method: 'POST', token })).data.mode, 'wechat');
  payment = { appid: 'wx-test', mchid: 'mch-test', trade_state: 'SUCCESS', out_trade_no: order.id, transaction_id: 'wx-tx-1', amount: { total: 1, currency: 'CNY' }, payer: { openid: 'wx-openid' } };
  assert.equal((await request('/api/payments/wechat/notify', { method: 'POST', body: {} })).status, 400);
  assert.equal((await request(`/api/orders/${order.id}`, { token })).data.status, 'unpaid');
  payment.amount.total = 3700;
  assert.equal((await request('/api/payments/wechat/notify', { method: 'POST', body: {} })).status, 200);
  assert.equal((await request('/api/payments/wechat/notify', { method: 'POST', body: {} })).status, 200);
  assert.equal((await request(`/api/orders/${order.id}`, { token })).data.paymentStatus, 'paid');
  const unpaid = (await request('/api/orders', { method: 'POST', token, body: orderBody('request-second') })).data;
  await request(`/api/orders/${unpaid.id}/pay`, { method: 'POST', token });
  assert.equal((await request(`/api/orders/${unpaid.id}/cancel`, { method: 'POST', token })).status, 200);
  assert.equal(closeCount, 1);
  assert.equal((await request('/api/products/chicken')).data.stock, 29);
});

test('关单结果不明时保留库存；独立查单确认已付或已关闭后才更新状态', async (t) => {
  let queryResult;
  const provider = {
    createPayment: async () => ({ package: 'prepay_id=example' }),
    closeOrder: async () => { throw Object.assign(new Error('关单结果未知'), { status: 502 }); },
    queryOrder: async () => queryResult,
  };
  const { request } = await fixture(t, { demoMode: false, wxAppid: 'wx-test', wxSecret: 'secret', env: { MCH_ID: 'mch-test' }, paymentProvider: provider, fetchImpl: async () => Response.json({ openid: 'wx-openid' }) });
  const token = (await request('/api/auth/wechat', { method: 'POST', body: { consent: true, code: 'code', nickname: '测试' } })).data.token;
  const first = (await request('/api/orders', { method: 'POST', token, body: orderBody() })).data;
  await request(`/api/orders/${first.id}/pay`, { method: 'POST', token });
  queryResult = { trade_state: 'NOTPAY' };
  assert.equal((await request(`/api/orders/${first.id}/cancel`, { method: 'POST', token })).status, 502);
  assert.equal((await request('/api/products/chicken')).data.stock, 29);
  queryResult = { out_trade_no: first.id, appid: 'wx-test', mchid: 'mch-test', trade_state: 'SUCCESS', transaction_id: 'paid-before-close', amount: { total: 3700, currency: 'CNY' }, payer: { openid: 'wx-openid' } };
  assert.equal((await request(`/api/orders/${first.id}/cancel`, { method: 'POST', token })).status, 409);
  assert.equal((await request(`/api/orders/${first.id}`, { token })).data.paymentStatus, 'paid');
  assert.equal((await request('/api/products/chicken')).data.stock, 29);
  const second = (await request('/api/orders', { method: 'POST', token, body: orderBody('request-second') })).data;
  await request(`/api/orders/${second.id}/pay`, { method: 'POST', token });
  queryResult = { trade_state: 'CLOSED', out_trade_no: second.id, appid: 'wx-test', mchid: 'mch-test' };
  assert.equal((await request(`/api/orders/${second.id}/cancel`, { method: 'POST', token })).status, 200);
  assert.equal((await request('/api/products/chicken')).data.stock, 29);
});

test('配置不能改支付方式或开启模拟，静态访问不能读取项目源码和环境文件', async (t) => {
  const { request, admin, base } = await fixture(t);
  const cookie = await admin();
  const saved = await request('/api/admin/config', { method: 'PUT', cookie, body: { demo: false, paymentMode: '任意支付', WX_SECRET: 'bad', deliveryFee: 2.99 } });
  assert.equal(saved.data.demo, true);
  assert.equal(saved.data.paymentMode, '微信支付');
  assert.equal(saved.data.deliveryFee, 2.99);
  assert.equal(saved.data.WX_SECRET, undefined);
  for (const path of ['/server/app.mjs', '/.env.example', '/assets/%2e%2e%2f%2e%2e%2fserver/app.mjs', '/assets/%2e%2e%2f%2e%2e%2f.env.example']) {
    const response = await fetch(base + path);
    assert.ok([403, 404].includes(response.status), `${path}: ${response.status}`);
    const body = await response.text();
    assert.ok(!body.includes('WX_SECRET='));
    assert.ok(!body.includes('function createApp'));
  }
});
