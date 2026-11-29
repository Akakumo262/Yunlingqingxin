@echo off
setlocal
node "%~dp0stop-local-demo.cjs" %*
exit /b %ERRORLEVEL%
