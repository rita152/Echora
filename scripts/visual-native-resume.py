#!/usr/bin/env python3
"""Capture a saved native thread after permission loading and expanding its work."""
import argparse
import atexit
import json
import os
from pathlib import Path
import subprocess
import shutil
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path, required=True, help="Manifest produced by visual-native-session.py")
    parser.add_argument("--output", type=Path, default=Path("artifacts/visual-native-stable"))
    args = parser.parse_args()
    source, output = args.session.resolve(), args.output.resolve()
    saved = json.loads(source.read_text())
    if not (source.parent / "codex-home").is_dir():
        raise FileNotFoundError("Generate the session with visual-native-session.py --keep-runtime before a follow-up resume capture")
    output.mkdir(parents=True, exist_ok=True)
    temporary = Path(tempfile.mkdtemp(prefix="echora-native-resume-"))
    atexit.register(shutil.rmtree, temporary, ignore_errors=True)
    driver = temporary / "native-drive"
    subprocess.run(["/usr/bin/xcrun", "swiftc", str(Path(__file__).with_name("visual-native-drive.swift")), "-o", str(driver)], check=True)
    completed = next(json.loads(line) for line in (source.parent / "app-server.jsonl").read_text().splitlines()
                     if json.loads(line).get("method") == "turn/completed")
    seconds = completed["params"]["turn"]["durationMs"] // 1000
    if seconds >= 60:
        raise ValueError("The local fixture unexpectedly took a minute; inspect its tool results before capturing")
    label = f"用时 {seconds}秒，展开工作过程"
    manifest = {"sourceManifest": str(source), "binarySha256": saved["binarySha256"], "threadId": saved["threadId"],
                "stateDifferences": ["独立真实持久线程证据，不替换主 16 张静态 fixture 基线。", 
                    "Codex 将正文和工具归入工作过程；Pi 按连续工具分组，保留真实模型和账户名称。"], "scenes": []}
    for theme in ("light", "dark"):
        name = f"conversation-expanded-{theme}"
        capture = temporary / "capture.png"
        preferences = output / f"preferences-{theme}.json"
        preferences.write_text(json.dumps({"version": 1, "summary_panel_unpinned": True}))
        environment = {**os.environ, "CODEX_HOME": str(source.parent / "codex-home"),
                       "GPUI_UI_PREFERENCES_PATH": str(preferences), "GPUI_BROWSER_DATA_DIR": str(output / "browser-data"),
                       "GPUI_CAPTURE_OUTPUT": str(capture)}
        plan = [{"waitFor": label, "role": "AXButton"}, {"waitFor": "更改权限", "role": "AXButton"},
                {"waitMilliseconds": "2000"},
                {"click": label, "role": "AXButton"}, {"capture": name}]
        plan_path = temporary / "plan.json"
        plan_path.write_text(json.dumps(plan, ensure_ascii=False))
        command = [saved["binary"], f"--theme={theme}", "--language=zh-CN", "--window-width=1440", "--window-height=900",
                   "--permission-mode=full", f"--resume-thread={saved['threadId']}"]
        with (output / f"{name}.log").open("w") as log:
            process = subprocess.Popen(command, cwd=temporary, env=environment, stdout=log, stderr=subprocess.STDOUT)
            try:
                subprocess.run([str(driver), f"--pid={process.pid}", f"--executable={saved['binary']}",
                                f"--capture={capture}", f"--output={output}", f"--plan={plan_path}"],
                               stdout=log, stderr=subprocess.STDOUT, check=True, timeout=40)
            finally:
                process.terminate()
                process.wait(timeout=15)
        metadata = json.loads((output / f"{name}.png.render.json").read_text())
        if (metadata["viewportWidth"], metadata["viewportHeight"], metadata["dpr"]) != (1440, 900, 1):
            raise ValueError(f"Unexpected native resume viewport: {metadata}")
        manifest["scenes"].append({"name": name, "command": command, "nativePlan": plan, "metadata": metadata})
        (output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
        print(name, flush=True)


if __name__ == "__main__":
    main()
