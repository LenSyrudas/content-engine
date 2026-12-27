# Tests

## Entry points (package.json)

- `npm test` — the fast, hermetic tiers only: `npm run test:node && npm run test:python`.
- `npm run test:node` — the curated offline Node suites (no GPU, no live/local model
  services, no multi-GB installs, no remote providers). In order:
  `autopilot_controls.mjs`, `managed_free_services.mjs`, `content_engine_integration.mjs`,
  `autonomous_workflow.mjs`, `review_workflow.mjs`, `regeneration_correctness.mjs`,
  `shot_review_workflow.mjs`, `studio_assets.mjs`,
  `reliability_workflow.mjs`, `delivery_workflow.mjs`, `custom_duration.mjs`,
  `editorial_retiming.mjs`, `ai_content_workflow.mjs`, `local_ai_workflow.mjs`,
  `free_local_provider_workflow.mjs`, then `node --test tests/ltx_compatibility_guard.test.mjs`,
  `tests/vram_profile.test.mjs`,
  `tests/ltx23_registry.test.mjs`, and `tests/ltx25_registry.test.mjs`.
- `npm run test:python` — the full unittest tier:
  `.runtime\python\python.exe -m unittest discover -s tests -p "test_*.py"` (122 tests).
  Windows note: the interpreter path must use backslashes — cmd.exe does not resolve
  `.runtime/python/python.exe`. The bundled runtime in `.runtime/python` is required.

Every Node suite in `test:node` was verified on this machine to be offline and fast
(0.1 s–27 s each, ~2.5 min total); all spawn only `server/index.mjs` with explicitly
cleared local model endpoints, in-process mock loopback services, or direct module
unit tests. Content Engine is local-only: the mock services implement the **local**
Ollama `chat/completions`, Kokoro `/synthesize`, and ComfyUI API contracts, and the
suites assert that no request ever carries credentials and that remote endpoints are
rejected.

## Excluded from `npm test`, and why

All of these are operator/live/GPU suites that need real local services, model
downloads, GPU runtimes, or long soaks — they stay runnable individually:

- `live_local_validation.mjs`, `live_directml_validation.mjs`, `free_local_live.mjs`,
  `studio_acceptance.mjs`, `studio_duration_acceptance.mjs` — start real ComfyUI/Ollama/
  Kokoro/Piper services and run real generations.
- `local_runtime_installer.mjs`, `wan_install.mjs` — real installer runs (multi-GB
  model/runtime downloads).
- `local_video_integration.mjs`, `ltx_continuity_recovery.mjs`, `ltx13b_production.mjs`,
  `ltx_video_probe.mjs`, `cinema_benchmark.mjs`, `wan_lake.mjs`, `wan_sequence.mjs` —
  real ComfyUI/DirectML/Wan renders on GPU.
- `studio_soak_runner.mjs`, `native_acceptance_campaign.mjs`,
  `disk_pressure_acceptance.mjs` — campaigns/soaks requiring `--run-root`, hours long.
- `desktop_smoke.mjs` (has its own `npm run desktop:test`), `dev_smoke.mjs` (starts the
  Vite dev server). For the real completed-shot theater interaction, additionally set
  `CONTENT_ENGINE_DESKTOP_CONTENT_SMOKE=1`, `CONTENT_ENGINE_DESKTOP_REVIEW_SMOKE=1`, and
  `CONTENT_ENGINE_DESKTOP_SMOKE_DURATION=1`; it opens a native clip, accepts the shot, and
  requires the UI to reach Picture review complete with no browser errors.
- `managed_local_runtime.mjs`, `managed_studio_*.py`, `managed_*_acceptance.py` —
  managed-service acceptance suites with real installs/renders.
- `autopilot.mjs` — unbounded continuous-production run.

`ai_content_workflow.mjs` (settings surface: loopback-only endpoints, ignored legacy
credential payloads, and a complete zero-install offline production), `local_ai_workflow.mjs`
(mocked ComfyUI image/video + local voice end to end), `free_local_provider_workflow.mjs`
(mocked loopback Ollama writing + Kokoro narration for all five agents), and
`managed_free_services.mjs` are included in `test:node` because they are fully
mock-backed and fast.

## Port policy

Fixed ports previously collided across suites (EADDRINUSE). Test-internal ports now use
OS-assigned free ports via `tests/free-port.mjs` (`findFreePort()` for a server started
through `CONTENT_ENGINE_API_PORT`, `listenOnFreePort()` for in-process mock servers).
Ports that are externally referenced by release tooling keep a fixed number and became
sole owner of that number; run those suites alone:

- `live_local_validation.mjs` keeps **7497** (`tests/release_environment_check.py`,
  `tests/update_release_verification.py`, release evidence `apiPort7497`).
- `free_local_live.mjs` keeps **7443** (`release/verify_2_9_0.py` managed_ports).
- `ltx13b_production.mjs` keeps **7498** (`release/verify_2_9_0.py` managed_ports;
  also the suite behind `diagnostics/quality-upgrade`).

## Fixture-dependent test: `test_generated_series.py`

`tests/test_generated_series.py` imports `produce_generated_series`,
`apply_episode01_editorial_corrections` (and `audit_reference_state` /
`controlled_reference_props` later) from the *productions output folder*
`productions/The-Long-Way-Out/`. That folder is intentionally **not** committed to
this repository (it holds generated/production media). The import is now guarded:
when the fixture is absent the module raises `unittest.SkipTest`, so the rest of
the suite still passes and the report shows `skipped=1` instead of erroring. When
the folder is present (e.g. this machine's own workspace), the tests run normally.