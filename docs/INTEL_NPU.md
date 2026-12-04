# Intel NPU Acceleration for Whisper (`whisper.cpp` + OpenVINO)

Yogurt supports offloading Whisper's encoder to an **Intel NPU** (Intel Core Ultra / AI Boost) via `whisper.cpp`'s OpenVINO backend (`-DWHISPER_OPENVINO=ON`) on Windows and Linux, with automatic, crash-free fallback to the standard `ggml` CPU/Vulkan backend when no NPU hardware, NPU driver, or OpenVINO IR model is present.

## Using Intel NPU in Yogurt (No Terminal Required)

Everything needed to configure OpenVINO and convert Whisper models is built directly into the Yogurt app and `whisper-server` binary (no Python, `uv`, or git checkout required):

1. Open **Settings → Recording & notes → Speech & hardware**:
   - **Speech engine:** Choose **Whisper (all languages)** if you want Whisper + Intel NPU used for all languages (by default, **Automatic** uses NVIDIA Parakeet for 25 European languages and Whisper for others).
   - **Intel NPU acceleration (OpenVINO):** Enabled by default when OpenVINO is bundled. Displays live detected hardware (for example `Intel NPU detected…` or `Available OpenVINO devices: CPU`).
   - **OpenVINO device:** Pick `Intel NPU (CPU fallback)`, `Intel NPU, then GPU`, `Intel GPU`, or `OpenVINO CPU`.
   - **OpenVINO encoder models:** Click **Convert models** to convert any already-downloaded Whisper GGML model directly into OpenVINO IR (`.xml` + `.bin`) inside your models folder.
   - **OpenVINO compiled cache:** Shows the size of `<YogurtDataDir>/openvino-cache` and lets you clear cached NPU blobs.
2. Or convert/remove individual models under **Settings → Storage & backup → Models**:
   - Every downloaded Whisper model shows **Convert for OpenVINO** (or **Remove OpenVINO** + the `· OpenVINO` badge once converted), with live conversion progress and cancellation.
3. On first-run setup, when an Intel NPU or GPU is detected and OpenVINO is enabled, Yogurt also pre-converts Whisper candidates automatically during the speed check so faster models such as `large-v3-turbo` are benchmarked on the NPU.

## How It Works

1. **Encoder detection:** When `whisper-server` starts with a GGML Whisper model (for example `ggml-large-v3-turbo-q5_0.bin`), Yogurt checks `<modelsDir>/asr/` for matching OpenVINO IR encoder files:
   - Exact stem: `ggml-large-v3-turbo-q5_0-encoder-openvino.xml` + `.bin`
   - Quantization-independent stem: `ggml-large-v3-turbo-encoder-openvino.xml` + `.bin`
2. **NPU initialization & fallback chain:**
   - If the IR files exist, `whisper-server` calls `whisper_ctx_init_openvino_encoder` on the configured device chain (default `"NPU"`, or `YOGURT_WHISPER_OPENVINO_DEVICE`).
   - If `"NPU"` fails to initialize (for example, no Intel NPU or missing NPU driver), `whisper-server` logs a warning and falls back cleanly to the next device or the default `ggml` CPU/Vulkan encoder without interrupting transcription.
   - If `whisper-server` crashes natively while loading OpenVINO, Yogurt automatically retries with `-oved OFF`.
3. **Graph caching:** First-time OpenVINO NPU compilation typically takes 10–30 seconds. Yogurt sets OpenVINO's `CACHE_DIR` to `<YogurtDataDir>/openvino-cache` (`%APPDATA%\Yogurt\openvino-cache` on Windows, `~/.config/Yogurt/openvino-cache` on Linux) so subsequent launches load almost instantaneously.
4. **In-binary converter:** `whisper-server --ov-convert <out.xml>` constructs the OpenVINO encoder graph directly from the loaded GGML tensors in C++ (defaulting to FP16 weight compression for NPU) and `whisper-server --ov-list-devices` reports available OpenVINO devices as JSON.

## Prerequisites

- **Windows:** Intel Core Ultra NPU driver (installed via Windows Update or Intel NPU Driver package).
- **Linux:** Intel NPU kernel & Level Zero user-space driver (`/dev/accel/accel0` present and accessible to your user).

## Building with OpenVINO (Developers)

`app/scripts/whisper-build.mjs` auto-detects an existing OpenVINO SDK (`OpenVINO_DIR`, `INTEL_OPENVINO_DIR`, `app/native/.openvino/`, or `/opt/intel/openvino_2026`), or automatically downloads and caches the pinned OpenVINO `2026.5.0` runtime archive when `--openvino` or `YOGURT_OPENVINO=1` is set:

```sh
pnpm install --frozen-lockfile
pnpm -C app native:openvino
pnpm -C app exec electron-vite build
```

All required OpenVINO and TBB shared libraries are copied into `app/resources/bin/` and packaged into the Windows installer and Linux AppImage by `electron-builder`. Pass `--no-openvino` (or `YOGURT_OPENVINO=0`) to build without OpenVINO.

Preview builds (`.github/workflows/preview.yml`) build Windows `.exe` and Linux `.AppImage` artifacts with `YOGURT_OPENVINO=1` enabled.

## Optional Headless / CLI Model Conversion

For headless environments without launching the Yogurt UI, you can convert models with either the bundled `whisper-server` binary or the optional PyTorch/ONNX conversion script [`scripts/convert-whisper-openvino.py`](../scripts/convert-whisper-openvino.py) (via [`uv`](https://docs.astral.sh/uv/)):

```sh
# Built-in offline conversion directly from an installed GGML model
app/resources/bin/whisper-server -m /path/to/ggml-large-v3-turbo-q5_0.bin --ov-convert /path/to/ggml-large-v3-turbo-encoder-openvino.xml

# Or via PyTorch -> ONNX -> OpenVINO IR into Yogurt's models/asr folder
uv run scripts/convert-whisper-openvino.py --installed
```

## Runtime Environment Variables (Optional Overrides)

Environment variables override the corresponding UI preferences when set:

| Variable | Default | Description |
| --- | --- | --- |
| `YOGURT_WHISPER_OPENVINO` | UI setting (`enabled`) | Set to `0` or `false` to disable OpenVINO (`-oved OFF`). |
| `YOGURT_WHISPER_OPENVINO_DEVICE` | UI setting (`NPU`) | Comma-separated OpenVINO device chain (e.g. `NPU`, `NPU,GPU`, `CPU`, `OFF`). |
| `YOGURT_WHISPER_OPENVINO_GPU_FALLBACK` | unset | Set to `1` to try `NPU,GPU` before falling back to `ggml`. |
| `YOGURT_ASR` | UI setting (`auto`) | Set to `whisper` to force Whisper for all languages (bypassing Parakeet). |

## Verification & Troubleshooting

- **In Yogurt:**
  - Open **Settings → Recording & notes → Speech & hardware** to confirm detected devices (`NPU`, `GPU`, `CPU`) and conversion progress.
  - Open **Settings → Storage & backup → Models** to verify `· OpenVINO` appears next to converted Whisper models.
  - Check `<YogurtDataDir>/logs/main.log` for:
    - `ASR whisper-server OpenVINO encoder ... (device: NPU, cache: ...)`
    - `ASR whisper-server uses OpenVINO encoder on NPU`
- **Standalone CLI smoke test:**

```sh
app/resources/bin/whisper-server --ov-list-devices
node app/scripts/whisper-smoke.mjs \
  --bin app/resources/bin/whisper-server \
  --model /path/to/ggml-large-v3-turbo-q5_0.bin \
  --vad app/resources/vad/ggml-silero-v6.2.0.bin \
  --wav app/native/.whisper-build/samples/jfk.wav \
  --ov-device NPU \
  --ov-cache-dir /tmp/yogurt-ov-cache \
  --expect country,ask --runs 1
```
