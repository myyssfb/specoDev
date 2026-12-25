@echo off
setlocal
if defined SPECODEV_NODE24 if exist "%SPECODEV_NODE24%" (
  call "%SPECODEV_NODE24%" %*
  exit /b %ERRORLEVEL%
)
if defined AUTODEV_NODE24 if exist "%AUTODEV_NODE24%" (
  call "%AUTODEV_NODE24%" %*
  exit /b %ERRORLEVEL%
)
if exist "%APPDATA%\Antigravity\bin\agy-node.cmd" (
  call "%APPDATA%\Antigravity\bin\agy-node.cmd" %*
  exit /b %ERRORLEVEL%
)
if exist "%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe" (
  set "ELECTRON_RUN_AS_NODE=1"
  "%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe" %*
  exit /b %ERRORLEVEL%
)
for /f "delims=" %%V in ('node -p "Number(process.versions.node.split('.')[0])" 2^>nul') do set "NODE_MAJOR=%%V"
if defined NODE_MAJOR if %NODE_MAJOR% GEQ 24 (
  node %*
  exit /b %ERRORLEVEL%
)
echo [specodev] Node.js ^>= 24 or Antigravity agy-node.cmd is required. 1>&2
exit /b 1
