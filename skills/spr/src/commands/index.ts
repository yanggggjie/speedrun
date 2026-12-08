/**
 * 命令行的全部命令：spr <argv> 原样发给 daemon，daemon 调 runCommand，返回文本和退出码，CLI 只负责打印。
 * 输出约定见 protocol.ts：第一行 ok / fail，后面是「标题：内容」的几段。
 */
import * as path from "node:path";
import { EXIT_TABLE, USAGE, handshakeStatusFromError, formatHandshakeStdout } from "../protocol.ts";
import { LOG_LIMITS, MB } from "../utils/constants.ts";
import { draftActions, formatActionLine, searchActions, syncActionIndex } from "../run/actions.ts";
import { Output, type CallerInfo, type Ctx } from "./context.ts";
import { InvocationLog, formatActionStat } from "../record/invocations.ts";
import { debugCommand, testCommand } from "./debug.ts";
import { DIGEST_USAGE, digestCommand } from "./digest.ts";
import { RUN_USAGE, runCommand as runRun } from "./run.ts";

export type { Ctx, CallerInfo } from "./context.ts";

/** 退出码 → 调用记录里的 status。 */
const STATUS_OF: Record<number, string> = { 0: "ok", 1: "fail", 2: "wait", 3: "usage" };

function loggedName(argv: string[]): string | undefined {
  const [cmd, ...rest] = argv;
  if (!rest.length) return undefined;
  if ((cmd === "debug" || cmd === "test") && rest[0] === "list") return undefined;
  if (cmd === "run") {
    if (rest.some((a) => a === "-e" || a.startsWith("-e=") || a === "--eval" || a.startsWith("--eval="))) return "-e";
    if (rest.some((a) => a === "-h" || a === "--help")) return undefined;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--timeout" || a === "--output" || a === "-o" || a === "--file") { i++; continue; }
      if (a.startsWith("--timeout=") || a.startsWith("--output=") || a.startsWith("-o=") || a.startsWith("--file=")) continue;
      if (!a.startsWith("-")) return a;
    }
    return undefined;
  }
  return rest[0]!.startsWith("-") ? undefined : rest[0];
}

/** 执行一条命令。argv 是 `spr` 后面的全部参数；signal：调用 spr 的进程退出了；cwd / caller：写入调用记录。 */
export async function runCommand(
  argv: string[],
  ctx: Ctx,
  opts: { signal?: AbortSignal; cwd?: string; caller?: CallerInfo } = {},
): Promise<{ stdout: string; code: number }> {
  const out = new Output(opts.signal, opts.caller, opts.cwd);
  const id = InvocationLog.newId(), ts = Date.now();
  const res = await execute(argv, ctx, out);
  if (ctx.invocations) {
    const [cmd] = argv;
    const name = loggedName(argv);
    const head = res.stdout.split("\n", 1)[0] ?? "";
    const status = opts.signal?.aborted ? "cancelled" : STATUS_OF[res.code] ?? String(res.code);
    ctx.invocations.write({
      id, ts, ms: Date.now() - ts, cmd,
      ...(name ? { name } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.caller ? { caller: opts.caller } : {}),
      exit: res.code, status, head: head.slice(0, 500),
      ...out.rec,
    });
  }
  return res;
}

async function execute(argv: string[], ctx: Ctx, out: Output): Promise<{ stdout: string; code: number }> {
  const [cmd, ...args] = argv;
  try {
    switch (cmd) {
      case "tabs": if (args.length) out.usage(`spr tabs 不接受参数，收到：${args.join(" ")}`); else await tabsCommand(ctx, out); break;
      case "status": if (args.length) out.usage(`spr status 不接受参数，收到：${args.join(" ")}`); else statusCommand(ctx, out); break;
      case "ls": case "list": lsCommand(args, ctx, out); break;
      case "digest": digestCommand(args, ctx, out); break;
      case "run": await runRun(args, ctx, out); break;
      case "debug": await debugCommand(args, ctx, out); break;
      case "test": await testCommand(args, ctx, out); break;
      case "--help": case "-h": case "help": out.line(`ok ${HELP}`); break;
      default: out.usage(cmd ? `不认识的命令 ${cmd}。${USAGE}` : USAGE);
    }
  } catch (error) {
    const status = handshakeStatusFromError(error);
    if (status) out.handshake(formatHandshakeStdout(status));
    else out.fail(error instanceof Error ? error.message : String(error));
  }
  return out.result();
}

/** spr --help：全部命令、退出码。和 SKILL.md 的命令表一致。 */
const HELP = `speedrun 的命令（输出第一行是 ok / fail）
  发现与运行：
    spr ls [关键词]（一次查齐 action 名字与参数签名；完整索引见 ~/.speedrun/action/INDEX.md）
    ${RUN_USAGE}
  探索与沉淀（三方站点工作流）：
    spr debug <名> navigate <网址|tab 号|back|forward> | request [方法] <网址> [--json …]
    spr debug <名> read_page | find "<查询>" | get_page_text | computer <action> … | form_input <ref|--find> <值> | steps '<JSON>' | inspect … | trace …
    spr debug <名> close；spr debug list
  测试与验收（免沉淀、汇报 JS 报错与失败请求、关窗自动清盘）：
    spr test <名> navigate <网址|tab 号> [--close] | steps '<JSON>' [--close] | computer … | form_input … | request …
    spr test <名> close；spr test list
  其它：spr status | tabs | doctor [--json]；spr daemon restart
  沉淀与优化摘要：${DIGEST_USAGE}
  细节：spr debug --help；spr test --help；spr run --help
${EXIT_TABLE}`;

function lsCommand(args: string[], ctx: Ctx, out: Output): void {
  const indexFile = syncActionIndex(ctx.log.dir);
  const query = args.join(" ").trim();
  const list = searchActions(ctx.log.dir, query);
  if (!list.length) {
    out.line(`ok 没有匹配「${query}」的 action（索引：${indexFile}；直接 spr debug <名> navigate <网址>）`);
    return;
  }
  const stats = ctx.invocations?.actionStats(14);
  const max = 40;
  out.line(`ok ${list.length} 个 action${query ? `（匹配「${query}」）` : ""}${list.length > max ? `（只列前 ${max} 个，完整索引：${indexFile}）` : ""}`);
  for (const a of list.slice(0, max)) out.line(`  ${formatActionLine(a, formatActionStat(stats?.get(a.name)))}`);
}

const TABS_MAX = 50;

/** 用户自己的标签页；agent 窗口里的不在这里。 */
async function tabsCommand(ctx: Ctx, out: Output): Promise<void> {
  await ctx.ensureExtension();
  const tabs = (await ctx.tabs()).filter((t) => !t.speedrun);
  if (tabs.length === 0) return out.line("ok 没有打开的 http/https 标签页");
  out.line(`ok ${tabs.length} 个标签页${tabs.length > TABS_MAX ? `（只列前 ${TABS_MAX} 个：按标题、地址找不到的话请用户把要用的标签页切到前台）` : ""}`);
  for (const t of tabs.slice(0, TABS_MAX)) out.line(`  tab${t.tabId} win${t.windowId} ${t.active ? "前台" : "后台"} ${t.url} "${t.title}"`);
}

function statusCommand(ctx: Ctx, out: Output): void {
  const u = ctx.log.usage();
  const mb = (n: number): string => (n / MB).toFixed(1);
  const d = ctx.daemon();
  out.line(`ok daemon 在运行（pid ${d.pid}），扩展${d.extension ? "已连接" : "未连接"}`);
  out.line(`日志：debug 窗口 ${ctx.log.listWindows("debug").length} 个窗口，时间线和请求文件 ${mb(u.debug.light)}MB / ${LOG_LIMITS.totalLight / MB}MB，响应体、页面和截图 ${mb(u.debug.heavy)}MB / ${LOG_LIMITS.totalHeavy / MB}MB；run 窗口日志 ${ctx.log.listWindows("run").length} 个；test 窗口现场 ${ctx.log.listWindows("test").length} 个；最新编号 #${ctx.log.lastSeq()}`);
  const drafts = draftActions(ctx.log.dir);
  if (drafts.length) out.line(`还没跑通的 draft（@status draft）：${drafts.map((t) => `${t.name}（${t.site ?? "unknown"}${t.write ? "，@write" : ""}）`).join("、")}；真跑成功一次就变成 verified；带 @write 的等用户真要做这件事时再跑，不用为了变成 verified 去真发`);
  const stats = ctx.invocations?.actionStats(14);
  if (stats?.size) {
    const hot = [...stats.entries()]
      .filter(([, s]) => s.n >= 3 && (s.p50Ms >= 3000 || s.failRate >= 0.3))
      .sort((a, b) => b[1].totalMs - a[1].totalMs)
      .slice(0, 5);
    if (hot.length) {
      out.line(`近期高耗时/高失败 action（近 14 天 Top ${hot.length}）：${hot.map(([n, s]) => `${n}（${s.n}次，${formatActionStat(s)}，累计 ${(s.totalMs / 1000).toFixed(1)}s）`).join("、")}`);
    }
  }
  out.line(`debug 窗口：spr debug list`);
  out.line(`目录：debug 窗口 ${path.join(ctx.log.root, "debug-windows")}，run 窗口 ${path.join(ctx.log.root, "run-windows")}，站点目录 ${ctx.log.dir}（每个站点：endpoints.json 和 action 文件），helpers ${path.join(ctx.log.root, "helpers")}`);
}
