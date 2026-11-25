#!/usr/bin/env python3
"""Report every original RGBA comparison; strict mode requires exact equality."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import runpy


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, default=Path("artifacts/visual-reference"))
    parser.add_argument("--actual", type=Path, default=Path("artifacts/visual-actual"))
    parser.add_argument("--expected-scenes", type=int, choices=(12, 16), default=16)
    parser.add_argument("--strict", action="store_true", help="Fail unless all expected original RGBA images are identical")
    args = parser.parse_args()
    reference, actual = args.reference.resolve(), args.actual.resolve()
    manifest = json.loads((actual / "manifest.json").read_text())
    captured = {scene["name"]: scene for scene in manifest["scenes"]}
    if len(captured) != len(manifest["scenes"]):
        raise ValueError("Actual capture manifest contains duplicate scenes")
    bases = ["home", "tasks", "custom-plugins", "custom-skills", "settings-general", "settings-appearance"]
    if args.expected_scenes == 16:
        bases += ["files", "conversation"]
    expected = [f"{scene}-{theme}" for theme in ("light", "dark") for scene in bases]
    compare = runpy.run_path(str(Path(__file__).with_name("visual-compare.py")))["compare"]
    scenes, missing = [], []
    for name in expected:
        if name not in captured:
            missing.append(name)
            continue
        result = compare(reference / f"{name}.png", actual / f"{name}.png", actual / "comparison" / name)
        if result["actualMetadata"]["theme"] != name.rsplit("-", 1)[1]:
            raise ValueError(f"Electron theme does not match scene {name}")
        scenes.append({"name": name, **result, "stateDifferences": captured[name].get("stateDifferences", [])})
    identical = sum(scene["metrics"]["exactPixelRatioRgba"] == 1 for scene in scenes)
    passed = (not missing and bool(manifest.get("completedAt")) and identical == len(expected)
              and not any(scene["stateDifferences"] for scene in scenes))
    report = {"createdAt": datetime.now(timezone.utc).isoformat(), "passed": passed,
              "criterion": "All expected original RGBA pixels equal; viewport 1440x900, DPR 1; no state differences",
              "expectedScenes": len(expected), "identicalScenes": identical, "missingScenes": missing, "scenes": scenes}
    (actual / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    lines = [f"严格像素验收：{'通过' if passed else '未通过'}。{identical}/{len(expected)} 个场景的原始 RGBA 像素完全相同。", "",
             "比较固定为 1440×900、DPR 1，直接比较原始 PNG 的全部 RGBA 通道，不缩放、平移、遮罩或排除像素。SSIM 只用于定位差异，不能使严格验收通过。", "",
             "| 场景 | RGBA 完全相同像素 | RGB MAE | RGB RMSE | RGB SSIM | Alpha 不同像素 |", 
             "| --- | ---: | ---: | ---: | ---: | ---: |"]
    for scene in scenes:
        metric = scene["metrics"]
        lines.append(f"| {scene['name']} | {metric['exactPixelRatioRgba']:.6%} | {metric['maeRgb']:.6f} | "
                     f"{metric['rmseRgb']:.6f} | {metric['ssimRgb']:.6f} | {metric['alphaMismatchRatio']:.6%} |")
    if missing:
        lines += ["", "缺少场景：" + "、".join(missing) + "。"]
    differences = [scene for scene in scenes if scene["stateDifferences"]]
    if differences:
        lines += ["", "以下场景存在已知状态差异，保留原图和全画面差异，不能作为相同状态的 1:1 通过结果：", ""]
        for scene in differences:
            lines.append(f"- {scene['name']}：" + " ".join(scene["stateDifferences"]))
    lines += ["", "每个场景的原图、捕获元数据、绝对差图、全部差异像素图及 metrics.json 位于本目录和 comparison/。"]
    (actual / "report.md").write_text("\n".join(lines) + "\n")
    print(lines[0])
    print(actual / "report.md")
    if args.strict and not passed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
