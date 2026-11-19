import { rmSync } from 'node:fs';

export function cleanTemporaryDirectory(path: string): void {
  let cleaned = false;
  const clean = () => {
    if (cleaned) return;
    cleaned = true;
    rmSync(path, { recursive: true, force: true });
  };
  process.once('exit', clean);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.once(signal, () => {
      clean();
      process.exit(code);
    });
  }
}
