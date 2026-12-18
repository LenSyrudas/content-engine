@echo off
setlocal
set "CONTENT_ENGINE_DIRECTML_ADAPTER=1"
set "CONTENT_ENGINE_COMPACT_IMAGES=1"
if exist "%CONTENT_ENGINE_LOCAL_SERVICES_ROOT%\ComfyUI\models\checkpoints\ltx-video-2b-v0.9.5.safetensors" set "CONTENT_ENGINE_PREFERRED_VIDEO_MODEL=ltx2b"
set "CONTENT_ENGINE_LOCAL_SERVICES_ROOT=%~dp0.local-services"
if exist "%CONTENT_ENGINE_LOCAL_SERVICES_ROOT%\ComfyUI\models\checkpoints\ltx-video-2b-v0.9.5.safetensors" if exist "%CONTENT_ENGINE_LOCAL_SERVICES_ROOT%\ComfyUI\models\text_encoders\t5xxl_fp16.safetensors" set "CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW=%~dp0workflows\ltx-video-api.json"
if exist "%~dp0release\ContentEngine-3.7.0.exe" (
  start "" "%~dp0release\ContentEngine-3.7.0.exe"
) else (
  start "" "%~dp0release\ContentEngine-3.6.1.exe"
)
