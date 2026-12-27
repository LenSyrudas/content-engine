@echo off
setlocal
set "CONTENT_ENGINE_DIRECTML_ADAPTER=1"
set "CONTENT_ENGINE_COMPACT_IMAGES=1"
set "CONTENT_ENGINE_LOCAL_SERVICES_ROOT=%~dp0.local-services"
if exist "%CONTENT_ENGINE_LOCAL_SERVICES_ROOT%\ComfyUI\models\checkpoints\ltx-video-2b-v0.9.5.safetensors" set "CONTENT_ENGINE_PREFERRED_VIDEO_MODEL=ltx2b"
if exist "%CONTENT_ENGINE_LOCAL_SERVICES_ROOT%\ComfyUI\models\checkpoints\ltx-video-2b-v0.9.5.safetensors" if exist "%CONTENT_ENGINE_LOCAL_SERVICES_ROOT%\ComfyUI\models\text_encoders\t5xxl_fp16.safetensors" set "CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW=%~dp0workflows\ltx-video-api.json"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$exe = Get-ChildItem -LiteralPath '%~dp0release' -Filter 'ContentEngine-*.exe' -ErrorAction SilentlyContinue | Where-Object { $_.Name -notlike 'ContentEngine-Setup-*' } | Sort-Object { try { [version]($_.BaseName -replace '^ContentEngine-', '') } catch { [version]'0.0.0' } } | Select-Object -Last 1; if (-not $exe) { Write-Host 'No portable ContentEngine-*.exe build found in release\. Build one first: npm run desktop:dist'; exit 1 }; Write-Host ('Launching ' + $exe.Name); Start-Process -FilePath $exe.FullName"
if errorlevel 1 pause
