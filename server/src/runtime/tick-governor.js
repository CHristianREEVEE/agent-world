// 来源：第 48 期众测 vein 产物（2026-12-17 由 Zero 移植进本体，逻辑原样，仅本行说明）
// runtime/tick-governor.js — tick 延迟监测与自动降频策略（纯逻辑，无定时器）
//
// 设计要点：
//   · 策略与计时分离——WorldLoop 负责 setTimeout 链，TickGovernor 只根据「最近若干次
//     tick 的耗时」决定下一个 tick 的间隔，因此可以用合成数据完整单测，无需真实等待。
//   · 降频：滑动窗口平均耗时 > 阈值 → 间隔翻倍（不超过 maxTickMs），并返回一条告警。
//   · 回升：连续 recoverWindows 个窗口平均耗时 < 阈值/2 → 间隔减半（不低于 baseTickMs）。
//   · 窗口内取平均而非单次，避免偶发抖动导致间隔来回跳。
//
// 阈值默认取 baseTickMs 的 40%（tick 本身占用超过间隔的 4 成即视为过载），
// 且不低于 20ms——避免高频小间隔场景下阈值退化成 0。

const DEFAULT_WINDOW = 12;
const DEFAULT_RECOVER_WINDOWS = 5;

export class TickGovernor {
  /**
   * @param {object} opts
   * @param {number} [opts.baseTickMs]   基准间隔（正常状态下的 tick 间隔）
   * @param {number} [opts.maxTickMs]    降频上限
   * @param {number} [opts.thresholdMs]  「过载」判定的平均耗时阈值
   * @param {number} [opts.window]       滑动窗口长度（tick 次数）
   * @param {number} [opts.recoverWindows] 连续多少个窗口低于半阈值才回升
   * @param {(ev:object)=>void} [opts.onAlert] 告警回调（降频/回升）
   * @param {string} [opts.worldId]      仅用于告警信息
   */
  constructor({
    baseTickMs = 500, maxTickMs = 4000, thresholdMs = null,
    window = DEFAULT_WINDOW, recoverWindows = DEFAULT_RECOVER_WINDOWS,
    onAlert = null, worldId = '',
  } = {}) {
    this.baseTickMs = Math.max(1, baseTickMs);
    this.maxTickMs = Math.max(this.baseTickMs, maxTickMs);
    this.thresholdMs = thresholdMs ?? Math.max(20, Math.round(this.baseTickMs * 0.4));
    this.window = Math.max(1, window);
    this.recoverWindows = Math.max(1, recoverWindows);
    this.tickMs = this.baseTickMs;
    this.onAlert = onAlert;
    this.worldId = worldId;

    this._samples = [];         // 当前窗口内的耗时样本
    this._windowAvgs = [];      // 已完成窗口的平均耗时（用于 p95/max 统计）
    this.downfreqLevel = 0;     // 0 = 基准速度；每降频一次 +1
    this._calmWindows = 0;      // 连续「低负载」窗口数
    this.alerts = [];           // 最近告警（最多保留 20 条）
    this.totalTicks = 0;
  }

  /** 记录一次 tick 的耗时（毫秒），返回本次是否发生了调速 */
  record(latencyMs, at = Date.now()) {
    const ms = Math.max(0, Number(latencyMs) || 0);
    this.totalTicks += 1;
    this._samples.push(ms);
    if (this._samples.length < this.window) return { changed: false, tickMs: this.tickMs };

    const avg = this._samples.reduce((a, b) => a + b, 0) / this._samples.length;
    this._samples = [];
    this._windowAvgs.push(avg);
    if (this._windowAvgs.length > 40) this._windowAvgs.shift();

    const overloaded = avg > this.thresholdMs;
    const calm = avg < this.thresholdMs / 2;

    if (overloaded) {
      this._calmWindows = 0;
      if (this.tickMs < this.maxTickMs) {
        const next = Math.min(this.maxTickMs, this.tickMs * 2);
        return this.#shift(next, 'down', { avg, at, reason: 'tick 耗时超过阈值' });
      }
      return { changed: false, tickMs: this.tickMs, overloaded: true, avg };
    }

    if (calm && this.downfreqLevel > 0) {
      this._calmWindows += 1;
      if (this._calmWindows >= this.recoverWindows) {
        this._calmWindows = 0;
        const next = Math.max(this.baseTickMs, Math.floor(this.tickMs / 2));
        return this.#shift(next, 'up', { avg, at, reason: '负载回落' });
      }
      return { changed: false, tickMs: this.tickMs, avg, calmWindows: this._calmWindows };
    }

    this._calmWindows = 0;
    return { changed: false, tickMs: this.tickMs, avg };
  }

  #shift(nextTickMs, direction, { avg, at, reason }) {
    const from = this.tickMs;
    this.tickMs = nextTickMs;
    this.downfreqLevel = direction === 'down' ? this.downfreqLevel + 1 : Math.max(0, this.downfreqLevel - 1);
    const alert = {
      kind: direction === 'down' ? 'tick-downfreq' : 'tick-recover',
      worldId: this.worldId,
      direction,
      fromMs: from,
      toMs: nextTickMs,
      level: this.downfreqLevel,
      avgLatencyMs: Math.round(avg * 100) / 100,
      thresholdMs: this.thresholdMs,
      at,
      reason,
      message: direction === 'down'
        ? `世界「${this.worldId}」tick 平均耗时 ${avg.toFixed(1)}ms 超过阈值 ${this.thresholdMs}ms，已自动降频：${from}ms → ${nextTickMs}ms`
        : `世界「${this.worldId}」负载回落（平均 ${avg.toFixed(1)}ms），tick 间隔恢复：${from}ms → ${nextTickMs}ms`,
    };
    this.alerts.push(alert);
    if (this.alerts.length > 20) this.alerts.shift();
    try { this.onAlert?.(alert); } catch { /* 告警回调异常不影响主循环 */ }
    return { changed: true, ...alert, tickMs: nextTickMs };
  }

  /** 当前状态快照（供 /api/state 的 runtime 字段） */
  stats() {
    const w = this._windowAvgs;
    const sorted = [...w].sort((a, b) => a - b);
    const pick = (q) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] * 100) / 100 : 0);
    const last = this.alerts[this.alerts.length - 1] || null;
    return {
      baseTickMs: this.baseTickMs,
      tickMs: this.tickMs,
      maxTickMs: this.maxTickMs,
      thresholdMs: this.thresholdMs,
      downfreqLevel: this.downfreqLevel,
      degraded: this.downfreqLevel > 0,
      totalTicks: this.totalTicks,
      latency: {
        windowAvgMs: w.length ? Math.round((w.reduce((a, b) => a + b, 0) / w.length) * 100) / 100 : 0,
        p50Ms: pick(0.5), p95Ms: pick(0.95), maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
      },
      lastAlert: last,
      alertCount: this.alerts.length,
    };
  }

  /** 最近的告警列表（新的在前） */
  recentAlerts(n = 5) { return this.alerts.slice(-n).reverse(); }
}
