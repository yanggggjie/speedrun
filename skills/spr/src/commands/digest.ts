import * as fs from "node:fs";
import * as path from "node:path";
import { coveredEndpoints, formatActionLine, listActions, resolveAction, type ActionSummary } from "../run/actions.ts";
import { relevance, shownRequests } from "../debug/explore.ts";
import { formatActionStat } from "../record/invocations.ts";
import type { RequestFile, Row } from "../record/types.ts";
import { STAGING_DIR } from "../utils/constants.ts";
import { parseArgs, valueOf } from "./args.ts";
import type { Ctx, Output } from "./context.ts";

export const DIGEST_USAGE = "spr digest <debug窗口目录|窗口id> | spr digest --action <action名> | spr digest --inbox | spr digest --dismiss <窗口id>";

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return undefined; }
}

function formatBytes(n: number): string {
  return n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`;
}

function cliParamsHint(params: Record<string, unknown>): string {
  return Object.entries(params)
    .map(([k, v]) => {
      const s = typeof v === "string" ? v : JSON.stringify(v);
      return `--${k} ${JSON.stringify(s)}`;
    })
    .join(" ");
}

function sourceSignals(file: string): { hasNav: boolean; hasSleep: boolean; hasBatch: boolean; hasNote: boolean; hasWaitReq: boolean } {
  let src = "";
  try { src = fs.readFileSync(file, "utf8"); } catch {}
  return {
    hasNav: /\bnavigate\s*\(/.test(src),
    hasSleep: /\bsleep\s*\(|setTimeout\s*\(/.test(src),
    hasBatch: /\bbatch\s*\(/.test(src),
    hasNote: /@note\b/.test(src),
    hasWaitReq: /\bwaitRequest\s*\(/.test(src),
  };
}

/** 轻量静态体检（供 distiller 自测验收与 digest --action 共用）。 */
export function lintActionFile(actionDir: string, summary: ActionSummary): string[] {
  const warns: string[] = [];
  const sig = sourceSignals(summary.file);
  if (sig.hasNav && !sig.hasNote) warns.push("用了 navigate() 但文件头缺少 @note（请写明为何不能走第 1 层纯 request()）");
  if (sig.hasSleep) warns.push("含硬编码 sleep()/setTimeout()（批量限流优先用 batch() + 站点共享冷却）");
  if (summary.site && summary.endpoints.length) {
    const others = listActions(actionDir, summary.site).filter((a) => a.name !== summary.name);
    const overlaps: string[] = [];
    for (const ep of summary.endpoints) {
      const hits = others.filter((o) => o.endpoints.includes(ep)).map((o) => o.name);
      if (hits.length) overlaps.push(`${ep}（同站已有：${hits.join("、")}）`);
    }
    if (overlaps.length) warns.push(`与同站已有脚本 @endpoint 重叠：${overlaps.slice(0, 3).join("；")}`);
  }
  return warns;
}

function digestWindow(rawTarget: string, ctx: Ctx, out: Output): void {
  const winDir = path.isAbsolute(rawTarget)
    ? rawTarget
    : fs.existsSync(path.resolve(out.cwd ?? process.cwd(), rawTarget))
      ? path.resolve(out.cwd ?? process.cwd(), rawTarget)
      : path.join(ctx.log.root, "debug-windows", rawTarget);
  const tlPath = path.join(winDir, "timeline.jsonl");
  if (!fs.existsSync(tlPath)) return out.fail(`找不到 debug 窗口日志：${tlPath}`);

  const winId = path.basename(winDir);
  const meta = readJson<{ id?: string; site?: string; url?: string; ops?: number; openedAt?: number }>(path.join(winDir, "meta.json"));
  const rows: Row[] = [];
  for (const line of fs.readFileSync(tlPath, "utf8").split("\n")) {
    if (!line) continue;
    try { rows.push(JSON.parse(line) as Row); } catch {}
  }

  const navs = rows.filter((r) => r.type === "nav");
  const cmds = rows.filter((r) => r.type === "cmd");
  const sites = new Set<string>();
  if (meta?.site) sites.add(meta.site);
  for (const r of rows) if (r.site) sites.add(r.site);
  const primarySite = meta?.site ?? [...sites][0] ?? "unknown";

  const covered = new Map<string, string>();
  for (const s of sites) for (const [ep, name] of coveredEndpoints(ctx.log.dir, s)) covered.set(ep, name);

  const { shown, noise, telemetry, assets } = shownRequests(rows, new Map());
  type Group = {
    endpoint: string;
    site: string;
    count: number;
    score: number;
    status: number | string;
    ct: string;
    reqFile?: string;
    bodySize?: number;
    coveredBy?: string;
  };
  const groups = new Map<string, Group>();
  for (const r of shown) {
    const ep = r.endpoint ?? `${r.method ?? "GET"} ${r.url ?? ""}`;
    const rf = r.file ? readJson<RequestFile>(path.join(winDir, r.file)) : undefined;
    const score = relevance(r, rf);
    const ct = rf?.responseHeaders?.["content-type"]?.split(";")[0]?.trim() || "?";
    let bodySize: number | undefined;
    if (rf?.responseBodyPath) {
      try { bodySize = fs.statSync(path.join(winDir, rf.responseBodyPath)).size; } catch {}
    }
    const prev = groups.get(ep);
    if (!prev) {
      groups.set(ep, {
        endpoint: ep,
        site: r.site ?? primarySite,
        count: 1,
        score,
        status: r.status ?? "?",
        ct,
        ...(r.file ? { reqFile: r.file } : {}),
        ...(bodySize !== undefined ? { bodySize } : {}),
        ...(covered.has(ep) ? { coveredBy: covered.get(ep) } : {}),
      });
    } else {
      prev.count++;
      if (score > prev.score || (!prev.bodySize && bodySize)) {
        prev.score = Math.max(prev.score, score);
        prev.status = r.status ?? prev.status;
        prev.ct = ct !== "?" ? ct : prev.ct;
        if (r.file) prev.reqFile = r.file;
        if (bodySize !== undefined) prev.bodySize = bodySize;
      }
    }
  }

  const uncovered = [...groups.values()].filter((g) => !g.coveredBy).sort((a, b) => b.score - a.score || b.count - a.count);
  const already = [...groups.values()].filter((g) => g.coveredBy);

  const lines: string[] = [
    `ok digest 窗口 ${winId}`,
    `概览：site=${primarySite} | ops=${meta?.ops ?? cmds.length} | 导航=${navs.length} | 有效请求=${shown.length}（已折掉 noise=${noise} telemetry=${telemetry} assets=${assets}）`,
    `目录：${winDir}`,
  ];

  if (navs.length) {
    lines.push(`导航轨迹（${navs.length}）：${navs.slice(0, 6).map((n) => String(n.url ?? "").slice(0, 80)).join(" → ")}${navs.length > 6 ? ` …+${navs.length - 6}` : ""}`);
  }

  if (uncovered.length) {
    lines.push(`未覆盖候选接口（共 ${uncovered.length} 个，按相关度排序，展示前 ${Math.min(15, uncovered.length)} 个）：`);
    for (const g of uncovered.slice(0, 15)) {
      const bodyTag = g.bodySize !== undefined ? `body=${formatBytes(g.bodySize)}` : "无body";
      lines.push(`  ${g.endpoint}${g.site !== primarySite ? ` [${g.site}]` : ""} ×${g.count} | ${g.status} ${g.ct} ${bodyTag}${g.reqFile ? ` | ${g.reqFile}` : ""}`);
    }
    if (uncovered.length > 15) lines.push(`  （另有 ${uncovered.length - 15} 个低分接口已折叠）`);
  } else {
    lines.push(`未覆盖候选接口：无（本窗口请求已全部覆盖或无有效 API）`);
  }

  if (already.length) {
    lines.push(`已覆盖接口（${already.length}）：${already.slice(0, 8).map((g) => `${g.endpoint}→${g.coveredBy}`).join("、")}${already.length > 8 ? ` …+${already.length - 8}` : ""}`);
  }

  if (cmds.length) {
    lines.push(`页面操作（${cmds.length}，展示前 ${Math.min(10, cmds.length)} 步）：`);
    for (const c of cmds.slice(0, 10)) {
      const det = c.detail && typeof c.detail === "object" ? (c.detail as { loc?: unknown; status?: unknown }) : undefined;
      const loc = det?.loc !== undefined ? ` loc=${JSON.stringify(det.loc)}` : "";
      const st = det?.status !== undefined ? ` → ${det.status}` : "";
      lines.push(`  #${c.seq} ${c.kind ?? "cmd"}${c.target ? ` ${c.target}` : ""}${st}${loc}`);
    }
  }

  const stats = ctx.invocations?.actionStats(14);
  for (const s of [...sites].slice(0, 3)) {
    const existing = listActions(ctx.log.dir, s);
    const epFile = path.join(ctx.log.dir, s, "endpoints.json");
    lines.push(`同站已有 action [${s}]（${existing.length} 个${fs.existsSync(epFile) ? `，endpoints=${epFile}` : ""}）：`);
    if (!existing.length) lines.push("  （无）");
    for (const a of existing.slice(0, 20)) lines.push(`  ${formatActionLine(a, formatActionStat(stats?.get(a.name)))}`);
    if (existing.length > 20) lines.push(`  （另有 ${existing.length - 20} 个，可 spr ls ${s} 查看）`);
  }

  out.line(lines.join("\n"));
}

function digestAction(name: string, ctx: Ctx, out: Output): void {
  const found = resolveAction(ctx.log.dir, name);
  if (!found.ok) {
    return out.fail(found.kind === "ambiguous"
      ? `重名 action「${name}」同时存在于 ${found.sites.join("、")}，请指定 <site>/${name}`
      : `找不到 action「${name}」（先跑 spr ls 确认名字）`);
  }
  const summary = listActions(ctx.log.dir, found.site).find((a) => a.name === found.name);
  if (!summary) return out.fail(`读取 action 失败：${found.file}`);

  const stat = ctx.invocations?.actionStats(14).get(found.name);
  const hist = ctx.invocations?.actionHistory(found.name, 30);
  const sig = sourceSignals(found.file);
  const warns = lintActionFile(ctx.log.dir, summary);
  const epFile = path.join(ctx.log.dir, found.site, "endpoints.json");
  const stagingPath = path.join(STAGING_DIR, found.site, `${found.name}.js`);

  const tags = [
    summary.write ? "@write（禁止自动试跑/自动替换）" : "只读（允许影子 A/B 优化）",
    `status=${summary.status}`,
    sig.hasNav ? "uses-navigate" : "no-navigate",
    sig.hasSleep ? "uses-sleep" : "",
    sig.hasBatch ? "uses-batch" : "",
  ].filter(Boolean);

  const lines: string[] = [
    `ok digest action ${found.name}`,
    `文件：${found.file}`,
    `画像：${tags.join(" | ")}`,
    `近14天：${stat ? `${stat.n} 次，p50 ${formatActionStat(stat) || `${Math.round(stat.p50Ms)}ms`}，累计 ${(stat.totalMs / 1000).toFixed(1)}s（均 nav=${hist?.avgNavMs ?? 0}ms / req=${hist?.avgReqMs ?? 0}ms）` : "近 14 天无调用记录"}`,
    `影子候选路径：${stagingPath}（验证命令：SPR_ROLE=optimizer SPR_FROM=${found.name} spr run --file ${stagingPath} ...）`,
    ...(fs.existsSync(epFile) ? [`同站接口表：${epFile}`] : []),
  ];

  if (hist?.lastOptimizedTs) {
    const daysAgo = ((Date.now() - hist.lastOptimizedTs) / 86_400_000).toFixed(1);
    lines.push(`冷却记录：${daysAgo} 天前刚由 optimizer 处理过（14 天内避免重复优化）`);
  }
  if (warns.length) {
    lines.push("静态体检：");
    for (const w of warns) lines.push(`  ⚠ ${w}`);
  }
  if (hist?.samples.length) {
    lines.push(`历史成功实参样本（可直接用于单飞 A/B 对比，共 ${hist.samples.length} 组）：`);
    for (const [i, p] of hist.samples.entries()) lines.push(`  [${i + 1}] ${cliParamsHint(p)}`);
  } else {
    lines.push("历史成功实参样本：无（近 30 天无成功调用记录）");
  }
  if (hist?.failures.length) {
    lines.push("近期失败原因：");
    for (const f of hist.failures) lines.push(`  ${new Date(f.ts).toISOString().slice(5, 16)} | ${f.error}`);
  }

  out.line(lines.join("\n"));
}

function digestInbox(ctx: Ctx, out: Output): void {
  const allActions = listActions(ctx.log.dir);
  const fromSet = new Set(allActions.map((a) => a.fromWindow).filter(Boolean));
  const prompted = ctx.invocations?.recentPromptedWindows(7) ?? [];
  const droppedWins = prompted
    .filter((w) => {
      if (fromSet.has(w.window)) return false;
      const winDir = path.join(ctx.log.root, "debug-windows", w.window);
      if (!fs.existsSync(path.join(winDir, "timeline.jsonl"))) return false;
      const meta = readJson<{ dismissed?: boolean }>(path.join(winDir, "meta.json"));
      return !meta?.dismissed;
    })
    .slice(0, 10);

  const stats = ctx.invocations?.actionStats(14) ?? new Map();
  const cooled = ctx.invocations?.recentlyOptimizedActions(14) ?? new Set<string>();
  const optCandidates: Array<{ a: ActionSummary; totalMs: number; p50Ms: number; failRate: number; n: number; reasons: string[] }> = [];

  for (const a of allActions) {
    if (a.write || a.status === "blocked") continue;
    const st = stats.get(a.name);
    if (!st || st.n < 2) continue;
    if (cooled.has(a.name) && st.failRate < 0.5) continue;
    const sig = sourceSignals(a.file);
    const hasEp = Boolean(a.site && fs.existsSync(path.join(ctx.log.dir, a.site, "endpoints.json")));
    const reasons: string[] = [];
    if (st.failRate >= 0.3 && st.n >= 3) reasons.push(`fail ${Math.round(st.failRate * 100)}%`);
    if (st.p50Ms >= 3000) reasons.push(`p50 ${(st.p50Ms / 1000).toFixed(1)}s`);
    if (sig.hasSleep) reasons.push("硬编码sleep");
    if (sig.hasNav && !sig.hasWaitReq && hasEp) {
      const hist = ctx.invocations?.actionHistory(a.name, 14);
      if (!hist || hist.avgNavMs >= 300) reasons.push("可尝试降层去navigate");
    }
    if (!reasons.length) continue;
    optCandidates.push({ a, totalMs: st.totalMs, p50Ms: st.p50Ms, failRate: st.failRate, n: st.n, reasons });
  }
  optCandidates.sort((x, y) => y.totalMs - x.totalMs);

  const lines: string[] = [
    `ok digest --inbox（漏单窗口 ${droppedWins.length} 个 | 只读待优化候选 ${optCandidates.length} 个）`,
  ];

  lines.push(`一、近 7 天未沉淀漏单窗口（展示前 ${droppedWins.length} 个）：`);
  if (!droppedWins.length) lines.push("  （无）");
  for (const w of droppedWins) {
    lines.push(`  ${new Date(w.ts).toISOString().slice(5, 16)} | ${w.window} | site=${w.site ?? "?"} | host=${w.host ?? "?"} → spr digest ${w.window}`);
  }

  const topOpt = optCandidates.slice(0, 5);
  lines.push(`二、近 14 天只读高税/高失败待优化脚本（Top ${topOpt.length}，已排除 @write 与 14 天冷却项）：`);
  if (!topOpt.length) lines.push("  （无）");
  for (const c of topOpt) {
    lines.push(`  ${c.a.name}（${c.a.site ?? "?"}）| ${c.n}次 累计${(c.totalMs / 1000).toFixed(1)}s | 原因：${c.reasons.join("、")} → spr digest --action ${c.a.name}`);
  }

  out.line(lines.join("\n"));
}

function digestDismiss(rawTarget: string, ctx: Ctx, out: Output): void {
  const winDir = path.isAbsolute(rawTarget)
    ? rawTarget
    : path.join(ctx.log.root, "debug-windows", rawTarget);
  const metaFile = path.join(winDir, "meta.json");
  if (!fs.existsSync(metaFile)) return out.fail(`找不到窗口 meta.json：${metaFile}`);
  const meta = readJson<Record<string, unknown>>(metaFile) ?? {};
  meta.dismissed = true;
  meta.dismissedAt = Date.now();
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
  out.line(`ok 已将窗口 ${path.basename(winDir)} 标记为无需沉淀（不再出现在 spr digest --inbox）`);
}

export function digestCommand(argv: string[], ctx: Ctx, out: Output): void {
  const a = parseArgs(argv, { values: ["action", "dismiss"], switches: ["inbox", "help"], short: { h: "help" } });
  if ("error" in a) return out.usage(`${a.error}。用法：${DIGEST_USAGE}`);
  if (a.switches.has("help")) return out.line(`ok 用法：${DIGEST_USAGE}`);
  const dismissTarget = valueOf(a, "dismiss");
  if (dismissTarget) return digestDismiss(dismissTarget, ctx, out);
  const actionName = valueOf(a, "action");
  if (a.switches.has("inbox")) return digestInbox(ctx, out);
  if (actionName) return digestAction(actionName, ctx, out);
  const target = a.rest[0];
  if (!target) return out.usage(`请提供 debug 窗口目录/id、--action <名>、--inbox 或 --dismiss <窗口id>。用法：${DIGEST_USAGE}`);
  return digestWindow(target, ctx, out);
}
