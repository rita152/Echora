#!/usr/bin/env python3
"""Compare unmodified PNGs at their recorded native viewport and DPR."""
import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image


def gaussian_blur(values):
    axis = np.arange(-5, 6, dtype=np.float64)
    weights = np.exp(-(axis * axis) / (2 * 1.5 * 1.5))
    weights /= weights.sum()
    padded = np.pad(values, ((0, 0), (5, 5), (0, 0)), mode="reflect")
    horizontal = sum(weight * padded[:, offset:offset + values.shape[1]]
                     for offset, weight in enumerate(weights))
    padded = np.pad(horizontal, ((5, 5), (0, 0), (0, 0)), mode="reflect")
    return sum(weight * padded[offset:offset + values.shape[0]]
               for offset, weight in enumerate(weights))


def metrics(reference, actual):
    left = reference.astype(np.float64)
    right = actual.astype(np.float64)
    error = np.abs(left - right)
    rgb_left, rgb_right = left[:, :, :3], right[:, :, :3]
    mean_left, mean_right = gaussian_blur(rgb_left), gaussian_blur(rgb_right)
    variance_left = gaussian_blur(rgb_left * rgb_left) - mean_left * mean_left
    variance_right = gaussian_blur(rgb_right * rgb_right) - mean_right * mean_right
    covariance = gaussian_blur(rgb_left * rgb_right) - mean_left * mean_right
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    ssim = ((2 * mean_left * mean_right + c1) * (2 * covariance + c2)
            / ((mean_left ** 2 + mean_right ** 2 + c1) * (variance_left + variance_right + c2)))
    return {
        "maeRgb": float(error[:, :, :3].mean()),
        "maeRgba": float(error.mean()),
        "rmseRgb": float(np.sqrt(np.mean(error[:, :, :3] ** 2))),
        "maximumChannelError": int(error.max()),
        "exactPixelRatioRgb": float(np.all(error[:, :, :3] == 0, axis=2).mean()),
        "exactPixelRatioRgba": float(np.all(error == 0, axis=2).mean()),
        "alphaMismatchRatio": float((error[:, :, 3] != 0).mean()),
        "ssimRgb": float(ssim.mean()),
    }


def compare(reference_path, actual_path, output):
    reference_image = Image.open(reference_path).convert("RGBA")
    actual_image = Image.open(actual_path).convert("RGBA")
    if reference_image.size != actual_image.size:
        raise ValueError(f"PNG dimensions differ: reference={reference_image.size}, actual={actual_image.size}; no resizing is permitted")
    reference_metadata = json.loads(Path(str(reference_path) + ".render.json").read_text())
    actual_metadata = json.loads(Path(str(actual_path) + ".render.json").read_text())
    for field in ("viewportWidth", "viewportHeight", "dpr"):
        if reference_metadata[field] != actual_metadata[field]:
            raise ValueError(f"Capture {field} differs: reference={reference_metadata[field]}, actual={actual_metadata[field]}")
    expected_size = (round(reference_metadata["viewportWidth"] * reference_metadata["dpr"]),
                     round(reference_metadata["viewportHeight"] * reference_metadata["dpr"]))
    if reference_image.size != expected_size:
        raise ValueError(f"PNG size {reference_image.size} does not match capture metadata {expected_size}")
    left, right = np.asarray(reference_image), np.asarray(actual_image)
    result = {
        "reference": str(reference_path.resolve()), "actual": str(actual_path.resolve()),
        "dimensions": list(reference_image.size),
        "referenceMetadata": reference_metadata, "actualMetadata": actual_metadata,
        "comparison": "original pixels, no resizing, translation, masks or excluded pixels",
        "ssimMethod": "mean RGB SSIM; 11x11 Gaussian window, sigma=1.5, dynamic range=255, reflected edges",
        "metrics": metrics(left, right),
    }
    output.mkdir(parents=True, exist_ok=True)
    absolute = np.abs(left.astype(np.int16) - right.astype(np.int16)).astype(np.uint8)
    Image.fromarray(absolute[:, :, :3], "RGB").save(output / "absolute-difference.png")
    Image.fromarray(np.any(absolute != 0, axis=2).astype(np.uint8) * 255, "L").save(output / "changed-pixels.png")
    (output / "metrics.json").write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--actual", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--report-only", action="store_true", help="Report differences without asserting exact parity")
    arguments = parser.parse_args()
    result = compare(arguments.reference, arguments.actual, arguments.output)
    print(json.dumps(result["metrics"], indent=2))
    if not arguments.report_only and result["metrics"]["exactPixelRatioRgba"] != 1:
        raise SystemExit("Pixel parity failed: the two unmodified PNGs differ")


if __name__ == "__main__":
    main()
