import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";

/** action 的 worker 线程入口：加载 action 文件，调用它的 `export default async (params) => result`，把结果或错误交回 daemon。 */
const { file, params } = workerData as { file: string; params: Record<string, unknown> };
try {
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  if (typeof mod.default !== "function") throw new Error("文件要写 export default async ({ ...params }) => { … return result; }");
  const result = await (mod.default as (p: Record<string, unknown>) => unknown)(params);
  if (typeof result === "function") {
    throw Object.assign(new Error("代码返回了一个未执行的函数：spr run -e 直接写表达式或语句（自动包在 async 函数内），不要写外层箭头函数"), { sprCode: "usage" });
  }
  parentPort?.postMessage({ type: "done", result: result === undefined ? null : result });
} catch (e) {
  const err = e as { stack?: string; message?: string; sprCode?: string; failedAction?: string } | undefined;
  parentPort?.postMessage({
    type: "fail",
    error: String(err?.stack ?? e),
    message: String(err?.message ?? e),
    ...(err?.sprCode ? { sprCode: err.sprCode } : {}),
    ...(err?.failedAction ? { failedAction: err.failedAction } : {}),
  });
}
