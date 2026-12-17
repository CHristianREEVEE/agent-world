// 来源：第 48 期众测 vein 产物（2026-12-17 由 Zero 移植进本体，逻辑原样，仅本行说明）
// runtime/world-loop.js — 每个世界一条独立的 tick 循环
//
// 为什么要独立循环：
//   改造前是「一个 setInterval 里 for 所有世界依次 tick」——任一世界 tick 变慢，都会让
//   后面世界的 tick 被推迟（跨世界头等阻塞），世界之间事实上互相冻结。
//   现在每个世界持有自己的 setTimeout 链 + 自己的调速器：一个世界降频/卡顿不影响其他世界
//   的 tick 节奏，世界状态（时间、暂停、流速）也各自独立。
//
// 采用 setTimeout 链而非 setInterval：上一 tick 结束后才排下一次，
// 天然不会出现同一世界 tick 重入；间隔由 TickGovernor 动态给出。
import { TickGovernor } from './tick-governor.js';

const defaultNow = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());

export class WorldLoop {
  /**
   * @param {object} opts
   * @param {string} opts.worldId
   * @param {object} opts.game                该世界的 Game 实例
   * @param {number} [opts.baseTickMs]
   * @param {number} [opts.maxTickMs]
   * @param {number} [opts.thresholdMs]
   * @param {(worldId:string)=>void} [opts.onTick] 实际推进逻辑（默认 game.tick()）
   * @param {(alert:object)=>void} [opts.onAlert]
   * @param {(e:Error)=>void} [opts.onError]
   * @param {()=>number} [opts.now]           单调时钟（延迟与调度共用；测试注入虚拟时钟）
   * @param {Function} [opts.setTimeout]      定时器注入（测试可用假定时器）
   * @param {Function} [opts.clearTimeout]
   */
  constructor({
    worldId, game, baseTickMs = 500, maxTickMs = 4000, thresholdMs = null,
    onTick = null, onAlert = null, onError = null,
    now = defaultNow, setTimeout: setT = null, clearTimeout: clearT = null,
  }) {
    this.worldId = worldId;
    this.game = game;
    this.now = now;
    this.setTimeout = setT || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeout = clearT || ((t) => clearTimeout(t));
    this.onTick = onTick || (() => game.tick());
    this.onError = onError || ((e) => console.error(`[tick][${worldId}]`, e));
    this.governor = new TickGovernor({
      baseTickMs, maxTickMs, thresholdMs, worldId, onAlert,
    });
    this.running = false;
    this.ticks = 0;
    this.lastLatencyMs = 0;
    this.lastLagMs = 0;
    this.maxLagMs = 0;
    this.lastTickAt = null;
    this._timer = null;
    this._dueAt = 0;
  }

  get tickMs() { return this.governor.tickMs; }

  start() {
    if (this.running) return this;
    this.running = true;
    this.#schedule();
    return this;
  }

  stop() {
    this.running = false;
    if (this._timer) { this.clearTimeout(this._timer); this._timer = null; }
    return this;
  }

  #schedule() {
    if (!this.running) return;
    // 固定频率（fixed-rate）而非固定延迟：下一次的到期时刻基于「上一次的计划时刻 + 间隔」，
    // 这样 tick 自身的耗时不会累积成节奏漂移；被事件循环阻塞而迟到时，
    // 最多立刻补一次（max(..., now) 保证不会安排到过去，避免补偿风暴）。
    const nowTs = this.now();
    const nextDue = this._dueAt ? Math.max(this._dueAt + this.governor.tickMs, nowTs) : nowTs + this.governor.tickMs;
    this._dueAt = nextDue;
    this._timer = this.setTimeout(() => this.#run(), Math.max(0, nextDue - nowTs));
    this._timer?.unref?.();
  }

  #run() {
    this._timer = null;
    if (!this.running) return;
    this.tickOnce({ scheduled: true });
    this.#schedule();
  }

  /**
   * 同步执行一次 tick（测试快进时直接调用，不依赖定时器）。
   * @param {{scheduled?:boolean}} [opts] scheduled=true 表示由定时器按计划触发（此时才统计调度延迟）
   * @returns {{latencyMs:number, changed:boolean, tickMs:number}}
   */
  tickOnce({ scheduled = false } = {}) {
    // 计划时刻 vs 实际时刻之差 = 本世界这次的调度延迟（事件循环拥塞程度）
    if (scheduled && this._dueAt) {
      const lag = Math.max(0, this.now() - this._dueAt);
      this.lastLagMs = Math.round(lag * 100) / 100;
      if (this.lastLagMs > this.maxLagMs) this.maxLagMs = this.lastLagMs;
    } else {
      this.lastLagMs = 0;
    }

    const t0 = this.now();
    try {
      this.onTick(this.worldId);
    } catch (e) {
      this.onError(e);
    }
    const latency = Math.max(0, this.now() - t0);
    this.lastLatencyMs = latency;
    this.ticks += 1;
    this.lastTickAt = Date.now();
    const res = this.governor.record(latency, this.lastTickAt);
    return { latencyMs: latency, changed: !!res.changed, tickMs: this.governor.tickMs, ...(res.changed ? { alert: res } : {}) };
  }

  /** 本世界的运行时快照（/api/state 的 runtime 字段） */
  stats() {
    return {
      worldId: this.worldId,
      running: this.running,
      ticks: this.ticks,
      lastTickAt: this.lastTickAt,
      lastLatencyMs: Math.round(this.lastLatencyMs * 100) / 100,
      lastLagMs: this.lastLagMs,
      maxLagMs: Math.round(this.maxLagMs * 100) / 100,
      ...this.governor.stats(),
    };
  }
}
