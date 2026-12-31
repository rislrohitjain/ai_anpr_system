"""Train a custom base YOLOv8n license plate detector from scratch (no pretrained weights)."""

from __future__ import annotations

import argparse
import shutil
from pathlib import Path

import torch
from ultralytics import YOLO


def train_base_model(
    data_yaml: Path | None = None,
    epochs: int = 40,
    batch: int = 16,
    imgsz: int = 640,
    lr0: float = 0.01,
    device: str | None = None,
    workers: int = 2,
) -> Path:
    """Build and train custom YOLOv8n from scratch on the prepared dataset."""
    base_dir = Path(__file__).resolve().parent
    data_path = data_yaml or (base_dir / "datasets" / "train.yaml")
    if not data_path.exists():
        raise FileNotFoundError(
            f"Dataset config not found at {data_path}. Run download_and_prepare.py first."
        )

    weights_dir = base_dir / "weights"
    weights_dir.mkdir(parents=True, exist_ok=True)
    runs_dir = base_dir / "runs"

    resolved_device = device or ("0" if torch.cuda.is_available() else "cpu")
    print(
        f"[train_base] Building custom YOLOv8n from yolov8n.yaml on device={resolved_device}, "
        f"epochs={epochs}, batch={batch}, imgsz={imgsz}"
    )

    model = YOLO("yolov8n.yaml")
    results = model.train(
        data=str(data_path),
        epochs=epochs,
        batch=batch,
        imgsz=imgsz,
        lr0=lr0,
        device=resolved_device,
        workers=workers,
        cache=True,
        project=str(runs_dir),
        name="base_plate_detector",
        exist_ok=True,
        pretrained=False,
        plots=False,
    )

    save_dir = Path(getattr(results, "save_dir", runs_dir / "base_plate_detector"))
    best_pt = save_dir / "weights" / "best.pt"
    last_pt = save_dir / "weights" / "last.pt"
    src_pt = best_pt if best_pt.exists() else last_pt

    if not src_pt.exists():
        raise FileNotFoundError(f"Training completed but no checkpoint found in {save_dir / 'weights'}")

    target_pt = weights_dir / "base_plate_detector.pt"
    shutil.copy2(src_pt, target_pt)
    print(f"[train_base] Saved base weights -> {target_pt}")
    return target_pt


def main() -> None:
    parser = argparse.ArgumentParser(description="Train base YOLOv8n plate detector from scratch.")
    parser.add_argument("--data", type=Path, default=None)
    parser.add_argument("--epochs", type=int, default=40)
    parser.add_argument("--batch", type=int, default=16)
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--lr0", type=float, default=0.01)
    parser.add_argument("--device", type=str, default=None)
    parser.add_argument("--workers", type=int, default=2)
    args = parser.parse_args()

    train_base_model(
        data_yaml=args.data,
        epochs=args.epochs,
        batch=args.batch,
        imgsz=args.imgsz,
        lr0=args.lr0,
        device=args.device,
        workers=args.workers,
    )


if __name__ == "__main__":
    main()
