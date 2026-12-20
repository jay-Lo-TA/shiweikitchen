import { createApp } from './app.mjs';

const server = createApp();
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3100);
server.on('error', (error) => {
  console.error(`服务启动失败（${error.code || error.message}）：${host}:${port}`);
  if (['EADDRINUSE', 'EACCES'].includes(error.code)) {
    console.error('端口可能被其他应用占用。修改 .env 中的 PORT，并同步修改 miniprogram/config.js 中的 apiBase。');
  }
  process.exit(1);
});
server.listen(port, host, () => {
  console.log(`拾味服务已启动：http://${host}:${port}`);
  console.log(`管理后台：http://${host}:${port}/admin`);
  if (process.env.NODE_ENV !== 'production') console.log('本地演示管理账号：admin / Shiwei2026!（可通过 .env 修改）');
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
