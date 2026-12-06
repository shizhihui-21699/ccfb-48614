import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './server.js';

const server = createApp();
await new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve());
});
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('GET /healthz 返回健康状态', async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; service: string };
  assert.equal(body.ok, true);
  assert.equal(body.service, 'cruise-muster-allocator');
});

test('GET /api/v1/sample 生成指定规模样例请求', async () => {
  const res = await fetch(`${base}/api/v1/sample?cabinsPerDeck=4&seed=7`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    manifest: { cabins: unknown[]; passengers: unknown[] };
    ship: { boats: unknown[]; stations: unknown[] };
  };
  assert.equal(body.manifest.cabins.length, 24); // 6 个客舱甲板 × 4
  assert.ok(body.ship.boats.length >= 20);
  assert.ok(body.manifest.passengers.length > 40);
});

test('POST /api/v1/allocate 对小样例返回 ok 方案', async () => {
  const sampleRes = await fetch(`${base}/api/v1/sample?cabinsPerDeck=6&seed=9`);
  const sample = await sampleRes.json();
  const res = await fetch(`${base}/api/v1/allocate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(sample),
  });
  assert.equal(res.status, 200);
  const alloc = (await res.json()) as { ok: boolean; violations: unknown[]; redundancy: { ok: boolean } };
  assert.equal(alloc.ok, true);
  assert.equal(alloc.violations.length, 0);
  assert.equal(alloc.redundancy.ok, true);
});

test('POST /api/v1/allocate 对畸形 JSON 返回 400', async () => {
  const res = await fetch(`${base}/api/v1/allocate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { ok: boolean; error: string };
  assert.equal(body.ok, false);
  assert.match(body.error, /解析失败/);
});

test('未知路由返回 404，根路径返回 HTML 说明页', async () => {
  const notFound = await fetch(`${base}/no-such-route`);
  assert.equal(notFound.status, 404);
  const root = await fetch(`${base}/`);
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type') ?? '', /text\/html/);
  const html = await root.text();
  assert.match(html, /邮轮救生艇/);
});
