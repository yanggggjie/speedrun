// action 与 spr run -e 运行：每次 run 新开一个 run 窗口、跑完就关、互不排队；draft 真跑成功交给命令层变成 verified；
// blocked 直接拒绝；action 嵌套最多 2 层且共用窗口；spr run -e 支持单表达式、多语句与 spr/helpers/* 导入，且禁止直接操作页面；
// @timeout 与进程退出取消（signal）生效。
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ActionRunner, trimError, type Outcome, type RunWindows } from "./runner.ts";
import { syncActionLib } from "./actions.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "speedrun-runner-"));
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
const actionDir = path.join(root, "action"), libDir = path.join(root, "lib"), helpersDir = path.join(root, "helpers");
const dir = path.join(actionDir, "example.com");
fs.mkdirSync(dir, { recursive: true });
syncActionLib(libDir);
fs.writeFileSync(path.join(helpersDir, "fmt.js"), `export const wrap = (s) => "[" + s + "]";\n`);
fs.writeFileSync(path.join(dir, "echo.js"), `/**\n * @description 回显\n * @status draft\n * @param v 值\n */\nimport { sleep } from "spr";\nimport { wrap } from "spr/helpers/fmt.js";\nexport default async (params) => { await sleep(120); return { v: params.v, wrapped: wrap(params.v) }; };\n`);

const host = {
  op: async (s: { inlineOnly?: boolean; tab?: number; origin?: string }, op: string) => {
    if (s.inlineOnly) throw new Error("spr run -e 里只能调用 action(\"名字\", 参数) 和 sleep(ms)，不能直接操作页面或发 request");
    if (op === "navigate") { s.tab ??= 1; s.origin = "https://example.com"; return { url: "https://example.com/", title: "t" }; }
    throw new Error("不该碰页面");
  },
  releaseTab: (s: { tab?: number; origin?: string }) => { s.tab = undefined; s.origin = undefined; },
  end: async () => {},
  watchSent: () => {},
  takeSent: () => [],
  takePageSent: () => [],
  takeStats: () => ({ perf: { openMs: 0, navMs: 0, reqMs: 0, domMs: 0 }, ops: { nav: 0, req: 0, dom: 0, eval: 0 } }),
  takeDialogs: () => [],
  failureShot: async (s: { tab?: number }) => (s.tab !== undefined ? { url: "https://example.com/fail", title: "fail", screenshot: `/tmp/shot-${s.tab}.png` } : undefined),
  takeRejected: () => undefined,
};
const opened: string[] = [], closed: string[] = [];
let n = 0;
const windows: RunWindows = { open: (label) => { const key = `${label}-${++n}`; opened.push(key); return key; }, close: async (key) => { closed.push(key); }, shotFile: (key) => path.join(root, `${key}-shot`), failureFile: (key) => path.join(root, key) };
const runner = new ActionRunner(host as never, { actionDir }, windows);
const plain = (o: Outcome) => { const { runWindow: _w, drafts: _d, sent: _x, pageSent: _p, dialogs: _g, calls: _c, perf: _pf, ops: _op, ...rest } = o; return rest; };

// 单步直跑 draft action，且 spr/helpers/* 软链导入生效
const a = await runner.runAction("echo", { v: "1" });
assert.deepEqual(plain(a), { status: "success", result: { v: "1", wrapped: "[1]" } }, "draft action 直接跑且支持 spr/helpers/*");
assert.equal(a.runWindow, "echo-1"); assert.deepEqual(closed, ["echo-1"], "跑完就关");
assert.deepEqual(a.drafts, [path.join(dir, "echo.js")], "真跑成功的 draft 交给命令层变成 verified");

// @param 带类型转换与校验
fs.writeFileSync(path.join(dir, "typed.js"), `/**\n * @description 类型\n * @status verified\n * @param n:number 数\n * @param on?:boolean 开关\n */\nexport default async (params) => ({ sum: params.n + 1, on: params.on });\n`);
assert.deepEqual(plain(await runner.runAction("typed", { n: "20", on: "true" })), { status: "success", result: { sum: 21, on: true } });
const bad = await runner.runAction("typed", { n: "x" });
assert.ok(bad.status === "failure" && bad.code === "param" && /要是数字/.test(bad.error));

// 两个 run 并行各开各的窗口
const t0 = Date.now();
const both = await Promise.all([runner.runAction("echo", { v: "a" }), runner.runAction("echo", { v: "b" })]);
assert.deepEqual(both.map((x) => x.status), ["success", "success"]);
assert.notEqual(both[0]!.runWindow, both[1]!.runWindow);
assert.ok(Date.now() - t0 < 260, "不同的 run 同时跑，不排队");
assert.equal(opened.length, closed.length);

// blocked 直接拒绝，不开窗口
fs.writeFileSync(path.join(dir, "never.js"), "/**\n * @description 写不出来\n * @status blocked\n * @note network 无响应体，DOM 读不到\n */\n");
const before = opened.length;
const never = await runner.runAction("never", {});
assert.ok(never.status === "failure" && never.code === "blocked" && /写不出来的 action.*@note/.test(never.error));
assert.equal(opened.length, before, "拒绝的不开窗口");

// action 嵌套调用：允许最多 2 层（step2 -> echo），共用窗口；第 3 层和自递归被拒绝
fs.writeFileSync(path.join(dir, "step2.js"), `/**\n * @status draft\n * @param v 值\n */\nimport { action } from "spr";\nexport default async ({ v }) => { const r = await action("echo", { v }); return r.v + r.v; };\n`);
const nestedOk = await runner.runAction("step2", { v: "k" });
assert.deepEqual(plain(nestedOk), { status: "success", result: "kk" });
assert.equal(nestedOk.calls?.length, 1);
assert.ok(nestedOk.drafts?.includes(path.join(dir, "step2.js")) && nestedOk.drafts?.includes(path.join(dir, "echo.js")));

fs.writeFileSync(path.join(dir, "step3.js"), `/**\n * @status verified\n */\nimport { action } from "spr";\nexport default async () => action("step2", { v: "z" });\n`);
const tooDeep = await runner.runAction("step3", {});
assert.ok(tooDeep.status === "failure" && tooDeep.code === "usage" && /最多 2 层/.test(tooDeep.error), "超过 2 层被拒");

fs.writeFileSync(path.join(dir, "selfloop.js"), `/**\n * @status verified\n */\nimport { action } from "spr";\nexport default async () => action("selfloop", {});\n`);
const loopErr = await runner.runAction("selfloop", {});
assert.ok(loopErr.status === "failure" && loopErr.code === "usage" && /递归/.test(loopErr.error), "自递归被拒");

// spr run -e（runInline）：支持单表达式、多语句 + spr/helpers/*，共用 1 个窗口，禁止直接碰页面，跑完不留临时文件
const winBeforeInline = opened.length;
const inlineExpr = await runner.runInline(`Promise.all(["x", "y"].map(v => action("step2", { v })))`);
assert.deepEqual(plain(inlineExpr), { status: "success", result: ["xx", "yy"] }, "单表达式自动 return，且内部可调 2 层 action");
assert.equal(opened.length, winBeforeInline + 1, "整个 runInline 共用 1 个 run 窗口");

const inlineImport = await runner.runInline(`import { wrap } from "spr/helpers/fmt.js";\nconst r = await action("typed", { n: 5 });\nreturn wrap(r.sum);`);
assert.deepEqual(plain(inlineImport), { status: "success", result: "[6]" }, "支持顶层 import spr/helpers/* 与多语句 return");

const inlineNav = await runner.runInline(`import { navigate } from "spr";\nawait navigate("https://example.com/");`);
assert.ok(inlineNav.status === "failure" && inlineNav.code === "usage" && /不能直接操作页面/.test(inlineNav.error), "run -e 里直接碰页面被拒");
const inlineUnimported = await runner.runInline(`await request({ url: "https://example.com/api" });`);
assert.ok(inlineUnimported.status === "failure" && inlineUnimported.code === "usage" && /不能直接操作页面/.test(inlineUnimported.error), "run -e 里未写 import 直接调 request/navigate 也统一拦成 usage");
assert.deepEqual(fs.readdirSync(root).filter((f) => f.startsWith(".inline-")), [], "跑完不留临时文件");

// 超时与进程退出取消（signal）；被 .catch() 捕获的子 action 失败不污染外层 timeout 的 code
const slowInline = await runner.runInline(`await sleep(3000); return 1;`, { timeoutMs: 800 });
assert.ok(slowInline.status === "failure" && slowInline.code === "timeout" && /超过 1 秒/.test(slowInline.error));
const caughtThenTimeout = await runner.runInline(`await action("nobody", {}).catch(() => null); await sleep(3000); return 1;`, { timeoutMs: 800 });
assert.equal(caughtThenTimeout.status, "failure");
assert.equal(caughtThenTimeout.code, "timeout", "已捕获的子失败不覆盖后续 timeout 错误码");
assert.equal(caughtThenTimeout.failedAction, undefined, "timeout 不误挂已捕获的 failedAction");

const ac = new AbortController();
setTimeout(() => ac.abort(), 100);
const t1 = Date.now();
const cancelled = await runner.runInline(`await sleep(5000); return 1;`, { signal: ac.signal });
assert.ok(cancelled.status === "failure" && cancelled.code === "cancelled" && Date.now() - t1 < 2000, "取消后立刻结束");

// 报错只留用户文件的帧
const t = trimError("Error: 坏了", "Error: 坏了\n    at Module.default (file:///u/action/x.com/a.js:7:3)\n    at async file:///u/src/run/worker.ts:9:18", ["/u/action/"]);
assert.equal(t.text, "Error: 坏了\nat Module.default (file:///u/action/x.com/a.js:7:3)");
assert.equal(t.at, "/u/action/x.com/a.js:7");

const gone = await runner.runAction("nobody", {});
assert.ok(gone.status === "failure" && gone.code === "not-defined" && /nobody is not defined/.test(gone.error));

// Promise.all 并发嵌套 action()：各自独立 session + releaseTab，串行可复用，失败截图抢占保留首张
let seqTab = 500;
const leasedTabs = new Set<number>();
const poolTabs: number[] = [];
const shotsTaken: number[] = [];
const poolHost = {
  ...host,
  op: async (s: { inlineOnly?: boolean; tab?: number; origin?: string }, op: string, args: Record<string, unknown>) => {
    if (s.inlineOnly) throw new Error("spr run -e 里只能调用 action(\"名字\", 参数) 和 sleep(ms)，不能直接操作页面或发 request");
    if (op === "navigate") {
      if (s.tab === undefined) {
        const reused = poolTabs.pop();
        s.tab = reused ?? seqTab++;
        leasedTabs.add(s.tab);
      }
      s.origin = "https://example.com";
      return { url: String(args.url ?? "https://example.com/"), title: "t" };
    }
    if (op === "request") {
      if (s.tab === undefined) { s.tab = seqTab++; leasedTabs.add(s.tab); }
      throw new Error("boom-req");
    }
    throw new Error("unexpected op");
  },
  releaseTab: (s: { tab?: number; origin?: string }) => {
    if (s.tab !== undefined) { leasedTabs.delete(s.tab); poolTabs.push(s.tab); }
    s.tab = undefined; s.origin = undefined;
  },
  failureShot: async (s: { tab?: number }) => {
    if (s.tab === undefined) return undefined;
    shotsTaken.push(s.tab);
    return { url: "https://example.com/fail", title: "fail", screenshot: `/tmp/shot-${s.tab}.png` };
  },
};
const poolRunner = new ActionRunner(poolHost as never, { actionDir }, windows);
fs.writeFileSync(path.join(dir, "nav-ok.js"), `/**\n * @status verified\n * @param id 值\n */\nimport { navigate, sleep } from "spr";\nexport default async ({ id }) => { await navigate("https://example.com/" + id); await sleep(40); return id; };\n`);
const conc = await poolRunner.runInline(`const a = await Promise.all([action("nav-ok", { id: "1" }), action("nav-ok", { id: "2" })]); const c = await action("nav-ok", { id: "3" }); return [...a, c];`);
assert.deepEqual(plain(conc), { status: "success", result: ["1", "2", "3"] });
assert.equal(leasedTabs.size, 0, "并发 + 串行跑完后所有 tab 均已归还");
assert.equal(poolTabs.length, 2, "并发开了 2 张 tab，第 3 次串行复用池中空闲 tab");

fs.writeFileSync(path.join(dir, "nav-fail.js"), `/**\n * @status verified\n * @param ms:number 延迟\n */\nimport { navigate, sleep } from "spr";\nexport default async ({ ms }) => { await navigate("https://example.com/bad"); await sleep(ms); throw new Error("bad-" + ms); };\n`);
poolTabs.length = 0; shotsTaken.length = 0;
const concFail = await poolRunner.runInline(`return Promise.all([action("nav-fail", { ms: 10 }), action("nav-fail", { ms: 60 })]);`);
assert.equal(concFail.status, "failure");
assert.equal(shotsTaken.length, 1, "并发失败只抢占拍一次截图");
assert.equal(concFail.hasNavigated, true);
assert.ok(concFail.page?.screenshot?.includes("shot-"), "外层保留失败子 action 的截图");
assert.equal(leasedTabs.size, 0, "失败后并发 tab 也全部归还");

fs.writeFileSync(path.join(dir, "req-only-fail.js"), `/**\n * @status verified\n */\nimport { request } from "spr";\nexport default async () => request({ url: "https://example.com/api/x" });\n`);
const reqOnlyFail = await poolRunner.runAction("req-only-fail", {});
assert.equal(reqOnlyFail.status, "failure");
assert.equal(reqOnlyFail.hasNavigated, false, "未调 navigate 时 hasNavigated 为 false");

// 裸箭头函数传入 -e：0ms 直接报 usage，不静默返回 null
const arrowFail = await poolRunner.runInline(`async ({ request }) => { return await request({ url: "https://example.com" }); }`);
assert.equal(arrowFail.status, "failure");
assert.equal(arrowFail.code, "usage", "裸箭头函数直接拦截为 usage");

// 单 sub-call timeoutMs 覆盖 + 超时保留已完成子调用摘要
const subTo = await poolRunner.runInline(`const a = await action("nav-ok", { id: "fast" }); try { await action("nav-ok", { id: "slow" }, { timeoutMs: 15 }); } catch (e) { return { a, err: e.message }; }`);
assert.equal(subTo.status, "success");
assert.equal((subTo.result as { a: string; err: string }).a, "fast");
assert.match((subTo.result as { err: string }).err, /超过/);

// batch() 自动注入 -e：有界并发复用 tab、默认单条错隔离、命中 461/429 自动重试且带共享冷却、支持 failFast
poolTabs.length = 0;
const batchPool = await poolRunner.runInline(`return batch(["a", "b", "c", "d", "e"], id => action("nav-ok", { id }), { concurrency: 2 })`);
assert.equal(batchPool.status, "success");
assert.deepEqual(
  (batchPool.result as Array<{ ok: boolean; value: string; index: number }>).map((x) => [x.index, x.ok, x.value]),
  [[0, true, "a"], [1, true, "b"], [2, true, "c"], [3, true, "d"], [4, true, "e"]],
  "batch 按原始顺序返回每条结果",
);
assert.equal(poolTabs.length, 2, "concurrency=2 最多开 2 张 tab，后 3 条复用暖 tab");

const batchRetry = await poolRunner.runInline(`
  const tries = new Map();
  return batch(["ok1", "flaky", "fatal"], async (k) => {
    const n = (tries.get(k) || 0) + 1;
    tries.set(k, n);
    if (k === "flaky" && n === 1) throw new Error("HTTP 461 检测到异常访问");
    if (k === "fatal") throw new Error("HTTP 400 bad param");
    return k + "#" + n;
  }, { concurrency: 2, retry: 1, backoffMs: 100 });
`);
assert.equal(batchRetry.status, "success");
const br = batchRetry.result as Array<{ ok: boolean; value?: string; error?: string }>;
assert.equal(br[0]!.ok && br[0]!.value, "ok1#1");
assert.equal(br[1]!.ok && br[1]!.value, "flaky#2", "461 自动退避重试成功");
assert.equal(br[2]!.ok, false, "非限流 400 不重试，且单条隔离不拖垮整批");
assert.match(br[2]!.error ?? "", /400 bad param/);

const batchFailFast = await poolRunner.runInline(`return batch([1, 2], async (x) => { if (x === 2) throw new Error("boom"); return x * 10; }, { concurrency: 2, failFast: true })`);
assert.equal(batchFailFast.status, "failure", "failFast: true 遇错即抛");
assert.match(batchFailFast.error, /boom/);

// 机制 4：参数无损大小写归一化、name:type ? 可选容错、run() 误写预检
fs.writeFileSync(path.join(dir, "case-param.js"), `/**
 * @status verified
 * @param bizId 业务 ID
 * @param includeTools:boolean ? 是否含工具详情
 */
export default async ({ bizId, includeTools = false }) => ({ bizId, includeTools });
`);
const normOk = await poolRunner.runAction("case-param", { bizid: "42" });
assert.equal(normOk.status, "success", "大小写不敏感无歧义归一且兼容 :boolean ? 可选标记");
assert.deepEqual(normOk.result, { bizId: "42", includeTools: false });

const badUnknown = await poolRunner.runAction("case-param", { bizid: "42", query: "x" });
assert.equal(badUnknown.status, "failure");
assert.equal(badUnknown.code, "param", "绝不猜测同义词，未知参数仍 fail-loud 为 param");

const runMistake = await poolRunner.runInline(`return run("case-param", { bizId: "1" })`);
assert.equal(runMistake.status, "failure");
assert.equal(runMistake.code, "usage", "误写 run() 在入口即拦截为 usage");
assert.match(runMistake.error, /action\("名字", 参数\)/);

const runInString = await poolRunner.runInline(`return action("case-param", { bizId: "run(1)" })`);
assert.equal(runInString.status, "success", "字符串字面量里的 run( 不误判为误写 run()");
assert.deepEqual(runInString.result, { bizId: "run(1)", includeTools: false });

console.log("runner selfcheck ok");
