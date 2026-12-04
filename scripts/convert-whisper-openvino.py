#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = [
#   "torch>=2.3,<2.10",
#   "openai-whisper>=20240930",
#   "openvino>=2025.4",
#   "onnx>=1.16",
# ]
# ///
"""Convert OpenAI Whisper encoders to OpenVINO IR (.xml/.bin) for Yogurt Intel NPU offload."""

from __future__ import annotations

import argparse
import codecs
import inspect
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

WHISPER_MODELS = (
    "tiny",
    "tiny.en",
    "base",
    "base.en",
    "small",
    "small.en",
    "medium",
    "medium.en",
    "large-v1",
    "large-v2",
    "large-v3",
    "large-v3-turbo",
)

YOGURT_CATALOG_MODELS = (
    "large-v3-turbo",
    "small",
    "base",
    "tiny",
)

QUANT_SUFFIX_RE = re.compile(r"-(?:i?q\d+_[0-9a-z_]+|f16|f32)$", re.IGNORECASE)


def default_user_data_dir() -> Path:
    env_ud = os.environ.get("YOGURT_USER_DATA")
    if env_ud:
        return Path(env_ud)
    if sys.platform == "win32":
        app_data = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        return Path(app_data) / "Yogurt"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Yogurt"
    xdg = os.environ.get("XDG_CONFIG_HOME")
    base = Path(xdg) if xdg else Path.home() / ".config"
    return base / "Yogurt"


def default_asr_dir() -> Path:
    env_models = os.environ.get("YOGURT_MODELS_DIR")
    if env_models and os.path.isabs(env_models):
        return Path(env_models) / "asr"
    ud = default_user_data_dir()
    models_dir_txt = ud / "models-dir.txt"
    if models_dir_txt.is_file():
        raw = models_dir_txt.read_bytes()
        text = raw[2:].decode("utf-16-le", errors="ignore") if raw.startswith(codecs.BOM_UTF16_LE) else raw.decode("utf-8", errors="ignore")
        chosen = text.strip()
        if chosen and os.path.isabs(chosen):
            return Path(chosen) / "asr"
    return ud / "models" / "asr"


def canonical_model_name(raw: str) -> str:
    name = Path(raw).name
    if name.lower().endswith(".bin"):
        name = name[:-4]
    if name.startswith("ggml-"):
        name = name[len("ggml-"):]
    elif name.startswith("whisper-"):
        name = name[len("whisper-"):]
    name = QUANT_SUFFIX_RE.sub("", name)
    if name == "turbo":
        name = "large-v3-turbo"
    if name not in WHISPER_MODELS:
        raise ValueError(
            f"Unsupported Whisper model '{raw}' (resolved '{name}'). "
            f"Supported: {', '.join(WHISPER_MODELS)}"
        )
    return name


def output_paths(output_dir: Path, stem: str) -> tuple[Path, Path]:
    return (
        output_dir / f"{stem}-encoder-openvino.xml",
        output_dir / f"{stem}-encoder-openvino.bin",
    )


def convert_encoder(model_name: str, output_dir: Path, stem: str, *, fp32: bool, force: bool, dry_run: bool) -> None:
    xml_out, bin_out = output_paths(output_dir, stem)
    if not force and xml_out.is_file() and bin_out.is_file():
        print(f"Skipping {model_name}: {xml_out} and {bin_out} already exist (use --force to overwrite)")
        return

    print(f"Target: {model_name} -> {xml_out} / {bin_out} ({'FP32' if fp32 else 'FP16'})")
    if dry_run:
        return

    import openvino as ov
    import torch
    import whisper

    output_dir.mkdir(parents=True, exist_ok=True)
    print(f"Loading PyTorch Whisper model '{model_name}'...")
    model = whisper.load_model(model_name, device="cpu")
    encoder = model.encoder
    encoder.eval()
    mel = torch.zeros((1, model.dims.n_mels, 3000), dtype=torch.float32)

    with tempfile.TemporaryDirectory(prefix="yogurt-ov-conv-") as tmp:
        tmp_dir = Path(tmp)
        onnx_path = tmp_dir / "whisper_encoder.onnx"
        xml_tmp = tmp_dir / xml_out.name
        bin_tmp = tmp_dir / bin_out.name

        export_kwargs: dict[str, object] = {
            "input_names": ["mel"],
            "output_names": ["output_features"],
            "opset_version": 14,
        }
        if "dynamo" in inspect.signature(torch.onnx.export).parameters:
            export_kwargs["dynamo"] = False

        print(f"Exporting encoder to ONNX ({onnx_path})...")
        with torch.no_grad():
            torch.onnx.export(encoder, mel, str(onnx_path), **export_kwargs)

        print("Converting ONNX encoder to OpenVINO IR...")
        ov_model = ov.convert_model(str(onnx_path))
        ov.save_model(ov_model, str(xml_tmp), compress_to_fp16=not fp32)

        shutil.move(str(bin_tmp), str(bin_out))
        shutil.move(str(xml_tmp), str(xml_out))

    print(f"Wrote {xml_out} and {bin_out}")


def discover_installed_models(asr_dir: Path) -> list[tuple[str, str]]:
    if not asr_dir.is_dir():
        return []
    found: list[tuple[str, str]] = []
    seen_stems: set[str] = set()
    for p in sorted(asr_dir.glob("ggml-*.bin")):
        name = p.name
        if name.endswith("-encoder-openvino.bin"):
            continue
        if "parakeet" in name or "silero" in name:
            continue
        try:
            canon = canonical_model_name(name)
        except ValueError:
            continue
        stem = f"ggml-{canon}"
        if stem not in seen_stems:
            seen_stems.add(stem)
            found.append((canon, stem))
    return found


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Convert OpenAI Whisper encoders to OpenVINO IR (.xml/.bin) for Yogurt Intel NPU offload."
    )
    parser.add_argument(
        "--model",
        default="large-v3-turbo",
        help="Whisper model name, Yogurt ID, or path to ggml-*.bin (default: large-v3-turbo)",
    )
    parser.add_argument(
        "-o", "--output-dir",
        type=Path,
        default=None,
        help="Destination directory for -encoder-openvino.{xml,bin} (default: Yogurt models/asr folder)",
    )
    parser.add_argument(
        "--stem",
        default=None,
        help="Override output stem (default: ggml-<canonical_model>)",
    )
    parser.add_argument(
        "--installed",
        action="store_true",
        help="Convert all Whisper ggml-*.bin models already present in --output-dir",
    )
    parser.add_argument(
        "--all-yogurt",
        action="store_true",
        help="Convert all Whisper models used by Yogurt (large-v3-turbo, small, base, tiny)",
    )
    parser.add_argument(
        "--fp32",
        action="store_true",
        help="Keep FP32 weights instead of compressing to FP16 (FP16 is recommended for Intel NPU)",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Overwrite existing -encoder-openvino.{xml,bin} files",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print resolved model and output paths without converting",
    )
    args = parser.parse_args()

    model_path = Path(args.model)
    out_dir = args.output_dir
    if out_dir is None:
        if model_path.is_file():
            out_dir = model_path.parent
        else:
            out_dir = default_asr_dir()

    targets: list[tuple[str, str]] = []
    if args.installed:
        targets = discover_installed_models(out_dir)
        if not targets:
            print(f"No Whisper ggml-*.bin models found in {out_dir}")
            return 0
    elif args.all_yogurt:
        targets = [(m, f"ggml-{m}") for m in YOGURT_CATALOG_MODELS]
    else:
        canon = canonical_model_name(args.model)
        stem = args.stem or f"ggml-{canon}"
        targets = [(canon, stem)]

    for canon, stem in targets:
        convert_encoder(canon, out_dir, stem, fp32=args.fp32, force=args.force, dry_run=args.dry_run)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
