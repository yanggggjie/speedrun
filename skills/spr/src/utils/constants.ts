import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

/** 本机数据根目录（写死，无 env 覆盖）。 */
export const DATA_HOME = path.join(os.homedir(), ".speedrun");
export const SESSION_DIR = path.join(DATA_HOME, "session");
/** posix 用文件 socket；win32 用 named pipe（不是 fs 文件）。 */
export const SESSION_SOCK_IS_FILE = process.platform !== "win32";
export const SESSION_SOCK = SESSION_SOCK_IS_FILE
  ? path.join(SESSION_DIR, "sock")
  : `\\\\.\\pipe\\speedrun-${createHash("sha256").update(os.homedir()).digest("hex").slice(0, 12)}`;
export const SESSION_LOG = path.join(SESSION_DIR, "log.jsonl");
export const SESSION_LOG_MAX_BYTES = 20 * 1024 * 1024;
/** 每条 spr 命令一行的调用记录（invocations.jsonl）：不跟 run 窗口的条数上限走，超过大小丢掉最旧的。 */
export const INVOCATIONS_LOG = path.join(SESSION_DIR, "invocations.jsonl");
export const INVOCATIONS_MAX_BYTES = 20 * 1024 * 1024;

/** 等 daemon 起来、扩展连上的最长时间。 */
export const DAEMON_READY_MS = 8_000;
/** 没有扩展连接、也没有命令请求超过这么久，daemon 退出。 */
export const DAEMON_IDLE_EXIT_MS = 10 * 60_000;
/** daemon 等扩展回包的上限（需大于 STEP_TIMEOUT_MS，避免业务请求超时先触发扩展通道超时）。 */
export const EXTENSION_COMMAND_TIMEOUT_MS = 90_000;

/** 站点目录：<站点>/ 放 endpoints.json、page-api.json 和 action 文件；日志按窗口放在 debug-windows/、run-windows/，见 record/windowlog.ts。 */
export const ACTION_DIR = path.join(DATA_HOME, "action");
/** 后台优化/自愈的影子候选目录（同卷原子替换用，与 action/ 隔离以免污染索引或正在运行的脚本）。 */
export const STAGING_DIR = path.join(DATA_HOME, "staging");
/** run 窗口目录只留最近这么多个。 */
export const RUN_WINDOWS_KEEP = 100;
/** action 的 SDK（由 daemon 启动时从 src/action-lib 同步）；脚本里 import … from "spr"，~/.speedrun/node_modules/spr 链到它。 */
export const LIB_DIR = path.join(DATA_HOME, "lib");
/** agent 自己抽出来的纯函数，统一用 spr/helpers/<文件>.js 引用；daemon 和升级都不覆盖。 */
export const HELPERS_DIR = path.join(DATA_HOME, "helpers");
/** 沉淀 subagent 的提示词文件（随 payload 镜像到 ~/.speedrun/agents/distiller.md）。 */
export const DISTILLER_FILE = path.join(DATA_HOME, "agents", "distiller.md");
/** 别名的盐：别名是"盐 + 真值"的哈希，同一个秘密永远是同一个别名（重启 daemon 也是），但不能由别名还原真值。 */
export const ALIAS_SALT_FILE = path.join(DATA_HOME, "alias-salt");

/** debug 窗口日志的存储预算（总计 2GB）：时间线和请求文件 = meta、时间线与请求文件，响应体、页面和截图 = 响应体、页面、截图。 */
export const MB = 1024 * 1024;
export const LOG_LIMITS = {
  totalLight: 500 * MB,
  totalHeavy: 1536 * MB,
  /** 每个站点受保护的 endpoint 样本合计上限。 */
  siteSamples: 100 * MB,
} as const;
/** endpoints.json 脏了之后最多隔这么久写一次。 */
export const ENDPOINTS_FLUSH_MS = 2_000;

/** 整个 action 默认最长运行时间；文件头 `@timeout <秒>` 或 `spr run -e --timeout <秒>` 可改。 */
export const ACTION_TIMEOUT_MS = 115_000;
/** action 里单个步骤（goto、request、等元素）的上限。 */
export const STEP_TIMEOUT_MS = 60_000;
/** 页面安静 + 记录送达（RunHost.quiet）最多等多久：一直有动静的页面（轮询、动画）会等满，所以要短。 */
export const QUIET_MAX_MS = 2_000;
/** goto 等页面可用（readyState interactive）的上限。 */
export const GOTO_WAIT_MS = 15_000;
/** waitRequest 等页面发出请求的默认上限。 */
export const WAIT_REQUEST_MS = 15_000;
/** 标签页这么久没有操作就解除调试器附着：页面不再渲染、被冻结，不吃 CPU；没有附着时「正在调试此浏览器」的横幅也会消失。下次操作自动重新附着（解冻几十毫秒）。 */
export const TAB_IDLE_MS = 20_000;
/** 纯 HTTP request() 暖页（robots.txt，从未 navigate 业务页）跨 run 复用池的存活时间与最大数量（闲置 20s 后已自动解除调试器附着，几乎零开销）。 */
export const FETCH_POOL_TTL_MS = 300_000;
export const FETCH_POOL_MAX = 12;
