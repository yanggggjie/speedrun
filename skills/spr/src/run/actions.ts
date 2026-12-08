import * as fs from "node:fs";
import * as path from "node:path";
import { ACTION_TIMEOUT_MS, HELPERS_DIR, LIB_DIR } from "../utils/constants.ts";
import { siteDirName } from "../utils/url.ts";

/**
 * 可复用脚本只有一种：action（`~/.speedrun/action/<站点>/<名>.js`，ES 模块 `export default async ({ ...params }) => result`）。
 * 名字全局唯一；单步直接 `spr run <action>`，循环/并发/多步组合或结果裁剪用免落盘的 `spr run -e '<js>'`。
 */

/** action 与 debug 窗口名：小写字母数字和 -，全局唯一。 */
export const ACTION_NAME = /^[a-z0-9][a-z0-9-]*$/;

export interface ActionSummary {
  name: string;
  file: string;
  /** 所在的站点目录名。 */
  site?: string;
  /** 文件头 `@endpoint 方法 路径`：由哪些 endpoint 实现，按发送顺序。 */
  endpoints: string[];
  /** draft | verified | blocked；没写就是 verified。 */
  status: string;
  description: string;
  /** 文件头 `@note` 的全部行：blocked 的原因、分层说明、经验。 */
  note: string;
  params: string[];
  /** 文件头 `@write`：这个 action 会改东西（点赞、提交、删除……），只是提示，run 不拦。 */
  write: boolean;
  /** 文件头 `@timeout <秒>` 声明的上限；未声明时不出现。 */
  timeout?: number;
  /** 文件头 `@from <debug窗口名>`：由哪个 debug 窗口提炼而来（用于统计沉淀漏斗）。 */
  fromWindow?: string;
}

/**
 * 读取文件开头的块注释里的 `@标签 值` 行。
 * 只看第一个块注释：代码里恰好出现 `@status` 之类的文字不会被误读；没有块注释时返回空。
 */
export function headerTags(text: string): Array<[string, string]> {
  const block = /^\s*(?:#![^\n]*\n\s*)?(?:\/\/[^\n]*\n\s*)?\/\*\*?([\s\S]*?)\*\//.exec(text);
  if (!block) return [];
  const tags: Array<[string, string]> = [];
  for (const line of block[1]!.split("\n")) {
    const match = /^\s*\*?\s*@([A-Za-z]+)\s*(.*?)\s*$/.exec(line);
    if (match) tags.push([match[1]!, match[2]!]);
  }
  return tags;
}

/** 从文件头读取 action 的摘要，不执行脚本。 */
export function actionSummary(file: string, site?: string): ActionSummary {
  const tags = headerTags(fs.readFileSync(file, "utf8"));
  const first = (tag: string): string => tags.find(([key]) => key === tag)?.[1] ?? "";
  const timeout = Number(first("timeout"));
  const fromWindow = first("from").trim();
  return {
    name: path.basename(file, ".js"),
    file,
    ...(site ? { site } : {}),
    endpoints: tags.filter(([key]) => key === "endpoint").map(([, value]) => value.trim().replace(/\s+/g, " ")),
    status: first("status") || "verified",
    description: first("description"),
    note: tags.filter(([key]) => key === "note").map(([, value]) => value).join("；"),
    params: tags.filter(([key]) => key === "param").map(([, value]) => value),
    write: tags.some(([key]) => key === "write"),
    ...(Number.isFinite(timeout) && timeout > 0 ? { timeout } : {}),
    ...(fromWindow ? { fromWindow } : {}),
  };
}

export type ParamType = "string" | "number" | "boolean" | "json";
export interface ParamSpec { name: string; optional: boolean; type: ParamType; description: string }

/** 解析文件头的 `@param <name> 说明`：<name> 只用英文字母、数字、下划线，后面可以带 `?`（可选）和 `:类型`（number、boolean、json，不写是字符串），如 `@param offset?:number 从第几条开始`（也兼容 `:boolean?` 或 `:boolean ?`）。 */
export function paramSpecs(file: string): ParamSpec[] {
  return actionSummary(file).params.map((value) => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(\?)?(?::(string|number|boolean|json))?(?:(\?)|\s+(\?)(?=\s|$))?\s*(.*)$/s.exec(value);
    return match ? { name: match[1]!, optional: Boolean(match[2] || match[4] || match[5]), type: (match[3] ?? "string") as ParamType, description: match[6]! } : { name: value, optional: false, type: "string", description: "" };
  });
}

/** 无损大小写归一化：仅当传入参数名无精确匹配、且在声明的 @param 中存在唯一大小写不敏感匹配时才映射（不猜同义词）。 */
export function normalizeParamNames(file: string, params: Record<string, unknown>): Record<string, unknown> {
  const specs = paramSpecs(file);
  const exact = new Set(specs.map((s) => s.name));
  const byLower = new Map<string, string[]>();
  for (const s of specs) {
    const k = s.name.toLowerCase();
    const arr = byLower.get(k) ?? [];
    arr.push(s.name);
    byLower.set(k, arr);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (exact.has(k)) { out[k] = v; continue; }
    const hits = byLower.get(k.toLowerCase());
    if (hits && hits.length === 1 && !(hits[0]! in params) && !(hits[0]! in out)) {
      out[hits[0]!] = v;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** 按 @param 的类型转换参数（命令行传进来的都是字符串，嵌套 action() 传的可能已经是数字、对象）；转不了返回说明。 */
export function coerceParams(file: string, params: Record<string, unknown>): { params: Record<string, unknown> } | { error: string } {
  const types = new Map(paramSpecs(file).map((spec) => [spec.name, spec.type]));
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(params)) {
    const type = types.get(name) ?? "string";
    if (type === "string") { out[name] = typeof v === "string" ? v : typeof v === "object" && v !== null ? JSON.stringify(v) : String(v); continue; }
    if (type === "number") {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      if (!Number.isFinite(n)) return { error: `参数 --${name} 要是数字（@param ${name}:number），收到 ${JSON.stringify(v)}` };
      out[name] = n;
      continue;
    }
    if (type === "boolean") {
      const b = typeof v === "boolean" ? v : /^(true|1|yes)$/i.test(String(v)) ? true : /^(false|0|no)$/i.test(String(v)) ? false : undefined;
      if (b === undefined) return { error: `参数 --${name} 要是 true 或 false（@param ${name}:boolean），收到 ${JSON.stringify(v)}` };
      out[name] = b;
      continue;
    }
    if (typeof v !== "string") { out[name] = v; continue; }
    try { out[name] = JSON.parse(v); } catch { return { error: `参数 --${name} 要是 JSON（@param ${name}:json），收到 ${v.slice(0, 80)}` }; }
  }
  return { params: out };
}

/** spr run 自己用的参数名，action 不能用。 */
const RESERVED_PARAMS = new Set(["help", "eval", "timeout"]);

/** 对照文件头的 @param 检查：缺必填、传了没声明的参数都返回说明（附带类型和必填标记，免得再去读文件）；通过返回 undefined。 */
export function checkParams(file: string, params: Record<string, unknown>): string | undefined {
  const specs = paramSpecs(file);
  const reserved = specs.filter((spec) => RESERVED_PARAMS.has(spec.name));
  if (reserved.length) return `参数名 ${reserved.map((spec) => spec.name).join("、")} 被 spr run 占用：在 action 文件里换个参数名`;
  const known = new Set(specs.map((spec) => spec.name));
  const unknown = Object.keys(params).filter((name) => !known.has(name));
  const fmtSpec = (s: ParamSpec): string => `--${s.name}${s.optional ? "?" : ""}${s.type !== "string" ? `:${s.type}` : ""}`;
  if (unknown.length) return `没有这些参数：${unknown.map((name) => `--${name}`).join("、")}；可用：${specs.map(fmtSpec).join("、") || "（无）"}`;
  const missing = specs.filter((spec) => !spec.optional && !(spec.name in params));
  if (missing.length) return `缺少必填参数：${missing.map((spec) => `${fmtSpec(spec)}${spec.description ? `（${spec.description}）` : ""}`).join("、")}`;
  return undefined;
}

/** 这个 action 的最长运行时间：文件头声明的 @timeout，否则 ACTION_TIMEOUT_MS。 */
export function actionTimeoutMs(file: string): number {
  const declared = actionSummary(file).timeout;
  return declared ? declared * 1000 : ACTION_TIMEOUT_MS;
}

export function siteDirOf(actionDir: string, site: string): string {
  return path.join(actionDir, siteDirName(site));
}

/** 站点目录名，按字母序；忽略以 . 开头的目录。 */
function siteDirs(actionDir: string): string[] {
  if (!fs.existsSync(actionDir)) return [];
  return fs.readdirSync(actionDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
}

export type ResolvedAction =
  | { ok: true; file: string; site: string; name: string }
  | { ok: false; kind: "not-found" }
  | { ok: false; kind: "ambiguous"; sites: string[] };

/**
 * 解析 action：支持裸名（全局唯一）或 `<site>/<name>` 显式指定站点。
 * 裸名在多个站点目录同时出现时返回 ambiguous，不再静默遮蔽靠后的站点。
 */
export function resolveAction(actionDir: string, rawName: string): ResolvedAction {
  const slash = rawName.indexOf("/");
  if (slash > 0 && slash === rawName.lastIndexOf("/")) {
    const rawSite = rawName.slice(0, slash);
    const base = rawName.slice(slash + 1);
    if (!rawSite || rawSite.includes("..") || !ACTION_NAME.test(base)) return { ok: false, kind: "not-found" };
    const site = siteDirName(rawSite);
    const file = path.join(actionDir, site, `${base}.js`);
    return fs.existsSync(file) ? { ok: true, file, site, name: base } : { ok: false, kind: "not-found" };
  }
  if (!ACTION_NAME.test(rawName)) return { ok: false, kind: "not-found" };
  const matches: Array<{ file: string; site: string }> = [];
  for (const site of siteDirs(actionDir)) {
    const file = path.join(siteDirOf(actionDir, site), `${rawName}.js`);
    if (fs.existsSync(file)) matches.push({ file, site });
  }
  if (matches.length === 0) return { ok: false, kind: "not-found" };
  if (matches.length === 1) return { ok: true, file: matches[0]!.file, site: matches[0]!.site, name: rawName };
  return { ok: false, kind: "ambiguous", sites: matches.map((m) => m.site) };
}

/** 扫描跨站点重名的 action（会导致裸名歧义）。 */
export function duplicateActions(actionDir: string): Array<{ name: string; sites: string[] }> {
  const byName = new Map<string, string[]>();
  for (const site of siteDirs(actionDir)) {
    const dir = siteDirOf(actionDir, site);
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js")).sort()) {
      const name = f.slice(0, -3);
      const list = byName.get(name) ?? [];
      list.push(site);
      byName.set(name, list);
    }
  }
  return [...byName.entries()]
    .filter(([, sites]) => sites.length > 1)
    .map(([name, sites]) => ({ name, sites }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 列出 action；给了 site 就只列这个站点的，否则列所有站点的。 */
export function listActions(actionDir: string, site?: string): ActionSummary[] {
  const out: ActionSummary[] = [];
  const read = (dir: string, s: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js")).sort()) out.push(actionSummary(path.join(dir, f), s));
  };
  for (const s of site ? [siteDirName(site)] : siteDirs(actionDir)) read(siteDirOf(actionDir, s), s);
  return out;
}

/**
 * 把 src/action-lib 同步到 ~/.speedrun/lib，把 lib/helpers 软链到 ../helpers，再把 ~/.speedrun/node_modules/spr 链到 lib：
 * 脚本统一写 `import … from "spr"` 和 `import … from "spr/helpers/<file>.js"`。daemon 每次启动覆盖 lib，从不覆盖或删除 helpers。
 */
export function syncActionLib(libDir = LIB_DIR, from = path.join(import.meta.dirname, "..", "action-lib")): void {
  const rootDir = path.dirname(libDir);
  const helpersDir = libDir === LIB_DIR ? HELPERS_DIR : path.join(rootDir, "helpers");
  fs.mkdirSync(helpersDir, { recursive: true });
  fs.rmSync(libDir, { recursive: true, force: true });
  fs.cpSync(from, libDir, { recursive: true });
  fs.symlinkSync("../helpers", path.join(libDir, "helpers"), "dir");
  const link = path.join(rootDir, "node_modules", "spr");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(libDir, link, "dir");
}

const STATUS_LINE = /^(\s*\*?\s*@status)\s+(\w+)\b/m;

/** 改文件头的 @status；没有 @status 行就不动。返回原来的状态。 */
function setStatus(file: string, from: string[], to: string): string | undefined {
  const text = fs.readFileSync(file, "utf8");
  const m = STATUS_LINE.exec(text);
  if (!m || !from.includes(m[2]!)) return undefined;
  fs.writeFileSync(file, text.replace(STATUS_LINE, `$1 ${to}`), "utf8");
  return m[2];
}

/** 真跑成功一次就把文件头的 draft 改成 verified；已经是 verified 或没有 @status 的不动。 */
export function promoteAction(file: string): boolean {
  return setStatus(file, ["draft"], "verified") !== undefined;
}

/** 这个站点的 action 覆盖的 endpoint：键是 `方法 路径`（和 endpoints.json 的 key 一致），值是 action 名。多行 @endpoint 每一行都算。 */
export function coveredEndpoints(actionDir: string, site: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of listActions(actionDir, site)) for (const e of r.endpoints) out.set(e, r.name);
  return out;
}

/** 还没验证的 draft（@status draft）。 */
export function draftActions(actionDir: string): ActionSummary[] {
  return listActions(actionDir).filter((t) => t.status === "draft");
}

/** 单行紧凑签名，供 INDEX.md、`spr ls` 和 not-defined 相似推荐复用（可选附带近期实测耗时/故障标签）。 */
export function formatActionLine(a: ActionSummary, statBadge = ""): string {
  const ps = a.params.map((raw) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(\?)?(?::(string|number|boolean|json))?(?:(\?)|\s+(\?)(?=\s|$))?/.exec(raw);
    if (!m) return raw.split(/\s+/)[0]!;
    return `--${m[1]}${m[2] || m[4] || m[5] ? "?" : ""}${m[3] && m[3] !== "string" ? `:${m[3]}` : ""}`;
  });
  const flags = [a.write ? "@write" : "", a.status !== "verified" ? `@${a.status}` : "", statBadge].filter(Boolean).join(" ");
  const desc = a.description.replace(/\s+/g, " ").slice(0, 60);
  return `${a.site ?? "?"} | ${a.name} | ${ps.join(", ") || "(无参)"}${flags ? ` | ${flags}` : ""}${desc ? ` | ${desc}` : ""}`;
}

/** 按关键词过滤全库 action（匹配站点、名称、描述、参数、endpoint）。 */
export function searchActions(actionDir: string, query?: string): ActionSummary[] {
  const all = listActions(actionDir);
  if (!query?.trim()) return all;
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter((a) => {
    const hay = `${a.site ?? ""} ${a.name} ${a.description} ${a.params.join(" ")} ${a.endpoints.join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

function editDistance(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const cur = dp[j]!;
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!);
      prev = cur;
    }
  }
  return dp[n]!;
}

/** 名字未命中时推荐最相近的 action（前缀/包含/词段重合 + 编辑距离）。 */
export function similarActions(actionDir: string, name: string, limit = 5): ActionSummary[] {
  const trimmed = name.trim().toLowerCase();
  const q = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  if (!q) return [];
  const qTokens = new Set(q.split("-").filter(Boolean));
  const scored: Array<{ a: ActionSummary; score: number }> = [];
  for (const a of listActions(actionDir)) {
    const n = a.name.toLowerCase();
    let score = 0;
    if (n.includes(q) || q.includes(n)) score += 60;
    const nTokens = n.split("-").filter(Boolean);
    for (const t of nTokens) {
      if (qTokens.has(t)) score += 25;
      else if ([...qTokens].some((qt) => t.startsWith(qt) || qt.startsWith(t))) score += 10;
    }
    const dist = editDistance(q, n);
    if (dist <= Math.max(3, Math.floor(Math.max(q.length, n.length) * 0.45))) score += Math.max(0, 30 - dist * 5);
    if (score > 0) scored.push({ a, score });
  }
  return scored.sort((x, y) => y.score - x.score || x.a.name.localeCompare(y.a.name)).slice(0, limit).map((x) => x.a);
}

/** 自动生成紧凑单文件索引 ~/.speedrun/action/INDEX.md（内容有变才写盘），供 agent 一跳拿齐名字和参数签名。 */
export function syncActionIndex(actionDir: string): string {
  const file = path.join(actionDir, "INDEX.md");
  if (!fs.existsSync(actionDir)) return file;
  const all = listActions(actionDir);
  const content = [
    `# speedrun action index (${all.length})`,
    `<!-- 自动生成；直接 spr ls [关键词] 或 rg 本文件拿名字和参数，不必逐个打开 .js 文件 -->`,
    `site | name | params | flags | description`,
    ...all.map((a) => formatActionLine(a)),
    "",
  ].join("\n");
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === content) return file;
  } catch { /* 重写 */ }
  fs.writeFileSync(file, content, "utf8");
  return file;
}
