#!/usr/bin/env node
/**
 * CDP Proxy — 连接池复用与 ScienceDirect 请求拦截
 * 自动化标签页先安装网络拦截，再进行导航或运行下载脚本。
 */

import http from "node:http";
import { realpathSync } from "node:fs";
import { WebSocket } from "ws";

const PORT = parseInt(process.env.CDP_PROXY_PORT || "3456", 10);
const SD_MARKERS = ["sciencedirect.com", "sciencedirectassets.com"];
const SD_GUARD = "request-stage";

function isScienceDirectUrl(url) {
  const normalized = String(url || "").toLowerCase();
  return SD_MARKERS.some(domain => normalized.includes(domain));
}

// ---- 浏览器端口自动探测 ----
// 坑：start_cdp.sh 把 Edge 起在 9223，但本文件原本默认连 9222，
// 而 9222 常常被别的进程占着（实测返回 404 而不是 CDP JSON）→ 代理"看着活着但连不上"。
// 这里启动时依次探测，优先用显式指定的端口。
const CANDIDATE_PORTS = [
  ...(process.env.CDP_BROWSER_PORT ? [parseInt(process.env.CDP_BROWSER_PORT, 10)] : []),
  9223, 9222,
];

let BROWSER_PORT = CANDIDATE_PORTS[0];
const BROWSER = () => `http://127.0.0.1:${BROWSER_PORT}`;

async function detectBrowserPort() {
  for (const p of CANDIDATE_PORTS) {
    try {
      const resp = await fetch(`http://127.0.0.1:${p}/json/version`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!resp.ok) continue;
      const j = await resp.json();
      if (j && j.webSocketDebuggerUrl) {
        BROWSER_PORT = p;
        return p;
      }
    } catch (_) { /* 试下一个 */ }
  }
  return null;
}

// ---- 连接池 ----
const pool = new Map();  // targetId → 活动的 CDP 连接
const connecting = new Map();
let seq = 0;

async function fetchJson(url, opts = {}) {
  const resp = await fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(opts.timeoutMs || 15000),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function connectWS(targetId) {
  const targets = await fetchJson(`${BROWSER()}/json`);
  const info = targets.find((t) => t.id === targetId);
  if (!info?.webSocketDebuggerUrl) {
    throw new Error(`Target ${targetId} unreachable`);
  }

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(info.webSocketDebuggerUrl);
    const conn = { targetId, ws, pending: new Map(), ref: Date.now() };
    const timer = setTimeout(() => { ws.close(); reject(new Error("WS connect timeout")); }, 10000);

    ws.on("open", () => {
      clearTimeout(timer);
      pool.set(targetId, conn);
      resolve(conn);
    });

    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      const entry = conn.pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        conn.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result || {});
      } else if (msg.method) {
        handleGuardEvent(conn, msg).catch(err => {
          if (conn.ws.readyState !== WebSocket.OPEN) return;
          conn.guardError = err;
          // 拦截指令失败时关闭自动化标签页，避免继续加载。
          closeTarget(targetId).catch(() => {});
        });
      }
    });

    ws.on("error", (err) => { clearTimeout(timer); reject(err); });
    ws.on("close", () => {
      clearTimeout(timer);
      const error = conn.guardError || new Error(`CDP connection closed: ${targetId}`);
      reject(error);
      for (const entry of conn.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      conn.pending.clear();
      if (pool.get(targetId) === conn) pool.delete(targetId);
      if (conn.guard && !conn.closing) closeTarget(targetId).catch(() => {});
    });
  });
}

async function acquireWS(targetId) {
  const cached = pool.get(targetId);
  if (cached?.ws.readyState === WebSocket.OPEN) {
    cached.ref = Date.now();
    return cached;
  }
  if (!connecting.has(targetId)) {
    connecting.set(targetId, connectWS(targetId).finally(() => connecting.delete(targetId)));
  }
  return connecting.get(targetId);
}

function sendCommand(conn, method, params = {}, timeoutMs = 30000, sessionId) {
  if (conn.guardError) return Promise.reject(conn.guardError);
  if (conn.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("CDP connection closed"));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      conn.pending.delete(id);
      reject(new Error(`CDP ${method} timeout`));
    }, timeoutMs);
    conn.pending.set(id, { method, resolve, reject, timer });
    conn.ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

async function send(targetId, method, params = {}, timeoutMs = 30000) {
  return sendCommand(await acquireWS(targetId), method, params, timeoutMs);
}

// 请求阶段的 Fetch 拦截涵盖导航及其重定向。只匹配需要阻止的 URL。
const blockedPatterns = SD_MARKERS.map(domain => ({ urlPattern: `*${domain}*`, requestStage: "Request" }));
const guardedTargets = ["page", "iframe", "worker", "shared_worker"];

async function installGuard(conn, sessionId, targetType) {
  if (targetType === "page" || targetType === "iframe") {
    await sendCommand(conn, "Fetch.enable", { patterns: blockedPatterns }, 5000, sessionId);
    await sendCommand(conn, "Network.setBypassServiceWorker", { bypass: true }, 5000, sessionId);
  } else {
    // Worker 会话没有 Fetch 域。页面拦截网络重定向，worker 另拦直接发起的请求。
    await sendCommand(conn, "Network.enable", {}, 5000, sessionId);
    await sendCommand(conn, "Network.setBlockedURLs", { urls: blockedPatterns.map(p => p.urlPattern) }, 5000, sessionId);
  }
  await sendCommand(conn, "Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [...guardedTargets.map(type => ({ type })), { exclude: true }],
  }, 5000, sessionId);
}

async function handleGuardEvent(conn, msg) {
  if (msg.method === "Fetch.requestPaused") {
    const { frameId, request, requestId, resourceType } = msg.params;
    if (resourceType === "Document" && !msg.sessionId && frameId === conn.mainFrameId) {
      conn.blockedNavigation = request.url;
    } else if (resourceType === "Fetch" || resourceType === "XHR") {
      conn.blockedFetch = { url: request.url };
    }
    await sendCommand(conn, "Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, 5000, msg.sessionId);
  } else if (msg.method === "Target.attachedToTarget") {
    const { sessionId, targetInfo, waitingForDebugger } = msg.params;
    await installGuard(conn, sessionId, targetInfo.type);
    if (waitingForDebugger) {
      await sendCommand(conn, "Runtime.runIfWaitingForDebugger", {}, 5000, sessionId);
    }
  }
}

async function protectTarget(targetId) {
  const conn = await acquireWS(targetId);
  conn.guard ??= (async () => {
    const tree = await sendCommand(conn, "Page.getFrameTree", {}, 5000);
    conn.mainFrameId = tree.frameTree.frame.id;
    await installGuard(conn, undefined, "page");
  })();
  await conn.guard;
  if (conn.guardError) throw conn.guardError;
  return conn;
}

// 只回收读现有标签页的空闲连接。自动化标签页的拦截随标签页关闭。
setInterval(() => {
  const now = Date.now();
  for (const conn of pool.values()) {
    if (!conn.guard && now - conn.ref > 120000) conn.ws.close();
  }
}, 30000).unref();

// ---- HTTP 端点 ----

async function handleNew(url) {
  if (isScienceDirectUrl(url)) return { blockedNavigation: url };
  const target = await fetchJson(`${BROWSER()}/json/new?about:blank`, { method: "PUT" });
  try {
    await protectTarget(target.id);
    if (url && url !== "about:blank") {
      const result = await handleNavigate(target.id, url);
      if (result.blockedNavigation) {
        await handleClose(target.id);
        return result;
      }
    }
    return { targetId: target.id, ...target };
  } catch (err) {
    await handleClose(target.id).catch(() => {});
    throw err;
  }
}

async function handleNavigate(targetId, url) {
  if (isScienceDirectUrl(url)) return { blockedNavigation: url };
  const conn = await protectTarget(targetId);
  conn.blockedNavigation = undefined;
  const result = await sendCommand(conn, "Page.navigate", { url });
  return { ...result, blockedNavigation: conn.blockedNavigation };
}

async function handleEval(targetId, expression, guarded) {
  const conn = await (guarded ? protectTarget(targetId) : acquireWS(targetId));
  if (conn.blockedNavigation) return { blockedNavigation: conn.blockedNavigation };
  const previousBlockedFetch = conn.blockedFetch;
  const result = await sendCommand(conn, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, 120000);
  const blockedFetch = conn.blockedFetch !== previousBlockedFetch ? conn.blockedFetch.url : undefined;
  return { ...result.result, blockedNavigation: conn.blockedNavigation, blockedFetch };
}

async function handleInfo(targetId) {
  const evaluation = await handleEval(targetId,
    "({title:document.title,url:location.href,ready:document.readyState})", false).catch(() => ({}));
  if (evaluation.blockedNavigation) return { targetId, blockedNavigation: evaluation.blockedNavigation };
  if (evaluation.value) return { targetId, ...evaluation.value };
  const targets = await fetchJson(`${BROWSER()}/json`);
  const info = targets.find((t) => t.id === targetId);
  return { targetId, title: info?.title || "", url: info?.url || "", ready: "unknown" };
}

async function handleFront(targetId) {
  try { await send(targetId, "Page.bringToFront", {}, 10000); } catch (_) {}
  return { front: true };
}

async function closeTarget(targetId) {
  const result = await fetch(`${BROWSER()}/json/close/${encodeURIComponent(targetId)}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!result.ok && result.status !== 404) throw new Error(`Cannot close CDP tab: HTTP ${result.status}`);
}

async function handleClose(targetId) {
  const conn = pool.get(targetId);
  if (conn) conn.closing = true;
  await closeTarget(targetId);
  return { closed: true };
}

// ---- Server ----
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://localhost");
  const p = u.pathname;
  const q = Object.fromEntries(u.searchParams);

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  const json = (code, data) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };

  try {
    if (p === "/health")               json(200, { ok: true, scienceDirectGuard: SD_GUARD, conns: pool.size });
    else if (p === "/targets")         json(200, await fetchJson(`${BROWSER()}/json`));
    // 新客户端可用独立的导航路径，误连旧代理时会收到 404。
    else if (p === "/new" || p === "/guarded/new")           json(200, await handleNew(q.url));
    else if (p === "/navigate" || p === "/guarded/navigate") json(200, await handleNavigate(q.target, q.url));
    else if (p === "/info")            json(200, await handleInfo(q.target));
    else if (p === "/front")           json(200, await handleFront(q.target));
    else if (p === "/close")           json(200, await handleClose(q.target));
    else if (p === "/eval" && req.method === "POST") {
      const body = await new Promise((r) => { let b = ""; req.on("data", (c) => b += c); req.on("end", () => r(b)); });
      json(200, await handleEval(q.target, body, q.guard === SD_GUARD));
    }
    else json(404, { error: "not found" });
  } catch (err) {
    json(500, { error: err.message });
  }
});

// 允许本地测试直接调用 CDP 逻辑，无需启动 HTTP 代理。
export { handleNew, handleNavigate, handleEval, handleInfo, handleClose };

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  const detected = await detectBrowserPort();
  if (detected) {
    console.log(`[cdp-proxy] 浏览器 CDP 端口自动探测命中: ${detected}`);
  } else {
    console.log(`[cdp-proxy] 未能自动探测到 CDP 端口，回退到 ${BROWSER_PORT}（请确认 Edge 已带 --remote-debugging-port 启动）`);
  }
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`CDP proxy on http://127.0.0.1:${PORT}  |  browser: ${BROWSER()}  |  ScienceDirect guard: ${SD_GUARD}`);
  });
}
