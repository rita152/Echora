#!/usr/bin/env python3
"""Capture the external Echora's current native right panel with original pixels."""
import hashlib
import importlib.util
import json
import os
import atexit
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from http.server import ThreadingHTTPServer
from datetime import datetime, timezone

source = Path('/Volumes/ExternalSSD/Echora')
output = Path('artifacts/panel-reference').resolve()
output.mkdir(parents=True, exist_ok=True)
prior = json.loads(Path('artifacts/visual-reference/manifest.json').read_text())
source_diff = hashlib.sha256(subprocess.check_output(['git', 'diff', '--binary', 'HEAD'], cwd=source)).hexdigest()
source_head = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=source, text=True).strip()
if source_diff != prior['sourceDiffSha256'] or source_head != prior['gitHead']:
    raise RuntimeError('The native source changed. Build a fresh screenshot bundle before capturing.')
binary = Path(prior['binary'])
if not binary.exists():
    source = Path(prior['source'])
    bundle = Path(subprocess.check_output(
        [str(source / 'scripts/gpui_capture_name.sh')], env=os.environ, text=True,
    ).strip())
    binary = bundle / 'Contents/MacOS/gpui-chat-clone'
if hashlib.sha256(binary.read_bytes()).hexdigest() != prior['binarySha256']:
    raise RuntimeError('The native screenshot binary changed after its current-source build.')
diagnostics = subprocess.check_output([str(binary), '--print-diagnostics'], text=True)
if 'screenshot feature: true' not in diagnostics or '(bundle Contents/Resources/assets)' not in diagnostics:
    raise RuntimeError('The screenshot bundle does not resolve its packaged assets')
(output / 'diagnostics.txt').write_text(diagnostics)
fixture = output / 'project'
(fixture / 'src').mkdir(parents=True, exist_ok=True)
(fixture / 'README.md').write_text('# Echora\n\n本地 agent 工作台。\n')
(fixture / 'src/main.ts').write_text("export const greeting = 'Hello, Echora';\n")
if not (fixture / '.git').exists():
    subprocess.run(['git', 'init', str(fixture)], check=True, capture_output=True)
    subprocess.run(['git', '-C', str(fixture), 'add', '.'], check=True)
    subprocess.run(['git', '-C', str(fixture), '-c', 'user.name=Echora test', '-c', 'user.email=echora@example.test', 'commit', '-m', 'visual fixture'], check=True, capture_output=True)
temporary = Path(tempfile.mkdtemp(prefix='echora-panel-native-'))
atexit.register(shutil.rmtree, temporary, ignore_errors=True)
spec = importlib.util.spec_from_file_location('sidebar_capture', Path(__file__).with_name('sidebar-native-capture.py'))
seeding = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seeding)
httpd = ThreadingHTTPServer(('127.0.0.1', 0), seeding.LocalResponses)
threading.Thread(target=httpd.serve_forever, daemon=True).start()
seed_home = temporary / 'agent'
seed_home.mkdir()
(seed_home / 'config.toml').write_text(f'model = "test"\nmodel_provider = "panel_local"\n[model_providers.panel_local]\nname = "Panel fixture"\nbase_url = "http://127.0.0.1:{httpd.server_port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n')
seed = seeding.AppServer(seed_home, [], output)
try:
    seed.call('initialize', {'clientInfo': {'name': 'panel_fixture', 'version': '1'}, 'capabilities': {'experimentalApi': True}})
    native_thread = seed.call('thread/start', {'cwd': str(fixture), 'ephemeral': False, 'historyMode': 'paginated'})['thread']['id']
    turn = seed.call('turn/start', {'threadId': native_thread, 'input': [{'type': 'text', 'text': 'Panel fixture', 'text_elements': []}]})['turn']
    seed.completed(turn['id'])
finally:
    seed.close()
driver_source = temporary / 'panel-drive.swift'
point_action = """
    if let raw = action["clickPoint"] {
        let coordinates = raw.split(separator: ",").map { Double($0)! }
        let window = (value(root, kAXWindowsAttribute) as! [AXUIElement])[0]
        let bounds = frame(window)
        let point = CGPoint(x: bounds.minX + coordinates[0], y: bounds.minY + coordinates[1])
        application.activate(options: [.activateAllWindows])
        for kind in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
            CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: .left)!.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.08)
        }
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: bounds.maxX - 4, y: bounds.minY + 300), mouseButton: .left)!.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.5)
    }
"""
driver_source.write_text(Path(__file__).with_name('visual-native-drive.swift').read_text().replace('for action in plan {', 'for action in plan {\n' + point_action))
driver = temporary / 'native-drive'
subprocess.run(['/usr/bin/xcrun', 'swiftc', str(driver_source), '-o', str(driver)], check=True)
common = ['--language=zh-CN', '--window-width=1440', '--window-height=900', '--permission-mode=full',
          '--right-panel-width=560', '--screenshot-delay-ms=800', '--screenshot-frames=8']
manifest = {'capturedAt': datetime.now(timezone.utc).isoformat(), 'source': str(source), 'gitHead': source_head,
            'sourceDiffSha256': source_diff, 'binary': str(binary), 'binarySha256': prior['binarySha256'],
            'viewport': [1440, 900, 1], 'fixture': str(fixture), 'scenes': [], 'failures': []}
scenes = {
    'launcher': [f'--resume-thread={native_thread}', '--right-panel-tool=browser'],
    'files': [f'--file-panel-root={fixture}'],
    'file': [f'--file-panel-root={fixture}', f'--open-file={fixture}/README.md'],
    'terminal': ['--right-panel-tool=terminal'],
    'side': [f'--resume-thread={native_thread}', '--right-panel-tool=side-chat'],
    'fullscreen': [f'--file-panel-root={fixture}', '--right-panel-tool=fullscreen'],
}
for theme in ('light', 'dark'):
    theme_temp = temporary / theme
    theme_temp.mkdir()
    (theme_temp / 'agent').mkdir()
    preferences = theme_temp / 'preferences.json'
    preferences.write_text(json.dumps({'version': 1, 'summary_panel_unpinned': True}))
    environment = {**os.environ, 'CODEX_HOME': str(seed_home), 'GPUI_UI_PREFERENCES_PATH': str(preferences),
                   'GPUI_BROWSER_DATA_DIR': str(theme_temp / 'browser')}
    for scene, flags in scenes.items():
        name = f'{scene}-{theme}'
        png = output / f'{name}.png'
        command = [str(binary), *common, f'--theme={theme}', *flags, f'--screenshot={png}']
        with (output / f'{name}.log').open('w') as log:
            subprocess.run(command, cwd=fixture, env=environment, stdout=log, stderr=subprocess.STDOUT, timeout=60, check=True)
        metadata = json.loads(Path(str(png) + '.render.json').read_text())
        if [metadata['viewportWidth'], metadata['viewportHeight'], metadata['dpr']] != [1440, 900, 1]:
            raise RuntimeError(f'Unexpected capture metadata: {metadata}')
        manifest['scenes'].append({'name': name, 'command': command, 'metadata': metadata})
        (output / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
        print(name, flush=True)
    review_plan = theme_temp / 'review-plan.json'
    review_plan.write_text(json.dumps([{'waitMilliseconds': '2500'}, {'clickPoint': '1404,22'}, {'waitFor': '变更', 'role': 'AXButton'}, {'click': '变更', 'role': 'AXButton'}, {'waitMilliseconds': '1600'}, {'capture': f'changes-{theme}'}], ensure_ascii=False))
    review_capture = theme_temp / 'review.png'
    environment['GPUI_CAPTURE_OUTPUT'] = str(review_capture)
    with (output / f'changes-{theme}.log').open('w') as log:
        process = subprocess.Popen([str(binary), *common, f'--theme={theme}', '--tool-group-state=completed', f'--resume-thread={native_thread}'], cwd=fixture, env=environment, stdout=log, stderr=subprocess.STDOUT)
        try:
            subprocess.run([str(driver), f'--pid={process.pid}', f'--executable={binary}', f'--capture={review_capture}', f'--output={output}', f'--plan={review_plan}'], stdout=log, stderr=subprocess.STDOUT, timeout=45, check=True)
            png = output / f'changes-{theme}.png'
            metadata = json.loads(Path(str(png) + '.render.json').read_text())
            manifest['scenes'].append({'name': f'changes-{theme}', 'plan': json.loads(review_plan.read_text()), 'metadata': metadata})
        finally:
            process.terminate()
            process.wait(timeout=15)
    # The native app exports screenshots itself; the driver requests no screen recording permission.
    plan = theme_temp / 'plan.json'
    plan.write_text(json.dumps([{'click': '打开选项', 'role': 'AXButton'}, {'capture': f'file-menu-{theme}'}], ensure_ascii=False))
    capture = theme_temp / 'interactive.png'
    environment['GPUI_CAPTURE_OUTPUT'] = str(capture)
    with (output / f'file-menu-{theme}.log').open('w') as log:
        process = subprocess.Popen([str(binary), *common, f'--theme={theme}', *scenes['file']], cwd=fixture, env=environment, stdout=log, stderr=subprocess.STDOUT)
        try:
            subprocess.run([str(driver), f'--pid={process.pid}', f'--executable={binary}', f'--capture={capture}', f'--output={output}', f'--plan={plan}'], stdout=log, stderr=subprocess.STDOUT, timeout=45, check=True)
            png = output / f'file-menu-{theme}.png'
            metadata = json.loads(Path(str(png) + '.render.json').read_text())
            manifest['scenes'].append({'name': f'file-menu-{theme}', 'plan': json.loads(plan.read_text()), 'metadata': metadata})
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            manifest['failures'].append({'scene': f'file-menu-{theme}', 'error': str(error)})
        finally:
            process.terminate()
            process.wait(timeout=15)
    (output / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')

httpd.shutdown()
if manifest['failures']:
    raise SystemExit(1)
