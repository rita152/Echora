#!/usr/bin/env python3
"""Create an isolated saved Codex conversation and capture the native resume path."""
import argparse
import hashlib
import http.server
import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import threading
import time

PROMPT = "深入分析当前项目"
INTRO = "我会从仓库结构、核心运行链路和协议适配层逐项核对。"
ANSWER = "分析完成，关键链路已经核对。"


class ModelFixture(http.server.BaseHTTPRequestHandler):
    requests = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["content-length"])))
        self.requests.append(request)
        index = len(self.requests) - 1
        if index > 2:
            self.send_error(400, "No scripted model reply remains")
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()

        def event(kind, **payload):
            self.wfile.write(("event: " + kind + "\ndata: " + json.dumps({"type": kind, **payload}, ensure_ascii=False) + "\n\n").encode())
            self.wfile.flush()

        def message(text, output_index, phase):
            item = {"type": "message", "role": "assistant", "id": f"message-{index}", "phase": phase, "content": []}
            event("response.output_item.added", output_index=output_index, item=item)
            event("response.content_part.added", output_index=output_index, item_id=item["id"], content_index=0,
                  part={"type": "output_text", "text": "", "annotations": []})
            event("response.output_text.delta", output_index=output_index, item_id=item["id"], content_index=0, delta=text)
            event("response.output_item.done", output_index=output_index,
                  item={**item, "content": [{"type": "output_text", "text": text, "annotations": []}]})

        event("response.created", response={"id": f"response-{index}"})
        if index < 2:
            if index == 0:
                message(INTRO, 0, "commentary")
            command = "cat README.md" if index == 0 else "printf 'Echora workspace inspected\\n'"
            item = {"type": "function_call", "id": f"function-{index}", "call_id": f"call-{index}",
                    "name": "exec_command", "arguments": json.dumps({"cmd": command, "yield_time_ms": 1000})}
            output_index = 1 if index == 0 else 0
            event("response.output_item.added", output_index=output_index, item={**item, "arguments": ""})
            event("response.function_call_arguments.delta", output_index=output_index, item_id=item["id"], delta=item["arguments"])
            event("response.output_item.done", output_index=output_index, item=item)
        else:
            message(ANSWER, 0, "final_answer")
        event("response.completed", response={"id": f"response-{index}", "usage": {"input_tokens": 10, "output_tokens": 10,
              "total_tokens": 20, "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}})


class AppServer:
    def __init__(self, executable, environment, output):
        self.stderr = (output / "app-server.log").open("w")
        self.process = subprocess.Popen([executable, "app-server", "--stdio"], env=environment,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr, text=True, bufsize=1)
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.process.stdout, selectors.EVENT_READ)
        self.messages = []
        self.sequence = 0

    def send(self, value):
        self.process.stdin.write(json.dumps(value) + "\n")
        self.process.stdin.flush()

    def wait(self, predicate, timeout=20):
        deadline = time.monotonic() + timeout
        while True:
            result = next((message for message in self.messages if predicate(message)), None)
            if result is not None:
                return result
            if time.monotonic() >= deadline:
                raise TimeoutError("The isolated Codex app-server did not return the requested result")
            if not self.selector.select(timeout=1):
                continue
            line = self.process.stdout.readline()
            if not line:
                raise RuntimeError("The isolated Codex app-server closed its output")
            self.messages.append(json.loads(line))

    def call(self, method, params):
        self.sequence += 1
        identifier = self.sequence
        self.send({"id": identifier, "method": method, "params": params})
        response = self.wait(lambda message: message.get("id") == identifier)
        if "error" in response:
            raise RuntimeError(f"{method}: {response['error']}")
        return response["result"]

    def close(self):
        self.process.terminate()
        self.process.wait(timeout=5)
        self.selector.close()
        self.stderr.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, default=Path("artifacts/visual-reference"))
    parser.add_argument("--output", type=Path, default=Path("artifacts/visual-native-session"))
    parser.add_argument("--keep-runtime", action="store_true", help="Keep the isolated Codex home for a follow-up native resume capture")
    args = parser.parse_args()
    reference, output = args.reference.resolve(), args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    home = output / "codex-home"
    if home.exists():
        raise FileExistsError(f"Use a fresh output directory; isolated session home already exists: {home}")
    home.mkdir()
    original = json.loads((reference / "manifest.json").read_text())
    binary, project = Path(original["binary"]), reference / "project"
    if not binary.exists():
        source = Path(original["source"])
        bundle = Path(subprocess.check_output(
            [str(source / "scripts/gpui_capture_name.sh")],
            env=os.environ,
            text=True,
        ).strip())
        binary = bundle / "Contents/MacOS/gpui-chat-clone"
    executable = shutil.which("codex")
    if not executable:
        raise FileNotFoundError("Install Codex CLI before capturing a saved native conversation")
    model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ModelFixture)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    (home / "config.toml").write_text(f'''model = "gpt-5.5"
model_provider = "visual_fixture"
approval_policy = "never"
sandbox_mode = "danger-full-access"
model_reasoning_effort = "low"
[model_providers.visual_fixture]
name = "Visual fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
supports_websockets = false
''')
    environment = {**os.environ, "CODEX_HOME": str(home), "GPUI_BROWSER_DATA_DIR": str(output / "browser-data")}
    app_server = AppServer(executable, environment, output)
    try:
        app_server.call("initialize", {"clientInfo": {"name": "echora-visual-fixture", "version": "0.1.0"},
                                      "capabilities": {"experimentalApi": True}})
        app_server.send({"method": "initialized", "params": {}})
        project_result = app_server.call("project/create", {"idempotencyKey": "echora-visual-fixture",
                                                            "name": "project", "roots": [{"path": str(project)}]})
        thread = app_server.call("thread/start", {"cwd": str(project), "model": "gpt-5.5", "modelProvider": "visual_fixture",
            "approvalPolicy": "never", "sandbox": "danger-full-access", "ephemeral": False, "persistExtendedHistory": True})["thread"]
        thread_id = thread["id"]
        app_server.call("thread/name/set", {"threadId": thread_id, "name": PROMPT})
        app_server.call("thread/metadata/update", {"threadId": thread_id, "projectId": project_result["project"]["id"]})
        app_server.call("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": PROMPT, "text_elements": []}]})
        completed = app_server.wait(lambda message: message.get("method") == "turn/completed", timeout=45)
        if completed["params"]["turn"]["status"] != "completed":
            raise RuntimeError(f"Native fixture turn failed: {completed}")
        threads = app_server.call("thread/list", {"limit": 50, "sourceKinds": []})["data"]
        if thread_id not in [thread["id"] for thread in threads]:
            raise RuntimeError("Saved native fixture is not visible to the sidebar's normal thread/list request")
        (output / "app-server.jsonl").write_text("".join(json.dumps(message, ensure_ascii=False) + "\n" for message in app_server.messages))
        (output / "model-requests.json").write_text(json.dumps(ModelFixture.requests, ensure_ascii=False, indent=2) + "\n")
        # Release the real thread lease before the native app resumes it.
        app_server.close()
        app_server = None
        manifest = {"binary": str(binary), "binarySha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
                    "sourceManifest": str(reference / "manifest.json"), "threadId": thread_id, "project": str(project),
                    "captureLimitations": ["原生 resume 截图就绪条件不等待权限读取；首张可能仍显示读取权限中。",
                        "真实持久线程的工作过程保持原生默认折叠，不与 Pi 展开的连续工具组声称状态相同。"], "scenes": []}
        for theme in ("light", "dark"):
            preferences = output / f"preferences-{theme}.json"
            preferences.write_text(json.dumps({"version": 1, "summary_panel_unpinned": True}))
            environment["GPUI_UI_PREFERENCES_PATH"] = str(preferences)
            for scene, flags in (("conversation", []), ("files", ["--right-panel-tool=files", "--right-panel-width=560"])):
                name = f"{scene}-{theme}"
                path = output / f"{name}.png"
                command = [str(binary), f"--theme={theme}", "--language=zh-CN", "--window-width=1440", "--window-height=900",
                           "--permission-mode=full", f"--resume-thread={thread_id}", "--resume-scroll-from-bottom=0", *flags,
                           f"--screenshot={path}"]
                with (output / f"{name}.log").open("w") as log:
                    subprocess.run(command, env=environment, cwd=output, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=90)
                manifest["scenes"].append({"name": name, "command": command,
                    "metadata": json.loads(Path(str(path) + ".render.json").read_text())})
                (output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
                print(name, flush=True)
    finally:
        if app_server is not None:
            app_server.close()
        model.shutdown()
        model.server_close()
        evidence = output / "session-evidence"
        evidence.mkdir(exist_ok=True)
        for path in home.glob("sessions/**/*.jsonl"):
            shutil.copy2(path, evidence / path.name)
        shutil.copy2(home / "config.toml", evidence / "config.toml")
        if not args.keep_runtime:
            shutil.rmtree(home)


if __name__ == "__main__":
    main()
