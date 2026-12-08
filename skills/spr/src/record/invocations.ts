import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { INVOCATIONS_LOG, INVOCATIONS_MAX_BYTES } from "../utils/constants.ts";
import { dropOldestKeepNewest } from "../utils/logger.ts";

/**
 * 调用记录：每条 spr 命令（run、resume、debug……，包括还没开窗口就失败的、被取消的）结束时追加一行 JSON。
 * 给 agent 的输出为了省上下文会裁剪，这里留完整的事实：用 jq / rg 查，细节在 window 指向的窗口目录里。
 * 窗口目录会被淘汰，这里的行不跟着删，只按文件大小丢掉最旧的。
 *
 * 一行的字段：id、ts（开始时间）、ms（耗时）、cmd、name、cwd、caller（host、session、ppid、role、fromWindow）、exit（退出码）、
 * status（ok / fail / wait / usage / cancelled）、head（输出第一行），以及命令补充的字段（run：mode、window、params/code、error、result、calls、sent、pageSentCount、perf、ops；debug：tool、sub、window、ops、site、siteActions、promptedDistill）。
 */
export type ActionStat = { n: number; fail: number; totalMs: number; p50Ms: number; failRate: number };
export type ActionHistory = {
  samples: Record<string, unknown>[];
  failures: Array<{ ts: number; error: string }>;
  avgNavMs: number;
  avgReqMs: number;
  lastOptimizedTs?: number;
};
export type PromptedWindowEntry = { window: string; site?: string; ts: number; host?: string };

/** 把单条 action 的近期实测表现格式化为紧凑标签（样本 <2 不展示；失败率 ≥30% 标警示）。 */
export function formatActionStat(st?: ActionStat): string {
  if (!st || st.n < 2) return "";
  const dur = st.p50Ms >= 1000 ? `~${(st.p50Ms / 1000).toFixed(1)}s` : `~${Math.round(st.p50Ms)}ms`;
  const warn = st.n >= 3 && st.failRate >= 0.3 ? ` ⚠fail ${Math.round(st.failRate * 100)}%` : "";
  return `${dur}${warn}`;
}

export class InvocationLog {
  private readonly file: string;
  private readonly maxBytes: number;
  private writes = 0;
  constructor(file = INVOCATIONS_LOG, maxBytes = INVOCATIONS_MAX_BYTES) { this.file = file; this.maxBytes = maxBytes; }

  static newId(): string { return `iv-${randomBytes(4).toString("hex")}`; }

  write(row: Record<string, unknown>): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      if (++this.writes % 100 === 0) dropOldestKeepNewest(this.file, this.maxBytes);
    } catch { /* 记录写不了不影响命令本身 */ }
  }

  /** 按需扫描近 N 天调用记录，派生每个 action 的实测 p50 耗时与失败率（排除 usage 笔误，不另建库）。 */
  actionStats(days = 14, now = Date.now()): Map<string, ActionStat> {
    const out = new Map<string, ActionStat>();
    if (!fs.existsSync(this.file)) return out;
    const cutoff = now - days * 86_400_000;
    const buckets = new Map<string, { n: number; fail: number; totalMs: number; msList: number[] }>();
    const add = (name: string, ms: number, ok: boolean): void => {
      if (!name || name === "-e") return;
      let b = buckets.get(name);
      if (!b) { b = { n: 0, fail: 0, totalMs: 0, msList: [] }; buckets.set(name, b); }
      b.n++;
      if (!ok) b.fail++;
      const dur = Number.isFinite(ms) && ms >= 0 ? ms : 0;
      b.totalMs += dur;
      b.msList.push(dur);
    };
    try {
      const text = fs.readFileSync(this.file, "utf8");
      for (const line of text.split("\n")) {
        if (!line) continue;
        let r: Record<string, unknown>;
        try { r = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (r.cmd !== "run" || typeof r.ts !== "number" || r.ts < cutoff) continue;
        const callerRole = (r.caller as { role?: string } | undefined)?.role;
        if (callerRole === "optimizer" || r.mode === "staging") continue;
        if (r.mode === "action" && typeof r.name === "string") {
          if (r.status === "usage" || r.exit === 3) continue;
          add(r.name, Number(r.ms ?? 0), r.exit === 0);
        } else if (r.mode === "inline" && Array.isArray(r.calls)) {
          for (const c of r.calls as Array<{ name?: string; ms?: number; status?: string }>) {
            if (typeof c?.name === "string") add(c.name, Number(c.ms ?? 0), c.status === "success" || c.status === "ok");
          }
        }
      }
    } catch { /* 读失败静默降级 */ }
    for (const [name, b] of buckets) {
      b.msList.sort((a, c) => a - c);
      const p50Ms = b.msList[Math.floor(b.msList.length * 0.5)] ?? 0;
      out.set(name, { n: b.n, fail: b.fail, totalMs: b.totalMs, p50Ms, failRate: b.n ? b.fail / b.n : 0 });
    }
    return out;
  }

  /** 读取单个 action 近 N 天的真实历史参数样本（去重最多 2 组）、近期失败原因与平均分项耗时，供优化/自愈复用。 */
  actionHistory(name: string, days = 30, now = Date.now()): ActionHistory {
    const samples: Record<string, unknown>[] = [];
    const seenParams = new Set<string>();
    const failures: Array<{ ts: number; error: string }> = [];
    let navSum = 0, reqSum = 0, perfCount = 0;
    let lastOptimizedTs: number | undefined;
    if (!fs.existsSync(this.file)) return { samples, failures, avgNavMs: 0, avgReqMs: 0 };
    const cutoff = now - days * 86_400_000;
    try {
      const lines = fs.readFileSync(this.file, "utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.includes(name)) continue;
        let r: Record<string, unknown>;
        try { r = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (typeof r.ts !== "number" || r.ts < cutoff) continue;
        const caller = r.caller as { role?: string; fromWindow?: string } | undefined;
        if (caller?.role === "optimizer" && (r.name === name || caller.fromWindow === name)) {
          if (lastOptimizedTs === undefined || r.ts > lastOptimizedTs) lastOptimizedTs = r.ts;
          continue;
        }
        if (r.cmd !== "run" || r.mode !== "action" || r.name !== name) continue;
        if (r.status === "usage" || r.exit === 3) continue;
        if (r.exit === 0) {
          const perf = r.perf as { navMs?: number; reqMs?: number } | undefined;
          if (perf && typeof perf.navMs === "number" && typeof perf.reqMs === "number") {
            navSum += perf.navMs;
            reqSum += perf.reqMs;
            perfCount++;
          }
          if (samples.length < 2 && r.params && typeof r.params === "object") {
            const key = JSON.stringify(r.params);
            if (!seenParams.has(key)) {
              seenParams.add(key);
              samples.push(r.params as Record<string, unknown>);
            }
          }
        } else if (failures.length < 2) {
          const err = r.error && typeof r.error === "object"
            ? String((r.error as { message?: string }).message ?? JSON.stringify(r.error))
            : String(r.error ?? r.head ?? "");
          failures.push({ ts: r.ts, error: err.slice(0, 160) });
        }
      }
    } catch { /* 读失败静默降级 */ }
    return {
      samples,
      failures,
      avgNavMs: perfCount ? Math.round(navSum / perfCount) : 0,
      avgReqMs: perfCount ? Math.round(reqSum / perfCount) : 0,
      ...(lastOptimizedTs !== undefined ? { lastOptimizedTs } : {}),
    };
  }

  /** 近 N 天触发过未沉淀提示的 debug 窗口（按最新时间去重），供派生待办收件箱兜底漏单。 */
  recentPromptedWindows(days = 7, now = Date.now()): PromptedWindowEntry[] {
    const byWin = new Map<string, PromptedWindowEntry>();
    if (!fs.existsSync(this.file)) return [];
    const cutoff = now - days * 86_400_000;
    try {
      for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
        if (!line || !line.includes("promptedDistill")) continue;
        let r: Record<string, unknown>;
        try { r = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (r.cmd !== "debug" || !r.promptedDistill || typeof r.window !== "string" || typeof r.ts !== "number" || r.ts < cutoff) continue;
        const prev = byWin.get(r.window);
        const site = typeof r.site === "string" && r.site ? r.site : prev?.site;
        const host = (r.caller as { host?: string } | undefined)?.host ?? prev?.host;
        byWin.set(r.window, { window: r.window, ts: Math.max(prev?.ts ?? 0, r.ts), ...(site ? { site } : {}), ...(host ? { host } : {}) });
      }
    } catch { /* 读失败静默降级 */ }
    return [...byWin.values()].sort((a, b) => b.ts - a.ts);
  }

  /** 近 N 天已由 optimizer 尝试过的 action（冷却期去重）。 */
  recentlyOptimizedActions(days = 14, now = Date.now()): Set<string> {
    const out = new Set<string>();
    if (!fs.existsSync(this.file)) return out;
    const cutoff = now - days * 86_400_000;
    try {
      for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
        if (!line || !line.includes("optimizer")) continue;
        let r: Record<string, unknown>;
        try { r = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (typeof r.ts !== "number" || r.ts < cutoff) continue;
        const caller = r.caller as { role?: string; fromWindow?: string } | undefined;
        if (caller?.role !== "optimizer") continue;
        if (typeof caller.fromWindow === "string" && caller.fromWindow) out.add(caller.fromWindow);
        if (typeof r.name === "string" && r.name && !r.name.startsWith("/")) out.add(r.name);
      }
    } catch { /* 读失败静默降级 */ }
    return out;
  }
}
