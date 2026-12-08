// 命令层：参数解析，以及用假的 daemon 能力端到端跑 debug / run（直跑 action 与 -e 内联组合）。
// 守住关键约束：debug 无需预先建文件、同站已有 action 自动提示、观察按游标不漏不重、有未覆盖请求时提示派发 distiller（已标 @from 或 distiller 角色时不重复提示）、
// 关窗与重启遗留 meta.json 同步更新 open: false + closedBy、run -e 代码脱敏进 invocations.jsonl、debug list 不污染 name。
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DebugWindows } from "../debug/windows.ts";
import { Session } from "../browser/host.ts";
import { actionSummary, duplicateActions, resolveAction } from "../run/actions.ts";
import { parseUrl } from "../utils/url.ts";
import { runCommand, type Ctx } from "./index.ts";
import { diffPageBrief, parseComputer } from "./debug.ts";
import { EndpointIndex } from "../record/endpoints.ts";
import { Ingestor, type PageMsg } from "../record/ingest.ts";
import { InvocationLog } from "../record/invocations.ts";
import { RawStore } from "../record/raw.ts";
import { WindowLog } from "../record/windowlog.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "speedrun-cmd-"));
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));

// ---- 参数解析 ----
const ok = (args: string[], o = {}) => { const r = parseComputer(args, o); assert.ok("cmd" in r, JSON.stringify(r)); return r.cmd; };
const bad = (args: string[], o = {}) => { const r = parseComputer(args, o); assert.ok("error" in r, JSON.stringify(r)); return r.error; };
assert.deepEqual(ok(["left_click", "120", "340.5"]), { action: "left_click", x: 120, y: 340.5 });
assert.deepEqual(ok(["right_click", "1", "2"], { modifiers: "Cmd+shift" }), { action: "right_click", x: 1, y: 2, mods: { cmd: true, shift: true } });
assert.deepEqual(ok(["left_click_drag", "10", "20", "300", "400"]), { action: "left_click_drag", sx: 10, sy: 20, x: 300, y: 400 });
assert.deepEqual(ok(["type", "你好", "世界"]), { action: "type", text: "你好 世界" });
assert.deepEqual(ok(["key", "cmd+a", "Backspace"], { repeat: "3" }), { action: "key", keys: "cmd+a Backspace", repeat: 3 });
assert.deepEqual(ok(["scroll", "500", "400", "down", "50"]), { action: "scroll", x: 500, y: 400, direction: "down", amount: 10 });
assert.deepEqual(ok(["scroll", "500", "400", "up"]), { action: "scroll", x: 500, y: 400, direction: "up", amount: 3 });
assert.deepEqual(ok(["zoom", "0", "0", "200", "100"], { scale: "0.5" }), { action: "zoom", region: [0, 0, 200, 100], scale: 0.5 });
assert.match(bad(["left_click", "@e12"]), /用法：spr debug <名> computer left_click <x> <y>/);
assert.match(bad(["scroll", "500", "400", "bottom"]), /up\|down\|left\|right/);
assert.match(bad(["key", "Enter"], { repeat: "101" }), /--repeat/);
assert.match(bad(["left_click", "1", "2"], { modifiers: "hyper" }), /不认识的修饰键/);
assert.match(bad(["zoom", "100", "100", "50", "50"]), /左上角和右下角/);
assert.match(bad(["wait", "30"]), /最多 10 秒/);
assert.ok(!bad(["wait", "30"]).includes("坐标取自截图"), "wait 用法报错不拼无关的坐标说明");
assert.ok(!bad(["type"]).includes("坐标取自截图"), "type 用法报错不拼无关的坐标说明");
assert.match(bad(["click", "1", "2"]), /computer 的 action 是/);
assert.equal(parseUrl("blob:https://example.com/abc-123").bareUrl, "blob:https://example.com/abc-123", "blob URL 不双拼 origin+pathname");
assert.deepEqual(ok(["left_click"], { ref: "ref_12" }), { action: "left_click", ref: "ref_12" });
assert.deepEqual(ok(["left_click"], { find: "提交" }), { action: "left_click", find: "提交" });
assert.deepEqual(ok(["left_click_drag"], { ref: "ref_1", to: "ref_2" }), { action: "left_click_drag", ref: "ref_1", toRef: "ref_2" });
assert.deepEqual(ok(["scroll", "down", "2"], { ref: "ref_3" }), { action: "scroll", ref: "ref_3", direction: "down", amount: 2 });
assert.match(bad(["left_click", "1", "2"], { ref: "ref_1" }), /--ref ref_N/);
assert.match(bad(["left_click"], { ref: "ref_1", find: "提交" }), /二选一/);
assert.match(bad(["left_click"], { ref: "e12" }), /--ref 要写成 ref_数字/);

// ---- 假的 daemon 能力 ----
const log = new WindowLog({ root });
log.open();
const invFile = path.join(root, "invocations.jsonl");
const invocations = new InvocationLog(invFile);
const raw = new RawStore();
const index = new EndpointIndex({ dir: log.dir, flushMs: 5 });
const WINS: Record<number, string> = {};
const ingest = new Ingestor(log, { aliasKey: "k", raw, index, winOf: (tab) => WINS[tab] ?? "user" });
const page = "https://www.x.com/home";
const net = (t: number, over: Record<string, unknown>): PageMsg => ({ k: "net", t, tab: 20, page, via: "fetch", method: "GET", status: 200, ct: "application/json", ms: 10, ...over }) as PageMsg;
const tabs = [
  { tabId: 7, windowId: 1, groupId: -1, active: true, url: page, title: "用户的", status: "complete" },
  { tabId: 20, windowId: 1, groupId: 5, speedrun: true, active: false, url: page, title: "示例", status: "complete" },
];
let inputs = 0;
let lastInputPayload: Record<string, unknown> | undefined;
let findHandler: ((a: Record<string, unknown>) => { more: number; items: unknown[] }) | undefined;
const host = {
  op: async (s: Session, name: string, a: Record<string, unknown>) => {
    WINS[20] = s.key;
    s.tab = 20; s.origin = "https://www.x.com";
    if (name === "navigate") {
      ingest.endCmd(ingest.beginCmd(20, Date.now(), "navigate", page, undefined, "x.com"), { detail: { ok: true } });
      ingest.handleBatch([net(Date.now(), { id: 1, rid: "p:1", url: "https://www.x.com/api/feed", body: "{\"items\":[]}", size: 12, at: 10 })]);
      return { url: page, title: "示例" };
    }
    if (name === "find" && findHandler) return findHandler(a);
    if (name === "screenshot") {
      return { data: Buffer.from("fakejpg").toString("base64"), mime: "image/jpeg", w: 800, h: 600, vw: 800, vh: 600 };
    }
    if (name === "get_page_text") {
      return { url: page, title: "示例", source: "body", total: 10, text: "示例正文内容测试文本" };
    }
    if (name === "eval") {
      return { echoedSrc: a.src };
    }
    if (name === "request") {
      return { status: 200, ct: "application/json", size: 15, ms: 12, text: '{"items":[1,2]}', finalUrl: String(a.url), source: { from: [], copied: [], skipped: [], auth: [], authQuery: [] } };
    }
    if (name === "input") {
      lastInputPayload = a;
      const ref = ingest.beginCmd(20, Date.now(), String(a.action), "x", undefined, "x.com");
      const n = 100 + inputs++;
      ingest.handleBatch([net(Date.now() + 20, { id: n, rid: `p:${n}`, method: "POST", url: "https://www.x.com/api/answers/12345678/voters", reqHeaders: { "x-xsrftoken": "XSRF-REAL-0123456789", "x-zse-96": "2.0_SIGN" }, reqBody: "{\"type\":\"up\"}", body: "{\"ok\":1}", size: 8 })]);
      ingest.endCmd(ref, { detail: { ok: true } });
      return { ok: true, loc: { role: "button", name: "赞同" }, settle: { settled: true, waitedMs: 100 } };
    }
    throw new Error(`没有预期的操作 ${name}`);
  },
  end: async (s: Session) => { s.tab = undefined; },
  quiet: async () => { ingest.flush(); return { settled: true, waitedMs: 1 }; },
  authSnapshot: async () => ({ cookie: { _xsrf: "XSRF-REAL-0123456789" }, local: {}, session: {}, meta: {} }),
};
let nextOutcome: Record<string, unknown> = {};
const runner = {
  runAction: async (name: string, params: Record<string, unknown>) => ({ status: "success", result: { name, params }, ...nextOutcome }),
  runInline: async (code: string) => ({ status: "success", result: { codeLen: code.length }, calls: [{ name: "vote", ms: 5, status: "success" }], ...nextOutcome }),
};
const win = { isAgentTab: (t: number) => t === 20, winOf: (t: number) => WINS[t] ?? "user", isOpen: async () => true, dispose: async () => {}, busy: () => () => {} };
const debug = new DebugWindows({ log, host, win });
const ctx = {
  ensureExtension: async () => {},
  tabs: async () => tabs,
  host, runner, win, debug, ingest, raw, log, index, invocations,
  daemon: () => ({ extension: true, pid: process.pid }),
} as unknown as Ctx;
const run = (...argv: string[]) => runCommand(argv, ctx, { cwd: "/tmp/proj", caller: { host: "claude", session: "s-abc123", role: "main" } });
const seqsIn = (text: string): number[] => [...text.matchAll(/#(\d+) (?:GET|POST)/g)].map((m) => Number(m[1]));

const actions = path.join(log.dir, "x.com");
fs.mkdirSync(actions, { recursive: true });
const writeAction = (name: string, head = " * @status draft"): void => fs.writeFileSync(path.join(actions, `${name}.js`), `/**\n${head}\n */\n`);

assert.equal((await run("nope")).code, 3);
assert.equal((await run("resume", "AS-123")).code, 3, "resume 命令已移除");
assert.equal((await run("debug", "BAD_NAME", "navigate", page)).code, 3, "窗口名只允许小写字母数字和 -");
assert.equal((await run("debug", "flow", "read_page")).code, 3, "窗口没开时报错");
assert.equal((await run("debug", "flow", "navigate", "back")).code, 3, "没有窗口时不能 back");
assert.equal((await run("debug", "flow", "navigate", "ftp://x")).code, 3, "只接受 http(s) 和 tab 号");

// 先放一个同站已有 action：打开 debug 窗口时不要求存在 flow.js，且自动提示同站已有 action
writeAction("x-existing", " * @status verified\n * @param q 搜索词");
const opened = await run("debug", "flow", "navigate", page);
assert.equal(opened.code, 0, opened.stdout);
assert.match(opened.stdout, /^ok debug 窗口已打开：flow/);
assert.match(opened.stdout, /同站已有 action（x\.com）：x-existing\(q\)/, "自动提示同站已有 action 防漏复用");
const id = debug.of("flow")!.id;
assert.match(id, /^flow-\d{8}-\d{6}$/);
assert.match(opened.stdout, /未沉淀窗口：.*继承当前强模型.*distiller\.md/, "有未覆盖请求时给出沉淀提示且要求继承强模型不降级");
const first = seqsIn(opened.stdout);
assert.equal(first.length, 1);

// 观察按游标不重复
assert.deepEqual(seqsIn((await run("debug", "flow", "computer", "wait", "0.1")).stdout), []);

// 页面操作自动附带观察 + 请求头信号脱敏
const clicked = await run("debug", "flow", "computer", "left_click", "100", "200");
const second = seqsIn(clicked.stdout);
assert.equal(second.length, 1); assert.ok(second[0]! > first[0]!);
assert.match(clicked.stdout, /请求头：.*x-xsrftoken 样本太少 ← cookie _xsrf/);
assert.ok(!clicked.stdout.includes("XSRF-REAL-0123456789"), "输出里没有 auth 头的真值");

// 并发串行保护
const [earlier, later] = await Promise.all([run("debug", "flow", "computer", "wait", "0.2"), run("debug", "flow", "computer", "wait", "0.1")]);
assert.equal(earlier.code, 0);
assert.equal(later.code, 1); assert.match(later.stdout, /上一条命令还没结束/);

// 当 distiller 已经为该窗口写出了带 @from <id> 的 action，或调用方是 distiller 角色时，不再重复出沉淀提示
assert.ok(!(await runCommand(["debug", "flow", "computer", "wait", "0.1"], ctx, { caller: { role: "distiller" } })).stdout.includes("未沉淀窗口"), "distiller 自己不弹提示");
writeAction("vote", ` * @status draft\n * @from ${id}`);
assert.ok(!(await run("debug", "flow", "computer", "wait", "0.1")).stdout.includes("未沉淀窗口"), "已有 @from <窗口id> 的 action 后不再提示未沉淀");

// spr run 直接跑 action（draft 跑通变 verified）+ spr run -e 内联运行
assert.equal((await run("run", "missing")).code, 3);
log.openWindow("vote-20261101-120000", "run", { action: "vote" });
nextOutcome = {
  runWindow: "vote-20261101-120000",
  drafts: [path.join(actions, "vote.js")],
  sent: ["POST /api/answers/:id/voters ×1"],
  pageSent: ["POST /ffs/e ×2"],
  perf: { openMs: 12, navMs: 80, reqMs: 15, domMs: 0 },
  ops: { nav: 1, req: 1, dom: 0, eval: 0 },
};
const ran = await run("run", "vote");
assert.equal(ran.code, 0, ran.stdout);
assert.equal(actionSummary(path.join(actions, "vote.js")).status, "verified", "draft 直跑成功变成 verified");
assert.match(ran.stdout, /已变成 verified：vote/);
assert.match(ran.stdout, /已发出的非 GET 请求：\n  POST \/api\/answers\/:id\/voters ×1/);
assert.match(ran.stdout, /页面触发的非 GET 请求：\n  POST \/ffs\/e ×2/);

// spr run -e：内联代码里的秘密字面量在 invocations.jsonl 里被脱敏，普通代码可读；--timeout 写在 -e 前也能正确记 name="-e"
log.openWindow("inline-20261101-120100", "run", { action: "-e" });
nextOutcome = { runWindow: "inline-20261101-120100", drafts: [] };
const inlineRan = await run("run", "--timeout", "30", "-e", `return action("vote", { token: "SUPERSECRET123456", id: "42" })`);
assert.equal(inlineRan.code, 0, inlineRan.stdout);

// spr run --output / --json / 大结果紧凑截断预览
{
  const bigPayload = { total: 50, items: Array.from({ length: 50 }, (_, i) => ({ id: i, text: "x".repeat(600) })) };
  log.openWindow("big-20261101-120200", "run", { action: "vote" });
  nextOutcome = { runWindow: "big-20261101-120200", drafts: [], result: bigPayload };

  const outFile = path.join(root, "sub", "out.json");
  const withOut = await run("run", "vote", "--output", outFile);
  assert.equal(withOut.code, 0, withOut.stdout);
  assert.match(withOut.stdout, /结果已写入：.*out\.json.*对象 keys: \[total, items\(50\)\]/);
  assert.ok(withOut.stdout.length < 600, "--output 时 stdout 保持极简，不倾倒大 JSON");
  assert.deepEqual(JSON.parse(fs.readFileSync(outFile, "utf8")), bigPayload, "--output 写入完整 JSON");

  const withJson = await run("run", "vote", "--json");
  assert.equal(withJson.code, 0, withJson.stdout);
  const parsedJson = JSON.parse(withJson.stdout) as { ok: boolean; name: string; result: typeof bigPayload; window: string };
  assert.equal(parsedJson.ok, true);
  assert.equal(parsedJson.name, "vote");
  assert.equal(parsedJson.result.items.length, 50);

  const withBoth = await run("run", "vote", "--json", "-o", outFile);
  assert.equal(withBoth.code, 0, withBoth.stdout);
  const parsedBoth = JSON.parse(withBoth.stdout) as { ok: boolean; outputFile: string; result?: unknown; summary: string };
  assert.equal(parsedBoth.outputFile, outFile);
  assert.equal(parsedBoth.result, undefined, "--json + --output 时 stdout 不重复带巨大 result");

  const truncOut = await run("run", "vote");
  assert.equal(truncOut.code, 0, truncOut.stdout);
  assert.match(truncOut.stdout, /已省略：一共 \d+ 字，对象 keys: \[total, items\(50\)\]/);
  assert.ok(truncOut.stdout.length < 4000, "超 20KB 截断预览收敛至 ~3KB，不再灌 20KB 废字符进上下文");
  nextOutcome = {};
}

// spr ls 与 INDEX.md：一跳拿到 action 名和参数签名；not-defined 附相似推荐
const lsRes = await run("ls", "vote");
assert.equal(lsRes.code, 0, lsRes.stdout);
assert.match(lsRes.stdout, /x\.com \| vote \|/);
assert.ok(fs.existsSync(path.join(log.dir, "INDEX.md")), "spr ls 生成 INDEX.md");
const typoRes = await run("run", "votes");
assert.equal(typoRes.code, 3);
assert.match(typoRes.stdout, /相近 action/);
assert.match(typoRes.stdout, /x\.com \| vote \|/);

// 跨站重名 action 明确报歧义（不静默遮蔽），同时支持 <site>/<name> 精确指定
const otherSite = path.join(log.dir, "y.com");
fs.mkdirSync(otherSite, { recursive: true });
fs.writeFileSync(path.join(otherSite, "vote.js"), `/**\n * @status verified\n */\n`);
assert.deepEqual(duplicateActions(log.dir), [{ name: "vote", sites: ["x.com", "y.com"] }]);
const ambig = await run("run", "vote");
assert.equal(ambig.code, 3);
assert.match(ambig.stdout, /重名 action「vote」/);
const scoped = resolveAction(log.dir, "y.com/vote");
assert.ok(scoped.ok && scoped.site === "y.com" && scoped.name === "vote", "支持 <site>/<name> 精确解析");
fs.rmSync(otherSite, { recursive: true, force: true });

// close 更新 meta.json 的 open: false 与 closedBy: "cmd"；遗留 open: true 的旧窗口由 closeStaleMeta 标为 restart
await run("debug", "list");
const closed = await run("debug", "flow", "close");
assert.match(closed.stdout, /^ok 已关掉 flow 的 debug 窗口/);
const closedMeta = log.readMeta(id)!;
assert.equal(closedMeta.open, false);
assert.equal(closedMeta.closedBy, "cmd");

// spr debug <名> request：窗口未开时可直接首条发试探请求，自动落盘 requests/ 并弹未沉淀提示
const probeReq = await run("debug", "api-probe", "request", "POST", "https://www.x.com/api/probe", "--json", '{"k":"v"}');
assert.equal(probeReq.code, 0, probeReq.stdout);
assert.match(probeReq.stdout, /^ok request POST https:\/\/www\.x\.com\/api\/probe → 200/);
assert.match(probeReq.stdout, /未沉淀窗口：.*distiller\.md/, "debug request 自动进入未沉淀提示闭环");
const probeWin = debug.of("api-probe")!;
assert.ok(fs.readdirSync(path.join(log.winDir(probeWin.id), "requests")).some((f) => f.endsWith(".response.json")), "响应体写入窗口 requests/");
await run("debug", "api-probe", "close");

// spr test 一等测试通道：首步 navigate 的 steps 自动建窗 + text/screenshot + --close；永不弹未沉淀提示；汇报 JS 报错与失败请求；无报错无截图自动清盘
const cleanTest = await run("test", "smoke-clean", "navigate", page, "--close");
assert.equal(cleanTest.code, 0, cleanTest.stdout);
assert.match(cleanTest.stdout, /^ok test 窗口已打开：smoke-clean/);
assert.match(cleanTest.stdout, /健康：0 JS 报错，0 失败请求/);
assert.match(cleanTest.stdout, /临时目录已自动清理/);
assert.ok(!cleanTest.stdout.includes("未沉淀窗口"), "test 通道永不弹未沉淀提示");
assert.equal(log.listWindows("test").length, 0, "无报错无截图的 test 窗口自动清盘");

// 含 JS 报错、失败请求、以及 screenshot 的单轮 steps --close：自动汇报健康异常并保留现场目录
const shotSteps = await run("test", "smoke-err", "steps", JSON.stringify([
  { op: "navigate", url: page },
  { op: "text" },
  { op: "screenshot", label: "home" },
]), "--close");
assert.equal(shotSteps.code, 0, shotSteps.stdout);
assert.match(shotSteps.stdout, /ok steps 完成 3\/3 步/);
assert.match(shotSteps.stdout, /示例正文内容测试文本/);
assert.match(shotSteps.stdout, /screenshots\/.*step-3-home\.jpg/);
assert.match(shotSteps.stdout, /保留现场目录/);
assert.ok(!shotSteps.stdout.includes("未沉淀窗口"));
assert.equal(log.listWindows("test").length, 1, "含截图的 test 窗口保留现场目录供读取截图");

// 注入一条 console error 和一条 500 请求验证健康汇报
const errNav = await run("test", "err-check", "navigate", page);
assert.equal(errNav.code, 0, errNav.stdout);
const errWin = debug.of("err-check", "test")!;
ingest.handleBatch([
  { k: "console", t: Date.now(), tab: 20, page, level: "exception", text: "TypeError: boom", url: page, line: 42 },
  net(Date.now(), { id: 999, rid: "p:999", url: "https://www.x.com/api/broken", status: 500, body: "err", size: 3 }),
]);
const errStep = await run("test", "err-check", "computer", "wait", "0.1");
assert.match(errStep.stdout, /1 条 JS 报错，1 个失败请求/);
assert.match(errStep.stdout, /TypeError: boom/);
assert.match(errStep.stdout, /GET https:\/\/www\.x\.com\/api\/broken → HTTP 500/);
await run("test", "err-check", "close");
assert.ok(fs.existsSync(log.winDir(errWin.id)), "含 JS/网络报错的 test 窗口保留现场目录");

log.openWindow("orphan-20261101-090000", "debug", { id: "orphan-20261101-090000", open: true });
debug.closeStaleMeta();
assert.equal(log.readMeta("orphan-20261101-090000")?.open, false);
assert.equal(log.readMeta("orphan-20261101-090000")?.closedBy, "restart");

// 核对落盘文件无真值 + invocations.jsonl 字段完整准确
index.flush();
for (const f of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (f.isFile()) {
    const content = fs.readFileSync(path.join(f.parentPath, f.name), "utf8");
    assert.ok(!content.includes("XSRF-REAL-0123456789"), `${f.name} 不该含请求头真值`);
    assert.ok(!content.includes("SUPERSECRET123456"), `${f.name} 不该含 -e 代码里的秘密真值`);
  }
}
const invRows = fs.readFileSync(invFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const listRow = invRows.find((r) => r.cmd === "debug" && r.tool === "list")!;
assert.equal(listRow.name, undefined, "debug list 不把 list 写进 name");
const navUsageRow = invRows.find((r) => r.cmd === "debug" && r.tool === "navigate" && r.status === "usage")!;
assert.equal(navUsageRow.exit, 3, "用法错误的 debug 命令也记下了 tool");
const openRow = invRows.find((r) => r.cmd === "debug" && r.tool === "navigate" && r.status === "ok")!;
assert.equal(openRow.site, "x.com");
assert.equal(openRow.siteActions, 1);
assert.equal(openRow.promptedDistill, true);
assert.equal(openRow.caller.host, "claude");
const missingRow = invRows.find((r) => r.cmd === "run" && r.name === "missing")!;
assert.equal(missingRow.error.code, "not-defined", "找不到 action 时记录 not-defined");
const inlineRow = invRows.find((r) => r.cmd === "run" && r.mode === "inline")!;
assert.equal(inlineRow.name, "-e");
assert.match(inlineRow.code, /⟨secret_.*⟩/, "-e 里的 token 值已换成别名");
assert.match(inlineRow.code, /id: "42"/, "-e 里的普通参数保持可读");

// --force 透传与同页增量 diffPageBrief
assert.deepEqual(ok(["left_click"], { ref: "ref_1", force: true }), { action: "left_click", ref: "ref_1", force: true });
{
  const base = {
    url: "https://a.com/dash",
    title: "Dash",
    source: "body",
    total: 50,
    text: "标题\n说明行\n状态：空闲",
    controls: ['button "菜单1" [ref_1]', 'button "菜单2" [ref_2]', 'button "打开弹窗" [ref_3]', 'textbox "搜索" [ref_4]'],
    totalControls: 4,
  };
  assert.match(diffPageBrief(base, { ...base })!.join("\n"), /页面无可见变化/, "同页无变化返回单行提示");
  const openedDlg = diffPageBrief(base, {
    ...base,
    dialogText: "确认要删除吗？",
    controls: [...base.controls, 'button "确认删除" [ref_5]'],
    totalControls: 5,
  })!.join("\n");
  assert.match(openedDlg, /弹窗内容：\n确认要删除吗？/, "弹出弹窗时输出弹窗正文");
  assert.match(openedDlg, /\+ button "确认删除" \[ref_5\]/, "只列新增控件");
  assert.ok(!openedDlg.includes("菜单1"), "未变控件不再重复输出");
  assert.equal(diffPageBrief(base, { ...base, url: "https://a.com/other" }), null, "换 URL 退回完整摘要");
  assert.equal(
    diffPageBrief(base, { ...base, controls: ['button "新A" [ref_10]', 'button "新B" [ref_11]', 'button "新C" [ref_12]', 'button "新D" [ref_13]'], totalControls: 4 }),
    null,
    "同 URL 大面积换屏退回完整摘要",
  );
}

// 机制 2：steps + --find 可交互优先消歧、nth/role/exact/css/force 透传与原窗续跑提示
{
  findHandler = (a) => {
    const q = String(a.query ?? "");
    if (q === "回到最新") {
      return {
        more: 0,
        items: [
          { ref: "ref_10", role: "button", name: "回到最新", interactive: true, x: 100, y: 20, offViewport: false, loc: { role: "button", name: "回到最新" } },
          { ref: "ref_11", role: "span", name: "回到最新", interactive: false, x: 100, y: 60, offViewport: false, loc: { css: "span.tip" } },
        ],
      };
    }
    return {
      more: 0,
      items: [
        { ref: "ref_20", role: "button", name: "第 5 次试跑", interactive: true, x: 100, y: 100, offViewport: false, loc: { role: "button", name: "第 5 次试跑", nth: 0 } },
        { ref: "ref_21", role: "button", name: "第 5 次试跑（最新）", interactive: true, x: 100, y: 140, offViewport: false, loc: { role: "button", name: "第 5 次试跑（最新）" } },
      ],
    };
  };
  // 1) 同名按钮 + 普通文本：preferInteractive 自动消歧命中 button，不误判歧义
  const autoDisambig = await run("test", "loc-check", "steps", JSON.stringify([
    { op: "navigate", url: page },
    { op: "click", find: "回到最新", force: true },
  ]));
  assert.equal(autoDisambig.code, 0, autoDisambig.stdout);
  assert.equal(lastInputPayload?.ref, "ref_10", "优先命中唯一可交互按钮");
  assert.equal(lastInputPayload?.force, true, "steps 正确透传 force: true");

  // 2) 多个可交互按钮仍判歧义，带 [0]/[1] 下标 + 原窗续跑提示，随后用 nth=1 原地续跑成功
  const amb = await run("test", "loc-check", "steps", JSON.stringify([
    { op: "click", find: "第 5 次" },
  ]));
  assert.equal(amb.code, 1, "多个可交互候选仍保持 fail-loud");
  assert.match(amb.stdout, /\[0\] ref_20 button/, "歧义列表带 nth 下标");
  assert.match(amb.stdout, /窗口「loc-check」仍开着.*续跑/, "未 --close 时提示原地续跑");

  const resumed = await run("test", "loc-check", "steps", JSON.stringify([
    { op: "click", find: "第 5 次", nth: 1 },
    { op: "click", css: "button.save", nth: 0 },
  ]), "--close");
  assert.equal(resumed.code, 0, resumed.stdout);
  assert.deepEqual(lastInputPayload?.loc, { css: "button.save", nth: 0 }, "css + nth 透传为 loc");
  findHandler = undefined;
}

// 机制 4：runner 返回 code="param" 时 CLI 退出码必须为 3 (EXIT.usage)
{
  nextOutcome = { status: "failure", code: "param", error: "[vote] 没有这些参数：--query；可用：--id" };
  const paramBad = await run("run", "vote", "--query", "x");
  assert.equal(paramBad.code, 3, "param 错误退出码应为 3 (EXIT.usage)");
  nextOutcome = {};
}

// 机制 3：debug 未沉淀提示边沿触发（首次 + 关窗，中间不重复）+ invocations 记 truncated/flags + ls/status 展示实测画像
{
  // 1) 中间步骤不重复刷未沉淀提示，关窗时再提示
  const eOpen = await run("debug", "edge-win", "navigate", page);
  assert.match(eOpen.stdout, /未沉淀窗口：/, "首次产生未沉淀工作时提示");
  const eMid = await run("debug", "edge-win", "computer", "left_click", "10", "10");
  assert.ok(!eMid.stdout.includes("未沉淀窗口："), "中间步骤不再重复刷未沉淀提示");
  const eClose = await run("debug", "edge-win", "close");
  assert.match(eClose.stdout, /未沉淀窗口：/, "关窗时再次提示沉淀");

  // 2) 大结果截断与 flags 写入 invocations.jsonl
  const allInv = fs.readFileSync(invFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(allInv.some((r) => r.cmd === "run" && Array.isArray(r.flags) && r.flags.includes("output")), "invocations.jsonl 记录 --output flag");
  assert.ok(allInv.some((r) => r.cmd === "run" && r.result?.truncated === true), "invocations.jsonl 记录大结果截断标记");

  // 3) ls / status 派生实测耗时与高失败警示（排除 usage 笔误）
  const now = Date.now();
  invocations.write({ id: "iv-s1", ts: now, ms: 4200, cmd: "run", name: "x-existing", mode: "action", exit: 0, status: "ok" });
  invocations.write({ id: "iv-s2", ts: now, ms: 4500, cmd: "run", name: "x-existing", mode: "action", exit: 1, status: "fail" });
  invocations.write({ id: "iv-s3", ts: now, ms: 4800, cmd: "run", name: "x-existing", mode: "action", exit: 1, status: "fail" });
  invocations.write({ id: "iv-s4", ts: now, ms: 1, cmd: "run", name: "x-existing", mode: "action", exit: 3, status: "usage" });
  const lsOut = await run("ls", "x-existing");
  assert.match(lsOut.stdout, /~4\.5s ⚠fail 67%/, "spr ls 展示实测 p50 与高失败警示（排除 exit 3 usage）");
  const stOut = await run("status");
  assert.match(stOut.stdout, /近期高耗时\/高失败 action.*x-existing/, "spr status 列出高耗时/高失败候选");

  // 4) spr digest（窗口 / --action / --inbox）+ spr run --file 影子目录隔离 + distiller 静态体检门禁
  const winId = eOpen.stdout.match(/debug-windows\/([a-z0-9-]+)/)?.[1] ?? "";
  const digWin = await run("digest", winId);
  assert.equal(digWin.code, 0, digWin.stdout);
  assert.match(digWin.stdout, /ok digest 窗口/, "spr digest 输出窗口结构化摘要");
  assert.match(digWin.stdout, /同站已有 action/, "spr digest 附带同站 action 签名");

  const digAct = await run("digest", "--action", "x-existing");
  assert.equal(digAct.code, 0, digAct.stdout);
  assert.match(digAct.stdout, /影子候选路径：.*staging/, "spr digest --action 给出影子路径与历史画像");

  const digInbox = await run("digest", "--inbox");
  assert.equal(digInbox.code, 0, digInbox.stdout);
  assert.match(digInbox.stdout, /ok digest --inbox/, "spr digest --inbox 派生待办收件箱");
  assert.match(digInbox.stdout, new RegExp(winId), "未处理窗口出现在 inbox");
  const dismissed = await run("digest", "--dismiss", winId);
  assert.equal(dismissed.code, 0, dismissed.stdout);
  const inboxAfterDismiss = await run("digest", "--inbox");
  assert.ok(!inboxAfterDismiss.stdout.includes(winId), "dismiss 后不再出现在 inbox");

  // --file 越界路径必须被拒绝（exit 3）
  const badFile = await run("run", "--file", path.join(root, "action", "x.com", "x-existing.js"));
  assert.equal(badFile.code, 3, "--file 拒绝 staging 目录外的路径");
  const stgFile = path.join(root, "staging", "x.com", "x-existing.js");
  fs.mkdirSync(path.dirname(stgFile), { recursive: true });
  fs.writeFileSync(stgFile, `/**\n * @status draft\n */\nexport default async () => ({ ok: true });\n`);
  const okStg = await run("run", "--file", stgFile);
  assert.equal(okStg.code, 0, okStg.stdout);

  // distiller 自测验收命中 navigate 无 @note 时输出静态体检提醒
  const navNoNoteFile = path.join(root, "action", "x.com", "x-nav-nonote.js");
  fs.writeFileSync(navNoNoteFile, `/**\n * @status draft\n */\nimport { navigate } from "spr";\nexport default async () => { await navigate("https://x.com"); return { ok: true }; };\n`);
  const lintRes = await runCommand(["run", "x-nav-nonote"], ctx, { caller: { role: "distiller", fromWindow: winId } });
  assert.equal(lintRes.code, 0, lintRes.stdout);
  assert.match(lintRes.stdout, /静态体检提醒.*缺少 @note/s, "distiller 验收时自动提示缺 @note");

  // optimizer 冷却门禁：记录 optimizer 调用后，低失败率（<50%）脚本进入 14 天冷却不再重复出现在 inbox
  invocations.write({ id: "iv-opt1", ts: now, ms: 3500, cmd: "run", name: "x-nav-nonote", mode: "action", exit: 0, status: "ok" });
  invocations.write({ id: "iv-opt2", ts: now, ms: 3600, cmd: "run", name: "x-nav-nonote", mode: "action", exit: 0, status: "ok" });
  const inboxBefore = await run("digest", "--inbox");
  assert.match(inboxBefore.stdout, /x-nav-nonote/, "未冷却高耗时只读脚本出现在 inbox");
  invocations.write({ id: "iv-opt3", ts: now, ms: 900, cmd: "run", name: "x-nav-nonote", mode: "staging", caller: { role: "optimizer", fromWindow: "x-nav-nonote" }, exit: 0, status: "ok" });
  const inboxAfter = await run("digest", "--inbox");
  assert.ok(!inboxAfter.stdout.includes("x-nav-nonote"), "optimizer 处理后进入 14 天冷却，不再重复出现在 inbox");

  // 5) 裸 `--` 分隔符放行 + spr debug eval
  const dashRun = await run("run", "x-existing", "--", "--q", "hello");
  assert.equal(dashRun.code, 0, dashRun.stdout);
  const evalOpen = await run("debug", "ev-demo", "navigate", "https://x.com/home");
  assert.equal(evalOpen.code, 0, evalOpen.stdout);
  const evalBad = await run("debug", "ev-demo", "eval");
  assert.equal(evalBad.code, 3, "eval 缺表达式返回 exit 3");
  const evalOk = await run("debug", "ev-demo", "eval", "document.title");
  assert.equal(evalOk.code, 0, evalOk.stdout);
  assert.match(evalOk.stdout, /^ok eval/, "spr debug eval 返回 ok eval");
  assert.match(evalOk.stdout, /\(\) => \(document\.title\)/, "表达式自动包成箭头函数");
  const evalFn = await run("debug", "ev-demo", "eval", "async () => location.href");
  assert.equal(evalFn.code, 0, evalFn.stdout);
  assert.match(evalFn.stdout, /async \(\) => location\.href/, "函数写法原样透传");
  await run("debug", "ev-demo", "close");
}

console.log("commands.selfcheck ok");
