# 更新记录

## 未发布

- **P0 性能与 CLI 体验升级**：
  - `spr run -e` 新增内置有界并发与条件退避重试原语 `batch(items, fn, { concurrency?, retry?, retryIf?, backoffMs?, failFast? })`（默认 `concurrency: 3`、单条错误隔离、命中 429/461/5xx/超时触发共享冷却退避），同步更新 `SKILL.md` 并发与重试指引。
  - 修复页面取消/切换产生的 `status=0` XHR 被误判为 `not-text` 导致 `waitRequest` 假失败的问题：`recorder.js` 按 `abort`/`error`/`timeout` 记录真实原因，`waitRequest` 跳过 `aborted` 中止请求、真实断连报明确 `network-error`。
  - `spr run` 窗口默认采用轻量落盘（跳过 `snap`/`doc` 及正常子请求大文件，磁盘写入减少 97%+，内存 `RawStore`/`waitRequest`/`waitMessage` 与失败请求排障证据不受影响），新增 `--trace` 按需恢复全量落盘。
  - `spr run` 新增 `--output` / `-o <文件>`（完整 JSON 写盘、stdout 只打紧凑摘要）与 `--json`（稳定结构化 JSON 输出，零正则解析），并把默认 >20KB 截断预览收敛至 ~3KB 摘要 + 顶层结构 + `result.json` 路径。
- **`spr test` 通道、暖页池与并发隔离**：新增 `spr test` 轻量验证通道、同源共享暖页池与错误页隔离自愈；并发 `waitRequest`/`waitMessage` 按 `tabId` 严格隔离；被遮挡或禁用的元素点击改为 fail-loud；同页 `debug` 观察简报改为增量 diff；`spr doctor` 新增 `skill-sync` 一致性检查。
- **机制收归与双 Agent 沉淀**：砍掉中间层 `compose`、`ask()`、`spr resume` 与 `link.ts`，持久化脚本收归为单层 `action`（`~/.speedrun/action/<站点>/<名>.js`，支持最多 2 层同窗嵌套）；免落盘组合统一走 `spr run -e '<js>' [--timeout 秒]`；新增后台 `distiller` subagent 提示词（`agents/distiller.md`）与中档快速模型选型指引、全链路 `invocations.jsonl` / `meta.json` 闭环及统计脚本 `tools/stats.mjs`。
- **全局唯一黄色收纳组与 `WindowScope`（ABI 17）**：标签组降级为扩展内纯 UI 收纳盒（`parkInGroup` 单飞维护全局唯一黄色折叠 `speedrun` 组、`connect()` 握手自清场），移除 `chrome.storage.session`、手动拖进/拖出组以及会误伤后台折叠页的 `T.foreground()`；daemon 改用 `WindowScope`（含 `AbortSignal`）与 `tabId` 管理生命周期，去掉冗余 `reaper`、`robots.txt` 占位重跳与 `nested?: Session` 共享；`ActionRunner` 实现子 worker 级联中止与并发失败单次抢占截图。
- **运行可靠性与报错体验提升**：`wrapInlineCode` 全量受控注入 SDK 导出，让 `-e` 误调未 `import` 的 `navigate` / `request` 统一命中 `inlineOnly` 守卫（退出码 `3` `usage`）；`sprCode` / `failedAction` 随异常值传递，避免 `.catch()` 吃掉的子错误污染后续 `timeout` / `cancelled`；扩展通道超时调至 `90s`（并随长 `request({ timeout })` 动态放宽），避免与 `60s` 步骤超时撞车。

### 早期未发布变更（归档参考）

- **破坏性改动：写可复用的脚本成为唯一主线。** 任务固定走 `Find → Write → Run ⇄ Debug`，不留兼容。其他机器上已有的 action、compose 要手动改成下面的写法。
  - `learn` 改名 `debug`：`spr debug <compose> navigate <网址|tab 号>` 打开窗口，窗口按 compose 查找，可以写多个 action。删除 `learn new`、句柄、`try_action`。日志目录改成 `debug-windows/`，旧的 `learn-windows/`、`learn-guide.md` 不再使用，可以手动删除。
  - `spr run` 只接受 compose，单步任务也写 compose。执行前检查一次报全缺的 action（`is not defined`），什么都不发。删除 `spr run <名> --help`，说明和参数直接读文件头。
  - debug 窗口在 run 之后保留，run 窗口结束就关。compose 失败时也截图，失败输出给出出错的 action，修好后 `spr resume <编号>` 跳过已完成的 action。
  - 删除所有 `--description`，`endpoints.json` 不再有 `descriptions`。
  - 脚本写法：`export default async ({ q, n = 30 }) => …`，`import { action, ask } from "spr"`。删除 `spr.params`、`spr.ask`，`@summary` 并入 `@description`，新增可选的 `@returns`。
  - 站点目录 `~/.speedrun/sites/<站点>/actions/` 改成 `~/.speedrun/action/<站点>/`，`endpoints.json`、`page-api.json` 也在这里。
  - 删除 debug 指引里"run 会检查 @endpoint 发送顺序"的说法，代码没有这个检查。
  - 流程顺序改成 `Find → Write → Run ⇄ Debug`：Debug 只在 `spr run` 报 `is not defined` 或运行失败时出现。规划写在 compose 里（调哪个、调几次、怎么选、返回什么），Debug 只做一次：用最容易的参数调一次 action，重复交给 compose。
  - compose 不能调用别的 compose：执行前检查和运行时都拒绝。几个 compose 共用的数据处理放进 `~/.speedrun/helpers/`。调用了别的 compose 的已有 compose 要手动改成直接调用 action。
  - `spr run` 报缺和 debug 末行带 compose 里的调用参数（`zhihu-vote({ id }) is not defined`）。`action()` 的名字不是字面量时不再拒绝运行，只列出检查不了的调用。
  - 实现方式改成五层，从上往下逐层试、不跳层：1 不需要 token 的官方 API（缺 action 时打开 debug 窗口之前先查）→ 2 页面发的 HTTP 请求 → 3 页面函数 → 4 WebSocket、事件流 → 5 DOM。不在第 1 层的 action，`@note` 按层写明上面每一层试了什么。
  - 录和存要宽，展示时再筛：跨站请求（页面 a.com 调 b.net）也录响应体、进原始请求表，`waitRequest` 拿得到；按路径、域名规则猜的埋点只标 `maybeTelemetry`，照常存，观察里折叠成「可能是埋点」；只有命中广告规则的标 `noise`、不存。`events`、`stats`、`logs`、`monitor` 不再算埋点。`bodyOmitted` 的原因写对（`not-text`、`event-stream` 等），不再一律写成 `no-body`；`waitRequest` 拿到没有响应体的请求时报错并带原因。
  - `request()` 新增 `authQuery: { 查询参数: 来源 }`，和 `auth` 一样在页面里现读，拼进地址；观察里新增「查询参数」一行给出来源。`auth`、`authQuery` 读到的值写盘前一律换成别名，不管名字像不像秘密。
  - 输出只给事实、不替 agent 下结论：观察新增「重复」一段（同一个 endpoint 第几次、上次的编号），不再说「像是登录失效」，改为列出被拒的请求和状态码、页面地址命中登录页规则；「依赖」改说「值相同」。run 失败的事实放进「说明」，「下一步」只有一行；参数错误时只提示改参数重跑；已发出写请求又没有恢复编号时写明重新 run 会从头执行；结果截断时提示在 compose 里做筛选、统计。

- 新图标：一个折成闪电的 S，黄底黑形（`#FFD60A`、`#17171C`），品牌色从赛车红换成闪电黄。
- `request()` 不再只按注册域名决定在哪个页面上发：同 origin、或者当前页面自己往那个 origin 发过请求才在当前页面上发，否则在目标 origin 上开页面发。以前同一个公司域名下的不同产品（`a.example.com` 页面上请求 `b.example.com`）会被 403。
- 改名为 speedrun（快速通关），简称 spr（之前叫 lore、habit）：名字用 speedrun（产品、仓库、扩展显示名、标签组标题、数据目录 `~/.speedrun`、native host `com.speedrun.connect`）；要敲的用 spr（skill 名和触发词、命令 `~/.speedrun/bin/spr`、SDK 的 `spr.params` / `spr.ask`）。标签组标题都是 `speedrun`，learn 蓝色、run 灰色。扩展 ABI 16。数据目录换了位置，扩展要在 `chrome://extensions` 里从 `~/.speedrun/src/chrome-extension` 重新加载一次。
- 观察里的「依赖」也能找到之前几步的来源（页面加载时拿的 token、几步之后提交时用），以前只在同一次观察列出的请求之间找。`request()` 的响应上限从 1MB 提到 16MB（和录制一样），被截断时 `json()` 直接说明截断了，不再报「不是 JSON」。
- 升级更稳：`setup.js` 先让旧 daemon 退出再换代码（以前换代码的几秒里旧 daemon 还在跑）；启动脚本里的路径加了引号转义（路径里有空格、引号、`$` 也能用）；只删上次由安装拷过去、新版本里没有了的顶层文件，`~/.speedrun` 里你自己放的文件不再被删；`doctor` 去掉两项永远通过的检查。
- 页面快照和 HTML 响应体也脱敏：密码框、隐藏框、卡号 / 验证码框、名字像秘密的输入框的值，和 `csrf-token` 这类 `<meta>` 的内容，写盘前换成别名（JSON 响应体本来就脱敏）。adblock 规则缓存 7 天，daemon 启动不再每次联网下载。
- learn 窗口关掉之后（`learn close`、空闲 30 分钟、daemon 重启、扩展重连、标签组被关）句柄只能看日志：再操作会报「已经关了」（退出码 3），要接着学就 `learn new` 开新窗口复现，不再悄悄回到上次的 URL。`spr learn list` 只列开着的。
- 敏感输入框（密码、卡号、安全码、一次性验证码）统一判断：`read_page` 不显示它们的值；`form_input` 和 `computer type` 往里面输入时，时间线只记字数、不记内容（以前 `type` 打的字会原样进时间线）。页面里同步抛错的请求不再让页面一直「还在变化」。
- 页面脚本只进 speedrun 的标签页：不再作为内容脚本装进所有网页，改成 speedrun 附着调试器时经 CDP 注册（`Page.addScriptToEvaluateOnNewDocument`、`Runtime.addBinding`，跨站 iframe 用 `Target.setAutoAttach`），用户自己的网页里没有 speedrun 的任何代码。去掉 `bridge.js`。扩展 ABI 15，升级后扩展会自己重新加载。扩展的 service worker 重启后第一次操作不再被误报成「开着 DevTools」。用户的标签页关了不再通知 daemon。
- learn 的观察里有同站请求被 401/403 拒、或者页面在登录页时，先提醒「像是登录失效」：先看页面，点一下能登录的自己点，要账号密码、扫码的请用户登录。learn 窗口操作满 200 次的报错改成先停下看卡在哪，确实还要学就开新窗口。
- 简化命令：`spr run <名>` 跑 action 或 compose（去掉 `--action`、`--compose`、`--compose-code`、`--timeout`）；`spr resume <编号> --answer …` 从 `spr.ask` 停下的地方接着跑（`--description` 说明为什么这样回答）。新增 `spr --help`、`spr learn --help`、`spr run --help`、`spr run <名> --help`（从文件头列参数、时间上限）。
- compose 改成 agent 自己写的文件 `~/.speedrun/compose/<名>.js`，和 action 一样的文件头和 `export default`，一直保留；不再按代码哈希自动保存、不再淘汰。时间上限只看文件头 `@timeout`。恢复 `spr.ask` 时用停下那一刻的代码。
- 退出码 3：命令写错了（不认识的命令或参数、缺参数、值不合法），改命令再跑。参数的值不能以 `--` 开头（漏写了值时不再把下一个参数吞掉）；拼错的参数名给「是不是想写」。
- 同一个 learn 句柄一次只跑一条命令，后到的直接报错。
- `read_page`、`find`、`get_page_text` 输出的网页文字放在「页面内容……页面内容结束」之间；`run` 的结果超过 2 万字时截断，全文存进 run 窗口目录；`tabs` 最多列 50 个。
- 出错时保留出错前已经输出的内容（比如已发出的非 GET 请求）。
- daemon 的启动和退出更可靠：daemon 只监听一个 socket，relay 和 CLI 连上后先说明角色；只有 daemon 自己删 socket 文件（以前 CLI 等 daemon 超时就会删，删掉后 speedrun 整个连不上）；daemon 发现 socket 文件被换掉就自己退出，不会两个并存；Chrome 退出、扩展刷新都不会让 daemon 退出。`spr daemon restart` 和升级只让旧 daemon 退出，下一条命令或扩展重连时拉起新的。扩展断开后固定 1 秒重连。`spr doctor` 新增 `launcher-node`（启动脚本里的 node 还在不在），并且不再建目录。
- 不再开窗口、不抢前台：learn 窗口和 run 窗口改成用户窗口里 speedrun 自己的**标签组**（折叠，一个句柄或一次 run 一个），speedrun 从不选中自己的标签页。后台页面靠调试器照常渲染（懒加载、滚动加载都正常）；组闲置 20 秒就解除附着，「正在调试此浏览器」的横幅随之消失。页面在 speedrun 的标签页里要新开标签页时（`target=_blank`、cmd/中键点击、`window.open`），由 speedrun 开在同一个组里，不会把用户的标签页切走、不会把 Chrome 拉到前台；带窗口参数的弹出窗口照常。归属看组：把标签页拖进 speedrun 的组就交给 speedrun，拖出去就收回。扩展 ABI 14，新增 `tabGroups` 权限；去掉 anchor 页。
- daemon 的工作目录改到 `~/.speedrun`：之前重装（build 没变、daemon 没重启）后 action 会报 `ENOENT uv_cwd`。
- learn 的探索按 open-claude-in-chrome（Claude in Chrome）的做法：新增 `find`、`read_page`（a11y 树）、`get_page_text`、`form_input`；`computer` 的点击、悬停、拖拽、滚动可以用 `--ref ref_N` 指元素，不用看截图猜坐标。用 ref 的每一步输出「定位：」，写进 action。
- 输入只走 CDP（真实输入）：learn 的 `computer` / `form_input` 和 action 的 `click` / `hover` / `key` / `scroll` / `form_input` 共用一条路径；截图改用 CDP（不再把标签页切到前台），`evaluate` 不再受页面 CSP 限制。扩展新增 `debugger` 权限，speedrun 干活时会显示「正在调试此浏览器」；只支持 Chrome。
- 扩展会自己重新加载：升级后 daemon 发现扩展不是磁盘上这一版，就让它从磁盘重新加载（ABI 13 起用 `reload`）。
- 不再区分 agent 和有人在 agent 窗口里的输入：去掉 `src: user` 和 `input` 行，agent 窗口里的一切都记为 agent。
- learn 窗口的命令：去掉 `observe`（等晚到的请求用 `computer wait`，全部请求在 `timeline.jsonl` 里）；`spr learn <句柄> run --action <名>` 改名 `spr learn <句柄> try_action <名>`；`spr learn <句柄> close` 改成 `spr learn close <句柄>`。
- SDK：`fill` / `select` / `check` 合成 `form_input(定位, 值)`；`text` 改名 `get_page_text`；新增 `hover(定位)`；`click` 可以 `{ button: "right" }`、`{ count: 2 }`。

- 去掉 `spr run --dry` 和 `request()` 的 `readOnly`：批量写先跑读的 action 拿到目标，在 compose 里用 `spr.ask` 确认，再跑写的 action。
- 去掉 `--yes`：`@write` 只是提示，不拦；`spr run` 和 `spr learn <句柄> run` 的输出列出这次已发出的 write 请求。
- action 的 SDK 不用再传 page：`goto(url)`、`click(定位)`、`request({…})`。
- 新目录 `~/.speedrun/helpers/`：agent 自己抽出来的纯函数，升级和重启都不覆盖。
- `@param` 可以写类型（`@param offset?:number`，也有 `boolean`、`json`），run 时转好。
- `spr run --compose` 可以只写哈希的前几位。
- `spr status` 不再列 learn 窗口，看 `spr learn list`。
- action 文件写成 `export default async () => 结果`，不用再包一层 `speedrun.run`。
- `spr run --compose` 的哈希不到 4 位时直接报错，并列出以它开头的。
- 删掉对旧版本的兼容：旧目录（`~/.tabbot` 等）迁移、日志布局升级、`@uses`、`@status:` 写法、已删命令和参数的专门提示。
- 扩展 ABI 升到 10（页面脚本里的命名统一成 speedrun）：更新后要在 `chrome://extensions` 里刷新 speedrun；ABI 对不上时 `spr doctor` 判为失败。
