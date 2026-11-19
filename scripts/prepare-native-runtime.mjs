import { chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'darwin') {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const spawnHelpers = [
    join(root, 'node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper'),
    join(root, 'node_modules/node-pty/prebuilds/darwin-x64/spawn-helper'),
    join(root, 'node_modules/node-pty/build/Release/spawn-helper'),
  ];
  for (const spawnHelper of spawnHelpers) {
    try {
      await chmod(spawnHelper, 0o755);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
