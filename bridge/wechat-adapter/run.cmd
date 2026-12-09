@echo off
rem 启动微信版 OneBot 门面（对应 QQ 的 SnowLuma）。
rem 直接双击、或让计划任务/开机自启调用它；日志追加到本目录的 adapter-out.log / adapter-err.log。
cd /d "%~dp0"
if not exist node_modules\ws (
  echo [run] 还没装依赖，先执行 npm install
  exit /b 1
)
echo [run] %DATE% %TIME% 启动 wechat-adapter
"F:\Node\node.exe" src\index.mjs 1>>adapter-out.log 2>>adapter-err.log
echo [run] 退出码 %ERRORLEVEL%
