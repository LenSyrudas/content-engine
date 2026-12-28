# Content Engine 3.9.13

Content Engine is a standalone Windows desktop production suite for prompt-driven cinematic content. It is independent from PromptCut and Content Machine, with its own app identity, local workspace, API, and executables. Five specialist agents develop the brief, screenplay, shot design, sound direction, and production review.

## Running the app

**New here? Just run `setup\Setup Content Engine.cmd`** (double-click it). It checks/installs Node.js 22+ and Python 3.12+ (via Windows' built-in `winget` when missing), installs Python and Node dependencies, builds the front-end, and detects your GPU to tell you which generation path fits — then prints exactly what to do next. Safe to re-run. `setup\setup.ps1` contains the same logic if you prefer inspecting/running it directly.

Two ways to use Content Engine after setup:

- **Run from source**: `npm run dev` (browser UI) or `npm run desktop` (Electron shell).
- **Package a standalone Windows app**: `npm run desktop:dist` produces `release\ContentEngine-Setup-<version>.exe` (and a portable `.exe`) that bundles the Python runtime, Pillow/NumPy, FFmpeg, workflows, and the LTX extension — copy that single file to another PC and run it, no other installs needed.

## Run the desktop application

**Easiest — prebuilt download from [GitHub Releases](https://github.com/LenSyrudas/content-engine/releases):**

- **`ContentEngine-3.9.13.exe` (portable, recommended)** — the actual application. Double-click it and it runs, nothing installs. This is what most people want.
- **`ContentEngine-Setup-3.9.13.exe` (installer)** — this is an **installer, not the app**: double-clicking it opens a setup wizard (like any other Windows installer). Click through to install, then launch "Content Engine" from your Start Menu/Desktop shortcut. Don't expect the app to open just by double-clicking this file.

Both bundle Python, Pillow/NumPy, FFmpeg, workflows, and the LTX extension — nothing else to install besides the install step above. SHA-256 checksums ship alongside each release. Windows will show an "Unknown Publisher" warning (click More info → Run anyway) since this build is unsigned (see below).

- This project PC: double-click `Start Content Engine.cmd` to use the existing `.local-services` models — it automatically launches the newest `release\ContentEngine-*.exe` build. It prefers **LTX Video 2B** as the native video model whenever it is installed — LTX runs on any supported GPU, including AMD boards where Wan 2.2 (CUDA-only) cannot. Set `CONTENT_ENGINE_PREFERRED_VIDEO_MODEL=wan22` to force Wan 2.2 on an NVIDIA PC. The alternative DirectML profile selects adapter 1 (RTX 3090 Ti on this PC), compact DreamShaper keyframes and the LTX 2B workflow. The adapter number is machine-specific; use the installer on another PC.
- (If you built locally) Portable: `release\ContentEngine-3.9.13.exe`
- (If you built locally) Installer: `release\ContentEngine-Setup-3.9.13.exe`

Node.js, Python, Pillow, NumPy, and FFmpeg do not need to be installed separately. Python 3.12, Pillow, NumPy, and FFmpeg are bundled. Projects and media are stored in Content Engine’s own Windows application-data workspace, and downloads use a native save dialog. ComfyUI, Piper, generative checkpoints, video models, and voice models are separate optional installations and are not bundled.

The supplied local build is an unsigned test build unless a signing certificate is supplied at packaging time. Windows may display an Unknown Publisher warning. Automatic updates are disabled unless valid update-server metadata is configured during packaging.

## Installing on another PC (e.g. your AMD render machine)

Two ways to move Content Engine onto a second computer:

**Option A — copy the built app (recommended).** Run these on any machine that already has this project set up:

```
npm run desktop:dist
```

That produces `release\ContentEngine-Setup-3.9.13.exe` (installer) and `release\ContentEngine-3.9.13.exe` (portable) — a single Windows file that **bundles the Python runtime, Pillow, NumPy, FFmpeg, workflows, and the LTX extension**. Copy either one to the target PC and run it; nothing else needs installing (no Node, no Python). This is the same mechanism described at the top of this document.

**Option B — clone this repository on the target PC.** Requires manual provisioning first: Node.js 22+, `npm install`, Python 3.12 at `.runtime\python` (with Pillow + NumPy), and FFmpeg via `imageio-ffmpeg` into `.deps` (see `tests/README.md` and the `ci.yml` workflow for the exact recipe). Then `npm run dev` or `npm run desktop`.

On an **AMD GPU** machine, after either option, follow **[AMD-SETUP.md](AMD-SETUP.md)** to connect an external ComfyUI (Vulkan or ROCm) — the bundled DirectML/CUDA installers are not for RDNA4.

## AMD Radeon (RX 7000 / 9000 series)

On AMD hardware — for example the RX 9070 XT with 16 GB — use a ComfyUI build designed for AMD (Vulkan or ROCm) as an external endpoint and point **AI provider setup** at it. The bundled DirectML installer and the CUDA-based Wan 2.2 tier are not for RDNA4: the Wan installer now detects this and fails fast with guidance instead of downloading several GB that cannot run. See **[AMD-SETUP.md](AMD-SETUP.md)** for the full walkthrough (extension install, exact model filenames, VRAM tips).

## High-consistency film mode

For narrative work where the same subject, wardrobe and location have to survive shot to shot, enable **High-consistency film mode** in the brief. It does two things:

1. Each shot's AI keyframe is generated by refining the previous shot's keyframe (img2img, `CONTENT_ENGINE_KEYFRAME_REFINE` governs how much may change — 0.68 by default, lower holds tighter to the prior frame) instead of starting cold every time. This is the single most effective local trick for character and location stability.
2. It enables AI keyframes and raises the persistent subject anchor to at least 55%, so the ending keyframe also holds identity.

Works with ComfyUI keyframes (custom image API workflows can opt in by using the `{{init_image}}` and `{{denoise}}` placeholders). Pair it with a small character LoRA on the checkpoint for even stronger identity.

Related local-film knobs:

- `CONTENT_ENGINE_UPSCALE_MODE=enhanced` — fused lanczos + detail-recovery sharpening on every shot during mastering (no extra encode pass). This is a sharpness pass, not a true neural upscaler; it recovers perceived detail lost to scaling.
- `CONTENT_ENGINE_LTX13B_SHOT_SECONDS` — see `AMD-SETUP.md` for VRAM/speed profiles when pushing larger models on 16 GB hardware.

## Wan 2.2 TI2V-5B

1. On a new NVIDIA PC, open **AI provider setup** and install **DirectML + model** to create the shared ComfyUI installation. Under **Model to install**, select **Wan 2.2 TI2V-5B** and click **Install selected Wan 2.2 model**. Allow about 50 GiB of additional free space. The installer uses an isolated CUDA 12.4 PyTorch stack for Wan and verifies the 5B diffusion weights, UMT5 text encoder and Wan 2.2 VAE against their SHA-256 hashes. A CUDA-compatible NVIDIA driver is required.
2. Select **AI-generated video → ComfyUI → Wan 2.2 TI2V-5B**. Try **Draft**, 16:9, 10 seconds. Draft uses 20 steps, Cinema 30. Each uninterrupted shot can span several five-second segments. Wan encodes the prior five visible frames as motion context, then removes that overlap before mastering at 24 fps. Uploaded references start a new shot; AI images are generated only for scene openings. The managed Wan process uses CUDA for video decoding; set `CONTENT_ENGINE_WAN_CPU_VAE=1` to switch decoding back to CPU.
3. Use **Autopilot** for repeat production or enter a single brief. For a managed CUDA launch, leave port 8188 free. An already-running external ComfyUI server controls its own device and must have the same nodes and model files.

Model source: [Comfy-Org Wan 2.2 repack](https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged). Wan license: `licenses/wan2.2.license.txt`.

### Directing a movie from a prompt

With Ollama running on this PC, new Wan productions select `qwen3.8:27b` under **Story and direction**. This is the local general-purpose model tag, preferred over the coding variants for fiction. It invents the concept in autonomous mode, writes the plot and character and location notes, then directs groups of up to eight segments, carrying forward the previous shot. Wan 2.2 generates the footage. Ollama requests use the loopback chat API and request model unloading to free GPU memory. Sound and production review retain their configured provider.

Select a different local writer or the configured writing service in the brief. When no writer is connected the offline planner distributes sentences across the timeline; supply one sentence per five seconds. Start Ollama before launching Content Engine to discover existing models.

**Automatic quality check & retakes** is on by default for new Wan productions, including Autopilot. It checks motion, frozen or short output and jumps between connected shots. When Ollama reports local vision support for `qwen3.8:27b`, it also reviews 12 sampled frames per take for missing action, anatomy and geometry. A flagged take can trigger one alternate with a new seed and revised direction. The lower-penalty take wins; vision compares tied takes directly and defaults to the original if inconclusive. The next segment inherits the selected take. Worst case is two renders per shot. If vision is unavailable, motion checks still run. Inspect **Automatic review** under the finished film for individual results. Sampling can miss brief defects and does not certify realism. The native takes and decisions are retained under `clips/clean` in each project.

**Prompt (20 seconds):**
```
A woman walks along the dock. She reaches the wet edge and loses her footing. She falls sideways into the lake in a single splash.
CUT: From water level she surfaces and grasps the dock.
```
**Character, product and visual continuity:** `One adult woman with a dark ponytail, yellow raincoat and blue jeans. Low wooden dock on the left, mountain lake on the right, pine forest at sunrise.`

**Automatic review** shows separate 0–10 ratings for requested action and physical realism. These are model estimates. A take can be better than its alternative and still need inspection. The motion continuity check measures a different property: a smooth shot can still miss the action.

### Motion and frame order

New Wan projects in the desktop app have **Smooth playback · 60 fps** enabled. This produces a separate `smooth-master.mp4` with motion estimated in both directions between frames. It preserves audio timing and treats each planned cut as a hard boundary. Autopilot uses the smooth file; the desktop also offers it as an explicitly labeled interpolated preview and download. The main review player and approval workflow use the 24 fps master, which remains downloadable and is the source for studio delivery. API clients opt in with `smoothPlayback: true`. Interpolation adds processing time and can distort fine details around fast motion.

Wan shots now use a first-frame description, the full movement instruction and a final pose. Linked segments inherit the preceding planned pose as well as the actual five frames of motion. Keep fast actions together in one sentence, for example: “She loses her balance, falls off the dock and hits the water; only then does a splash rise.”

For a walk into a fall, leave enough clear ground in the starting frame for a normal stride. The director carries movement across segment boundaries rather than inserting a stop. The reviewer checks foot contact and travel relative to fixed landmarks, loss of balance and impact order. An action or physics score of 5/10 or lower triggers an alternate take when retakes are enabled.

Mastering trims the conditioning frames by decoded frame number and sets presentation times at 24 fps. The engine looks for isolated near-duplicates in moving sequences and estimates the missing midpoint using bidirectional optical flow from adjacent frames within the same segment. It preserves the native clips. It decodes each finished master to verify every presentation timestamp and the exact frame count. This check verifies playback order, not the physical plausibility of generated actions.

To remaster an existing Wan project without generating new shots, run `.runtime\python\python.exe tests\wan_remaster.py "path\to\project" "path\to\new-edit.mp4"` from the project folder. The project must contain `package.json`, `mixed-audio.wav` and the native video clips. For source builds the Windows OpenCV wheel is in `.deps`; to provision it, run `python -m pip install --only-binary=:all: --no-deps --target .deps opencv-python-headless==4.12.0.88` with Windows x64 Python 3.12.

Use **Plan movie** to adjust action and scene boundaries or enable **Render directly from prompt**. Start a line with `CUT:` for an intentional new composition. Within a continuous scene the previous movement and framing take priority. Intentional cuts are recorded separately from unexpected jumps in continuity screening. When regenerating a segment, select its dependent continuations too if the ending position changes. Frame conditioning reduces drift but does not lock identity or guarantee realistic physics.

## Unattended creation

1. Check **Autopilot**. Leave the theme blank for a new idea each time, or enter a direction such as “cinematic short film about lost cities.”
2. Set the number of films (default 3, **0** for continuous) and the break in minutes after each finishes (0 for back-to-back). For a first test try 16:9, Draft, 5 seconds. Select **AI-generated video** with ComfyUI for native motion, or local motion design with AI images off for a quick offline test on a fresh machine.
3. Click **Start Autopilot**. Keep the PC awake and the app open, minimized if desired. The app saves each master to `%APPDATA%\Content Engine\workspace\Finished films` and keeps editable projects in the library. Click **Open folder** to see the MP4s. There is no automatic publishing or cleanup.
4. Pause or stop after the current film using the status bar. Closing the app suspends processing. Reopening restores the run and resumes interrupted work. Missed intervals do not build up a backlog. If a render fails, fix the cause, resume the stopped project in the library, then resume Autopilot. To abandon it, end the run.

Each film reuses the starting brief settings and selected assets. Keep those assets available. Local generation time repeats per film; continuous mode needs proportionally more local compute and disk for a long run. The engine checks workspace space before each render.

## Production workflow

1. Enter a story, product, message, or visual idea. Alternatively, enable **Autonomous creative direction**, leave the optional theme blank, and select **Create autonomously**. Agent 1 invents the original concept, content type, visual style, and audience before the other four agents continue the production. Add a theme or constraints only when you want to guide that invention. Your ordinary prompt is preserved when switching modes.
2. Choose content type, visual style, aspect ratio, any whole-second duration of at least one second, and draft or Full HD cinema quality. Autonomous mode delegates only the creative type, style, and audience; it always preserves your duration, aspect ratio, quality, provider, compute, continuity, and asset settings. Shortcuts cover 15 seconds, 1 minute, 5 minutes, 15 minutes, and 1 hour without imposing a duration ceiling.
3. Open **AI provider setup** to install or manage the three local services: **Install local writing (Ollama)**, **Install local narration (Kokoro)**, and **Install local ComfyUI (images & video)**. Nothing else needs configuring — there are no API keys, endpoints, or remote providers anywhere in the app. A discovered local ComfyUI checkpoint automatically enables **Generate AI images** for new productions. Autonomous ideation works with local Ollama writing or the built-in no-subscription compositional fallback and records which source was used.
4. Add rights-cleared reference images, footage, audio, fonts, logos, brand colors, safe margins, and reusable brand kits as needed.
5. Choose original local motion-design video, local ComfyUI images animated locally, or local ComfyUI-generated video. Local fallback is off unless explicitly enabled.
6. Review and edit the five-agent storyboard, reorder shots, then approve rendering. Autonomous projects proceed directly to rendering after the five-agent plan; the generated concept is saved in `autonomous-brief.json` and frozen for retries so a resumed production cannot silently become a different story. Before the first render, validated editorial retiming can also change the shot count and durations when every shot uses whole 24 fps frames and the plan still totals the exact requested runtime. Structural timing locks after rendering. Selective regeneration rejects unselected picture-affecting edits and automatically includes dependent previous-frame/keyframe shots (plus automatic-anchor dependents) so picture, audio, captions, and saved direction cannot silently diverge; genuinely independent unselected clips are preserved. Version restoration is supported, and approval is invalidated consistently across project, package, release, and provenance files.
7. Add locally synthesized (Kokoro) or uploaded narration, music, and effects; adjust levels, ducking, and web/film/broadcast loudness targets. Local voice controls include pace, variation, and pitch.
8. Export branded and clean masters, screenplay, post copy, captions, score, mixed audio, production JSON, provenance, and Content Machine manifest. Autonomous briefs are included as downloadable assets and recorded in provenance and the manifest.
9. Complete the human studio release gate before distribution. Autonomous creation does not publish content, attest rights, or record human creative/legal approval.

The application has no fixed duration preset or 60-second application cap. Shot counts grow with the running time. For plans longer than 16 shots, deterministic local long-form planning keeps every agent handoff practical instead of sending one oversized model request. Original scores are synthesized in bounded 10-second chunks, narration is assembled with a constant-size concat command, and RF64 WAV support prevents the standard 4 GB WAV ceiling from truncating long audio.

Longer productions still require proportionally more disk space, processing time, local generation capacity, and provider budget. Removing the application ceiling does not make rendering independent of hardware or service limits. Fractional seconds are not supported.

The free local picture engine generates original procedural motion-design plates, not live-action footage. Local ComfyUI image generation produces original shot keyframes. ComfyUI video workflows produce actual video clips from text or reference images. All generation runs on services installed on this machine; when a service or model is missing the app says exactly which local install would enable the feature and continues with the built-in fallback. Generated-speech captions are aligned to narration when a synthesis path is used; ordinary shot captions follow shot timing. Production metadata distinguishes local ComfyUI picture generation, synthetic narration, local model writing, and original local content.

## Completed-shot review theater

Completed productions now have a **Shot review** tab alongside shot direction, screenplay, sound, and studio delivery. This is the editorial gate for rendered footage, not just another automatic score:

- Play each completed branded or clean shot, pause, and step backward/forward one 24 fps frame at a time. The main preview remains the authoritative 24 fps picture; interpolated playback is separately labeled.
- On Wan productions with alternates, **A/B takes** shows the current and candidate native takes side by side with their seeds, automatic flags, and any action/physics observations. Both videos can be played/paused, rewound, and frame-stepped together. Automatic scores support—not replace—editorial judgment.
- **Use this take** preserves the exact chosen native file instead of generating it again. The engine normalizes it like a normal winning Wan take, records `manualTakeSelection` and its seed in provider metadata, creates a version snapshot first, rebuilds dependent continuations and both masters, and is idempotent on interrupted retries. Other native takes remain available under `clips/clean`.
- Mark each current shot **accepted**, **rejected**, or **unreviewed**, with a note and optional identity/anatomy/action/physics/geometry/framing/flicker/other tags. Rejecting selects that shot for retake in the existing direction editor. Review state is stored in `project.json` and included in project backups and version snapshots.
- Acceptance records SHA-256 hashes for both the branded and clean clips. The release route recomputes them; changing or regenerating a shot, or selecting another take, resets affected shots to unreviewed and invalidates final approval. Any later hash mismatch also blocks release.
- **Every shot must be accepted before the picture release checkbox can be completed.** Rejected or unreviewed shots are called out explicitly. Sound, accessibility, rights/consent, and legal attestations remain separate human checks. Older completed projects open as unreviewed and require this one-time shot review before a new final delivery export.

For advanced API-driven productions, an optional string `visionModel` can explicitly select an installed local vision reviewer or be set to `''` for deterministic motion-only review. It does not install a model or enable a remote service.

## Zero-subscription local writing and narration

1. Open **AI provider setup** and use **Install local writing** to prepare Ollama with Qwen3 8B. The installer uses a loopback-only service, an isolated runtime/model folder, verified downloads, and resumable setup. It configures all five agents to use connected local writing without a subscription or per-request API charge. If a compatible external Ollama service already has Qwen3 8B, Content Engine verifies and reuses it without pulling models into it, changing its configuration, or stopping its process.
2. Use **Install local narration** to prepare the isolated Kokoro ONNX 82M runtime and its full-precision model and voice files. Both model files are SHA-256 verified, and setup finishes by synthesizing a real WAV verification clip. Kokoro starts automatically for generated narration and maps the 13 existing studio voice choices to local Kokoro presets; it does not train or clone voices.
3. Managed local services bind to loopback, report startup logs and errors in the provider panel, and stop when Content Engine closes. An existing external service is preserved. No credentials are involved: the loopback Ollama and Kokoro APIs are contacted without any API key.
4. Ollama and Qwen3 retain their respective upstream licenses and usage terms. The Kokoro ONNX runtime is MIT-licensed; Kokoro-82M model and voices are Apache-2.0-licensed. Their dependencies retain their own licenses. Notices are installed with Kokoro; review model, voice, performer-consent, and output-use requirements before studio or client delivery. AI narration is disclosed in production metadata.

The complete local stack is Ollama Qwen3 8B for writing, ComfyUI with DreamShaper and LTX for images/video, and Kokoro for narration. Models and runtimes are downloaded on demand and are not bundled into the executables. Internet access is required for initial installation; generation then runs locally without a provider subscription. Local generation quality still depends on the selected model, hardware, settings, and shot review.

## Local ComfyUI picture and video generation

1. Open **AI provider setup** and click **Install DirectML + model**. The one-click installer prepares pinned ComfyUI 0.3.57, compatible PyTorch/DirectML packages, and the DreamShaper 8 LCM image checkpoint in the desktop workspace’s isolated `local-services` folder. Internet access and several GB of downloads and disk space are required; no administrator access, NVIDIA driver changes, or NVML are needed. Downloads and the installed checkpoint are SHA-256 verified, a DirectML tensor probe validates the runtime, and the installer reports progress and supports cancellation. Completed cached downloads are reused when retrying.
2. When installation is ready, return to the brief and generate. **Generate AI images** is enabled with **ComfyUI · local** selected, and generation automatically starts the managed service when it is stopped. The endpoint and discovered checkpoint are selected automatically, including after an app restart. **Start DirectML ComfyUI** remains available for manual control, and **Verify DirectML installation** rechecks an existing complete installation. The default API address is `http://127.0.0.1:8188`.
3. **DirectML GPU** is the default managed compute backend; **CPU** is available as a compatibility fallback for a separately installed CPU runtime. DirectML does not require NVML. An existing external ComfyUI service is detected without being stopped or having its launch device changed.
4. Managed installations are detected automatically in the development `.local-services` folder or the desktop workspace’s `local-services` folder. A custom installation folder can be saved in the settings panel before installation: the **Local installation folder** field shows the exact resolved path models and services currently install to — even when nothing has been overridden — and in the desktop app **Choose folder…** opens a native folder picker, while the path stays directly editable in every mode. Save after changing the folder. DirectML uses `ComfyUI-DirectML` with `comfyui-directml-venv`; CPU uses `ComfyUI` with `comfyui-venv`.
5. Switching backends stops the managed service first and waits for its process to exit. Closing the app also stops its managed service. Content Engine verifies the reported device and discovers installed checkpoint filenames.
6. For the built-in image graph, accept the discovered checkpoint or enter another exact installed checkpoint filename. LCM checkpoints automatically use six LCM steps, CFG 1.5, and the `sgm_uniform` scheduler; non-LCM checkpoints retain the generic 30-step sampler. Alternatively, import an image workflow exported from ComfyUI with **Export (API)**. Ordinary UI workflow JSON is not the API format.
7. For native moving shots, click **Install LTX AI video** after the DirectML runtime is ready. The installer reuses that runtime, downloads roughly 16 GB of models with resumable HTTP Range requests, verifies exact lengths and SHA-256 hashes, installs LTX Video 2B 0.9.5 and its T5 text encoder, applies the tested DirectML compatibility support, and saves the native workflow. Cancellation preserves partial downloads. Installation is rediscovered after restart without another provider-settings save. Starting a configured video workflow also synchronizes the current Content Engine LTX extension into an existing managed installation, so upgrades do not require a manual node repair. Every managed LTX start — the built-in LTX 2B/13B models as well as custom workflows that use our decoder — copies `content_engine_ltx` into `custom_nodes` before the server launches, even when no custom workflow path is configured (3.9.2). Every managed DirectML/CPU ComfyUI launch (including the manual **Start DirectML ComfyUI** button and image-only productions) now syncs `content_engine_ltx` into `custom_nodes`, so the runtime is ready for LTX and **Check LTX compatibility** reports Registered without a restart (3.9.6). Every managed DirectML launch also re-checks the DirectML compatibility patches the LTX installer applies — the 5D LTX coordinate patch (and the 13B FP32/low-memory patches for the 13B profile) — so a runtime installed before a patch existed no longer fails mid-sampling with `the dimesion of at::Tensor must be 4 or lower, but got 5` in `SamplerCustom` (3.9.7). If an already-running own managed ComfyUI was started before the patch existed, the next LTX start (or **Check LTX compatibility**) detects the missing patch on disk, reclaims that managed process and relaunches it so the repaired module actually loads — a running ComfyUI keeps the old module in memory until restarted; external runtimes are untouched (3.9.8). Execution failures now report the exception type/message and the final traceback frames naming the failing ComfyUI file and function instead of a truncated JSON blob. The managed DirectML ComfyUI source is pinned to **0.3.57** because upstream ComfyUI **0.48.2 removed DirectML support entirely** (no `--directml` flag; no `directml`/`privateuseone` handling anywhere in its source; its device selection only covers CUDA/ROCm, Intel XPU, Ascend NPU, MLU, Apple MPS and CPU) and torch-directml 0.2.5 only supports torch 2.4.1, so a 0.48.2 runtime would fall back to CPU-only on Windows AMD hardware. A newer ComfyUI can only be used as an *external* endpoint on a backend it supports (for example NVIDIA CUDA), not as the managed DirectML runtime. If the `ComfyUI-DirectML` folder has been manually upgraded to a newer ComfyUI (for example 0.48.2), starting it is refused with an explicit version message instead of failing deep inside sampling, **Check LTX compatibility** reports the version mismatch, and clicking **Verify DirectML installation** moves the non-pinned ComfyUI source and its isolated venv aside as timestamped `*.backup-*` folders (never deleted) before installing the pinned 0.3.57 runtime and rebuilding the venv while keeping downloaded models (3.9.12). The 5D-coordinate patcher now matches the **authentic pristine 0.3.57 source** (`return latent_coords` without `.to(device)`) and adds the move of the now-4D coordinate tensor back to the target device itself; previously its validator expected `.to(device)` in the file, so a freshly restored pristine 0.3.57 was wrongly rejected as "compatibility patch was not applied". Partially patched files from older builds are repaired too (3.9.13). The LTX model installer also checks the runtime version up front and fails immediately with that recovery instruction instead of verifying tens of GB and then failing at the patch step (3.9.10). Windows process ownership for a stale managed runtime is proven by either the process executable path or its command line containing the managed venv Python, and an unpatched managed runtime that cannot be conclusively identified as Content Engine's own process is never silently adopted: the start fails with exact instructions to close the stray ComfyUI and retry instead of letting sampling hit the 5D-tensor crash; **Check LTX compatibility** also reports when the managed runtime still needs the patch (3.9.11). If the managed ComfyUI that is already running lacks the node (started by an earlier build or before the extension was synced), an LTX start or the **Check LTX compatibility** button verifies registration, reclaims that managed runtime (only when it is proven to be our own venv process), and relaunches it with the synced extension; the LTX start also performs this check instead of reusing the runtime without the node (3.9.4).
8. When LTX is configured, new productions default to **AI-generated video → ComfyUI · LTX native AI video** with AI keyframes off. Draft uses 8 diffusion steps and cinema uses 20. Generation dimensions are divisible by 32: the current 16:9 LTX profiles generate at 512×288 (Draft) or 1024×576 (Cinema) before mastering to the selected output dimensions, so the Cinema label means a Full HD **finish**, not native 1080p generation. The native 24 fps frame cadence follows LTX’s 8n+1 requirement before final mastering at the requested dimensions. These are generated moving frames, not still keyframes animated afterward.
9. Native LTX supports text-to-video and reference-guided continuity. The first shot starts from text unless a supplied asset, AI keyframe, or persistent anchor is available. Subsequent shots use the exact final frame of the previous generated shot as their immediate visual reference. **Reference strength** is adjustable from 0% to 100%, with an 85% default: higher values preserve more of the reference composition, while lower values allow more motion and visual change. **Persistent subject anchor** defaults to 20% and can be disabled at 0%. It automatically preserves the first generated shot’s first frame, or uses a selected rights-cleared image or footage asset instead. Built-in multi-reference graphs place the immediate reference at the start and the persistent anchor at the end as separate native LTX keyframes rather than averaging incompatible latent encodings. A selected anchor can also serve as shot one’s primary reference. Reference VAE encoding and video decoding run on CPU to avoid DirectML’s unsupported 5D-tensor operations; diffusion remains on the selected DirectML device. Production metadata identifies both reference sources, their roles, applied strengths, whether each guidance path was used, and the `separate-end-keyframe` anchor mode. The legacy latent-blended multi-reference node remains available for existing custom workflows. Separate keyframes reduce double-exposure artifacts and preserve structure more effectively, but they are not an identity embedding or a guarantee against drift.
10. **Smooth shot seams** is disabled by default for new multi-shot ComfyUI productions, preserving clean cuts. Enabling it uses six-frame (0.25-second) dissolves while retaining the exact requested total runtime and synchronized audio; dissolves can create double-exposure ghosts and should be reviewed carefully. Existing saved projects and explicit dissolve settings remain supported. Every ComfyUI AI-video production also receives a downloadable `continuity-report.json`: it records per-shot motion, first/final-frame fingerprints, boundary differences, and the ratio to normal within-shot motion. A boundary ratio above 8.0 is marked **review**; zero-motion boundaries use an explicit review result instead of an infinite ratio. Dependency-free temporal screening also samples grayscale frames at 12 fps, estimates regional translations with NumPy FFT phase correlation, and reports median/p95 motion, confidence, regional disagreement, post-translation residuals, motion spikes, unreliable measurements, and abrupt cross-boundary direction or speed changes. Secondary center-region FFT peak ratios, center residuals, ambiguous-motion frames, and screening thresholds help flag competing motion that can accompany ghosting or unstable fine structures. Repetitive textures and intentional motion can produce the same signals. These are review signals, not proof of warping, identity failure, or provider failures; intentional cuts and low-confidence regions are identified where possible. **Pass**, **review**, **insufficient-data**, and **not-applicable** are screening outcomes. The report is included in production JSON, provenance, the Content Machine manifest, version snapshots, project backups, and delivery ZIPs. Pixel-difference and motion checks do not certify subject identity, temporal stability, geometry, or cinema quality.
11. A custom video workflow exported in **API format** remains supported. Workflow fields can contain `{{prompt}}`, `{{negative_prompt}}`, `{{width}}`, `{{height}}`, `{{frames}}`, `{{fps}}`, `{{steps}}`, `{{seed}}`, `{{duration}}`, `{{filename_prefix}}`, `{{reference_image}}`, `{{reference_strength}}`, `{{subject_anchor_image}}`, and `{{subject_anchor_strength}}`. A field containing only a placeholder receives its typed value; embedded placeholders receive string substitution. Each reference placeholder receives ComfyUI’s uploaded image filename only when the graph uses it. Existing single-reference nodes and custom graphs remain supported.
12. Save any custom settings and choose ComfyUI as the image or video provider in the brief if it is not already selected. The local default endpoint starts automatically for a production. Video prompt IDs are checkpointed for resumable polling. During generation, the desktop reports actual sampler steps from ComfyUI's execution events; if that channel is unavailable, it reports elapsed time and renderer responsiveness without inventing a percentage. `CONTENT_ENGINE_COMFY_TIMEOUT` defaults to 7200 seconds for the overall shot, and `CONTENT_ENGINE_COMFY_STALL_TIMEOUT` defaults to 1800 seconds without sampler or node events after execution begins. A stall or timeout preserves the prompt checkpoint for safe resume; it does not claim that a responsive but slow renderer has crashed. Generated outputs and preserved native clips are normalized and mastered locally at 24 fps.

### ComfyUI HTTP 400 / `ContentEngineLTXVDecodeCPU does not exist`

This is an **extension-registration problem**, not evidence of VRAM pressure or a failed model download. The LTX API workflow needs our `content_engine_ltx` custom nodes, which are distinct from the separately named `ComfyUI-LTXVideo` vendor pack.

In **AI provider setup**:

1. Select the intended compute backend and click **Start DirectML ComfyUI** (or start your external AMD ComfyUI yourself).
2. Click **Check LTX compatibility**. The app checks the actual configured ComfyUI address and reports **Registered** or **Not registered / unreachable**, including the HTTP status and an actionable explanation. A returned empty object (`{}`) means the endpoint answers but the decoder node did not register; connection failure is reported separately from registration failure.
3. Expand **ComfyUI startup and LTX compatibility log** in the same panel. This exposes the managed runtime's log, including import errors and startup crashes that would otherwise remain hidden in API state. No PowerShell, browser API manipulation, or log-path hunting is required.

A fresh managed start now refuses to accept a workflow when required Content Engine nodes failed to register, with an actionable message instead of allowing the later raw 400. Unrelated third-party graphs are not blocked because they do not need our decoder. External ComfyUI processes are never killed or replaced by this check; external addresses on another loopback port are honored and preserved.

For a hand-managed external runtime, install `comfy_extensions/content_engine_ltx` as `<ComfyUI>/custom_nodes/content_engine_ltx/__init__.py` (not duplicated nesting), then completely restart that runtime. Managed starts copy the extension automatically, but already-running external services must be restarted by their operator before newly copied nodes can register. On Windows, if an earlier Content Engine launch left its **own managed** ComfyUI process running on port 8188 without the extension (for example after a crash or forced exit), the next LTX start detects that managed process, stops it, and relaunches it with the synced extension; genuinely external runtimes are never killed (3.9.3).

ComfyUI, its dependencies, and models are downloaded on demand rather than bundled into the desktop executables. DreamShaper and LTX use Open RAIL-M family licenses. LTX permits commercial use subject to its restrictions, requires machine-generated-content disclosure in bot-like contexts, prohibits uses including non-consensual impersonation, and leaves output accountability with the operator. LTX-2.3 and LTX-2.5 are exceptions (see below): LTX-2.3 ships under the `ltx-2-community-license-agreement` and LTX-2.5 under the `ltx-2.x-community-license-agreement` shown on their HuggingFace pages — free commercial use for organizations under $10M annual revenue, with attribution and use restrictions — which is not the Open RAIL-M family license text kept for older models in `licenses/`. ComfyUI and model licenses, input rights, output rights, hardware requirements, and generation suitability remain the operator’s responsibility. Reference guidance improves continuity but does not guarantee identical characters, objects, or scene geometry. Local generation is not automatically cinema quality; inspect and approve every shot before delivery.

### LTX-2.3 22B (experimental · bring-your-own-workflow)

LTX-2.3 is Lightricks’ 22B-parameter joint audio-video DiT with a Gemma-3 12B text encoder — dramatically larger than the LTX Video 2B/13B tiers. It appears in **AI provider setup** under **Model to install** and in the brief’s **Local video model** list as **LTX-2.3 22B distilled (bring-your-own-workflow)**. Its model repository is fully **one-click auto-downloadable with no HuggingFace account and no click-through** — unlike LTX-2.5, `Lightricks/LTX-2.3` accepts anonymous downloads. Three caveats govern it:

- **Lightricks states a 32 GB VRAM minimum** (and 100 GB of disk) for the LTX-2 family, and that caveat stands plainly: on the 16 GB cards this application targets, LTX-2.3 is **out-of-spec** and only runs through heavy CPU offload into system RAM with materially slower renders. LTX-2.3 publishes **no quantized or lower-VRAM build** (unlike LTX-2.5’s INT8 set), so the ~46 GB bf16 checkpoint below is the only checkpoint option. Nothing here is benchmarked; real throughput and even backend compatibility on a 16 GB RDNA4 card are **unverified and experimental**. LTX 2B remains the dependable default.
- **The Gemma-3 text encoder is gated.** The LTX-2.3 workflows load `google/gemma-3-12b-it-qat-q4_0-unquantized`, which HuggingFace gates behind its own “Agree and Access” click-through (live probes return `401 X-Error-Code: GatedRepo`). The managed downloader authenticates automatically with an `HF_TOKEN`, or you can place the files manually (fallback below). The sibling **LTX-2.3 22B distilled** checkpoint itself downloads anonymously.
- **No LTX-2.3 workflow is bundled.** The LTX-2.3 node class names come from the third-party `ComfyUI-LTXVideo` node pack and cannot be verified without running it, so this application deliberately ships no hand-authored API workflow for LTX-2.3 instead of guessing node names. Rendering requires a ComfyUI export of your own (step 4); starting a production with LTX-2.3 selected and no saved workflow fails with exactly that instruction.

Setup:

1. The managed installer **auto-installs the `ComfyUI-LTXVideo` custom node pack** for LTX-2.3 and LTX-2.5 from https://github.com/Lightricks/ComfyUI-LTXVideo at a pinned commit into the managed ComfyUI’s `custom_nodes` folder, then installs its `requirements.txt` into the DirectML venv — no `git` required (a GitHub tarball is used). This is additive: the bundled `content_engine_ltx` extension stays installed alongside it. For a hand-managed ComfyUI, clone the same repo into `custom_nodes` yourself (ComfyUI Manager → search “LTXVideo” installs the same pack), then restart ComfyUI.
2. Download the model files. Byte sizes below are the exact values from the HuggingFace tree APIs:

   | File | Put it in | Bytes |
   | --- | --- | --- |
   | `ltx-2.3-22b-distilled-1.1.safetensors` | `models/checkpoints/` | 46,149,345,334 |
   | Gemma-3 12B QAT snapshot (all 16 files: five `model-0000n-of-00005.safetensors` shards plus `model.safetensors.index.json`, tokenizer and config files) | `models/text_encoders/gemma-3-12b-it-qat-q4_0-unquantized/` | 24,414,137,010 total |

   That is about 66 GiB of files; allow roughly twice that in free space for the download cache and installed copies. The managed **LTX-2.3 22B distilled (bring-your-own-workflow)** installer stages exactly these files: the checkpoint downloads anonymously, while the Gemma files need a one-time “Agree and Access” on https://huggingface.co/google/gemma-3-12b-it-qat-q4_0-unquantized plus an access token from https://huggingface.co/settings/tokens exported as `HF_TOKEN=hf_…` (`HUGGING_FACE_HUB_TOKEN` also works). Without a token the installer fails with exactly those instructions instead of leaving a partial download. Manual fallback: download the files yourself (exact names) into the folder named by `CONTENT_ENGINE_INSTALLER_CACHE` and run the installer again, and it will verify and install them from there.
3. **Download verification for LTX-2.3 is size-only**, exactly like LTX-2.5: Lightricks publishes no checksum manifest for these artifacts (the gated Gemma tree even hides its LFS hashes), so Content Engine verifies only the exact byte sizes above and labels the result `verification: 'size-only'` in installer state and logs (fully verified files show `verification: 'sha256'`). There is no checksum proof for these downloads; that is the honest state of the published artifacts. LTX 2B/13B and Wan 2.2 keep full SHA-256 enforcement.
4. In ComfyUI, load one of the real LTX-2.3 example graphs shipped inside the node pack at `custom_nodes/ComfyUI-LTXVideo/example_workflows/2.3/` — `LTX-2.3_T2V_I2V_Single_Stage_Distilled_Full.json` is the closest match because Content Engine does reference/anchor-guided video. Then use ComfyUI’s **Export (API)** feature — ordinary UI workflow JSON is not the API format — and save the exported JSON as the **Video workflow** in AI provider setup (or set `CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW` to its absolute path). Workflow `{{placeholder}}` fields behave exactly as documented above. Optional add-ons for the pack’s two-stage pipelines (not auto-downloaded; `Lightricks/LTX-2.3`, anonymous): `ltx-2.3-spatial-upscaler-x2-1.1.safetensors` (995,743,560 bytes) and `ltx-2.3-spatial-upscaler-x1.5-1.0.safetensors` (1,090,125,794 bytes) plus `ltx-2.3-temporal-upscaler-x2-1.0.safetensors` (261,944,000 bytes) into `models/latent_upscale_models/`, and `ltx-2.3-22b-distilled-lora-384-1.1.safetensors` (7,605,507,256 bytes) into `models/loras/`.
5. In the brief choose **AI-generated video → ComfyUI → LTX-2.3 22B distilled (bring-your-own-workflow)**. Generation dimensions remain divisible by 32 and the 24 fps frame count remains LTX’s 8n+1 requirement, exactly as for LTX 2B/13B. Start with **Draft** and short 2–5 second shots.

### LTX-2.5 22B (experimental · bring-your-own-workflow)

LTX-2.5 is Lightricks’ 22B-parameter joint audio-video DiT with a Gemma-4 12B text encoder — dramatically larger than the LTX Video 2B/13B tiers. It appears in **AI provider setup** under **Model to install** and in the brief’s **Local video model** list as **LTX-2.5 22B distilled (low-VRAM)**. Two caveats govern it:

- **Lightricks states a 32 GB VRAM minimum** (and 100 GB of disk) for LTX-2.5. On the 16 GB cards this application targets, use the vendor’s lower-VRAM files below and expect heavy CPU offload into system RAM and materially slower renders. Nothing here is benchmarked; real throughput and even backend compatibility on a 16 GB RDNA4 card are **unverified and experimental**. LTX 2B remains the dependable default.
- **No LTX-2.5 workflow is bundled.** The LTX-2.5 node class names come from the third-party `ComfyUI-LTXVideo` node pack and cannot be verified without running it, so this application deliberately ships no hand-authored API workflow for LTX-2.5 instead of guessing node names. Rendering requires a ComfyUI export of your own (step 4); starting a production with LTX-2.5 selected and no saved workflow fails with exactly that instruction.

Setup:

1. The managed installer **auto-installs the `ComfyUI-LTXVideo` custom node pack** from https://github.com/Lightricks/ComfyUI-LTXVideo at a pinned commit into the managed ComfyUI’s `custom_nodes` folder and installs its `requirements.txt` into the DirectML venv — no `git` required — alongside the bundled `content_engine_ltx` extension, which stays installed. For a hand-managed ComfyUI, clone the same repo into `custom_nodes` yourself (ComfyUI Manager → Templates → search “LTX-2.5” installs the same pack), then restart ComfyUI.
2. Download the vendor’s **Lower-VRAM model files** from [Lightricks/LTX-2.5](https://huggingface.co/Lightricks/LTX-2.5). The repository is gated behind a HuggingFace “Agree and Access” click-through — accept the LTX-2.x license once, and **auto-download now works** by exporting an access token from https://huggingface.co/settings/tokens as `HF_TOKEN=hf_…` (`HUGGING_FACE_HUB_TOKEN` also works) and re-running the installer. Alternatively, run `huggingface-cli login` or download in a browser first. AI provider setup now proactively shows whether that gate has actually been granted yet (**LTX-2.5 HuggingFace access: Confirmed / Not granted yet / couldn’t verify right now**), from a headers-only probe made before any download is attempted, with a **Re-check HuggingFace access** button and a direct link to the click-through page. Byte sizes below are the exact values from the HuggingFace tree API:

   | File | Put it in | Bytes |
   | --- | --- | --- |
   | `ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors` | `models/diffusion_models/` | 21,504,034,224 |
   | `gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors` | `models/text_encoders/` | 15,372,969,374 |
   | `ltx-2.5-video-vae-conv-bf16.safetensors` | `models/vae/` | 1,452,269,922 |
   | `ltx-2.5-audio-vae-bf16.safetensors` | `models/vae/` (LTX-2.5 has separate audio and video VAEs) | 364,866,540 |

   That is about 36 GiB of files; allow roughly twice that in free space for the download cache and installed copies. The managed **LTX-2.5 22B distilled (low-VRAM)** installer stages exactly these files and auto-downloads them once `HF_TOKEN` is set and the account has accepted the repository license — without a token it fails with exactly those instructions instead of leaving a partial download. Manual fallback (still supported): download the four files manually (exact names) into the folder named by `CONTENT_ENGINE_INSTALLER_CACHE` and run the installer again, and it will verify and install them from there.
3. **Download verification for LTX-2.5 is size-only.** Lightricks publishes no SHA-256 hashes for these files, so Content Engine verifies only the exact byte sizes above and labels the result `verification: 'size-only'` in installer state and logs (fully verified files show `verification: 'sha256'`). There is no checksum proof for these downloads; that is the honest state of the published artifacts. LTX 2B/13B and Wan 2.2 keep full SHA-256 enforcement.
4. In ComfyUI, load the official **`video_ltx2_5_i2v`** template (ComfyUI Manager → Templates → LTX-2.5). It is the closest match because Content Engine does reference/anchor-guided video; `video_ltx2_5_t2v` (text-only) and `video_ltx2_5_flf2v` (first/last frame) also exist. Keep the template pointed at the lower-VRAM files above, then use ComfyUI’s **Export (API)** feature — ordinary UI workflow JSON is not the API format — and save the exported JSON as the **Video workflow** in AI provider setup (or set `CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW` to its absolute path). Workflow `{{placeholder}}` fields behave exactly as documented above.
5. In the brief choose **AI-generated video → ComfyUI → LTX-2.5 22B distilled (low-VRAM)**. Generation dimensions remain divisible by 32 and the 24 fps frame count remains LTX’s 8n+1 requirement, exactly as for LTX 2B/13B. Start with **Draft** and short 2–5 second shots.

## Offline neural narration

Narration runs on the managed Kokoro ONNX service installed by **Install local narration (Kokoro)** in **AI provider setup**; it binds to loopback, maps the 13 studio voice choices to local Kokoro presets, and never trains or clones a voice. The **Local neural narration** option additionally accepts any loopback Piper-compatible HTTP service that accepts `POST /synthesize` and returns WAV audio — Content Engine never contacts a remote voice service.

For an isolated development Piper installation inside this project workspace, run these commands from the project root with your chosen Python:

```bash
python -m venv .local-services\piper
.local-services\piper\Scripts\python.exe -m pip install "piper-tts[http]"
.local-services\piper\Scripts\python.exe -m piper.download_voices en_US-lessac-medium
.local-services\piper\Scripts\python.exe -m piper.http_server -m en_US-lessac-medium --host 127.0.0.1 --port 5000
```

These commands follow the [official Piper HTTP documentation](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/API_HTTP.md). Keep the server command running while generating narration. Save `http://127.0.0.1:5000` as `CONTENT_ENGINE_LOCAL_VOICE_BASE_URL` and the installed voice name as `CONTENT_ENGINE_LOCAL_VOICE_NAME` in the workspace `provider.env` (see `.env.example`), then choose **Local neural narration** in the Sound tab. Pace maps to Piper’s length scale, variation controls its noise scales, and pitch is adjusted by the local mastering engine while preserving shot timing.

Piper is maintained separately under its GPL license. It is not bundled into Content Engine. Review the Piper license, each voice model’s license, and any performer-consent requirements before studio or client use.

## Reliability and delivery

- One render runs at a time by default; additional productions remain queued.
- Active and queued jobs can be cancelled. Failed and cancelled jobs can be retried.
- Atomic keyframe/clip checkpoints preserve completed work across cancellation and application restarts.
- ComfyUI prompt IDs are checkpointed for recovery. ComfyUI recovery validates each saved ID against both history and the live queue: valid queued or running work is reused, while a prompt lost during a service or application restart is resubmitted instead of leaving the production stuck. Terminal errors and output-less completions clear stale checkpoints.
- Disk preflight uses a conservative duration- and quality-dependent workspace estimate, with a 1 GB minimum, before starting a job. The estimate covers frames, checkpoints, audio, and both masters; it is not a guaranteed final file size.
- Delivery presets: social H.264 MP4, web H.264 MP4, and editorial ProRes 422 HQ MOV with PCM 24-bit audio sourced directly from the preserved PCM mix rather than decoded master AAC. Other re-encoded exports use that same PCM source.
- Clean exports come from separate unbranded scene plates and clips, not from hiding interface text. Human approval records hashes for both picture masters, the mixed WAV, and captions; the server and Python delivery gate verify the current requested artifacts before export.
- Caption delivery includes SRT and WebVTT sidecars or burned ASS captions with 8% safe margins. All three formats derive from the same audible-text cues after narration fitting, and shortened narration produces a visible editorial warning. Uploaded music/effects shorter than the production are padded, with the final PCM mix trimmed or padded to the exact 48 kHz sample count so the picture cannot be shortened through `-shortest`.
- Optional 4K UHD export uses Lanczos scaling from the preserved production master. It is disclosed as an upscale, not newly generated native 4K provider footage.
- Delivery ZIPs include the export, captions, mixed audio, poster, production metadata, provenance, manifest, and SHA-256 checksums.
- Project ZIP backups are integrity-checked and restored as new projects without overwriting the original.

## Provider configuration

There is nothing to configure for AI providers: Content Engine is strictly local-only and never contacts a cloud or remote AI service. **AI provider setup** installs and manages the three local services — **Install local writing (Ollama)**, **Install local narration (Kokoro)**, and **Install local ComfyUI (images & video)** — and shows their live status. Auto-detection uses whatever of ComfyUI, Ollama, and Kokoro is installed or running (see **Zero-subscription local writing and narration** and **Local ComfyUI picture and video generation** above); when something is missing the app says exactly which local install would enable the feature and falls back to the built-in offline engine instead of failing. There are no API keys, no custom AI endpoints, and no provider accounts anywhere in the product. Imported ComfyUI workflows are stored in the desktop workspace, normally under `%APPDATA%\Content Engine\workspace`; API responses expose only workflow-readiness booleans, not their contents.

Manual configuration remains available for local service plumbing only: copy `.env.example` to the application workspace as `provider.env` and adjust the loopback endpoints, checkpoint, or local-services folder if needed. Environment variables with the same names are also supported, with workspace settings taking precedence. Only loopback service endpoints are accepted; a remote address is rejected. The provider panel always shows the resolved models install location (the real folder files land in, including the default workspace `local-services` folder), with a **Choose folder…** picker in the desktop app.

Local service installation, model availability, and hardware requirements remain the operator’s responsibility. No provider-budget cap is imposed by this release.

## Development and verification

```bash
npm install
npm run dev
npm run desktop:test
python -m unittest tests.test_content_engine tests.test_audio tests.test_comfy tests.test_continuity tests.test_temporal -v
node tests/content_engine_integration.mjs
node tests/autonomous_workflow.mjs
node --test tests/autopilot_controls.mjs
node tests/autopilot.mjs
node tests/autopilot.mjs --images
node tests/autopilot.mjs --video
node tests/wan_install.mjs
node tests/autopilot.mjs --wan
python -m unittest discover -s tests -p test_wan_quality.py
python -m unittest discover -s tests -p test_cadence.py
node tests/review_workflow.mjs
node tests/editorial_retiming.mjs
node tests/studio_assets.mjs
node tests/reliability_workflow.mjs
node tests/delivery_workflow.mjs
node tests/long_duration.mjs
node tests/custom_duration.mjs
node tests/ai_content_workflow.mjs
node tests/local_ai_workflow.mjs
node tests/local_video_integration.mjs
node tests/local_runtime_installer.mjs
node tests/managed_local_runtime.mjs
node tests/free_local_provider_workflow.mjs
node tests/managed_free_services.mjs
node tests/live_local_validation.mjs
node tests/live_directml_validation.mjs
node tests/ltx_continuity_recovery.mjs
CONTENT_ENGINE_LIVE_STAGE=all node tests/free_local_live.mjs
npm run desktop:dist
CONTENT_ENGINE_DESKTOP_CONTENT_SMOKE=1 CONTENT_ENGINE_DESKTOP_SMOKE_DURATION=75 node tests/desktop_smoke.mjs release/ContentEngine-3.1.0.exe
CONTENT_ENGINE_DESKTOP_CONTENT_SMOKE=1 CONTENT_ENGINE_DESKTOP_COMFY_SMOKE=1 CONTENT_ENGINE_DESKTOP_SMOKE_DURATION=1 CONTENT_ENGINE_LOCAL_SERVICES_ROOT=.local-services node tests/desktop_smoke.mjs release/ContentEngine-3.1.0.exe
CONTENT_ENGINE_DESKTOP_CONTENT_SMOKE=1 CONTENT_ENGINE_DESKTOP_VIDEO_SMOKE=1 CONTENT_ENGINE_DESKTOP_SMOKE_DURATION=2 CONTENT_ENGINE_DESKTOP_SMOKE_TIMEOUT=300000 CONTENT_ENGINE_LOCAL_SERVICES_ROOT=.local-services node tests/desktop_smoke.mjs release/ContentEngine-3.1.0.exe
```

The desktop content smoke defaults to 8 seconds when `CONTENT_ENGINE_DESKTOP_SMOKE_DURATION` is omitted. Ordinary desktop smoke tests verify that the installer control and progress display are present without starting the multi-GB installation. ComfyUI desktop smoke verifies the default AI-image checkbox and provider selection, automatic managed-service startup, a real ComfyUI keyframe, and the completed master without allowing procedural fallback. Multi-shot LTX desktop smoke verifies native text-to-video followed by separate previous-frame start keyframes and persistent first-frame end keyframes at 20% strength, clean cuts by default, and per-shot temporal analysis. `local_video_integration.mjs` verifies installer discovery and real one-shot LTX generation. `ltx_continuity_recovery.mjs` performs a real two-shot DirectML render, forcibly stops the application and ComfyUI during shot two, restarts them, and verifies stale-prompt resubmission, previous-frame continuity, persistent-anchor restoration, and the finished master. `local_runtime_installer.mjs` creates a new isolated target, verifies cancellation and restart, installs from the verified local artifact cache, checks the installed model checksum, confirms the DirectML device, generates a real one-second AI production, and stops its services; it does not redownload every artifact from the internet. The verification suite also covers in-app local service setup, loopback-only endpoint validation, complete ComfyUI image and AI-video productions, ComfyUI image and custom-video workflow substitution, reference upload, local neural voice controls and pitch processing, generation metadata, custom duration validation, 1-second and 75-second dual-master renders with exact streamed-score lengths, an hour-long 480-shot five-agent plan, local mastering, long narration assembly, narration and captions, service contracts and terminal failures, shot approval and revision, branding and provenance, queue cancellation/retry, restart recovery, clean masters, actual 4K dimensions, ProRes, backup/restore, the existing 60-second regression, and packaged desktop generation. The hour-long test plans content but does not render an hour of video. Image, video, writing, and speech tests use local mocks unless real local services are explicitly supplied; mock success does not verify live model generation.

## Signing and updates

Electron Builder uses `CSC_LINK` and `CSC_KEY_PASSWORD` (or its standard Windows certificate-store configuration) for Authenticode signing. No certificate is included in this repository.

To package update metadata, set `CONTENT_ENGINE_UPDATE_URL` to a real HTTPS generic-update directory before running `npm run desktop:dist`. Host the generated installer and `latest.yml` there. Do not use a placeholder URL. The desktop checks for updates only when valid `app-update.yml` metadata is packaged; update errors do not interrupt local production.
