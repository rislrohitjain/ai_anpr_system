"""Download Dataclusterlabs Indian Number Plates dataset and convert VOC XML to YOLOv8 format."""

from __future__ import annotations

import argparse
import os
import random
import shutil
import zipfile
from pathlib import Path
from typing import Iterable

import cv2
import yaml
from huggingface_hub import snapshot_download
from lxml import etree

DATASET_REPO_ID = "Dataclusterlabspvtltd/indian-number-plates-dataset"
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".bmp", ".webp"}


def _extract_archives(raw_dir: Path) -> None:
    """Extract any zip archives downloaded inside raw_dir."""
    for archive in raw_dir.rglob("*.zip"):
        extract_target = archive.parent / archive.stem
        if extract_target.exists() and any(extract_target.iterdir()):
            continue
        extract_target.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(archive, "r") as zf:
            zf.extractall(extract_target)


def _index_images(raw_dir: Path) -> tuple[dict[str, Path], dict[str, Path]]:
    """Build lookup maps by exact filename and lowercase stem for downloaded images."""
    by_name: dict[str, Path] = {}
    by_stem: dict[str, Path] = {}
    for p in raw_dir.rglob("*"):
        if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS:
            by_name[p.name.lower()] = p
            by_stem[p.stem.lower()] = p
    return by_name, by_stem


def _find_matching_image(
    xml_path: Path,
    xml_filename: str | None,
    by_name: dict[str, Path],
    by_stem: dict[str, Path],
) -> Path | None:
    """Find the image corresponding to a Pascal VOC XML annotation file."""
    for ext in IMAGE_EXTENSIONS:
        sibling = xml_path.with_suffix(ext)
        if sibling.exists():
            return sibling

    if xml_filename:
        candidate_name = Path(xml_filename).name.lower()
        if candidate_name in by_name:
            return by_name[candidate_name]
        candidate_stem = Path(xml_filename).stem.lower()
        if candidate_stem in by_stem:
            return by_stem[candidate_stem]

    stem = xml_path.stem.lower()
    return by_stem.get(stem)


def _parse_voc_xml(xml_path: Path, img_path: Path) -> list[str]:
    """Convert Pascal VOC XML objects to normalized YOLOv8 label lines."""
    parser = etree.XMLParser(recover=True)
    tree = etree.parse(str(xml_path), parser)
    root = tree.getroot()
    if root is None:
        return []

    width = 0.0
    height = 0.0
    size_node = root.find("size")
    if size_node is not None:
        w_text = size_node.findtext("width")
        h_text = size_node.findtext("height")
        if w_text and h_text:
            try:
                width = float(w_text)
                height = float(h_text)
            except ValueError:
                width, height = 0.0, 0.0

    if width <= 0 or height <= 0:
        img = cv2.imread(str(img_path))
        if img is None:
            return []
        height, width = img.shape[:2]

    yolo_lines: list[str] = []
    for obj in root.findall("object"):
        bbox = obj.find("bndbox")
        if bbox is None:
            continue
        try:
            xmin = float(bbox.findtext("xmin", "0"))
            ymin = float(bbox.findtext("ymin", "0"))
            xmax = float(bbox.findtext("xmax", "0"))
            ymax = float(bbox.findtext("ymax", "0"))
        except ValueError:
            continue

        xmin = max(0.0, min(xmin, width))
        xmax = max(0.0, min(xmax, width))
        ymin = max(0.0, min(ymin, height))
        ymax = max(0.0, min(ymax, height))

        box_w = xmax - xmin
        box_h = ymax - ymin
        if box_w <= 1.0 or box_h <= 1.0:
            continue

        x_center = ((xmin + xmax) / 2.0) / width
        y_center = ((ymin + ymax) / 2.0) / height
        norm_w = box_w / width
        norm_h = box_h / height

        x_center = max(0.0, min(1.0, x_center))
        y_center = max(0.0, min(1.0, y_center))
        norm_w = max(0.001, min(1.0, norm_w))
        norm_h = max(0.001, min(1.0, norm_h))

        yolo_lines.append(f"0 {x_center:.6f} {y_center:.6f} {norm_w:.6f} {norm_h:.6f}")

    return yolo_lines


def _clear_split_dirs(datasets_dir: Path) -> None:
    """Reset train/ and val/ image & label directories cleanly."""
    for split in ("train", "val"):
        for sub in ("images", "labels"):
            target = datasets_dir / split / sub
            if target.exists():
                shutil.rmtree(target)
            target.mkdir(parents=True, exist_ok=True)


def _copy_split(
    pairs: Iterable[tuple[Path, list[str]]],
    images_dir: Path,
    labels_dir: Path,
) -> int:
    """Copy paired images and write corresponding YOLO label files."""
    count = 0
    for idx, (img_path, labels) in enumerate(pairs):
        safe_stem = f"{idx:05d}_{img_path.stem}"
        dst_img = images_dir / f"{safe_stem}{img_path.suffix.lower()}"
        dst_lbl = labels_dir / f"{safe_stem}.txt"
        shutil.copy2(img_path, dst_img)
        dst_lbl.write_text("\n".join(labels) + "\n", encoding="utf-8")
        count += 1
    return count


def download_and_prepare(
    repo_id: str = DATASET_REPO_ID,
    datasets_dir: Path | None = None,
    val_ratio: float = 0.2,
    seed: int = 42,
    skip_download: bool = False,
) -> dict[str, object]:
    """Download Hugging Face dataset, parse VOC XML, split 80/20, and write train.yaml."""
    base_dir = Path(__file__).resolve().parent
    datasets_root = datasets_dir or (base_dir / "datasets")
    raw_dir = datasets_root / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)

    if not skip_download:
        hf_token = os.getenv("HF_TOKEN") or os.getenv("HUGGINGFACE_HUB_TOKEN")
        print(f"[download_and_prepare] Downloading {repo_id} into {raw_dir} ...")
        snapshot_download(
            repo_id=repo_id,
            repo_type="dataset",
            local_dir=str(raw_dir),
            token=hf_token,
        )

    _extract_archives(raw_dir)
    by_name, by_stem = _index_images(raw_dir)
    xml_files = sorted(raw_dir.rglob("*.xml"))

    if not xml_files:
        raise FileNotFoundError(
            f"No Pascal VOC .xml annotation files found under {raw_dir}."
        )

    valid_pairs: list[tuple[Path, list[str]]] = []
    skipped = 0
    for xml_path in xml_files:
        try:
            tree = etree.parse(str(xml_path), etree.XMLParser(recover=True))
            root = tree.getroot()
            xml_filename = root.findtext("filename") if root is not None else None
        except Exception:
            xml_filename = None

        img_path = _find_matching_image(xml_path, xml_filename, by_name, by_stem)
        if img_path is None:
            skipped += 1
            continue

        yolo_labels = _parse_voc_xml(xml_path, img_path)
        if not yolo_labels:
            skipped += 1
            continue

        valid_pairs.append((img_path, yolo_labels))

    if not valid_pairs:
        raise RuntimeError(
            f"Found {len(xml_files)} XML files, but 0 matched valid image+bbox pairs."
        )

    rng = random.Random(seed)
    rng.shuffle(valid_pairs)

    val_count = max(1, int(len(valid_pairs) * val_ratio)) if len(valid_pairs) > 1 else 0
    val_pairs = valid_pairs[:val_count]
    train_pairs = valid_pairs[val_count:] if val_count < len(valid_pairs) else valid_pairs

    _clear_split_dirs(datasets_root)
    n_train = _copy_split(
        train_pairs,
        datasets_root / "train" / "images",
        datasets_root / "train" / "labels",
    )
    n_val = _copy_split(
        val_pairs,
        datasets_root / "val" / "images",
        datasets_root / "val" / "labels",
    )

    train_yaml_path = datasets_root / "train.yaml"
    yaml_payload = {
        "path": str(datasets_root.resolve()),
        "train": "train/images",
        "val": "val/images",
        "nc": 1,
        "names": ["license_plate"],
    }
    train_yaml_path.write_text(
        yaml.safe_dump(yaml_payload, sort_keys=False),
        encoding="utf-8",
    )

    summary = {
        "repo_id": repo_id,
        "xml_files": len(xml_files),
        "valid_samples": len(valid_pairs),
        "skipped": skipped,
        "train_count": n_train,
        "val_count": n_val,
        "train_yaml": str(train_yaml_path),
    }
    print(f"[download_and_prepare] Done: {summary}")
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Download & prepare Indian Number Plates dataset in YOLOv8 format."
    )
    parser.add_argument("--repo-id", default=DATASET_REPO_ID)
    parser.add_argument("--val-ratio", type=float, default=0.2)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--skip-download", action="store_true")
    args = parser.parse_args()

    download_and_prepare(
        repo_id=args.repo_id,
        val_ratio=args.val_ratio,
        seed=args.seed,
        skip_download=args.skip_download,
    )


if __name__ == "__main__":
    main()
