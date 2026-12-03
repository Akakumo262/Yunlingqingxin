@echo off
setlocal
node "%~dp0start-local-demo.cjs" %*
exit /b %ERRORLEVEL%
