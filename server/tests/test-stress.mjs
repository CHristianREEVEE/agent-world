// test-stress.mjs — 压力验证：100 账号并发全流程（移植自第 48 期众测 mesh 产物的 test-stress-7.mjs，接口改到本体）
// 建号 → 各建 3 角色（修仙×2 + 西幻×1）→ 世界 tick 快进 → 30 账号并发删角色
// 输出：总耗时 / P95 单操作延迟 / 错误数与错误率 / 两轮对比（暴露泄漏）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const { startServer } = await import('../src/index.js');

process.env.TICK_MS = '60000'; // 压测期间不让真实 tick 插进来，节奏全部由快进控制
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-stress-'));
const srv = startServer({ port: 0, dataDir: TMP, worldsRoot: path.join(ROOT, 'worlds'), webDir: path.join(ROOT, 'web') });
await new Promise(r => srv.server.once('listening', r));
const BASE = `http://127.0.0.1:${srv.server.address().port}/api`;

const api = async (method, p, body, token) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const t0 = process.hrtime.bigint();
  try {
    const res = await fetch(BASE + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { status: res.status, data: await res.json(), ms };
  } catch (e) {
    return { status: 0, data: { ok: false, error: e.message }, ms: Number(process.hrtime.bigint() - t0) / 1e6 };
  }
};

async function runRound(round) {
  const latencies = [];
  let errors = 0;
  const t0 = process.hrtime.bigint();
  const acc = (r) => { latencies.push(r.ms); if (!r.data.ok) errors++; };

  // 1. 并发建 100 账号
  const regs = await Promise.all(Array.from({ length: 100 }, (_, i) => api('POST', '/account/register', { code: `压测${round}-${i}` })));
  regs.forEach(acc);
  const tokens = regs.map(r => r.data.token);

  // 2. 各建 3 角色（修仙×2 + 西幻×1）
  const chars = await Promise.all(tokens.flatMap((t, i) => [
    api('POST', '/characters', { worldId: 'xiuxian', name: `剑${round}${i}a`, path: 'sword' }, t),
    api('POST', '/characters', { worldId: 'xiuxian', name: `丹${round}${i}b`, path: 'pill' }, t),
    api('POST', '/characters', { worldId: 'western', name: `W${round}${i}c`, path: 'elemental' }, t),
  ]));
  chars.forEach(acc);

  // 3. 世界快进 10 次（每次 800ms）
  for (let i = 0; i < 10; i++) for (const [, { game }] of srv.worlds) game.fastForward(800);

  // 4. 30 个账号同时删除角色（删第 2 个角色）
  const me = await Promise.all(tokens.slice(0, 30).map(t => api('GET', '/account', undefined, t)));
  const dels = await Promise.all(me.map((m, i) => {
    const ch = m.data.account?.characters?.[1];
    if (!ch) return Promise.resolve({ status: 0, data: { ok: false, error: 'no 2nd character' }, ms: 0 });
    return api('DELETE', `/characters/${ch.id}`, undefined, tokens[i]);
  }));
  dels.forEach(acc);

  const totalMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const sorted = [...latencies].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  return { round, totalMs, p95, errors, totalOps: latencies.length, errorRate: (errors / latencies.length) * 100 };
}

console.log('═════════════════════════════════════════════');
console.log('  压力验证：100 账号并发全流程（世界 tick 快进）');
console.log('═════════════════════════════════════════════');

const mem0 = process.memoryUsage();
const r1 = await runRound(1);
const mem1 = process.memoryUsage();
const r2 = await runRound(2);
const mem2 = process.memoryUsage();
const MB = (b) => (b / 1024 / 1024).toFixed(2);
for (const [tag, r, a, b] of [['第 1 轮', r1, mem0, mem1], ['第 2 轮', r2, mem1, mem2]]) {
  console.log(`【${tag}】总耗时 ${r.totalMs.toFixed(1)} ms | P95 ${r.p95.toFixed(2)} ms | 错误 ${r.errors}/${r.totalOps}（${r.errorRate.toFixed(3)}%）| RSS ${MB(a.rss)} → ${MB(b.rss)} MB`);
}
console.log(`【两轮对比】耗时差 ${(r2.totalMs - r1.totalMs).toFixed(1)} ms | P95 差 ${(r2.p95 - r1.p95).toFixed(2)} ms | RSS 增长 ${MB(mem2.rss - mem0.rss)} MB`);
const accounts = srv.registry.accounts;
const nAccounts = (accounts.allAccounts?.() || accounts.list?.() || []).length;
console.log(`账号总数：${nAccounts || '(接口未暴露，跳过)'}（应为 200）`);

const ok = r1.errors === 0 && r2.errors === 0;
console.log(`\n${ok ? '✓ 压测通过' : '✗ 压测失败'}`);
for (const [, l] of srv.runtime?.loops || []) l.stop();
srv.server.close(); srv.server.closeAllConnections?.();
setTimeout(() => process.exit(ok ? 0 : 1), 50);
