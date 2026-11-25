#!/usr/bin/env python3
"""Compare the right panel's original pixels in fixed native coordinates."""
import argparse
import importlib.util
import json
from pathlib import Path

import numpy as np
from PIL import Image

spec = importlib.util.spec_from_file_location('visual_compare', Path(__file__).with_name('visual-compare.py'))
comparison = importlib.util.module_from_spec(spec)
spec.loader.exec_module(comparison)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reference', type=Path, default=Path('artifacts/panel-reference'))
    parser.add_argument('--actual', type=Path, default=Path('artifacts/panel-actual'))
    parser.add_argument('--strict', action='store_true')
    args = parser.parse_args()
    rows = []
    failures = []
    cdp_report_path = args.actual / 'cdp-report.json'
    try:
        cdp_report = json.loads(cdp_report_path.read_text())
    except FileNotFoundError:
        failures.append('missing cdp-report.json (run npm run panel:cdp first)')
    else:
        if cdp_report.get('outcome') != 'passed':
            failures.append(f"Electron CDP run did not pass: {cdp_report.get('outcome')}")
        elif not cdp_report.get('completedAt'):
            failures.append('Electron CDP run did not complete')
    manifest = json.loads((args.reference / 'manifest.json').read_text())
    scenes = manifest['scenes']
    expected = {
        f'{scene}-{theme}'
        for theme in ('light', 'dark')
        for scene in ('launcher', 'files', 'file', 'terminal', 'side', 'fullscreen', 'changes', 'file-menu')
    }
    captured = {scene['name'] for scene in scenes}
    for name in sorted(expected - captured):
        failures.append(f'{name}: missing native reference capture')
    for recorded in manifest.get('failures', []):
        failures.append(f"{recorded['scene']}: native capture failed: {recorded['error']}")
    for scene in scenes:
        name = scene['name']
        reference_path = args.reference / f'{name}.png'
        actual_path = args.actual / f'{name}.png'
        if not actual_path.exists():
            failures.append(f'{name}: missing Electron capture')
            continue
        left = Image.open(reference_path).convert('RGBA')
        right = Image.open(actual_path).convert('RGBA')
        if left.size != (1440, 900) or right.size != left.size:
            raise ValueError(f'Unexpected dimensions for {name}: {left.size}, {right.size}')
        for path in [reference_path, actual_path]:
            metadata = json.loads(Path(str(path) + '.render.json').read_text())
            if [metadata['viewportWidth'], metadata['viewportHeight'], metadata['dpr']] != [1440, 900, 1]:
                raise ValueError(f'Unexpected viewport or DPR: {path}')
        regions = {'panel': (880, 0, 1440, 900), 'tabs': (880, 6, 1432, 40), 'content': (880, 40, 1432, 892)}
        if name.startswith('fullscreen-'):
            regions = {'panel': (240, 0, 1440, 900), 'tabs': (249, 6, 1432, 40), 'content': (249, 40, 1432, 892)}
        for region, box in regions.items():
            a, b = np.asarray(left.crop(box)), np.asarray(right.crop(box))
            metrics = comparison.metrics(a, b)
            passed = metrics['exactPixelRatioRgba'] >= .99 and metrics['ssimRgb'] >= .99
            rows.append({'scene': name, 'region': region, 'box': box, 'passed': passed, 'metrics': metrics})
            output = args.actual / 'comparison' / name / region
            output.mkdir(parents=True, exist_ok=True)
            delta = np.abs(a.astype(np.int16) - b.astype(np.int16)).astype(np.uint8)
            Image.fromarray(delta[:, :, :3]).save(output / 'difference.png')
            (output / 'metrics.json').write_text(json.dumps(rows[-1], indent=2) + '\n')
            if not passed:
                failures.append(f'{name}/{region}: RGBA {metrics["exactPixelRatioRgba"]:.4%}, SSIM {metrics["ssimRgb"]:.6f}')
    result = {'threshold': {'exactPixelRatioRgba': .99, 'ssimRgb': .99},
              'method': 'Fixed panel and component regions; original RGBA; no resizing, translation, masking or excluded pixels.',
              'passed': not failures, 'rows': rows, 'failures': failures}
    args.actual.mkdir(parents=True, exist_ok=True)
    (args.actual / 'pixel-report.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    lines = ['# 右侧功能区像素验收', '', '固定 1440×900、DPR 1，原始 RGBA。完整右侧、标签栏和内容分别计算；不缩放、不平移、不遮罩。', '',
             '| 场景 | 区域 | RGBA 完全一致率 | RGB SSIM | ≥99% |', '|---|---|---:|---:|---|']
    lines += [f'| {row["scene"]} | {row["region"]} | {row["metrics"]["exactPixelRatioRgba"]:.4%} | {row["metrics"]["ssimRgb"]:.6f} | {"通过" if row["passed"] else "未通过"} |' for row in rows]
    lines += ['', '结果：' + ('通过。' if result['passed'] else '未通过。'), '', *failures]
    (args.actual / 'pixel-report.md').write_text('\n'.join(lines) + '\n')
    print('\n'.join(lines))
    if args.strict and failures:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
