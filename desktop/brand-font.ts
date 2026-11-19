import type { FileHandle, open } from 'node:fs/promises';
import { z } from 'zod';

const directorySchema = z.object({ files: z.record(z.string(), z.unknown()) });
const fontEntrySchema = z.object({
  offset: z.string().regex(/^\d+$/).transform(Number).refine(Number.isSafeInteger),
  size: z.number().int().nonnegative().max(4 * 1024 * 1024),
});

async function readBytes(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let received = 0;
  while (received < length) {
    const { bytesRead } = await file.read(buffer, received, length - received, position + received);
    if (bytesRead === 0) throw new Error('Unexpected end of brand font archive');
    received += bytesRead;
  }
  return buffer;
}

async function readArchiveFont(file: FileHandle): Promise<Buffer | null> {
  const prefix = await readBytes(file, 0, 16);
  const headerSize = prefix.readUInt32LE(4);
  const jsonSize = prefix.readUInt32LE(12);
  if (headerSize > 16 * 1024 * 1024 || jsonSize + 8 > headerSize) {
    throw new Error('Invalid brand font ASAR header');
  }
  const header = directorySchema.parse(JSON.parse((await readBytes(file, 16, jsonSize)).toString('utf8')));
  const webview = header.files.webview;
  if (webview === undefined) return null;
  const assets = directorySchema.parse(webview).files.assets;
  if (assets === undefined) return null;
  const entries = Object.entries(directorySchema.parse(assets).files);
  // Read the installed app's unmodified face. No font bytes are distributed with Echora.
  const font = entries.find(([name]) => /^OpenAISans-Semibold[.-].*\.woff2$/.test(name))
    ?? entries.find(([name]) => /^OpenAISans-Medium[.-].*\.woff2$/.test(name));
  if (!font) return null;
  const { offset, size } = fontEntrySchema.parse(font[1]);
  const start = 8 + headerSize + offset;
  if (!Number.isSafeInteger(start + size) || start + size > (await file.stat()).size) {
    throw new Error('Invalid brand font range in ASAR archive');
  }
  const bytes = await readBytes(file, start, size);
  if (bytes.subarray(0, 4).toString('ascii') !== 'wOF2') throw new Error('Invalid WOFF2 brand font');
  return bytes;
}

export async function readInstalledBrandFont(archives: string[], openArchive: typeof open): Promise<string | null> {
  for (const path of archives) {
    let file: FileHandle;
    try { file = await openArchive(path, 'r'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    try {
      const bytes = await readArchiveFont(file);
      if (bytes) return bytes.toString('base64');
    } finally { await file.close(); }
  }
  return null;
}
