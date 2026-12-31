"""Fine-tune the base plate detector with heavy augmentation for Indian, angled, and handwritten plates."""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path
from typing import Any

import torch
from ultralytics import YOLO


DEFAULT_FINETUNE_HYPERPARAMS: dict[str, Any] = {
    "epochs": 50,
    "batch": 16,
    "imgsz": 640,
    "lr0": 0.002,
    "freeze": 0,
    "degrees": 22.0,
    "mosaic": 0.85,
    "perspective": 0.001,
    "scale": 0.5,
    "translate": 0.15,
    "shear": 8.0,
    "hsv_h": 0.02,
    "hsv_s": 0.65,
    "hsv_v": 0.5,
    "mixup": 0.15,
    "erasing": 0.25,
    "workers": 2,
}


def finetune_model(
    weights_path: Path | None = None,
    data_yaml: Path | None = None,
    config_json: Path | None = None,
    overrides: dict[str, Any] | None = None,
    device: str | None = None,
) -> Path:
    """Fine-tune base weights using CLI/JSON hyperparameters and heavy geometric/photometric augmentation."""
    base_dir = Path(__file__).resolve().parent
    src_weights = weights_path or (base_dir / "weights" / "base_plate_detector.pt")
    data_path = data_yaml or (base_dir / "datasets" / "train.yaml")

    if not src_weights.exists():
        raise FileNotFoundError(f"Base weights not found at {src_weights}. Run train_base.py first.")
    if not data_path.exists():
        raise FileNotFoundError(f"Dataset yaml not found at {data_path}. Run download_and_prepare.py first.")

    params = dict(DEFAULT_FINETUNE_HYPERPARAMS)
    if config_json is not None and config_json.exists():
        loaded = json.loads(config_json.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            params.update({k: v for k, v in loaded.items() if v is not None})

    if overrides:
        params.update({k: v for k, v in overrides.items() if v is not None})

    resolved_device = device or ("0" if torch.cuda.is_available() else "cpu")
    weights_dir = base_dir / "weights"
    weights_dir.mkdir(parents=True, exist_ok=True)
    runs_dir = base_dir / "runs"

    print(f"[finetune] Fine-tuning {src_weights} on device={resolved_device} with params={params}")

    model = YOLO(str(src_weights))
    results = model.train(
        data=str(data_path),
        epochs=int(params["epochs"]),
        batch=int(params["batch"]),
        imgsz=int(params["imgsz"]),
        lr0=float(params["lr0"]),
        freeze=int(params["freeze"]),
        degrees=float(params["degrees"]),
        mosaic=float(params["mosaic"]),
        perspective=float(params["perspective"]),
        scale=float(params["scale"]),
        translate=float(params["translate"]),
        shear=float(params["shear"]),
        hsv_h=float(params["hsv_h"]),
        hsv_s=float(params["hsv_s"]),
        hsv_v=float(params["hsv_v"]),
        mixup=float(params["mixup"]),
        erasing=float(params["erasing"]),
        device=resolved_device,
        workers=int(params["workers"]),
        cache=True,
        project=str(runs_dir),
        name="finetuned_plate_detector",
        exist_ok=True,
        plots=False,
    )

    save_dir = Path(getattr(results, "save_dir", runs_dir / "finetuned_plate_detector"))
    best_pt = save_dir / "weights" / "best.pt"
    last_pt = save_dir / "weights" / "last.pt"
    trained_pt = best_pt if best_pt.exists() else last_pt
    if not trained_pt.exists():
        raise FileNotFoundError(f"Fine-tuning produced no checkpoint in {save_dir / 'weights'}")

    target_pt = weights_dir / "finetuned_plate_detector.pt"
    shutil.copy2(trained_pt, target_pt)
    print(f"[finetune] Saved fine-tuned weights -> {target_pt}")
    return target_pt


def main() -> None:
    parser = argparse.ArgumentParser(description="Fine-tune custom ANPR plate detector.")
    parser.add_argument("--weights", type=Path, default=None)
    parser.add_argument("--data", type=Path, default=None)
    parser.add_argument("--config", type=Path, default=None, help="JSON hyperparameter config path")
    parser.add_argument("--epochs", type=int, default=None)
    parser.add_argument("--batch", type=int, default=None)
    parser.add_argument("--imgsz", type=int, default=None)
    parser.add_argument("--lr0", type=float, default=None)
    parser.add_argument("--freeze", type=int, default=None)
    parser.add_argument("--degrees", type=float, default=None)
    parser.add_argument("--mosaic", type=float, default=None)
    parser.add_argument("--workers", type=int, default=None)
    parser.add_argument("--device", type=str, default=None)
    args = parser.parse_args()

    overrides = {
        "epochs": args.epochs,
        "batch": args.batch,
        "imgsz": args.imgsz,
        "lr0": args.lr0,
        "freeze": args.freeze,
        "degrees": args.degrees,
        "mosaic": args.mosaic,
        "workers": args.workers,
    }
    finetune_model(
        weights_path=args.weights,
        data_yaml=args.data,
        config_json=args.config,
        overrides=overrides,
        device=args.device,
    )


if __name__ == "__main__":
    main()
