// 页面消息怎么变成日志：只录 agent 的窗口（用户窗口的一切不落盘、不进内存）、一个窗口一个目录、站点按页面 host、文件名语义化、agent 窗口里的一切记为 agent、
// 请求指向引发它的动作并带阶段、每次请求都写一行（响应体按内容去重）、HTML 文档、脱敏、原始请求只进内存、run 窗口的请求不进endpoints.json。
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EndpointIndex } from "./endpoints.ts";
import { Ingestor, type PageMsg } from "./ingest.ts";
import { RawStore } from "./raw.ts";
import { WindowLog } from "./windowlog.ts";
import type { RequestFile, Row } from "./types.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "speedrun-ingest-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true })); // 自检结束清掉临时目录
const log = new WindowLog({ root: dir });
log.open();
const raw = new RawStore();
const index = new EndpointIndex({ dir: log.dir });
const W = "example.com-20261101-120000"; // tab 5、6 在 debug 窗口里，tab 9 在 run 窗口里，其余是用户自己的窗口
const R = "save-20261101-120500";
log.openWindow(W, "debug");
log.openWindow(R, "run");
const ingest = new Ingestor(log, { aliasKey: "k", raw, index, winOf: (tab) => (tab === 9 ? R : tab === 5 || tab === 6 ? W : "user") });
const page = "https://www.example.com/";
const SITE = "example.com"; // www. 去掉
const T = Date.now() - 600_000;
const SECRET = "sess_9f8e7d6c5b4a39281716";
const net = (t: number, over: Record<string, unknown>): PageMsg => ({ k: "net", t, tab: 5, page, via: "fetch", method: "GET", status: 200, ct: "application/json", ms: 20, ...over });
const rows = (win: string): Row[] => log.readRows(win, { limit: 1000 });
const reqFile = (r: Row): RequestFile => JSON.parse(fs.readFileSync(log.abs(r.win, r.file!), "utf8")) as RequestFile;

// 0. 用户自己窗口里的一切（tab 3）：不写日志、不存文件、不进原始请求表、不进endpoints.json（最关键：用户的浏览不被录）
const USER_SECRET = "user_only_secret_5a4b3c2d1e";
ingest.handleBatch([
  { k: "net", t: T - 900, tab: 3, page, via: "fetch", method: "POST", status: 200, ct: "application/json", ms: 5, id: 1, rid: "u:1", url: `https://www.example.com/api/private?t=${USER_SECRET}`, reqHeaders: { authorization: `Bearer ${USER_SECRET}` }, reqBody: "{}", body: "{\"mine\":1}", size: 10 },
  { k: "doc", t: T - 800, tab: 3, page, url: page, html: "<html>用户的页面</html>" },
  { k: "nav", t: T - 700, tab: 3, page, url: page },
  { k: "tab", t: T - 600, tab: 3, ev: "url", url: page },
]);
assert.equal(rows(W).length + rows(R).length, 0, "用户窗口的消息一条都不写");
assert.equal(raw.inWindow("user").length, 0, "用户窗口的原始请求不进内存");
assert.equal(index.snapshot(SITE).endpoints.length, 0, "用户窗口的请求不进endpoints.json");
assert.ok(!fs.readdirSync(dir, { recursive: true }).some((f) => String(f).includes("private")), "没有任何文件");

// 1. agent 的命令（debug 窗口里点了一下）之后 2 秒内开始的请求指向它，阶段是 cmd；页面脚本发的请求记为 agent；
//    请求属于发出请求的页面的站点（api.example.com 的请求算在 example.com 里）
const tap = ingest.beginCmd(5, T, "left_click", "button[提交]", undefined, SITE);
ingest.endCmd(tap, { detail: { ok: true } });
ingest.handleBatch([
  net(T + 100, { id: 1, rid: "d:1", url: `https://api.example.com/api/order?access_token=${SECRET}`, method: "POST", reqHeaders: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, reqBody: JSON.stringify({ n: 1, token: SECRET, operationName: "PlaceOrder" }), body: "{\"ok\":true}", size: 11, at: 60_000 }),
]);
const own = rows(W);
assert.deepEqual(own.map((r) => `${r.src}:${r.type}`), ["agent:cmd", "agent:request"], "agent 窗口里页面脚本发的请求记为 agent");
const [click, order] = own as [Row, Row];
assert.equal(order.cause, click.seq, "请求指向引发它的动作");
assert.equal(order.causeDt, 80, "causeDt 是请求开始（完成时间减耗时）与动作之间的毫秒数");
assert.equal(order.phase, "cmd");
assert.equal(order.endpoint, "POST /api/order#PlaceOrder", "请求体里的 operationName 拼进 endpoint 名");
assert.equal(order.site, SITE, "站点是页面的 host（去 www.），不是请求地址的 host");
assert.match(order.file!, /^requests\/\d{6}-POST-api-order_PlaceOrder\.json$/, "请求文件名：编号、方法、endpoint 名");

// 2. 脱敏：日志和磁盘上任何文件里都没有真值；原始请求（含真值）只在内存里，继承请求头用
const file = reqFile(order);
assert.match(file.url.query.access_token!, /^⟨secret_[0-9a-f]{12}:\w+⟩$/);
assert.match(file.headers.authorization!, /^⟨secret_/);
assert.equal(file.headers["content-type"], "application/json");
assert.deepEqual(file.requestBody, { n: 1, token: file.requestBody && (file.requestBody as { token: string }).token, operationName: "PlaceOrder" });
assert.match((file.requestBody as { token: string }).token, /^⟨secret_/);
assert.equal(file.rid, "d:1");
assert.equal(file.tab, 5);
for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) if (f.isFile()) assert.ok(!fs.readFileSync(path.join(f.parentPath, f.name)).includes(SECRET), `${f.name} 里不该有真值`);
const entry = raw.get(W, 5, "d:1")!;
assert.equal(entry.headers.authorization, `Bearer ${SECRET}`, "内存里是真值");
assert.ok(entry.url.includes(SECRET) && entry.body!.includes(SECRET) && entry.page === page);
assert.equal(entry.win, W, "原始请求按窗口存");
assert.equal(entry.doc, "d", "页面加载编号是 rid 的前半段");
assert.equal(ingest.sanitizer.resolve(file.url.query.access_token!), SECRET, "别名能换回真值");

// 3. 每次请求都写一行，响应体按内容只存一份；页面刚加载（at 很小）且期间没有新动作的请求，阶段是 load
ingest.handleBatch([
  net(T + 60_000, { id: 2, rid: "d:2", url: "https://www.example.com/api/list?page=2", body: "{\"items\":[1,2]}", size: 15, at: 100 }),
  net(T + 62_000, { id: 3, rid: "d:3", url: "https://www.example.com/api/list?page=2", body: "{\"items\":[1,2]}", size: 15, at: 2_100 }),
]);
const lists = rows(W).filter((r) => r.endpoint === "GET /api/list");
assert.equal(lists.length, 2, "重复请求也写一行");
assert.equal(reqFile(lists[0]!).responseBodyPath, reqFile(lists[1]!).responseBodyPath, "相同响应体只存一份");
assert.deepEqual(lists.map((r) => r.phase), ["load", "load"]);
ingest.handleBatch([net(T + 200_000, { id: 4, url: "https://www.example.com/api/poll", body: "{}", size: 2, at: 190_000 })]);
assert.equal(rows(W).find((r) => r.endpoint === "GET /api/poll")!.phase, "idle", "既不是加载期也不是动作引发的是 idle");

// 4. 按规则猜的埋点只打标签（maybeTelemetry），不是噪声：照常进原始请求表（猜错了 request() 还能抄它的头）
ingest.handleBatch([net(T + 7000, { id: 5, rid: "d:5", method: "POST", url: "https://apm.example.com/collector/apm", status: 200, body: "", size: 0 })]);
const telemetry = rows(W).find((r) => r.url?.includes("collector"))!;
assert.equal(telemetry.maybeTelemetry, 1);
assert.equal(telemetry.noise, undefined);
assert.ok(raw.get(W, 5, "d:5"), "疑似埋点也进原始请求表");
// 4b. 跨站请求（页面 www.example.com，接口 api.other-cdn.net）：响应体写盘、进原始请求表；页面脚本没读响应体时，原因是它带来的 bodySkip，不是 no-body
ingest.handleBatch([net(T + 7100, { id: 6, rid: "d:6", method: "POST", url: "https://x1.other-cdn.net/1/indexes/items/query", status: 200, body: "{\"hits\":[]}", size: 11 })]);
const cross = rows(W).find((r) => r.url?.includes("other-cdn"))!;
const crossFile = JSON.parse(log.readText(W, cross.file!)!);
assert.ok(crossFile.responseBodyPath, "跨站的响应体也写盘");
assert.ok(raw.get(W, 5, "d:6"), "跨站的也进原始请求表");
ingest.handleBatch([net(T + 7200, { id: 7, rid: "d:7", url: "https://www.example.com/img/a.png", ct: "image/png", bodySkip: "not-text" })]);
const img = rows(W).find((r) => r.url?.includes("a.png"))!;
assert.equal(JSON.parse(log.readText(W, img.file!)!).bodyOmitted, "not-text");

// 5. agent 窗口（tab 9）：命令先预留编号，行在做完时写；它引发的请求指向命令；页面脚本触发的一切记为 agent，写在 run 窗口自己的文件里
const cmd = ingest.beginCmd(9, T + 300_000, "click", "@e12", undefined, SITE);
ingest.handleBatch([
  { k: "net", t: T + 300_100, tab: 9, page, via: "fetch", method: "POST", status: 200, ct: "application/json", ms: 30, id: 1, rid: "d:1", url: "https://www.example.com/api/save", body: "{}", size: 2 },
]);
ingest.endCmd(cmd, { target: "button[提交]", detail: { ok: true } });
ingest.endCmd(ingest.beginCmd(9, T + 301_000, "fill", "@e5", { chars: 5 }, SITE), { detail: { ok: false, error: "元素不在页面上" } });
const agent = rows(R);
assert.deepEqual(agent.map((r) => `${r.src}:${r.type}:${r.kind ?? r.requestType}`), ["agent:cmd:click", "agent:request:fetch", "agent:cmd:fill"], "按编号：命令先预留编号，它引发的请求在后");
const saved = agent.find((r) => r.endpoint === "POST /api/save")!;
assert.equal(saved.cause, cmd.seq, "命令引发的请求指向命令那一行");
assert.equal(saved.win, R);
assert.ok(!index.snapshot(SITE).endpoints.some((e) => e.key === "POST /api/save"), "run 窗口的请求不进endpoints.json（只给反查用）");
const cmdRow = agent.find((r) => r.type === "cmd" && r.kind === "click")!;
assert.equal(cmdRow.seq, cmd.seq);
assert.equal(cmdRow.target, "button[提交]", "命令做完后补上元素描述");
assert.equal(agent.find((r) => r.kind === "fill")!.ok, false);
assert.equal(agent.find((r) => r.kind === "fill")!.error, "元素不在页面上");
assert.ok(rows(W).every((r) => r.win === W), "debug 窗口的时间线里没有 run 窗口的行");
assert.ok(fs.existsSync(path.join(dir, "run-windows", R, "timeline.jsonl")) && fs.existsSync(path.join(dir, "debug-windows", W, "timeline.jsonl")), "每个窗口一个目录");

// 5b. run 窗口默认轻量落盘：成功请求不写 requests/*.json 与响应体、跳过 doc/snap，但内存 RawStore 与 seenListeners 照常工作；失败请求（>=400）保留 requests/ 供排障；trace: true 恢复全量落盘
{
  const seenRun: Array<{ endpoint: string; body?: string }> = [];
  const offSeen = ingest.onRequest((r) => { if (r.win === R) seenRun.push({ endpoint: r.endpoint, body: r.body }); });
  ingest.handleBatch([
    { k: "net", t: T + 302_000, tab: 9, page, via: "fetch", method: "GET", status: 200, ct: "application/json", ms: 10, id: 2, rid: "d:2", url: "https://www.example.com/api/ok", reqHeaders: { authorization: `Bearer ${SECRET}` }, body: "{\"data\":123}", size: 12 },
    { k: "net", t: T + 302_100, tab: 9, page, via: "fetch", method: "GET", status: 500, ct: "application/json", ms: 15, id: 3, rid: "d:3", url: "https://www.example.com/api/fail", body: "{\"err\":\"boom\"}", size: 14 },
    { k: "doc", t: T + 302_200, tab: 9, page, url: "https://www.example.com/run-doc", html: "<html>run</html>" },
    { k: "snap", t: T + 302_300, tab: 9, page, snap: { title: "run" } },
  ]);
  offSeen();
  assert.equal(seenRun.find((x) => x.endpoint === "GET /api/ok")?.body, "{\"data\":123}", "轻量 run 窗口内存 waitRequest 响应体完整");
  assert.equal(raw.get(R, 9, "d:2")?.headers.authorization, `Bearer ${SECRET}`, "轻量 run 窗口内存 RawStore 照常可抄头");
  const okRow = rows(R).find((r) => r.endpoint === "GET /api/ok")!;
  assert.equal(okRow.file, undefined, "轻量 run 窗口成功请求不落 requests/*.json");
  const failRow = rows(R).find((r) => r.endpoint === "GET /api/fail")!;
  assert.ok(failRow.file && fs.existsSync(log.abs(R, failRow.file)), "轻量 run 窗口失败请求照常落盘 requests/*.json 供排障");
  assert.ok(!fs.existsSync(path.join(dir, "run-windows", R, "pages")), "轻量 run 窗口不写 pages/ 快照与 doc");

  const RT = "trace-20261101-120600";
  log.openWindow(RT, "run", { trace: true });
  const ingestTrace = new Ingestor(log, { aliasKey: "k", raw, winOf: () => RT });
  ingestTrace.handleBatch([
    { k: "net", t: T + 303_000, tab: 15, page, via: "fetch", method: "GET", status: 200, ct: "application/json", ms: 10, id: 1, rid: "t:1", url: "https://www.example.com/api/traced", body: "{\"t\":1}", size: 7 },
    { k: "doc", t: T + 303_100, tab: 15, page, url: "https://www.example.com/traced", html: "<html>traced</html>" },
  ]);
  const tracedRow = rows(RT).find((r) => r.endpoint === "GET /api/traced")!;
  assert.ok(tracedRow.file && fs.existsSync(log.abs(RT, tracedRow.file)), "--trace run 窗口恢复全量请求落盘");
  assert.ok(fs.existsSync(path.join(dir, "run-windows", RT, "pages")), "--trace run 窗口恢复 pages/ 落盘");
}

// 6. 主文档渲染后的 HTML 原样存（包括内联脚本）
ingest.handleBatch([{ k: "doc", t: T + 5000, tab: 5, page, url: "https://www.example.com/a?x=1", html: "<!doctype html>\n<html><body>独一无二的页面文字<script>window.__S={\"a\":1}</script></body></html>" }]);
const doc = rows(W).find((r) => r.type === "doc")!;
assert.equal(doc.url, "https://www.example.com/a");
assert.match(doc.file!, /^pages\/\d{6}-doc-a\.html$/);
assert.ok(fs.readFileSync(log.abs(W, doc.file!), "utf8").includes("独一无二的页面文字"));

// 7. 排队：push 攒一小会儿再一批写进去
ingest.push({ k: "nav", t: T + 8000, tab: 5, page, via: "pushState", url: "https://www.example.com/queued" });
assert.ok(!rows(W).some((r) => r.url === "https://www.example.com/queued"), "还在队列里");
ingest.flush();
assert.equal(rows(W).at(-1)!.url, "https://www.example.com/queued");

// 8. 点链接在 agent 窗口里新开了标签页（tab 6，没有自己的命令）：它几秒后加载出来的请求算那一下点击引发的
const opener = ingest.beginCmd(5, T + 400_000, "click", "(410,421)", undefined, SITE);
ingest.endCmd(opener, { detail: { ok: true } });
ingest.handleBatch([{ k: "net", t: T + 403_500, tab: 6, page: "https://git.example.org/mr/573", via: "fetch", method: "GET", status: 200, ct: "application/json", ms: 50, id: 9, rid: "n:9", url: "https://git.example.org/api/mr/573", body: "{}", size: 2, at: 300 }]);
const mr = rows(W).find((r) => r.type === "request" && r.site === "git.example.org")!;
assert.equal(mr.cause, opener.seq, "新标签页的请求指向打开它的那一下点击");


// 记录送达：按标签页和页面加载编号分开等，换了加载（跳转）的消息不能当成旧页面的到了（否则观察会漏掉这一步的请求）
ingest.push({ k: "x", t: T, tab: 5, d: "docA", n: 3 } as PageMsg);
assert.equal(await ingest.waitDelivered(5, "docA", 3, 10), true, "已经到了：立刻返回");
const waitingA = ingest.waitDelivered(5, "docA", 5, 200);
ingest.push({ k: "x", t: T, tab: 6, d: "docA", n: 9 } as PageMsg);
ingest.push({ k: "x", t: T, tab: 5, d: "docB", n: 9 } as PageMsg);
assert.equal(await waitingA, false, "别的标签页、别的加载编号的消息都不算");
const waitingB = ingest.waitDelivered(5, "docB", 10, 1000);
ingest.push({ k: "x", t: T, tab: 5, d: "docB", n: 10 } as PageMsg);
assert.equal(await waitingB, true, "等到的那条一到就返回");
assert.equal(await ingest.waitDelivered(7, "docZ", 0, 10), true, "页面还没发过消息：直接算到了");
ingest.flush();

// WebSocket：连接只记摘要行，内容进 sockets/ 且脱敏；用户窗口的不录；原文只交给订阅者
{
  const heard: string[] = [];
  const off = ingest.onMessage((m) => heard.push(m.data));
  const ws = (over: Record<string, unknown>): PageMsg => ({ k: "socket", t: T + 900_000, tab: 5, page, channel: "ws", id: "w1", url: "wss://www.example.com/feed?token=abc", ...over } as PageMsg);
  ingest.handleBatch([
    ws({ ev: "open" }),
    ws({ ev: "frame", dir: "received", size: 30, data: JSON.stringify({ token: SECRET, msg: "你好" }) }),
    ws({ ev: "frame", dir: "sent", size: 4 }),
    { k: "socket", t: T, tab: 3, page, channel: "ws", id: "u1", ev: "frame", dir: "received", url: "wss://user.example.com/", data: USER_SECRET } as PageMsg,
  ]);
  ingest.flushSockets();
  const row = rows(W).filter((r) => r.type === "socket").at(-1)!;
  assert.equal(row.received, 1, "收到的消息计数");
  assert.equal(row.sent, 1, "发出的消息计数");
  const saved = fs.readFileSync(log.abs(W, row.file!), "utf8");
  assert.ok(saved.includes("你好") && !saved.includes(SECRET), "消息内容落盘，秘密换成别名");
  assert.ok(!JSON.stringify(row).includes("abc") || row.url === "wss://www.example.com/feed", "摘要行的地址不带查询参数");
  assert.equal(heard.length, 1, "原文只给订阅者，用户窗口的消息不给");
  off();
}

// 窗口关了（标签页被直接关掉，websocket 没发 close）：closeWindow 写出最后一行、丢掉状态；窗口目录被淘汰后，
// 再 flushSockets 或有迟到的事件，都不会凭空建出没有 meta 的目录（以前会建在 debug-windows/ 下）
{
  const R2 = "poll-20261101-130000";
  log.openWindow(R2, "run");
  let owner = R2;
  const ingest2 = new Ingestor(log, { aliasKey: "k", winOf: () => owner });
  ingest2.handleBatch([{ k: "socket", t: T, tab: 11, page, channel: "ws", id: "w2", ev: "frame", dir: "received", size: 3, url: "wss://www.example.com/live", data: "hi" } as PageMsg]);
  ingest2.closeWindow(R2);
  assert.equal(rows(R2).filter((r) => r.type === "socket").length, 1, "关窗口时写出最后一行摘要");
  log.removeWindow(R2);
  owner = "user";
  ingest2.flushSockets();
  ingest2.handleBatch([{ k: "socket", t: T, tab: 11, page, channel: "ws", id: "w2", ev: "frame", dir: "received", size: 3, url: "wss://www.example.com/live", data: "hi" } as PageMsg]);
  ingest2.flush();
  log.append({ seq: log.reserve(), t: T, win: R2, src: "agent", tab: 11, type: "socket" } as Row);
  assert.ok(!fs.existsSync(path.join(dir, "debug-windows", R2)) && !fs.existsSync(path.join(dir, "run-windows", R2)), "淘汰掉的窗口不会被迟到的写入建回来");
}

console.log("ingest.selfcheck ok");
