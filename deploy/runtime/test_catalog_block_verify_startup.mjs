import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { requireMissingArtifact } from './production/catalog-block-verify-startup.mjs';

test('an empty bucket requires the overview file to be absent', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hd-overview-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const overview = join(directory, '000.overview');
  const reason = 'empty facts have an unexpected overview file';

  await t.test('absent file is accepted', () => requireMissingArtifact(overview, reason));
  await t.test('zero-byte file is rejected', async () => {
    await writeFile(overview, '');
    await assert.rejects(requireMissingArtifact(overview, reason), { message: reason });
  });
  await t.test('one-byte file is rejected', async () => {
    await writeFile(overview, 'x');
    await assert.rejects(requireMissingArtifact(overview, reason), { message: reason });
  });
});
