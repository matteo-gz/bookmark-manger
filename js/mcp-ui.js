/**
 * 书签栏管家 Pro - MCP 状态、四级域名隐私授权（分类筛选 + 批量设置 + 单击直切）与快照回滚 UI
 */

const btnStatus = document.getElementById("btn-mcp-status");
const txtStatus = document.getElementById("mcp-status-text");
const dialog = document.getElementById("mcp-modal");
const btnClose = document.getElementById("btn-mcp-close");
const toggleEnable = document.getElementById("mcp-enable-toggle");
const toggleWrite = document.getElementById("mcp-write-toggle");
const inputPort = document.getElementById("mcp-port-input");
const btnSave = document.getElementById("btn-mcp-save");
const liveBanner = document.getElementById("mcp-live-banner");
const httpCode = document.getElementById("mcp-http-code");
const stdioCode = document.getElementById("mcp-stdio-code");
const btnCopyHttp = document.getElementById("btn-copy-mcp-http");
const btnCopyStdio = document.getElementById("btn-copy-mcp-stdio");
const btnRefreshSnaps = document.getElementById("btn-mcp-refresh-snaps");
const snapsList = document.getElementById("mcp-snapshots-list");

const domainSearch = document.getElementById("mcp-domain-search");
const domainCategory = document.getElementById("mcp-domain-category");
const domainFilter = document.getElementById("mcp-domain-filter");
const btnRefreshDomains = document.getElementById("btn-mcp-refresh-domains");
const selectAllDomains = document.getElementById("mcp-select-all-domains");
const batchLabel = document.getElementById("mcp-batch-label");
const privacySummary = document.getElementById("mcp-privacy-summary");
const domainList = document.getElementById("mcp-domain-list");

const isExtensionEnv = typeof chrome !== "undefined" && Boolean(chrome.runtime?.sendMessage);
const hasDirectBookmarkApi =
  typeof chrome !== "undefined" &&
  Boolean(chrome.bookmarks?.getTree) &&
  Boolean(chrome.storage?.local?.get);

const MCP_PRIVACY_KEY = "bm_mcp_privacy_policies_v1";
const MCP_DOMAIN_PROFILES_KEY = "bm_mcp_domain_profiles_v1";
const MCP_SETTINGS_KEY = "bm_mcp_bridge_settings_v1";
const MCP_SNAPSHOTS_KEY = "bm_mcp_snapshots_v1";

let lastRuntimeError = "";
let cachedOverview = null;
let currentFilteredDomains = [];
const expandedRoots = new Set();
const selectedRoots = new Set();
let lastCheckedIndex = -1;

const ROOT_SEGMENTS = [
  { value: "default", label: "默认", title: "默认未确认（MCP 按仅主域安全兜底生效）" },
  { value: "blocked", label: "隐藏", title: "私人隐藏（MCP 不可见/不可改）" },
  { value: "root_only", label: "主域", title: "已确认仅暴露主域（如 apple.com）" },
  { value: "host_only", label: "子域", title: "公开子域（不含路径与参数）" },
  { value: "full_url", label: "全URL", title: "完全公开完整 URL" }
];

const HOST_SEGMENTS = [
  { value: "inherit", label: "继承", title: "继承主域设置" },
  { value: "blocked", label: "隐藏", title: "私人隐藏" },
  { value: "root_only", label: "主域", title: "仅主域" },
  { value: "host_only", label: "子域", title: "公开子域" },
  { value: "full_url", label: "全URL", title: "完全公开 URL" }
];

function sendRuntime(msg) {
  return new Promise((resolve) => {
    if (!isExtensionEnv) {
      lastRuntimeError = "not_extension";
      resolve(null);
      return;
    }
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          lastRuntimeError = chrome.runtime.lastError.message || "runtime_error";
          resolve(null);
        } else {
          lastRuntimeError = "";
          resolve(resp || null);
        }
      });
    } catch (err) {
      lastRuntimeError = err?.message || "runtime_error";
      resolve(null);
    }
  });
}

async function buildOverviewDirectly() {
  const privacy = globalThis.BookmarkMcpPrivacy;
  if (!hasDirectBookmarkApi || !privacy) return null;
  const [tree, stored] = await Promise.all([
    chrome.bookmarks.getTree(),
    chrome.storage.local.get([MCP_PRIVACY_KEY, MCP_DOMAIN_PROFILES_KEY])
  ]);
  const policyRaw = stored?.[MCP_PRIVACY_KEY];
  const policyStore = {
    rootPolicies: policyRaw?.rootPolicies && typeof policyRaw.rootPolicies === "object" ? policyRaw.rootPolicies : {},
    hostPolicies: policyRaw?.hostPolicies && typeof policyRaw.hostPolicies === "object" ? policyRaw.hostPolicies : {}
  };
  const profilesStore =
    stored?.[MCP_DOMAIN_PROFILES_KEY] && typeof stored[MCP_DOMAIN_PROFILES_KEY] === "object"
      ? stored[MCP_DOMAIN_PROFILES_KEY]
      : {};

  const byRoot = new Map();
  let privateCount = 0;

  function walk(node) {
    if (node.url) {
      const info = privacy.extractDomainInfo(node.url);
      if (info.isPrivate) {
        privateCount++;
      } else {
        let entry = byRoot.get(info.rootDomain);
        if (!entry) {
          const explicitRoot = policyStore.rootPolicies[info.rootDomain] || "";
          entry = {
            rootDomain: info.rootDomain,
            count: 0,
            policy: explicitRoot || "default",
            effectivePolicy: explicitRoot || "root_only",
            profile: profilesStore[info.rootDomain] || null,
            hosts: new Map()
          };
          byRoot.set(info.rootDomain, entry);
        }
        entry.count++;
        let hEntry = entry.hosts.get(info.host);
        if (!hEntry) {
          hEntry = {
            host: info.host,
            count: 0,
            override: policyStore.hostPolicies[info.host] || "inherit",
            effective: policyStore.hostPolicies[info.host] || entry.effectivePolicy
          };
          entry.hosts.set(info.host, hEntry);
        }
        hEntry.count++;
      }
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) walk(c);
    }
  }
  for (const r of tree) walk(r);

  const domains = Array.from(byRoot.values())
    .sort((a, b) => b.count - a.count || a.rootDomain.localeCompare(b.rootDomain))
    .map((entry) => ({
      rootDomain: entry.rootDomain,
      count: entry.count,
      policy: entry.policy,
      profile: entry.profile,
      hosts: Array.from(entry.hosts.values()).sort((a, b) => b.count - a.count || a.host.localeCompare(b.host))
    }));

  return { privateCount, domains };
}

async function savePoliciesDirectly(changes) {
  const privacy = globalThis.BookmarkMcpPrivacy;
  if (!hasDirectBookmarkApi || !privacy) return null;
  const stored = await chrome.storage.local.get(MCP_PRIVACY_KEY);
  const raw = stored?.[MCP_PRIVACY_KEY];
  const store = {
    rootPolicies: raw?.rootPolicies && typeof raw.rootPolicies === "object" ? { ...raw.rootPolicies } : {},
    hostPolicies: raw?.hostPolicies && typeof raw.hostPolicies === "object" ? { ...raw.hostPolicies } : {},
    bookmarkPolicies: raw?.bookmarkPolicies && typeof raw.bookmarkPolicies === "object" ? { ...raw.bookmarkPolicies } : {}
  };
  for (const item of changes || []) {
    const key = String(item?.target || "").trim().toLowerCase();
    if (!key) continue;
    if (item.scope === "host") {
      if (!item.level || item.level === "inherit") delete store.hostPolicies[key];
      else store.hostPolicies[key] = privacy.normalizePolicyLevel(item.level);
    } else {
      if (!item.level || item.level === "default") delete store.rootPolicies[key];
      else store.rootPolicies[key] = privacy.normalizePolicyLevel(item.level);
    }
  }
  await chrome.storage.local.set({ [MCP_PRIVACY_KEY]: store });
  return await buildOverviewDirectly();
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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
    if (hasDirectBookmarkApi) {
      txtStatus.textContent = "MCP 后台需重载";
      renderCodes(Number(inputPort?.value) || 18765);
      if (liveBanner) {
        liveBanner.classList.remove("connected");
        liveBanner.innerHTML = "";
        const msgSpan = document.createElement("span");
        msgSpan.textContent = "扩展后台 Service Worker 尚未加载新版 MCP 服务（Edge/Chrome 更新文件后需重载一次扩展）。 ";
        const reloadBtn = document.createElement("button");
        reloadBtn.type = "button";
        reloadBtn.className = "btn btn-primary";
        reloadBtn.style.marginLeft = "8px";
        reloadBtn.textContent = "一键重载扩展";
        reloadBtn.addEventListener("click", () => {
          if (chrome.runtime?.reload) chrome.runtime.reload();
        });
        liveBanner.append(msgSpan, reloadBtn);
      }
    } else {
      txtStatus.textContent = "MCP 仅扩展可用";
    }
    return;
  }
  btnStatus.classList.toggle("connected", Boolean(status.connected));
  if (!status.enabled) {
    txtStatus.textContent = "MCP 已停用";
  } else if (status.connected) {
    txtStatus.textContent = status.allowWrite ? `MCP 读写 :${status.port}` : `MCP 只读 :${status.port}`;
  } else {
    txtStatus.textContent = "MCP 未连接";
  }

  if (toggleEnable) toggleEnable.checked = Boolean(status.enabled);
  if (toggleWrite) toggleWrite.checked = Boolean(status.allowWrite);
  if (inputPort && document.activeElement !== inputPort) inputPort.value = String(status.port || 18765);
  renderCodes(status.port || 18765);

  if (liveBanner) {
    liveBanner.classList.toggle("connected", Boolean(status.connected));
    if (!status.enabled) {
      liveBanner.textContent = "MCP Bridge 已关闭，勾选上方开关即可自动连接本机 MCP Server。";
    } else if (status.connected) {
      const modeText = status.allowWrite
        ? "已开启写权限（允许整理非私人书签目录与标题）"
        : "当前为只读/域名画像模式（仅可读取脱敏域名与补充画像，不能改动收藏夹）";
      liveBanner.textContent = `已连接 ${status.endpoint} · ${modeText}`;
    } else {
      liveBanner.textContent = `等待本机 MCP Server 启动（端口 ${status.port}）。运行下方命令后会自动重连。`;
    }
  }
}

async function refreshStatus() {
  const status = await sendRuntime({ type: "MCP_GET_STATUS" });
  applyStatus(status);
}

async function saveCurrentSettings() {
  const port = Number(inputPort?.value) || 18765;
  const payload = {
    enabled: Boolean(toggleEnable?.checked),
    allowWrite: Boolean(toggleWrite?.checked),
    port
  };
  const status = await sendRuntime({
    type: "MCP_UPDATE_SETTINGS",
    payload
  });
  if (!status && hasDirectBookmarkApi) {
    await chrome.storage.local.set({ [MCP_SETTINGS_KEY]: payload });
  }
  applyStatus(status);
}

/* ==================== 域名隐私授权（分类筛选 + 批量 + 单击分段按钮） ==================== */

function rebuildCategoryOptions(domains) {
  if (!domainCategory) return;
  const prev = domainCategory.value || "all";
  const counts = new Map();
  for (const d of domains) {
    const cat = (d.profile?.category || "").trim() || "未分类";
    counts.set(cat, (counts.get(cat) || 0) + 1);
  }
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  domainCategory.innerHTML = `<option value="all">全部分类 (${domains.length})</option>`;
  for (const [cat, cnt] of sorted) {
    const opt = document.createElement("option");
    opt.value = cat;
    opt.textContent = `${cat} (${cnt})`;
    domainCategory.appendChild(opt);
  }
  domainCategory.value = counts.has(prev) ? prev : "all";
}

function updateBatchBarState() {
  const visibleRoots = currentFilteredDomains.map((d) => d.rootDomain);
  let visibleSelected = 0;
  for (const r of visibleRoots) {
    if (selectedRoots.has(r)) visibleSelected++;
  }
  if (selectAllDomains) {
    selectAllDomains.checked = visibleRoots.length > 0 && visibleSelected === visibleRoots.length;
    selectAllDomains.indeterminate = visibleSelected > 0 && visibleSelected < visibleRoots.length;
  }
  if (batchLabel) {
    if (selectedRoots.size > 0) {
      batchLabel.textContent = `已选 ${selectedRoots.size} 个（Shift 可连选）`;
    } else {
      batchLabel.textContent = `全选当前 ${visibleRoots.length} 个`;
    }
  }
}

async function refreshDomains() {
  if (!domainList) return;
  if (hasDirectBookmarkApi) {
    cachedOverview = await buildOverviewDirectly();
  } else {
    const resp = await sendRuntime({ type: "MCP_GET_PRIVACY_OVERVIEW" });
    cachedOverview = resp && resp.ok && resp.overview ? resp.overview : null;
  }
  if (!cachedOverview) {
    if (privacySummary) privacySummary.textContent = "无法读取域名列表（仅在 Chrome/Edge 扩展环境下可用）。";
    domainList.innerHTML = "";
    return;
  }
  rebuildCategoryOptions(cachedOverview.domains || []);
  renderDomainList();
}

function buildSegmentedControl(segments, activeValue, onSelect) {
  const wrap = document.createElement("div");
  wrap.className = "mcp-seg-group";
  for (const seg of segments) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `mcp-seg-btn seg-${seg.value}${seg.value === activeValue ? " active" : ""}`;
    btn.textContent = seg.label;
    btn.title = seg.title;
    btn.addEventListener("click", () => {
      if (seg.value !== activeValue) onSelect(seg.value);
    });
    wrap.appendChild(btn);
  }
  return wrap;
}

function renderDomainList() {
  if (!cachedOverview || !domainList) return;
  const q = (domainSearch?.value || "").trim().toLowerCase();
  const filter = domainFilter?.value || "all";
  const all = cachedOverview.domains || [];

  const defaultCount = all.filter((d) => d.policy === "default").length;
  const profiledCount = all.filter((d) => Boolean(d.profile)).length;
  const blockedCount = all.filter((d) => d.policy === "blocked").length;
  const fullUrlCount = all.filter((d) => d.policy === "full_url").length;

  if (privacySummary) {
    privacySummary.textContent =
      `共 ${all.length} 个公网主域（待确认 ${defaultCount}，已识别 ${profiledCount}，私人隐藏 ${blockedCount}，完全公开 URL ${fullUrlCount}）· 已自动屏蔽 ${cachedOverview.privateCount || 0} 条内网/本地书签。`;
  }

  const statusMatched = all.filter((d) => {
    if (filter === "default" && d.policy !== "default") return false;
    if (filter === "unprofiled" && d.profile) return false;
    if (filter === "blocked" && d.policy !== "blocked" && !d.hosts.some((h) => h.override === "blocked")) return false;
    if (filter === "root_only" && d.policy !== "root_only") return false;
    if (filter === "host_only" && d.policy !== "host_only" && !d.hosts.some((h) => h.override === "host_only")) return false;
    if (filter === "full_url" && d.policy !== "full_url" && !d.hosts.some((h) => h.override === "full_url")) return false;
    if (q) {
      const hay = [
        d.rootDomain,
        d.profile?.category || "",
        d.profile?.siteType || "",
        d.profile?.summary || "",
        ...(d.hosts || []).map((h) => h.host)
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  rebuildCategoryOptions(statusMatched);
  const activeCat = domainCategory?.value || "all";

  const filtered = statusMatched.filter((d) => {
    const dCat = (d.profile?.category || "").trim() || "未分类";
    if (activeCat !== "all" && dCat !== activeCat) return false;
    return true;
  });

  currentFilteredDomains = filtered;
  updateBatchBarState();

  domainList.innerHTML = "";
  if (filtered.length === 0) {
    domainList.innerHTML = `<div class="mcp-empty">没有匹配的域名。</div>`;
    return;
  }

  filtered.forEach((item, idx) => {
    const card = document.createElement("div");
    card.className = `mcp-domain-card level-${item.policy}${selectedRoots.has(item.rootDomain) ? " is-checked" : ""}`;

    const head = document.createElement("div");
    head.className = "mcp-domain-head";

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.className = "mcp-domain-chk";
    chk.checked = selectedRoots.has(item.rootDomain);
    chk.addEventListener("click", (e) => {
      if (e.shiftKey && lastCheckedIndex >= 0 && lastCheckedIndex < filtered.length) {
        const start = Math.min(lastCheckedIndex, idx);
        const end = Math.max(lastCheckedIndex, idx);
        for (let i = start; i <= end; i++) {
          if (chk.checked) selectedRoots.add(filtered[i].rootDomain);
          else selectedRoots.delete(filtered[i].rootDomain);
        }
        renderDomainList();
      } else {
        if (chk.checked) selectedRoots.add(item.rootDomain);
        else selectedRoots.delete(item.rootDomain);
        card.classList.toggle("is-checked", chk.checked);
        updateBatchBarState();
      }
      lastCheckedIndex = idx;
    });

    const left = document.createElement("div");
    left.className = "mcp-domain-info";

    const titleLine = document.createElement("div");
    titleLine.className = "mcp-domain-title-line";
    const hasSubdomains = item.hosts.length > 1 || (item.hosts.length === 1 && item.hosts[0].host !== item.rootDomain);

    if (hasSubdomains) {
      const expBtn = document.createElement("button");
      expBtn.type = "button";
      expBtn.className = "mcp-expand-btn";
      expBtn.textContent = expandedRoots.has(item.rootDomain) ? "▾" : "▸";
      expBtn.title = "展开/收起子域名单独授权";
      expBtn.addEventListener("click", () => {
        if (expandedRoots.has(item.rootDomain)) expandedRoots.delete(item.rootDomain);
        else expandedRoots.add(item.rootDomain);
        renderDomainList();
      });
      titleLine.appendChild(expBtn);
    }

    const nameEl = document.createElement("strong");
    nameEl.textContent = item.rootDomain;
    titleLine.appendChild(nameEl);

    const countEl = document.createElement("span");
    countEl.className = "mcp-badge";
    countEl.textContent = `${item.count} 条`;
    titleLine.appendChild(countEl);

    if (item.hosts.length > 1) {
      const subBadge = document.createElement("span");
      subBadge.className = "mcp-badge subtle";
      subBadge.textContent = `${item.hosts.length} 个子域`;
      titleLine.appendChild(subBadge);
    }

    left.appendChild(titleLine);

    const metaLine = document.createElement("div");
    metaLine.className = "mcp-domain-meta";
    if (item.profile) {
      const cat = item.profile.category ? `[${item.profile.category}] ` : "";
      const st = item.profile.siteType || "";
      const sum = item.profile.summary ? ` — ${item.profile.summary}` : "";
      metaLine.textContent = `${cat}${st}${sum}`.trim() || "已识别";
    } else {
      metaLine.textContent = "待 Agent 查询公网补充网站类型";
      metaLine.classList.add("unprofiled");
    }
    left.appendChild(metaLine);

    const segCtrl = buildSegmentedControl(ROOT_SEGMENTS, item.policy, async (nextLevel) => {
      const change = [{ scope: "root", target: item.rootDomain, level: nextLevel }];
      const direct = hasDirectBookmarkApi ? await savePoliciesDirectly(change) : null;
      if (direct) {
        cachedOverview = direct;
        renderDomainList();
        return;
      }
      const resp = await sendRuntime({
        type: "MCP_SET_DOMAIN_POLICY",
        payload: change[0]
      });
      if (resp?.ok) {
        cachedOverview = resp.overview;
        renderDomainList();
      }
    });

    head.appendChild(chk);
    head.appendChild(left);
    head.appendChild(segCtrl);
    card.appendChild(head);

    if (hasSubdomains && expandedRoots.has(item.rootDomain)) {
      const hostsWrap = document.createElement("div");
      hostsWrap.className = "mcp-subdomains";
      for (const h of item.hosts) {
        const hRow = document.createElement("div");
        hRow.className = "mcp-subdomain-row";
        const hName = document.createElement("span");
        hName.className = "mcp-subdomain-name";
        hName.innerHTML = `<code>${escapeHtml(h.host)}</code> <small>(${h.count} 条)</small>`;
        const hSeg = buildSegmentedControl(HOST_SEGMENTS, h.override, async (nextLevel) => {
          const change = [{ scope: "host", target: h.host, level: nextLevel }];
          const direct = hasDirectBookmarkApi ? await savePoliciesDirectly(change) : null;
          if (direct) {
            cachedOverview = direct;
            renderDomainList();
            return;
          }
          const resp = await sendRuntime({
            type: "MCP_SET_DOMAIN_POLICY",
            payload: change[0]
          });
          if (resp?.ok) {
            cachedOverview = resp.overview;
            renderDomainList();
          }
        });
        hRow.appendChild(hName);
        hRow.appendChild(hSeg);
        hostsWrap.appendChild(hRow);
      }
      card.appendChild(hostsWrap);
    }

    domainList.appendChild(card);
  });
}

async function applyBatchLevel(level) {
  const targets =
    selectedRoots.size > 0
      ? Array.from(selectedRoots)
      : currentFilteredDomains.map((d) => d.rootDomain);
  if (targets.length === 0) return;

  const levelNames = {
    default: "默认（待确认）",
    blocked: "私人隐藏",
    root_only: "仅主域（已确认）",
    host_only: "公开子域",
    full_url: "完全公开 URL"
  };

  if (selectedRoots.size === 0 && targets.length > 10) {
    if (!confirm(`当前未勾选单个域名，确定将当前筛选出的全部 ${targets.length} 个域名批量设为「${levelNames[level]}」吗？`)) {
      return;
    }
  }

  const changes = targets.map((rootDomain) => ({
    scope: "root",
    target: rootDomain,
    level
  }));
  const direct = hasDirectBookmarkApi ? await savePoliciesDirectly(changes) : null;
  if (direct) {
    cachedOverview = direct;
    selectedRoots.clear();
    lastCheckedIndex = -1;
    renderDomainList();
    return;
  }
  const resp = await sendRuntime({
    type: "MCP_SET_DOMAIN_POLICIES_BATCH",
    payload: { changes }
  });
  if (resp?.ok) {
    cachedOverview = resp.overview;
    selectedRoots.clear();
    lastCheckedIndex = -1;
    renderDomainList();
  }
}

/* ==================== 快照列表 ==================== */

async function refreshSnapshots() {
  if (!snapsList) return;
  const resp = await sendRuntime({ type: "MCP_LIST_SNAPSHOTS" });
  let snapshots = resp?.snapshots || null;
  if (!snapshots && hasDirectBookmarkApi) {
    const stored = await chrome.storage.local.get(MCP_SNAPSHOTS_KEY);
    const list = Array.isArray(stored?.[MCP_SNAPSHOTS_KEY]) ? stored[MCP_SNAPSHOTS_KEY] : [];
    snapshots = list.map((s) => ({
      snapshotId: s.id,
      createdAt: s.createdAt,
      label: s.label,
      bookmarkCount: s.bookmarkCount,
      folderCount: s.folderCount
    }));
  }
  snapshots = snapshots || [];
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

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = "已复制";
    setTimeout(() => (btn.textContent = old), 1200);
  } catch (_) {}
}

/* ==================== Tab 切换与事件绑定 ==================== */

document.querySelectorAll("[data-mcp-tab]").forEach((tabBtn) => {
  tabBtn.addEventListener("click", () => {
    const target = tabBtn.getAttribute("data-mcp-tab");
    document.querySelectorAll("[data-mcp-tab]").forEach((b) => b.classList.toggle("active", b === tabBtn));
    document.querySelectorAll("[data-mcp-panel]").forEach((p) => {
      p.classList.toggle("active", p.getAttribute("data-mcp-panel") === target);
    });
    if (target === "privacy") refreshDomains();
    if (target === "snapshots") refreshSnapshots();
  });
});

document.querySelectorAll("[data-mcp-batch]").forEach((btn) => {
  btn.addEventListener("click", () => {
    applyBatchLevel(btn.getAttribute("data-mcp-batch"));
  });
});

if (selectAllDomains) {
  selectAllDomains.addEventListener("change", () => {
    for (const d of currentFilteredDomains) {
      if (selectAllDomains.checked) selectedRoots.add(d.rootDomain);
      else selectedRoots.delete(d.rootDomain);
    }
    renderDomainList();
  });
}

if (btnStatus && dialog) {
  btnStatus.addEventListener("click", async () => {
    await refreshStatus();
    await refreshDomains();
    dialog.showModal();
  });
}

if (btnClose && dialog) {
  btnClose.addEventListener("click", () => dialog.close());
}

if (btnSave) btnSave.addEventListener("click", saveCurrentSettings);
if (toggleEnable) toggleEnable.addEventListener("change", saveCurrentSettings);
if (toggleWrite) toggleWrite.addEventListener("change", saveCurrentSettings);

if (domainSearch) domainSearch.addEventListener("input", renderDomainList);
if (domainCategory) domainCategory.addEventListener("change", () => { lastCheckedIndex = -1; renderDomainList(); });
if (domainFilter) domainFilter.addEventListener("change", () => { lastCheckedIndex = -1; renderDomainList(); });
if (btnRefreshDomains) btnRefreshDomains.addEventListener("click", refreshDomains);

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
