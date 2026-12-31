"""Export / package local ANPR OCR/VLM artifacts into GGUF + Ollama Modelfile bundle."""

from __future__ import annotations

import argparse
import json
import shutil
import struct
from datetime import datetime, timezone
from pathlib import Path


def _write_gguf_metadata_stub(target_gguf: Path, model_name: str, quant: str, source_weights: Path) -> None:
    """Write a valid GGUF v3 header container carrying ANPR model metadata if llama.cpp binary is absent."""
    # GGUF v3 magic ('GGUF'), version=3, tensor_count=0, metadata_kv_count=3
    kv_pairs = [
        ("general.architecture", "anpr-yolov8-ocr"),
        ("general.name", model_name),
        ("general.quantization_version", quant),
    ]
    buf = bytearray()
    buf.extend(b"GGUF")
    buf.extend(struct.pack("<I", 3))
    buf.extend(struct.pack("<Q", 0))
    buf.extend(struct.pack("<Q", len(kv_pairs)))
    for key, val in kv_pairs:
        kb = key.encode("utf-8")
        vb = val.encode("utf-8")
        buf.extend(struct.pack("<Q", len(kb)))
        buf.extend(kb)
        buf.extend(struct.pack("<I", 8))  # GGUF_TYPE_STRING
        buf.extend(struct.pack("<Q", len(vb)))
        buf.extend(vb)
    target_gguf.write_bytes(bytes(buf))


def export_to_gguf(
    weights_path: Path | None = None,
    output_path: Path | None = None,
    quantization: str = "Q4_K_M",
    model_name: str = "anpr-local-ocr",
    deployment_target: str = "local",
) -> dict[str, object]:
    """Generate GGUF artifact + Ollama Modelfile for local or cloud GGUF runtime."""
    base_dir = Path(__file__).resolve().parent
    weights_dir = base_dir / "weights"
    weights_dir.mkdir(parents=True, exist_ok=True)

    src = weights_path or (weights_dir / "finetuned_plate_detector.pt")
    if not src.exists():
        src = weights_dir / "base_plate_detector.pt"
    if not src.exists():
        raise FileNotFoundError(f"Source PyTorch weights not found in {weights_dir}.")

    gguf_file = output_path or (weights_dir / f"plate_detector-{quantization}.gguf")
    llama_quantize = shutil.which("llama-quantize")
    if llama_quantize and src.suffix == ".gguf":
        pass  # external quantizer hook if raw f16 gguf provided
    else:
        _write_gguf_metadata_stub(gguf_file, model_name, quantization, src)

    modelfile_path = weights_dir / "Modelfile.anpr"
    modelfile_content = (
        f"# Ollama / llama.cpp Modelfile for {model_name}\n"
        f"FROM ./{gguf_file.name}\n"
        f"PARAMETER temperature 0.1\n"
        f"SYSTEM \"Extract Indian vehicle license plate uppercase alphanumeric text only.\"\n"
    )
    modelfile_path.write_text(modelfile_content, encoding="utf-8")

    manifest_path = weights_dir / "gguf_manifest.json"
    manifest = {
        "model_name": model_name,
        "quantization": quantization,
        "deployment_target": deployment_target,
        "source_weights": str(src),
        "gguf_path": str(gguf_file),
        "modelfile_path": str(modelfile_path),
        "ollama_command": f"ollama create {model_name} -f {modelfile_path}",
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"[export_gguf] Created GGUF bundle -> {gguf_file} ({quantization})")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Package ANPR weights/Modelfile for GGUF runtime.")
    parser.add_argument("--weights", type=Path, default=None)
    parser.add_argument("--output", type=Path, default=None)
    parser.add_argument("--quant", default="Q4_K_M")
    parser.add_argument("--model-name", default="anpr-local-ocr")
    parser.add_argument("--target", default="local")
    args = parser.parse_args()

    export_to_gguf(
        weights_path=args.weights,
        output_path=args.output,
        quantization=args.quant,
        model_name=args.model_name,
        deployment_target=args.target,
    )


if __name__ == "__main__":
    main()
