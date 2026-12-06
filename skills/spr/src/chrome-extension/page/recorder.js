// 页面里（MAIN world）的录制：fetch / XHR 的请求与响应、主文档的渲染结果、导航、页面快照。
// 只经 CDP 注入 speedrun 的标签页；只如实上报发生的事，不改变页面行为。不记输入事件：agent 窗口里的操作都是 agent 的，由 daemon 记成 cmd 行。
// WebSocket、事件流、Worker 里的请求由扩展的 Network 事件录（cdp.js）；sendBeacon 大多是埋点，不录。
(() => {
  const T = window.__spr;
  if (!T || T.recorder) return;
  T.recorder = 1;

  // 响应体不设策略上限；技术底线：一次消息要经扩展和 native messaging 送到 daemon（单条上限 64MiB），所以读到 16MiB 就停，并且不读事件流。
  const BODY_MAX = 16 * 1024 * 1024;
  const REQ_BODY_MAX = 256 * 1024;
  const TEXTY = /json|text|xml|javascript|html|x-www-form|graphql/i;
  const SENSITIVE_HEADER = /^(cookie|set-cookie)$/i; // 页面脚本看不到 cookie；其余请求头的真值也交给 daemon（只在内存里，用来给 request() 继承请求头）
  const post = T.post;

  // ---- 读不读响应体：文本类的都读（跨站的也读，噪声由 daemon 判断）；不读的上报原因（bodySkip），daemon 写进 bodyOmitted ----
  const skipOf = (ct) => (/event-stream/i.test(ct || "") ? "event-stream" : !TEXTY.test(ct || "") ? "not-text" : null);

  const bodyStr = (b) => {
    if (b == null) return null;
    if (typeof b === "string") return b.slice(0, REQ_BODY_MAX);
    if (b instanceof URLSearchParams) return b.toString().slice(0, REQ_BODY_MAX);
    if (b instanceof FormData) return "[FormData]";
    if (b instanceof Blob) return `[Blob ${b.size}]`;
    if (b instanceof ArrayBuffer || ArrayBuffer.isView(b)) return `[Binary ${b.byteLength}]`;
    return "[" + Object.prototype.toString.call(b) + "]";
  };
  const hdrs = (...srcs) => {
    const o = {};
    for (const h of srcs) {
      if (!h) continue;
      try {
        const it = h instanceof Headers ? [...h.entries()] : Array.isArray(h) ? h : Object.entries(h);
        for (const [k, v] of it) o[String(k).toLowerCase()] = SENSITIVE_HEADER.test(k) ? "[redacted]" : String(v).slice(0, 4000);
      } catch {}
    }
    return Object.keys(o).length ? o : null;
  };

  let seq = 0;
  const docId = T.doc; // 这次页面加载的编号：rid = docId:请求序号，daemon 靠它找回这个请求的原始内容
  const isHttp = (u) => typeof u === "string" && /^https?:/i.test(u);
  // ---- fetch ----
  const prevFetch = window.fetch;
  window.fetch = function (input, init) {
    let url, method, reqBody = null, reqHeaders = null;
    try {
      const r = input instanceof Request ? input : null;
      url = new URL(r ? r.url : String(input), location.href).href;
      if (!isHttp(url)) return prevFetch.apply(this, arguments);
      method = (init?.method || r?.method || "GET").toUpperCase();
      reqHeaders = hdrs(r?.headers, init?.headers);
      if (init && "body" in init) reqBody = bodyStr(init.body);
      else if (r && method !== "GET" && method !== "HEAD") reqBody = "[Request body not read]";
    } catch {}
    const id = ++seq, t0 = performance.now();
    const p = prevFetch.apply(this, arguments);
    p.then(async (res) => {
      const rec = { k: "net", via: "fetch", id, rid: docId + ":" + id, url, finalUrl: res.url, method, reqHeaders, reqBody, status: res.status, ct: res.headers.get("content-type"), ms: Math.round(performance.now() - t0), at: Math.round(t0) };
      try {
        const skip = res.body ? skipOf(rec.ct) : null;
        if (!res.body) { rec.size = 0; rec.body = ""; }
        else if (skip) rec.bodySkip = skip;
        else {
          const rd = res.clone().body.getReader(), dec = new TextDecoder();
          let s = "", n = 0, trunc = false;
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            n += value.byteLength;
            if (s.length < BODY_MAX) s += dec.decode(value, { stream: true });
            else { trunc = true; rd.cancel(); break; }
          }
          rec.truncated = trunc || s.length > BODY_MAX; rec.body = s.slice(0, BODY_MAX); rec.size = n;
        }
      } catch (e) { rec.bodyErr = String(e); }
      post(rec);
    }, (e) => post({ k: "net", via: "fetch", id, rid: docId + ":" + id, url, method, reqHeaders, reqBody, err: String(e), ms: Math.round(performance.now() - t0), at: Math.round(t0) }));
    return p;
  };

  // ---- XHR ----
  const xo = XMLHttpRequest.prototype.open, xs = XMLHttpRequest.prototype.send, xh = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (m, u) {
    try {
      const url = new URL(String(u), location.href).href;
      this.__t = isHttp(url) ? { method: String(m).toUpperCase(), url } : null;
    } catch { this.__t = null; }
    return xo.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (this.__t) (this.__t.reqHeaders ||= {})[String(k).toLowerCase()] = SENSITIVE_HEADER.test(k) ? "[redacted]" : String(v).slice(0, 4000);
    return xh.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (b) {
    const t = this.__t;
    if (t) {
      t.reqBody = bodyStr(b);
      const t0 = performance.now();
      let failKind = null;
      this.addEventListener("abort", () => { failKind = "aborted"; });
      this.addEventListener("error", () => { failKind = "network-error"; });
      this.addEventListener("timeout", () => { failKind = "timeout"; });
      this.addEventListener("loadend", () => {
        const xid = ++seq, rec = { k: "net", via: "xhr", id: xid, rid: docId + ":" + xid, ...t, finalUrl: this.responseURL, status: this.status, ct: this.getResponseHeader("content-type"), ms: Math.round(performance.now() - t0), at: Math.round(t0) };
        if (this.status === 0) {
          rec.err = failKind || "xhr-status-0";
        } else {
          try {
            const skip = skipOf(rec.ct);
            const rt = this.responseType;
            if (skip) rec.bodySkip = skip;
            else if (rt === "" || rt === "text") { rec.body = this.responseText.slice(0, BODY_MAX); rec.size = this.responseText.length; rec.truncated = this.responseText.length > BODY_MAX; }
            else if (rt === "json") { const s = JSON.stringify(this.response) || ""; rec.body = s.slice(0, BODY_MAX); rec.size = s.length; rec.truncated = s.length > BODY_MAX; }
            else rec.bodySkip = `responseType-${rt}`;
          } catch (e) { rec.bodyErr = String(e); }
        }
        post(rec);
      });
    }
    return xs.apply(this, arguments);
  };

  // ---- 页面快照与主文档 ----
  let snapTimer = 0, lastSnap = 0;
  const later = (why, ms) => {
    clearTimeout(snapTimer);
    snapTimer = setTimeout(() => { if (Date.now() - lastSnap < 1000) return; lastSnap = Date.now(); post({ k: "snap", snap: T.snap(why) }); }, ms);
  };
  // 主文档：渲染后的 DOM（不是服务器原始源码），原样上报；只记主框架的加载，不记 iframe 和单页应用的路由变化
  const captureDoc = () => {
    if (window !== window.top) return;
    try {
      const html = "<!doctype html>\n" + document.documentElement.outerHTML;
      if (html.length <= BODY_MAX) post({ k: "doc", url: location.href, html });
    } catch {}
  };
  window.addEventListener("load", () => { post({ k: "nav", via: "load", url: location.href }); later("load", 1000); setTimeout(captureDoc, 1500); });
  if (document.readyState === "complete") { later("load", 300); setTimeout(captureDoc, 800); } // 注入时页面已经加载完了
  for (const m of ["pushState", "replaceState"]) {
    const o = history[m];
    history[m] = function () { const r = o.apply(this, arguments); post({ k: "nav", via: m, url: location.href }); later("spa-nav", 600); return r; };
  }
  window.addEventListener("popstate", () => { post({ k: "nav", via: "popstate", url: location.href }); later("popstate", 600); });

  // ---- 点击、改值、提交之后补一张页面快照（输入本身不记：agent 的每一步操作由 daemon 记成 cmd 行）----
  addEventListener("click", () => { later("after-click", 700); }, true);
  addEventListener("change", () => { later("after-change", 700); }, true);
  addEventListener("submit", () => { later("after-submit", 700); }, true);
})();
