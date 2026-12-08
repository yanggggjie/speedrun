// request 的请求头：只从这次窗口里页面发过的请求抄（别的窗口的不能用）；同一个 endpoint 整组抄；别的 endpoint 只抄值都一样的头，每次都变的不跨 endpoint 抄（抄错了请求会被拒或静默带错头）；窗口关掉就清掉原始请求。
// run 输出的「已发出的非 GET 请求」：GET 不算，其余按 endpoint 计数，不判断有没有副作用（漏了 agent 就不知道自己真发了什么）。用最小的假依赖。
import assert from "node:assert/strict";
import { RunHost, Session } from "./host.ts";
import { RawStore } from "../record/raw.ts";

const raw = new RawStore();
const sent: Array<{ url: string; headers: Record<string, string> }> = [];
const linkTimeouts: Array<{ name: string; timeoutMs: number | undefined }> = [];
const link = {
  request: async (name: string, args: Record<string, unknown>, timeoutMs?: number) => {
    linkTimeouts.push({ name, timeoutMs });
    if (name === "goto") return { url: String(args.url), title: "t", loaded: true };
    if (name === "call") {
      if (args.fn === "quiet") return { v: { settled: true, waitedMs: 1, d: "d", n: 0 } };
      const req = (args.args as Array<{ url: string; headers: Record<string, string> }>)[0]!;
      if (args.fn === "fetch") sent.push({ url: req.url, headers: req.headers });
      return { v: { ok: true, status: req.url.includes("denied") ? 403 : 200, ct: "application/json", size: 2, text: "{}", ms: 1 } };
    }
    return {};
  },
};
const win = { acquire: async () => 1, release: () => {}, busy: () => () => {}, moved: () => {} };
const ingest = {
  beginCmd: () => ({ seq: 1, seg: 1 }), endCmd: () => {}, flush: () => {}, waitDelivered: async () => true,
  sanitizer: { url: (u: string) => ({ bareUrl: u.split("?")[0], query: {} }), body: (b: unknown) => b },
};
const host = new RunHost({ link, win, ingest, raw } as never);
const s = new Session("r-20261101-120000");
let n = 0;
const page = (key: string, endpoint: string, url: string, headers: Record<string, string>): void => { raw.put(1, `d:${++n}`, { win: key, doc: "d", endpoint, method: "GET", url, headers: { accept: "*/*", ...headers }, body: null, page: "https://www.example.com/", t: Date.now() }); };
// 别的窗口里有别的 token：不能抄
page("other-20261101-110000", "GET /api/me", "https://api.example.com/api/me", { authorization: "Bearer OTHER" });
// 这次窗口：页面加载时发了 /me 和 /feed，authorization 都一样，x-sign 每次都变
page(s.key, "GET /api/me", "https://api.example.com/api/me", { authorization: "Bearer REAL", "x-sign": "s1", "x-zse-93": "v1", "x-zse-96": "z1" });
page(s.key, "GET /api/feed", "https://api.example.com/api/feed", { authorization: "Bearer REAL", "x-sign": "s2", "x-zse-93": "v1", "x-zse-96": "z2" });
page(s.key, "GET /api/feed", "https://api.example.com/api/feed?p=2", { authorization: "Bearer REAL", "x-sign": "s3", "x-zse-93": "v1", "x-zse-96": "z3" });

await host.op(s, "request", { url: "https://api.example.com/api/feed?p=3" });
assert.equal(sent[0]!.headers.authorization, "Bearer REAL", "同一个 endpoint：整组抄它最近一次的");
assert.equal(sent[0]!.headers["x-sign"], "s3", "同一个 endpoint 的签名也抄（签名和 endpoint 绑定的站点靠这个）");
const other = await host.op(s, "request", { url: "https://api.example.com/api/save", method: "POST", json: { a: 1 } }) as { source: { skipped: string[] } };
assert.equal(sent[1]!.headers.authorization, "Bearer REAL", "别的 endpoint：值都一样的头抄这次窗口里的，不抄别的窗口的");
assert.equal(sent[1]!.headers["x-sign"], undefined, "每次都变的头不跨 endpoint 抄");
assert.equal(sent[1]!.headers["x-zse-93"], undefined, "签名族的另一半（值不变的 x-zse-93）也不抄：只带一半会被拒");
assert.deepEqual(other.source.skipped.sort(), ["x-sign", "x-zse-93", "x-zse-96"]);
await host.op(s, "request", { url: "https://api.example.com/api/y", headers: { authorization: "mine" } });
assert.equal(sent[2]!.headers.authorization, "mine", "action 里显式写的头优先");
await host.op(s, "request", { url: "https://api.example.com/api/denied" });
assert.match(host.takeRejected(s.key) ?? "", /GET \/api\/denied 被拒（403）：抄了 .*authorization.*；没抄 x-sign.*（这次窗口里每次都变.*waitRequest/, "被拒时说清楚抄了什么、没抄什么、下一步");
await host.end(s);
assert.equal(raw.inWindow(s.key).length, 0, "窗口关掉：这个窗口的原始请求清掉");
assert.equal(raw.inWindow("other-20261101-110000").length, 1, "别的窗口的不动");
sent.length = 0;
const fresh = new Session("r-20261101-130000");
await host.op(fresh, "request", { url: "https://api.example.com/api/me" });
assert.equal(sent[0]!.headers.authorization, undefined, "这次窗口里没有请求：只靠 cookie，不用别的窗口的");
const t0 = Date.now();
await host.op(fresh, "request", { url: "https://api.example.com/api/me" });
assert.ok(Date.now() - t0 < 1000, "没打开过页面：不等页面发请求（只靠 cookie 的站点不被拖慢）");
await host.op(fresh, "request", { url: "https://api.example.com/api/slow", timeout: 100_000 });
assert.equal(linkTimeouts.at(-1)?.timeoutMs, 113_000, "显式长 timeout 时扩展通道上限同步放宽，不先于 fetch 超时");

// releaseTab 只归还当前 session 的 tab，不清理窗口级 raw；end(key) 才清 raw
const sRel = new Session("r-rel-20261101-120000");
page(sRel.key, "GET /api/a", "https://api.example.com/api/a", { authorization: "Bearer KEEP" });
await host.bind(sRel, "https://api.example.com");
host.releaseTab(sRel);
assert.equal(sRel.tab, undefined);
assert.equal(raw.inWindow(sRel.key).length, 1, "releaseTab 不清窗口级原始请求");
await host.end(sRel.key);
assert.equal(raw.inWindow(sRel.key).length, 0, "end(key) 清理窗口级原始请求");

const s2 = new Session("r-20261101-140000");
host.watchSent(s2.key);
await host.op(s2, "request", { url: "https://api.example.com/v1/listItems", method: "POST", json: { page: 1 } });
await host.op(s2, "request", { url: "https://api.example.com/v1/save", method: "POST", json: { text: "hi" } });
await host.op(s2, "request", { url: "https://api.example.com/v1/save", method: "POST", json: { text: "again" } });
await host.op(s2, "request", { url: "https://api.example.com/v1/z" });
assert.deepEqual(host.takeSent(s2.key), ["POST /v1/listItems ×1", "POST /v1/save ×2"], "只看方法：查询用的 POST 也列，GET 不列");
assert.deepEqual(host.takePageSent(s2.key), [], "request() 主动发的不混入 pageSent");
const st2 = host.takeStats(s2.key)!;
assert.equal(st2.ops.req, 4, "记录 request 次数");
assert.deepEqual(host.takeSent(s2.key), [], "取过就停止统计");

// quiet：页面安静、记录都到了就立刻返回；到不齐也不超过上限（每步之后都等它，卡住就拖慢每一步）
let arrive = true;
const qHost = new RunHost({ link: { request: async (name: string, args: Record<string, unknown>) => (name === "call" && args.fn === "quiet" ? { v: { settled: true, waitedMs: 5, d: "doc", n: 4 } } : {}) }, win, ingest: { ...ingest, waitDelivered: (_t: number, _d: string, _n: number, ms: number) => new Promise((r) => (arrive ? r(true) : setTimeout(() => r(false), ms))) }, raw } as never);
const q = new Session("q-20261101-120000"); q.tab = 1;
let t1 = Date.now();
assert.equal((await qHost.quiet(q, 2000)).settled, true); assert.ok(Date.now() - t1 < 500, "到齐了立刻返回");
arrive = false; t1 = Date.now();
assert.equal((await qHost.quiet(q, 300)).settled, false); assert.ok(Date.now() - t1 < 1000, "到不齐不超过上限");

// waitRequest / waitMessage：只拿登记之后、本会话当前独占标签页里对得上的那一个；别的窗口、同窗口并发兄弟标签页、未绑定/fetchOnly 暖页、别的 endpoint、登记之前的都不算（拿错了会静默返回错误的数据）
let emit: (r: Record<string, unknown>) => void = () => {};
let emitMsg: (m: Record<string, unknown>) => void = () => {};
const wHost = new RunHost({
  link,
  win,
  ingest: {
    ...ingest,
    sanitizer: { url: (u: string) => ({ bareUrl: u }) },
    onRequest: (fn: typeof emit) => { emit = fn; return () => {}; },
    onMessage: (fn: typeof emitMsg) => { emitMsg = fn; return () => {}; },
  },
  raw,
} as never);
const w = new Session("w-20261102-120000");
w.tab = 1;
const req = (win: string, method: string, url: string, body: string, tab = 1) => ({ seq: 1, win, tab, method, url, endpoint: `${method} ${new URL(url).pathname}`, status: 200, body });
emit(req(w.key, "POST", "https://a.com/api/list", "登记之前的"));
const { id } = await wHost.op(w, "waitStart", { endpoint: "POST /api/list" }) as { id: number };
emit(req("other-window", "POST", "https://a.com/api/list", "别的窗口的"));
emit(req(w.key, "POST", "https://a.com/api/list", "同窗口别的标签页的", 2));
emit(req(w.key, "GET", "https://a.com/api/list", "方法不对"));
emit(req(w.key, "POST", "https://a.com/api/other", "endpoint 不对"));
emit(req(w.key, "POST", "https://a.com/api/list?x=1", "要的这个"));
emit(req(w.key, "POST", "https://a.com/api/list", "之后的"));
assert.equal((await wHost.op(w, "waitEnd", { id }) as { text: string }).text, "要的这个");
const { id: id2 } = await wHost.op(w, "waitStart", { endpoint: "GET /api/items/:id" }) as { id: number };
emit(req(w.key, "GET", "https://a.com/api/items/42", "带 id 的"));
assert.equal((await wHost.op(w, "waitEnd", { id: id2 }) as { text: string }).text, "带 id 的", ":id 匹配一段");
const { id: id3 } = await wHost.op(w, "waitStart", { endpoint: "POST /api/none" }) as { id: number };
emit(req(w.key, "POST", "https://a.com/api/x", ""));
emit(req(w.key, "POST", "https://a.com/api/sibling-noise", "", 2));
await assert.rejects(wHost.op(w, "waitEnd", { id: id3, timeout: 50 }), /没等到 POST \/api\/none.*POST \/api\/x/, "超时报错并列出实际发出的请求");

// 同窗口并发两个会话等同一个 endpoint：各自只收自己 tab 的响应；未绑定/fetchOnly 状态的会话不能抢走已绑定兄弟 tab 的响应
{
  const s1 = new Session("w-concurrent");
  const s2 = new Session("w-concurrent");
  const { id: c1 } = await wHost.op(s1, "waitStart", { endpoint: "GET /api/search" }) as { id: number };
  const { id: c2 } = await wHost.op(s2, "waitStart", { endpoint: "GET /api/search" }) as { id: number };
  s1.tab = 11;
  // s2 尚未绑定 tab（模拟 navigate 仍在 bind 中）或仍在 fetchOnly 暖页，此时 tab 11 发出响应，只能命中 s1，不能串台给 s2
  emit(req("w-concurrent", "GET", "https://a.com/api/search?q=rust", "rust-result", 11));
  s2.tab = 11;
  s2.fetchOnly = true;
  emit(req("w-concurrent", "GET", "https://a.com/api/search?q=warm", "warm-noise", 11));
  s2.tab = 12;
  s2.fetchOnly = false;
  emit(req("w-concurrent", "GET", "https://a.com/api/search?q=ts", "ts-result", 12));
  assert.equal((await wHost.op(s1, "waitEnd", { id: c1 }) as { text: string }).text, "rust-result", "s1 只收 tab 11 的响应");
  assert.equal((await wHost.op(s2, "waitEnd", { id: c2 }) as { text: string }).text, "ts-result", "s2 不抢 tab 11，只收自己 tab 12 的响应");

  // waitMessage 同窗口并发也按 tab 隔离
  const { id: m1 } = await wHost.op(s1, "messageStart", { url: "/ws/feed" }) as { id: number };
  const { id: m2 } = await wHost.op(s2, "messageStart", { url: "/ws/feed" }) as { id: number };
  emitMsg({ win: "w-concurrent", tab: 12, url: "wss://a.com/ws/feed", channel: "ws", data: "msg-12" });
  emitMsg({ win: "w-concurrent", tab: 11, url: "wss://a.com/ws/feed", channel: "ws", data: "msg-11" });
  assert.equal((await wHost.op(s1, "messageEnd", { id: m1 }) as { data: string }).data, "msg-11", "waitMessage s1 只收 tab 11");
  assert.equal((await wHost.op(s2, "messageEnd", { id: m2 }) as { data: string }).data, "msg-12", "waitMessage s2 只收 tab 12");

  // status=0 aborted XHR 不提前截胡 waitRequest，继续等真正完成的响应；真实 network-error 立即报明确网络错而非 not-text
  const { id: abId } = await wHost.op(s1, "waitStart", { endpoint: "GET /api/comments" }) as { id: number };
  emit({ seq: 10, win: "w-concurrent", tab: 11, method: "GET", url: "https://a.com/api/comments", endpoint: "GET /api/comments", status: 0, error: "aborted", bodyOmitted: "error" });
  emit({ seq: 11, win: "w-concurrent", tab: 11, method: "GET", url: "https://a.com/api/comments", endpoint: "GET /api/comments", status: 200, body: '{"ok":true}' });
  assert.equal((await wHost.op(s1, "waitEnd", { id: abId }) as { text: string }).text, '{"ok":true}', "aborted status=0 不误截 waitRequest");

  const { id: neId } = await wHost.op(s1, "waitStart", { endpoint: "GET /api/broken" }) as { id: number };
  emit({ seq: 12, win: "w-concurrent", tab: 11, method: "GET", url: "https://a.com/api/broken", endpoint: "GET /api/broken", status: 0, error: "network-error", bodyOmitted: "error" });
  await assert.rejects(wHost.op(s1, "waitEnd", { id: neId }), /请求失败：network-error/, "真实 network-error 报明确错误而非 not-text");
}

// 暖页框架级懒升级：robots.txt 缺 authRead Cookie / 撞跨域 SSO 302（authRedirect）时自动驱逐坏暖页并升到真实页重试；写请求不自动重发；落登录页明确报错
{
  const evicted: number[] = [];
  const gotos: string[] = [];
  let nextTab = 10;
  let tabIsWarm = new Map<number, boolean>();
  let forceLoginGoto = false;
  const eLink = {
    request: async (name: string, args: Record<string, unknown>) => {
      if (name === "goto") {
        const u = String(args.url);
        gotos.push(u);
        return { url: forceLoginGoto ? "https://passport.example.com/login" : u, title: "t", loaded: true };
      }
      if (name === "call") {
        const tabId = Number(args.tabId);
        const warm = tabIsWarm.get(tabId) === true;
        if (args.fn === "quiet") return { v: { settled: true, waitedMs: 1, d: "d", n: 0 } };
        if (args.fn === "authRead") return { v: { "q:xsrf": warm ? null : "REAL_XSRF_TOKEN" } };
        if (args.fn === "fetch") {
          const req = (args.args as Array<{ url: string; method: string }>)[0]!;
          if (req.url.includes("sso-302") && warm) return { v: { ok: false, error: "Failed to fetch", authRedirect: true } };
          if (req.url.includes("need-401") && warm) return { v: { ok: true, status: 401, ct: "application/json", size: 2, text: "{}", ms: 1 } };
          return { v: { ok: true, status: 200, ct: "application/json", size: 9, text: '{"ok":1}', ms: 1 } };
        }
      }
      return {};
    },
  };
  const eWin = {
    acquireFetch: async () => { const id = ++nextTab; tabIsWarm.set(id, true); return { tabId: id, reused: false }; },
    acquire: async () => { const id = ++nextTab; tabIsWarm.set(id, false); return id; },
    evictTab: async (id: number) => { evicted.push(id); },
    release: () => {}, busy: () => () => {}, moved: () => {},
  };
  const eIngest = {
    ...ingest,
    waitDelivered: async () => true,
    sanitizer: { ...ingest.sanitizer, register: () => {} },
  };
  const eHost = new RunHost({ link: eLink, win: eWin, ingest: eIngest, raw: new RawStore() } as never);

  // 1) authRead 在 robots.txt 暖页缺 cookie → 驱逐旧暖页、升到 warmUrl、重读并成功
  const sA = new Session("esc-a");
  const rA = await eHost.op(sA, "request", { url: "https://doc.example.com/api/info", authQuery: { xsrf: "cookie:wedoc_xsrf" }, warmUrl: "https://doc.example.com/sheet/123" }) as { status: number };
  assert.equal(rA.status, 200);
  assert.equal(evicted.length, 1, "缺 Cookie 时驱逐旧 fetchOnly 暖页");
  assert.equal(gotos.at(-1), "https://doc.example.com/sheet/123", "优先使用 action 指定的 warmUrl 升级");

  // 2) GET 撞跨域 SSO 302（authRedirect）→ 驱逐旧暖页、升到 origin/ 续期并自动重试成功
  const sB = new Session("esc-b");
  const rB = await eHost.op(sB, "request", { url: "https://app.example.com/api/sso-302" }) as { status: number };
  assert.equal(rB.status, 200);
  assert.equal(gotos.at(-1), "https://app.example.com/", "未指定 warmUrl 时默认升级到 origin/");

  // 3) 非 GET（无 retryOnAuth）撞 authRedirect → 续期但不自动重发写请求
  const sC = new Session("esc-c");
  await assert.rejects(
    eHost.op(sC, "request", { url: "https://app.example.com/api/sso-302", method: "POST", json: { x: 1 } }),
    /未自动重发/,
    "非只读请求撞 SSO 跳转时只续期不自动重发",
  );

  // 4) 升级打开真实页后停在登录页 → 立即报错并给出 LOGIN_HINT
  forceLoginGoto = true;
  const sD = new Session("esc-d");
  await assert.rejects(
    eHost.op(sD, "request", { url: "https://app.example.com/api/need-401" }),
    /需要登录（https:\/\/passport\.example\.com\/login）/,
    "升级后落到登录页直接停下请用户登录",
  );

  // 5) 暖页打开失败（robots.txt 撞错误页/超时）或池中暖页 executeScript 报权限错 → 自动升级到真实页并重试成功
  forceLoginGoto = false;
  let failAcquireFetch = true;
  const eLink2 = {
    request: async (name: string, args: Record<string, unknown>) => {
      if (name === "call" && args.fn === "fetch") {
        const tabId = Number(args.tabId);
        if (tabIsWarm.get(tabId) === true) {
          throw new Error('Cannot access contents of url "chrome-extension://test/". Extension manifest must request permission to access this host.');
        }
      }
      return eLink.request(name, args);
    },
  };
  const quarantinedOrigins = new Set<string>();
  let acquireFetchCalls = 0;
  const eWin2 = {
    ...eWin,
    isWarmQuarantined: (origin: string) => quarantinedOrigins.has(origin),
    quarantineWarm: (origin: string) => { quarantinedOrigins.add(origin); },
    acquireFetch: async () => {
      acquireFetchCalls++;
      if (failAcquireFetch) throw new Error("暖页 https://err.example.com/robots.txt 未就绪：Frame with ID 0 is showing error page");
      return eWin.acquireFetch();
    },
  };
  const eHost2 = new RunHost({ link: eLink2, win: eWin2, ingest: eIngest, raw: new RawStore() } as never);
  const sE = new Session("esc-e");
  const rE = await eHost2.op(sE, "request", { url: "https://err.example.com/api/env" }) as { status: number };
  assert.equal(rE.status, 200, "robots.txt 暖页打开失败时自动升级到 origin/ 并成功");
  assert.equal(gotos.at(-1), "https://err.example.com/");
  assert.equal(acquireFetchCalls, 1);

  // 同站点第二次独立请求：命中隔离表，0 次尝试 robots.txt 直接走 origin/
  const sE2 = new Session("esc-e2");
  const rE2 = await eHost2.op(sE2, "request", { url: "https://err.example.com/api/env" }) as { status: number };
  assert.equal(rE2.status, 200);
  assert.equal(acquireFetchCalls, 1, "已隔离的 origin 不再重复撞 robots.txt");

  failAcquireFetch = false;
  const sF = new Session("esc-f");
  const rF = await eHost2.op(sF, "request", { url: "https://stale-warm.example.com/api/data" }) as { status: number };
  assert.equal(rF.status, 200, "暖页 executeScript 抛权限错（未发出 fetch）时自动升级到 origin/ 并成功");
  assert.equal(gotos.at(-1), "https://stale-warm.example.com/");
}

// 点击遮挡 / disabled 硬失败：默认不发出 CDP input；传 force: true 才放行；hover 不拦截
{
  let sentInputs = 0;
  let pointRes: Record<string, unknown> = { x: 10, y: 20, target: { tag: "button", text: "提交" }, loc: { role: "button", name: "提交" }, covered: '<div#overlay> "Cookie 遮罩层"' };
  const cLink = {
    request: async (name: string, args: Record<string, unknown>) => {
      if (name === "tabs") return { tabs: [{ tabId: 31, url: "https://a.com/", title: "A" }] };
      if (name === "call" && args.fn === "point") return { v: pointRes };
      if (name === "input") { sentInputs++; return {}; }
      return {};
    },
  };
  const cHost = new RunHost({ link: cLink, win, ingest, raw } as never);
  const cs = new Session("click-guard");
  cs.tab = 31;
  cs.origin = "https://a.com";

  await assert.rejects(cHost.op(cs, "input", { action: "left_click", ref: "ref_1" }), /被 <div#overlay>.*遮挡，未发送点击/, "被遮挡时拒绝发送点击");
  assert.equal(sentInputs, 0, "被遮挡时绝对不发 CDP input");

  await cHost.op(cs, "input", { action: "left_click", ref: "ref_1", force: true });
  assert.equal(sentInputs, 1, "传 force: true 时放行点击");

  await cHost.op(cs, "input", { action: "hover", ref: "ref_1" });
  assert.equal(sentInputs, 2, "hover 不被遮挡策略拦截");

  pointRes = { x: 10, y: 20, target: { tag: "button", text: "禁用" }, disabled: true };
  await assert.rejects(cHost.op(cs, "input", { action: "left_click", ref: "ref_2" }), /已被禁用（disabled），未发送点击/, "disabled 按钮拒绝点击");
  assert.equal(sentInputs, 2, "disabled 时绝对不发 CDP input");

  await cHost.op(cs, "input", { action: "left_click", ref: "ref_2", force: true });
  assert.equal(sentInputs, 3, "disabled 传 force: true 时放行");
}

// 机制 1：Frame 0 removed 暖页自愈 + 只读 navigating 重试 + 网络不可达熔断 + 429 跨调用冷却
{
  let fetchAttempts = 0;
  let readAttempts = 0;
  let warmTabSeq = 70;
  let unreachableUntil = 0;
  let rateLimited = 0;
  const oWin = {
    acquire: async () => ++warmTabSeq,
    acquireFetch: async () => ({ tabId: ++warmTabSeq, reused: false }),
    release: () => {},
    moved: () => {},
    busy: () => () => {},
    removeTab: () => {},
    evictTab: async () => {},
    originUnreachableMs: (origin: string) => (origin === "https://dead.example.com" && unreachableUntil > Date.now() ? unreachableUntil - Date.now() : 0),
    markOriginUnreachable: (origin: string, ttl: number) => { if (origin === "https://dead.example.com") unreachableUntil = Date.now() + ttl; },
    originCooldownMs: () => 0,
    noteOriginRateLimit: (_origin: string, ms: number) => { rateLimited = ms; },
  };
  const oLink = {
    request: async (name: string, args: Record<string, unknown>) => {
      if (name === "call" && args.fn === "fetch") {
        fetchAttempts++;
        if (fetchAttempts === 1) throw new Error("Frame with ID 0 was removed.");
        if (fetchAttempts === 3) return { v: { ok: true, status: 429, text: "slow down", size: 9, ms: 5 } };
        return { v: { ok: true, status: 200, text: '{"ok":1}', size: 8, ms: 5 } };
      }
      if (name === "call" && args.fn === "pageText") {
        readAttempts++;
        if (readAttempts === 1) throw new Error("页面没有返回结果：页面在跳转（navigating）");
        return { v: { url: "https://a.com/", title: "OK", text: "hello", total: 5 } };
      }
      if (name === "goto" && String(args.url).includes("dead.example.com")) {
        throw new Error("页面加载失败（浏览器错误页，可能是网络不可达）：https://dead.example.com/");
      }
      return {};
    },
  };
  const oHost = new RunHost({ link: oLink, win: oWin, ingest, raw } as never);
  const s1 = new Session("heal-frame");
  const r1 = await oHost.op(s1, "request", { url: "https://ok.example.com/api/1" }) as { status: number };
  assert.equal(r1.status, 200, "纯 HTTP 暖页遇 Frame with ID 0 was removed 自动驱逐重建重试 1 次成功");
  assert.equal(fetchAttempts, 2);

  // 429 响应反写跨调用冷却水位
  const r429 = await oHost.op(s1, "request", { url: "https://ok.example.com/api/2" }) as { status: number };
  assert.equal(r429.status, 429);
  assert.equal(rateLimited, 3_000, "429 自动写入 OriginState 冷却水位");

  // 只读 pageText 遇 navigating 短退避重试 1 次成功
  const s2 = new Session("heal-nav");
  s2.tab = 99; s2.origin = "https://a.com";
  const txt = await oHost.op(s2, "get_page_text", {}) as { text: string };
  assert.equal(txt.text, "hello", "只读操作遇 navigating 自动退避重试成功");
  assert.equal(readAttempts, 2);

  // 不可达站点一旦标记熔断，后续请求立即快失败
  oWin.markOriginUnreachable("https://dead.example.com", 60_000);
  await assert.rejects(oHost.op(new Session("dead-1"), "request", { url: "https://dead.example.com/api" }), /刚刚网络不可达/, "熔断期内立即快失败");

  // forceEscalate: true（HTTP 200 业务鉴权过期回调触发的强制续期）会驱逐旧暖页、走 warmUrl 升级并重发成功
  let escGotos: string[] = [];
  let escEvicted = 0;
  const fLink = {
    request: async (name: string, args: Record<string, unknown>) => {
      if (name === "tabs") return { tabs: [{ tabId: 88, url: "https://biz.example.com/app", title: "App" }] };
      if (name === "goto") { escGotos.push(String(args.url)); return { url: String(args.url), title: "App" }; }
      if (name === "call" && args.fn === "quiet") return { v: { d: 0, n: 0 } };
      if (name === "call" && args.fn === "fetch") return { v: { ok: true, status: 200, text: '{"code":0}', size: 10, ms: 5 } };
      return {};
    },
  };
  const fWin = {
    ...win,
    evictTab: async () => { escEvicted++; },
    acquire: async () => 88,
    acquireFetch: async () => 87,
  };
  const fIngest = { ...ingest, waitDelivered: async () => true };
  const fHost = new RunHost({ link: fLink, win: fWin, ingest: fIngest, raw } as never);
  const sForce = new Session("force-esc");
  sForce.tab = 87; sForce.origin = "https://biz.example.com"; sForce.fetchOnly = true;
  const rForce = await fHost.op(sForce, "request", { url: "https://biz.example.com/api/sql", warmUrl: "https://biz.example.com/sql", forceEscalate: true }) as { status: number };
  assert.equal(rForce.status, 200, "forceEscalate 强制升级续期后请求成功");
  assert.equal(escEvicted, 1, "forceEscalate 驱逐旧暖页");
  assert.equal(escGotos[0], "https://biz.example.com/sql", "forceEscalate 优先使用 warmUrl");
}
console.log("host selfcheck ok");
