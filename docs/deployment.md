# 部署与微信发布准备

项目包含原生小程序和可部署服务端，但没有自动代替运营主体完成微信账号配置、商户开通、提交审核或发布。以下配置完成后仍需真机验收。

## 1. 服务端

使用 Node.js 24 或更新版本，在项目根目录执行：

```bash
npm install
npm run build
npm start
```

服务默认监听 `127.0.0.1:3100`，同一服务提供网页、`/admin` 管理后台和 `/api`。部署时保留 `server/`、`web/dist/`、`public/assets/`、`package.json`、锁文件以及运行环境文件；通过进程管理器保持单个服务实例运行，并确保工作目录为项目根目录。

把 `.env.example` 复制为服务器上的 `.env` 后填写。生产环境要求：

| 变量 | 配置 |
| --- | --- |
| `NODE_ENV` | `production` |
| `DEMO_MODE` | `false` |
| `HOST`、`PORT` | 默认 `127.0.0.1`、`3100`，由 HTTPS 反向代理转发 |
| `PUBLIC_ORIGIN` | 后台实际访问来源，如 `https://order.example.com`，不带结尾斜杠 |
| `ADMIN_USERNAME` | 自设管理员账号 |
| `ADMIN_PASSWORD` | 独立密码，至少 16 位，不使用演示密码 |
| `DB_PATH` | 默认 `./data/shiwei.sqlite`，可设为持久化目录的绝对路径 |
| `WX_APPID`、`WX_SECRET` | 实际小程序的 AppID 和 AppSecret |
| `MCH_ID` | 已绑定小程序且开通相应支付权限的商户号 |
| `MCH_SERIAL_NO` | 商户 API 证书序列号 |
| `MCH_PRIVATE_KEY_PATH` | 商户私钥 PEM 文件的服务端绝对路径 |
| `API_V3_KEY` | 32 字节 API v3 密钥 |
| `WX_PAY_NOTIFY_URL` | `https://order.example.com/api/payments/wechat/notify` |
| `WX_PAY_PLATFORM_PUBLIC_KEY_PATH` | 当前微信支付公钥或平台证书 PEM 文件的服务端绝对路径 |
| `WX_PAY_PLATFORM_SERIAL` | 与上述公钥或证书匹配的微信支付序列号/公钥 ID |

生产启动会拒绝演示模式、弱管理员密码、缺失的微信配置和非 HTTPS 来源。`.env`、数据库、证书和私钥不得放进 Git、小程序包或 `public/`；限制它们的文件访问权限。管理员登录使用 HttpOnly Cookie，生产环境依赖 HTTPS。

Nginx 反向代理示例，替换域名和已签发的证书路径：

```nginx
server {
    listen 443 ssl;
    server_name order.example.com;
    ssl_certificate /etc/ssl/shiwei/fullchain.pem;
    ssl_certificate_key /etc/ssl/shiwei/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

另行配置 HTTP 跳转 HTTPS，保证支付通知路径可从公网访问。当前验签使用显式配置的微信支付公钥或平台证书；轮换时须由运维更新文件和对应序列号并重启，不能关闭验签。

## 2. 数据持久化与备份

默认数据库为项目根目录的 `data/shiwei.sqlite`，不是 `server/data/`。SQLite 使用 WAL。请只运行一个服务实例，使用持久化磁盘，不把数据库放在会随发布清空的构建目录。

初次上线前验证一次备份恢复。简单停机备份可先正常停止服务，再备份整个 `data/` 目录（含仍存在的 `-wal`、`-shm` 文件）；恢复时同样先停服务，保持文件权限一致。若设置了自定义 `DB_PATH`，备份对应目录。账号、收货信息和订单均在其中，应按实际运营需要设置备份访问权限、保留时间和清理流程。

## 3. 微信小程序配置

1. 用微信开发者工具导入项目根目录，确认 `project.config.json` 中填写的是自己小程序的真实 AppID。
2. 修改 `miniprogram/config.js`：`apiBase` 使用生产 HTTPS 地址，`demoMode: false`。不要把任何 AppSecret 或商户密钥写入小程序。
3. 在公众平台配置对应的服务器合法域名；确认食品图片地址在真机正常加载。开发环境关闭域名校验的设置不能用于证明正式环境可用。
4. 使用同一个已绑定商户的 AppID。小程序通过 `wx.login` 取得 code，服务端换取 OpenID；支付使用服务端生成的 JSAPI 参数调用 `wx.requestPayment`。
5. 在平台配置与实际功能一致的用户隐私保护指引。现有隐私说明是开发模板，运营主体需补充自己的名称、联系方式、处理规则和用户请求渠道。

账号主体、服务类目、食品经营相关资料、小程序备案和审核材料，需由运营主体按公众平台当前页面与实际经营情况确认。代码完成不等于审核已通过。

## 4. 门店内容与履约

通过 `/admin` 设置真实品牌、门店名称、地址、电话、营业时间、配送范围、配送费、最低起送金额，并核对餐品名称、照片、价格、规格、食材、过敏原、库存和上下架状态。当前食品图为 AI 开发演示图，生成提示词在 `public/assets/prompts.md`，发布前替换为实际售卖餐品照片。

图片目前通过已有 `/assets/` 文件路径或 HTTPS 地址维护，后台不提供文件上传。

配送由商家自行安排。系统仅展示文字配送范围，不计算距离，也不拦截范围外地址；门店应在接单前确认地址与履约能力。后台流程为「待接单 → 制作中 → 配送中 → 已送达」，不连接第三方骑手调度。

未付款订单保留库存，需用户手动取消才归还，没有自动超时关单。真实支付已发起的订单，取消时会先向微信关单，避免已收款却提前释放库存。当前没有已付款取消与退款接口；售后通过门店和微信支付商户平台人工处理，并完成账目核对。

## 5. 真实支付验收

先运行 `npm test` 和 `npm run build`。这些检查不能代替真实商户联调。

- 真实微信账号首次登录创建账号，退出后重新登录仍能看到本人订单。
- 真机下单金额与餐品、配送费一致；库存不足和低于起送金额会拒绝提交。
- 使用真实小额订单验证支付成功，核对服务端验签、解密、金额与付款人校验；支付状态以后端收到并验证的支付通知或查单结果为准。
- 验证支付取消、网络中断后继续支付、重复通知、未付款取消与库存归还；确认已付款订单不能直接取消。
- 对照商户平台交易流水、系统订单与实际到账记录；演练人工售后和退款后的对账处理。
- 验证商家接单到送达状态、用户页面刷新、后台退出、HTTPS、合法域名和真实食品图片加载。

当前没有真实 AppID、商户证书或真机支付验证结果；完成上述验收后再上传体验版、提交平台审核，并在审核通过后由账号管理员发布。

参考入口：[微信小程序开发文档](https://developers.weixin.qq.com/miniprogram/dev/framework/)、[wx.login](https://developers.weixin.qq.com/miniprogram/dev/api/open-api/login/wx.login.html)、[微信支付商户文档](https://pay.weixin.qq.com/doc/v3/merchant/)。具体配置以平台实际账户页面及当前文档为准。
