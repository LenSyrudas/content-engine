# Content Engine v4 — Local Realism Film Studio

Whitepaper: [docs/WHITEPAPER.md](../docs/WHITEPAPER.md) · [PDF](../docs/Content-Engine-v4-Whitepaper.pdf).

Status: **Phases 1–4 complete + quality/long-form (alpha.15) + offline kit (alpha.16) + NVIDIA CUDA and universal kit (alpha.18–19) — Phase 2 film pipeline and the packaged v4 desktop app verified on hardware (RX 9070 XT, ROCm 7.2.1).**
The v4 hidden engine installed on the AMD machine, verified ROCm, downloaded Z-Image-Turbo + LTX-2.5, and generated a 1024×576 Z-Image keyframe plus a 5 s 1280×704 LTX-2.5 clip with native audio (`PHASE 1 PROOF PASSED`). Phase 2 (story planner → keyframe/I2V/FLF2V shot chain → ACE-Step 1.5 score → Kokoro-82M narration → ducked EBU R128 mix → editorial assembly → web MP4 + ProRes 422 HQ master + captions + SHA-256 manifest) passed on the RX 9070 XT via `v4/scripts/film.mjs` after the alpha.9 kornia fix. Phase 3 replaced the v3 studio UI with the v4 **Films** and **Models** pages; Phase 4 adds the v4-only packaged server, slim installer bundling, low-VRAM mode and updated docs (see below).

## Goal

Prompt → realistic films and short-form video, generated **entirely on local models**, with no
external model services, no user-installed engine, no endpoints, no folders to configure, no
custom nodes, no hand-exported API workflows and no compatibility patching.

## Target hardware (decided)

- **Primary:** Windows 11, **AMD Radeon RX 9070 XT 16GB** (gfx1201, RDNA4), 64 GB system RAM
  recommended, ~140 GB free disk for the core packs + refinement pack.
- **GPU runtime:** **AMD ROCm 7.2.1 + PyTorch 2.9.1+rocm7.2.1 on Python 3.12** (official AMD
  Windows ROCm wheels, AMD Software 26.2.2+ driver). RDNA4 supports FP16 and FP8 in this stack.
- **DirectML is retired.** Upstream ComfyUI removed the DirectML backend; it is not coming back.
  The old DirectML patching machinery is v3-only and is not used by v4.
- Optional future target: NVIDIA CUDA build of the same engine (same manifest, different runtime
  wheels). Not part of Phase 1.

## Model stack (locked)

| Role | Model / pack | Notes | Licence |
|---|---|---|---|
| Video + native audio | **LTX-2.5 22B distilled** (`ltx-2.5`) | T2V, I2V, FLF2V, A2V, Retake, Dub-It; 48 kHz stereo audio; 8n+1 frames at 24 fps; ConvRot INT8 lower-VRAM files from Lightricks/LTX-2.5. | LTX-2.x Community Licence (gated HF, free commercial under $10M revenue) |
| DFR refinement (optional) | **LTX-2.5 DFR quality pack** (`ltx-2.5-refine`) | Pixel-spatial detailing IC-LoRA (327 MB, separate gated repo `Lightricks/LTX-2.5-22b-IC-LoRA-Pixel-Spatial-Upscaler`), temporal x2 upscaler (262 MB), duration head (3.8 MB), bf16 high-fidelity DiffVAE (1.47 GB) — enables the official DFR hero-shot pipeline (~1.9 GB). | same |
| Keyframes & character sheets | **Z-Image-Turbo 6B** (`z-image-turbo`) | 8-step, Apache-2.0, top photorealism/skin detail; Comfy-Org repack (INT8 ConvRot DiT, FP8 text encoder, VAE). | Apache-2.0 |
| Original score | **ACE-Step 1.5 Turbo** (`ace-step-1.5`) | 8-step 4.8 GB DiT + 1.7 B 5 Hz LM planner + VAE; MIT licence, explicit commercial-use grant for generated music; runs on AMD/CUDA/Intel. | MIT |
| Narration | Kokoro-82M ONNX (already owned by the product) or Qwen3-TTS 1.7B | Kokoro stays for fast CPU narration; Qwen3-TTS (Apache-2.0) is the later upgrade for expressive/cloned dialogue. | Apache-2.0 |
| Writer / director (optional) | **Qwen3 8B script writer** (`writer-qwen3-8b`) | Qwen3-8B Q4_K_M GGUF (5.03 GB) + llama.cpp b13863 Windows Vulkan server (MIT, ~31 MB zip); no external Ollama required; CPU fallback. External Ollama / LM Studio / llama-server also supported. | Apache-2.0 / MIT |

Rejected: Wan 2.5/2.6/3.0/HappyWan (closed API, no weights); Qwen-Image-2.1 / FLUX.2 dev / klein 9B
(non-commercial); Stable Audio Open (revenue-threshold); MiniMax H3 (optional only: territory
licence excludes US/EU/UK/South Korea, slow, 42.5 GB).

## Architecture — engine embedded, models app-owned

```
Electron / React UI (rewired)
        │  same-origin API
server (Node)
  ├── v4 model store          v4/server/model-store.mjs   (manifest, resumable downloads, SHA/size verify, licence gate)
  ├── v4 engine supervisor    (to build)                  (starts/stops the bundled hidden engine, picks GPU runtime)
  └── v4 pipeline workers     (to build)                  (writes/reads JSON job files, SSE progress)
        │
bundled Python 3.12 runtime (ROCm wheels, pinned)
  ├── ComfyUI 0.48.2 headless engine (inside app data/resources, loopback, app-owned port, never user-configured)
  │     native LTX-2.5 / Z-Image / ACE-Step graphs stored as internal templates (no custom nodes, no patches)
  ├── Kokoro ONNX worker
  └── llama.cpp worker (Qwen3.8)
```

- **"Embedded" means** the engine source, Python runtime and dependency versions are bundled and
  managed by the app. Model weights (40 GB+) are installed once through the in-app model store
  (`<dataRoot>/v4/models`) — one-click, resumable, licence-gated. No user enters paths, URLs,
  endpoints, workflows, or installs ComfyUI.
- **Model store** (implemented in Phase 0):
  - `v4/models.json` — pinned packs, exact files, byte sizes, SHA-256 where published, licence
    metadata, HF gated flags and runtime wheels.
  - `v4/server/model-store.mjs` — app-owned storage, licence acceptance, resumable HTTP Range
    downloads, gated-repo detection (401/403 → token guidance), size/SHA verification, `.verified`
    markers so multi-GB models are not re-hashed on every poll, dependency checks, removal.
  - HF token: user supplies one for the gated LTX-2.5 repo (`HF_TOKEN` env or installer field);
    token is never stored in plain text by the store and never logged.
- **Why the hidden engine is ComfyUI 0.48.2 native on ROCm:** the vendor's reduced-VRAM LTX-2.5
  files are Comfy-format ConvRot INT8; ComfyUI 0.48.x ships native LTX-2.5 (T2V/I2V/FLF2V/DFR with
  audio), Z-Image and ACE-Step support, and official Windows ROCm PyTorch is what AMD supports on
  RDNA4. Official `ltx-pipelines` (CUDA 12.7 / PyTorch ~2.7) remains an option for a future CUDA
  build, not the ROCm path.

## ROCm runtime pins (from AMD's official Windows PyTorch 7.2.1 instructions)

Python 3.12, driver 26.2.2+:
- `rocm_sdk_core`, `rocm_sdk_devel`, `rocm_sdk_libraries_custom`, `rocm-7.2.1` wheels/archive from
  `repo.radeon.com/rocm/windows/rocm-rel-7.2.1/`
- `torch-2.9.1+rocm7.2.1`, `torchaudio-2.9.1+rocm7.2.1`, `torchvision-0.24.1+rocm7.2.1` (cp312 win_amd64)
- verification: `torch.cuda.is_available() == True`, `torch.cuda.get_device_name(0)` shows the RX 9070 XT
- engine Python requirements pinned in `v4/engine/requirements.txt` (from ComfyUI 0.48.2, torch removed)

## Production pipeline (to build in Phase 1–2)

`Brief → local LLM screenplay + shot list (prompt, audio/sound description, duration 4–15 s, continuity notes) → Z-Image-Turbo first/last keyframes + character/location reference sheets → LTX-2.5 per shot (I2V/FLF2V + native audio; DFR for hero shots) → Retake/Dub-It fixes → ACE-Step score + Kokoro narration → editorial assembly (24 fps, clean cuts, captions) → master (H.264 + ProRes + Web)`.

Continuity: character/reference sheets generated once with Z-Image-Turbo; each shot anchored on
keyframes produced from those references; LTX Retake re-renders a failed time region without
rerolling the take; Dub-It re-voices without touching picture.

## Phases

| Phase | Scope | Status |
|---|---|---|
| 0 | Decision record, `v4/models.json` manifest, model store + tests | **Done** |
| 1 | Runtime installer (ROCm env + hidden engine + requirements lock), engine supervisor, native API workflow templates (Z-Image-Turbo, LTX-2.5 T2V with audio), v4 API routes, proof CLI; one real shot on the RX 9070 XT | **Done — verified on RX 9070 XT hardware** |
| 2 | Film pipeline: shot continuity (I2V/FLF2V/continuous, multi-take, final-frame extraction), shot-list schema + deterministic planner (LLM hook), project store, ACE-Step 1.5 score graph, Kokoro-82M narration worker, audio mix (ducking + EBU R128), editorial assembly (24 fps clean cuts), web MP4 + ProRes 422 HQ masters + captions + SHA-256 manifest, `/api/v4/film`, `film.mjs` CLI | **Done — verified on RX 9070 XT hardware.** DFR refine pack, Retake, Qwen3-TTS and the llama.cpp Qwen3.8 planner are deferred follow-ups |
| 3 | UI rewire: v4 Films page (brief → plan preview → render progress → project detail with player, shot previews, captions, loudness and downloads), Models page (5 packs + bundle runtime/licence/verify/remove/engine controls), delivery/shot file serving, two-pass EBU R128 loudness, v3 UI screens removed | **Done** - desktop smoke + build + tests pass. v3 server modules stay only for the legacy `test:node` suite and are dropped during Phase 4 packaging |
| 4 | Packaging: portable + NSIS installer (4.0.0-alpha.13) bundling UI, v4-only API, v4 manifest/requirements/workflows/Python helpers, base Python 3.12 (87 MB) + notices; models & ROCm runtime installed from the in-app Models page on consent; low-VRAM `--lowvram` mode; v3 modules excluded from the package; README rewrite | **Done** — packaged + portable smoke pass (`5 model packs, runtime rocm-windows-7.2.1-py312, no browser errors`); packaged `ContentEngine-4.0.0-alpha.13.exe` confirmed working on the RX 9070 XT. CUDA runtime build not shipped (optional future work) |

## Phase 1 status (implemented)

- `v4/server/engine-runtime.mjs` — installs the isolated Python 3.12 runtime (copied from the bundled interpreter), pip, AMD ROCm 7.2.1 wheels, pinned engine requirements, and the ComfyUI 0.48.2 headless source; verifies `torch.cuda.is_available()` on the ROCm GPU.
- `v4/server/engine-supervisor.mjs` — boots the hidden engine on an app-owned ephemeral loopback port with `--disable-all-custom-nodes`, app-owned model paths, input/output/temp folders; submits prompts and rejects prompts on HTTP errors with execution-error tracebacks.
- `v4/server/api.mjs` — `/api/v4/state`, model licence/install/verify/remove, runtime install, engine start/stop, `/api/v4/generate/keyframe`, `/api/v4/generate/shot`, `/api/v4/proof`; registered on the existing server when `v4/models.json` is present.
- `v4/engine/workflows/` — native API templates derived from the official ComfyUI 0.48.2 vertical templates: `z-image-turbo.json` (8-step keyframe graph), `ltx-2.5-t2v.json` (two-stage LTX-2.5 T2V graph: half-res stage 1 → spatial upscaler → 3-step stage 2 → tiled video decode + audio VAE decode → CreateVideo → SaveVideo), and `ltx-2.5-i2v.json` (same two-stage graph with `LoadImage` → `ResizeImageMaskNode` (longer edge 1536, lanczos) → `LTXVPreprocess` (18) → `LTXVImgToVideoInplace` first-frame conditioning in both stages; 0.7 first-frame strength, 1.0 at stage 2), and `ltx-2.5-flf2v.json` (single-stage full-resolution first+last-frame graph: both images resized to the output dimensions, `LTXVAddGuide` at frame 0 and the last frame, `LTXVCropGuides` after sampling, decoded with native audio).
- `v4/server/scene.mjs` — shot engine: `runShot` (modes `t2v`, `i2v`, `flf2v`, `continuous`; up to 3 takes with alternate seeds; imports first/last keyframes into the engine input folder; extracts each take's final frame via `v4/server/media.mjs`), `runKeyframeToShot` (Z-Image keyframe → LTX-2.5 I2V with native audio) and `runSequence` (chains shots through the previous shot's final frame; a `continuous` shot uses FLF2V when `lastFramePrompt` is given, otherwise I2V). Exposed as `POST /api/v4/generate/scene` and `POST /api/v4/generate/sequence`.
- `v4/server/media.mjs` + `v4/engine/extract_last_frame.py` — final-frame extraction: uses FFmpeg when found (`.deps/imageio_ffmpeg`, `CONTENT_ENGINE_FFMPEG`, or PATH), otherwise falls back to the bundled engine Python (PyAV + Pillow) so continuity works on a clean Windows install.
- On-hardware notes: the v4 engine/runtime lives in a space-free path (`%LOCALAPPDATA%\\ContentEngineV4` by default) because ROCm's `offload-arch.exe` fails on paths with spaces; Node `fetch` network failures fall back to Python `urllib` (Windows proxy/cert store) for both engine and model downloads.
- `v4/scripts/proof.mjs` — on-machine proof for the RX 9070 XT (`--sequence` runs the 2-shot Phase 2.1 continuity chain):
  ```
  set HF_TOKEN=hf_...   # after accepting the LTX-2.5 licence on HuggingFace
  node v4/scripts/proof.mjs --install-runtime --install-models --accept-license
  node v4/scripts/proof.mjs --sequence
  ```

## Phase 2 status (implemented)

- `v4/server/story.mjs` — FilmSpec validation (aspect ratios aligned to 64 px, 1–15 s shots on the 8n+1 grid, modes `t2v`/`i2v`/`flf2v`/`continuous`), prompt composition (visible action + cast + audio direction), deterministic brief → shot-list planner (mixed cuts/continuous, dialogue extraction, moods), and an `llm` hook that accepts a local planner response and falls back deterministically.
- `v4/server/project.mjs` — production project store under `<dataRoot>/v4/projects/<id>/` (`project.json`, `shots/`, `renders/`, `audio/`, `delivery/`).
- `v4/engine/workflows/ace-step-1.5.json` — native ACE-Step 1.5 Turbo score graph (ComfyUI split repack: `acestep_v1.5_turbo.safetensors`, `qwen_0.6b_ace15` + `qwen_1.7b_ace15`, `ace_1.5_vae`; `TextEncodeAceStepAudio1.5` → `EmptyAceStep1.5LatentAudio` → `ModelSamplingAuraFlow` → 8-step `KSampler` → `VAEDecodeAudio` → FLAC). Rendered by `renderAceStepScore`.
- `v4/engine/kokoro_speak.py` + `v4/server/narration.mjs` — Kokoro-82M ONNX worker in the bundled engine Python (13 voice aliases, batch segments over stdin JSON, 48 kHz pipeline-ready WAVs).
- `v4/server/audio-mix.mjs` — speech fitting (atempo ≤ 2×, word-boundary trimming), narration track on the shot grid, score/narration/native-shot-audio mix with sidechain ducking, EBU R128 loudness targets (web −14, film −16, broadcast −23 LUFS) and true-peak/LUFS measurement.
- `v4/server/assembly.mjs` — shot trims + 24 fps clean-cut concat (picture master + native-audio stem), SRT/VTT/ASS captions from the audible narration, H.264 web MP4, ProRes 422 HQ MOV master (PCM 24-bit), poster, delivery manifest and SHA-256 sums.
- `v4/server/film.mjs` — `runFilm` orchestrates a whole project: shots → ACE-Step score → Kokoro narration → assembly → mix → delivery; saves progress into `project.json`.
- API: `POST /api/v4/story/plan`, `GET/POST /api/v4/projects`, `GET/DELETE /api/v4/projects/:id`, `POST /api/v4/film`.
- `v4/scripts/film.mjs` — one-command Phase 2 proof:
  ```
  node v4\scripts\film.mjs --check
  node v4\scripts\film.mjs --install-runtime --install-models --accept-license
  node v4\scripts\film.mjs --brief "A lighthouse keeper opens the lantern room door at dusk." --seconds 20
  ```
- Model manifest updates: `ace-step-1.5` now pins the ComfyUI split repack (4 files, ~9.5 GB, SHA-256 pinned); new optional `kokoro-82m` pack (~0.35 GB). Engine requirements add `kokoro-onnx`, `soundfile` and `imageio-ffmpeg` (bundled FFmpeg for mixing/assembly/delivery), plus `kornia` (required at import time by `comfy_extras/nodes_post_processing.py`, which provides `ResizeImageMaskNode`) and the other official non-essential deps (`spandrel`, `pydantic`, `pydantic-settings`); the runtime records a requirements hash (`requirementsHash`) and installs changed requirements into an existing environment without redoing the ROCm wheels.
- Tests: `npm run test:v4` (model store, runtime installer logic incl. incremental requirements, supervisor with a fake engine, workflow templates/rendering for Z-Image / LTX-2.5 T2V-I2V-FLF2V / ACE-Step, scene & sequence chaining, story planner, project store, narration worker protocol, real-FFmpeg audio mix + editorial delivery, full `runFilm` integration with fake engine, API routes).
- On-hardware result: `node v4\scripts\film.mjs --brief "…" --seconds 20` passed on the RX 9070 XT (Phase 2 sign-off). Prerequisite fix: alpha.9 added `kornia` + official non-essential deps so `ResizeImageMaskNode` (in `nodes_post_processing.py`) loads.

### Hardware baseline — Phase 2 film proof (RX 9070 XT 16GB, ROCm 7.2.1, Windows 11, driver 26.12.1)

| Stage | Result |
|---|---|
| Plan | 4 shots, 20 s, 16:9, modes `i2v → continuous → i2v → continuous` |
| shot-01 (`i2v`, 5 s, 121 frames, 1280×704) | 481.4 s |
| shot-02 (`continuous`, FLF2V, 5 s, 121 frames) | 471.9 s |
| shot-03 (`i2v`, 5 s, 121 frames) | 414.7 s |
| shot-04 (`continuous`, FLF2V, 5 s, 121 frames) | 535.7 s |
| Score (ACE-Step 1.5, 20 s FLAC) + narration (Kokoro) + assembly/mix/export | ~79 s combined (remaining of total) |
| Mix | measured −17.53 LUFS against −14 target, true peak −1.49 dBTP (single-pass `loudnorm` in alpha.11; two-pass measure → linear-normalize fix added in Phase 3 so new renders land within ~0.5 dB of target) |
| Delivery | `web.mp4` 5.4 MB H.264, `master.mov` 195.0 MB ProRes 422 HQ, captions, `mixed-audio.wav`, `SHA256SUMS.txt` |
| Total | **1982.7 s (~33 min)** for a 20 s film (`PHASE 2 FILM PROOF PASSED`) |

Project: `a-lighthouse-keeper-opens-the-lantern-b3e3f690` under `%LOCALAPPDATA%\ContentEngineV4\v4\projects\`.

## Phase 3 status (UI rewire — done)

- **`src/App.jsx`** — v4 shell: brand header, **Films** / **Models** tabs, live engine pill (running / ready / not installed via 2 s `/api/v4/state` polling), global connectivity banner.
- **`src/v4/FilmsPage.jsx`** — brief textarea, title, aspect ratio (16:9, 9:16, 1:1, 4:5, 2.39:1), total length, seconds per shot, seed, takes, loudness target (web −14 / film −16 / broadcast −23 LUFS), score/narration toggles (disabled with hint when the optional pack is missing), installed-pack chips; **Plan shots** previews the deterministic shot list (mode, dimensions, prompt, dialogue, keyframe/last-frame prompts, mood, seed); **Render film** posts the spec to `/api/v4/film` and shows live stage, shot index, elapsed clock and estimated progress; project list + detail with the finished film player, loudness/true-peak stats, score/narration facts, deliverables download grid (web MP4, ProRes MOV, WAV, SRT/VTT/ASS, poster, manifest, SHA256SUMS), SRT preview and per-shot clip players.
- **`src/v4/ModelsPage.jsx`** — engine runtime card (installed/verified state, engine version, GPU verification output, pending-dependency notice, install/update/force-reinstall, start/stop engine) and one card per model pack: role, total/installed size, file checklist, licence link + Accept licence gate, HF token field for the gated LTX-2.5 repo (never stored), Install/Resume with live percent/stage progress, Verify, Remove.
- **Removed v3 UI**: `ContentStudio.jsx`, `ProviderStudio.jsx`, `AudioStudio.jsx`, `AssetBrandStudio.jsx`, `DeliveryStudio.jsx`, `ShotReviewTheater.jsx`, `ManagedServiceCard.jsx`, `standalone.css` (no ComfyUI endpoints, provider selectors, folders, model installers or manual workflow screens remain in `src/`).
- **Backend additions**: `GET /api/v4/projects/:id/delivery/:name` (allowlisted delivery files, Range-capable `sendFile`) and `GET /api/v4/projects/:id/shots/:shotId/video` (rendered shot clips constrained to the project folder); `server/index.mjs` gives v4 a space-free data root by default (`%LOCALAPPDATA%\ContentEngineV4`, override `CONTENT_ENGINE_V4_DATA_DIR`) so the packaged app with a spaced `%APPDATA%` path still runs ROCm, and shares models with the proof/film CLIs.
- **Two-pass loudness**: `mixFilmAudio` now mixes → measures → linear-normalizes (`loudnorm measured_*=…:linear=true`), tests assert the mix lands within 1.5 dB of the −14/−23 LUFS targets.
- **Desktop smoke** (`desktop/main.cjs` + `tests/desktop_smoke.mjs`) rewritten for v4: checks `/api/health`, `/api/v4/state`, the 5 pack cards and runtime card, and zero browser errors. `npm run desktop:test` passes: `5 model packs, runtime rocm-windows-7.2.1-py312, no browser errors`.
- Verified in the in-app browser against a live server: Films page renders and plans a 4-shot film; Models page renders all 5 packs with licence/token gates; project detail renders player, shot previews, stats, downloads and captions; no console errors.
- Not yet done (Phase 4): dropping legacy v3 server modules/routes from the packaged build, installer bundling of the engine/runtime, low-VRAM fallback, optional CUDA build, deferred DFR/Retake/Qwen3-TTS/llama.cpp planner.

## Phase 4 status (packaging — done)

- **Packaged app is v4-only**: `desktop/main.cjs` launches `server/index.mjs` with `CONTENT_ENGINE_V4_ONLY=1`; the server then registers only `/api/health` (v4 manifest check, no Python needed) and `/api/v4/*`, never importing the legacy v3 Node modules. Those stay in the repo only for the v3 `test:node` suite.
- **Installer contents** (`package.json` `build`): `dist/` UI, `server/index.mjs`, `v4/server`, v4 workflows + `kokoro_speak.py` + `extract_last_frame.py` inside `app.asar`; extra resources `resources/engine/v4/{models.json,engine/*}` (manifest, requirements, workflows, helpers), `resources/engine/runtime/python` (bundled Python 3.12 base, ~87 MB) and `resources/engine/licenses`. Total unpacked ~477 MB; artifacts: `ContentEngine-4.0.0-alpha.13.exe` (portable, 128.5 MB) and `ContentEngine-Setup-4.0.0-alpha.13.exe` (NSIS installer, 144.1 MB).
- **Resolved paths**: Python helper scripts and v4 workflows resolve from `CONTENT_ENGINE_ENGINE_ROOT` (`resources/engine`) when present, so spawned scripts work outside `app.asar`; `server/index.mjs` defaults v4 data to the space-free `%LOCALAPPDATA%\ContentEngineV4` and shares models with the CLIs; base Python is auto-detected (bundled 3.12 first, then `CONTENT_ENGINE_PYTHON`/`python`/`py -3.12`); startup no longer depends on a system Python.
- **Models & runtime are downloaded on consent** from the Models page (resumable, SHA-256, licence gates, HF token field); nothing heavy is inside the installer.
- **Low-VRAM mode**: Models page checkbox → `POST /api/v4/engine/config { lowVram }`, persisted in the supervisor and applied as ComfyUI `--lowvram` on the next/subsequent start (restarts the engine if it is running); also `CONTENT_ENGINE_LOW_VRAM=1`. `engine-supervisor` state exposes `lowVram`.
- **Tests**: new `v4/tests/server-v4-only.test.mjs` spawns the packaged-mode server and verifies health + v4 routes + 404 on legacy v3 routes; supervisor/API tests cover `--lowvram`. **43 v4 tests pass**; `npm run desktop:test` passes; packaged win-unpacked and portable builds both pass `tests/desktop_smoke.mjs`.
- **On-hardware result**: the packaged portable app (`ContentEngine-4.0.0-alpha.13.exe`) works on the RX 9070 XT (user confirmation, 2026-12-29) — installer, manifest and bundled Python paths all resolve outside `app.asar` and the app shares the `%LOCALAPPDATA%\ContentEngineV4` runtime/models installed earlier.
- **Not shipped**: CUDA runtime (optional future build), DFR refine workflow wiring, Retake, Qwen3-TTS, llama.cpp planner.

## Phase 4.1 status (higher quality clips + long-form content — alpha.15)

- **DFR high-quality pipeline**: `v4/engine/workflows/ltx-2.5-dfr.json` ports the official `video_ltx2_5_dfr_i2v` graph to a native API workflow: stage 1 at half resolution with `LTXVAddGeneratedKeyframes` (one detailing keyframe per second), stage 2 spatial ×2 with the pixel-spatial upscaler IC-LoRA (`LoraLoaderModelOnly`) + half-res `LTXVAddLatentGuide`, and an optional stage 3 temporal ×2 (121 → 241 frames, 24 → 48 fps) with `LTXVGeneratedKeyframesToGuides` (0.95), `LTXVFreezeLatent` audio and 5-step refinement. `renderLtx25Dfr({ temporalUpscale })` prunes stage 3 when not requested.
- **Quality pack updated** (`ltx-2.5-refine`, now ~1.9 GB instead of 8.7 GB): contains the pixel-spatial detailing IC-LoRA (327 MB from the separate gated `Lightricks/LTX-2.5-22b-IC-LoRA-Pixel-Spatial-Upscaler` repo — accept its terms too), temporal x2 upscaler (262 MB), duration head (3.8 MB) and the high-fidelity bf16 DiffVAE (1.47 GB). The unused distilled LoRA 450 was removed.
- **Quality modes** in FilmSpec/planner/UI: `standard` (two-stage LTX-2.5), `dfr` (DFR detailing + spatial ×2, 24 fps) and `dfr48` (DFR + temporal ×2, 48 fps). `validateFilmSpec` sets the film fps to 48 when any shot uses `dfr48`; DFR is allowed on `i2v` shots and `continuous` shots without `lastFramePrompt` (first/last-frame shots keep the standard graph). `runShot` requires the `ltx-2.5-refine` pack and routes to `renderLtx25Dfr`; assembly/delivery use the film fps.
- **Long-form planning**: up to 60 shots / 300 s per film (planner count limit raised 24 → 60); new shot-flow option `continuity: mixed | continuous | cuts` (`continuous` = every shot after the first continues from the previous final frame, a single flowing long take; `cuts` = fresh keyframe per shot). UI adds Quality, Shot flow, time estimate (~7.5/11/14 min per shot for standard/DFR/DFR+48) and refreshes the plan preview.
- **Resumable long renders**: `runSequence({ existing, onShot })` fingerprints each shot (`shotSignature`), reuses stored results whose video still exists and whose signature matches (continuous shots only while the preceding chain is intact), and falls back to re-extracting the previous final frame when needed. `runFilm({ resume })` checkpoints `project.json` after every shot, reuses previously composed score and narration tracks, and `POST /api/v4/film { projectId, resume: true }` resumes a failed/interrupted film; the project panel shows a **Resume render (done/total)** button. Options (loudness/music/narration) are persisted on the project and inherited by resume.
- **Tests**: 47 v4 tests pass — adds DFR workflow/renderer assertions (both 24 fps and temporal 48 fps graphs, pruned stage 3), DFR shot routing + refine-pack gate, resume/reuse/re-extraction logic, long-form planner/continuity/quality validation and API `resume`/quality pass-through.

## Phase 4.2 status (offline kit — alpha.16)

- **`v4/scripts/export-offline.mjs`** builds a self-contained kit for PCs without internet:
  ```
  node v4\scripts\export-offline.mjs --out E:\ContentEngineOffline --packs all --exe release\ContentEngine-4.0.0-alpha.16.exe
  ```
  It copies verified model files from `%LOCALAPPDATA%\ContentEngineV4\v4\models` into `models/` (resumable, `--verify` re-hashes), downloads the ROCm 7.2.1 wheels + a complete `pip download` wheelhouse for `v4/engine/requirements.txt` (including `pip`, `setuptools`, `wheel`, build backends and `get-pip.py`) into `wheels/`, copies/downloads the ComfyUI 0.48.2 source zip, optionally copies the portable exe, and writes `bundle.json` + `README-OFFLINE.txt`. `--packs` accepts `all` or a comma list; `--skip-wheels`/`--skip-engine` build a models-only kit.
- **Offline detection** (`v4/server/offline.mjs`): `CONTENT_ENGINE_OFFLINE_DIR`, the portable exe folder (`PORTABLE_EXECUTABLE_DIR`), the installed exe folder (or `offline/` subfolder), and `%LOCALAPPDATA%\ContentEngineV4\offline` are checked for `bundle.json`.
- **Model store offline install**: when the bundle contains a pack, `installPack` copies each missing file from `<bundle>/models/<path>` (streaming progress, size check, SHA-256 when known, `.verified` marker, partial files skipped) instead of downloading; the licence-acceptance gate still applies locally, gated packs require no HF token. Missing/corrupt bundle files fail with clear messages.
- **Runtime offline install**: `engine-runtime` boots pip from the bundled `get-pip.py` with `--no-index --find-links wheels pip`, installs the ROCm wheels from local decoded filenames (`torch-2.9.1+rocm7.2.1-…whl`, `rocm-7.2.1.tar.gz`, …), installs `requirements.txt` with `--no-index --find-links wheels`, and copies the local ComfyUI zip instead of downloading. No fetch/curl is attempted when the bundle has the files; missing pieces produce explicit errors.
- **Models UI**: an offline banner shows the bundle path, packs, wheelhouse and engine archive; pack cards show "Install from bundle" (no token field), and **Install all from offline bundle** installs every available pack sequentially with progress. Runtime install uses the bundle automatically.
- **Tests**: `v4/tests/offline.test.mjs` covers detection/summary, model-store offline install (licence gate, checksum mismatch, missing file, no network), full mocked offline runtime install (wheelhouse, get-pip, local engine zip, zero fetch calls), and an end-to-end `export-offline.mjs` models-only export → offline model install. **51 v4 tests pass.**

## Phase 4.3 status (progressive scene beats — alpha.17)

- The deterministic planner (`v4/server/story.mjs`) no longer repeats the same sentence for every shot:
  - `splitBeats` splits sentences into action clauses (commas/`then`/`and` before a verb, outside quotes) and carries the subject into verb-first follow-up clauses (e.g. "climbs the stairs, opens the door and whispers …" → three distinct shots).
  - `parseBeatText` derives subject / verb / object / trailing setting phrase heuristically for beat descriptions.
  - `expandBeatToShots` expands a single beat across N shots through a progressive arc (establishing wide → approach → reach → detail insert → key action → reaction → reverse consequence → aftermath/final wide, with additional angle/details templates for long expansions); the original sentence appears only in the key-action beat.
  - `buildShotBeats` distributes shots across beats; if the brief has more sentences than shots they are grouped ("…, then …") instead of dropped; framing labels for single-beat shots follow position (establishing → wide/medium/close/reverse/low-angle → final wide).
  - Dialogue is extracted per beat so spoken lines land on the beat that contains them; keyframe prompt joining no longer leaves double periods.
- Tests: new planner tests for progressive arc stages (4 and 5 shots, unique beats, original action once), compound-action splitting with inherited subjects/dialogue, and sentence grouping; **53 v4 tests pass.**

## Phase 4.4 status (NVIDIA CUDA support — alpha.18)

- `v4/models.json` now has `runtimes`: `rocm` (`rocm-windows-7.2.1-py312`, unchanged) and `cuda` (`cuda-windows-cu128-py312`, PyTorch 2.9.1+cu128 / torchvision 0.24.1+cu128 / torchaudio 2.9.1+cu128 from `download.pytorch.org/whl/cu128`, env dir `engine/cuda-cu128`). `runtime` remains the ROCm profile for compatibility.
- `v4/server/gpu.mjs`: backend auto-detection — `CONTENT_ENGINE_GPU_BACKEND=cuda|rocm` override, else `nvidia-smi`, else Windows `Win32_VideoController` names (NVIDIA → cuda, AMD/Radeon → rocm), else rocm. `createEngineRuntime` picks the profile (injectable `backend`/`detectBackend` for tests), reports `backend`, `label`, `gpu`, `driver`, `gpuDetected` in state, and uses the right env dir, wheel list and messages (CUDA install progress stage `torch`).
- Offline kit (universal since alpha.19): `export-offline.mjs` defaults to `--backend all` and downloads **both** wheelhouses into `wheels/rocm/` and `wheels/cuda/`; `--backend auto|cuda|rocm` builds a smaller single-vendor kit. `bundle.json` stores `wheelsByBackend` (runtimeId, dir, files, bytes per backend); `engine-runtime` auto-detects the target PC's GPU, picks the matching wheelhouse folder and fails with a clear message if the kit only has the other vendor; legacy flat `wheels/` bundles remain supported. Models offline card lists wheelhouses per backend and warns on mismatch; model files stay backend-independent.
- Models UI shows the detected backend (`AMD ROCm 7.2.1` / `NVIDIA CUDA 12.8`), uses `--backend`-specific labels; `STAGE_LABELS` covers CUDA wheel install; proof/film CLI messages are backend-neutral.
- Tests: `v4/tests/gpu.test.mjs` (env override, nvidia-smi, WMI NVIDIA/AMD, default), a CUDA runtime test (auto-detect cuda profile, cu128 wheels, envDir `cuda-cu128`), and a universal-kit test (both wheelhouses in one bundle, CUDA PC selects `wheels/cuda`, zero network); manifest validation checks runtime profiles. **56 v4 tests pass.** NVIDIA hardware run (install CUDA runtime + render on an RTX GPU) is still to be verified by the user.

## Phase 4.5 status (local script writer — alpha.20)

- **`v4/server/screenplay.mjs`**: a multi-agent screenplay pipeline adapted from NovelAgents:
  plot architect → character designer → production designer → scene outliner → scene writer →
  script critic/rewriter (scored, configurable rounds/threshold) → continuity supervisor + fixer →
  screenplay formatter → validated FilmSpec (one scene = one shot). It returns
  `content-engine/v4-screenplay` (title, logline, theme, cast, locations, world, scenes with action,
  dialogue, camera, sound, keyframe prompts, critic scores, revisions, continuity report, scriptText).
- **Local-only writer adapters**: `detectWriterLLM()` probes explicit `CONTENT_ENGINE_WRITER_BASE_URL`
  / `NOVEL_LLM_*` first, then Ollama `127.0.0.1:11434`, LM Studio `127.0.0.1:1234/v1`, llama-server
  `127.0.0.1:8080/v1`. Every URL must be loopback or it is refused before any request. Ollama cloud
  models (`:cloud` / `remote_host`) and embedding models are filtered out; Ollama calls use
  `think: false`, `format: json`, `num_ctx: 8192`; truncated JSON is salvaged by closing open strings
  and brackets. The writer server/model is not bundled (Ollama/LM Studio is an external local
  prerequisite, as with NovelAgents); the deterministic planner remains the fallback.
- **API**: `GET /api/v4/writer/status`, `POST /api/v4/screenplay` (async job `kind: 'screenplay'`,
  stage/percent/scene progress), and `POST /api/v4/film` accepts `{ spec, screenplay }` to store the
  screenplay on the created project.
- **UI**: Films page shows writer status with **Check again**; **Write script** streams stage progress
  and renders the screenplay card (logline, cast, critic scores, rewrite/continuity-fix counts,
  readable script, scene list). **Render film** sends the screenplay with the spec; project detail
  has a collapsible full screenplay.
- **Tests**: `v4/tests/screenplay.test.mjs` (loopback guard, JSON/harmony parsing + truncation salvage,
  Ollama/LM Studio/llama-server detection with cloud/embedding filtering, full mock-writer pipeline,
  critic rewrite loop, continuity fix, scene limits, FilmSpec conversion incl. DFR) plus API route
  coverage in `v4/tests/api.test.mjs`. **63 v4 tests pass.**
- **Live check:** generated a 2-scene screenplay on the dev machine through local Ollama `qwen3:8b`
  (plot → cast → world → outline → scenes → continuity found 1 issue and the fixer corrected it →
  formatted script + 2-shot FilmSpec). Critic rewrite scoring/revision was verified with the mock
  writer; full critique rounds with a live model are not yet benchmarked.

## Phase 4.6 status (bundled script-writer model — alpha.21)

- **New optional model pack `writer-qwen3-8b`** (~5.06 GB) in `v4/models.json`: official
  `Qwen/Qwen3-8B-GGUF` `Qwen3-8B-Q4_K_M.gguf` (5,027,783,488 bytes, SHA-256 pinned, Apache-2.0) and
  `llama-b13863-bin-win-vulkan-x64.zip` (31,264,206 bytes, SHA-256 pinned, llama.cpp MIT, Vulkan
  build). One binary works on AMD and NVIDIA Windows GPUs; installs through the existing Models page,
  SHA-256 verification and offline kit (`--packs all` or `...,writer-qwen3-8b`). No Ollama or
  LM Studio needed.
- **`v4/server/writer-runtime.mjs`**: app-owned runtime. Extracts the zip with a built-in zlib zip
  reader (no external unzip, path-traversal guarded) into `v4/models/writer/llama.cpp-b13863-vulkan`,
  spawns `llama-server.exe -m <gguf> --host 127.0.0.1 --port <ephemeral> -c 8192 -ngl 99 --parallel 1
  --no-webui --reasoning-budget 0`, polls `/health`, retries once with `-ngl 0` (CPU) if the GPU
  launch exits early, and exposes stop/idle-stop. The server is loopback-only, stops after 3 idle
  minutes, is killed on shutdown, is stopped before `/api/v4/models/:id/remove`, and is stopped
  before `/api/v4/film` starts rendering so it never holds VRAM during LTX-2.5 shots.
- **Writer service**: bundled pack is used automatically unless explicit `CONTENT_ENGINE_WRITER_*` /
  `NOVEL_LLM_*` is set; status reports `managed: true`, `provider: 'llama.cpp'`, `model: 'qwen3-8b'`;
  generation sends a `writer:load` stage while the model starts and schedules idle stop afterwards.
- **UI**: Films writer status shows "Bundled script writer ready: qwen3-8b (llama.cpp) — runs on your
  GPU, no Ollama needed."; Models page lists the new `writer` pack card with its licence/files.
- **Tests**: `v4/tests/writer-runtime.test.mjs` (zip extraction + traversal rejection, fake
  llama-server startup/args/reuse/stop, CPU fallback, missing-file/startup errors, service routing
  through managed runtime, explicit-endpoint priority), manifest assertions and API stop-before-render
  check. **69 v4 tests pass.**
- **Live check:** generated a 2-scene screenplay through the bundled runtime on the build machine
  (NVIDIA GPU, Vulkan llama.cpp b13863, Qwen3-8B Q4_K_M, `-ngl 99`): all stages ran, the continuity
  checker found 1 issue, the fixer applied it, the screenplay formatted and the server stopped
  cleanly (`stopped: true`) in ~30 s. First run that exposed an idle-timer race (server killed after
  60 s mid-generation) led to removing the idle timer from `ensureStarted`; it is now armed only
  after a generation finishes, and a unit test covers it. AMD RX 9070 XT live run still pending.

## Phase 4.7 status (portable runtime-install fix — alpha.22)

- **Symptom:** in the portable build, clicking **Install engine runtime** could fail with
  `Bundled Python runtime not found at C:\Users\...\Temp\<portable>\resources\engine\runtime\python\python.exe`
  when that `%TEMP%` extraction copy was removed while the app was open (temp cleaner, antivirus,
  or another portable launch using the shared extraction folder).
- **Fix:** `desktop/main.cjs` copies the bundled Python 3.12 once into
  `%LOCALAPPDATA%\ContentEngineV4\v4\base-python\3.12` before starting the API server (atomic
  staging + rename, skipped if already cached) and passes that persistent path to the server.
  `v4/server/engine-runtime.mjs` also falls back to the same cache if the configured path has
  vanished, and its error now explains the restart/antivirus checks.
- **Tests:** new `engine-runtime.test.mjs` case simulates a vanished portable temp path and verifies
  the install succeeds from `v4/base-python/3.12`, plus the clearer error when no copy exists.
  **70 v4 tests pass.** Packaged smoke confirmed the portable launch creates
  `%LOCALAPPDATA%\ContentEngineV4\v4\base-python\3.12\python.exe` before any runtime install.

## Phase 4.8 status (cinematic script → film — alpha.23)

- **Multi-shot screenplay coverage.** `buildFilmSpecFromScreenplay` accepts `sceneShots: 'auto' | 1 | 2 | 3`
  (and `targetShots`); `allocateSceneShots` distributes the film's requested shot budget across scenes
  (richer/dialogue scenes first), and each scene expands into `-est` establishing, `-act` key action
  and `-react` reaction coverage shots within the same total length. Mixed flow uses i2v establishing
  → continuous action → i2v reaction; cuts all i2v; long take all continuous after the first.
  Three-shot scenes split multi-speaker dialogue between action and reaction beats.
- **Per-character voices.** FilmSpec shots now validate `dialogueLines: [{ speaker, line, voice }]`
  (derived `dialogue` string kept for captions/legacy). `buildFilmSpecFromScreenplay` assigns each cast
  member a distinct Kokoro voice (`cedar`, `alloy`, `nova`, ...); `film.mjs` passes the first line's
  voice per shot to Kokoro instead of always using `narration.voice`. Legacy planner specs fall back
  to the narrator voice unchanged.
- **Script → spec rebuild without re-running the writer.** New `POST /api/v4/screenplay/spec` rebuilds
  a shot list from an existing `content-engine/v4-screenplay` (quality, continuity, aspect ratio,
  takes, seed, sceneShots; title override). Fixed sceneShots means N shots per scene; auto keeps the
  script's planned shot budget. The Films page adds a **Script shots per scene** selector (default
  *Cinematic — 2–3 shots*), sends `sceneShots` to `/api/v4/screenplay`, and on Render film rebuilds
  the spec from the screenplay when only render options changed (same brief/length); changing the
  brief or length falls back to the deterministic planner as before. Screenplay card shows scenes ·
  shots · duration.
- **Tests.** New/updated tests: shot-budget allocation, establishing/action/reaction expansion, mode
  patterns for mixed/cuts/long-take/DFR, dialogue split + voice assignment, cinematic
  `generateScreenplay` length preservation, API `sceneShots:'auto'` + `/api/v4/screenplay/spec`
  (auto/cuts/3-per-scene/validation), film narration voice pass-through. **73 v4 tests pass.**
- **Not yet verified live:** a full GPU render of a multi-shot scripted film on the RX 9070 XT
  (the pipeline pieces are identical to the verified planner path; the user can test via Write
  script → Render film).

## Phase 4.9 status (shot timeout + recovery — alpha.24)

- **Scaled shot timeouts.** `shotTimeoutMs(shot)` in `v4/server/scene.mjs` replaces the fixed 45 min
  per-shot timeout: Standard 5/10/15 s → 45/60/75 min; DFR → 90/120/150 min; DFR+48 → 120/150/180 min.
  `shot.timeoutMs` or `CONTENT_ENGINE_SHOT_TIMEOUT_MINUTES` overrides.
- **Interrupt on timeout/cancel.** `engine-supervisor.mjs` gained `interrupt()` (`POST /interrupt`
  on the loopback ComfyUI). `waitForPrompt` interrupts before throwing on timeout or abort, so a
  timed-out prompt is not left occupying the GPU ahead of a Resume render.
- **Actionable failures.** `runSequence` wraps shot errors as
  `Shot N/M "id" (mode[, quality][, Ns]) failed: …`; the Films page error banner adds a Resume hint,
  reloads projects on failure and selects the failed project so **Resume render** is immediately
  visible.
- **Tests.** New `scene.test.mjs` checks for timeout scaling/env override and wrapped failure
  context; `engine-supervisor.test.mjs` extended fake engine with `/interrupt` + slow prompt and
  verifies timeout triggers exactly one interrupt. **75 v4 tests pass.**

## Tests

```
npm run test:v4
npm run desktop:test     # Electron v4 launch smoke (build + 5 packs + Models page)
```
