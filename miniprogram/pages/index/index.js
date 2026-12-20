const { request, imageUrl, TOKEN_KEY } = require('../../utils/api')
const settings = require('../../config')
const BAG_KEY = 'shiwei_bag'
const STATUS = {
  unpaid: '待付款', pending: '待接单', preparing: '备餐中',
  delivering: '配送中', completed: '已完成', cancelled: '已取消'
}

Page({
  data: {
    statusBar: 44, windowWidth: 390, tab: 'menu', loading: true, error: '', brandInitial: '拾',
    config: { brand: '拾味', storeName: '拾味', hours: '10:00–20:00', deliveryFee: 5, minimumOrder: 20, paymentMode: '微信支付' },
    products: [], categories: ['全部'], category: '全部', cards: [], current: 0,
    activeNumber: '01', totalNumber: '00', bag: {}, bagItems: [], bagCount: 0,
    subtotal: '0.00', deliveryFee: '5.00', total: '0.00', minimumMissing: 0,
    user: null, orders: [], ordersLoading: false, ordersError: '',
    dialog: '', detail: null, detailStyle: '', detailQuantity: 1, detailRemaining: 0,
    nickname: '', consent: false, busy: false, payingId: '', demoAvailable: false,
    deliveryName: '', deliveryPhone: '', deliveryAddress: '', note: '', toast: ''
  },

  onLoad() {
    const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
    let development = false
    try { development = wx.getAccountInfoSync().miniProgram.envVersion === 'develop' } catch (_) {}
    this.setData({
      statusBar: info.statusBarHeight || 24,
      windowWidth: info.windowWidth,
      bag: wx.getStorageSync(BAG_KEY) || {},
      demoAvailable: settings.demoMode && development
    })
    if (!development && !/^https:\/\//.test(settings.apiBase)) {
      this.setData({ loading: false, error: '门店服务暂时不可用，请稍后再来。' })
      return
    }
    this.loadData()
  },

  onUnload() {
    clearTimeout(this.detailTimer)
    clearTimeout(this.toastTimer)
  },

  onShow() {
    if (this.hasLoaded && !this.data.payingId && !this.data.busy) {
      this.loadData()
      if (this.data.tab === 'orders' && this.data.user) this.loadOrders()
    }
  },

  async onPullDownRefresh() {
    await this.loadData()
    if (this.data.tab === 'orders' && this.data.user) await this.loadOrders()
    wx.stopPullDownRefresh()
  },

  async loadData() {
    this.setData({ loading: true, error: '' })
    try {
      const [config, products] = await Promise.all([request('/api/config'), request('/api/products')])
      const visibleProducts = products.filter(product => product.active !== false).map(product => ({ ...product, image: imageUrl(product.image), priceText: Number(product.price).toFixed(2) }))
      const categories = ['全部', ...new Set(visibleProducts.map(product => product.category))]
      const detail = this.data.detail ? visibleProducts.find(product => product.id === this.data.detail.id) || null : null
      this.setData({
        config,
        brandInitial: (config.brand || '拾').slice(0, 1),
        products: visibleProducts,
        categories,
        category: categories.includes(this.data.category) ? this.data.category : '全部',
        detail,
        dialog: this.data.dialog === 'detail' && !detail ? '' : this.data.dialog,
        demoAvailable: this.data.demoAvailable && !!config.demo
      })
      this.hasLoaded = true
      this.refreshCatalog()
      this.updateBag()
      if (wx.getStorageSync(TOKEN_KEY)) {
        try {
          const user = await request('/api/me')
          this.setData({ user })
        } catch (error) {
          if (error.status === 401) {
            wx.removeStorageSync(TOKEN_KEY)
            this.setData({ user: null })
          }
        }
      }
    } catch (error) { this.setData({ error: error.message }) }
    finally { this.setData({ loading: false }) }
  },

  refreshCatalog() {
    const products = this.data.category === '全部' ? this.data.products : this.data.products.filter(product => product.category === this.data.category)
    const current = Math.min(this.data.current, Math.max(0, products.length - 1))
    this.setData({
      cards: products.map((product, index) => ({
        ...product,
        cardClass: index === current ? 'is-active' : (index - current + products.length) % products.length === products.length - 1 ? 'is-prev' : 'is-next'
      })),
      current,
      activeNumber: String(current + 1).padStart(2, '0'),
      totalNumber: String(products.length).padStart(2, '0')
    })
  },

  selectCategory(event) {
    this.setData({ category: event.currentTarget.dataset.category, current: 0 })
    this.refreshCatalog()
  },

  onSlide(event) {
    this.setData({ current: event.detail.current })
    this.refreshCatalog()
  },

  previous() { this.step(-1) },
  next() { this.step(1) },
  step(direction) {
    const count = this.data.cards.length
    if (!count) return
    this.setData({ current: (this.data.current + direction + count) % count })
    this.refreshCatalog()
  },

  switchTab(event) {
    const tab = event.currentTarget.dataset.tab
    this.setData({ tab })
    wx.pageScrollTo({ scrollTop: 0, duration: 0 })
    if (tab === 'orders' && this.data.user) this.loadOrders()
  },

  async openDetail(event) {
    const id = event.currentTarget.dataset.id
    const detail = this.data.products.find(product => product.id === id)
    if (!detail) return
    const open = rect => {
      this.detailOrigin = rect ? `translate3d(${rect.left}px,${rect.top}px,0) scale(${rect.width / this.data.windowWidth})` : 'translate3d(0,80px,0) scale(.9)'
      this.setData({ dialog: 'detail', detail, detailQuantity: 1, detailRemaining: Math.max(0, Math.min(detail.stock, 99) - (this.data.bag[id] || 0)), detailStyle: `transform:${this.detailOrigin};opacity:0;` })
      wx.nextTick(() => {
        this.detailTimer = setTimeout(() => this.setData({ detailStyle: 'transform:translate3d(0,0,0) scale(1);opacity:1;' }), 30)
      })
    }
    wx.createSelectorQuery().select('#dish-' + id).boundingClientRect(open).exec()
  },

  closeDialog() {
    if (this.data.busy) return
    if (this.data.dialog === 'detail') {
      clearTimeout(this.detailTimer)
      this.setData({ detailStyle: `transform:${this.detailOrigin};opacity:0;` })
      this.detailTimer = setTimeout(() => this.setData({ dialog: '', detail: null }), 320)
    } else { this.setData({ dialog: '' }) }
  },
  noop() {},
  openStore() { this.setData({ dialog: 'store' }) },
  openBag() { this.setData({ dialog: 'bag' }) },
  openLogin() { this.returnDialog = ''; this.setData({ dialog: 'login' }) },
  openPrivacy() {
    this.privacyReturn = this.data.dialog
    this.setData({ dialog: 'privacy' })
  },
  closePrivacy() { this.setData({ dialog: this.privacyReturn || '' }) },

  changeDetailQuantity(event) {
    const delta = Number(event.currentTarget.dataset.delta)
    const remaining = Math.min(this.data.detail.stock, 99) - (this.data.bag[this.data.detail.id] || 0)
    this.setData({ detailQuantity: Math.max(1, Math.min(remaining, this.data.detailQuantity + delta)) })
  },

  addDetail() {
    if (this.addItem(this.data.detail.id, this.data.detailQuantity)) {
      this.closeDialog()
      this.showToast('已加入购物袋')
    }
  },

  quickAdd(event) {
    if (this.addItem(event.currentTarget.dataset.id, 1)) this.showToast('已加入购物袋')
  },

  addItem(id, quantity) {
    const product = this.data.products.find(item => item.id === id)
    const current = this.data.bag[id] || 0
    if (current + quantity > 99) {
      this.showToast('同一餐品最多购买 99 份')
      return false
    }
    if (!product || current + quantity > product.stock) {
      this.showToast('这份餐品的余量不够了')
      return false
    }
    this.setData({ bag: { ...this.data.bag, [id]: current + quantity } })
    this.updateBag()
    return true
  },

  changeBag(event) {
    const { id, delta } = event.currentTarget.dataset
    if (Number(delta) > 0) { this.addItem(id, 1); return }
    const bag = { ...this.data.bag }
    if (bag[id] > 1) bag[id]--
    else delete bag[id]
    this.setData({ bag })
    this.updateBag()
  },

  updateBag() {
    const bag = {}
    const bagItems = []
    let subtotal = 0
    let bagCount = 0
    this.data.products.forEach(product => {
      const maxQuantity = Math.min(product.stock, 99)
      const quantity = Math.min(Math.max(0, Math.floor(Number(this.data.bag[product.id]) || 0)), maxQuantity)
      if (!quantity) return
      bag[product.id] = quantity
      bagItems.push({ ...product, quantity, maxQuantity, lineTotal: (product.price * quantity).toFixed(2) })
      subtotal += Math.round(product.price * 100) * quantity
      bagCount += quantity
    })
    const fee = Math.round(Number(this.data.config.deliveryFee || 0) * 100)
    const detailRemaining = this.data.detail ? Math.max(0, Math.min(this.data.detail.stock, 99) - (bag[this.data.detail.id] || 0)) : 0
    this.setData({
      bag, bagItems, bagCount,
      detailRemaining, detailQuantity: Math.max(1, Math.min(this.data.detailQuantity, detailRemaining)),
      subtotal: (subtotal / 100).toFixed(2), deliveryFee: (fee / 100).toFixed(2),
      total: ((subtotal + (bagCount ? fee : 0)) / 100).toFixed(2),
      minimumMissing: Math.max(0, Math.round(Number(this.data.config.minimumOrder || 0) * 100) - subtotal) / 100
    })
    wx.setStorageSync(BAG_KEY, bag)
  },

  checkout() {
    if (!this.data.bagCount) return this.showToast('先挑一份喜欢的餐品吧')
    if (this.data.minimumMissing > 0) return this.showToast(`还差 ¥${this.data.minimumMissing} 起送`)
    if (!this.data.user) {
      this.returnDialog = 'checkout'
      this.setData({ dialog: 'login' })
    } else this.setData({ dialog: 'checkout' })
  },

  onField(event) {
    const field = event.currentTarget.dataset.field
    if (['nickname', 'deliveryName', 'deliveryPhone', 'deliveryAddress', 'note'].includes(field)) {
      this.setData({ [field]: event.detail.value })
    }
  },
  consentChanged(event) { this.setData({ consent: event.detail.value.includes('agree') }) },

  async login(event) {
    if (this.data.busy) return
    if (!this.data.consent) return this.showToast('请先阅读并同意隐私说明')
    const nickname = this.data.nickname.trim()
    if (!nickname) return this.showToast('请填写一个称呼')
    const demo = event.currentTarget.dataset.mode === 'demo'
    if (demo && !this.data.demoAvailable) return
    this.setData({ busy: true })
    try {
      let result
      if (demo) result = await request('/api/auth/demo', 'POST', { nickname, consent: true })
      else {
        const code = await new Promise((resolve, reject) => wx.login({
          success: result => result.code ? resolve(result.code) : reject(new Error('未获取到微信登录凭证，请重试')),
          fail: () => reject(new Error('微信登录暂时不可用，请重试'))
        }))
        result = await request('/api/auth/wechat', 'POST', { code, nickname, consent: true })
      }
      wx.setStorageSync(TOKEN_KEY, result.token)
      this.setData({ user: result.user, dialog: this.returnDialog || '', deliveryName: this.data.deliveryName || nickname })
      this.returnDialog = ''
      if (this.data.tab === 'orders') this.loadOrders()
      this.showToast(demo ? '演示账号已登录' : '登录成功')
    } catch (error) { this.showToast(error.message) }
    finally { this.setData({ busy: false }) }
  },

  async logout() {
    try { await request('/api/auth/logout', 'POST', {}) } catch (error) {
      if (error.status !== 401) return this.showToast(error.message)
    }
    wx.removeStorageSync(TOKEN_KEY)
    this.setData({ user: null, orders: [], deliveryName: '', deliveryPhone: '', deliveryAddress: '', note: '' })
    this.showToast('已退出登录')
  },

  async submitOrder() {
    if (this.data.busy) return
    const deliveryName = this.data.deliveryName.trim()
    const deliveryPhone = this.data.deliveryPhone.trim()
    const deliveryAddress = this.data.deliveryAddress.trim()
    if (!deliveryName) return this.showToast('请填写收货人')
    if (!/^1[3-9]\d{9}$/.test(deliveryPhone)) return this.showToast('请填写有效的手机号码')
    if (deliveryAddress.length < 6) return this.showToast('请填写完整的配送地址和门牌号')
    if (!this.data.bagCount) return this.showToast('购物袋里还没有餐品')
    if (this.data.minimumMissing > 0) return this.showToast(`还差 ¥${this.data.minimumMissing} 起送`)
    this.setData({ busy: true })
    this.orderKey = this.orderKey || 'wx-' + Date.now() + '-' + Math.random().toString(36).slice(2)
    try {
      const order = await request('/api/orders', 'POST', {
        items: this.data.bagItems.map(item => ({ productId: item.id, quantity: item.quantity })),
        deliveryName, deliveryPhone, deliveryAddress, note: this.data.note.trim(), idempotencyKey: this.orderKey
      })
      this.setData({ dialog: '', bag: {}, tab: 'orders', note: '' })
      this.updateBag()
      this.orderKey = ''
      this.setData({ busy: false })
      await this.loadOrders()
      await this.payOrderById(order.id)
      await this.loadData()
    } catch (error) {
      if (error.status === 401) {
        wx.removeStorageSync(TOKEN_KEY)
        this.returnDialog = 'checkout'
        this.setData({ user: null, dialog: 'login' })
      }
      if (!error.status || error.status >= 500) {
        this.showToast('提交结果尚未确认，请先查看订单')
        wx.showModal({
          title: '先确认这笔订单',
          content: '网络中断时订单仍可能创建成功。请先在订单页核实，避免重复下单。',
          confirmText: '查看订单', cancelText: '留在此页', confirmColor: '#294c3c',
          success: result => {
            if (result.confirm) {
              this.setData({ dialog: '', tab: 'orders' })
              this.loadOrders()
            }
          }
        })
      } else this.showToast(error.message)
    } finally { this.setData({ busy: false }) }
  },

  async loadOrders() {
    if (!this.data.user) return
    this.setData({ ordersLoading: true, ordersError: '' })
    try {
      const orders = await request('/api/orders')
      this.setData({ orders: orders.map(order => ({
        ...order,
        statusLabel: STATUS[order.status] || order.status,
        totalText: Number(order.total).toFixed(2),
        createdText: new Date(order.createdAt).toLocaleString('zh-CN', { hour12: false }),
        items: order.items.map(item => ({ ...item, image: imageUrl(item.image) }))
      })) })
    } catch (error) {
      if (error.status === 401) {
        wx.removeStorageSync(TOKEN_KEY)
        this.setData({ user: null, orders: [] })
      } else this.setData({ ordersError: error.message })
    } finally { this.setData({ ordersLoading: false }) }
  },

  payOrder(event) { this.payOrderById(event.currentTarget.dataset.id) },

  async payOrderById(id) {
    if (this.data.payingId) return
    this.setData({ payingId: id })
    try {
      const result = await request('/api/orders/' + id + '/pay', 'POST', {})
      if (result.mode === 'demo') {
        if (!this.data.demoAvailable) throw new Error('当前版本不支持演示支付，请联系门店配置微信支付')
        const confirmed = await new Promise(resolve => wx.showModal({
          title: '演示支付', content: '这是一笔模拟付款，不会扣款，仅用于体验订单流程。',
          confirmText: '模拟付款', confirmColor: '#294c3c', success: result => resolve(result.confirm), fail: () => resolve(false)
        }))
        if (!confirmed) { this.showToast('订单已保留，可稍后付款'); return }
        await request('/api/orders/' + id + '/demo-pay', 'POST', {})
      } else if (result.mode === 'wechat' && result.payment) {
        await new Promise((resolve, reject) => wx.requestPayment({
          ...result.payment,
          success: resolve,
          fail: result => reject(new Error(result.errMsg && result.errMsg.includes('cancel') ? '订单已保留，可稍后付款' : '支付未完成，请在订单页重试'))
        }))
      } else throw new Error('支付暂时不可用，请联系门店')
      // 付款界面完成不代表到账，以服务端支付通知后的订单状态为准。
      await this.loadOrders()
      const order = this.data.orders.find(order => order.id === id)
      this.showToast(order && order.paymentStatus === 'paid' ? '付款成功，等待门店接单' : '支付结果确认中，请稍后刷新订单')
    } catch (error) { this.showToast(error.message) }
    finally { this.setData({ payingId: '' }); await this.loadOrders() }
  },

  async cancelOrder(event) {
    if (this.data.busy || this.data.payingId) return
    const id = event.currentTarget.dataset.id
    const result = await new Promise(resolve => wx.showModal({
      title: '取消这笔订单？', content: '尚未支付的订单可以取消，餐品会重新释放。',
      confirmText: '取消订单', cancelText: '再想想', confirmColor: '#294c3c', success: resolve, fail: () => resolve({ confirm: false })
    }))
    if (!result.confirm) return
    this.setData({ busy: true })
    try {
      await request('/api/orders/' + id + '/cancel', 'POST', {})
      await this.loadOrders()
      await this.loadData()
      this.showToast('订单已取消')
    } catch (error) {
      if (error.status === 401) {
        wx.removeStorageSync(TOKEN_KEY)
        this.setData({ user: null, orders: [] })
      }
      this.showToast(error.message)
    }
    finally { this.setData({ busy: false }) }
  },

  callStore() {
    const phone = this.data.config.phone
    if (!phone) return this.showToast('门店暂未设置联系电话')
    wx.makePhoneCall({ phoneNumber: phone })
  },

  showToast(message) {
    clearTimeout(this.toastTimer)
    this.setData({ toast: message })
    this.toastTimer = setTimeout(() => this.setData({ toast: '' }), 3600)
  },

  onShareAppMessage() {
    return { title: this.data.config.brand + ' · 认真做一餐', path: '/pages/index/index' }
  }
})
