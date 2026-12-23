# AMD Radeon setup (RX 7000 / 9000 series)

This guide covers running Content Engine on an AMD Radeon PC — for example the **RX 9070 XT with 16 GB VRAM**. The desktop app, its five agents, local writing (Ollama), local narration (Kokoro), scoring, mastering and delivery all run the same as on any PC. Only the *picture* generation backend differs, because the bundled one-click installers target NVIDIA or older DirectML GPUs.

## What works, and what does not

| Feature | AMD status |
| --- | --- |
| Five agents, storyboard, screenplay, review | ✅ (local Ollama) |
| Narration (Kokoro / Piper), score, mix, captions | ✅ |
| Mastering, 60 fps smooth playback, delivery, ProRes | ✅ |
| AI keyframes (SD/SDXL checkpoints) | ✅ via **external ComfyUI built for AMD** |
| AI video — **LTX 2B native video** | ✅ via **external ComfyUI built for AMD** |
| AI video — LTX 13B | ⚠️ Not recommended at 16 GB VRAM; the FP32 profile does not fit. The experimental `quality` profile in [VRAM & speed profiles](#vram--speed-profiles) attempts aggressive CPU offload for exactly this case — unverified on real hardware. |
| AI video — **LTX-2.3 22B distilled (bring-your-own-workflow)** | ⚠️ Experimental. Lightricks states a **32 GB VRAM minimum** for LTX-2.x, and LTX-2.3 publishes no quantized/lower-VRAM build, so its ~46 GB bf16 checkpoint only fits via heavy offload on 16 GB; nothing is benchmarked on RDNA4. Downloads **anonymously (no HuggingFace account)** except the gated Gemma-3 text encoder; the `ComfyUI-LTXVideo` pack is auto-installed for managed installs — see [LTX-2.3 22B](#ltx-23-22b-experimental--bring-your-own-workflow). |
| AI video — **LTX-2.5 22B (low-VRAM)** | ⚠️ Experimental. Lightricks states a **32 GB VRAM minimum** for LTX-2.5; on 16 GB it only fits via heavy offload and nothing is benchmarked on RDNA4. Needs the `ComfyUI-LTXVideo` pack (auto-installed for managed installs) and your own template export; auto-download needs a one-time “Agree and Access” + `HF_TOKEN` — see [LTX-2.5 22B](#ltx-25-22b-experimental--bring-your-own-workflow). |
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

### LTX-2.3 22B (experimental · bring-your-own-workflow)

LTX-2.3 is a **22B-parameter joint audio-video DiT with a Gemma-3 12B text encoder** — the same size class as LTX-2.5, and Lightricks' 32 GB VRAM / 100 GB disk statement applies just as firmly: on this 16 GB VRAM + 64 GB RAM class of PC it only runs at all through heavy weight offload into system RAM, and both render speed and Vulkan/ROCm compatibility on RDNA4 are **unverified — nothing below has been benchmarked on real hardware**. Unlike LTX-2.5 it has **no quantized/lower-VRAM build at all**: the ~46 GB bf16 checkpoint is the only option. Treat LTX 2B as the dependable default and LTX-2.3 as an experiment.

One advantage over LTX-2.5: the checkpoint repository is **fully anonymous** — no HuggingFace account or click-through. Only the Gemma-3 text encoder is gated.

1. Install the **ComfyUI-LTXVideo** custom node pack from https://github.com/Lightricks/ComfyUI-LTXVideo into `<ComfyUI>\custom_nodes\` and restart ComfyUI (ComfyUI Manager → search “LTXVideo” installs the same pack). The managed **Model to install** installer now auto-installs this pack at a pinned commit (plus its `requirements.txt`) for the managed runtime — on this guide's external AMD path you clone it by hand. The LTX nodes shipped in ComfyUI core are **not** enough for LTX-2.3.
2. Download the model files. Byte sizes are the exact values from the HuggingFace tree APIs:

   | File | Put it in | Bytes |
   | --- | --- | --- |
   | `ltx-2.3-22b-distilled-1.1.safetensors` ([Lightricks/LTX-2.3](https://huggingface.co/Lightricks/LTX-2.3) — anonymous) | `models/checkpoints/` | 46,149,345,334 |
   | Gemma-3 12B QAT snapshot, all 16 files ([google/gemma-3-12b-it-qat-q4_0-unquantized](https://huggingface.co/google/gemma-3-12b-it-qat-q4_0-unquantized) — **gated**) | `models/text_encoders/gemma-3-12b-it-qat-q4_0-unquantized/` | 24,414,137,010 total |

   That is about 66 GiB of files; allow roughly twice that in free space. The Gemma repository is gated behind its own “Agree and Access” click-through (anonymous requests return `401 GatedRepo`): accept it once in a browser, then download in a browser or via `huggingface-cli login`. The managed installer can auto-download these too once `HF_TOKEN=hf_…` (or `HUGGING_FACE_HUB_TOKEN`) is set and the account has accepted the license; without a token it fails with exactly those instructions instead of leaving a partial download. Manual fallback for the managed installer: place the files (exact names) in the folder named by `CONTENT_ENGINE_INSTALLER_CACHE`. On this guide's AMD path you can equally place everything in your external ComfyUI's `models` folders by hand and skip the managed installer.
3. **Verification is size-only for these files.** Lightricks and Google publish no checksum manifest for them (the gated Gemma tree even hides its LFS hashes), so the managed installer checks only the exact byte sizes above and labels the state `verification: 'size-only'` (fully verified files show `verification: 'sha256'`). No checksum proof exists for these downloads — that is the honest state of the published artifacts, so compare sizes yourself if you need more assurance.
4. Load one of the real LTX-2.3 example graphs shipped inside the pack at `custom_nodes\ComfyUI-LTXVideo\example_workflows\2.3\` — `LTX-2.3_T2V_I2V_Single_Stage_Distilled_Full.json` is the closest match — then use ComfyUI's **Export (API)** feature — ordinary UI workflow JSON is not the API format — and save that JSON as the app's **Video workflow** (`CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW`). Content Engine ships **no** LTX-2.3 workflow of its own on purpose: the node names come from the `ComfyUI-LTXVideo` pack and cannot be verified without running it, so a production started with LTX-2.3 selected and no saved workflow fails with exactly this instruction instead of guessing.
5. In the brief, choose **AI-generated video → ComfyUI → LTX-2.3 22B distilled (bring-your-own-workflow)**. Width and height stay divisible by 32 and the frame count stays LTX's 8n+1, exactly as for LTX 2B. Start with **Draft** and short 2–5 second shots. For an external AMD build, pass ComfyUI's stock offload flags to your own start script — `--lowvram`, or `--novram` plus `--disable-smart-memory` for the tightest fit (see [VRAM & speed profiles](#vram--speed-profiles); these flags only reach the *managed* launch through that knob).

### LTX-2.5 22B (experimental · bring-your-own-workflow)

LTX-2.5 is a **22B-parameter joint audio-video DiT with a Gemma-4 12B text encoder** — far larger than the LTX 2B/13B tiers. Lightricks documents a **32 GB VRAM minimum** and 100 GB of disk for it. On this 16 GB VRAM + 64 GB RAM class of PC it only runs at all through heavy weight offload into system RAM, and both render speed and Vulkan/ROCm compatibility on RDNA4 are **unverified — nothing below has been benchmarked on real hardware**. Treat LTX 2B as the dependable default and LTX-2.5 as an experiment.

1. Install the **ComfyUI-LTXVideo** custom node pack from https://github.com/Lightricks/ComfyUI-LTXVideo into `<ComfyUI>\custom_nodes\` (ComfyUI Manager → Templates → search “LTX-2.5” installs the same pack), then restart ComfyUI. The managed **Model to install** installer now auto-installs this pack at a pinned commit (plus its `requirements.txt`) for the managed runtime; on this guide's external AMD path you clone it by hand. The LTX nodes shipped in ComfyUI core are **not** enough for LTX-2.5.
2. Download the vendor’s **Lower-VRAM model files** from [Lightricks/LTX-2.5](https://huggingface.co/Lightricks/LTX-2.5). The repository is gated behind a HuggingFace “Agree and Access” click-through — accept the LTX-2.x license once, then the managed installer **auto-downloads** them when `HF_TOKEN=hf_…` (or `HUGGING_FACE_HUB_TOKEN`) is set to a token from https://huggingface.co/settings/tokens (or you can run `huggingface-cli login` or download in a browser). On the managed path, AI provider setup now proactively shows whether that gate has actually been granted yet (Confirmed / Not granted yet / couldn’t verify right now) from a headers-only probe made before any download is attempted. Byte sizes are the exact values from the HuggingFace tree API:

   | File | Put it in | Bytes |
   | --- | --- | --- |
   | `ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors` | `models/diffusion_models/` | 21,504,034,224 |
   | `gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors` | `models/text_encoders/` | 15,372,969,374 |
   | `ltx-2.5-video-vae-conv-bf16.safetensors` | `models/vae/` | 1,452,269,922 |
   | `ltx-2.5-audio-vae-bf16.safetensors` | `models/vae/` (LTX-2.5 has a separate audio VAE) | 364,866,540 |

   That is about 36 GiB of files; allow roughly twice that in free space. The managed **Model to install → LTX-2.5 22B distilled (low-VRAM)** installer stages exactly these files into the shared `models` folders and now downloads them itself once `HF_TOKEN` is set to a token whose account has accepted the license (without a token it fails with exactly those instructions instead of leaving a partial download). Manual fallback remains supported: download the four files manually (exact names) into the folder named by `CONTENT_ENGINE_INSTALLER_CACHE` and run the installer again so it verifies and installs them. On this guide's AMD path you can equally place them in your external ComfyUI's `models` folders by hand and skip the managed installer.
3. **Verification is size-only for these files.** Lightricks publishes no SHA-256 hashes for LTX-2.5, so the installer checks only the exact byte sizes above and labels the state `verification: 'size-only'` (fully verified files show `verification: 'sha256'`). No checksum proof exists for these downloads — that is the honest state of the published artifacts, so compare sizes yourself if you need more assurance.
4. Load the official **`video_ltx2_5_i2v`** template from ComfyUI's LTX-2.5 templates (`video_ltx2_5_t2v` for text-only and `video_ltx2_5_flf2v` for first/last frame also exist), keep it pointed at the lower-VRAM file names above, then use ComfyUI's **Export (API)** feature — ordinary UI workflow JSON is not the API format — and save that JSON as the app's **Video workflow** (`CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW`). Content Engine ships **no** LTX-2.5 workflow of its own on purpose: the node names come from the `ComfyUI-LTXVideo` pack and cannot be verified without running it, so a production started with LTX-2.5 selected and no saved workflow fails with exactly this instruction instead of guessing.
5. In the brief, choose **AI-generated video → ComfyUI → LTX-2.5 22B distilled (low-VRAM)**. Width and height stay divisible by 32 and the frame count stays LTX's 8n+1, exactly as for LTX 2B. Start with **Draft** and short 2–5 second shots. For an external AMD build, pass ComfyUI's stock offload flags to your own start script — `--lowvram`, or `--novram` plus `--disable-smart-memory` for the tightest fit (see [VRAM & speed profiles](#vram--speed-profiles); these flags only reach the *managed* launch through that knob).

**License:** LTX-2.5 is distributed under the `ltx-2.x-community-license-agreement` and LTX-2.3 under the `ltx-2-community-license-agreement`, each shown on its HuggingFace page — free commercial use for organizations under $10M annual revenue, with attribution and use restrictions. Both are **not** the Open RAIL-M family text kept for the older LTX models in `licenses/`; the LTX-2.x texts are not copied into this repository, so read them on the model pages before use.

## 2. Point Content Engine at it

1. Start your ComfyUI build and confirm `http://127.0.0.1:8188/system_stats` shows your Radeon GPU.
2. In the app, open **AI provider setup** and select the local ComfyUI pieces:
   - **Installed image checkpoint:** the exact installed filename, e.g. `Realistic_Vision_V6.0_NV_B1_fp16.safetensors`.
   - **Video API workflow:** pick `workflows\ltx-video-api.json` from this project folder (the workflow file picker saves an absolute path).
   - **Local installation folder:** the resolved folder managed ComfyUI and model downloads install into (now shown live in the panel, with a **Choose folder…** picker in the desktop app). Your external ComfyUI is not managed through this field — on this external path nothing is installed into its folders.
   The auto-detected endpoint is `http://127.0.0.1:8188`; to run ComfyUI on another loopback port, set `CONTENT_ENGINE_COMFY_BASE_URL` in `provider.env` (below).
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