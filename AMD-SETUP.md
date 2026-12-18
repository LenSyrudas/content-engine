# AMD Radeon setup (RX 7000 / 9000 series)

This guide covers running Content Engine on an AMD Radeon PC — for example the **RX 9070 XT with 16 GB VRAM**. The desktop app, its five agents, local writing (Ollama), local narration (Kokoro), scoring, mastering and delivery all run the same as on any PC. Only the *picture* generation backend differs, because the bundled one-click installers target NVIDIA or older DirectML GPUs.

## What works, and what does not

| Feature | AMD status |
| --- | --- |
| Five agents, storyboard, screenplay, review | ✅ (Ollama or any OpenAI-compatible writing service) |
| Narration (Kokoro / Piper), score, mix, captions | ✅ |
| Mastering, 60 fps smooth playback, delivery, ProRes | ✅ |
| AI keyframes (SD/SDXL checkpoints) | ✅ via **external ComfyUI built for AMD** |
| AI video — **LTX 2B native video** | ✅ via **external ComfyUI built for AMD** |
| AI video — LTX 13B | ⚠️ Not recommended at 16 GB VRAM; the FP32 profile does not fit. The experimental `quality` profile in [VRAM & speed profiles](#vram--speed-profiles) attempts aggressive CPU offload for exactly this case — unverified on real hardware. |
| AI video — **Wan 2.2 TI2V-5B** | ❌ Requires an NVIDIA GPU (CUDA). The installer now fails fast with this message instead of downloading ~50 GB that cannot work. |
| One-click **Install DirectML + model** | ❌ Not for RDNA4. torch-directml is unmaintained and unreliable on RX 9000; do not use it on this hardware. |

So on AMD, the path is: **run your own ComfyUI build for AMD, and point Content Engine at it.** The app fully supports an external ComfyUI endpoint — nothing in the pipeline assumes the managed install.

## 1. Install ComfyUI for AMD

Follow ComfyUI's current AMD instructions (this tooling moves quickly, so trust upstream docs over any cached copy here):

- **Vulkan** — ComfyUI's Vulkan backend runs on Radeon without ROCm and is the most compatible route.
- **ROCm on Windows** — faster on supported RDNA3/RDNA4 drivers, but version-sensitive. Check current gfx1201 (RX 9000) support before committing.

Whichever you choose, you need a **recent ComfyUI** (0.3.x or newer) with the standard LTX-Video nodes (`EmptyLTXVLatentVideo`, `LTXVConditioning`, `LTXVScheduler` — shipped in core).

### Install Content Engine's LTX extension

The stock LTX workflow uses Content Engine's CPU-decode nodes (they keep the big VAE decode off your GPU — helpful at 16 GB). Copy the folder:

```
comfy_extensions\content_engine_ltx\   →   <ComfyUI>\custom_nodes\content_engine_ltx\
```

then restart ComfyUI. (The managed installer does this automatically; external installs must do it by hand.) If a render fails with “missing node … ContentEngineLTXV…”, this step was skipped.

### Models (exact filenames the stock workflows expect)

| File | Put it in | Used for |
| --- | --- | --- |
| `ltx-video-2b-v0.9.5.safetensors` | `models/checkpoints/` | LTX native video |
| `t5xxl_fp16.safetensors` | `models/text_encoders/` | LTX text encoder |
| any SD1.5/SDXL checkpoint (e.g. `Realistic_Vision_V6.0_NV_B1_fp16.safetensors`) | `models/checkpoints/` | AI keyframes |

Sources and licenses are listed in `local-models/reference-model-sources.json` and `licenses/`. Do **not** install the Wan files — that path needs CUDA.

**16 GB VRAM note:** the LTX workflow loads T5 (`t5xxl_fp16`, ~9.8 GB) by default on the GPU. If ComfyUI reports out-of-memory alongside the 2B model, edit `workflows/ltx-video-api.json` and change the `CLIPLoader` node's `"device": "default"` to `"device": "cpu"` — slower prompt encoding, stable VRAM. Draft quality also now generates at the exact output aspect up to 512×288-class sizes and is the right starting point on this card. Content Engine automatically asks Ollama to unload resident LLM models before each video job so a 30B writer can't hold your VRAM hostage.

## 2. Point Content Engine at it

1. Start your ComfyUI build and confirm `http://127.0.0.1:8188/system_stats` shows your Radeon GPU.
2. In the app, open **AI provider setup**:
   - **ComfyUI endpoint:** `http://127.0.0.1:8188` (any port works; this is the default).
   - **Image checkpoint:** the exact installed filename, e.g. `Realistic_Vision_V6.0_NV_B1_fp16.safetensors`.
   - **Video workflow:** pick `workflows\ltx-video-api.json` from this project folder (the workflow file picker saves an absolute path).
3. In the brief, choose **AI-generated video → ComfyUI · LTX native AI video**. Leave **Wan 2.2** alone — the UI labels it CUDA/NVIDIA because it is.
4. Leave `CONTENT_ENGINE_COMFY_DEVICE` alone — it only governs the *managed* launch; an external endpoint controls its own device.
5. Optional: set `CONTENT_ENGINE_COMFY_VRAM_PROFILE` (`speed` | `balanced` | `quality`) to trade render speed for the chance to fit large video models into 16 GB VRAM. Like `CONTENT_ENGINE_COMFY_DEVICE` it only governs the *managed* launch. Full details in [VRAM & speed profiles](#vram--speed-profiles).

Same configuration via `provider.env` if you prefer (see `.env.example`):

```
CONTENT_ENGINE_COMFY_BASE_URL=http://127.0.0.1:8188
CONTENT_ENGINE_COMFY_CHECKPOINT=Realistic_Vision_V6.0_NV_B1_fp16.safetensors
CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW=D:\projects\Content Engine\workflows\ltx-video-api.json
# optional · managed launch only · see "VRAM & speed profiles"
CONTENT_ENGINE_COMFY_VRAM_PROFILE=balanced
```

## 3. Verify with a small production

1. Prompt: `A red sailboat crosses turquoise water at golden hour`, **Draft**, 16:9, **5 seconds**.
2. When it completes, check the project folder for `clips\clean\shot-01.mp4`, `clean-master.mp4` and `continuity-report.json`.
3. Inspect **Automatic review** and the continuity report; boundary jumps flagged as `review` are things to look at, not automatic failure.

If generation never starts: confirm the endpoint answers at `/system_stats`, the checkpoint filename matches **exactly** (including extension), and the LTX extension folder is installed. If shots render but framing looks zoomed-in, you are on an older engine build — current builds generate at the exact output aspect ratio.

## VRAM & speed profiles

> **Experimental / unverified.** This knob landed without access to RX 9070 XT hardware. Its validation is the unit test `tests/vram_profile.test.mjs` (launch-flag construction) plus syntax checks only — no render has been measured with a profile on real hardware. Treat the table below as design intent, not benchmarked results.

Big video models — LTX 13B, quantized Wan workflows — do not fit in 16 GB of VRAM on their own. They only run at all if ComfyUI offloads blocks of the model into the 64 GB of system RAM behind them. `CONTENT_ENGINE_COMFY_VRAM_PROFILE` selects how aggressively that offload happens. It is a **trade-off selector, not a magic quality boost**: no profile improves the model's own render fidelity, every offload flag costs render time, and the `quality` name means "a bigger, higher-fidelity model can *fit*", not "the same model suddenly looks better".

Set it in `provider.env` or the environment (next to `CONTENT_ENGINE_COMFY_DEVICE` etc.):

```
CONTENT_ENGINE_COMFY_VRAM_PROFILE=balanced
```

| Profile | Extra managed-launch flags | What it does | Trade-off |
| --- | --- | --- | --- |
| *(unset / empty)* | none | Exactly the behavior from before this knob existed. | Unchanged. |
| `speed` | none | Explicit no-op — all VRAM stays available for speed. | Fastest renders; LTX 13B-class models will not fit. |
| `balanced` | `--lowvram` | ComfyUI's standard `--lowvram`: splits the UNet and keeps only the active part in VRAM. | Moderately slower; the first thing to try when a model runs out of memory. |
| `quality` | `--novram`, `--disable-smart-memory` | ComfyUI's standard `--novram` ("when lowvram isn't enough") plus aggressive offload of weights back to regular RAM. | Slowest — expect materially longer renders — but the only preset whose job is letting LTX 13B-class weights fit in 16 GB. |

Notes on the flags (all stock ComfyUI core flags verified in the bundled `comfy/cli_args.py`; nothing here is custom):

- `--novram` matches ComfyUI's standard `--novram` flag. `--lowvram` and `--novram` live in ComfyUI's **mutually exclusive** VRAM-mode group (together with `--gpu-only`, `--highvram`, `--normalvram`, `--cpu`), so `quality` passes `--novram` **instead of** `--lowvram` — never both, which would abort ComfyUI's startup. If the selected model/backend already pins a VRAM mode (`--lowvram` for the managed LTX 13B DirectML launch, `--cpu` for the CPU backend), the profile never overrides it: `quality` then adds only `--disable-smart-memory`, and `balanced` adds nothing.
- `--disable-smart-memory` is the existing core flag already used by the Wan launch path; it forces weights back to regular RAM instead of keeping them in VRAM when there happens to be room.
- The value is trimmed and matched case-insensitively (`Quality` == `quality`). Unknown values are ignored and behave like `speed` — no error is raised, so double-check the spelling in `provider.env` if it "does nothing".
- As with `CONTENT_ENGINE_COMFY_DEVICE`, this governs the **managed** ComfyUI launch only. If you run an **external** AMD build (the usual route in this guide), the knob does not touch it — pass the same flags to your own ComfyUI start script manually; they are stock ComfyUI flags.

**RX 9070 XT · 16 GB VRAM · 64 GB RAM — recommendation:** leave the profile unset (or `speed`) for day-to-day **Draft** work — short Draft shots fit without offload and are much faster. Reach for `balanced` when a job reports out-of-memory. Reserve `quality` for hero shots and overnight renders where LTX 13B (or a quantized Wan workflow on an AMD-capable build) has to fit; the 64 GB of system RAM is what makes the aggressive offload workable at all. When something looks wrong, remember you traded speed for capacity on purpose — switching back to `speed` is the first debug step.

## Expectations to keep

- 16 GB of VRAM and good cooling decide what is comfortable: **Draft** and 2–5 second shots are the sweet spot; long films (3–10 min) are assembled from many such shots with resumable checkpoints.
- LTX 2B produces real moving footage, not fake pan-and-scan, but it is not a Wan-class model: fast motion and physics need the **Automatic quality check & retakes** pass and a human look before delivery.
- Everything here is local after installation; no provider subscription is required for the AMD path.