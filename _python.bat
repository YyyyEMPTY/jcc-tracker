@echo off
rem ASCII only: labels are not reliable in batch files with Chinese text.
rem Usage: _python.bat VENV_DIR   Creates the venv with Python 3.9 - 3.12. Exit code 2 = no such Python.
set "PY="
for %%v in (3.12 3.11 3.10 3.9) do if not defined PY call :try py -%%v
if not defined PY call :try "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not defined PY call :try python
if not defined PY exit /b 2
%PY% -m venv "%~1"
exit /b 0

:try
%* -c "import sys; sys.exit(not (3, 9) <= sys.version_info[:2] <= (3, 12))" >nul 2>nul
if not errorlevel 1 set PY=%*
exit /b 0
