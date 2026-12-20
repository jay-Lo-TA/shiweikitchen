// 本地调试：开发者工具临时勾选“不校验合法域名”，真机使用局域网 IP。
// 正式发布：改为已配置 request 合法域名的 HTTPS 服务；AppSecret 只在服务端保存。
module.exports = {
  apiBase: 'http://127.0.0.1:3100',
  // 仅允许开发版本展示“演示登录”，体验版和正式版始终关闭。
  demoMode: true
}
