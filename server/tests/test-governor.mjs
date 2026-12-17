// test-governor.mjs — tick 调速器 + 世界循环 + 引擎观测接口
// 前三组用例移植自第 48 期众测 vein 产物（逻辑原样）；后三组是本体接入后的接口实测。
// 全部用假定时器/虚拟时钟或真实短等待，无长 sleeps。
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const { TickGovernor } = await import('../src/runtime/tick-governor.js');
const { WorldLoop } = await import('../src/runtime/world-loop.js');
const { startServer } = await import('../src/index.js');
const serverClose = (srv) => { for (const [, l] of srv.runtime?.loops || []) l.stop(); srv.server.close(); srv.server.closeAllConnections?.(); };

let passed = 0;
const check = (name, cond, extra = '') => {
  assert.ok(cond, `${name}${extra ? ' — ' + extra : ''}`);
  passed += 1;
  console.log(`✓ ${name}${extra ? ' — ' + extra : ''}`);
};
const eq = (a, b, name) => check(name, a === b, `(${a} === ${b})`);

function fakeClock() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn, id }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    pending: () => timers.size,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.values()].filter(t => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id);
        if (!due.length) break;
        const t = due[0]; timers.delete(t.id); now = Math.max(now, t.at); t.fn();
      }
      now = target;
    },
  };
}

console.log('\n══ A. 调速器策略（降频/封顶/回升/告警）══');
{
  const alerts = [];
  const gov = new TickGovernor({ baseTickMs: 100, maxTickMs: 400, thresholdMs: 40, window: 4, recoverWindows: 2, worldId: 'w1', onAlert: (a) => alerts.push(a) });
  eq(gov.tickMs, 100, '初始为基准间隔');
  for (let i = 0; i < 4; i++) gov.record(5);
  eq(gov.tickMs, 100, '低负载不调速');
  for (let i = 0; i < 4; i++) gov.record(80);
  eq(gov.tickMs, 200, '超阈值 → 间隔翻倍');
  eq(gov.downfreqLevel, 1, '降频级别 +1');
  eq(alerts.length, 1, '产生降频告警');
  eq(alerts[0].kind, 'tick-downfreq', '告警类型');
  check('告警信息可读', alerts[0].message.includes('降频'));
  for (let i = 0; i < 4; i++) gov.record(80);
  eq(gov.tickMs, 400, '继续超阈值 → 继续翻倍');
  for (let i = 0; i < 8; i++) gov.record(80);
  eq(gov.tickMs, 400, '到达上限后不再增加');
  for (let i = 0; i < 4; i++) gov.record(5);
  eq(gov.tickMs, 400, '单个低负载窗口还不够');
  for (let i = 0; i < 4; i++) gov.record(5);
  eq(gov.tickMs, 200, '连续低负载窗口后间隔减半（回升）');
  eq(gov.downfreqLevel, 1, '降频级别下降');
  eq(alerts[alerts.length - 1].kind, 'tick-recover', '产生恢复告警');
  const st = gov.stats();
  eq(st.degraded, true, 'stats 标记降级');
  eq(st.thresholdMs, 40, 'stats 阈值');
  check('延迟分位数合理', st.latency.p95Ms > 0 && st.latency.maxMs >= st.latency.p95Ms);
  check('可查询最近告警', gov.recentAlerts(5).length >= 1);
}

console.log('\n══ B. 并行隔离：慢世界只让自己降频 ══');
{
  const clk = fakeClock();
  const alerts = [];
  const slow = new WorldLoop({
    worldId: 'slow', game: {}, now: clk.now, setTimeout: clk.setTimeout, clearTimeout: clk.clearTimeout,
    baseTickMs: 100, maxTickMs: 800, thresholdMs: 40, onAlert: (a) => alerts.push(a),
    onTick: () => { clk.advance(60); },
  });
  const fast = new WorldLoop({
    worldId: 'fast', game: {}, now: clk.now, setTimeout: clk.setTimeout, clearTimeout: clk.clearTimeout,
    baseTickMs: 100, maxTickMs: 800, thresholdMs: 40, onTick: () => { clk.advance(1); },
  });
  slow.start(); fast.start();
  clk.advance(2000);
  eq(fast.governor.tickMs, 100, '快世界间隔保持基准值');
  check('快世界 tick 次数接近 21', fast.ticks >= 18, `实际 ${fast.ticks}`);
  check('慢世界自行降频', slow.governor.tickMs > 100);
  check('只对慢世界告警', alerts.filter(a => a.worldId === 'slow').length >= 1);
  eq(alerts.some(a => a.worldId === 'fast'), false, '快世界不产生告警');
  check('tick 计数互相独立', slow.ticks < fast.ticks, `${slow.ticks} < ${fast.ticks}`);
  slow.stop(); fast.stop();
  eq(clk.pending(), 0, '停止后无挂起定时器');
}

console.log('\n══ C. 固定频率调度：不累积漂移 ══');
{
  const clk = fakeClock();
  const loop = new WorldLoop({
    worldId: 'drift', game: {}, now: clk.now, setTimeout: clk.setTimeout, clearTimeout: clk.clearTimeout,
    baseTickMs: 50, maxTickMs: 4000, thresholdMs: 1000, onTick: () => { clk.advance(20); },
  });
  loop.start(); clk.advance(2000); loop.stop();
  const expected = Math.round(2000 / 50) + 1;
  check('2000ms 约 41 次 tick', Math.abs(loop.ticks - expected) <= 2, `实际 ${loop.ticks}`);
  eq(loop.lastLagMs, 0, '未被阻塞时无调度延迟');
  eq(loop.governor.tickMs, 50, '未超阈值不降频');
}

// ---------- 接入本体后的实测 ----------
// 每次请求新连接（不复用长连接，避免 Node 默认 5s keep-alive 关连接时的偶发 fetch failed）
const GET = (base, p) => new Promise((resolve, reject) => {
  const req = http.get(base + p, { agent: new http.Agent({ keepAlive: false }) }, (res) => {
    let buf = ''; res.setEncoding('utf8'); res.on('data', c => buf += c);
    res.on('end', () => { try { resolve({ status: res.statusCode, data: JSON.parse(buf) }); } catch (e) { reject(e); } });
  });
  req.on('error', reject);
});

console.log('\n══ D. 接口实测：降频后 /api/runtime、/alerts、/worlds/stats、/metrics 可查 ══');
{
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-gov-'));
  process.env.TICK_MS = '5';
  process.env.TICK_SLOW_THRESHOLD_MS = '1';
  // 实测走真正的启动函数（世界循环在 startServer 里才起）
  const srv = startServer({ port: 0, dataDir: TMP, worldsRoot: path.join(ROOT, 'worlds'), webDir: path.join(ROOT, 'web') });
  // 人为制造慢 tick：让每个世界的 tick 真的耗时（阈值 1ms 必然触发）
  for (const [, { game }] of srv.worlds) {
    const orig = game.tick.bind(game);
    const buf = new Int32Array(new SharedArrayBuffer(4));
    game.tick = () => { Atomics.wait(buf, 0, 0, 4); orig(); };
  }
  await new Promise(r => srv.server.once('listening', r));
  const base = `http://127.0.0.1:${srv.server.address().port}/api`;

  let rt;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 150));
    rt = (await GET(base, '/runtime')).data;
    if (rt.worlds.every(w => w.downfreqLevel > 0)) break;
  }
  check('两个世界都触发了降频', rt.ok && rt.worlds.length === 2 && rt.worlds.every(w => w.downfreqLevel > 0 && w.tickMs > 5),
    rt.worlds.map(w => `${w.worldId}:${w.tickMs}ms L${w.downfreqLevel}`).join(' '));
  check('runtime 含延迟分位', rt.worlds.every(w => typeof w.latency.p95Ms === 'number' && w.ticks > 0));

  const al = (await GET(base, '/alerts?limit=50')).data;
  check('告警可查且含降频记录', al.ok && al.alerts.some(a => a.kind === 'tick-downfreq'), `共 ${al.alerts.length} 条`);
  check('告警新的在前', al.alerts.length < 2 || al.alerts[0].at >= al.alerts.at(-1).at);
  eq((await GET(base, '/alerts?limit=9999')).data.alerts.length <= 100, true, 'limit 上限 100');

  const ws = (await GET(base, '/worlds/stats')).data;
  eq(ws.ok, true, 'worlds/stats ok');
  eq(ws.worlds.length, 2, 'worlds/stats 两个世界');
  check('worlds/stats 带名字与运行时', ws.worlds.every(w => typeof w.name === 'string' && w.runtime && w.runtime.tickMs > 0));

  const mt = (await GET(base, '/metrics')).data;
  eq(mt.ok, true, 'metrics ok');
  check('metrics 含内存/运行时长', mt.memory.rss > 0 && mt.uptime > 0);
  eq(mt.worlds.length, 2, 'metrics 含两个世界');
  delete process.env.TICK_MS; delete process.env.TICK_SLOW_THRESHOLD_MS;
  serverClose(srv);
}

console.log('\n══ E. 坏世界配置：跳过并进告警 ══');
{
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-gov-skip-'));
  const W = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-gov-worlds-'));
  fs.cpSync(path.join(ROOT, 'worlds/xiuxian'), path.join(W, 'xiuxian'), { recursive: true });
  fs.mkdirSync(path.join(W, 'broken'));
  fs.writeFileSync(path.join(W, 'broken/world.json'), '{ this is not json');
  const noisy = console.error; console.error = () => {};
  process.env.TICK_MS = '50'; process.env.TICK_SLOW_THRESHOLD_MS = '100000';
  const srv = startServer({ port: 0, dataDir: TMP, worldsRoot: W, webDir: path.join(ROOT, 'web') });
  console.error = noisy;
  await new Promise(r => srv.server.once('listening', r));
  const base = `http://127.0.0.1:${srv.server.address().port}/api`;
  const al = (await GET(base, '/alerts')).data;
  check('坏世界进 skippedWorlds', al.skippedWorlds.some(w => w.id === 'broken'));
  check('坏世界进告警', al.alerts.some(a => a.kind === 'world-skipped' && a.worldId === 'broken'));
  eq((await GET(base, '/runtime')).data.worlds.length, 1, '好世界照常运行');
  eq((await GET(base, '/metrics')).data.worldLoadErrors, 1, 'metrics 计数');
  delete process.env.TICK_MS; delete process.env.TICK_SLOW_THRESHOLD_MS;
  serverClose(srv);
}

console.log(`\n全部通过：${passed} 项\n`);
setTimeout(() => process.exit(0), 100); // 世界循环已 unref，兜底退出
