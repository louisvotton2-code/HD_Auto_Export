import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { catalogBlockStartupPath, registerCatalogBlockStartupRoute } from './catalog-block-startup-route.js';
import type { ServingMode } from '../serving-gate.js';

test('startup metadata uses only actual loopback and only from the candidate slot', async () => {
  const app = Fastify({ trustProxy: true });
  let mode: ServingMode = 'candidate';
  let reads = 0;
  registerCatalogBlockStartupRoute(app, () => mode, () => {
    reads++;
    return undefined;
  });
  try {
    const denied = await app.inject({ url: catalogBlockStartupPath, remoteAddress: '172.30.94.1',
      headers: { 'x-forwarded-for': '127.0.0.1', forwarded: 'for="[::1]"' } });
    assert.equal(denied.statusCode, 404);
    assert.equal(reads, 0);
    const local = await app.inject({ url: catalogBlockStartupPath, remoteAddress: '127.0.0.1' });
    assert.equal(local.statusCode, 200);
    assert.equal(local.headers['cache-control'], 'no-store');
    assert.equal(reads, 1);
    mode = 'active';
    assert.equal((await app.inject({ url: catalogBlockStartupPath, remoteAddress: '::1' })).statusCode, 404);
    assert.equal(reads, 1);
  } finally { await app.close(); }
});
