#!/usr/bin/env python3
"""Build the current native reference and capture original PNGs without user data."""
import argparse
import atexit
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path("/Volumes/ExternalSSD/Echora"))
    parser.add_argument("--output", type=Path, default=Path("artifacts/visual-reference"))
    parser.add_argument("--bundle", type=Path, help="Use an explicitly supplied current-source screenshot bundle")
    parser.add_argument("--runtime-shaders", action="store_true", help="Use the native project's runtime_shaders feature when offline Metal tools are absent")
    args = parser.parse_args()
    source, output = args.source.resolve(), args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    temporary = Path(tempfile.mkdtemp(prefix="echora-native-reference-"))
    atexit.register(shutil.rmtree, temporary, ignore_errors=True)
    environment = os.environ.copy()
    environment["GPUI_CAPTURE_BASE_NAME"] = "Echora Electron Reference"
    if args.bundle:
        bundle = args.bundle.resolve()
    else:
        if args.runtime_shaders:
            wrapper = temporary / "build-tools"
            wrapper.mkdir()
            cargo = wrapper / "cargo"
            cargo.write_text('#!/bin/sh\nexec "' + shutil.which("cargo") + '" "$@" --workspace --features gpui_apple/runtime_shaders\n')
            cargo.chmod(0o755)
            environment["PATH"] = str(wrapper) + os.pathsep + environment["PATH"]
        with (output / "native-build.log").open("w") as log:
            subprocess.run([str(source / "scripts/package_gpui_capture.sh")], cwd=source, env=environment,
                           stdout=log, stderr=subprocess.STDOUT, check=True)
        bundle = Path(subprocess.check_output([str(source / "scripts/gpui_capture_name.sh")], env=environment, text=True).strip())
    source_binary = bundle / "Contents/MacOS/gpui-chat-clone"
    internal_bundle = temporary / bundle.name
    subprocess.run(["/usr/bin/ditto", str(bundle), str(internal_bundle)], check=True)
    binary = internal_bundle / "Contents/MacOS/gpui-chat-clone"
    diagnostics = subprocess.check_output([str(binary), "--print-diagnostics"], text=True)
    (output / "diagnostics.txt").write_text(diagnostics)
    if "screenshot feature: true" not in diagnostics or "(bundle Contents/Resources/assets)" not in diagnostics:
        raise RuntimeError("Native screenshot bundle does not resolve its packaged assets")
    (output / "codex-home").mkdir(exist_ok=True)
    fixture = output / "project"
    fixture.mkdir(exist_ok=True)
    (fixture / "README.md").write_text("# Echora\n\n本地 agent 工作台。\n")
    (fixture / "src").mkdir(exist_ok=True)
    (fixture / "src/main.ts").write_text("export const greeting = 'Hello, Echora';\n")
    environment.update(CODEX_HOME=str(output / "codex-home"), GPUI_BROWSER_DATA_DIR=str(output / "browser-data"))
    common = ["--language=zh-CN", "--window-width=1440", "--window-height=900", "--permission-mode=full",
              "--screenshot-delay-ms=800", "--screenshot-frames=8"]
    scenes = {
        "home": [],
        "conversation": ["--tool-group-state=completed", "--tool-group-expanded"],
        "files": [f"--file-panel-root={fixture}", "--right-panel-width=560"],
        "settings-general": ["--settings-page=general-settings"],
        "settings-appearance": ["--settings-page=appearance"],
        "settings-mcp": ["--settings-page=plugins-settings", "--plugins-segment=mcp"],
    }
    manifest = {"capturedAt": datetime.now(timezone.utc).isoformat(), "source": str(source),
                "gitHead": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip(),
                "sourceDiffSha256": hashlib.sha256(subprocess.check_output(["git", "diff", "--binary", "HEAD"], cwd=source)).hexdigest(),
                "binary": str(source_binary), "binarySha256": hashlib.sha256(source_binary.read_bytes()).hexdigest(),
                "runtimeShaders": args.runtime_shaders, "fixtures": str(fixture), "scenes": []}
    for theme in ("light", "dark"):
        preferences = output / f"preferences-{theme}.json"
        preferences.write_text(json.dumps({"version": 1, "summary_panel_unpinned": True}))
        environment["GPUI_UI_PREFERENCES_PATH"] = str(preferences)
        for scene, flags in scenes.items():
            name = f"{scene}-{theme}"
            png = output / (name + ".png")
            command = [str(binary), *common, f"--theme={theme}", *flags, f"--screenshot={png}"]
            with (output / (name + ".log")).open("w") as log:
                subprocess.run(command, cwd=temporary, env=environment, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=90)
            metadata = json.loads(Path(str(png) + ".render.json").read_text())
            if metadata["viewportWidth"] != 1440 or metadata["viewportHeight"] != 900 or metadata["dpr"] != 1:
                raise RuntimeError(f"Unexpected native viewport or DPR for {name}: {metadata}")
            manifest["scenes"].append({"name": name, "theme": theme, "command": command, "metadata": metadata})
            (output / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
            print(name, flush=True)
        driver = temporary / "native-drive"
        if not driver.exists():
            subprocess.run(["/usr/bin/xcrun", "swiftc", str(Path(__file__).with_name("visual-native-drive.swift")), "-o", str(driver)], check=True)
        capture = temporary / "interactive-frame.png"
        environment["GPUI_CAPTURE_OUTPUT"] = str(capture)
        plan = temporary / "plan.json"
        plan.write_text(json.dumps([
            {"click": "Automations", "role": "AXButton"}, {"capture": f"tasks-{theme}"},
            {"click": "插件", "role": "AXButton"}, {"capture": f"custom-plugins-{theme}"},
            {"click": "技能"}, {"capture": f"custom-skills-{theme}"},
        ], ensure_ascii=False))
        with (output / f"interactive-{theme}.log").open("w") as log:
            process = subprocess.Popen([str(binary), *common[:4], f"--theme={theme}"], cwd=temporary, env=environment, stdout=log, stderr=subprocess.STDOUT)
            try:
                subprocess.run([str(driver), f"--pid={process.pid}", f"--executable={binary}", f"--capture={capture}",
                                f"--output={output}", f"--plan={plan}"], stdout=log, stderr=subprocess.STDOUT, check=True, timeout=90)
            finally:
                process.terminate()
                process.wait(timeout=15)
        for scene in ("tasks", "custom-plugins", "custom-skills"):
            name = f"{scene}-{theme}"
            metadata = json.loads((output / (name + ".png.render.json")).read_text())
            manifest["scenes"].append({"name": name, "theme": theme, "nativePlan": json.loads(plan.read_text()), "metadata": metadata})
            (output / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    print(output / "manifest.json")


if __name__ == "__main__":
    main()
