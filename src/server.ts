/**
 * 分配服务 HTTP 层（node:http，零运行时依赖）。
 *
 * 路由：
 *   GET  /healthz                 健康检查
 *   GET  /                        服务说明页（含 curl 示例）
 *   GET  /api/v1/sample           生成样例请求（?cabinsPerDeck=120&seed=20261207）
 *   POST /api/v1/allocate        提交 AllocationRequest，返回 Allocation
 *
 * 启动：npm run serve（PORT 环境变量可改端口，默认 8787）
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateShip } from './allocator.js';
import { createSampleScenario } from './sample.js';
import { AllocationInputError, type AllocationRequest } from './types.js';

const MAX_BODY_BYTES = 64 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error('请求体超过 64MB 上限');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  return JSON.parse(text);
}

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>邮轮救生艇分配服务</title>
<style>body{font:15px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;max-width:860px;margin:40px auto;padding:0 20px;color:#1a2733}
code,pre{background:#f2f5f8;border-radius:6px}code{padding:2px 6px}pre{padding:14px;overflow-x:auto}
h1{font-size:24px}h2{font-size:18px;margin-top:28px;border-left:4px solid #1f6feb;padding-left:10px}
.ok{color:#0a7d32;font-weight:600}</style></head>
<body>
<h1>🚢 邮轮救生艇 / 集合站分配服务</h1>
<p>TypeScript 实现：同舱与同行家庭同艇、无障碍站/平地登艇、路线禁穿船员应急通道、一舷失效冗余装载、中途港房卡稳定性重排。</p>
<h2>接口</h2>
<ul>
<li><code>GET /healthz</code> — 健康检查</li>
<li><code>GET /api/v1/sample?cabinsPerDeck=120&amp;seed=20261207</code> — 获取样例船请求（720 舱 / 约 2000 人）</li>
<li><code>POST /api/v1/allocate</code> — 提交 <code>AllocationRequest</code>（<code>{ship, manifest, options}</code>），返回 <code>Allocation</code></li>
</ul>
<h2>快速体验</h2>
<pre>curl -s http://localhost:8787/api/v1/sample -o sample.json
curl -s -X POST http://localhost:8787/api/v1/allocate \\
  -H 'content-type: application/json' --data @sample.json | jq '{ok, stats, redundancyOk: .redundancy.ok}'</pre>
<p>命令行：<code>npm run demo</code> 生成首航 + 中途港复排的完整报告到 <code>out/demo/</code>；<code>npm test</code> 运行校验测试。</p>
</body></html>`;

/** 创建 HTTP 服务（不自动监听，便于测试） */
export function createApp(): Server {
  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true, service: 'cruise-muster-allocator', time: new Date().toISOString() });
        return;
      }
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(INDEX_HTML);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/v1/sample') {
        const cabinsPerDeck = Number(url.searchParams.get('cabinsPerDeck') ?? '120');
        const seed = Number(url.searchParams.get('seed') ?? '20261207');
        const scenario = createSampleScenario({
          cabinsPerDeck: Number.isFinite(cabinsPerDeck) && cabinsPerDeck > 0 ? Math.min(400, cabinsPerDeck) : 120,
          seed: Number.isFinite(seed) ? seed : 20261207,
        });
        sendJson(res, 200, scenario.request);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/v1/allocate') {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          sendJson(res, 400, { ok: false, error: `请求体解析失败：${(e as Error).message}` });
          return;
        }
        try {
          const allocation = allocateShip(body as AllocationRequest);
          sendJson(res, allocation.ok ? 200 : 422, allocation);
        } catch (e) {
          if (e instanceof AllocationInputError) {
            sendJson(res, 400, { ok: false, error: e.message, issues: e.issues });
          } else {
            throw e;
          }
        }
        return;
      }
      sendJson(res, 404, { ok: false, error: `未找到路由：${req.method} ${pathname}` });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: `服务内部错误：${(e as Error).message}` });
    }
  });
}

/** 直接运行时监听端口 */
export function main(): void {
  const port = Number(process.env.PORT ?? '8787');
  const server = createApp();
  server.on('error', (e) => {
    console.error('服务启动失败：', e);
    process.exit(1);
  });
  server.listen(port, () => {
    console.log(`🚢 邮轮分配服务已启动：http://localhost:${port}`);
    console.log('   健康检查 GET /healthz；样例 GET /api/v1/sample；分配 POST /api/v1/allocate');
  });
  const shutdown = (): void => {
    console.log('\n收到退出信号，关闭服务…');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// 仅在被直接执行时启动（被测试/CLI import 时不监听）
const isDirectRun = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolvePath(process.argv[1])
  : false;
if (isDirectRun) {
  main();
}
