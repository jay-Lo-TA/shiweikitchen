const config = require('../config')
const TOKEN_KEY = 'shiwei_token'

function request(path, method = 'GET', data) {
  return new Promise((resolve, reject) => {
    wx.request({
      url: config.apiBase.replace(/\/$/, '') + path,
      method,
      data,
      header: {
        'content-type': 'application/json',
        Authorization: wx.getStorageSync(TOKEN_KEY) ? 'Bearer ' + wx.getStorageSync(TOKEN_KEY) : ''
      },
      timeout: 15000,
      success(result) {
        if (result.statusCode >= 200 && result.statusCode < 300) return resolve(result.data)
        const error = new Error(result.data && result.data.error || '请求失败，请稍后再试')
        error.status = result.statusCode
        reject(error)
      },
      fail() { reject(new Error('暂时连接不上门店，请检查网络或服务端地址')) }
    })
  })
}

function imageUrl(path) {
  return /^https?:\/\//.test(path || '') ? path : config.apiBase.replace(/\/$/, '') + path
}

module.exports = { request, imageUrl, TOKEN_KEY }
