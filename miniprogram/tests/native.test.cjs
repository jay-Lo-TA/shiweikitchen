const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')

const pageSource = fs.readFileSync(path.join(__dirname, '../pages/index/index.js'), 'utf8')
const pageTemplate = fs.readFileSync(path.join(__dirname, '../pages/index/index.wxml'), 'utf8')

test('WXML 条件使用动态绑定，首页不会误显示购物袋、详情或登录弹层', () => {
  const conditions = [...pageTemplate.matchAll(/wx:(?:if|elif)="([^"]*)"/g)]
  assert.ok(conditions.length > 0)
  for (const [, expression] of conditions) {
    assert.match(expression, /^\{\{[\s\S]+\}\}$/, expression)
  }
  const evaluate = expression => vm.runInNewContext(expression.slice(2, -2), {
    tab: 'menu', dialog: '', bagCount: 0, detail: null, loading: false, products: [], error: ''
  })
  for (const className of ['detail-backdrop', 'sheet-backdrop', 'bag-dock']) {
    const expression = pageTemplate.match(new RegExp('wx:if="([^"]*)" class="' + className))[1]
    assert.equal(Boolean(evaluate(expression)), false, className)
  }
})
const products = [
  { id: 'chicken', name: '葱油手撕鸡', price: 32, stock: 2, category: '招牌卤味', image: '/assets/chicken.jpg' },
  { id: 'lotus', name: '桂花糯米藕', price: 18, stock: 3, category: '清爽小菜', image: '/assets/lotus.jpg' }
]

function harness(options = {}) {
  let definition
  const calls = []
  const storage = new Map()
  const api = async (url, method, body) => {
    calls.push({ url, method, body })
    if (options.request) return options.request(url, method, body)
    if (url === '/api/config') return { brand: '拾味', deliveryFee: 5, minimumOrder: 20, demo: true }
    if (url === '/api/products') return products
    if (url === '/api/orders') return options.orders || []
    return {}
  }
  const wx = {
    getWindowInfo: () => ({ statusBarHeight: 44, windowWidth: 390 }),
    getAccountInfoSync: () => ({ miniProgram: { envVersion: options.envVersion || 'develop' } }),
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
    requestPayment: payment => {
      calls.push({ payment })
      if (options.paymentCancelled) payment.fail({ errMsg: 'requestPayment:fail cancel' })
      else payment.success({})
    },
    showModal: modal => { calls.push({ modal }); modal.success({ confirm: true }) },
    login: login => { calls.push({ login: true }); login.success({ code: 'wechat-code' }) },
    pageScrollTo() {}, stopPullDownRefresh() {}
  }
  const context = {
    Page: value => { definition = value }, wx,
    require: name => name.endsWith('/config') ? { apiBase: options.apiBase || 'http://127.0.0.1:3000', demoMode: true } : { request: api, imageUrl: value => value, TOKEN_KEY: 'token' },
    setTimeout: () => 0, clearTimeout() {}, console
  }
  vm.runInNewContext(pageSource, context)
  const page = { ...definition, data: structuredClone(definition.data), setData(value) { Object.assign(this.data, value) } }
  page.setData({ products: structuredClone(products), config: { brand: '拾味', deliveryFee: 5, minimumOrder: 20 } })
  return { page, calls, storage }
}

test('环形相册从末项回到首项，分类切换回到第一项', () => {
  const { page } = harness()
  page.refreshCatalog()
  page.previous()
  assert.equal(page.data.current, 1)
  page.next()
  assert.equal(page.data.current, 0)
  page.selectCategory({ currentTarget: { dataset: { category: '清爽小菜' } } })
  assert.equal(page.data.cards.length, 1)
  assert.equal(page.data.cards[0].id, 'lotus')
  assert.equal(page.data.current, 0)
})

test('购物袋限制库存，并正确计算小计、配送费与起送差额', () => {
  const { page, storage } = harness()
  assert.equal(page.addItem('lotus', 1), true)
  assert.equal(page.data.subtotal, '18.00')
  assert.equal(page.data.total, '23.00')
  assert.equal(page.data.minimumMissing, 2)
  assert.equal(page.addItem('chicken', 3), false)
  assert.equal(page.data.bagCount, 1)
  assert.equal(page.addItem('chicken', 2), true)
  assert.equal(page.data.subtotal, '82.00')
  assert.equal(page.data.total, '87.00')
  assert.equal(storage.get('shiwei_bag').chicken, 2)
})

test('达到起送金额后才进入登录或配送信息页', () => {
  const { page } = harness()
  page.addItem('lotus', 1)
  page.checkout()
  assert.equal(page.data.dialog, '')
  page.addItem('chicken', 1)
  page.checkout()
  assert.equal(page.data.dialog, 'login')
  assert.equal(page.returnDialog, 'checkout')
  page.setData({ user: { id: 'u1' } })
  page.checkout()
  assert.equal(page.data.dialog, 'checkout')
})

test('库存超过99时，购物袋与详情仍遵守单品最多99份', () => {
  const { page } = harness()
  const product = { ...products[0], stock: 500 }
  page.setData({ products: [product], detail: product, detailQuantity: 99 })
  page.changeDetailQuantity({ currentTarget: { dataset: { delta: 1 } } })
  assert.equal(page.data.detailQuantity, 99)
  assert.equal(page.addItem('chicken', 99), true)
  assert.equal(page.data.bagItems[0].maxQuantity, 99)
  assert.equal(page.data.detailRemaining, 0)
  assert.equal(page.addItem('chicken', 1), false)
  assert.equal(page.data.bag.chicken, 99)
  assert.match(page.data.toast, /99/)
  page.setData({ bag: { chicken: 500 } })
  page.updateBag()
  assert.equal(page.data.bag.chicken, 99)
})

test('提交网络结果不明时提示核实订单，修改信息和购物袋也不自动更换幂等key', async () => {
  const { page, calls } = harness({ request: async (url, method) => {
    if (url === '/api/orders' && method === 'POST') throw new Error('网络中断')
    return []
  } })
  page.setData({ user: { id: 'u1' }, deliveryName: '测试食客', deliveryPhone: '13800138000', deliveryAddress: '测试街道一号楼 101 室' })
  page.addItem('chicken', 1)
  await page.submitOrder()
  const firstKey = page.orderKey
  assert.ok(firstKey)
  assert.match(calls.find(call => call.modal).modal.content, /核实/)
  assert.equal(page.data.tab, 'orders')
  page.onField({ currentTarget: { dataset: { field: 'deliveryAddress' } }, detail: { value: '测试街道二号楼 102 室' } })
  page.addItem('chicken', 1)
  page.changeBag({ currentTarget: { dataset: { id: 'chicken', delta: -1 } } })
  assert.equal(page.orderKey, firstKey)
  await page.submitOrder()
  const submits = calls.filter(call => call.url === '/api/orders' && call.method === 'POST')
  assert.equal(submits[0].body.idempotencyKey, submits[1].body.idempotencyKey)
})

test('未同意隐私说明时，不请求微信凭证或注册接口', async () => {
  const { page, calls } = harness()
  page.setData({ nickname: '小林', consent: false })
  await page.login({ currentTarget: { dataset: { mode: 'wechat' } } })
  assert.equal(calls.length, 0)
  assert.match(page.data.toast, /隐私/)
})

test('正式版禁用演示入口，且拒绝未配置 HTTPS 的接口地址', async () => {
  const { page, calls } = harness({ envVersion: 'release' })
  page.onLoad()
  await Promise.resolve()
  assert.equal(page.data.demoAvailable, false)
  assert.equal(page.data.loading, false)
  assert.equal(calls.length, 0)
  assert.ok(page.data.error)
})

test('无效收货手机号和地址不会提交订单', async () => {
  const { page, calls } = harness()
  page.addItem('chicken', 1)
  page.setData({ user: { id: 'u1' }, deliveryName: '小林', deliveryPhone: '123', deliveryAddress: '一号' })
  await page.submitOrder()
  assert.equal(calls.length, 0)
  assert.match(page.data.toast, /手机/)
})

test('微信支付回调成功后，仍以服务端支付状态决定是否显示到账', async () => {
  const unpaid = { id: 'o1', status: 'unpaid', paymentStatus: 'unpaid', total: 37, createdAt: new Date().toISOString(), items: [] }
  const { page, calls } = harness({ request: async url => url.endsWith('/pay') ? { mode: 'wechat', payment: { nonceStr: 'n', package: 'prepay_id=p' } } : [unpaid] })
  page.setData({ user: { id: 'u1' } })
  await page.payOrderById('o1')
  assert.equal(calls.filter(call => call.payment).length, 1)
  assert.equal(page.data.orders[0].paymentStatus, 'unpaid')
  assert.match(page.data.toast, /确认中/)
})

test('非开发版即使服务端返回演示支付，也不会模拟扣款', async () => {
  const { page, calls } = harness({ request: async url => url.endsWith('/pay') ? { mode: 'demo' } : [] })
  page.setData({ user: { id: 'u1' }, demoAvailable: false })
  await page.payOrderById('o1')
  assert.equal(calls.filter(call => call.url && call.url.endsWith('/demo-pay')).length, 0)
  assert.equal(calls.filter(call => call.modal).length, 0)
})

test('演示支付必须明确确认，然后重新读取服务端订单', async () => {
  let paid = false
  const { page, calls } = harness({ request: async url => {
    if (url.endsWith('/demo-pay')) { paid = true; return {} }
    if (url.endsWith('/pay')) return { mode: 'demo' }
    return [{ id: 'o1', status: paid ? 'pending' : 'unpaid', paymentStatus: paid ? 'paid' : 'unpaid', total: 37, createdAt: new Date().toISOString(), items: [] }]
  } })
  page.setData({ user: { id: 'u1' }, demoAvailable: true })
  await page.payOrderById('o1')
  assert.match(calls.find(call => call.modal).modal.content, /不会扣款/)
  assert.equal(paid, true)
  assert.equal(page.data.orders[0].paymentStatus, 'paid')
  assert.match(page.data.toast, /付款成功/)
})

test('后台修改品牌、下架餐品后，刷新时同步清理分类和购物袋', async () => {
  const { page } = harness({ request: async url => url === '/api/config'
    ? { brand: '巷口食堂', tagline: '一餐有温度', demo: true, deliveryFee: 6, minimumOrder: 25 }
    : [{ ...products[0], active: true }, { ...products[1], active: false }] })
  page.setData({ category: '清爽小菜', bag: { lotus: 2, chicken: 1 } })
  await page.loadData()
  assert.equal(page.data.brandInitial, '巷')
  assert.equal(page.data.config.tagline, '一餐有温度')
  assert.equal(page.data.category, '全部')
  assert.equal(page.data.cards.length, 1)
  assert.equal(page.data.bag.lotus, undefined)
  assert.equal(page.data.total, '38.00')
})

test('取消微信付款后仍保留未支付订单，释放付款按钮', async () => {
  const { page } = harness({ paymentCancelled: true, request: async url => url.endsWith('/pay')
    ? { mode: 'wechat', payment: { package: 'prepay_id=p' } }
    : [{ id: 'o1', status: 'unpaid', paymentStatus: 'unpaid', total: 37, createdAt: new Date().toISOString(), items: [] }] })
  page.setData({ user: { id: 'u1' } })
  await page.payOrderById('o1')
  assert.equal(page.data.payingId, '')
  assert.equal(page.data.orders[0].status, 'unpaid')
  assert.match(page.data.toast, /稍后付款/)
})

test('取消订单时登录过期，清除过期身份并返回可登录状态', async () => {
  const { page, storage } = harness({ request: async () => { throw Object.assign(new Error('登录已过期'), { status: 401 }) } })
  storage.set('token', 'expired')
  page.setData({ user: { id: 'u1' }, orders: [{ id: 'o1' }] })
  await page.cancelOrder({ currentTarget: { dataset: { id: 'o1' } } })
  assert.equal(page.data.user, null)
  assert.equal(page.data.orders.length, 0)
  assert.equal(storage.get('token'), undefined)
})

test('原生页面与真实 API 联调：注册、配送下单、明确模拟支付、订单到账', async context => {
  const { createApp } = await import('../../server/app.mjs')
  const server = createApp({ dbPath: ':memory:', demoMode: true })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  context.after(() => new Promise(resolve => server.close(resolve)))
  let app
  app = harness({ request: async (url, method = 'GET', body) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + url, {
      method,
      headers: { 'content-type': 'application/json', Authorization: app.storage.get('token') ? 'Bearer ' + app.storage.get('token') : '' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const result = await response.json()
    if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status })
    return result
  } })
  const { page } = app
  page.setData({ demoAvailable: true, nickname: '测试食客', consent: true })
  await page.loadData()
  await page.login({ currentTarget: { dataset: { mode: 'demo' } } })
  assert.ok(page.data.user.id)
  page.addItem('chicken', 1)
  page.setData({ deliveryName: '测试食客', deliveryPhone: '13800138000', deliveryAddress: '测试街道一号楼 101 室' })
  await page.submitOrder()
  assert.equal(page.data.orders.length, 1)
  assert.equal(page.data.orders[0].status, 'pending')
  assert.equal(page.data.orders[0].paymentStatus, 'paid')
  assert.equal(page.data.orders[0].total, 37)
  assert.equal(page.data.bagCount, 0)
  assert.equal(page.data.tab, 'orders')
})
