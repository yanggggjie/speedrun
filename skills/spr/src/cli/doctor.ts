import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SESSION_DIR, SESSION_SOCK, DATA_HOME } from "../utils/constants.ts";
import { ping as pingDaemon } from "../session/client.ts";
import { connectable } from "../session/server.ts";
import { WindowLog } from "../record/windowlog.ts";
import { duplicateActions } from "../run/actions.ts";
import { computeVersion, readVersion } from "../store/version.ts";
import { chromeRunning } from "../browser/connect.ts";
import { ABI } from "../browser/extension.ts";
import { EXTENSION_ID, DAEMON_ENTRY, RELAY_ENTRY, launcherPath, manifestPath, nativeHostInstalled } from "../native-messaging-host/install.ts";

const DEPS_MARKER = path.join("node_modules", "tldts", "dist", "cjs", "index.js");
const SETUP_FIX = "运行 setup.js";

interface Check {
  name: string;
  ok: boolean;
  /** 通过时说明当前状态；失败时说明看到的值。 */
  detail: string;
  /** 失败时的修复命令，文字版与 --json 相同。 */
  fix: string;
  /** 可选项不影响退出码与顶层 ok（如 Chrome 未运行、daemon 未连接）。 */
  optional?: boolean;
}

function exists(p: string): boolean {
  return fs.existsSync(p);
}

function isExecutable(p: string): boolean {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}

/** 启动脚本（nm-host.sh / nm-host.bat）里写死的 node 路径：第一个加了引号的路径（sh 是单引号，bat 是双引号，见 utils/shell.ts）。 */
function launcherNode(launcher: string): string | undefined {
  let text: string;
  try { text = fs.readFileSync(launcher, "utf8"); } catch { return undefined; }
  const m = /'((?:[^']|'\\'')*)'|"([^"]*)"/.exec(text);
  if (!m) return undefined;
  return m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]!.replace(/%%/g, "%");
}

/** 只读检查：不写任何文件，不改注册表。 */
async function collectChecks(): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (check: Check): void => { checks.push(check); };

  const major = Number(process.versions.node.split(".")[0]);
  const nodeOk = Number.isFinite(major) && major >= 24;
  add({ name: "node", ok: nodeOk, detail: process.version, fix: "安装 Node >=24" });
  add({ name: "home", ok: exists(DATA_HOME), detail: DATA_HOME, fix: SETUP_FIX });

  const srcPath = path.join(DATA_HOME, "src");
  add({ name: "src", ok: exists(srcPath), detail: srcPath, fix: SETUP_FIX });
  const marker = path.join(srcPath, DEPS_MARKER);
  add({ name: "deps", ok: exists(marker), detail: marker, fix: SETUP_FIX });

  add({ name: "session", ok: exists(SESSION_DIR), detail: SESSION_DIR, fix: SETUP_FIX });

  const manifest = manifestPath();
  const manifestOk = nativeHostInstalled();
  add({ name: "native-host", ok: manifestOk, detail: manifest, fix: SETUP_FIX });
  if (manifestOk) {
    const launcher = launcherPath();
    const launcherOk = exists(launcher) && exists(DAEMON_ENTRY) && exists(RELAY_ENTRY);
    add({ name: "launcher", ok: launcherOk, detail: launcher, fix: SETUP_FIX });
    // 启动脚本里写死的 node：nvm 换版本、卸掉旧版本后它就不在了，relay 起不来，扩展一直重连
    const node = launcherNode(launcher);
    const nodeRunnable = !!node && isExecutable(node);
    add({ name: "launcher-node", ok: nodeRunnable, detail: node ?? "启动脚本里没找到 node 路径", fix: SETUP_FIX });

    let idOk = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, "utf8")) as { allowed_origins?: string[] };
      idOk = parsed.allowed_origins?.includes(`chrome-extension://${EXTENSION_ID}/`) ?? false;
    } catch {
      idOk = false;
    }
    add({ name: "extension-id", ok: idOk, detail: EXTENSION_ID, fix: "运行 setup.js 重写 manifest" });
  }

  const chrome = chromeRunning();
  add({ name: "chrome", ok: chrome, detail: chrome ? "running" : "未运行", fix: "启动 Google Chrome", optional: true });

  // daemon 在不在只看 socket 能不能 connect；ping 只用来补充 pid、扩展连没连着。doctor 不拉起 daemon。
  const alive = await connectable(SESSION_SOCK);
  const ping = alive ? await pingDaemon() : null;
  const responding = ping?.extension === true;
  add({
    name: "daemon",
    ok: responding,
    detail: !alive ? "没有运行" : !ping ? "在运行，但 2 秒内没有应答（可能正忙）" : responding ? `alive pid=${ping.pid}` : `pid=${ping.pid} 在运行，扩展未连接`,
    fix: "在 Chrome 中点一下 speedrun 扩展的 service worker 或工具栏图标；仍无响应则在 chrome://extensions 刷新扩展",
    optional: true,
  });

  // 日志：几个窗口、占了多少空间
  // 用 load() 不用 open()：open() 会建目录，doctor 只读
  const usage = (() => { try { const l = new WindowLog(); l.load(); return { u: l.usage(), debug: l.listWindows("debug").length, run: l.listWindows("run").length, test: l.listWindows("test").length }; } catch { return null; } })();
  const mb = (n: number): string => (n / 1024 / 1024).toFixed(1);
  add({
    name: "record",
    ok: true,
    detail: `${usage?.debug ?? 0} 个 debug 窗口（时间线和请求文件 ${mb(usage?.u.debug.light ?? 0)}MB，响应体、页面和截图 ${mb(usage?.u.debug.heavy ?? 0)}MB），${usage?.run ?? 0} 个 run 窗口，${usage?.test ?? 0} 个 test 窗口`,
    fix: "",
    optional: true,
  });

  const dups = duplicateActions(path.join(DATA_HOME, "action"));
  add({
    name: "actions",
    ok: dups.length === 0,
    detail: dups.length === 0 ? "无重名冲突" : `发现 ${dups.length} 个跨站重名：${dups.map((d) => `${d.name}（${d.sites.join("、")}）`).join("；")}`,
    fix: "重命名或合并 ~/.speedrun/action/ 下的重名 action，确保 action 名全局唯一",
  });

  // 版本：运行中的 daemon 和已加载的扩展是不是部署目录里的最新版本。不影响退出码。
  const installed = readVersion(srcPath);
  if (installed && ping) {
    // 旧 daemon 的 ping 里没有 build，显示成"(无)"，同样算和已安装的不同。
    // 换代码只在 setup.js 或 spr daemon restart 时发生，不是哪条命令自动做的。
    const same = ping.build === installed.build;
    add({
      name: "daemon-build",
      ok: same,
      detail: same ? installed.build : `运行中 ${ping.build || "(无)"}，已安装 ${installed.build}`,
      fix: "运行 spr daemon restart",
      optional: true,
    });
  }

  if (ping?.extension) {
    // 扩展的 ABI 和 daemon 对不上：页面上的操作都会失败，必须刷新扩展
    add({
      name: "extension-abi",
      ok: ping.abi === ABI,
      detail: ping.abi === ABI ? `ABI ${ABI}` : `扩展的 ABI 是 ${ping.abi ?? "无"}，需要 ${ABI}`,
      fix: "在 chrome://extensions 里刷新 speedrun 扩展",
    });
  }

  // 已安装 skill 目录与 ~/.speedrun 运行时是否一致（去重软链接；不影响退出码）
  if (installed) {
    const home = os.homedir();
    const seen = new Set<string>();
    const drifted: string[] = [];
    const deployedSkill = (() => { try { return fs.readFileSync(path.join(DATA_HOME, "SKILL.md"), "utf8"); } catch { return null; } })();
    for (const rel of [".agents/skills/spr", ".claude/skills/spr", ".cursor/skills/spr", ".gemini/skills/spr"]) {
      const dir = path.join(home, rel);
      let real: string;
      try { real = fs.realpathSync(dir); } catch { continue; }
      if (seen.has(real)) continue;
      seen.add(real);
      const srcDir = path.join(real, "src");
      const skillFile = path.join(real, "SKILL.md");
      const srcBuild = exists(srcDir) ? computeVersion(srcDir).build : null;
      const docSame = deployedSkill === null || (() => { try { return fs.readFileSync(skillFile, "utf8") === deployedSkill; } catch { return false; } })();
      if ((srcBuild && srcBuild !== installed.build) || !docSame) {
        drifted.push(`${real}（${srcBuild && srcBuild !== installed.build ? `src=${srcBuild} != ${installed.build}` : "SKILL.md 不同"}）`);
      }
    }
    if (seen.size > 0) {
      add({
        name: "skill-sync",
        ok: drifted.length === 0,
        detail: drifted.length === 0 ? `${seen.size} 处已同步` : `与 ~/.speedrun 不一致：${drifted.join("；")}`,
        fix: "从最新 skill 目录重跑 node <skill目录>/setup.js，或把最新源码同步到该 skill 目录",
        optional: true,
      });
    }
  }

  return checks;
}

/** 排障：默认文字，`--json` 输出 `{ ok, checks }`。失败项带 fix。 */
export async function handleDoctor(json: boolean): Promise<void> {
  const checks = await collectChecks();
  const ok = checks.every((check) => check.ok || check.optional);
  if (!ok) process.exitCode = 1;

  if (json) {
    const out = checks.map((check) => ({
      name: check.name,
      ok: check.ok,
      detail: check.detail,
      ...(check.ok ? {} : { fix: check.fix }),
    }));
    console.log(JSON.stringify({ ok, checks: out }, null, 2));
    return;
  }

  const failed = checks.filter((check) => !check.ok && !check.optional).length;
  console.log(ok ? "ok 全部通过" : `fail ${failed} 项没通过`);
  for (const check of checks) {
    console.log(check.ok ? `${check.name} ok ${check.detail}`.trimEnd() : `${check.name} ${check.detail} 失败（${check.fix}）`);
  }
}
