import { randomBytes, sign, verify, createDecipheriv } from 'node:crypto';

// 微信支付 API v3：请求签名、应答验签、通知验签及 AES-256-GCM 解密。
// https://pay.wechatpay.cn/doc/v3/merchant/4012791856
// https://pay.wechatpay.cn/doc/v3/merchant/4012071382
export function createWechatPay(options) {
  const {
    appid, mchId, serialNo, privateKey, apiV3Key,
    platformPublicKey, platformSerial, notifyUrl,
    fetchImpl = fetch, now = Date.now,
  } = options;
  const fail = (message, status = 502) => Object.assign(new Error(message), { status });
  const rsaSign = (message) => sign('RSA-SHA256', Buffer.from(message), privateKey).toString('base64');
  function verifyMessage(headers, raw) {
    const read = (key) => headers.get ? headers.get(key) : headers[key.toLowerCase()];
    const timestamp = read('Wechatpay-Timestamp');
    const nonce = read('Wechatpay-Nonce');
    const signature = read('Wechatpay-Signature');
    const serial = read('Wechatpay-Serial');
    if (!timestamp || !/^\d+$/.test(timestamp) || !nonce || !signature || serial !== platformSerial) {
      throw fail('微信支付签名信息不完整或公钥序列号不匹配', 400);
    }
    if (Math.abs(now() / 1000 - Number(timestamp)) > 300) throw fail('微信支付通知或应答已过期', 400);
    if (!verify('RSA-SHA256', Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`), platformPublicKey, Buffer.from(signature, 'base64'))) {
      throw fail('微信支付签名校验失败', 400);
    }
  }
  async function request(method, path, payload) {
    const body = payload ? JSON.stringify(payload) : '';
    const timestamp = String(Math.floor(now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const signature = rsaSign(`${method}\n${path}\n${timestamp}\n${nonce}\n${body}\n`);
    const response = await fetchImpl(`https://api.mch.weixin.qq.com${path}`, {
      method,
      headers: {
        Authorization: `WECHATPAY2-SHA256-RSA2048 mchid="${mchId}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${serialNo}",signature="${signature}"`,
        Accept: 'application/json', 'Content-Type': 'application/json',
        'Wechatpay-Serial': platformSerial,
      },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(10000),
    });
    const raw = await response.text();
    // 包括 204 关单应答在内的成功响应都必须验签。
    // 非成功应答可能不含签名，只可用来报告错误，不据此变更付款状态。
    if (response.ok || response.headers.get('Wechatpay-Signature')) verifyMessage(response.headers, raw);
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch { throw fail('微信支付返回格式异常'); }
    if (!response.ok) {
      const error = fail('微信支付请求失败，请稍后重试');
      error.providerCode = data.code;
      throw error;
    }
    return data;
  }
  return {
    async createPayment({ order, openid }) {
      const data = await request('POST', '/v3/pay/transactions/jsapi', {
        appid, mchid: mchId, description: order.paymentDescription,
        out_trade_no: order.id, notify_url: notifyUrl,
        amount: { total: order.totalCents, currency: 'CNY' },
        payer: { openid },
      });
      if (typeof data.prepay_id !== 'string' || !data.prepay_id) throw fail('微信支付未返回预支付凭证');
      const timeStamp = String(Math.floor(now() / 1000));
      const nonceStr = randomBytes(16).toString('hex');
      const packageValue = `prepay_id=${data.prepay_id}`;
      return {
        timeStamp, nonceStr, package: packageValue, signType: 'RSA',
        paySign: rsaSign(`${appid}\n${timeStamp}\n${nonceStr}\n${packageValue}\n`),
      };
    },
    closeOrder(orderId) {
      return request('POST', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderId)}/close`, { mchid: mchId });
    },
    queryOrder(orderId) {
      return request('GET', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderId)}?mchid=${encodeURIComponent(mchId)}`);
    },
    decryptNotification(headers, raw) {
      verifyMessage(headers, raw);
      let event;
      try { event = JSON.parse(raw); } catch { throw fail('微信支付通知格式错误', 400); }
      if (event.event_type !== 'TRANSACTION.SUCCESS' || event.resource?.algorithm !== 'AEAD_AES_256_GCM') {
        throw fail('微信支付通知类型错误', 400);
      }
      try {
        const resource = event.resource;
        const encrypted = Buffer.from(resource.ciphertext, 'base64');
        if (encrypted.length < 17) throw new Error('invalid ciphertext');
        const decipher = createDecipheriv('aes-256-gcm', Buffer.from(apiV3Key), Buffer.from(resource.nonce));
        decipher.setAuthTag(encrypted.subarray(-16));
        decipher.setAAD(Buffer.from(resource.associated_data || ''));
        return JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]).toString('utf8'));
      } catch { throw fail('微信支付通知解密失败', 400); }
    },
  };
}
