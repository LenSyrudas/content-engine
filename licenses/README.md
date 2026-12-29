# Content Engine v4 — third-party notices

Content Engine v4 embeds no third-party model weights in the installer. Models are downloaded on
consent into `%LOCALAPPDATA%\ContentEngineV4\v4\models` through the in-app Models page, and the
relevant licence is shown and (where required) accepted before download.

| Component | Licence | Link |
|---|---|---|
| LTX-2.5 (video + native audio, refine files) | LTX-2.x Community Licence (gated; free commercial use under $10M annual revenue) | https://huggingface.co/Lightricks/LTX-2.5 |
| Z-Image-Turbo 6B (keyframes) | Apache-2.0 | https://huggingface.co/Comfy-Org/Z-Image-Turbo |
| ACE-Step 1.5 Turbo (original score) | MIT | https://huggingface.co/Comfy-Org/ace_step_1.5_ComfyUI_files |
| Kokoro-82M ONNX (narration) | Apache-2.0 model, MIT runtime (kokoro-onnx) | https://huggingface.co/hexgrad/Kokoro-82M |
| ComfyUI 0.48.2 (hidden headless engine) | GPL-3.0 (unmodified source downloaded from the official release tag) | https://github.com/Comfy-Org/ComfyUI |
| PyTorch ROCm 7.2.1 wheels | BSD-3-Clause (AMD build) | https://repo.radeon.com/rocm/windows/rocm-rel-7.2.1/ |
| FFmpeg via imageio-ffmpeg | LGPL/GPL (see bundled wheel) | https://pypi.org/project/imageio-ffmpeg/ |

Additional Python dependencies are installed from PyPI into the app-owned engine environment; their
licences are available in that environment's `Lib/site-packages/*.dist-info` folders.
