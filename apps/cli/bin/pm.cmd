@echo off
rem Windows launcher for the independent pm CLI (CLI).
rem Resolves node from PATH; the installer may replace this with an absolute path.
node "%~dp0pm.mjs" %*
exit /b %ERRORLEVEL%
