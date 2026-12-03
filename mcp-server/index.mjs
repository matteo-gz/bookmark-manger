#!/usr/bin/env node
/**
 * 书签栏管家 Pro - Zero-Dependency MCP Server
 *
 * 同时支持两种 MCP 传输模式：
 *   1. Streamable HTTP 模式（默认 / --http）：监听 http://127.0.0.1:18765/mcp
 *   2. stdio 模式（--stdio）：供 Claude Desktop / Cursor / Antigravity / mcphost 等直接拉起
 *      若 18765 端口已有 HTTP 实例运行，stdio 模式会自动代理到该实例，共享同一个浏览器扩展连接。
 */

import http from "node:http";
import crypto from "node:crypto";
import readline from "node:readline";

const SERVER_NAME = "bookmark-manager-mcp";
const SERVER_VERSION = "1.1.0";
const PROTOCOL_VERSION = "2025-03-26";

function parseArgs(argv) {
  let mode = "http";
  let port = Number(process.env.MCP_PORT || process.env.PORT || 18765);
  let host = "127.0.0.1";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--stdio") mode = "stdio";
    else if (a === "--http") mode = "http";
    else if (a === "--port" && argv[i + 1]) {
      port = Number(argv[++i]);
    }
  }
  if (!Number.isInteger(port) || port <= 1024 || port >= 65535) port = 18765;
  return { mode, host, port };
}

const CONFIG = parseArgs(process.argv.slice(2));

const TOOLS = [
  {
    name: "list_domains",
    description:
      "【隐私安全·第一步】按根域名（eTLD+1，例如 www.apple.com -> apple.com）去重汇总公网书签域名。自动过滤内网、本地及用户标记为“私人隐藏”的域名，绝不返回子域名或完整 URL。适合先查询公网了解各网站类型，再调用 save_domain_profiles 补充画像。",
    inputSchema: {
      type: "object",
      properties: {
        onlyUnprofiled: {
          type: "boolean",
          description: "可选：为 true 时仅返回尚未补充过网站画像的域名，适合增量断点续跑。"
        },
        includeSampleTitles: {
          type: "boolean",
          description: "可选：是否附带少量书签示例标题辅助判断（默认 true）。"
        },
        maxSamples: {
          type: "integer",
          description: "可选：每个域名最多附带几条示例标题（默认 3，最大 10）。"
        },
        limit: {
          type: "integer",
          description: "可选：最多返回域名数（默认 200，最大 500）。"
        }
      }
    }
  },
  {
    name: "save_domain_profiles",
    description:
      "【隐私安全·第一步】将公网查询到的根域名网站画像（分类、网站类型、简介、标签）保存回扩展本地元数据（不修改 Chrome 原生书签树，默认同步到书签本地标签与备注以便界面展示）。",
    inputSchema: {
      type: "object",
      required: ["profiles"],
      properties: {
        syncToBookmarkMeta: {
          type: "boolean",
          description: "可选：是否同步写入对应书签的本地标签/备注（默认 true）。"
        },
        profiles: {
          type: "array",
          description: "域名画像列表。",
          items: {
            type: "object",
            required: ["domain"],
            properties: {
              domain: { type: "string", description: "根域名，如 apple.com、github.com、csdn.net。" },
              category: { type: "string", description: "一级分类，如 开发工具、技术社区、AI服务、新闻资讯、电商购物。" },
              siteType: { type: "string", description: "网站定位简述，如 代码托管平台、中文技术博客社区。" },
              summary: { type: "string", description: "一句话网站说明。" },
              tags: {
                type: "array",
                items: { type: "string" },
                description: "可选标签数组，如 ['开源', '代码托管']。"
              }
            }
          }
        }
      }
    }
  },
  {
    name: "get_bookmark_tree",
    description:
      "获取当前 Chrome/Edge 书签目录树（严格遵循用户的域名隐私策略：私人隐藏域名会被完全过滤；默认仅返回主域 domain，仅在用户授权的子域/域名上才返回 host 或完整 url）。",
    inputSchema: {
      type: "object",
      properties: {
        folderId: {
          type: "string",
          description: "可选：仅获取指定文件夹 ID 的子树；省略则返回完整书签树。"
        },
        maxDepth: {
          type: "integer",
          description: "可选：限制返回的最大层级深度，节省本地 LLM 上下文。"
        },
        onlyFolders: {
          type: "boolean",
          description: "可选：为 true 时仅返回文件夹结构，不含具体书签。"
        },
        compact: {
          type: "boolean",
          description: "可选：精简字段输出（默认 true）。"
        }
      }
    }
  },
  {
    name: "search_bookmarks",
    description:
      "按关键词检索书签或文件夹（仅在允许暴露的标题、主域及已授权的 host/url 上匹配，私人隐藏书签彻底不可见不可搜）。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "搜索关键词（不区分大小写；留空则按范围列出）。"
        },
        folderId: {
          type: "string",
          description: "可选：限定在某个文件夹子树内搜索。"
        },
        onlyFolders: {
          type: "boolean",
          description: "可选：仅搜索文件夹。"
        },
        limit: {
          type: "integer",
          description: "可选：最多返回条数（默认 100，最大 500）。"
        }
      }
    }
  },
  {
    name: "create_folder",
    description: "在指定父目录下创建一个新的书签文件夹（需用户在扩展 MCP 面板开启写权限）。",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string", description: "新文件夹名称。" },
        parentId: { type: "string", description: "可选：父文件夹 ID，默认创建在书签栏根目录。" },
        index: { type: "integer", description: "可选：插入位置索引（从 0 开始）。" }
      }
    }
  },
  {
    name: "rename_bookmark",
    description: "重命名单个非私人书签或文件夹（不支持修改 URL，需开启写权限，执行前自动快照）。",
    inputSchema: {
      type: "object",
      required: ["id", "title"],
      properties: {
        id: { type: "string", description: "书签或文件夹 ID。" },
        title: { type: "string", description: "新的标题。" }
      }
    }
  },
  {
    name: "move_bookmark",
    description: "移动单个非私人书签或文件夹到目标目录（需开启写权限，执行前自动快照）。",
    inputSchema: {
      type: "object",
      required: ["id", "parentId"],
      properties: {
        id: { type: "string", description: "要移动的书签或文件夹 ID。" },
        parentId: { type: "string", description: "目标父文件夹 ID。" },
        index: { type: "integer", description: "可选：在目标目录中的排序位置。" }
      }
    }
  },
  {
    name: "apply_reorg_plan",
    description:
      "批量执行目录结构重构与标题整理（私人隐藏域名节点会被强制拒绝）。默认 dryRun=true 仅校验并预览变更差异；确认无误且用户已开启写权限后传 dryRun=false 正式执行，执行前会自动保存完整快照。",
    inputSchema: {
      type: "object",
      properties: {
        dryRun: {
          type: "boolean",
          description: "默认 true（仅校验并返回前后对比预览，不修改书签）；设为 false 正式执行。"
        },
        snapshotLabel: {
          type: "string",
          description: "可选：本次整理自动快照的备注名称。"
        },
        createFolders: {
          type: "array",
          description: "需要新建的文件夹列表，按父子顺序排列。",
          items: {
            type: "object",
            required: ["title"],
            properties: {
              tempId: { type: "string", description: "临时 ID，供后续子目录或 updates 引用。" },
              title: { type: "string", description: "新文件夹名称。" },
              parentId: { type: "string", description: "已有父目录 ID（默认书签栏根目录）。" },
              parentTempId: { type: "string", description: "如果父目录也是本次新建的，填其 tempId。" }
            }
          }
        },
        updates: {
          type: "array",
          description: "需要重命名或移动的书签/文件夹列表。",
          items: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string", description: "现有书签或文件夹 ID。" },
              title: { type: "string", description: "可选：新标题。" },
              parentId: { type: "string", description: "可选：移动到的已有目标目录 ID。" },
              parentTempId: { type: "string", description: "可选：移动到本次新建目录的 tempId。" },
              index: { type: "integer", description: "可选：目标目录内的位置索引。" }
            }
          }
        }
      }
    }
  },
  {
    name: "create_snapshot",
    description: "手动保存一份当前完整书签树的快照，供后续回滚。",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "可选：快照备注名称。" }
      }
    }
  },
  {
    name: "list_snapshots",
    description: "列出已保存的书签快照（最多保留最近 20 份）。",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "restore_snapshot",
    description: "将书签目录和标题回滚到指定快照（省略 snapshotId 则回滚到最近一次快照）。",
    inputSchema: {
      type: "object",
      properties: {
        snapshotId: { type: "string", description: "可选：目标快照 ID；省略则使用最新快照。" },
        dryRun: { type: "boolean", description: "可选：为 true 时仅预览将恢复的变更项。" }
      }
    }
  }
];

/* ==================== 扩展长轮询 Bridge 状态 ==================== */

const bridge = {
  queue: [],
  waiter: null,
  pending: new Map(),
  lastPollAt: 0,
  proxyToHttp: false
};

function isExtensionConnected() {
  return bridge.waiter !== null || Date.now() - bridge.lastPollAt < 35000;
}

function dispatchToExtension(tool, args, timeoutMs = 45000) {
  if (bridge.proxyToHttp) {
    return proxyMcpToolCall(tool, args);
  }
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      bridge.pending.delete(id);
      reject(
        new Error(
          "浏览器扩展未响应。请确认 Chrome/Edge 已打开且“书签栏管家”扩展已启用（可在扩展管理页右上角查看 MCP 连接状态）。"
        )
      );
    }, timeoutMs);

    bridge.pending.set(id, { resolve, reject, timer });
    const task = { id, tool, args };

    if (bridge.waiter) {
      const { res, timer: pollTimer } = bridge.waiter;
      bridge.waiter = null;
      clearTimeout(pollTimer);
      sendJson(res, 200, task);
    } else {
      bridge.queue.push(task);
    }
  });
}

function handleBridgePoll(res) {
  bridge.lastPollAt = Date.now();
  if (bridge.queue.length > 0) {
    const task = bridge.queue.shift();
    sendJson(res, 200, task);
    return;
  }
  if (bridge.waiter) {
    try {
      clearTimeout(bridge.waiter.timer);
      bridge.waiter.res.writeHead(204, corsHeaders());
      bridge.waiter.res.end();
    } catch (_) {}
    bridge.waiter = null;
  }
  const timer = setTimeout(() => {
    if (bridge.waiter && bridge.waiter.res === res) {
      bridge.waiter = null;
      try {
        res.writeHead(204, corsHeaders());
        res.end();
      } catch (_) {}
    }
  }, 25000);

  bridge.waiter = { res, timer };
  res.on("close", () => {
    if (bridge.waiter && bridge.waiter.res === res) {
      clearTimeout(bridge.waiter.timer);
      bridge.waiter = null;
    }
  });
}

function handleBridgeResult(body) {
  bridge.lastPollAt = Date.now();
  const item = bridge.pending.get(body?.id);
  if (!item) return;
  bridge.pending.delete(body.id);
  clearTimeout(item.timer);
  if (body.ok) {
    item.resolve(body.result);
  } else {
    item.reject(new Error(body.error || "扩展执行失败"));
  }
}

function proxyMcpToolCall(tool, args) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: tool, arguments: args }
    });
    const req = http.request(
      {
        hostname: CONFIG.host,
        port: CONFIG.port,
        path: "/mcp",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload)
        }
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.error) return reject(new Error(parsed.error.message || "Proxy MCP error"));
            const text = parsed.result?.content?.[0]?.text || "{}";
            if (parsed.result?.isError) return reject(new Error(text));
            try {
              resolve(JSON.parse(text));
            } catch (_) {
              resolve(text);
            }
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

/* ==================== MCP JSON-RPC 2.0 处理器 ==================== */

async function handleJsonRpc(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 Request" }
    };
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  if (method === "ping") {
    return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION
        },
        instructions:
          "本 MCP 遵循四级域名隐私保护：私人隐藏域名与内网地址完全不可见不可操作，公网域名默认仅暴露根域名（如 apple.com）。推荐两步工作流：1) 先调用 list_domains 获取根域名列表，结合公网查询识别网站类型后，调用 save_domain_profiles 回写分类与简介；2) 待用户在管理页完成子域/完整 URL 授权并开启写权限后，再调用 get_bookmark_tree 与 apply_reorg_plan(dryRun=true -> false) 调整目录结构和标题。"
      }
    };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS }
    };
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    const known = TOOLS.some((t) => t.name === toolName);
    if (!known) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown tool: ${toolName}` }
      };
    }

    try {
      const result = await dispatchToExtension(toolName, toolArgs);
      const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text }],
          isError: false
        }
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: err?.message || String(err) }],
          isError: true
        }
      };
    }
  }

  if (isNotification) return null;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` }
  };
}

/* ==================== HTTP 服务（Streamable HTTP MCP + Extension Bridge） ==================== */

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, X-MCP-Bridge",
    ...extra
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(
    status,
    corsHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": buf.length,
      ...extraHeaders
    })
  );
  res.end(buf);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > 10 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function createHttpServer() {
  const sessionId = crypto.randomUUID();
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${CONFIG.host}:${CONFIG.port}`);
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    if (pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        status: "ok",
        server: SERVER_NAME,
        version: SERVER_VERSION,
        mcpEndpoint: `http://${CONFIG.host}:${CONFIG.port}/mcp`,
        extensionConnected: isExtensionConnected(),
        lastPollAt: bridge.lastPollAt || null
      });
      return;
    }

    if (pathname === "/bridge/poll" && req.method === "GET") {
      handleBridgePoll(res);
      return;
    }

    if (pathname === "/bridge/result" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        handleBridgeResult(body);
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || "Bad JSON" });
      }
      return;
    }

    if (pathname === "/mcp") {
      if (req.method === "DELETE") {
        res.writeHead(204, corsHeaders());
        res.end();
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, {
          name: SERVER_NAME,
          version: SERVER_VERSION,
          protocolVersion: PROTOCOL_VERSION,
          extensionConnected: isExtensionConnected()
        });
        return;
      }
      if (req.method === "POST") {
        try {
          const body = await readJsonBody(req);
          if (Array.isArray(body)) {
            const replies = [];
            for (const item of body) {
              const r = await handleJsonRpc(item);
              if (r !== null) replies.push(r);
            }
            if (replies.length === 0) {
              res.writeHead(202, corsHeaders({ "Mcp-Session-Id": sessionId }));
              res.end();
            } else {
              sendJson(res, 200, replies, { "Mcp-Session-Id": sessionId });
            }
            return;
          }
          const reply = await handleJsonRpc(body);
          if (reply === null) {
            res.writeHead(202, corsHeaders({ "Mcp-Session-Id": sessionId }));
            res.end();
          } else {
            sendJson(res, 200, reply, { "Mcp-Session-Id": sessionId });
          }
        } catch (err) {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: `Parse error: ${err?.message || err}` }
          });
        }
        return;
      }
    }

    sendJson(res, 404, { error: "Not Found" });
  });
}

function startHttpListener(allowProxyFallback) {
  return new Promise((resolve, reject) => {
    const server = createHttpServer();
    server.on("error", (err) => {
      if (allowProxyFallback && err && err.code === "EADDRINUSE") {
        bridge.proxyToHttp = true;
        process.stderr.write(
          `[${SERVER_NAME}] Port ${CONFIG.port} already in use; stdio mode will proxy to http://${CONFIG.host}:${CONFIG.port}/mcp\n`
        );
        resolve(null);
      } else {
        reject(err);
      }
    });
    server.listen(CONFIG.port, CONFIG.host, () => {
      process.stderr.write(
        `[${SERVER_NAME}] Listening on http://${CONFIG.host}:${CONFIG.port}/mcp (mode=${CONFIG.mode})\n`
      );
      resolve(server);
    });
  });
}

function startStdioLoop() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const reply = await handleJsonRpc(msg);
      if (reply !== null) {
        process.stdout.write(JSON.stringify(reply) + "\n");
      }
    } catch (err) {
      const errReply = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${err?.message || err}` }
      };
      process.stdout.write(JSON.stringify(errReply) + "\n");
    }
  });
  rl.on("close", () => {
    setTimeout(() => process.exit(0), 100);
  });
}

async function main() {
  if (CONFIG.mode === "stdio") {
    await startHttpListener(true);
    startStdioLoop();
  } else {
    await startHttpListener(false);
  }
}

main().catch((err) => {
  process.stderr.write(`[${SERVER_NAME}] Fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
