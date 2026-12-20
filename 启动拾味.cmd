@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 请先安装 Node.js 24 或更新版本，再重新打开本文件。
  pause
  exit /b 1
)
if not exist .env copy .env.example .env >nul
echo 拾味本地服务：启动后请保持此窗口打开。
echo 管理后台：http://127.0.0.1:3100/admin
echo 本地体验为演示账号与模拟支付，不会扣款。
node --env-file-if-exists=.env server/index.mjs
if errorlevel 1 pause
