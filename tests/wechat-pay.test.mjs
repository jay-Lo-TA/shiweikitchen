import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createCipheriv, sign, verify } from 'node:crypto';
import { createWechatPay } from '../server/wechat-pay.mjs';

const merchant = generateKeyPairSync('rsa', { modulusLength: 2048 });
const platform = generateKeyPairSync('rsa', { modulusLength: 2048 });
const apiV3Key = '0123456789abcdef0123456789abcdef';
const timestamp = String(Math.floor(Date.now() / 1000));
const fixedNow = Number(timestamp) * 1000;
const options = {
  appid: 'wx-example', mchId: 'mch-example', serialNo: 'MERCHANT_SERIAL',
  privateKey: merchant.privateKey, apiV3Key, platformPublicKey: platform.publicKey,
  platformSerial: 'PUB_KEY_ID_EXAMPLE', notifyUrl: 'https://example.com/api/payments/wechat/notify', now: () => fixedNow,
};

function signedHeaders(raw, changes = {}) {
  return {
    'wechatpay-timestamp': timestamp, 'wechatpay-nonce': 'response-nonce',
    'wechatpay-serial': options.platformSerial,
    'wechatpay-signature': sign('RSA-SHA256', Buffer.from(`${timestamp}\nresponse-nonce\n${raw}\n`), platform.privateKey).toString('base64'),
    ...changes,
  };
}

function encryptedEvent(payment) {
  const nonce = 'abcdefghijkl';
  const associated = 'transaction';
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(apiV3Key), Buffer.from(nonce));
  cipher.setAAD(Buffer.from(associated));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payment)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ event_type: 'TRANSACTION.SUCCESS', resource: { algorithm: 'AEAD_AES_256_GCM', nonce, associated_data: associated, ciphertext: encrypted.toString('base64') } });
}

test('JSAPI 下单请求签名、金额与小程序调起支付签名正确', async () => {
  const provider = createWechatPay({ ...options, fetchImpl: async (url, request) => {
    assert.equal(url, 'https://api.mch.weixin.qq.com/v3/pay/transactions/jsapi');
    const auth = Object.fromEntries([...request.headers.Authorization.matchAll(/(\w+)="([^"]+)"/g)].map((match) => [match[1], match[2]]));
    assert.equal(auth.mchid, 'mch-example');
    const message = `POST\n/v3/pay/transactions/jsapi\n${auth.timestamp}\n${auth.nonce_str}\n${request.body}\n`;
    assert.ok(verify('RSA-SHA256', Buffer.from(message), merchant.publicKey, Buffer.from(auth.signature, 'base64')));
    const body = JSON.parse(request.body);
    assert.deepEqual(body.amount, { total: 3700, currency: 'CNY' });
    assert.deepEqual(body.payer, { openid: 'trusted-openid' });
    assert.equal(body.notify_url, options.notifyUrl);
    const raw = JSON.stringify({ prepay_id: 'verified-prepay' });
    return new Response(raw, { status: 200, headers: signedHeaders(raw) });
  } });
  const payment = await provider.createPayment({ order: { id: 'SW123', totalCents: 3700, paymentDescription: '测试餐品订单' }, openid: 'trusted-openid' });
  assert.equal(payment.package, 'prepay_id=verified-prepay');
  assert.equal(payment.signType, 'RSA');
  assert.ok(verify('RSA-SHA256', Buffer.from(`${options.appid}\n${payment.timeStamp}\n${payment.nonceStr}\n${payment.package}\n`), merchant.publicKey, Buffer.from(payment.paySign, 'base64')));
});

test('支付应答被篡改时拒绝返回支付凭据', async () => {
  const original = JSON.stringify({ prepay_id: 'original' });
  const provider = createWechatPay({ ...options, fetchImpl: async () => new Response('{"prepay_id":"forged"}', { headers: signedHeaders(original) }) });
  await assert.rejects(provider.createPayment({ order: { id: 'SW123', totalCents: 3700, paymentDescription: '订单' }, openid: 'trusted-openid' }), /签名校验失败/);
});

test('204 关单成功仍须验签，查单签名覆盖完整路径和查询参数', async () => {
  const unsigned = createWechatPay({ ...options, fetchImpl: async () => new Response(null, { status: 204 }) });
  await assert.rejects(unsigned.closeOrder('SW123'), /签名信息不完整/);
  const provider = createWechatPay({ ...options, fetchImpl: async (url, request) => {
    const path = new URL(url).pathname + new URL(url).search;
    const auth = Object.fromEntries([...request.headers.Authorization.matchAll(/(\w+)="([^"]+)"/g)].map((match) => [match[1], match[2]]));
    assert.ok(verify('RSA-SHA256', Buffer.from(`${request.method}\n${path}\n${auth.timestamp}\n${auth.nonce_str}\n${request.body || ''}\n`), merchant.publicKey, Buffer.from(auth.signature, 'base64')));
    if (request.method === 'POST') return new Response(null, { status: 204, headers: signedHeaders('') });
    assert.equal(path, '/v3/pay/transactions/out-trade-no/SW123?mchid=mch-example');
    const raw = JSON.stringify({ trade_state: 'CLOSED', out_trade_no: 'SW123' });
    return new Response(raw, { headers: signedHeaders(raw) });
  } });
  assert.deepEqual(await provider.closeOrder('SW123'), {});
  assert.equal((await provider.queryOrder('SW123')).trade_state, 'CLOSED');
});

test('通知先验签再 AES-GCM 解密，拒绝改动、错误序列号、重放和认证标签', () => {
  const provider = createWechatPay(options);
  const payment = { out_trade_no: 'SW123', transaction_id: 'wx-tx', amount: { total: 3700 } };
  const raw = encryptedEvent(payment);
  assert.deepEqual(provider.decryptNotification(signedHeaders(raw), raw), payment);
  assert.throws(() => provider.decryptNotification(signedHeaders(raw), raw + ' '), /签名校验失败/);
  assert.throws(() => provider.decryptNotification(signedHeaders(raw, { 'wechatpay-serial': 'WRONG' }), raw), /序列号不匹配/);
  assert.throws(() => provider.decryptNotification(signedHeaders(raw, { 'wechatpay-timestamp': String(Number(timestamp) - 600) }), raw), /已过期/);
  const tampered = JSON.parse(raw);
  tampered.resource.ciphertext = Buffer.alloc(40, 0).toString('base64');
  const wrong = JSON.stringify(tampered);
  assert.throws(() => provider.decryptNotification(signedHeaders(wrong), wrong), /解密失败/);
});
