# Intel NPU Acceleration for Whisper (`whisper.cpp` + OpenVINO)

Yogurt supports offloading Whisper's encoder to an **Intel NPU** (Intel Core Ultra / AI Boost) via `whisper.cpp`'s OpenVINO backend (`-DWHISPER_OPENVINO=ON`) on Windows and Linux, with automatic, crash-free fallback to the standard `ggml` CPU/Vulkan backend when no NPU hardware, NPU driver, or OpenVINO IR model is present.

## How It Works

1. **Encoder detection:** When `whisper-server` starts with a GGML Whisper model (for example `ggml-large-v3-turbo-q5_0.bin`), Yogurt checks the same directory (`<modelsDir>/asr/`) for matching OpenVINO IR encoder files:
   - Exact stem: `ggml-large-v3-turbo-q5_0-encoder-openvino.xml` + `.bin`
   - Quantization-independent stem: `ggml-large-v3-turbo-encoder-openvino.xml` + `.bin`
2. **NPU initialization & fallback chain:**
   - If the IR files exist, `whisper-server` calls `whisper_ctx_init_openvino_encoder` on `"NPU"` (or the device list in `YOGURT_WHISPER_OPENVINO_DEVICE`, e.g. `"NPU,GPU"` when `YOGURT_WHISPER_OPENVINO_GPU_FALLBACK=1`).
   - If `"NPU"` fails to initialize (for example, no Intel NPU or missing NPU driver), `whisper-server` logs a warning and falls back cleanly to the next device or the default `ggml` CPU/Vulkan encoder without interrupting transcription.
   - If `whisper-server` crashes natively while loading OpenVINO, Yogurt automatically retries with `-oved OFF`.
3. **Graph caching:** First-time OpenVINO NPU compilation typically takes 10–30 seconds. Yogurt sets OpenVINO's `CACHE_DIR` to `<YogurtDataDir>/openvino-cache` (`%APPDATA%\Yogurt\openvino-cache` on Windows, `~/.config/Yogurt/openvino-cache` on Linux) so subsequent launches load almost instantaneously.
4. **Parakeet vs. Whisper:** On European languages where Yogurt uses NVIDIA Parakeet (`parakeet-server`), Whisper is only used for uncovered languages or when Parakeet is disabled (`YOGURT_ASR=whisper` or `"asr": "whisper"` in `settings.json`).

## Prerequisites

- **Windows:** Intel Core Ultra NPU driver (installed via Windows Update or Intel NPU Driver package).
- **Linux:** Intel NPU kernel & Level Zero user-space driver (`/dev/accel/accel0` present and accessible to your user).
- **Model conversion:** [`uv`](https://docs.astral.sh/uv/) (no global Python packages required).

## Building with OpenVINO

`app/scripts/whisper-build.mjs` auto-detects an existing OpenVINO SDK (`OpenVINO_DIR`, `INTEL_OPENVINO_DIR`, `app/native/.openvino/`, or `/opt/intel/openvino_2026`), or automatically downloads and caches the pinned OpenVINO `2026.5.0` runtime archive when `--openvino` or `YOGURT_OPENVINO=1` is set:

```sh
pnpm install --frozen-lockfile
pnpm -C app native:openvino
pnpm -C app exec electron-vite build
```

All required OpenVINO and TBB shared libraries are copied into `app/resources/bin/` and packaged into the Windows installer and Linux AppImage by `electron-builder`. Pass `--no-openvino` (or `YOGURT_OPENVINO=0`) to build without OpenVINO.

Preview builds (`.github/workflows/preview.yml`) build Windows `.exe` and Linux `.AppImage` artifacts with `YOGURT_OPENVINO=1` enabled.

## Converting Whisper Models

OpenVINO IR encoder files are generated from the original PyTorch Whisper weights using `scripts/convert-whisper-openvino.py` (which uses `uv` PEP 723 inline dependencies):

```sh
# Convert large-v3-turbo (default) directly into Yogurt's models/asr folder
uv run scripts/convert-whisper-openvino.py --model large-v3-turbo

# Or convert all Whisper models already downloaded in Yogurt's models/asr folder
uv run scripts/convert-whisper-openvino.py --installed
```

Check resolved paths without downloading or converting:

```sh
uv run scripts/convert-whisper-openvino.py --model large-v3-turbo --dry-run
```

## Runtime Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `YOGURT_WHISPER_OPENVINO` | enabled | Set to `0` or `false` to disable OpenVINO (`-oved OFF`). |
| `YOGURT_WHISPER_OPENVINO_DEVICE` | `NPU` | Comma-separated OpenVINO device chain (e.g. `NPU`, `NPU,GPU`, `CPU`, `OFF`). |
| `YOGURT_WHISPER_OPENVINO_GPU_FALLBACK` | unset | Set to `1` to try `NPU,GPU` before falling back to `ggml`. |
| `YOGURT_ASR` | unset | Set to `whisper` to force Whisper for all languages (bypassing Parakeet). |

## Verification & Troubleshooting

- **In Yogurt:** Check `<YogurtDataDir>/logs/main.log` for:
  - `ASR whisper-server OpenVINO encoder ... (device: NPU, cache: ...)`
  - `ASR whisper-server uses OpenVINO encoder on NPU`
  - **Settings → Models** displays `· OpenVINO` next to Whisper models that have valid `.xml`/`.bin` IR files.
- **Standalone CLI smoke test:**

```sh
node app/scripts/whisper-smoke.mjs \
  --bin app/resources/bin/whisper-server \
  --model /path/to/ggml-large-v3-turbo-q5_0.bin \
  --vad app/resources/vad/ggml-silero-v6.2.0.bin \
  --wav app/native/.whisper-build/samples/jfk.wav \
  --ov-device NPU \
  --ov-cache-dir /tmp/yogurt-ov-cache \
  --expect country,ask --runs 1
```
