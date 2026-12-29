@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 金铲铲记阵容（副屏）

rem 环境检查/安装（与 启动.bat 相同）
if not exist ".venv\Scripts\python.exe" (
  echo 第一次运行：正在创建运行环境并安装文字识别组件，需要几分钟……
  call _python.bat .venv
  if errorlevel 2 (
    echo 需要 Python 3.12。按任意键自动安装 Python 3.12，不想装就直接关掉这个窗口。
    pause >nul
    winget install -e --id Python.Python.3.12
    call _python.bat .venv
  )
)
if not exist ".venv\Scripts\python.exe" (
  echo 创建运行环境失败，请把上面的文字发给我。
  pause
  exit /b 1
)
".venv\Scripts\python.exe" -c "import rapidocr_onnxruntime" >nul 2>nul
if errorlevel 1 (
  ".venv\Scripts\python.exe" -m pip install --upgrade pip
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt
)
".venv\Scripts\python.exe" -c "import rapidocr_onnxruntime"
if errorlevel 1 (
  echo 文字识别组件安装失败，请把上面的文字发给我。
  pause
  exit /b 1
)

rem 启动服务（若已在运行则复用）；HUD 由服务端无头工作页自动驱动，不再另开可见的 Edge 页面窗口
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch_secondary.ps1"
if errorlevel 1 pause
exit /b
