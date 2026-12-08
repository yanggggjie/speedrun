import type { WindowLog } from "../record/windowlog.ts";
import { Session, type RunHost } from "../browser/host.ts";

/** 一个 debug 窗口最多这么多次页面操作（防止失控地翻页面）。 */
export const DEBUG_MAX_OPS = 200;
/** debug 窗口这么久没有任何操作就关掉 speedrun 组（日志目录保留）。 */
export const DEBUG_IDLE_MS = 30 * 60_000;

export type ClosedReason = "cmd" | "idle" | "restart" | "tab-closed";
export type DebugMode = "debug" | "test";

/**
 * 一个 debug 或 test 窗口：按窗口名（<名>）与 mode 查找，无需预先存在 action 文件；id 是窗口和日志目录的 key（<名>-<年月日>-<时分秒>）。
 * close、空闲太久、daemon 重启、扩展重连、标签组被关掉时关闭并更新 meta.json（open: false, closedBy）。
 */
export type DebugWindow = {
  id: string;
  mode: DebugMode;
  compose: string;
  site: string;
  url: string;
  title: string;
  cursor: number;
  ops: number;
  open: boolean;
  createdAt: number;
  lastActive: number;
  closedBy?: ClosedReason;
  closedAt?: number;
  page?: PageSignals;
  apiUrl?: string;
  trace?: { until: number; paths: string[] };
  /** 是否已在中途步骤提示过未沉淀（边沿触发：首次与关窗提示，中间步骤不刷屏）。 */
  distillPrompted?: boolean;
};

/** 页面函数快照给观察的信号：页面主体是不是 canvas、页面接口的线索；fresh 是这次观察还没说过。 */
export type PageSignals = { canvas: boolean; api: string[]; dir: string; fresh: boolean };

export type DebugDeps = { log: WindowLog; host: Pick<RunHost, "op" | "end">; win: { isOpen(key: string, tabId?: number): boolean | Promise<boolean>; dispose(key: string): Promise<void> } };

/** 窗口没开时给 agent 的说明。 */
export const notOpen = (name: string, mode: DebugMode = "debug"): string =>
  `${name} 的 ${mode} 窗口没开（没打开过，或者 close、空闲 ${DEBUG_IDLE_MS / 60_000} 分钟、daemon 重启、扩展重连、标签页被关掉）：spr ${mode} ${name} navigate <网址|tab 号> 打开`;

const slotKey = (name: string, mode: DebugMode): string => `${mode}:${name}`;

/**
 * debug 窗口的登记：只记开着的窗口（和它的页面 Session）。关掉的从这里删掉，目录里的日志和 meta.json 保留。
 */
export class DebugWindows {
  private readonly d: DebugDeps;
  private readonly map = new Map<string, DebugWindow>();
  private readonly names = new Map<string, string>();
  private readonly sessions = new Map<string, Session>();
  /** 正在执行命令的窗口名：同一个窗口一次只跑一条命令。 */
  private readonly running = new Set<string>();

  constructor(deps: DebugDeps) { this.d = deps; }
  private get log(): WindowLog { return this.d.log; }

  /** daemon 启动时把上次异常退出或重启遗留的 open: true 窗口收尾标为 restart，避免 meta.json 永远停在 open: true。 */
  closeStaleMeta(now = Date.now()): void {
    for (const kind of ["debug", "test"] as const) {
      for (const id of this.log.listWindows(kind)) {
        if (this.map.has(id)) continue;
        const meta = this.log.readMeta(id);
        if (meta && meta.open === true) {
          this.log.writeMeta(id, { ...meta, open: false, closedBy: "restart", closedAt: now });
        }
      }
    }
  }

  /** 扩展断开重连时，旧组失效，内存里的窗口全部按 restart 收尾。 */
  forgetAll(reason: ClosedReason = "restart"): void {
    const now = Date.now();
    for (const w of [...this.map.values()]) {
      this.sessions.delete(w.id);
      w.open = false;
      w.closedBy = reason;
      w.closedAt = now;
      this.save(w);
    }
    this.map.clear();
    this.names.clear();
  }

  claim(name: string, mode: DebugMode = "debug"): boolean {
    const k = slotKey(name, mode);
    if (this.running.has(k)) return false;
    this.running.add(k);
    return true;
  }

  release(name: string, mode: DebugMode = "debug"): void { this.running.delete(slotKey(name, mode)); }

  /** 开一个新的 debug 或 test 窗口（登记、建目录、写 meta）。 */
  create(info: { compose: string; site: string; url: string; mode?: DebugMode }, now = Date.now()): DebugWindow {
    const mode: DebugMode = info.mode ?? "debug";
    const id = this.log.freshName(info.compose, now);
    const w: DebugWindow = { id, mode, compose: info.compose, site: info.site, url: info.url, title: "", cursor: this.log.lastSeq(), ops: 0, open: false, createdAt: now, lastActive: now };
    this.map.set(id, w);
    this.names.set(slotKey(info.compose, mode), id);
    this.log.openWindow(id, mode, w);
    return w;
  }

  get(id: string): DebugWindow | undefined { return this.map.get(id); }

  of(name: string, mode: DebugMode = "debug"): DebugWindow | undefined {
    const id = this.names.get(slotKey(name, mode));
    return id === undefined ? undefined : this.map.get(id);
  }

  save(w: DebugWindow): void {
    const old = this.log.readMeta(w.id);
    this.log.writeMeta(w.id, { ...(old ?? {}), ...w, kind: w.mode });
  }

  forOp(name: string, counted = true, mode: DebugMode = "debug"): DebugWindow | { error: string; usage: boolean } {
    const w = this.of(name, mode);
    if (!w) return { error: notOpen(name, mode), usage: true };
    if (counted && w.ops >= DEBUG_MAX_OPS) {
      return { error: `${name} 的 ${mode} 窗口已经操作了 ${DEBUG_MAX_OPS} 次，多半在原地打转：先停下看清楚卡在哪。登录失效就按观察里的提示请用户登录；确实还要接着做，spr ${mode} ${name} close 后重新 navigate`, usage: false };
    }
    return w;
  }

  session(id: string): Session | undefined { return this.sessions.get(id); }

  /** 获取或创建 debug/test 窗口的 Session（不强行 navigate 页面，供 request / 首条 steps 直接建窗）。 */
  async ensureSession(w: DebugWindow): Promise<Session> {
    let sess = this.sessions.get(w.id);
    if (sess) {
      if (sess.tab !== undefined && !(await this.d.win.isOpen(w.id, sess.tab))) {
        await this.close(w, "tab-closed");
        throw new Error(notOpen(w.compose, w.mode));
      }
      return sess;
    }
    sess = new Session(w.id);
    this.sessions.set(w.id, sess);
    w.open = true;
    return sess;
  }

  async page(w: DebugWindow): Promise<{ sess: Session; opened?: { url: string; title: string } }> {
    let sess = this.sessions.get(w.id);
    if (sess) {
      if (sess.tab !== undefined && await this.d.win.isOpen(w.id, sess.tab)) return { sess };
      await this.close(w, "tab-closed");
      throw new Error(notOpen(w.compose, w.mode));
    }
    sess = new Session(w.id);
    this.sessions.set(w.id, sess);
    const res = (await this.d.host.op(sess, "navigate", { url: w.url || `https://${w.site}/` })) as { url: string; title: string };
    w.open = true;
    w.url = res.url;
    w.title = res.title;
    return { sess, opened: res };
  }

  /** 扩展上报某标签页被关闭：若是当前窗口的主标签页，立即收尾 meta 与剩余子标签页。 */
  onTabClosed(key: string, tabId: number): void {
    const w = this.map.get(key);
    const sess = this.sessions.get(key);
    if (!w || !sess || sess.tab !== tabId) return;
    void this.close(w, "tab-closed").catch(() => {});
  }

  /** 关掉 speedrun 组，同步更新 meta.json（open: false, closedBy）；日志目录保留（test 窗口按需在命令层清盘）。 */
  async close(w: DebugWindow, reason: ClosedReason = "cmd"): Promise<void> {
    const sess = this.sessions.get(w.id);
    this.sessions.delete(w.id);
    if (sess) await this.d.host.end(sess);
    await this.d.win.dispose(w.id);
    w.open = false;
    w.closedBy = reason;
    w.closedAt = Date.now();
    this.save(w);
    this.map.delete(w.id);
    const sk = slotKey(w.compose, w.mode);
    if (this.names.get(sk) === w.id) this.names.delete(sk);
  }

  opened(): DebugWindow[] { return [...this.map.values()].filter((w) => w.open); }

  idle(now = Date.now(), idleMs = DEBUG_IDLE_MS): DebugWindow[] { return this.opened().filter((w) => now - w.lastActive >= idleMs); }

  list(mode?: DebugMode): DebugWindow[] {
    const all = [...this.map.values()].reverse();
    return mode ? all.filter((w) => w.mode === mode) : all;
  }
}
