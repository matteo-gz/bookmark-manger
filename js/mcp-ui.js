/**
 * 书签栏管家 Pro - MCP 状态与快照回滚 UI 控制
 */

const btnStatus = document.getElementById("btn-mcp-status");
const txtStatus = document.getElementById("mcp-status-text");
const dialog = document.getElementById("mcp-modal");
const btnClose = document.getElementById("btn-mcp-close");
const toggleEnable = document.getElementById("mcp-enable-toggle");
const inputPort = document.getElementById("mcp-port-input");
const btnSave = document.getElementById("btn-mcp-save");
const liveBanner = document.getElementById("mcp-live-banner");
const httpCode = document.getElementById("mcp-http-code");
const stdioCode = document.getElementById("mcp-stdio-code");
const btnCopyHttp = document.getElementById("btn-copy-mcp-http");
const btnCopyStdio = document.getElementById("btn-copy-mcp-stdio");
const btnRefreshSnaps = document.getElementById("btn-mcp-refresh-snaps");
const snapsList = document.getElementById("mcp-snapshots-list");

const isExtensionEnv = typeof chrome !== "undefined" && Boolean(chrome.runtime?.sendMessage);

function sendRuntime(msg) {
  return new Promise((resolve) => {
    if (!isExtensionEnv) {
      resolve(null);
      return;
    }
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(resp || null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function renderCodes(port) {
  const httpSnippet = `node mcp-server/index.mjs --http --port ${port}\n# MCP Endpoint: http://127.0.0.1:${port}/mcp`;
  const stdioSnippet = JSON.stringify(
    {
      mcpServers: {
        "bookmark-manager": {
          command: "node",
          args: ["<仓库路径>/mcp-server/index.mjs", "--stdio", "--port", String(port)]
        }
      }
    },
    null,
    2
  );
  if (httpCode) httpCode.textContent = httpSnippet;
  if (stdioCode) stdioCode.textContent = stdioSnippet;
}

function applyStatus(status) {
  if (!btnStatus || !txtStatus) return;
  if (!status) {
    btnStatus.classList.remove("connected");
    txtStatus.textContent = "MCP 仅扩展可用";
    return;
  }
  btnStatus.classList.toggle("connected", Boolean(status.connected));
  if (!status.enabled) {
    txtStatus.textContent = "MCP 已停用";
  } else if (status.connected) {
    txtStatus.textContent = `MCP 已连接 :${status.port}`;
  } else {
    txtStatus.textContent = "MCP 未连接";
  }

  if (toggleEnable) toggleEnable.checked = Boolean(status.enabled);
  if (inputPort && document.activeElement !== inputPort) inputPort.value = String(status.port || 18765);
  renderCodes(status.port || 18765);

  if (liveBanner) {
    liveBanner.classList.toggle("connected", Boolean(status.connected));
    if (!status.enabled) {
      liveBanner.textContent = "MCP Bridge 已关闭，勾选上方开关即可自动连接本机 MCP Server。";
    } else if (status.connected) {
      liveBanner.textContent = `已连接到本机 MCP Server（${status.endpoint}），本地 LLM 可直接读取与整理书签。`;
    } else {
      liveBanner.textContent = `等待本机 MCP Server 启动（端口 ${status.port}）。运行下方命令后会自动重连。`;
    }
  }
}

async function refreshStatus() {
  const status = await sendRuntime({ type: "MCP_GET_STATUS" });
  applyStatus(status);
}

async function refreshSnapshots() {
  if (!snapsList) return;
  const resp = await sendRuntime({ type: "MCP_LIST_SNAPSHOTS" });
  const snapshots = resp?.snapshots || [];
  if (snapshots.length === 0) {
    snapsList.textContent = "暂无快照（LLM 执行修改前会自动保存快照）";
    return;
  }
  snapsList.innerHTML = "";
  for (const snap of snapshots) {
    const row = document.createElement("div");
    row.className = "mcp-snap-item";
    const info = document.createElement("div");
    info.className = "mcp-snap-info";
    const timeStr = new Date(snap.createdAt).toLocaleString();
    info.innerHTML = `<strong>${escapeHtml(snap.label)}</strong><span>${timeStr} · ${snap.bookmarkCount} 书签 / ${snap.folderCount} 目录</span>`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-secondary";
    btn.textContent = "一键回滚";
    btn.addEventListener("click", async () => {
      if (!confirm(`确定将书签回滚到「${snap.label}」吗？`)) return;
      btn.disabled = true;
      btn.textContent = "回滚中...";
      const res = await sendRuntime({ type: "MCP_RESTORE_SNAPSHOT", snapshotId: snap.snapshotId });
      if (res?.ok) {
        btn.textContent = "已回滚";
        setTimeout(() => location.reload(), 500);
      } else {
        alert(`回滚失败：${res?.error || "未知错误"}`);
        btn.disabled = false;
        btn.textContent = "一键回滚";
      }
    });
    row.appendChild(info);
    row.appendChild(btn);
    snapsList.appendChild(row);
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = "已复制";
    setTimeout(() => (btn.textContent = old), 1200);
  } catch (_) {}
}

if (btnStatus && dialog) {
  btnStatus.addEventListener("click", async () => {
    await refreshStatus();
    await refreshSnapshots();
    dialog.showModal();
  });
}

if (btnClose && dialog) {
  btnClose.addEventListener("click", () => dialog.close());
}

if (btnSave) {
  btnSave.addEventListener("click", async () => {
    const port = Number(inputPort?.value) || 18765;
    const status = await sendRuntime({
      type: "MCP_UPDATE_SETTINGS",
      payload: { enabled: Boolean(toggleEnable?.checked), port }
    });
    applyStatus(status);
  });
}

if (toggleEnable) {
  toggleEnable.addEventListener("change", async () => {
    const port = Number(inputPort?.value) || 18765;
    const status = await sendRuntime({
      type: "MCP_UPDATE_SETTINGS",
      payload: { enabled: toggleEnable.checked, port }
    });
    applyStatus(status);
  });
}

if (btnCopyHttp && httpCode) {
  btnCopyHttp.addEventListener("click", () => copyText(httpCode.textContent || "", btnCopyHttp));
}

if (btnCopyStdio && stdioCode) {
  btnCopyStdio.addEventListener("click", () => copyText(stdioCode.textContent || "", btnCopyStdio));
}

if (btnRefreshSnaps) {
  btnRefreshSnaps.addEventListener("click", refreshSnapshots);
}

refreshStatus();
setInterval(refreshStatus, 5000);
