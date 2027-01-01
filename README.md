# Content Engine v4 — Local Realism Film Studio

Prompt → finished short film, generated **entirely on your own hardware** with local open-weight
models. No cloud APIs, no accounts, no user-configured endpoints, folders, workflows or custom nodes.
You write a brief; Content Engine plans the shots, renders keyframes and LTX-2.5 video with native
audio, composes an original ACE-Step score, synthesizes Kokoro narration, mixes to EBU R128 loudness,
and exports a web MP4, a ProRes 422 HQ master, captions and a SHA-256 delivery manifest.

**Whitepaper:** [docs/WHITEPAPER.md](docs/WHITEPAPER.md) · [PDF](docs/Content-Engine-v4-Whitepaper.pdf) — the architecture, model choices, pipeline, verification record and honest limitations.

> Status: **v4.0.0-alpha.24** (prerelease). Phases 1–2 (film pipeline) and the packaged desktop app
> are verified on an AMD RX 9070 XT (ROCm 7.2.1, Windows 11); alpha.15 added the official LTX-2.5 DFR
> high-quality pipeline (optional 48 fps temporal upscale) and resumable long-form rendering;
> alpha.16 adds the **offline kit** (all models + runtime wheelhouse + engine source in one portable
> folder for PCs without internet); alpha.17 fixes the deterministic story planner so every shot is a
> distinct, progressive step in the scene; alpha.18 adds **NVIDIA CUDA 12.8** support alongside AMD
> ROCm in the same single app (auto-detected at startup); alpha.19 makes one offline kit carry
> wheelhouses for both GPU vendors; alpha.20 embeds a **multi-agent local script writer**;
> alpha.21 adds a **bundled script-writer model pack** (Qwen3-8B + llama.cpp Vulkan runtime) so the
> writer needs no Ollama or LM Studio; alpha.22 fixes the portable build's engine-runtime install
> when the `%TEMP%` extraction copy of the bundled Python is removed while the app is open (the
> interpreter is now cached in `%LOCALAPPDATA%\ContentEngineV4\v4\base-python\3.12` at startup,
> with a fallback in the installer); alpha.23 turns written screenplays into **cinematic multi-shot
> films** (establishing → action → reaction coverage per scene, dialogue split across shots,
> per-character Kokoro voices, and shot-list rebuilds without re-running the writer); alpha.24 makes
> shot timeouts scale with clip length and DFR quality, interrupts a timed-out engine prompt so
> Resume render is not queued behind it, reports which shot/mode/quality failed, and selects the
> failed project so **Resume render** is one click away. Desktop smoke tests also pass on the build
> machine. The previous stable v3.9.13 release remains on GitHub Releases.

## Download & run (packaged app)

Prebuilt Windows artifacts are attached to the latest v4 prerelease on
[GitHub Releases](https://github.com/LenSyrudas/content-engine/releases):

- **`ContentEngine-4.0.0-alpha.24.exe`** — portable app. Double-click; no install step.
- **`ContentEngine-Setup-4.0.0-alpha.24.exe`** — NSIS installer (Start Menu / Desktop shortcut).
- `SHA256SUMS-v4.0.0-alpha.24.txt` — checksums for both artifacts.

The app is unsigned (`Unknown Publisher` warning → More info → Run anyway). Both packages bundle
the UI, the v4 local API, the hidden engine launcher and the bundled Python 3.12 base runtime
(~130–145 MB). **Model weights and the GPU runtime are not in the installer**: on first launch open
**Models**:

1. **Install engine runtime** — copies the bundled Python 3.12, installs AMD ROCm 7.2.1 PyTorch
   wheels, the pinned ComfyUI 0.48.2 dependencies, the hidden headless engine source and bundled
   FFmpeg (~6–8 GB download, one time). Verified on GPU at the end.
2. **Accept the LTX-2.5 Community Licence** and paste a HuggingFace read token for the gated
   `Lightricks/LTX-2.5` repo (token is sent only with the download request, never stored).
3. **Install packs** (resumable, SHA-256 verified):
   - Z-Image-Turbo 6B — keyframes (~11.6 GB) — Apache-2.0
   - LTX-2.5 22B distilled INT8 ConvRot — video + native audio (~37.9 GB) — gated LTX-2.x licence
   - ACE-Step 1.5 Turbo — original score (~9.5 GB) — MIT
   - Kokoro-82M — narration (~0.35 GB) — Apache-2.0
   - Optional LTX-2.5 DFR quality pack (~1.9 GB): pixel-spatial detailing IC-LoRA (from the separate
     gated `Lightricks/LTX-2.5-22b-IC-LoRA-Pixel-Spatial-Upscaler` repo — accept its terms too),
     temporal ×2 upscaler, duration head and the bf16 high-fidelity VAE
   - Optional **Qwen3 8B script writer** (~5.1 GB, Apache-2.0): Qwen3-8B Q4_K_M GGUF plus the
     llama.cpp b13863 Vulkan server (MIT). Runs on AMD or NVIDIA via Vulkan (CPU fallback); after
     install the **Write script** button works on its own — no Ollama or LM Studio needed

Then open **Films**, write a brief and either **Plan shots** (fast deterministic beat planner) or
**Write script** (local LLM writes a screenplay and a cinematic shot list), review the plan and
**Render film**. A 20 s four-shot film takes roughly 30–35 minutes on an RX 9070 XT in Standard
quality (about 8 min per 5 s 1280×704 shot); a 60 s twelve-shot scripted film is about 90 minutes and
can be resumed if interrupted.

### Local script writer — a proper screenplay, written on your machine

Install the optional **Qwen3 8B script writer** pack on the Models page (or already have Ollama /
LM Studio running) and Films shows the writer as ready with a **Write script** button.
The multi-agent pipeline in `v4/server/screenplay.mjs` was adapted from the NovelAgents architecture:
it breaks the story, designs the cast, builds the world/locations, outlines scenes, writes each
scene as a shootable beat (action, dialogue, camera, ambience/SFX/music, keyframe prompt), sends every
scene through a script critic that rewrites weak scenes, checks and fixes continuity, then formats
the screenplay and converts it into a validated FilmSpec. The result appears as a readable
screenplay with per-scene critic scores, and **Render film** saves it with the project.

**Cinematic script → film (alpha.23).** In the Films page, **Script shots per scene** defaults to
*Cinematic — 2–3 shots*: each screenplay scene is broken into coverage shots that fit your total
film length (for example 20 s at 5 s/shot = 4 shots over 2 scenes; 60 s = 12 shots over ~5 scenes):
- `-est` **establishing** — wide setup of the location and cast (no dialogue; starts a new scene)
- `-act` **action** — the scene's key action and dialogue, continuing from the establishing frame
- `-react` **reaction** — close-up reaction beat; when a scene has dialogue from two speakers, the
  lines are split across the action and reaction shots so each speaker is heard in their own voice
Pick **1 — one shot per scene** for the fastest render, or fixed **2** / **3** shots per scene.
Each cast member gets a distinct Kokoro voice (cedar, alloy, nova, …) carried on the FilmSpec's
`dialogueLines`; dialogue is captioned as before. Changing Clip quality, Shot flow, Aspect ratio,
Takes, Seed or Script shots per scene keeps the screenplay and rebuilds the shot list without
re-running the writer (`POST /api/v4/screenplay/spec`). The writer handles up to 24 scenes / 60
shots (e.g. 120 s at 5 s per shot); for longer films render in parts or use **Plan shots** (up to 60
shots / 5 minutes).

- **Bundled writer (recommended):** after installing the `writer-qwen3-8b` pack, Content Engine
  launches its own llama.cpp server from the model store on an ephemeral `127.0.0.1` port when you
  click **Write script**, using the Qwen3-8B GGUF on your GPU (Vulkan) with an automatic CPU
  fallback. It never asks for Ollama or LM Studio, stops after 3 idle minutes, and is stopped
  immediately before a film render starts so it does not hold VRAM that LTX-2.5 needs.
- **External servers still supported (loopback only):** Ollama `127.0.0.1:11434`, LM Studio
  `127.0.0.1:1234/v1`, or llama-server `127.0.0.1:8080/v1`; or set `CONTENT_ENGINE_WRITER_BASE_URL`
  (and optionally `CONTENT_ENGINE_WRITER_MODEL` / `CONTENT_ENGINE_WRITER_API_KEY`). An explicit
  endpoint takes priority over the bundled writer; otherwise Ollama etc. are used when the bundled
  pack is not installed.
- **Local-only by construction:** every writer URL must resolve to `localhost` / `127.0.0.1` / `::1`
  — non-loopback URLs are refused before any request is sent, and the bundled server binds only to
  `127.0.0.1`. Nothing leaves your PC.
- **No writer model at all?** Use **Plan shots** — the deterministic planner still works offline.
- **API:** `GET /api/v4/writer/status`, `POST /api/v4/screenplay` (returns a screenplay + FilmSpec;
  optional `sceneShots: 'auto' | 1 | 2 | 3`, default 1 for API callers), `POST /api/v4/screenplay/spec`
  (rebuild the shot list from an existing screenplay with new options), then `POST /api/v4/film` with
  `{ spec, screenplay }` to render and keep the script on the project.
- **Status:** verified live with the bundled `writer-qwen3-8b` pack (llama.cpp Vulkan + Qwen3-8B on
  the build machine's NVIDIA GPU): a 2-scene screenplay including a continuity fix in ~30 s, and
  with local Ollama `qwen3:8b`. Covered by unit tests against a mock writer, fake local endpoints and
  a fake bundled process (including the critic rewrite loop, CPU fallback and LM Studio /
  llama-server adapters). Not yet verified live on AMD hardware (the same Vulkan binary is used) or
  with critic rewrite rounds against a real model. Small local models vary in JSON reliability;
  prefer an instruct model that follows JSON well, such as `qwen3:8b` or `qwen3:14b`.

### Story planning — every shot is a different step in the scene

The deterministic planner splits the brief into sentence **and clause** beats (compound actions like
“…climbs the stairs, opens the lantern room door and whispers …” become three separate shots, with the
subject carried over). One-sentence briefs are expanded through a progressive shot arc — establishing
wide shot → approach → reach/pre-action → detail insert → **key action** (the original sentence) →
reaction → aftermath/final wide shot — using the parsed subject, object and setting, instead of
repeating the same sentence with a different camera label. Extra sentences are grouped into shots
rather than dropped.

### Higher quality clips & long-form content

- **Clip quality** (Films → *Clip quality*): **Standard** = two-stage LTX-2.5 (fast); **High · DFR**
  = official Diffusion Fidelity Rendering path — half-res stage 1 with generated detailing keyframes
  (one per second), spatial ×2 stage 2 with the pixel-spatial upscaler IC-LoRA and half-res latent
  guide; **High + smooth** adds the temporal ×2 stage (121 → 241 frames, 48 fps) with stage-2
  keyframes pinned as guides and audio frozen. DFR needs the DFR quality pack and is used for `i2v`
  and `continuous` shots (first/last-frame shots stay on the standard graph).
- **Shot flow**: *Mixed* cuts & continuous (default), *Long take* (every shot after the first
  continues from the previous final frame), or *Cuts* (fresh keyframe per shot).
- **Long-form**: up to 60 shots / 5 minutes per film (planner raised from 24 to 60 shots), with
  project.json checkpointed after every shot.
- **Resume**: if a long render fails or is stopped, open the project and click **Resume render** —
  finished shots (matched by a shot fingerprint), the score and narration are reused, and only the
  remaining shots are rendered (or `POST /api/v4/film { projectId, resume: true }`). A failed render
  reloads the project list and selects the failed project automatically.
- **Shot timeouts (alpha.24)**: a timed-out shot interrupts the ComfyUI prompt (freeing the GPU so
  Resume render can retry cleanly) and names the failing shot, mode, quality and length. Standard
  timeouts are 45 min for a 5 s shot, 60 min for 10 s and 75 min for 15 s; DFR gets 90/120/150 min
  and DFR+48 gets 120/150/180 min. Override all shots with
  `CONTENT_ENGINE_SHOT_TIMEOUT_MINUTES=<minutes>`. If a shot does not finish, close other GPU apps
  (browsers with hardware acceleration, Ollama/LM Studio with a model loaded), keep the writer
  model's bundled runtime (it is stopped automatically before rendering), and use Standard quality
  for the first full film test.

### Offline kit — use on another PC with no internet

On the machine that already has the models/runtime installed (extract the source zip to get the script):

```powershell
node v4\scripts\export-offline.mjs --out "E:\ContentEngineOffline" --packs all --exe "C:\path\to\ContentEngine-4.0.0-alpha.24.exe"
```

With every optional pack installed this produces one ready-to-copy folder (~71 GB, needs `E:` free
space) containing:
- the portable exe + `bundle.json` + `README-OFFLINE.txt`
- `models\` — all selected packs (~66 GB; `--packs` accepts `all` or a comma list; `--skip-wheels --skip-engine` makes a models-only kit). `--packs all` exports only packs installed on this PC — if you have not installed the new `writer-qwen3-8b` pack yet, either install it first (Models page) or list the older packs explicitly: `--packs z-image-turbo,ltx-2.5,ace-step-1.5,kokoro-82m` (add `ltx-2.5-refine` if installed).
- `wheels\rocm\` + `wheels\cuda\` — pip wheelhouses for both GPU vendors (AMD ROCm 7.2.1 and NVIDIA CUDA 12.8, each with PyTorch + all requirements + pip/build tools) + `get-pip.py`
- `comfyui-0.48.2.zip`

**One app, one kit, either GPU:** the same app detects AMD vs NVIDIA and installs the right runtime.
By default the export includes **both** wheelhouses (`--backend all`), so the kit works on an AMD or
NVIDIA PC; the app picks the matching folder on the target machine. Use `--backend auto` (this PC
only), `--backend cuda`, or `--backend rocm` to build a smaller single-vendor kit. Model files are
shared across backends; if a single-vendor kit is used on the other vendor's PC, model installation
still works and the app warns that only the runtime wheelhouse is missing.

On the target PC (allow ~150 GB free: copied models + runtime env + projects):
1. Copy the whole folder (USB / external SSD) and run the exe inside it. The app auto-detects
   `bundle.json` next to the portable exe (or set `CONTENT_ENGINE_OFFLINE_DIR`, or place the bundle at
   `%LOCALAPPDATA%\ContentEngineV4\offline`).
2. **Models** shows **Offline bundle detected** → **Install engine runtime** (uses the local
   wheelhouse + engine zip; no AMD/PyPI/GitHub access).
3. Accept the LTX licences on their cards (local click, no internet), then **Install all from offline
   bundle** — files are copied and verified from `models\` with no HuggingFace token.
4. Render films as usual; generation and the UI are fully local.

Personal offline copies only: Z-Image-Turbo, ACE-Step and Kokoro are Apache-2.0/MIT, but the LTX-2.5
and DFR files come from gated Lightricks repos under the LTX-2.x Community Licence — do not
redistribute those weights.
Finished projects live in `%LOCALAPPDATA%\ContentEngineV4\v4\projects\<id>\` with deliverables under
`delivery\` (`web.mp4`, `master.mov`, `mixed-audio.wav`, `captions.srt/.vtt/.ass`, `poster.jpg`,
`delivery-manifest.json`, `SHA256SUMS.txt`).

**Low-VRAM mode**: enable *Low-VRAM mode* on the Models page (or set `CONTENT_ENGINE_LOW_VRAM=1`) to
start the hidden engine with ComfyUI's `--lowvram` flag for 8–12 GB GPUs (slower, less VRAM).
An NVIDIA/CUDA runtime is not shipped yet.

## Requirements

- Windows 11 x64, 64 GB system RAM recommended, ~140 GB free disk for runtime + all packs
- **AMD Radeon RX 9070 XT 16 GB** (gfx1201, RDNA4) — primary verified target, AMD driver 26.2.2+
  (tested on 26.12.1) → runtime profile `rocm-windows-7.2.1-py312` (ROCm 7.2.1 PyTorch 2.9.1)
- **NVIDIA GeForce RTX 20/30/40/50 series** (CUDA 12.8) → runtime profile `cuda-windows-cu128-py312`
  (PyTorch 2.9.1+cu128, torchvision 0.24.1+cu128, torchaudio 2.9.1+cu128 from download.pytorch.org);
  needs an NVIDIA display driver with CUDA 12.8 support (570+ recommended). Auto-detected via
  `nvidia-smi` / Windows video controllers; override with `CONTENT_ENGINE_GPU_BACKEND=cuda|rocm`.
  The engine UI, models, film pipeline, long-form/resume, DFR quality modes and offline kit are
  identical on both backends.
- Data folder must be space-free: defaults to `%LOCALAPPDATA%\ContentEngineV4` (override with
  `CONTENT_ENGINE_V4_DATA_DIR`). ROCm's `offload-arch.exe` fails on paths containing spaces.

## Run from source

```powershell
npm install
npm run dev          # API on 127.0.0.1:7272 + web UI on http://localhost:5173 (no Electron needed)
npm run desktop      # Electron desktop shell (requires the Electron binary to be installed)
```

From source, the v4 UI shares the same data folder (`%LOCALAPPDATA%\ContentEngineV4`) as the app
and the command-line tools, so models/runtime downloaded once are reused everywhere.

Command-line film/proof (no browser or Electron needed; useful on a render machine):

```powershell
node v4\scripts\proof.mjs --check
node v4\scripts\proof.mjs --install-runtime --install-models --accept-license   # Phase 1 proof
node v4\scripts\film.mjs  --install-runtime --install-models --accept-license   # Phase 2 film proof
node v4\scripts\film.mjs  --brief "A lighthouse keeper opens the lantern room door at dusk." --seconds 20
```
Set `HF_TOKEN` in the shell before installing the gated LTX-2.5 pack from the CLI.

## Architecture

```
Electron / React UI (src/: Films + Models pages)
        │ same-origin /api/v4/*
Node API server (server/index.mjs → v4/server/*)
  ├── model store      manifest, resumable downloads (Node fetch + Python urllib fallback), SHA-256, licence gate
  ├── engine runtime   isolated Python 3.12 copy, auto-detected AMD ROCm 7.2.1 or NVIDIA CUDA 12.8 PyTorch wheels, pinned requirements (hash-tracked), ComfyUI 0.48.2
  ├── engine supervisor hidden ComfyUI on ephemeral loopback port, app-owned model paths, native API workflows
  └── film pipeline    story planner → Z-Image keyframes → LTX-2.5 T2V/I2V/FLF2V → ACE-Step score →
                       Kokoro narration → FFmpeg mix/assembly → H.264 + ProRes delivery
```

- Native API workflow graphs (no custom nodes, no patches) live in `v4/engine/workflows/`:
  `z-image-turbo.json`, `ltx-2.5-t2v.json`, `ltx-2.5-i2v.json`, `ltx-2.5-flf2v.json`, `ace-step-1.5.json`.
- Full design decisions, model stack rationale, hardware baseline timings, phase status and API
  reference: **[v4/README.md](v4/README.md)**.
- Packages ship only the v4 server/UI (`server/index.mjs`, `v4/server`, `v4/engine`, `dist`). The
  legacy v3 Python/Node modules stay in the source tree solely for the v3 test suite and are never
  loaded when `CONTENT_ENGINE_V4_ONLY=1` (the packaged desktop app).

## Development & tests

```powershell
npm run test:v4        # 56 v4 tests: model store, runtime installer, supervisor, workflows (incl. DFR),
                       # scene/DFR/resume, story/project, narration protocol, real-FFmpeg audio/assembly,
                       # runFilm + resume, v4-only server bootstrap, API routes
npm run test:node      # legacy v3 integration suites + v4 tests
npm run desktop:test   # build UI + Electron v4 smoke (5 packs, Models page, no browser errors)
npm run desktop:pack   # unpacked Windows build in release\build-<version>-<pid>\win-unpacked
npm run desktop:dist   # portable .exe + NSIS setup in release\ (add CONTENT_ENGINE_UPDATE_URL for updates)
python scripts\render_whitepaper.py   # regenerate docs\Content-Engine-v4-Whitepaper.pdf from docs\WHITEPAPER.md (needs reportlab)
```

Packaged smoke test against the built artifacts:

```powershell
node tests\desktop_smoke.mjs "release\ContentEngine-4.0.0-alpha.24.exe"
node tests\desktop_smoke.mjs "release\build-4.0.0-alpha.19-<pid>\win-unpacked\Content Engine.exe"
```

Packaging notes: `electron-builder` bundles `dist/`, `server/index.mjs`, `v4/server`, v4 workflows
and Python helpers, the icon, and (extra resources) `v4/models.json` + `v4/engine` + the bundled
Python 3.12 base runtime + third-party notices under `resources/engine/`. Windows artifacts are
unsigned unless `CSC_LINK`/`WIN_CSC_LINK` is supplied.

## Privacy & licensing

Content Engine runs local models only, binds its API to loopback and makes network requests only
for user-initiated software/model downloads (AMD ROCm wheels, PyPI packages, GitHub engine source
and HuggingFace/GitHub model files). See [licenses/README.md](licenses/README.md) for model and
component licences (LTX-2.x Community Licence, Apache-2.0, MIT, GPL-3.0 for the unmodified ComfyUI
engine). Generated media is yours to use subject to those model licences.
