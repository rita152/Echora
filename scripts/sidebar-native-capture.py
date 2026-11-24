#!/usr/bin/env python3
"""Capture the external Echora sidebar with isolated projects and local model replies."""
from datetime import datetime, timezone
import argparse
import atexit
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time


class LocalResponses(BaseHTTPRequestHandler):
    requests = 0

    def log_message(self, *_):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", "0")))
        LocalResponses.requests += 1
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        message = {"id": "sidebar-message", "type": "message", "role": "assistant",
                   "content": [{"type": "output_text", "text": "Sidebar verification fixture."}]}
        events = [
            ("response.created", {"response": {"id": "sidebar-response"}}),
            ("response.output_item.added", {"item": {**message, "content": []}, "output_index": 0}),
            ("response.output_item.done", {"item": message, "output_index": 0}),
            ("response.completed", {"response": {"id": "sidebar-response", "usage": {
                "input_tokens": 10, "output_tokens": 1, "total_tokens": 11,
                "input_tokens_details": {"cached_tokens": 0},
                "output_tokens_details": {"reasoning_tokens": 0}}}}),
        ]
        for kind, data in events:
            self.wfile.write((f"event: {kind}\ndata: " + json.dumps({"type": kind, **data}) + "\n\n").encode())
            self.wfile.flush()


class AppServer:
    def __init__(self, home, configuration, output):
        self.sequence = 0
        self.messages = queue.Queue()
        self.log = []
        self.stderr = (output / "seed-stderr.log").open("w")
        self.process = subprocess.Popen(
            ["codex", "app-server", "--listen", "stdio://", *configuration],
            env={**os.environ, "CODEX_HOME": str(home)}, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=self.stderr, text=True,
        )
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.process.stdout:
            message = json.loads(line)
            self.log.append({"direction": "response", "message": message})
            self.messages.put(message)

    def call(self, method, params):
        self.sequence += 1
        message = {"id": self.sequence, "method": method, "params": params}
        self.log.append({"direction": "request", "message": message})
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()
        deadline = time.monotonic() + 30
        while True:
            response = self.messages.get(timeout=max(.01, deadline - time.monotonic()))
            if response.get("id") == self.sequence:
                if "error" in response:
                    raise RuntimeError(f"{method}: {response['error']}")
                return response["result"]

    def completed(self, turn_id):
        deadline = time.monotonic() + 30
        while True:
            message = self.messages.get(timeout=max(.01, deadline - time.monotonic()))
            if message.get("method") == "turn/completed" and message["params"]["turn"]["id"] == turn_id:
                if message["params"]["turn"]["status"] != "completed":
                    raise RuntimeError(f"Local fixture turn failed: {message}")
                return

    def close(self):
        self.process.terminate()
        self.process.wait(timeout=10)
        self.stderr.close()


def seed_fixture(output):
    home = output / "codex-home"
    home.mkdir(exist_ok=True)
    fixture_path = output / "fixture.json"
    if fixture_path.exists():
        fixture = json.loads(fixture_path.read_text())
        recorded = json.loads((output / "seed-rpc.json").read_text())
        listed = next(entry["message"]["result"]["data"] for entry in reversed(recorded)
                      if entry["direction"] == "response" and "readStates" in entry["message"].get("result", {}))
        times = {thread["id"]: thread for thread in listed}
        for thread in fixture["threads"]:
            thread.update({key: times[thread["id"]][key] for key in ("createdAt", "updatedAt", "recencyAt")})
        fixture_path.write_text(json.dumps(fixture, ensure_ascii=False, indent=2) + "\n")
        return fixture
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), LocalResponses)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    configuration = ["-c", 'model_provider="sidebarfake"', "-c", 'model="fake-model"', "-c",
                     'model_providers.sidebarfake={name="Sidebar local fixture",base_url="http://127.0.0.1:'
                     + str(httpd.server_port) + '/v1",wire_api="responses",request_max_retries=0,stream_max_retries=0}']
    server = AppServer(home, configuration, output)
    projects, threads = [], []
    try:
        server.call("initialize", {"clientInfo": {"name": "sidebar_fixture", "version": "1"},
                                   "capabilities": {"experimentalApi": True}})
        for name in ("Echora", "Playground"):
            cwd = output / name
            cwd.mkdir(exist_ok=True)
            project = server.call("project/create", {"name": name, "roots": [{"path": str(cwd)}],
                                                     "idempotencyKey": f"sidebar-{name.lower()}"})["project"]
            projects.append(project)
        titles = ["检查类型与错误处理", "补充会话操作验收", "对齐菜单和悬停反馈", "验证浅色与深色主题", "整理项目列表", "优化左侧边栏交互", "Playground 示例", "讨论下一步计划", "最近的独立对话"]
        for index, title in enumerate(titles):
            project = projects[0] if index < 6 else projects[1] if index == 6 else None
            cwd = project["roots"][0]["path"] if project else str(output / "scratch")
            Path(cwd).mkdir(exist_ok=True)
            start = {"cwd": cwd, "ephemeral": False, "historyMode": "paginated"}
            if project:
                start["projectId"] = project["id"]
            thread = server.call("thread/start", start)["thread"]
            turn = server.call("turn/start", {"threadId": thread["id"],
                                              "input": [{"type": "text", "text": title, "text_elements": []}]})["turn"]
            server.completed(turn["id"])
            server.call("thread/name/set", {"threadId": thread["id"], "name": title})
            threads.append({"id": thread["id"], "title": title, "cwd": cwd,
                            "projectId": project["id"] if project else None})
        ordered = server.call("thread/list", {"limit": 100, "sortKey": "updated_at", "sortDirection": "desc"})["data"]
        by_id = {thread["id"]: thread for thread in ordered}
        for thread in threads:
            thread.update({key: by_id[thread["id"]][key] for key in ("createdAt", "updatedAt", "recencyAt")})
        fixture = {"projects": projects, "threads": threads, "orderedThreadIds": [row["id"] for row in ordered],
                   "localModelRequests": LocalResponses.requests}
        fixture_path.write_text(json.dumps(fixture, ensure_ascii=False, indent=2) + "\n")
        return fixture
    finally:
        server.close()
        (output / "seed-rpc.json").write_text(json.dumps(server.log, ensure_ascii=False, indent=2) + "\n")
        httpd.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path("/Volumes/ExternalSSD/Echora"))
    parser.add_argument("--output", type=Path, default=Path("artifacts/sidebar-reference"))
    parser.add_argument("--provenance", type=Path, default=Path("artifacts/visual-reference/manifest.json"))
    parser.add_argument("--themes", nargs="+", choices=("light", "dark"), default=["light", "dark"])
    parser.add_argument("--scenes", nargs="+", default=["empty", "populated", "projects-collapsed", "recent-collapsed", "project-collapsed", "options-menu", "project-menu", "project-hover", "thread-hover", "recent-options-menu", "sort-menu", "organize-menu", "show-more", "combined", "projects-hidden", "selected", "project-create", "project-edit", "project-marker-icons", "project-marker-emoji", "project-device", "thread-rename", "search-empty", "search-actions", "activity", "activity-options", "profile-menu", "sidebar-collapsed", "activity-bell-tooltip", "nav-tasks", "nav-plugins", "nav-pull-requests"])
    args = parser.parse_args()
    source, output = args.source.resolve(), args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    provenance = json.loads(args.provenance.read_text())
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()
    source_diff = hashlib.sha256(subprocess.check_output(["git", "diff", "--binary", "HEAD"], cwd=source)).hexdigest()
    bundle = Path(subprocess.check_output(
        [str(source / "scripts/gpui_capture_name.sh")], env=os.environ, text=True
    ).strip())
    binary = bundle / "Contents/MacOS/gpui-chat-clone"
    binary_hash = hashlib.sha256(binary.read_bytes()).hexdigest()
    if (head, source_diff, binary_hash) != (provenance["gitHead"], provenance["sourceDiffSha256"], provenance["binarySha256"]):
        raise RuntimeError("The capture bundle no longer matches the recorded current-source build; rebuild the reference first")
    temporary = Path(tempfile.mkdtemp(prefix="echora-sidebar-reference-"))
    atexit.register(shutil.rmtree, temporary, ignore_errors=True)
    local_bundle = temporary / bundle.name
    subprocess.run(["/usr/bin/ditto", str(bundle), str(local_bundle)], check=True)
    binary = local_bundle / "Contents/MacOS/gpui-chat-clone"
    fixture = seed_fixture(output)
    empty_home = output / "empty-codex-home"
    empty_home.mkdir(exist_ok=True)
    first_project = fixture["projects"][0]
    selected_thread = next(thread for thread in fixture["threads"] if thread["title"] == "优化左侧边栏交互")
    flags = {"options-menu": ["--projects-menu-open"], "selected": [f"--resume-thread={selected_thread['id']}"],
             "project-hover": ["--project-hover-card=Echora"], "thread-hover": ["--thread-hover-card=优化左侧边栏交互"],
             "search-empty": ["--chat-search-state=selected", "--chat-search-index=0"],
             "search-actions": ["--chat-search-state=selected", "--chat-search-query=New chat"],
             "activity": ["--activity-open"], "activity-options": ["--activity-options-open"],
             "profile-menu": ["--profile-menu-open"], "sidebar-collapsed": ["--sidebar-collapsed"]}
    flags["activity-bell-tooltip"] = ["--activity-open", "--activity-tooltip=bell"]
    flags["nav-pull-requests"] = ["--pull-requests"]
    interactive = {
        "nav-tasks": [{"click": "Automations", "role": "AXButton"}],
        "nav-plugins": [{"click": "插件", "role": "AXButton"}],
        "project-menu": [{"click": "Echora的项目操作", "role": "AXButton"}],
        "recent-options-menu": [{"click": "聊天侧边栏选项", "role": "AXButton"}],
        "sort-menu": [{"click": "项目侧边栏选项", "role": "AXButton"}, {"click": "聊天排序方式"}],
        "organize-menu": [{"click": "项目侧边栏选项", "role": "AXButton"}, {"click": "整理侧边栏"}],
        # This native div has no accessibility node; its measured row is fixed
        # by the shared fixture and viewport, and the driver clicks that row.
        "show-more": [{"clickPoint": "60,456"}],
        "project-create": [{"click": "添加新项目", "role": "AXButton"}],
        "project-edit": [{"click": "Echora的项目操作", "role": "AXButton"}, {"click": "编辑", "role": "AXMenuItem"}],
        "project-marker-icons": [{"click": "Echora的项目操作", "role": "AXButton"}, {"click": "编辑", "role": "AXMenuItem"},
                                 {"waitFor": "编辑项目", "role": "AXWindow"}, {"click": "更改项目标记", "role": "AXButton"}],
        "project-marker-emoji": [{"click": "Echora的项目操作", "role": "AXButton"}, {"click": "编辑", "role": "AXMenuItem"},
                                 {"waitFor": "编辑项目", "role": "AXWindow"}, {"click": "更改项目标记", "role": "AXButton"}, {"click": "表情符号", "role": "AXButton"}],
        "project-device": [{"click": "添加新项目", "role": "AXButton"}, {"click": "项目所在设备", "role": "AXButton"}],
        "thread-rename": [{"doubleClickPoint": "60,300"}],
    }
    driver = temporary / "native-drive"
    if any(scene in interactive for scene in args.scenes):
        driver_source = temporary / "sidebar-native-drive.swift"
        swift = Path(__file__).with_name("visual-native-drive.swift").read_text()
        point_action = '''
    if let raw = action["clickPoint"] ?? action["doubleClickPoint"] {
        let coordinates = raw.split(separator: ",").map { Double($0)! }
        let window = (value(root, kAXWindowsAttribute) as! [AXUIElement])[0]
        let bounds = frame(window)
        let point = CGPoint(x: bounds.minX + coordinates[0], y: bounds.minY + coordinates[1])
        application.activate(options: [.activateAllWindows])
        let clicks: [Int64] = action["doubleClickPoint"] == nil ? [1] : [1, 2]
        for clickCount in clicks {
            for kind in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
                let event = CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point,
                                    mouseButton: .left)!
                event.setIntegerValueField(.mouseEventClickState, value: clickCount)
                event.post(tap: .cghidEventTap)
                Thread.sleep(forTimeInterval: 0.08)
            }
        }
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
                mouseCursorPosition: CGPoint(x: bounds.maxX - 4, y: bounds.minY + 300),
                mouseButton: .left)!.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.5)
    }
'''
        driver_source.write_text(swift.replace("for action in plan {", "for action in plan {\n" + point_action)
                                 .replace("Thread.sleep(forTimeInterval: 0.5)", "Thread.sleep(forTimeInterval: 0.8)"))
        subprocess.run(["/usr/bin/xcrun", "swiftc", str(driver_source),
                        "-o", str(driver)], check=True)
    manifest = {"capturedAt": datetime.now(timezone.utc).isoformat(), "source": str(source), "gitHead": head,
                "sourceDiffSha256": source_diff, "binarySha256": binary_hash, "fixture": str(output / "fixture.json"),
                "viewport": {"width": 1440, "height": 900, "dpr": 1}, "comparisonRegion": [0, 0, 340, 900], "scenes": []}
    manifest_path = output / "manifest.json"
    if manifest_path.exists():
        previous = json.loads(manifest_path.read_text())
        if (previous["gitHead"], previous["sourceDiffSha256"], previous["binarySha256"]) == (head, source_diff, binary_hash):
            manifest["scenes"] = previous["scenes"]
            for scene in manifest["scenes"]:
                if "capturedAt" not in scene:
                    scene["capturedAt"] = datetime.fromtimestamp((output / f"{scene['name']}.png").stat().st_mtime, timezone.utc).isoformat()
                    scene["captureTimeSource"] = "Original PNG filesystem modification time"
    for theme in args.themes:
        for scene in args.scenes:
            name = f"{scene}-{theme}"
            prefs = {"version": 1, "summary_panel_unpinned": True}
            if scene == "projects-collapsed": prefs["projects_collapsed"] = True
            if scene == "recent-collapsed": prefs["recent_collapsed"] = True
            if scene == "project-collapsed": prefs["collapsed_project_ids"] = [first_project["id"]]
            if scene == "combined": prefs["sidebar"] = {"combined": True}
            if scene == "projects-hidden": prefs["sidebar"] = {"projects_hidden": True}
            preferences = output / f"{name}-preferences.json"
            preferences.write_text(json.dumps(prefs) + "\n")
            command = [str(binary), "--language=zh-CN", "--window-width=1440", "--window-height=900", "--permission-mode=full",
                       "--screenshot-delay-ms=1600", "--screenshot-frames=30", f"--theme={theme}",
                       *flags.get(scene, []), f"--screenshot={output / (name + '.png')}"]
            environment = {**os.environ, "CODEX_HOME": str(empty_home if scene == "empty" else output / "codex-home"),
                           "GPUI_UI_PREFERENCES_PATH": str(preferences), "GPUI_BROWSER_DATA_DIR": str(output / "browser-data")}
            with (output / f"{name}.log").open("w") as log:
                if scene in interactive:
                    plan = temporary / f"{name}-plan.json"
                    plan.write_text(json.dumps([{"waitFor": "Echora的项目操作", "role": "AXButton"},
                                                *interactive[scene], {"capture": name}], ensure_ascii=False))
                    environment["GPUI_CAPTURE_OUTPUT"] = str(temporary / "interactive.png")
                    command = command[:5] + [f"--theme={theme}"]
                    process = subprocess.Popen(command, cwd=temporary,
                                               env=environment, stdout=log, stderr=subprocess.STDOUT)
                    try:
                        subprocess.run([str(driver), f"--pid={process.pid}", f"--executable={binary}",
                                        f"--capture={temporary / 'interactive.png'}", f"--output={output}",
                                        f"--plan={plan}"], stdout=log, stderr=subprocess.STDOUT, check=True, timeout=90)
                    finally:
                        process.terminate()
                        process.wait(timeout=15)
                else:
                    subprocess.run(command, cwd=temporary, env=environment, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=90)
            metadata = json.loads((output / f"{name}.png.render.json").read_text())
            if (metadata["viewportWidth"], metadata["viewportHeight"], metadata["dpr"]) != (1440, 900, 1):
                raise RuntimeError(f"Unexpected viewport: {metadata}")
            manifest["scenes"] = [item for item in manifest["scenes"] if item["name"] != name]
            manifest["scenes"].append({"name": name, "capturedAt": datetime.now(timezone.utc).isoformat(),
                                       "command": command, "nativePlan": interactive.get(scene), "metadata": metadata})
            manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
            print(name, flush=True)


if __name__ == "__main__":
    main()
