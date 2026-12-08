import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT } from "../protocol.ts";
import { DISTILLER_FILE } from "../utils/constants.ts";
import { notOpen, type DebugMode, type DebugWindow } from "../debug/windows.ts";
import { makeDebugGuide } from "../debug/guide.ts";
import { observe } from "../debug/observe.ts";
import { shownRequests } from "../debug/explore.ts";
import { clues, mergeCalls, mergeScan, scanPage, traceEnd, traceStart, type PageScan, type TraceCall } from "../debug/page-api.ts";
import { ACTION_NAME, coveredEndpoints, listActions } from "../run/actions.ts";
import { endpointKey, endpointOf, normalizeSite } from "../record/digest.ts";
import { bodyExt, requestStem, responseText } from "../record/reqfile.ts";
import { siteOfUrl } from "../utils/url.ts";
import { parseArgs, valueOf, type Args, type ArgSpec } from "./args.ts";
import { idleMin, pageContent, type Ctx, type Output } from "./context.ts";
import type { RequestSource, Session } from "../browser/host.ts";
import type { Row } from "../record/types.ts";

const TOOLS = new Set(["read_page", "find", "get_page_text", "computer", "form_input", "navigate", "request", "inspect", "trace", "eval", "steps"]);
const LOOK_TOOLS = new Set(["read_page", "find", "get_page_text", "inspect", "trace", "eval"]);
const LOOK_ONLY = new Set(["screenshot", "zoom", "wait"]);
const DEBUG_USAGE = 'spr debug <名> navigate <网址|tab 号|back|forward>（窗口没开就打开）；spr debug <名> request [方法] <网址> [--json \'…\'] [--header \'K: V\']（带登录态试探接口并留痕）；spr debug <名> read_page | find "<查询>" | get_page_text | computer <action> … | form_input <ref_N|--find "…"> <值> | steps \'<JSON>\' | eval \'<JS>\' | inspect --path <对象> | trace <函数路径…>；spr debug <名> close；spr debug list';
export const DEBUG_HELP = `${DEBUG_USAGE}
  <名> 是窗口标识（小写字母、数字和 -，如 site-task），无需预先创建文件；同站已有 action 时打开窗口会自动列出。
  只看不动（不计次数）：read_page [--filter interactive|all] [--depth 15] [--ref ref_N] [--max-chars 50000]、find "<查询>"、get_page_text [--max 20000]、computer screenshot | zoom <x0> <y0> <x1> <y1> | wait <秒>、eval '<JS 表达式或函数>' [--max 8000]、inspect --path <对象>、trace <函数路径…> [--seconds 10] | trace --stop。
  带登录态直接试探接口（窗口没开会自动建窗走暖页；请求与响应写入窗口 requests/ 并可被 distiller 沉淀）：
    request [GET|POST|PUT|PATCH|DELETE|HEAD] <网址> [--method POST] [--json '<JSON>'] [--body '<文本>'] [--header 'K: V'] [--headers '<JSON>'] [--auth '<JSON>'] [--auth-query '<JSON>'] [--warm-url <网址>] [--max 8000] [--timeout 秒]
  会改变页面（执行完自动附带紧凑正文与交互 ref，不必再额外跑 get_page_text / read_page）：
    computer left_click | right_click | double_click | triple_click | hover | left_click_drag | scroll | scroll_to | type | key …（坐标、--ref ref_N 或一步寻址 --find "<查询>"）
    form_input <ref_N> <值> 或 form_input --find "<查询>" <值>
    steps '[{"op":"form_input","ref":"ref_1","value":"…"},{"op":"click","find":"提交"}]'（最多 20 步，同窗顺序执行、遇错或歧义即停，统一返回最终观察与页面视图）
    navigate <网址|tab 号|back|forward>
  同一个窗口一次只能有一条命令：上一条还没返回时，后到的直接报错。`;

const TEST_USAGE = 'spr test <名> navigate <网址|tab 号|back|forward> [--close]；spr test <名> steps \'<JSON>\' [--close]（首步为 navigate 时自动建窗，支持 screenshot/text）；spr test <名> request [方法] <网址> … | read_page | find "<查询>" | get_page_text | computer <action> … | form_input <ref_N|--find "…"> <值>；spr test <名> close；spr test list';
export const TEST_HELP = `${TEST_USAGE}
  专用于验证开发/部署页面、UI 验收与多路由烟测：不弹沉淀提示、不写 endpoints.json、每步自动汇总 JS 报错与失败网络请求（HTTP ≥400 / 网络错误），关窗时无截图且无报错自动清盘。
  单轮烟测示例（1 轮扫多路由 + 截图 + 自动关窗）：
    spr test smoke steps '[{"op":"navigate","url":"http://127.0.0.1:5173/"},{"op":"text"},{"op":"navigate","url":"http://127.0.0.1:5173/#/list"},{"op":"screenshot"}]' --close`;

/** spr debug <名> <工具> | spr debug <名> close | spr debug list */
export async function debugCommand(args: string[], ctx: Ctx, out: Output): Promise<void> {
  return channelCommand("debug", args, ctx, out);
}

/** spr test <名> <工具> | spr test <名> close | spr test list */
export async function testCommand(args: string[], ctx: Ctx, out: Output): Promise<void> {
  return channelCommand("test", args, ctx, out);
}

async function channelCommand(mode: DebugMode, args: string[], ctx: Ctx, out: Output): Promise<void> {
  const usageStr = mode === "test" ? TEST_USAGE : DEBUG_USAGE;
  const helpStr = mode === "test" ? TEST_HELP : DEBUG_HELP;
  const [first, ...rest] = args;
  if (first === "list") {
    out.rec.tool = "list";
    if (rest.length) return out.usage(`spr ${mode} list 不接受参数，收到：${rest.join(" ")}`);
    return listChannel(mode, ctx, out);
  }
  if (first === "--help" || first === "-h") { out.line(`ok ${helpStr}`); return; }
  if (!first || first.startsWith("-")) return out.usage(`用法：${usageStr}`);
  if (!ACTION_NAME.test(first)) return out.usage(`窗口名「${first}」只用小写英文字母、数字和 -（如 ${mode === "test" ? "rt-smoke" : "zhihu-search"}）`);
  const [sub, ...more] = rest;
  if (sub === "close") {
    out.rec.tool = "close";
    if (more.length) return out.usage(`用法：spr ${mode} ${first} close`);
    return closeChannel(first, mode, ctx, out);
  }
  if (!sub || !TOOLS.has(sub)) return out.usage(`不认识的操作「${sub ?? ""}」。用法：${usageStr}`);
  out.rec.tool = sub;
  return windowCommand(first, sub, more, ctx, out, mode);
}

function listChannel(mode: DebugMode, ctx: Ctx, out: Output): void {
  const all = ctx.debug.list(mode);
  const dirName = mode === "test" ? "test-windows" : "debug-windows";
  const logs = `关掉的窗口只能看日志：${path.join(ctx.log.root, dirName)}/`;
  const usageStr = mode === "test" ? TEST_USAGE : DEBUG_USAGE;
  if (!all.length) return out.line(`ok 没有开着的 ${mode} 窗口（${logs}）\n下一步：${usageStr}`);
  out.line(`ok ${all.length} 个开着的 ${mode} 窗口（新的在前，最多列 10 个；${logs}）`);
  for (const w of all.slice(0, 10)) out.line(`  ${w.compose} ${w.url} 操作 ${w.ops} 次，空闲 ${idleMin(w)} 分钟`);
}

async function resolveStartUrl(ctx: Ctx, given: string): Promise<{ url: string } | { error: string }> {
  const m = /^(?:tab)?(\d+)$/i.exec(given.trim());
  if (!m) return siteOfUrl(given) ? { url: given.trim() } : { error: `要是 http(s) 链接，或 spr tabs 列出的标签页号（如 tab123），收到：${given}` };
  await ctx.ensureExtension();
  const tab = (await ctx.tabs()).find((t) => t.tabId === Number(m[1]) && !t.speedrun);
  if (!tab) return { error: `没有标签页 ${given}：先 spr tabs 看用户的标签页，按标题、地址对出要的那个` };
  return siteOfUrl(tab.url) ? { url: tab.url } : { error: `标签页 ${given} 不是 http(s) 页面：${tab.url}` };
}

/** 读取并格式化本步新增的页面健康信号（JS 报错 + HTTP ≥400/网络失败），同步推进游标。 */
function collectTestHealth(ctx: Ctx, w: DebugWindow, out: Output): string[] {
  ctx.ingest.flush();
  const rows = ctx.log.readRows(w.id, { sinceSeq: w.cursor, limit: 2000 });
  if (rows.length) w.cursor = Math.max(w.cursor, rows[rows.length - 1]!.seq);
  const jsErrs = rows.filter((r) => r.type === "console");
  const netErrs = rows.filter((r) => r.type === "request" && !r.noise && (Boolean(r.error) || (typeof r.status === "number" && r.status >= 400)));
  if (jsErrs.length) out.rec.jsErrors = (Number(out.rec.jsErrors ?? 0) + jsErrs.length);
  if (netErrs.length) out.rec.netErrors = (Number(out.rec.netErrors ?? 0) + netErrs.length);
  if (!jsErrs.length && !netErrs.length) return ["健康：0 JS 报错，0 失败请求"];
  const lines: string[] = [`健康：${jsErrs.length} 条 JS 报错，${netErrs.length} 个失败请求`];
  if (jsErrs.length) {
    lines.push(`JS 报错（${jsErrs.length} 条）：`);
    for (const e of jsErrs.slice(0, 10)) {
      const loc = e.url ? ` (${e.url}${e.line ? `:${e.line}` : ""})` : "";
      lines.push(`  [${e.kind ?? "error"}] ${(e.error ?? "").replace(/\s+/g, " ").slice(0, 200)}${loc}`);
    }
    if (jsErrs.length > 10) lines.push(`  …另有 ${jsErrs.length - 10} 条，见 timeline.jsonl`);
  }
  if (netErrs.length) {
    lines.push(`失败请求（${netErrs.length} 个）：`);
    for (const r of netErrs.slice(0, 10)) {
      lines.push(`  ${r.method ?? "GET"} ${r.url ?? r.endpoint ?? ""} → ${r.error ? `error: ${r.error}` : `HTTP ${r.status}`}`);
    }
    if (netErrs.length > 10) lines.push(`  …另有 ${netErrs.length - 10} 个，见 timeline.jsonl`);
  }
  return lines;
}

/** 关闭 test 窗口：无截图且无报错时自动清理临时目录；有截图或存在 JS/网络错误时保留现场目录。 */
async function finishTestWindow(ctx: Ctx, w: DebugWindow): Promise<{ note: string; keptDir?: string }> {
  ctx.ingest.flush();
  const rows = ctx.log.readRows(w.id, { limit: 10_000 });
  const hasErr = rows.some((r) => r.type === "console" || (r.type === "request" && !r.noise && (Boolean(r.error) || (typeof r.status === "number" && r.status >= 400))));
  const hasShot = ctx.log.windowFiles(w.id).some((f) => f.rel.startsWith("screenshots/"));
  const dir = ctx.log.winDir(w.id);
  await ctx.debug.close(w, "cmd");
  if (!hasErr && !hasShot) {
    ctx.log.removeWindow(w.id);
    return { note: "已关闭（无报错、无截图，临时目录已自动清理）" };
  }
  const reasons = [...(hasErr ? ["含报错现场"] : []), ...(hasShot ? ["含截图"] : [])].join("、");
  return { note: `已关闭（${reasons}，保留现场目录：${dir}）`, keptDir: dir };
}

async function openWindow(name: string, url: string, ctx: Ctx, out: Output, mode: DebugMode = "debug", autoClose = false): Promise<void> {
  await ctx.ensureExtension();
  const initialSite = normalizeSite(siteOfUrl(url));
  const w = ctx.debug.create({ compose: name, site: initialSite, url, mode });
  out.rec.window = w.id;
  out.rec.ops = w.ops;
  let sess: Session, opened: { url: string; title: string } | undefined;
  try {
    ({ sess, opened } = await ctx.debug.page(w));
    await ctx.host.quiet(sess);
    if (mode === "debug") await snapshotPage(ctx, w, sess);
  } catch (error) {
    await ctx.debug.close(w, "cmd").catch(() => {});
    if (mode === "test") ctx.log.removeWindow(w.id);
    throw error;
  }
  const brief = await pageBriefLines(ctx, sess, w.id, true);
  const site = normalizeSite(siteOfUrl(opened?.url ?? url)) || initialSite;
  out.rec.site = site;
  if (mode === "test") {
    const health = collectTestHealth(ctx, w, out);
    ctx.debug.save(w);
    const closedLine = autoClose ? [(await finishTestWindow(ctx, w)).note] : [];
    out.line([
      `ok test 窗口已打开：${name}`,
      ...(opened ? [`起点：${opened.url} "${opened.title}"`] : []),
      ...health,
      ...brief,
      ...closedLine,
    ].join("\n"));
    return;
  }
  const obs = await observe(ctx, w, sess);
  ctx.debug.save(w);
  const sameSite = site ? listActions(ctx.log.dir, site) : [];
  out.rec.siteActions = sameSite.length;
  const guideFile = path.join(ctx.log.root, "debug-guide.md");
  const guide = makeDebugGuide({ debugDir: path.join(ctx.log.root, "debug-windows"), actionDir: ctx.log.dir, libDir: path.join(ctx.log.root, "lib"), helpersDir: path.join(ctx.log.root, "helpers") });
  let fresh = true;
  try { fresh = fs.readFileSync(guideFile, "utf8") !== guide; } catch { /* 第一次 */ }
  if (fresh) fs.writeFileSync(guideFile, guide);
  const existingLine = sameSite.length
    ? `同站已有 action（${site}）：${sameSite.slice(0, 8).map((a) => `${a.name}${a.params.length ? `(${a.params.map((p) => p.split(/[:?\s]/)[0]).join(", ")})` : ""}`).join("、")}${sameSite.length > 8 ? ` 等 ${sameSite.length} 个` : ""}（能直接复用就用 spr run，需要扩展可给已有 action 加可选参数）`
    : undefined;
  out.line([
    `ok debug 窗口已打开：${name}`,
    `窗口目录：${ctx.log.winDir(w.id)}`,
    `debug 指引：${guideFile}${fresh ? "（第一次给出或有更新，全文在最后）" : "（写 action 前可查阅）"}`,
    ...(existingLine ? [existingLine] : []),
    ...(opened ? [`起点：${opened.url} "${opened.title}"`] : []),
    obs,
    ...brief,
    ...(fresh ? ["", guide] : []),
  ].join("\n"));
}

type PageBrief = { url: string; title: string; source: string; total: number; text: string; dialogText?: string; controls: string[]; totalControls: number };

/** 在页面 MAIN world 执行的紧凑视图提取函数（通过 host.peek 下发，零扩展依赖，~6ms）：正文摘要 + 弹窗优先 + 真实可点击 [ref_N]。 */
function extractPageBrief(opts: { textMax?: number; maxControls?: number }): PageBrief | null {
  const g = globalThis as any;
  const doc = g.document;
  if (!doc || !doc.body) return null;
  const T = g.__spr;
  const textMax = opts?.textMax ?? 1200;
  const maxControls = opts?.maxControls ?? 25;
  const clean = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").trim();
  const isVis = (el: any): boolean => {
    if (!el || el.nodeType !== 1) return false;
    if (T?.visible) return Boolean(T.visible(el) || (g.getComputedStyle(el).position === "fixed" && el.getClientRects().length > 0));
    const st = g.getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden" && el.getClientRects().length > 0;
  };
  const pt = T?.exec?.pageText
    ? T.exec.pageText({ max: textMax })
    : (() => {
        const raw = String(doc.body.innerText ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
        return { url: g.location.href, title: doc.title, source: "body", total: raw.length, text: raw.slice(0, textMax) };
      })();
  const dialogs = [...doc.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')].filter((el: any) => isVis(el) && clean(el.innerText).length > 0);
  const activeDialog = dialogs.length ? dialogs[dialogs.length - 1] : null;
  const dialogText = activeDialog ? String(activeDialog.innerText ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 600) : "";

  const INTERACTIVE_ROLES = new Set(["button", "link", "textbox", "searchbox", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "switch", "combobox", "slider", "spinbutton", "option", "treeitem"]);
  const roleOf = (el: any): string => (T?.roleOf ? T.roleOf(el) : (el.getAttribute("role") || el.tagName.toLowerCase()));
  const nameOf = (el: any): string => (T?.nameOf ? T.nameOf(el) : clean(el.getAttribute("aria-label") || el.placeholder || el.textContent).slice(0, 80));
  const isInteractive = (el: any): boolean => {
    const tag = el.tagName.toLowerCase();
    if (/^(button|input|textarea|select|summary|details)$/.test(tag) || (tag === "a" && el.hasAttribute("href"))) return true;
    if (INTERACTIVE_ROLES.has(roleOf(el))) return true;
    if (el.tabIndex >= 0 && el.hasAttribute("tabindex")) return true;
    return el.hasAttribute("onclick") || Boolean(el.isContentEditable);
  };
  const walkAll = (root: any, out: any[] = []): any[] => {
    for (const el of root.querySelectorAll("*")) {
      out.push(el);
      if (el.shadowRoot) walkAll(el.shadowRoot, out);
    }
    return out;
  };
  const seen = new Set<any>();
  const controls: string[] = [];
  let totalControls = 0;
  const collect = (root: any): void => {
    if (!root) return;
    for (const el of walkAll(root)) {
      if (seen.has(el)) continue;
      const tag = el.tagName.toLowerCase();
      if (/^(script|style|noscript|template|svg|head|meta|link)$/.test(tag)) continue;
      if (!isInteractive(el) || !isVis(el)) continue;
      const name = String(nameOf(el) ?? "").slice(0, 80);
      if (!name && !/^(input|textarea|select)$/.test(tag)) continue;
      seen.add(el);
      totalControls++;
      if (controls.length < maxControls) {
        const role = roleOf(el) || tag;
        const ref = T?.refOf ? ` [${T.refOf(el)}]` : "";
        let line = `${role}${name ? ` "${name}"` : ""}${ref}`;
        if (tag === "input" && el.type && el.type !== "text") line += ` type="${el.type}"`;
        if (/^(input|textarea)$/.test(tag) && el.value && !(T?.sensitiveField?.(el))) line += ` value="${String(el.value).slice(0, 60)}"`;
        if (tag === "input" && /^(checkbox|radio)$/i.test(el.type)) line += ` checked=${Boolean(el.checked)}`;
        if (el.disabled) line += " disabled";
        controls.push(line);
      }
    }
  };
  if (activeDialog) collect(activeDialog);
  collect(doc.body);
  return {
    url: pt.url,
    title: pt.title,
    source: pt.source,
    total: pt.total,
    text: pt.text,
    ...(dialogText ? { dialogText } : {}),
    controls,
    totalControls,
  };
}

const lastBriefs = new Map<string, PageBrief>();
const MAX_LAST_BRIEFS = 50;

function rememberBrief(winId: string, b: PageBrief): void {
  lastBriefs.delete(winId);
  lastBriefs.set(winId, b);
  if (lastBriefs.size > MAX_LAST_BRIEFS) lastBriefs.delete(lastBriefs.keys().next().value as string);
}

/** 同页连续操作的纯增量对比：无变化返回 1 行提示；小变化只列增量；大幅重绘返回 null 退回完整视图。 */
export function diffPageBrief(prev: PageBrief, cur: PageBrief): string[] | null {
  if (prev.url !== cur.url) return null;
  const dialogChanged = (prev.dialogText ?? "") !== (cur.dialogText ?? "");
  const prevCtrl = new Set(prev.controls);
  const curCtrl = new Set(cur.controls);
  const addedCtrl = cur.controls.filter((c) => !prevCtrl.has(c));
  const removedCtrl = prev.controls.filter((c) => !curCtrl.has(c));
  const linesOf = (t: string): string[] => t.split("\n").map((l) => l.trim()).filter(Boolean);
  const prevLines = linesOf(prev.text);
  const curLines = linesOf(cur.text);
  const prevLineSet = new Set(prevLines);
  const curLineSet = new Set(curLines);
  const addedLines = curLines.filter((l) => !prevLineSet.has(l));
  const removedLines = prevLines.filter((l) => !curLineSet.has(l));

  if (!dialogChanged && !addedCtrl.length && !removedCtrl.length && !addedLines.length && !removedLines.length) {
    return [`页面无可见变化（正文与 ${cur.totalControls} 个可交互元素未变；需全量视图用 read_page 或 get_page_text）`];
  }
  // SPA 同 URL 大面积换屏时直接退回完整摘要，避免增量反而更长
  if ((cur.controls.length >= 4 && addedCtrl.length > cur.controls.length * 0.6) || addedLines.join("\n").length > 800) {
    return null;
  }
  const inner: string[] = [];
  if (dialogChanged) {
    inner.push(cur.dialogText ? `弹窗内容：\n${cur.dialogText}` : "弹窗已关闭");
  }
  if (addedLines.length || removedLines.length) {
    const shown = [
      ...addedLines.slice(0, 12).map((l) => `  + ${l}`),
      ...removedLines.slice(0, 6).map((l) => `  - ${l}`),
    ];
    inner.push(`正文变化（+${addedLines.length} / -${removedLines.length} 行）：\n${shown.join("\n")}`);
  }
  if (addedCtrl.length || removedCtrl.length) {
    const shown = [
      ...addedCtrl.slice(0, 15).map((c) => `  + ${c}`),
      ...removedCtrl.slice(0, 10).map((c) => `  - ${c}`),
    ];
    inner.push(`可交互元素变化（+${addedCtrl.length} / -${removedCtrl.length}，当前共 ${cur.totalControls} 个）：\n${shown.join("\n")}`);
  }
  return pageContent(inner);
}

/** 操作完自动附带的紧凑页面视图（~6ms）：首次/换页给全量摘要，同页连续操作自动给增量变化。 */
async function pageBriefLines(ctx: Ctx, sess: Session, winId?: string, full = false): Promise<string[]> {
  if (sess.tab === undefined) return [];
  let b: PageBrief | null | undefined;
  try { b = (await ctx.host.peek(sess, extractPageBrief as never, [{ textMax: 1200, maxControls: 25 }])) as PageBrief | null | undefined; }
  catch { return []; }
  if (!b || (!b.text && !b.dialogText && !b.controls.length)) return [];
  const prev = winId && !full ? lastBriefs.get(winId) : undefined;
  if (winId) rememberBrief(winId, b);
  if (prev) {
    const delta = diffPageBrief(prev, b);
    if (delta) return delta;
  }
  const inner: string[] = [];
  if (b.dialogText) inner.push(`弹窗内容：\n${b.dialogText}`);
  if (b.text) inner.push(`正文摘要（${b.text.length}/${b.total} 字，取自 ${b.source}${b.total > b.text.length ? "；完整正文用 get_page_text" : ""}）：\n${b.text}`);
  if (b.controls.length) {
    const more = b.totalControls > b.controls.length ? `（另有 ${b.totalControls - b.controls.length} 个，完整结构用 read_page --filter interactive 或 find）` : "";
    inner.push(`可交互元素（${b.controls.length}/${b.totalControls}${more}）：\n${b.controls.map((c) => `  ${c}`).join("\n")}`);
  }
  return pageContent(inner);
}

async function snapshotPage(ctx: Ctx, w: DebugWindow, sess: Session): Promise<void> {
  try {
    const scan = await ctx.host.peek(sess, scanPage, [{}]) as PageScan | undefined;
    if (!scan) return;
    const dir = writeScan(ctx, w, scan, "snapshot");
    const api = clues(scan.objects);
    w.page = { canvas: scan.canvas, api, dir, fresh: scan.canvas || api.length > 0 };
    w.apiUrl = scan.url.split("#")[0]!;
  } catch { /* 页面在跳转、受限页面：下一步再说 */ }
}

const SPECS: Record<string, ArgSpec> = {
  navigate: { switches: ["close"] },
  computer: { values: ["scale", "modifiers", "repeat", "ref", "to", "find"], switches: ["close", "force"] },
  form_input: { values: ["find"], switches: ["close"] },
  read_page: { values: ["filter", "depth", "ref", "max-chars"] },
  find: { values: [] },
  get_page_text: { values: ["max"] },
  inspect: { values: ["path"] },
  trace: { values: ["seconds"], switches: ["stop"] },
  eval: { values: ["max"] },
  steps: { values: [], switches: ["close"] },
  request: {
    values: ["method", "json", "body", "header", "headers", "auth", "auth-query", "warm-url", "max", "timeout"],
    switches: ["retry-on-auth", "close"],
    short: { X: "method", H: "header" },
  },
};

const TRACE_SECONDS = 10;

function writeScan(ctx: Ctx, w: DebugWindow, scan: PageScan, kind: string): string {
  const site = normalizeSite(siteOfUrl(scan.url)) || w.site;
  const seq = String(ctx.log.reserve()).padStart(6, "0");
  ctx.log.putFile(w.id, `page-api/${seq}-${kind}.json`, JSON.stringify({ url: ctx.ingest.sanitizer.url(scan.url).bareUrl, canvas: scan.canvas, objects: scan.objects }, null, 1));
  mergeScan(ctx.log.dir, site, scan);
  return ctx.log.abs(w.id, "page-api");
}

async function collectTrace(ctx: Ctx, w: DebugWindow, sess: Session): Promise<string[]> {
  const paths = w.trace?.paths ?? [];
  w.trace = undefined;
  const r = await ctx.host.peek(sess, traceEnd);
  if (!r?.found) return [`提醒：trace 的记录丢了：页面跳转或刷新过（${paths.join("、")}）。重新 trace，操作时不要离开这个页面`];
  const calls = r.calls.map((c: TraceCall) => ctx.ingest.sanitizer.body(c) as TraceCall);
  if (!calls.length) return [`trace：${paths.join("、")} 没有被调用：页面可能走了别的函数，或内部直接用了原函数的引用；换上一层或相邻的函数再试`];
  const rel = ctx.log.putFile(w.id, `calls/${String(ctx.log.reserve()).padStart(6, "0")}-trace.json`, JSON.stringify(calls, null, 1));
  const site = normalizeSite(siteOfUrl(w.url)) || w.site;
  const sum = mergeCalls(ctx.log.dir, site, calls);
  return [`trace：${calls.length} 次调用${r.dropped ? `（另有 ${r.dropped} 次超过上限没记）` : ""}，详情：${ctx.log.abs(w.id, rel)}`, ...sum.slice(0, 10).map((c) => `  ${c.path} ×${c.count} 参数 (${c.args.join(", ")})`)];
}

/** 判断这个 debug 窗口是否产生了尚未沉淀为 action 的有效请求或交互操作。 */
function hasUnprecipitatedWork(ctx: Ctx, w: DebugWindow): boolean {
  const allActions = listActions(ctx.log.dir);
  if (allActions.some((a) => a.fromWindow === w.id)) return false;
  const rows = ctx.log.readRows(w.id, { limit: 50_000 });
  const sites = new Set(rows.map((r) => r.site ?? w.site).filter(Boolean));
  const covered = new Set<string>();
  for (const s of sites) for (const ep of coveredEndpoints(ctx.log.dir, s).keys()) covered.add(ep);
  const { shown } = shownRequests(rows, new Map());
  if (shown.some((r) => r.endpoint && !covered.has(r.endpoint))) return true;
  return w.ops > 0;
}

function distillPromptLine(ctx: Ctx, w: DebugWindow, out: Output, opts: { closing?: boolean } = {}): string | undefined {
  if (w.mode === "test") return undefined;
  if (out.caller?.role === "distiller" || out.caller?.role === "optimizer") return undefined;
  if (!opts.closing && w.distillPrompted) return undefined;
  if (!hasUnprecipitatedWork(ctx, w)) return undefined;
  w.distillPrompted = true;
  out.rec.promptedDistill = true;
  return `未沉淀窗口：${ctx.log.winDir(w.id)} —— 完成本次用户任务后，启动一个后台 subagent（继承当前强模型，不降级为快速/轻模型；不支持后台则普通 subagent）读取 ${DISTILLER_FILE} 并处理该窗口目录`;
}

async function closeChannel(name: string, mode: DebugMode, ctx: Ctx, out: Output): Promise<void> {
  const w = ctx.debug.of(name, mode);
  if (!w) return out.line(`ok ${name} 没有开着的 ${mode} 窗口`);
  out.rec.window = w.id;
  out.rec.ops = w.ops;
  if (w.trace && w.open) { try { await collectTrace(ctx, w, (await ctx.debug.page(w)).sess); } catch { /* 页面没了 */ } }
  if (mode === "test") {
    const fin = await finishTestWindow(ctx, w);
    return out.line(`ok 已关掉 ${name} 的 test 窗口（${fin.note}）`);
  }
  const prompt = distillPromptLine(ctx, w, out, { closing: true });
  await ctx.debug.close(w, "cmd");
  out.line([`ok 已关掉 ${name} 的 debug 窗口`, `窗口目录：${ctx.log.winDir(w.id)}（日志留着）`, ...(prompt ? [prompt] : [])].join("\n"));
}

async function windowCommand(name: string, sub: string, argv: string[], ctx: Ctx, out: Output, mode: DebugMode = "debug"): Promise<void> {
  if (!ctx.debug.claim(name, mode)) return out.fail(`${name} 的 ${mode} 窗口上一条命令还没结束：等它返回后再发（同一个窗口上的命令要一条一条发，不要并行）`);
  try {
    await windowCommandInner(name, sub, argv, ctx, out, mode);
    const w = ctx.debug.of(name, mode);
    if (w) {
      out.rec.window = w.id;
      out.rec.ops = w.ops;
      if (out.code === EXIT.ok && mode === "debug") {
        const prompt = distillPromptLine(ctx, w, out);
        if (prompt) out.line(prompt);
      }
    }
  } finally {
    ctx.debug.release(name, mode);
  }
}

async function windowCommandInner(name: string, sub: string, argv: string[], ctx: Ctx, out: Output, mode: DebugMode): Promise<void> {
  const a = parseArgs(argv, SPECS[sub] ?? {});
  if ("error" in a) return out.usage(a.error);
  const autoClose = a.switches.has("close");
  let computer: ComputerCmd | undefined;
  if (sub === "computer") {
    if (a.rest[0]) out.rec.sub = a.rest[0];
    const parsed = parseComputer(a.rest, { scale: valueOf(a, "scale"), modifiers: valueOf(a, "modifiers"), repeat: valueOf(a, "repeat"), ref: valueOf(a, "ref"), to: valueOf(a, "to"), find: valueOf(a, "find"), force: a.switches?.has("force") === true });
    if ("error" in parsed) return out.usage(parsed.error);
    computer = parsed.cmd;
    out.rec.sub = computer.action;
  }
  let look: Record<string, unknown> | undefined;
  if (sub === "read_page") {
    const filter = valueOf(a, "filter") ?? "all";
    if (filter !== "all" && filter !== "interactive") return out.usage("--filter 是 interactive 或 all");
    const depth = Number(valueOf(a, "depth") ?? 15), maxChars = Number(valueOf(a, "max-chars") ?? 50_000);
    if (!(depth >= 1 && depth <= 100) || !(maxChars >= 1000)) return out.usage("--depth 是 1 到 100，--max-chars 至少 1000");
    const ref = valueOf(a, "ref");
    if (ref !== undefined && !REF.test(ref)) return out.usage(`--ref 要写成 ref_数字（read_page、find 给出的），收到：${ref}`);
    if (a.rest.length) return out.usage(`多余的参数：${a.rest.join(" ")}。用法：spr debug ${name} read_page [--filter interactive|all] [--depth 15] [--ref ref_N] [--max-chars 50000]`);
    look = { filter, depth, maxChars, ...(ref ? { ref } : {}) };
  } else if (sub === "find") {
    if (!a.rest.length) return out.usage(`用法：spr debug ${name} find "<查询>"（按目的或文字找，如 "搜索框"、"评论"）`);
    look = { query: a.rest.join(" ") };
  } else if (sub === "get_page_text") {
    const max = Number(valueOf(a, "max") ?? 20_000);
    if (!(max >= 100)) return out.usage("--max 至少 100");
    if (a.rest.length) return out.usage(`多余的参数：${a.rest.join(" ")}。用法：spr debug ${name} get_page_text [--max 20000]`);
    look = { max };
  } else if (sub === "inspect") {
    const at = valueOf(a, "path");
    if (!at || a.rest.length) return out.usage(`用法：spr debug ${name} inspect --path <对象路径>（如 SpreadsheetApp.behaviorApi；页面接口的快照先看窗口目录的 page-api/）`);
    look = { path: at };
  } else if (sub === "trace") {
    const seconds = Number(valueOf(a, "seconds") ?? TRACE_SECONDS);
    const stop = a.switches?.has("stop") === true;
    if (!(seconds >= 1 && seconds <= 120)) return out.usage("--seconds 是 1 到 120");
    if (stop ? a.rest.length : !a.rest.length) return out.usage(`用法：spr debug ${name} trace <函数路径…> [--seconds ${TRACE_SECONDS}]，或 trace --stop 提前取记录`);
    look = { paths: a.rest, seconds, stop };
  } else if (sub === "eval") {
    const max = Number(valueOf(a, "max") ?? 8000);
    if (!(max >= 100)) return out.usage("--max 至少 100");
    const code = a.rest.join(" ").trim();
    if (!code) return out.usage(`用法：spr debug ${name} eval '<JS 表达式或函数>' [--max 8000]（如 'document.title' 或 '() => location.href'）`);
    look = { code, max };
  }
  let form: { ref?: string; find?: string; value: string } | undefined;
  if (sub === "form_input") {
    const findQuery = valueOf(a, "find");
    if (findQuery !== undefined) {
      if (!findQuery.trim() || !a.rest.length) return out.usage(`用法：spr debug ${name} form_input --find "<查询>" <值>`);
      form = { find: findQuery.trim(), value: a.rest.join(" ") };
    } else {
      const [ref, ...value] = a.rest;
      if (!ref || !REF.test(ref) || !value.length) return out.usage(`用法：spr debug ${name} form_input <ref_N> <值> 或 form_input --find "<查询>" <值>（文本框写文字，下拉框写选项文字或值，复选框写 true / false）`);
      form = { ref, value: value.join(" ") };
    }
  }
  let batchSteps: DebugStep[] | undefined;
  if (sub === "steps") {
    const rawJson = a.rest.join(" ").trim();
    if (!rawJson) return out.usage(`用法：spr debug ${name} steps '[{"op":"form_input","ref":"ref_1","value":"…"},{"op":"click","find":"提交"}]'`);
    const parsedSteps = parseSteps(rawJson);
    if ("error" in parsedSteps) return out.usage(parsedSteps.error);
    batchSteps = parsedSteps.steps;
  }
  let goTo: string | undefined;
  if (sub === "request") {
    return runDebugRequest(name, a, ctx, out, mode, autoClose);
  }
  if (sub === "navigate") {
    const given = a.rest[0];
    if (!given || a.rest.length > 1) return out.usage(`用法：spr ${mode} ${name} navigate <网址|tab 号|back|forward>${mode === "test" ? " [--close]" : ""}`);
    if (given === "back" || given === "forward") {
      if (!ctx.debug.of(name, mode)) return out.usage(notOpen(name, mode));
      goTo = given;
    } else {
      const start = await resolveStartUrl(ctx, given);
      if ("error" in start) return out.usage(`navigate ${start.error}`);
      goTo = start.url;
      if (!ctx.debug.of(name, mode)) return openWindow(name, goTo, ctx, out, mode, autoClose);
    }
  }
  const lookOnly = LOOK_TOOLS.has(sub) || (computer !== undefined && LOOK_ONLY.has(computer.action));
  const counted = !lookOnly;
  let w: DebugWindow;
  let sess: Session;
  // steps 首步为 navigate 且窗口未开时，自动建窗并一口气执行完所有步骤（配合 --close 可 1 轮跑完多路由烟测）
  if (sub === "steps" && batchSteps && !ctx.debug.of(name, mode) && batchSteps[0]?.op === "navigate") {
    const start = await resolveStartUrl(ctx, batchSteps[0].url!);
    if ("error" in start) return out.usage(`steps 第 1 步 navigate ${start.error}`);
    batchSteps[0] = { ...batchSteps[0], url: start.url };
    await ctx.ensureExtension();
    const initialSite = normalizeSite(siteOfUrl(start.url));
    w = ctx.debug.create({ compose: name, site: initialSite, url: start.url, mode });
    out.rec.window = w.id;
    out.rec.site = initialSite;
    sess = await ctx.debug.ensureSession(w);
  } else {
    const found = ctx.debug.forOp(name, counted, mode);
    if ("error" in found) return found.usage ? out.usage(found.error) : out.fail(found.error);
    w = found;
    await ctx.ensureExtension();
    ({ sess } = await ctx.debug.page(w));
  }
  const id = w.id;
  const head: string[] = [];
  w.lastActive = Date.now();
  if (w.trace && sub !== "trace" && Date.now() >= w.trace.until) head.push(...await collectTrace(ctx, w, sess));
  const shotFile = async (kind: string, args: { region?: number[]; scale?: number } = {}): Promise<{ file: string; w: number; h: number; vw: number; vh: number }> => {
    const shot = (await ctx.host.op(sess, "screenshot", args)) as { data: string; mime: string; w: number; h: number; vw: number; vh: number };
    const rel = ctx.log.putFile(id, `screenshots/${String(ctx.log.reserve()).padStart(6, "0")}-${kind}.${shot.mime.includes("png") ? "png" : "jpg"}`, Buffer.from(shot.data, "base64"));
    return { file: ctx.log.abs(id, rel), w: shot.w, h: shot.h, vw: shot.vw, vh: shot.vh };
  };
  if (computer?.action === "screenshot" || computer?.action === "zoom") {
    const zoom = computer.action === "zoom";
    const shot = await shotFile(computer.action, { ...(zoom ? { region: computer.region } : {}), ...(computer.scale ? { scale: computer.scale } : {}) });
    ctx.debug.save(w);
    const how = zoom ? `区域 [${computer.region!.join(", ")}] 放大看；图上的坐标不是页面坐标，点的时候用这个区域在整页截图里的坐标` : computer.scale ? `缩小到 ${computer.scale}；坐标仍按视口 ${shot.vw}×${shot.vh} 算（图上的坐标除以 ${computer.scale}）` : "图上的像素坐标就是 computer 操作的坐标，左上角 (0,0)";
    return out.line([`ok ${computer.action} ${shot.w}×${shot.h}`, ...head, `文件：${shot.file}（用读图片的方式看；${how}；页面变了要重新截）`].join("\n"));
  }
  if (sub === "inspect" || sub === "trace") {
    const lines = sub === "inspect" ? await inspectTool(ctx, w, sess, String(look!.path)) : await traceTool(ctx, w, sess, look!);
    ctx.debug.save(w);
    return out.line(lines.join("\n"));
  }
  if (look) {
    const lines = await lookTool(ctx, w, sess, sub, look);
    ctx.debug.save(w);
    return out.line([lines[0]!, ...head, ...lines.slice(1)].join("\n"));
  }
  let first = `ok ${sub}${computer ? ` ${computer.action}` : ""}`;
  const body: string[] = [];
  const inputs: string[] = [];
  let navigated = false;
  if (sub === "steps" && batchSteps) {
    let doneCount = 0;
    let stopReason: string | undefined;
    for (let i = 0; i < batchSteps.length; i++) {
      const st = batchSteps[i]!;
      if (i > 0 && st.find) await new Promise((r) => setTimeout(r, 150));
      try {
        if (st.op === "navigate") {
          const resolved = await resolveStartUrl(ctx, st.url!);
          if ("error" in resolved) { stopReason = `第 ${i + 1} 步（navigate）${resolved.error}`; break; }
          const res = (await ctx.host.op(sess, "navigate", { url: resolved.url })) as { url: string; title: string };
          w.url = res.url;
          w.title = res.title;
          navigated = true;
          w.ops++;
          doneCount++;
          body.push(`#${i + 1} navigate → ${res.url} "${res.title}"`);
          if (i < batchSteps.length - 1) await ctx.host.quiet(sess);
        } else if (st.op === "wait") {
          const done = sess.tab !== undefined ? ctx.win.busy(sess.tab) : () => {};
          try { await new Promise((r) => setTimeout(r, st.seconds! * 1000)); } finally { done(); }
          doneCount++;
          body.push(`#${i + 1} wait ${st.seconds}s`);
        } else if (st.op === "screenshot") {
          const shot = await shotFile(st.label ? `step-${i + 1}-${st.label}` : `step-${i + 1}`, st.scale ? { scale: st.scale } : {});
          doneCount++;
          body.push(`#${i + 1} screenshot ${shot.w}×${shot.h} → ${shot.file}`);
        } else if (st.op === "text") {
          const r = (await ctx.host.op(sess, "get_page_text", { max: st.max ?? 3000 })) as { url: string; title: string; total: number; text: string };
          doneCount++;
          body.push(`#${i + 1} text (${r.text.length}/${r.total} 字) ${r.url} "${r.title}"`, ...pageContent([r.text]));
        } else {
          let ref = st.ref;
          if (st.find) {
            const hit = await resolveFindRef(ctx, sess, st.find, {
              preferInteractive: true,
              ...(st.role ? { role: st.role } : {}),
              ...(st.exact ? { exact: true } : {}),
              ...(st.nth !== undefined ? { nth: st.nth } : {}),
            });
            if ("error" in hit) { stopReason = `第 ${i + 1} 步（${st.op}）${hit.error}`; break; }
            if ("ambiguous" in hit) {
              stopReason = `第 ${i + 1} 步（${st.op}）--find "${st.find}" 匹配到 ${hit.ambiguous.length} 个候选，请改用明确 ref、加 nth（如 "nth": 0）/ role / exact 或更具体的关键词`;
              body.push(...formatFindItems(hit.ambiguous, hit.more));
              break;
            }
            ref = hit.ref;
          }
          const action = st.op === "click" ? "left_click" : st.op;
          const payload: Record<string, unknown> = {
            action,
            ...(ref ? { ref } : {}),
            ...(!ref && st.css ? { loc: { css: st.css, ...(st.nth !== undefined ? { nth: st.nth } : {}) } } : {}),
            ...(st.x !== undefined ? { x: st.x, y: st.y } : {}),
            ...(st.force ? { force: true } : {}),
            ...(st.value !== undefined ? { value: st.value } : {}),
            ...(st.text !== undefined ? { text: st.text } : {}),
            ...(st.keys !== undefined ? { keys: st.keys } : {}),
            ...(st.repeat !== undefined ? { repeat: st.repeat } : {}),
            ...(st.direction !== undefined ? { direction: st.direction, amount: st.amount ?? 3 } : {}),
          };
          const res = (await ctx.host.op(sess, "input", payload)) as InputResult;
          if (st.value) inputs.push(st.value);
          if (st.text) inputs.push(st.text);
          if (res.navigated) navigated = true;
          w.ops++;
          doneCount++;
          const briefLine = inputLines(res, action)[0] ?? "";
          body.push(`#${i + 1} ${action}${st.find ? ` --find "${st.find}"${st.nth !== undefined ? `[${st.nth}]` : ""}` : st.css ? ` css="${st.css}"` : ref ? ` ${ref}` : ""}${briefLine ? `：${briefLine}` : ""}`);
          if (res.navigated && i < batchSteps.length - 1) await ctx.host.quiet(sess);
        }
      } catch (e) {
        stopReason = `第 ${i + 1} 步（${st.op}）失败：${e instanceof Error ? e.message : String(e)}`;
        break;
      }
    }
    first = stopReason
      ? `fail steps 已完成 ${doneCount}/${batchSteps.length} 步，停在：${stopReason}`
      : `ok steps 完成 ${doneCount}/${batchSteps.length} 步`;
    if (stopReason) {
      out.code = EXIT.fail;
      if (!autoClose) body.push(`提示：${mode} 窗口「${name}」仍开着，可直接对该窗口发剩余 steps 或 computer 续跑（不必重开新窗口）`);
    }
  } else if (sub === "navigate") {
    const res = (await ctx.host.op(sess, "navigate", { url: goTo })) as { url: string; title: string };
    first = `ok 已打开 ${res.url} "${res.title}"`;
  } else if (computer?.action === "wait") {
    const done = sess.tab !== undefined ? ctx.win.busy(sess.tab) : () => {};
    try { await new Promise((r) => setTimeout(r, computer!.seconds! * 1000)); } finally { done(); }
    first = `ok wait ${computer.seconds}s`;
  } else {
    const findQuery = computer?.find ?? form?.find;
    let resolvedRef = computer?.ref ?? form?.ref;
    if (findQuery) {
      const hit = await resolveFindRef(ctx, sess, findQuery, { preferInteractive: true });
      if ("error" in hit) return out.fail(hit.error);
      if ("ambiguous" in hit) {
        ctx.debug.save(w);
        return out.line([
          `ok find "${findQuery}" 命中 ${hit.ambiguous.length} 个（有歧义未执行操作，请用 --ref ref_N 指定）`,
          ...head,
          ...formatFindItems(hit.ambiguous, hit.more),
        ].join("\n"));
      }
      resolvedRef = hit.ref;
      body.push(`定位命中：--find "${findQuery}" → ${hit.label}`);
    }
    const { action, find: _f, ...rest } = computer ?? { action: "form_input" };
    const res = (await ctx.host.op(sess, "input", { action, ...rest, ...(resolvedRef ? { ref: resolvedRef } : {}), ...(form ? { value: form.value } : {}) })) as InputResult;
    if (computer?.text) inputs.push(computer.text);
    if (form?.value) inputs.push(form.value);
    navigated = res.navigated === true;
    body.push(...inputLines(res, action));
  }
  if (counted && sub !== "steps") w.ops++;
  const q = await ctx.host.quiet(sess);
  if (mode === "debug" && counted && (sub === "navigate" || w.ops === 1 || navigated)) await snapshotPage(ctx, w, sess);
  body.push(q.settled ? `稳定：页面已安静，等了 ${(q.waitedMs / 1000).toFixed(1)}s` : `稳定：等了 ${(q.waitedMs / 1000).toFixed(1)}s 页面还在变化（晚到的请求用 computer wait 等一会儿再看）`);
  if (computer?.action === "scroll") body.push(`截图：${(await shotFile("scroll")).file}（滚动之后的样子）`);
  const brief = await pageBriefLines(ctx, sess, w.id, sub === "navigate" || navigated);
  if (mode === "test") {
    const health = collectTestHealth(ctx, w, out);
    ctx.debug.save(w);
    const closedLine = autoClose ? [(await finishTestWindow(ctx, w)).note] : [];
    out.line([first, ...head, ...body, ...health, ...brief, ...closedLine].join("\n"));
    return;
  }
  const obs = await observe(ctx, w, sess, inputs);
  ctx.debug.save(w);
  if (autoClose) {
    const prompt = distillPromptLine(ctx, w, out, { closing: true });
    await ctx.debug.close(w, "cmd");
    out.line([first, ...head, ...body, obs, ...brief, `已关闭 debug 窗口（日志留着：${ctx.log.winDir(w.id)}）`, ...(prompt ? [prompt] : [])].join("\n"));
    return;
  }
  out.line([first, ...head, ...body, obs, ...brief].join("\n"));
}

type FindItem = { ref: string; role: string; name: string; interactive?: boolean; x: number; y: number; offViewport: boolean; loc: unknown };
type FindRes = { more: number; items: FindItem[] };
type ResolveFindOpts = { preferInteractive?: boolean; role?: string; exact?: boolean; nth?: number };

function formatFindItems(items: FindItem[], more: number): string[] {
  return pageContent([
    ...items.map((e, idx) => `  [${idx}] ${e.ref} ${e.role} "${e.name}" (${e.x},${e.y})${e.offViewport ? " 视口外" : ""}  定位：${JSON.stringify(e.loc)}`),
    ...(more ? [`  （另有 ${more} 个没列，写得更具体些）`] : []),
  ]);
}

/** 一步寻址：支持 role/exact/nth 与可交互优先消歧；同层级仍有多候选时返回歧义列表避免误点。 */
async function resolveFindRef(
  ctx: Ctx,
  sess: Session,
  query: string,
  opts: ResolveFindOpts = {},
): Promise<{ ref: string; label: string } | { ambiguous: FindItem[]; more: number } | { error: string }> {
  const r = (await ctx.host.op(sess, "find", {
    query,
    ...(opts.role ? { role: opts.role } : {}),
    ...(opts.exact ? { exact: true } : {}),
  })) as FindRes;
  if (!r.items.length) {
    const qual = [opts.role ? `role=${opts.role}` : "", opts.exact ? "exact" : ""].filter(Boolean).join(", ");
    return { error: `没有找到「${query}」${qual ? `（${qual}）` : ""}：换个说法或用 read_page --filter interactive` };
  }
  const pick = (it: FindItem) => ({ ref: it.ref, label: `${it.ref} ${it.role} "${it.name}"` });
  if (opts.nth !== undefined) {
    const it = r.items[opts.nth];
    if (!it) return { error: `「${query}」的 nth=${opts.nth} 超出范围（共 ${r.items.length} 个候选，可用 0..${r.items.length - 1}）` };
    return pick(it);
  }
  if (r.items.length === 1 && !r.more) return pick(r.items[0]!);
  const q = query.trim().toLowerCase();
  const exact = r.items.filter((it) => it.name.trim().toLowerCase() === q);
  if (exact.length === 1) return pick(exact[0]!);
  if (exact.length > 1 && opts.preferInteractive) {
    const exactInter = exact.filter((it) => it.interactive === true);
    if (exactInter.length === 1) return pick(exactInter[0]!);
  }
  if (opts.preferInteractive && !r.more) {
    const inter = r.items.filter((it) => it.interactive === true);
    if (inter.length === 1) return pick(inter[0]!);
  }
  return { ambiguous: r.items.slice(0, 10), more: r.more + Math.max(0, r.items.length - 10) };
}

type DebugStep = {
  op: "navigate" | "click" | "left_click" | "right_click" | "double_click" | "triple_click" | "hover" | "scroll_to" | "form_input" | "type" | "key" | "scroll" | "wait" | "screenshot" | "text";
  url?: string;
  ref?: string;
  find?: string;
  css?: string;
  role?: string;
  exact?: boolean;
  nth?: number;
  force?: boolean;
  x?: number;
  y?: number;
  value?: string;
  text?: string;
  keys?: string;
  repeat?: number;
  direction?: string;
  amount?: number;
  seconds?: number;
  scale?: number;
  label?: string;
  max?: number;
};

const STEP_OPS = new Set(["navigate", "click", "left_click", "right_click", "double_click", "triple_click", "hover", "scroll_to", "form_input", "type", "key", "scroll", "wait", "screenshot", "text"]);
const POINTER_STEP_OPS = new Set(["click", "left_click", "right_click", "double_click", "triple_click", "hover", "scroll_to"]);

function parseSteps(rawJson: string): { steps: DebugStep[] } | { error: string } {
  let arr: unknown;
  try { arr = JSON.parse(rawJson); } catch { return { error: "steps 要传入合法的 JSON 数组，如 '[{\"op\":\"click\",\"find\":\"提交\"}]'" }; }
  if (!Array.isArray(arr) || arr.length === 0 || arr.length > 20) return { error: "steps 要是 1 到 20 步的 JSON 数组" };
  const steps: DebugStep[] = [];
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i];
    if (!it || typeof it !== "object" || Array.isArray(it)) return { error: `第 ${i + 1} 步要是对象` };
    const s = it as Record<string, unknown>;
    const op = String(s.op ?? "");
    if (!STEP_OPS.has(op)) return { error: `第 ${i + 1} 步不认识的 op「${op}」；支持：${[...STEP_OPS].join("、")}` };
    const ref = s.ref !== undefined ? String(s.ref) : undefined;
    if (ref !== undefined && !REF.test(ref)) return { error: `第 ${i + 1} 步 ref 要写成 ref_数字，收到：${ref}` };
    const find = s.find !== undefined ? String(s.find).trim() : undefined;
    const css = s.css !== undefined ? String(s.css).trim() : undefined;
    if (s.css !== undefined && !css) return { error: `第 ${i + 1} 步 css 不能为空` };
    const role = s.role !== undefined ? String(s.role).trim() : undefined;
    const exact = s.exact === true ? true : undefined;
    const force = s.force === true ? true : undefined;
    let nth: number | undefined;
    if (s.nth !== undefined) {
      nth = Number(s.nth);
      if (!Number.isInteger(nth) || nth < 0) return { error: `第 ${i + 1} 步 nth 要是非负整数，收到：${s.nth}` };
    }
    const targetOpts = {
      ...(ref ? { ref } : {}),
      ...(find ? { find } : {}),
      ...(css ? { css } : {}),
      ...(role ? { role } : {}),
      ...(exact ? { exact } : {}),
      ...(nth !== undefined ? { nth } : {}),
      ...(force ? { force } : {}),
    };
    if (op === "navigate") {
      const url = String(s.url ?? "").trim();
      if (!url) return { error: `第 ${i + 1} 步 navigate 缺少 url` };
      steps.push({ op: "navigate", url });
    } else if (op === "wait") {
      const sec = Number(s.seconds ?? 1);
      if (!(sec > 0 && sec <= 10)) return { error: `第 ${i + 1} 步 wait 的 seconds 要在 0 到 10 之间` };
      steps.push({ op: "wait", seconds: sec });
    } else if (op === "screenshot") {
      const scale = s.scale !== undefined ? Number(s.scale) : undefined;
      if (scale !== undefined && !(scale > 0 && scale <= 1)) return { error: `第 ${i + 1} 步 screenshot 的 scale 要在 0 到 1 之间` };
      const label = s.label !== undefined ? String(s.label).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 32) : undefined;
      steps.push({ op: "screenshot", ...(scale ? { scale } : {}), ...(label ? { label } : {}) });
    } else if (op === "text") {
      const max = s.max !== undefined ? Number(s.max) : undefined;
      if (max !== undefined && !(max >= 100 && max <= 50_000)) return { error: `第 ${i + 1} 步 text 的 max 要在 100 到 50000 之间` };
      steps.push({ op: "text", ...(max ? { max } : {}) });
    } else if (op === "form_input") {
      if (!ref && !find && !css) return { error: `第 ${i + 1} 步 form_input 要提供 ref、find 或 css` };
      if (s.value === undefined) return { error: `第 ${i + 1} 步 form_input 缺少 value` };
      steps.push({ op: "form_input", ...targetOpts, value: String(s.value) });
    } else if (op === "type") {
      if (s.text === undefined) return { error: `第 ${i + 1} 步 type 缺少 text` };
      steps.push({ op: "type", text: String(s.text), ...targetOpts });
    } else if (op === "key") {
      const keys = String(s.keys ?? "").trim();
      if (!keys) return { error: `第 ${i + 1} 步 key 缺少 keys` };
      const repeat = s.repeat !== undefined ? Number(s.repeat) : undefined;
      if (repeat !== undefined && (!Number.isInteger(repeat) || repeat < 1 || repeat > 100)) return { error: `第 ${i + 1} 步 repeat 要是 1 到 100 的整数` };
      steps.push({ op: "key", keys, ...(repeat ? { repeat } : {}), ...targetOpts });
    } else if (op === "scroll") {
      const direction = String(s.direction ?? "down");
      if (!["up", "down", "left", "right"].includes(direction)) return { error: `第 ${i + 1} 步 scroll 的 direction 要是 up/down/left/right` };
      const amount = s.amount !== undefined ? Math.min(Math.max(1, Number(s.amount)), 10) : 3;
      steps.push({ op: "scroll", direction, amount, ...targetOpts });
    } else if (POINTER_STEP_OPS.has(op)) {
      const hasXY = typeof s.x === "number" && typeof s.y === "number";
      if (!ref && !find && !css && !hasXY) return { error: `第 ${i + 1} 步 ${op} 要提供 ref、find、css 或 x/y 坐标` };
      steps.push({ op: op as DebugStep["op"], ...targetOpts, ...(hasXY ? { x: s.x as number, y: s.y as number } : {}) });
    }
  }
  return { steps };
}

const REQUEST_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

function parseJsonObjectArg(raw: string | undefined, flag: string): { value?: Record<string, string> } | { error: string } {
  if (raw === undefined) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: `--${flag} 必须是 JSON 对象，如 '{"k":"v"}'` };
    return { value: Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)])) };
  } catch {
    return { error: `--${flag} 不是合法 JSON：${raw.slice(0, 80)}` };
  }
}

/** spr debug|test <名> request [方法] <网址> ...：带登录态直接试探接口，debug 模式落盘 requests/ 并可由 distiller 沉淀。 */
async function runDebugRequest(name: string, a: Args, ctx: Ctx, out: Output, mode: DebugMode = "debug", autoClose = false): Promise<void> {
  let method = valueOf(a, "method")?.toUpperCase();
  let rawUrl: string | undefined;
  if (a.rest.length === 1) {
    rawUrl = a.rest[0];
  } else if (a.rest.length === 2 && REQUEST_METHODS.has(a.rest[0]!.toUpperCase())) {
    method ??= a.rest[0]!.toUpperCase();
    rawUrl = a.rest[1];
  } else {
    return out.usage(`用法：spr ${mode} ${name} request [GET|POST|...] <网址> [--method POST] [--json '<JSON>'] [--body '<文本>'] [--header 'K: V'] [--auth '<JSON>'] [--max 8000]`);
  }
  if (!rawUrl || !siteOfUrl(rawUrl)) return out.usage(`request 需要完整的 http(s) 网址，收到：${rawUrl ?? "（空）"}`);
  if (method && !REQUEST_METHODS.has(method)) return out.usage(`不支持的 HTTP 方法「${method}」`);
  const jsonRaw = valueOf(a, "json");
  const bodyRaw = valueOf(a, "body");
  if (jsonRaw !== undefined && bodyRaw !== undefined) return out.usage("--json 和 --body 不能同时传");
  let jsonBody: unknown;
  if (jsonRaw !== undefined) {
    try { jsonBody = JSON.parse(jsonRaw); } catch { return out.usage(`--json 不是合法 JSON：${jsonRaw.slice(0, 80)}`); }
  }
  const headersObj = parseJsonObjectArg(valueOf(a, "headers"), "headers");
  if ("error" in headersObj) return out.usage(headersObj.error);
  const headers: Record<string, string> = { ...(headersObj.value ?? {}) };
  for (const h of a.values.get("header") ?? []) {
    const idx = h.indexOf(":");
    if (idx <= 0) return out.usage(`--header 要写成 "Key: Value"，收到：${h}`);
    headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();
  }
  const authObj = parseJsonObjectArg(valueOf(a, "auth"), "auth");
  if ("error" in authObj) return out.usage(authObj.error);
  const authQueryObj = parseJsonObjectArg(valueOf(a, "auth-query"), "auth-query");
  if ("error" in authQueryObj) return out.usage(authQueryObj.error);
  const warmUrl = valueOf(a, "warm-url");
  if (warmUrl !== undefined && !siteOfUrl(warmUrl)) return out.usage(`--warm-url 需要完整的 http(s) 网址，收到：${warmUrl}`);
  const maxChars = Number(valueOf(a, "max") ?? 8000);
  if (!(maxChars >= 100)) return out.usage("--max 至少 100");
  const timeoutRaw = valueOf(a, "timeout");
  let timeoutMs: number | undefined;
  if (timeoutRaw !== undefined) {
    const sec = Number(timeoutRaw);
    if (!Number.isFinite(sec) || sec <= 0 || sec > 300) return out.usage(`--timeout 要是 1 到 300 之间的秒数，收到：${timeoutRaw}`);
    timeoutMs = sec * 1000;
  }

  await ctx.ensureExtension();
  const targetSite = normalizeSite(siteOfUrl(rawUrl));
  let w = ctx.debug.of(name, mode);
  let newlyOpened = false;
  if (!w) {
    w = ctx.debug.create({ compose: name, site: targetSite, url: rawUrl, mode });
    newlyOpened = true;
  } else {
    const checked = ctx.debug.forOp(name, true, mode);
    if ("error" in checked) return checked.usage ? out.usage(checked.error) : out.fail(checked.error);
  }
  out.rec.window = w.id;
  out.rec.site = targetSite || w.site;

  const sess = await ctx.debug.ensureSession(w);
  w.lastActive = Date.now();
  const finalMethod = method ?? (jsonBody !== undefined || bodyRaw !== undefined ? "POST" : "GET");
  const reqArgs: Record<string, unknown> = {
    url: rawUrl,
    method: finalMethod,
    ...(jsonBody !== undefined ? { json: jsonBody } : bodyRaw !== undefined ? { body: bodyRaw } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(authObj.value ? { auth: authObj.value } : {}),
    ...(authQueryObj.value ? { authQuery: authQueryObj.value } : {}),
    ...(warmUrl ? { warmUrl } : {}),
    ...(a.switches.has("retry-on-auth") ? { retryOnAuth: true } : {}),
    ...(timeoutMs ? { timeout: timeoutMs } : {}),
  };

  type ReqResult = { status: number; ct: string; size: number; finalUrl?: string; ms: number; text: string; truncated?: boolean; source: RequestSource };
  const res = (await ctx.host.op(sess, "request", reqArgs)) as ReqResult;
  w.ops++;
  out.rec.ops = w.ops;
  ctx.debug.save(w);

  // debug 模式把试探请求和完整响应落盘到 debug-windows/<id>/requests/，让 distiller 可直接提炼为 action
  const safeUrl = ctx.ingest.sanitizer.url(rawUrl);
  const safeText = typeof res.text === "string" && res.text ? responseText(ctx.ingest.sanitizer, res.text, res.ct) : "";
  let reqRel: string | undefined;
  let respRel: string | undefined;
  if (mode === "debug") {
    const seq = ctx.log.reserve();
    const ep = endpointOf(rawUrl, jsonBody ?? bodyRaw ?? undefined);
    const endpoint = endpointKey(finalMethod, ep.name);
    const stem = requestStem(seq, finalMethod, ep.name);
    respRel = safeText ? `${stem}.response.${bodyExt(res.ct, safeText)}` : undefined;
    if (respRel) ctx.log.putFile(w.id, respRel, safeText);
    const record = {
      seq,
      win: w.id,
      endpoint,
      requestType: "debug-request",
      method: finalMethod,
      url: safeUrl,
      ...(jsonBody !== undefined ? { reqBody: ctx.ingest.sanitizer.body(jsonBody) } : bodyRaw !== undefined ? { reqBody: ctx.ingest.sanitizer.body(bodyRaw) } : {}),
      headersFrom: res.source.from,
      copied: res.source.copied,
      ...(res.source.auth.length ? { auth: res.source.auth } : {}),
      ...(res.source.authQuery.length ? { authQuery: res.source.authQuery } : {}),
      status: res.status,
      ct: res.ct,
      size: res.size,
      ms: res.ms,
      ...(res.finalUrl ? { finalUrl: ctx.ingest.sanitizer.url(res.finalUrl).bareUrl } : {}),
      ...(respRel ? { responseFile: respRel } : {}),
    };
    reqRel = `${stem}.json`;
    ctx.log.putFile(w.id, reqRel, JSON.stringify(record, null, 2));
  }

  const sameSite = mode === "debug" && newlyOpened && targetSite ? listActions(ctx.log.dir, targetSite) : [];
  if (mode === "debug" && newlyOpened) out.rec.siteActions = sameSite.length;
  const existingLine = sameSite.length
    ? `同站已有 action（${targetSite}）：${sameSite.slice(0, 8).map((x) => `${x.name}${x.params.length ? `(${x.params.map((p) => p.split(/[:?\s]/)[0]).join(", ")})` : ""}`).join("、")}${sameSite.length > 8 ? ` 等 ${sameSite.length} 个` : ""}（能直接复用就用 spr run）`
    : undefined;

  const lines: string[] = [
    `ok request ${finalMethod} ${safeUrl.bareUrl} → ${res.status} (${res.ms}ms, ${res.size}B${res.ct ? `, ${res.ct.split(";")[0]}` : ""})`,
    ...(mode === "debug" && newlyOpened ? [`窗口目录：${ctx.log.winDir(w.id)}`] : []),
    ...(existingLine ? [existingLine] : []),
    ...(reqRel ? [`记录文件：${ctx.log.abs(w.id, reqRel)}${respRel ? `（响应：${ctx.log.abs(w.id, respRel)}）` : ""}`] : []),
  ];
  const srcParts = [
    ...(res.source.copied.length ? [`抄自 ${res.source.from.join("、")} 的 ${res.source.copied.join("、")}`] : []),
    ...(res.source.auth.length ? [`auth 现读 ${res.source.auth.join("、")}`] : []),
    ...(res.source.authQuery.length ? [`authQuery 现读 ${res.source.authQuery.join("、")}`] : []),
  ];
  if (srcParts.length) lines.push(`请求头来源：${srcParts.join("；")}`);
  if (safeText) {
    const shown = safeText.slice(0, maxChars);
    const truncNote = safeText.length > maxChars ? `（截断：共 ${safeText.length} 字，显示前 ${maxChars} 字${respRel ? "；完整见响应文件" : ""}）` : "";
    lines.push(...pageContent([`响应正文${truncNote}：\n${shown}`]));
  }
  if (autoClose) {
    if (mode === "test") lines.push((await finishTestWindow(ctx, w)).note);
    else {
      const prompt = distillPromptLine(ctx, w, out);
      await ctx.debug.close(w, "cmd");
      lines.push(`已关闭 debug 窗口（日志留着：${ctx.log.winDir(w.id)}）`, ...(prompt ? [prompt] : []));
    }
  }
  out.line(lines.join("\n"));
}

const REF = /^ref_\d+$/;

async function inspectTool(ctx: Ctx, w: DebugWindow, sess: Session, at: string): Promise<string[]> {
  const scan = await ctx.host.peek(sess, scanPage, [{ path: at }]) as PageScan | undefined;
  if (!scan) return ["fail 这个窗口还没有页面"];
  if (scan.error) return [`ok inspect ${scan.error}`, "下一步：看窗口目录的 page-api/ 有哪些对象"];
  const dir = writeScan(ctx, w, scan, "inspect");
  const top = scan.objects[0];
  if (!top) return [`ok inspect ${at}：是元素、数组这类不展开的值`, "下一步：看窗口目录的 page-api/ 有哪些对象"];
  return [
    `ok inspect ${at}：${scan.objects.length} 个对象（详情：${dir}）`,
    `方法：${top.methods.slice(0, 40).join("、") || "（没有）"}`,
    `子对象：${top.props.filter((p) => !p.includes(":")).slice(0, 40).join("、") || "（没有）"}`,
    ...(top.getters.length ? [`getter（不调用，要看就 inspect --path 到它）：${top.getters.slice(0, 20).join("、")}`] : []),
    "下一步：要参数就 trace <函数路径>，再操作一次页面",
  ];
}

async function traceTool(ctx: Ctx, w: DebugWindow, sess: Session, a: Record<string, unknown>): Promise<string[]> {
  if (a.stop) {
    if (!w.trace) return ["ok 没有在录的 trace"];
    return ["ok trace 结束", ...await collectTrace(ctx, w, sess)];
  }
  const paths = a.paths as string[], seconds = a.seconds as number;
  const r = await ctx.host.peek(sess, traceStart, [paths, seconds]) as { wrapped: string[]; failed: string[] } | undefined;
  if (!r) return ["fail 这个窗口还没有页面"];
  if (!r.wrapped.length) return [`fail 没有包住任何函数：${r.failed.join("；")}`];
  w.trace = { until: Date.now() + seconds * 1000, paths: r.wrapped };
  return [
    `ok trace 录 ${seconds} 秒：${r.wrapped.join("、")}`,
    ...(r.failed.length ? [`没包住：${r.failed.join("；")}`] : []),
    `下一步：现在操作一次页面；到时间后下一条命令会带上记录，或 spr debug ${w.compose} trace --stop。这期间不要跳转页面`,
  ];
}

async function lookTool(ctx: Ctx, w: DebugWindow, sess: Session, tool: string, args: Record<string, unknown>): Promise<string[]> {
  if (tool === "read_page") {
    const r = (await ctx.host.op(sess, "read_page", args)) as { url: string; title: string; text: string; count: number; truncated: boolean; viewport: number[] };
    const seq = ctx.log.reserve();
    const rel = ctx.log.putFile(w.id, `pages/${String(seq).padStart(6, "0")}-a11y.txt`, `${r.url}\n${r.title}\n\n${r.text}`);
    ctx.log.append({ seq, t: Date.now(), win: w.id, site: siteOfUrl(r.url) || w.site, src: "agent", tab: sess.tab ?? 0, type: "snap", kind: "a11y", target: `"${r.title.slice(0, 40)}" ${r.count}`, page: r.url.split("?")[0], file: rel } as Row);
    const what = args.filter === "interactive" ? "交互元素" : "元素";
    return [
      `ok read_page ${what} ${r.count} 个（全文：${ctx.log.abs(w.id, rel)}）`,
      `页面：${r.url} "${r.title}"（视口 ${r.viewport.join("×")}）`,
      ...(r.text.trim() ? pageContent([r.text.trimEnd()]) : ["（没有可列的元素：页面可能还在加载，computer wait 2 再看；或者内容在 iframe 里）"]),
      ...(r.truncated ? [`（超过 ${args.maxChars} 字，截断了：用 --ref 只看某一块，或 --filter interactive、--depth 小一点）`] : []),
      "下一步：用 ref 操作（computer left_click --ref ref_N、form_input ref_N 值），ref 只在这个页面里有效；写 action 用操作输出的「定位：」",
    ];
  }
  if (tool === "find") {
    const r = (await ctx.host.op(sess, "find", args)) as { more: number; items: Array<{ ref: string; role: string; name: string; x: number; y: number; offViewport: boolean; loc: unknown }> };
    if (!r.items.length) return [`ok find 没有找到「${args.query}」`, "下一步：换个说法（页面上的原文、控件类型如 textbox / button），或 read_page --filter interactive 看全部"];
    return [
      `ok find ${r.items.length} 个${r.more ? `（还有 ${r.more} 个没列，写得更具体些）` : ""}`,
      ...pageContent(r.items.map((e) => `  ${e.ref} ${e.role} "${e.name}" (${e.x},${e.y})${e.offViewport ? " 视口外" : ""}  定位：${JSON.stringify(e.loc)}`)),
    ];
  }
  if (tool === "eval") {
    const code = String(args.code ?? "").trim();
    const max = Number(args.max ?? 8000);
    const isFn = /^(?:async\s+)?(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|function\b)/.test(code);
    const src = isFn ? code : `() => (${code})`;
    const v = await ctx.host.op(sess, "eval", { src, args: [] });
    const text = v === undefined ? "undefined" : typeof v === "string" ? v : JSON.stringify(v, null, 2);
    const shown = text.slice(0, max);
    const trunc = text.length > max ? `（截断：共 ${text.length} 字，显示前 ${max} 字，用 --max 调大）` : "";
    return [`ok eval${trunc}`, ...pageContent([shown])];
  }
  const r = (await ctx.host.op(sess, "get_page_text", args)) as { url: string; title: string; source: string; total: number; text: string };
  return [`ok get_page_text ${r.total} 字（取自 ${r.source}${r.total > r.text.length ? `，截断了，只列前 ${r.text.length} 字：要更多用 --max 调大` : ""}）`, `页面：${r.url} "${r.title}"`, ...pageContent([r.text])];
}

type InputResult = { target?: Target; loc?: unknown; warning?: string; covered?: string; scrolled?: boolean; dropTarget?: Target; scrollY?: number; navigated?: boolean; url?: string; title?: string; value?: string; checked?: boolean; password?: boolean; chars?: number };

function inputLines(res: InputResult, action: string): string[] {
  const out: string[] = [];
  if (res.target) out.push(`落在：${describeTarget(res.target)}${res.scrolled ? "（先滚进了视口）" : ""}`);
  if (res.covered) out.push(`被遮挡：目标被 ${res.covered} 盖住，点击落在了它上面`);
  if (res.loc) out.push(`定位：${JSON.stringify(res.loc)}（写 action 时放进 ${action === "form_input" ? "form_input(定位, 值)" : action === "hover" ? "hover(定位)" : action === "scroll_to" ? "scroll_to(定位)" : action === "key" ? 'key("…", { loc: 定位 })' : "click(定位)"}）`);
  if (res.warning) out.push(`提醒：${res.warning}`);
  if (res.dropTarget) out.push(`松开在：${describeTarget(res.dropTarget)}`);
  if (res.value !== undefined) out.push(`值：${res.value}`);
  if (res.checked !== undefined) out.push(`勾选：${res.checked}`);
  if (res.scrollY !== undefined) out.push(`滚动位置：${res.scrollY}`);
  if (res.navigated) out.push(`跳转：${res.url ?? ""} "${res.title ?? ""}"`);
  return out;
}

type Target = { tag: string; role?: string | null; type?: string | null; text?: string } | string;
const describeTarget = (t: Target): string => (typeof t === "string" ? t : `<${t.tag}${t.role ? ` role=${t.role}` : ""}${t.type && t.tag === "input" ? ` type=${t.type}` : ""}>${t.text ? ` "${t.text}"` : ""}`);

export type ComputerCmd = {
  action: string;
  x?: number; y?: number; sx?: number; sy?: number;
  ref?: string; toRef?: string; find?: string;
  text?: string; keys?: string; repeat?: number;
  direction?: string; amount?: number;
  region?: number[]; scale?: number; seconds?: number;
  mods?: Record<string, boolean>;
  force?: boolean;
};

const NUM = /^-?\d+(\.\d+)?$/;
export const ACTIONS = ["screenshot", "zoom", "left_click", "right_click", "double_click", "triple_click", "hover", "left_click_drag", "type", "key", "scroll", "scroll_to", "wait"];
const MOD_NAMES: Record<string, string> = { cmd: "cmd", command: "cmd", meta: "cmd", ctrl: "ctrl", control: "ctrl", alt: "alt", option: "alt", shift: "shift" };

export function parseComputer(args: string[], opts: { scale?: string; modifiers?: string; repeat?: string; ref?: string; to?: string; find?: string; force?: boolean } = {}): { cmd: ComputerCmd } | { error: string } {
  const [action, ...rest] = args;
  const usage = (u: string, withCoords = false): { error: string } => ({
    error: `用法：spr debug <名> computer ${u}${withCoords ? `（坐标取自截图，CSS 像素，左上角 (0,0)；或用 --ref ref_N / --find "<查询>"）` : ""}`,
  });
  for (const [flag, v] of [["ref", opts.ref], ["to", opts.to]] as const) if (v !== undefined && !/^ref_\d+$/.test(v)) return { error: `--${flag} 要写成 ref_数字（read_page、find 给出的），收到：${v}` };
  const ref = opts.ref;
  const find = opts.find?.trim();
  if (opts.find !== undefined && !find) return { error: '--find 不能为空，写法：--find "按钮文字"' };
  if (ref && find) return { error: "--ref 和 --find 只能二选一" };
  if (!action || !ACTIONS.includes(action)) return { error: `computer 的 action 是 ${ACTIONS.join("、")} 之一，收到：${action ?? "（空）"}` };
  const nums = (n: number): number[] | undefined => (rest.length === n && rest.every((v) => NUM.test(v)) ? rest.map(Number) : undefined);
  let mods: Record<string, boolean> | undefined;
  if (opts.modifiers !== undefined) {
    mods = {};
    for (const p of opts.modifiers.split("+").filter(Boolean)) { const m = MOD_NAMES[p.toLowerCase()]; if (!m) return { error: `不认识的修饰键「${p}」：--modifiers 用 cmd、ctrl、alt、shift，用 + 连接` }; mods[m] = true; }
  }
  const scale = opts.scale === undefined ? undefined : Number(opts.scale);
  if (scale !== undefined && !(scale > 0 && scale <= 1)) return { error: "--scale 要是 0 到 1 之间的数，如 0.5" };
  const withMods = (cmd: ComputerCmd): { cmd: ComputerCmd } => ({ cmd: { ...cmd, ...(mods ? { mods } : {}), ...(opts.force ? { force: true } : {}) } });
  switch (action) {
    case "screenshot": return rest.length ? usage("screenshot [--scale 0.5]") : { cmd: { action, ...(scale ? { scale } : {}) } };
    case "zoom": {
      const r = nums(4);
      if (!r || r[2]! <= r[0]! || r[3]! <= r[1]!) return usage("zoom <x0> <y0> <x1> <y1> [--scale s]（左上角和右下角，CSS 像素）");
      return { cmd: { action, region: r, ...(scale ? { scale } : {}) } };
    }
    case "left_click": case "right_click": case "double_click": case "triple_click": case "hover": case "scroll_to": {
      if (ref) return rest.length ? usage(`${action} <x> <y>、${action} --ref ref_N 或 ${action} --find "<查询>"`, true) : withMods({ action, ref });
      if (find) return rest.length ? usage(`${action} --find "<查询>"（不要再跟额外坐标）`) : withMods({ action, find });
      const c = nums(2);
      return c ? withMods({ action, x: c[0], y: c[1] }) : usage(`${action} <x> <y> | --ref ref_N | --find "<查询>"`, true);
    }
    case "left_click_drag": {
      if (ref || opts.to) {
        if (!ref || !opts.to || rest.length) return usage("left_click_drag --ref ref_A --to ref_B");
        return withMods({ action, ref, toRef: opts.to });
      }
      const c = nums(4);
      return c ? withMods({ action, sx: c[0], sy: c[1], x: c[2], y: c[3] }) : usage("left_click_drag <起点 x> <起点 y> <终点 x> <终点 y>", true);
    }
    case "type": return rest.length ? { cmd: { action, text: rest.join(" ") } } : usage('type "文字"（输入到获得焦点的输入框，先 left_click 它）');
    case "key": {
      const repeat = opts.repeat === undefined ? 1 : Number(opts.repeat);
      if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) return { error: "--repeat 要是 1 到 100 的整数" };
      return rest.length ? { cmd: { action, keys: rest.join(" "), ...(repeat > 1 ? { repeat } : {}) } } : usage('key "<键 键…>" [--repeat n]（如 Enter、cmd+a、"Backspace Backspace"）');
    }
    case "scroll": {
      if (ref) {
        const [direction, amount] = rest;
        if (!direction || !["up", "down", "left", "right"].includes(direction) || rest.length > 2 || (amount !== undefined && !/^\d+$/.test(amount))) return usage("scroll --ref ref_N <up|down|left|right> [格数]");
        return withMods({ action, ref, direction, amount: Math.min(Math.max(1, Number(amount ?? 3)), 10) });
      }
      const [x, y, direction, amount] = rest;
      if (!x || !y || !NUM.test(x) || !NUM.test(y) || !direction || !["up", "down", "left", "right"].includes(direction) || rest.length > 4 || (amount !== undefined && !/^\d+$/.test(amount))) return usage("scroll <x> <y> <up|down|left|right> [格数，一格 100 像素，最多 10]", true);
      return withMods({ action, x: Number(x), y: Number(y), direction, amount: Math.min(Math.max(1, Number(amount ?? 3)), 10) });
    }
    case "wait": {
      const sec = rest.length === 1 && NUM.test(rest[0]!) ? Number(rest[0]) : NaN;
      return sec > 0 && sec <= 10 ? { cmd: { action, seconds: sec } } : usage("wait <秒>（最多 10 秒；等完附带一次观察：等晚到的请求、动画就用它）");
    }
  }
  return usage(action);
}
