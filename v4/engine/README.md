# v4 engine (Phase 1 — to implement)

Bundled, hidden Python engine for Content Engine v4 on Windows + AMD ROCm 7.2.1.

- Python 3.12 runtime, dependencies from `requirements.txt` + ROCm wheels in `v4/models.json`.
- Engine source: pinned ComfyUI 0.48.2 (headless, loopback, app-owned ephemeral port) — native
  LTX-2.5 / Z-Image-Turbo / ACE-Step workflows kept as internal templates under this folder.
- No custom nodes, no monkey patches, no user-facing engine configuration, no external endpoints.
- Node supervisor talks to the engine only internally; workers emit line-delimited JSON progress
  on stdout and write outputs to the job directory.

Planned worker layout:

```
v4/engine/
  requirements.txt
  workflows/            internal API-format templates (LTX-2.5 T2V/I2V/FLF2V/DFR, Z-Image, ACE-Step)
  workers/keyframe.py   Z-Image-Turbo keyframe + reference-sheet generation
  workers/shot.py       LTX-2.5 shot generation (with native audio)
  workers/refine.py     LTX-2.5 DFR / Retake / Dub-It
  workers/score.py      ACE-Step 1.5 music
  workers/tts.py        Kokoro ONNX narration (Qwen3-TTS optional later)
  workers/script.py     llama.cpp local LLM director
```

Phase 1 first milestone (must be proven on the RX 9070 XT before UI rewrite):
1. Engine env installs from the pinned ROCm wheels and requirements.
2. Z-Image-Turbo generates a 1280x704 keyframe.
3. LTX-2.5 Image-to-Video turns it into a 5 s 24 fps clip with native 48 kHz audio at ~1280x704.
4. Outputs are written to the job folder and reported through the worker protocol.
