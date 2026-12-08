import type { ExtensionLink } from "./extension.ts";
import { FETCH_POOL_MAX, FETCH_POOL_TTL_MS, TAB_IDLE_MS } from "../utils/constants.ts";
import { sleep } from "../utils/async.ts";

type TabEntry = {
  /** 所属作用域；在跨 run 暖页池里闲置时为 null（winOf 返回 user，不写日志）。 */
  scope: WindowScope | null;
  origin: string | undefined;
  poolable: boolean;
  /** 纯 HTTP request() 暖页（仅 robots.txt，从未 navigate 业务页）：同窗口内支持多路复用，run 结束后归还跨 run 暖页池。 */
  fetchOnly: boolean;
  leased: boolean;
  ops: number;
  lastActive: number;
  detached: boolean;
  /** 归还到跨 run 暖页池的时间（仅 scope === null 时有值）。 */
  pooledAt?: number;
};

/** 单个 agent 窗口（一次 run 或一个 debug 窗口）的作用域：持有统一的关闭信号与状态。 */
export class WindowScope {
  readonly key: string;
  private readonly controller = new AbortController();
  closed = false;
  constructor(key: string) { this.key = key; }
  get signal(): AbortSignal { return this.controller.signal; }
  abort(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort(new Error(`窗口 ${this.key} 已关闭`));
  }
}

function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("窗口已关闭"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("窗口已关闭"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

/** 站点级运行态（纯内存，随 daemon 启停清零）：统一管理暖页隔离、网络不可达熔断与跨调用 429/461 冷却水位。 */
type OriginState = {
  warmQuarantineUntil?: number;
  unreachableUntil?: number;
  cooldownUntil?: number;
};

/**
 * speedrun 窗口：agent 干活的地方。所有 tab 都在 Chrome 顶部全局唯一的黄色折叠「speedrun」组里（组纯做 UI 收纳，由扩展自治）；
 * daemon 只围绕 WindowScope 与 tabId 管理归属与生命周期。两种窗口，key 就是窗口的名字：
 * debug 窗口（key 是窗口 id，如 zhihu-vote-20261101-130245）run 之后也保留，agent 显式关或空闲太久才关；run 窗口（key 是 run 的名字）一次 run 一个，跑完就关（dispose）。
 * 页面自己开出来的子标签页按 opener 继承所属的 WindowScope。
 * 后台标签页靠调试器渲染；单 tab 闲置 TAB_IDLE_MS 没有操作就发 idleTab 解除附着（不吃 CPU，没有附着时横幅也会消失），下次操作扩展自动重新附着。
 * daemon 重启（或扩展链路重连）一切归零：扩展在新建连接时自己清场遗留组。
 */
export class AgentWindows {
  private readonly link: Pick<ExtensionLink, "request">;
  private readonly scopes = new Map<string, WindowScope>();
  private readonly closedKeys = new Set<string>();
  private readonly tabs = new Map<number, TabEntry>();
  /** 同窗口同 origin 的单飞开暖页去重：并发 10 个 request() 只开 1 个 robots.txt 标签页。 */
  private readonly openingFetch = new Map<string, Promise<number>>();
  /** 站点运行态大脑（origin → 隔离/熔断/冷却时间戳），不落盘，TTL 到期后自动恢复。 */
  private readonly originStates = new Map<string, OriginState>();
  private idler: ReturnType<typeof setInterval> | undefined;
  private readonly tabIdleMs: number;
  private readonly fetchPoolTtlMs: number;
  private readonly fetchPoolMax: number;
  private readonly warmWaitMs: number;

  constructor(link: Pick<ExtensionLink, "request">, opts: { tabIdleMs?: number; fetchPoolTtlMs?: number; fetchPoolMax?: number; warmWaitMs?: number } = {}) {
    this.link = link;
    this.tabIdleMs = opts.tabIdleMs ?? TAB_IDLE_MS;
    this.fetchPoolTtlMs = opts.fetchPoolTtlMs ?? FETCH_POOL_TTL_MS;
    this.fetchPoolMax = opts.fetchPoolMax ?? FETCH_POOL_MAX;
    this.warmWaitMs = opts.warmWaitMs ?? 12_000;
  }

  private scopeOf(key: string): WindowScope {
    if (this.closedKeys.has(key)) throw new Error(`窗口 ${key} 已关闭`);
    let scope = this.scopes.get(key);
    if (!scope) {
      scope = new WindowScope(key);
      this.scopes.set(key, scope);
    }
    return scope;
  }

  /** 返回窗口对应的中止信号（用于中止在途页面操作）。 */
  signalOf(key: string): AbortSignal | undefined { return this.scopes.get(key)?.signal; }

  isAgentTab(tab: number): boolean { return this.tabs.has(tab); }

  /** 标签页所在的窗口（debug 窗口的 id、run 窗口的名字）；池中闲置或不在管理表里的返回 user（不写日志）。 */
  winOf(tab: number): string {
    const e = this.tabs.get(tab);
    return e && e.scope && !e.scope.closed ? e.scope.key : "user";
  }

  /** 页面自己开出来的子标签页：只要 opener 属于某个活跃窗口，就归入同一 WindowScope。 */
  adopt(tab: number, opener: number | undefined): void {
    if (opener === undefined || this.tabs.has(tab)) return;
    const parent = this.tabs.get(opener);
    if (!parent || !parent.scope || parent.scope.closed) return;
    this.tabs.set(tab, {
      scope: parent.scope,
      origin: undefined,
      poolable: false,
      fetchOnly: false,
      leased: false,
      ops: 0,
      lastActive: Date.now(),
      detached: false,
    });
    this.arm();
  }

  /** 扩展通知标签页已关闭：即时从内存表移除，避免继续操作已死 tabId。 */
  removeTab(tab: number): void {
    this.tabs.delete(tab);
    if (this.tabs.size === 0 && this.idler) { clearInterval(this.idler); this.idler = undefined; }
  }

  /** 窗口（以及可选的主标签页）是否仍活着。 */
  isOpen(key: string, tabId?: number): boolean {
    const scope = this.scopes.get(key);
    if (!scope || scope.closed) return false;
    if (tabId !== undefined) return this.tabs.get(tabId)?.scope === scope;
    for (const e of this.tabs.values()) if (e.scope === scope) return true;
    return false;
  }

  private originState(origin: string): OriginState {
    let st = this.originStates.get(origin);
    if (!st) {
      st = {};
      this.originStates.set(origin, st);
    }
    return st;
  }

  private pruneOriginIfEmpty(origin: string, st: OriginState): void {
    if (st.warmQuarantineUntil === undefined && st.unreachableUntil === undefined && st.cooldownUntil === undefined) {
      this.originStates.delete(origin);
    }
  }

  isWarmQuarantined(origin: string, now = Date.now()): boolean {
    const st = this.originStates.get(origin);
    if (!st || st.warmQuarantineUntil === undefined) return false;
    if (now >= st.warmQuarantineUntil) { st.warmQuarantineUntil = undefined; this.pruneOriginIfEmpty(origin, st); return false; }
    return true;
  }

  quarantineWarm(origin: string, ttlMs = 10 * 60_000): void {
    this.originState(origin).warmQuarantineUntil = Date.now() + ttlMs;
  }

  /** 整站刚撞浏览器错误页（网络/DNS/TLS 不可达）时的短熔断剩余毫秒；到期自动恢复试探。 */
  originUnreachableMs(origin: string, now = Date.now()): number {
    const st = this.originStates.get(origin);
    if (!st || st.unreachableUntil === undefined) return 0;
    if (now >= st.unreachableUntil) { st.unreachableUntil = undefined; this.pruneOriginIfEmpty(origin, st); return 0; }
    return st.unreachableUntil - now;
  }

  markOriginUnreachable(origin: string, ttlMs = 60_000): void {
    this.originState(origin).unreachableUntil = Date.now() + ttlMs;
  }

  clearOriginUnreachable(origin: string): void {
    const st = this.originStates.get(origin);
    if (!st || st.unreachableUntil === undefined) return;
    st.unreachableUntil = undefined;
    this.pruneOriginIfEmpty(origin, st);
  }

  /** 跨调用共享的 429/461 限流冷却剩余毫秒。 */
  originCooldownMs(origin: string, now = Date.now()): number {
    const st = this.originStates.get(origin);
    if (!st || st.cooldownUntil === undefined) return 0;
    if (now >= st.cooldownUntil) { st.cooldownUntil = undefined; this.pruneOriginIfEmpty(origin, st); return 0; }
    return st.cooldownUntil - now;
  }

  noteOriginRateLimit(origin: string, waitMs = 3_000): void {
    const clamped = Math.max(1_500, Math.min(20_000, Math.round(waitMs)));
    const until = Date.now() + clamped;
    const st = this.originState(origin);
    if ((st.cooldownUntil ?? 0) < until) st.cooldownUntil = until;
  }

  /**
   * 拿一个纯 HTTP request() 暖页（origin/robots.txt）：
   * 1. 同窗口已有同源 fetchOnly 暖页 → 直接多路复用（并发 10 个子调用共享 1 个 tab，0ms）；
   * 2. 同窗口同源正在开暖页 → 单飞复用同一个 Promise；
   * 3. 跨 run 暖页池里有干净的同源暖页 → 原子认领归入本窗口（0ms，零建 tab）；
   * 4. 否则新开 1 个 robots.txt 暖页并等待脚本就位。
   */
  async acquireFetch(origin: string, key: string): Promise<{ tabId: number; reused: boolean }> {
    const scope = this.scopeOf(key);
    for (const [id, e] of this.tabs) {
      if (e.scope === scope && e.fetchOnly && e.origin === origin) {
        e.lastActive = Date.now();
        e.detached = false;
        this.arm();
        return { tabId: id, reused: true };
      }
    }
    const flightKey = `${key}\0${origin}`;
    const inflight = this.openingFetch.get(flightKey);
    if (inflight) {
      const tabId = await raceAbort(inflight, scope.signal);
      return { tabId, reused: true };
    }
    // 尝试从跨 run 暖页池原子认领（干净的 robots.txt 页，raw 已由上一次 run 清空）
    const now = Date.now();
    for (const [id, e] of this.tabs) {
      if (e.scope === null && e.fetchOnly && e.origin === origin && (e.pooledAt === undefined || now - e.pooledAt < this.fetchPoolTtlMs)) {
        e.scope = scope;
        e.pooledAt = undefined;
        e.lastActive = now;
        e.detached = false;
        this.arm();
        return { tabId: id, reused: true };
      }
    }
    const openP = (async () => {
      const id = await this.openFreshTab(origin, key, scope, { blank: false, fetchOnly: true });
      return id;
    })();
    this.openingFetch.set(flightKey, openP);
    try {
      const tabId = await openP;
      return { tabId, reused: false };
    } finally {
      if (this.openingFetch.get(flightKey) === openP) this.openingFetch.delete(flightKey);
    }
  }

  /** 拿一个独占页面标签页：有同源空闲池 tab 直接复用；否则新开空白页（blank: true）或 origin/robots.txt 暖页（blank: false）。 */
  async acquire(origin: string | undefined, key: string, opts: { blank?: boolean } = {}): Promise<number> {
    const scope = this.scopeOf(key);
    if (origin !== undefined) {
      for (const [id, e] of this.tabs) {
        if (e.scope === scope && e.poolable && !e.fetchOnly && !e.leased && e.origin === origin) {
          e.leased = true;
          e.lastActive = Date.now();
          e.detached = false;
          this.arm();
          return id;
        }
      }
    }
    return this.openFreshTab(origin, key, scope, { blank: opts.blank === true, fetchOnly: false });
  }

  private async openFreshTab(origin: string | undefined, key: string, scope: WindowScope, opts: { blank: boolean; fetchOnly: boolean }): Promise<number> {
    const warm = origin !== undefined && !opts.blank;
    const openArgs = warm ? { url: `${origin}/robots.txt` } : {};
    const openP = this.link.request("openTab", openArgs) as Promise<{ tabId: number }>;
    // 即使调用方因 scope abort 提前返回，openTab 真落成时也要立刻关掉，不留孤儿 tab
    const guarded = openP.then((r) => {
      if (scope.closed || this.closedKeys.has(key)) void this.link.request("closeTab", { tabId: r.tabId }).catch(() => {});
      return r;
    });
    const res = await raceAbort(guarded, scope.signal);
    if (scope.closed || this.closedKeys.has(key)) {
      void this.link.request("closeTab", { tabId: res.tabId }).catch(() => {});
      throw new Error(`窗口 ${key} 已关闭`);
    }
    this.tabs.set(res.tabId, {
      scope,
      origin: warm ? origin : undefined,
      poolable: true,
      fetchOnly: opts.fetchOnly,
      leased: !opts.fetchOnly,
      ops: 0,
      lastActive: Date.now(),
      detached: false,
    });
    this.arm();
    if (warm) {
      const ready = await this.waitScript(res.tabId, this.warmWaitMs, scope.signal);
      if (scope.closed || this.closedKeys.has(key)) {
        this.tabs.delete(res.tabId);
        void this.link.request("closeTab", { tabId: res.tabId }).catch(() => {});
        throw new Error(`窗口 ${key} 已关闭`);
      }
      if (!ready.ok) {
        this.tabs.delete(res.tabId);
        void this.link.request("closeTab", { tabId: res.tabId }).catch(() => {});
        if (/showing error page|chrome-error:/i.test(ready.error ?? "")) this.quarantineWarm(origin);
        throw new Error(`暖页 ${origin}/robots.txt 未就绪：${ready.error || "页面脚本未在超时内注入"}`);
      }
    }
    return res.tabId;
  }

  /** 暖页面只要页面脚本就位就行（几十毫秒），不等页面加载完。前 200ms 密轮询以压低冷启等待；遇浏览器错误页立即快失败，绝不静默返回未就绪的 about:blank tab。 */
  private async waitScript(tab: number, ms = 12_000, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
    const t0 = Date.now();
    const deadline = t0 + ms;
    let lastErr = "";
    while (Date.now() < deadline && !signal?.aborted) {
      try {
        await this.link.request("call", { tabId: tab, fn: "ping", args: [] });
        return { ok: true };
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
        if (/showing error page|chrome-error:/i.test(lastErr)) return { ok: false, error: lastErr };
        await sleep(Date.now() - t0 < 200 ? 20 : 50);
      }
    }
    return { ok: false, error: lastErr || `等待暖页超时（${Math.round(ms / 1000)}s）` };
  }

  /** 标签页导航到别的站点之后，池里记的 origin 要跟着改。 */
  moved(tab: number, origin: string): void { const e = this.tabs.get(tab); if (e) e.origin = origin; }

  release(tab: number): void {
    const e = this.tabs.get(tab);
    if (e) { e.leased = false; e.lastActive = Date.now(); this.arm(); }
  }

  /** 在这个标签页上做一次操作：期间该标签页不算闲置。返回结束时调用的函数。 */
  busy(tab: number): () => void {
    const e = this.tabs.get(tab);
    if (!e || (e.scope && e.scope.closed)) return () => {};
    e.ops++;
    e.lastActive = Date.now();
    e.detached = false;
    this.arm();
    let done = false;
    return () => { if (done) return; done = true; e.ops = Math.max(0, e.ops - 1); e.lastActive = Date.now(); };
  }

  /** 单个标签页闲置超过 tabIdleMs 就解除调试器附着；跨 run 暖页池超 TTL 的直接关闭，让空组自动消失。 */
  async idle(now = Date.now()): Promise<number> {
    let n = 0;
    const expired: number[] = [];
    for (const [tabId, e] of [...this.tabs]) {
      if (e.scope === null) {
        if (e.pooledAt !== undefined && now - e.pooledAt >= this.fetchPoolTtlMs) {
          this.tabs.delete(tabId);
          expired.push(tabId);
          continue;
        }
      } else if (e.scope.closed) {
        continue;
      }
      if (e.detached || e.ops > 0 || now - e.lastActive < this.tabIdleMs) continue;
      e.detached = true;
      await this.link.request("idleTab", { tabId }).catch(() => {});
      n++;
    }
    if (expired.length) await Promise.all(expired.map((tabId) => this.link.request("closeTab", { tabId }).catch(() => {})));
    if (this.tabs.size === 0 && this.idler) { clearInterval(this.idler); this.idler = undefined; }
    return n;
  }

  /** 主动驱逐指定标签页（如失效的 fetchOnly 暖页），立即关闭并不再归还跨 run 暖页池。 */
  async evictTab(tab: number): Promise<void> {
    if (!this.tabs.has(tab)) return;
    this.removeTab(tab);
    await this.link.request("closeTab", { tabId: tab }).catch(() => {});
  }

  async close(tab: number): Promise<void> {
    this.removeTab(tab);
    await this.link.request("closeTab", { tabId: tab }).catch(() => {});
  }

  private readonly closedListeners = new Set<(key: string) => void>();
  /** 一个 key 的窗口关了（dispose，或 forget 忘掉全部）：同步通知，用来收尾挂在这个窗口下的状态。 */
  onClosed(fn: (key: string) => void): void { this.closedListeners.add(fn); }
  private closed(key: string): void { for (const fn of this.closedListeners) { try { fn(key); } catch { /* 收尾出错不影响关窗口 */ } } }

  /** 关掉跨 run 暖页池里所有闲置暖页（daemon 退出时调用，不留空组）。 */
  async disposePool(): Promise<void> {
    const ids: number[] = [];
    for (const [id, e] of this.tabs) {
      if (e.scope === null) {
        ids.push(id);
        this.tabs.delete(id);
      }
    }
    if (this.tabs.size === 0 && this.idler) { clearInterval(this.idler); this.idler = undefined; }
    await Promise.all(ids.map((tabId) => this.link.request("closeTab", { tabId }).catch(() => {})));
  }

  /** 关掉一个 key 作用域下的全部页面标签页，并中止所有在途操作；干净的纯 fetchOnly 暖页按 TTL/上限归还暖页池。 */
  async dispose(key: string): Promise<void> {
    this.closedKeys.add(key);
    if (this.closedKeys.size > 500) this.closedKeys.delete(this.closedKeys.values().next().value!);
    const scope = this.scopes.get(key);
    if (scope) {
      scope.abort();
      this.scopes.delete(key);
    }
    this.closed(key);
    const toClose: number[] = [];
    const now = Date.now();
    // 已有池中同 origin 集合，确保每个 origin 至多保留 1 个暖页
    const pooledOrigins = new Set<string>();
    for (const e of this.tabs.values()) if (e.scope === null && e.origin) pooledOrigins.add(e.origin);
    for (const [id, e] of this.tabs) {
      if (e.scope?.key !== key) continue;
      if (e.fetchOnly && e.origin && this.fetchPoolTtlMs > 0 && this.fetchPoolMax > 0 && !pooledOrigins.has(e.origin)) {
        e.scope = null;
        e.leased = false;
        e.ops = 0;
        e.pooledAt = now;
        e.lastActive = now;
        pooledOrigins.add(e.origin);
      } else {
        toClose.push(id);
        this.tabs.delete(id);
      }
    }
    // 超过暖页池上限时淘汰最旧的池化暖页
    const pooled = [...this.tabs.entries()].filter(([, e]) => e.scope === null).sort((a, b) => (a[1].pooledAt ?? 0) - (b[1].pooledAt ?? 0));
    while (pooled.length > this.fetchPoolMax) {
      const [oldId] = pooled.shift()!;
      this.tabs.delete(oldId);
      toClose.push(oldId);
    }
    if (this.tabs.size === 0 && this.idler) { clearInterval(this.idler); this.idler = undefined; }
    await Promise.all(toClose.map((tabId) => this.link.request("closeTab", { tabId }).catch(() => {})));
  }

  private arm(): void {
    if (!this.idler && this.tabs.size > 0) {
      this.idler = setInterval(() => {
        void this.idle().catch(() => {});
        if (this.tabs.size === 0 && this.idler) { clearInterval(this.idler); this.idler = undefined; }
      }, 5_000);
      this.idler.unref();
    }
  }

  /** 链路断开或 daemon 退出时调用。 */
  forget(): void {
    const keys = new Set<string>([...this.scopes.keys(), ...[...this.tabs.values()].map((e) => e.scope?.key).filter((k): k is string => !!k)]);
    for (const scope of this.scopes.values()) scope.abort();
    for (const key of keys) this.closed(key);
    this.scopes.clear();
    this.tabs.clear();
    this.openingFetch.clear();
    this.closedKeys.clear();
    if (this.idler) { clearInterval(this.idler); this.idler = undefined; }
  }
}
