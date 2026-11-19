#!/usr/bin/env python3
"""Compare the sidebar and its overlays at fixed coordinates without image transforms."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import runpy

import numpy as np
from PIL import Image


MINIMUM_SIMILARITY = 0.99
SIDEBAR_REGION = (0, 0, 240, 900)
SIDEBAR_PARTS = {
    "header": (0, 0, 240, 223),
    "content": (0, 223, 240, 854),
    "footer": (0, 854, 240, 900),
}
OVERLAY_REGIONS = {
    "options-menu": (150, 220, 590, 450),
    "sort-menu": (150, 220, 590, 450),
    "organize-menu": (150, 220, 590, 450),
    "project-menu": (150, 245, 580, 490),
    "recent-options-menu": (150, 550, 590, 780),
    "project-hover": (216, 240, 570, 420),
    "thread-hover": (216, 275, 570, 365),
    "project-create": (420, 180, 1100, 850),
    "project-edit": (420, 180, 1100, 850),
    "project-marker-icons": (280, 180, 1100, 890),
    "project-marker-emoji": (280, 180, 1100, 890),
    "project-device": (420, 180, 1100, 850),
    "thread-rename": (480, 320, 960, 600),
    "search-empty": (450, 188, 990, 710),
    "search-actions": (450, 188, 990, 410),
    "activity-options": (150, 220, 430, 460),
    "activity-bell-tooltip": (100, 0, 320, 85),
    "profile-menu": (0, 620, 270, 900),
}
DIALOG_REGIONS = {"thread-rename": (500, 350, 940, 550)}


def acceptance(measured):
    exact_passed = measured["exactPixelRatioRgba"] >= MINIMUM_SIMILARITY
    ssim_passed = measured["ssimRgb"] >= MINIMUM_SIMILARITY
    return {"passed": exact_passed and ssim_passed,
            "exactRgbaPassed": exact_passed, "ssimPassed": ssim_passed}


def scene_regions(scene):
    yield "sidebar", scene["sidebar"]
    yield from scene["sidebarParts"].items()
    for key in ("overlay", "dialog"):
        if key in scene:
            yield key, scene[key]


def compare_region(reference, actual, region, output, metrics):
    output.mkdir(parents=True, exist_ok=True)
    reference_crop, actual_crop = reference.crop(region), actual.crop(region)
    left, right = np.asarray(reference_crop), np.asarray(actual_crop)
    difference = np.abs(left.astype(np.int16) - right.astype(np.int16)).astype(np.uint8)
    reference_crop.save(output / "reference.png")
    actual_crop.save(output / "actual.png")
    Image.fromarray(difference[:, :, :3], "RGB").save(output / "absolute-difference.png")
    Image.fromarray(np.any(difference != 0, axis=2).astype(np.uint8) * 255, "L").save(output / "changed-pixels.png")
    measured = metrics(left, right)
    result = {"region": list(region), "width": region[2] - region[0], "height": region[3] - region[1],
              "comparison": "Identical fixed rectangle in both original PNGs; no resizing, translation, masks or excluded pixels",
              "metrics": measured, "acceptance": acceptance(measured)}
    (output / "metrics.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, default=Path("artifacts/sidebar-reference"))
    parser.add_argument("--actual", type=Path, default=Path("artifacts/sidebar-actual"))
    parser.add_argument("--strict", action="store_true")
    args = parser.parse_args()
    reference, actual = args.reference.resolve(), args.actual.resolve()
    native_manifest = json.loads((reference / "manifest.json").read_text())
    electron_manifest = json.loads((actual / "manifest.json").read_text())
    expected = [scene["name"] for scene in native_manifest["scenes"]]
    if not expected or len(expected) != len(set(expected)):
        raise ValueError("Reference manifest must contain unique, nonempty scenes")
    actual_scenes = {scene["name"]: scene for scene in electron_manifest["scenes"]}
    metric_function = runpy.run_path(str(Path(__file__).with_name("visual-compare.py")))["metrics"]
    scenes, missing = [], []
    for name in expected:
        if name not in actual_scenes:
            missing.append(name)
            continue
        native_meta = json.loads((reference / f"{name}.png.render.json").read_text())
        electron_meta = json.loads((actual / f"{name}.png.render.json").read_text())
        for field, value in (("viewportWidth", 1440), ("viewportHeight", 900), ("dpr", 1)):
            if native_meta[field] != value or electron_meta[field] != value:
                raise ValueError(f"{name}: invalid {field}")
        native_image = Image.open(reference / f"{name}.png").convert("RGBA")
        electron_image = Image.open(actual / f"{name}.png").convert("RGBA")
        if native_image.size != (1440, 900) or electron_image.size != (1440, 900):
            raise ValueError(f"{name}: invalid original PNG size")
        scene_output = actual / "comparison" / name
        sidebar = compare_region(native_image, electron_image, SIDEBAR_REGION, scene_output / "sidebar", metric_function)
        scene = {"name": name, "reference": str(reference / f"{name}.png"), "actual": str(actual / f"{name}.png"),
                 "sidebar": sidebar,
                 "sidebarParts": {part: compare_region(native_image, electron_image, region, scene_output / part, metric_function)
                                  for part, region in SIDEBAR_PARTS.items()},
                 "stateDifferences": actual_scenes[name].get("stateDifferences", [])}
        base = name.rsplit("-", 1)[0]
        if base in OVERLAY_REGIONS:
            scene["overlay"] = compare_region(native_image, electron_image, OVERLAY_REGIONS[base], scene_output / "overlay", metric_function)
        if base in DIALOG_REGIONS:
            scene["dialog"] = compare_region(native_image, electron_image, DIALOG_REGIONS[base], scene_output / "dialog", metric_function)
        # The complete source images stay untouched. This full-frame difference
        # helps locate unrelated content without including it in sidebar scores.
        full_difference = np.abs(np.asarray(native_image).astype(np.int16) - np.asarray(electron_image).astype(np.int16)).astype(np.uint8)
        Image.fromarray(full_difference[:, :, :3], "RGB").save(scene_output / "full-absolute-difference.png")
        scene["failedRegions"] = [key for key, result in scene_regions(scene) if not result["acceptance"]["passed"]]
        scene["pixelsPassed"] = not scene["failedRegions"]
        scene["passed"] = scene["pixelsPassed"] and not scene["stateDifferences"]
        scenes.append(scene)
    identical = sum(all(result["metrics"]["exactPixelRatioRgba"] == 1 for _, result in scene_regions(scene))
                    and not scene["stateDifferences"]
                    for scene in scenes)
    passed_scenes = sum(scene["passed"] for scene in scenes)
    ssim_passing_scenes = sum(all(result["acceptance"]["ssimPassed"] for _, result in scene_regions(scene))
                              and not scene["stateDifferences"] for scene in scenes)
    exact_passing_scenes = sum(all(result["acceptance"]["exactRgbaPassed"] for _, result in scene_regions(scene))
                               and not scene["stateDifferences"] for scene in scenes)
    passed = not missing and passed_scenes == len(expected) and electron_manifest.get("completedAt") is not None
    sidebar_ssim = [scene["sidebar"]["metrics"]["ssimRgb"] for scene in scenes]
    report = {"createdAt": datetime.now(timezone.utc).isoformat(), "passed": passed,
              "criterion": "Every complete sidebar, header, content, footer and applicable overlay/dialog region has exact RGBA pixel ratio >= 0.99 AND RGB SSIM >= 0.99; no state differences; completed original 1440x900 DPR1 capture",
              "thresholds": {"exactPixelRatioRgba": MINIMUM_SIMILARITY, "ssimRgb": MINIMUM_SIMILARITY},
              "sidebarRegion": list(SIDEBAR_REGION), "sidebarParts": SIDEBAR_PARTS, "overlayRegions": OVERLAY_REGIONS,
              "dialogRegions": DIALOG_REGIONS,
              "expectedScenes": len(expected), "passedScenes": passed_scenes, "identicalScenes": identical, "missingScenes": missing,
              "ssimPassingScenes": ssim_passing_scenes, "exactRgbaPassingScenes": exact_passing_scenes,
              "minimumRegionSsim": min(result["metrics"]["ssimRgb"] for scene in scenes for _, result in scene_regions(scene)) if scenes else None,
              "minimumRegionExactRgba": min(result["metrics"]["exactPixelRatioRgba"] for scene in scenes for _, result in scene_regions(scene)) if scenes else None,
              "fixtureSynchronization": electron_manifest.get("fixtureSynchronization"),
              "minimumSidebarSsim": min(sidebar_ssim) if sidebar_ssim else None,
              "meanSidebarSsim": sum(sidebar_ssim) / len(sidebar_ssim) if sidebar_ssim else None,
              "scenes": scenes}
    (actual / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    lines = [f"99% 像素验收：{'通过' if passed else '未通过'}，{passed_scenes}/{len(expected)} 个场景通过；{identical} 个场景的目标 RGBA 像素完全一致且状态相同。", "",
             f"单独看指标：{ssim_passing_scenes}/{len(expected)} 个场景的所有目标区域 SSIM ≥0.99；{exact_passing_scenes}/{len(expected)} 个场景的所有目标区域 RGBA 完全一致率 ≥99%。", "",
             "原图均为 1440×900、DPR 1。完整侧栏固定为 x=[0,240)、y=[0,900)，并独立检查顶部 y=[0,223)、项目/最近 y=[223,854)、底部 y=[854,900)。菜单、悬停卡和对话框另检查固定扩展矩形。所有区域比较原图相同坐标；没有缩放、平移、遮罩或排除差异像素。", "",
             "每个区域必须同时达到 RGBA 像素完全一致率 ≥99% 和 RGB SSIM ≥0.99。前者要求该比例的像素四个通道全部相同；后者衡量局部结构相似度。两项分别判定，任一区域不通过即该场景不通过，不使用平均值替代。状态差异单独列出并阻止严格通过。", "",
             "| 场景 | 区域 | RGBA 一致率 | RGB SSIM | RGB MAE | RGBA ≥99% | SSIM ≥0.99 |",
             "| --- | --- | ---: | ---: | ---: | --- | --- |"]
    if electron_manifest.get("fixtureSynchronization"):
        lines[8:8] = ["会话与问答经真实 API 和本地模型创建。仅将隔离临时数据库的会话时间设为参考数据，并将页面 Date 时钟固定到各原版截图时刻，以比较相同的相对时间。按时间排序的菜单、搜索和活动场景对相同秒数加不到 10ms 的顺序偏移，保留原版导出的并列顺序；截图像素保持原样。", ""]
    for scene in scenes:
        for region, result in scene_regions(scene):
            metric, verdict = result["metrics"], result["acceptance"]
            lines.append(f"| {scene['name']} | {region} | {metric['exactPixelRatioRgba']:.4%} | {metric['ssimRgb']:.6f} | {metric['maeRgb']:.6f} | "
                         f"{'通过' if verdict['exactRgbaPassed'] else '未通过'} | {'通过' if verdict['ssimPassed'] else '未通过'} |")
    if missing:
        lines += ["", "缺少场景：" + "、".join(missing)]
    for scene in scenes:
        if scene["stateDifferences"]:
            lines += ["", f"{scene['name']} 状态差异：" + " ".join(scene["stateDifferences"])]
    lines += ["", "原图与捕获信息位于本目录及 sidebar-reference；comparison/<场景>/<区域> 内保留相同坐标裁剪、绝对差图、全部变化像素图与 metrics.json。完整画面差异保留为 full-absolute-difference.png。"]
    (actual / "report.md").write_text("\n".join(lines) + "\n")
    print(lines[0])
    print(actual / "report.md")
    if args.strict and not passed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
