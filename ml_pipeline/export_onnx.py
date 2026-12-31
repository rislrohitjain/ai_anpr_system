"""Export the fine-tuned PyTorch plate detector to simplified ONNX and verify with ONNX Runtime.

Optional Local GGUF / Ollama OCR Post-Processing Documentation:
------------------------------------------------------------------
Strictly following the Own-Model-Only Rule, no external cloud VLMs/LLMs are called.
If you enable `local_llm_enabled` in the Admin panel to refine ambiguous handwritten or
motion-blurred plate crops locally:
  1. Fine-tune or quantize a local vision/text model (e.g., Qwen2.5-VL / MiniCPM-V) to GGUF
     via llama.cpp (`convert_hf_to_gguf.py` + `llama-quantize model.gguf model-Q4_K_M.gguf Q4_K_M`).
  2. Register it in local Ollama (`ollama create anpr-local-ocr -f Modelfile`) where `Modelfile`
     contains `FROM ./model-Q4_K_M.gguf`.
  3. Set `local_llm_enabled = true`, `local_llm_model_name = "anpr-local-ocr"`, and
     `local_llm_endpoint = "http://localhost:11434"` in Admin -> Model Config.
"""

from __future__ import annotations

import argparse
import shutil
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from ultralytics import YOLO


def export_to_onnx(
    weights_path: Path | None = None,
    output_path: Path | None = None,
    imgsz: int = 640,
    opset: int = 17,
    simplify: bool = True,
) -> Path:
    """Export fine-tuned YOLO weights to simplified ONNX and verify inference with onnxruntime."""
    base_dir = Path(__file__).resolve().parent
    weights_dir = base_dir / "weights"
    weights_dir.mkdir(parents=True, exist_ok=True)

    candidate = weights_path
    if candidate is None:
        ft = weights_dir / "finetuned_plate_detector.pt"
        bs = weights_dir / "base_plate_detector.pt"
        candidate = ft if ft.exists() else bs

    if not candidate.exists():
        raise FileNotFoundError(
            f"No trained weights found at {candidate}. Run train_base.py / finetune.py first."
        )

    target_onnx = output_path or (weights_dir / "plate_detector.onnx")
    print(f"[export_onnx] Exporting {candidate} -> {target_onnx} (imgsz={imgsz}, simplify={simplify})")

    model = YOLO(str(candidate))
    exported_file = Path(
        model.export(
            format="onnx",
            imgsz=imgsz,
            simplify=simplify,
            opset=opset,
            dynamic=False,
        )
    )

    if exported_file.resolve() != target_onnx.resolve():
        shutil.copy2(exported_file, target_onnx)

    onnx_model = onnx.load(str(target_onnx))
    onnx.checker.check_model(onnx_model)

    session = ort.InferenceSession(str(target_onnx), providers=["CPUExecutionProvider"])
    input_meta = session.get_inputs()[0]
    dummy = np.zeros((1, 3, imgsz, imgsz), dtype=np.float32)
    outputs = session.run(None, {input_meta.name: dummy})

    print(
        f"[export_onnx] Verified ONNX model: input={input_meta.name}{input_meta.shape}, "
        f"output_shape={outputs[0].shape}, path={target_onnx}"
    )
    return target_onnx


def main() -> None:
    parser = argparse.ArgumentParser(description="Export fine-tuned plate detector to ONNX.")
    parser.add_argument("--weights", type=Path, default=None)
    parser.add_argument("--output", type=Path, default=None)
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--opset", type=int, default=17)
    parser.add_argument("--no-simplify", action="store_true")
    args = parser.parse_args()

    export_to_onnx(
        weights_path=args.weights,
        output_path=args.output,
        imgsz=args.imgsz,
        opset=args.opset,
        simplify=not args.no_simplify,
    )


if __name__ == "__main__":
    main()
