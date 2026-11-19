import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readInstalledBrandFont } from '../desktop/brand-font.js';

function archive(assets: Record<string, unknown>, payload = Buffer.alloc(0)): Buffer {
  const json = Buffer.from(JSON.stringify({ files: { webview: { files: { assets: { files: assets } } } } }));
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(8 + json.length, 4);
  prefix.writeUInt32LE(json.length, 12);
  return Buffer.concat([prefix, json, payload]);
}

test('brand font reads the semibold face from an installed ASAR without redistributing font data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'echora-brand-font-'));
  const path = join(directory, 'app.asar');
  const medium = Buffer.from('wOF2-medium-fixture');
  const semibold = Buffer.from('wOF2-semibold-fixture');
  try {
    await writeFile(path, archive({
      'OpenAISans-Medium-test.woff2': { offset: '0', size: medium.length },
      'OpenAISans-Semibold.test.woff2': { offset: `${medium.length}`, size: semibold.length },
    }, Buffer.concat([medium, semibold])));
    assert.equal(await readInstalledBrandFont([path], open), semibold.toString('base64'));
    await writeFile(path, archive({ 'OpenAISans-Medium-test.woff2': { offset: '0', size: medium.length } }, medium));
    assert.equal(await readInstalledBrandFont([path], open), medium.toString('base64'));
  } finally { await rm(directory, { recursive: true }); }
});

test('brand font absence is explicit while corrupt installed archives preserve the failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'echora-brand-font-'));
  const path = join(directory, 'app.asar');
  try {
    assert.equal(await readInstalledBrandFont([join(directory, 'missing.asar')], open), null);
    await writeFile(path, archive({ 'unrelated.woff2': { offset: '0', size: 0 } }));
    assert.equal(await readInstalledBrandFont([path], open), null);
    await writeFile(path, archive({ 'OpenAISans-Semibold-test.woff2': { offset: '9007199254740992', size: 4 } }));
    await assert.rejects(readInstalledBrandFont([path], open), /Invalid input/);
    await writeFile(path, archive({ 'OpenAISans-Semibold-test.woff2': { offset: '0', size: 4 } }));
    await assert.rejects(readInstalledBrandFont([path], open), /Invalid brand font range/);
    await writeFile(path, archive({ 'OpenAISans-Semibold-test.woff2': { offset: '0', size: 4 } }, Buffer.from('BAD!')));
    await assert.rejects(readInstalledBrandFont([path], open), /Invalid WOFF2/);
    await writeFile(path, Buffer.alloc(3));
    await assert.rejects(readInstalledBrandFont([path], open), /Unexpected end/);
  } finally { await rm(directory, { recursive: true }); }
});
