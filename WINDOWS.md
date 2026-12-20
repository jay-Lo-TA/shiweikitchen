# Windows 使用说明

项目包含原生微信小程序、网页预览、管理后台、服务端源码、餐品图片和测试。首次启动会创建本地演示数据库。

## 1. 启动点餐预览和后台

已安装 Node.js 24 时，可双击根目录的 `启动拾味.cmd` 启动服务。首次从 GitHub 获取源码后，网页预览和管理后台需先按下面的命令安装依赖并构建。默认服务端口为 3100。

1. 安装 Node.js 24 或更新版本，安装后重新打开 PowerShell。
2. 下载或克隆项目，进入包含 package.json 的项目文件夹。
3. 在该文件夹打开 PowerShell，依次运行：

```powershell
npm.cmd ci
if (!(Test-Path .env)) { Copy-Item .env.example .env }
npm.cmd run build
npm.cmd start
```

使用 npm.cmd 可避免某些 Windows 电脑上 npm.ps1 被 PowerShell 执行策略拦截。首次安装依赖需要联网；不要从 Mac 复制 node_modules 到 Windows。

启动后保持终端窗口打开：

- 点餐预览：http://127.0.0.1:3100/
- 管理后台：http://127.0.0.1:3100/admin
- 演示管理员：admin / Shiwei2026!
- 停止服务：终端按 Ctrl+C。

当前为演示登录和模拟支付，不会实际扣款。数据保存在 data/shiwei.sqlite。

如需运行自动检查，执行 npm.cmd test。网页源代码修改后，重新运行 npm.cmd run build，再刷新浏览器。

## 2. 在微信开发者工具验证

1. 安装 Windows 版微信开发者工具，并扫码登录。
2. 导入包含 package.json 和 project.config.json 的项目根文件夹。
3. 当前 project.config.json 已填写小程序 AppID，请确认是自己的小程序。AppID 本身不包含 AppSecret，也不能代替服务端的微信登录、支付配置。
4. 保持上面的服务运行。miniprogram/config.js 默认连接 http://127.0.0.1:3100。
5. 仅在本机开发调试时，在开发者工具本地设置中临时勾选“不校验合法域名”，然后编译。
6. 依次验证餐品滑动、展开详情、购物袋、演示登录、地址填写、模拟支付及后台接单。

小程序是原生 WXML/WXSS/JavaScript 项目，不需要另外安装小程序框架。npm 安装用于网页预览与后台构建。

## 3. 手机微信真机调试

手机和电脑连接同一可信 Wi-Fi。手机上的 127.0.0.1 指向手机自身，无法访问电脑。

1. 在 PowerShell 执行 ipconfig，找到当前 Wi-Fi 的 IPv4 地址，例如 192.168.1.10。
2. 把 miniprogram/config.js 的 apiBase 改为对应的 http://192.168.1.10:3100。
3. 停止服务，将 .env 中 HOST 改为 0.0.0.0，然后重新运行 npm.cmd start。
4. 如 Windows 防火墙询问，仅允许可信专用网络上的 Node.js 访问。不要关闭防火墙；调试完可将 HOST 改回 127.0.0.1。
5. 按微信开发者工具当前支持的“真机调试”或“预览”流程扫码验证。若普通预览仍受域名限制，改用真机调试或部署 HTTPS 服务。

局域网调试时，同一网络的设备也可能访问演示后台；只在自己的可信网络使用。正式版不得依赖开发调试的域名校验设置。

## 4. 正式登录、收款与上线

微信 AppID、AppSecret、支付商户号和证书等配置见 .env.example 与 docs/deployment.md。不要把服务端密钥写入小程序代码。

正式发布需要 HTTPS 服务、真实微信及商户配置、真实商品资料和图片、真机联调以及微信平台审核。当前配送为商家自行安排；已付款退款需人工处理。

源码包含的食品图是 AI 开发演示图，生成提示词记录在 public/assets/prompts.md。正式售卖前应替换为真实餐品照片。
