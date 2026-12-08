/**
 * 书签栏管家 Pro - MCP Local Bridge (Manifest V3 Service Worker)
 * 通过本机 127.0.0.1 长轮询连接本地 MCP Server，严格按四级域名隐私策略脱敏并执行书签工具。
 */

const MCP_DEFAULT_PORT = 18765;
const MCP_SETTINGS_KEY = "bm_mcp_bridge_settings_v1";
const MCP_PRIVACY_KEY = "bm_mcp_privacy_policies_v1";
const MCP_DOMAIN_PROFILES_KEY = "bm_mcp_domain_profiles_v1";
const MCP_SNAPSHOTS_KEY = "bm_mcp_snapshots_v1";
const BOOKMARK_META_STORAGE_KEY = "bm_pro_bookmark_meta_v1";
const MCP_MAX_SNAPSHOTS = 20;
const MCP_ALARM_NAME = "bm-mcp-keepalive";

const mcpState = {
  enabled: true,
  allowWrite: false,
  port: MCP_DEFAULT_PORT,
  connected: false,
  lastConnectedAt: 0,
  lastError: "",
  polling: false,
  abortController: null
};

function getPrivacyEngine() {
  return globalThis.BookmarkMcpPrivacy;
}

async function loadMcpSettings() {
  try {
    const res = await chrome.storage.local.get(MCP_SETTINGS_KEY);
    const saved = res[MCP_SETTINGS_KEY];
    if (saved && typeof saved === "object") {
      if (typeof saved.enabled === "boolean") mcpState.enabled = saved.enabled;
      if (typeof saved.allowWrite === "boolean") mcpState.allowWrite = saved.allowWrite;
      if (Number.isInteger(saved.port) && saved.port > 1024 && saved.port < 65535) {
        mcpState.port = saved.port;
      }
    }
  } catch (_) {}
}

async function saveMcpSettings(partial) {
  if (typeof partial.enabled === "boolean") mcpState.enabled = partial.enabled;
  if (typeof partial.allowWrite === "boolean") mcpState.allowWrite = partial.allowWrite;
  if (Number.isInteger(partial.port) && partial.port > 1024 && partial.port < 65535) {
    mcpState.port = partial.port;
  }
  await chrome.storage.local.set({
    [MCP_SETTINGS_KEY]: {
      enabled: mcpState.enabled,
      allowWrite: mcpState.allowWrite,
      port: mcpState.port
    }
  });
  if (mcpState.enabled) {
    ensureMcpPolling();
  } else {
    stopMcpPolling();
  }
  return getMcpPublicStatus();
}

function getMcpPublicStatus() {
  return {
    enabled: mcpState.enabled,
    allowWrite: mcpState.allowWrite,
    port: mcpState.port,
    connected: mcpState.connected,
    lastConnectedAt: mcpState.lastConnectedAt,
    lastError: mcpState.lastError,
    endpoint: `http://127.0.0.1:${mcpState.port}/mcp`
  };
}

async function loadPrivacyStore() {
  try {
    const res = await chrome.storage.local.get(MCP_PRIVACY_KEY);
    const saved = res[MCP_PRIVACY_KEY];
    if (saved && typeof saved === "object") {
      return {
        rootPolicies: saved.rootPolicies && typeof saved.rootPolicies === "object" ? saved.rootPolicies : {},
        hostPolicies: saved.hostPolicies && typeof saved.hostPolicies === "object" ? saved.hostPolicies : {},
        bookmarkPolicies: saved.bookmarkPolicies && typeof saved.bookmarkPolicies === "object" ? saved.bookmarkPolicies : {}
      };
    }
  } catch (_) {}
  return { rootPolicies: {}, hostPolicies: {}, bookmarkPolicies: {} };
}

async function savePrivacyPolicy(scope, target, level) {
  return await savePrivacyPoliciesBatch([{ scope, target, level }]);
}

async function savePrivacyPoliciesBatch(changes) {
  const privacy = getPrivacyEngine();
  const list = Array.isArray(changes) ? changes : [];
  if (list.length === 0) return await loadPrivacyStore();
  const store = await loadPrivacyStore();
  for (const item of list) {
    if (!item) continue;
    const key = String(item.target || "").trim().toLowerCase();
    if (!key) continue;
    if (item.scope === "host") {
      if (!item.level || item.level === "inherit") {
        delete store.hostPolicies[key];
      } else {
        store.hostPolicies[key] = privacy.normalizePolicyLevel(item.level);
      }
    } else {
      if (!item.level || item.level === "default") {
        delete store.rootPolicies[key];
      } else {
        store.rootPolicies[key] = privacy.normalizePolicyLevel(item.level);
      }
    }
  }
  await chrome.storage.local.set({ [MCP_PRIVACY_KEY]: store });
  return store;
}

async function loadDomainProfiles() {
  try {
    const res = await chrome.storage.local.get(MCP_DOMAIN_PROFILES_KEY);
    const saved = res[MCP_DOMAIN_PROFILES_KEY];
    return saved && typeof saved === "object" ? saved : {};
  } catch (_) {
    return {};
  }
}

async function buildPrivacyOverviewForUi() {
  const privacy = getPrivacyEngine();
  const [tree, policyStore, profilesStore] = await Promise.all([
    chrome.bookmarks.getTree(),
    loadPrivacyStore(),
    loadDomainProfiles()
  ]);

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

function stopMcpPolling() {
  mcpState.polling = false;
  mcpState.connected = false;
  if (mcpState.abortController) {
    try { mcpState.abortController.abort(); } catch (_) {}
    mcpState.abortController = null;
  }
}

function ensureMcpPolling() {
  if (!mcpState.enabled || mcpState.polling) return;
  mcpState.polling = true;
  runMcpPollLoop();
}

async function runMcpPollLoop() {
  while (mcpState.enabled && mcpState.polling) {
    const baseUrl = `http://127.0.0.1:${mcpState.port}`;
    try {
      mcpState.abortController = new AbortController();
      const resp = await fetch(`${baseUrl}/bridge/poll`, {
        method: "GET",
        headers: { "X-MCP-Bridge": "bookmark-manager" },
        signal: mcpState.abortController.signal
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      mcpState.connected = true;
      mcpState.lastConnectedAt = Date.now();
      mcpState.lastError = "";

      if (resp.status === 204) {
        continue;
      }

      const task = await resp.json();
      if (!task || !task.id || !task.tool) {
        continue;
      }

      let payload;
      try {
        const result = await dispatchMcpTool(task.tool, task.args || {});
        payload = { id: task.id, ok: true, result };
      } catch (err) {
        payload = { id: task.id, ok: false, error: err?.message || String(err) };
      }

      await fetch(`${baseUrl}/bridge/result`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-MCP-Bridge": "bookmark-manager"
        },
        body: JSON.stringify(payload)
      });
    } catch (err) {
      if (!mcpState.enabled || !mcpState.polling) break;
      mcpState.connected = false;
      mcpState.lastError = err?.name === "AbortError" ? "" : "MCP 服务未启动";
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  mcpState.polling = false;
}

/* ==================== 书签树辅助与隐私校验 ==================== */

async function getBookmarksBarNodeId() {
  const tree = await chrome.bookmarks.getTree();
  const rootChildren = tree[0]?.children || [];
  const bar =
    rootChildren.find((n) => n.folderType === "bookmarks-bar") ||
    rootChildren.find((n) => n.id === "1") ||
    rootChildren[0];
  return bar ? bar.id : "1";
}

function buildNodeMaps(treeRoots) {
  const byId = new Map();
  const pathById = new Map();

  function walk(node, parentPath) {
    const title = node.title || (node.id === "0" ? "root" : "");
    const curPath = node.id === "0" ? "" : parentPath ? `${parentPath}/${title}` : title;
    byId.set(node.id, node);
    pathById.set(node.id, curPath);
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child, curPath);
      }
    }
  }

  for (const root of treeRoots) {
    walk(root, "");
  }
  return { byId, pathById };
}

function assertWriteAllowed() {
  if (!mcpState.allowWrite) {
    throw new Error(
      "当前处于隐私只读/域名画像模式，未开启书签修改权限。请在扩展管理页的「MCP 状态 → 连接与权限」中勾选“允许 MCP 调整目录与标题”后再执行。"
    );
  }
}

function assertNodeNotBlocked(node, policyStore) {
  const privacy = getPrivacyEngine();
  if (node && node.url) {
    const resolved = privacy.resolveBookmarkPolicy(node.url, policyStore, node.id);
    if (resolved.level === "blocked") {
      throw new Error(`节点 '${node.id}' 属于私人隐藏书签/域名或内网地址，MCP 无权查看或操作。`);
    }
  }
}

function serializeTreeNodeWithPrivacy(node, options, policyStore, profilesStore, stats, depth = 0) {
  const privacy = getPrivacyEngine();
  if (node.url) {
    const sanitized = privacy.sanitizeBookmarkNode(node, policyStore, profilesStore);
    if (!sanitized) {
      stats.hiddenPrivateCount++;
      return null;
    }
    stats.visibleBookmarks++;
    if (!options.compact && node.parentId != null) {
      sanitized.parentId = node.parentId;
    }
    return sanitized;
  }

  if (node.id !== "0") stats.folders++;
  const folderItem = {
    id: node.id,
    title: node.title || "",
    type: "folder"
  };
  if (!options.compact && node.parentId != null) {
    folderItem.parentId = node.parentId;
  }
  if (Array.isArray(node.children)) {
    if (options.maxDepth != null && depth >= options.maxDepth) {
      let visibleCount = 0;
      for (const c of node.children) {
        if (!c.url) {
          visibleCount++;
        } else if (privacy.resolveBookmarkPolicy(c.url, policyStore, c.id).level !== "blocked") {
          visibleCount++;
        } else {
          stats.hiddenPrivateCount++;
        }
      }
      folderItem.childCount = visibleCount;
    } else {
      const children = [];
      for (const c of node.children) {
        if (options.onlyFolders && c.url) continue;
        const ser = serializeTreeNodeWithPrivacy(c, options, policyStore, profilesStore, stats, depth + 1);
        if (ser) children.push(ser);
      }
      folderItem.children = children;
    }
  }
  return folderItem;
}

function countTreeStats(treeRoots) {
  let bookmarks = 0;
  let folders = 0;
  function walk(node) {
    if (node.url) bookmarks++;
    else if (node.id !== "0") folders++;
    if (Array.isArray(node.children)) {
      for (const c of node.children) walk(c);
    }
  }
  for (const r of treeRoots) walk(r);
  return { bookmarks, folders };
}

/* ==================== 域名画像聚合与回写 ==================== */

async function listDomainsForMcp(args) {
  const privacy = getPrivacyEngine();
  const [tree, policyStore, profilesStore] = await Promise.all([
    chrome.bookmarks.getTree(),
    loadPrivacyStore(),
    loadDomainProfiles()
  ]);

  const includeSampleTitles = args.includeSampleTitles !== false;
  const maxSamples = Math.min(Math.max(Number(args.maxSamples) || 3, 1), 10);
  const onlyUnprofiled = Boolean(args.onlyUnprofiled);
  const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 500);

  const byRoot = new Map();
  let hiddenCount = 0;

  function walk(node) {
    if (node.url) {
      const resolved = privacy.resolveBookmarkPolicy(node.url, policyStore, node.id);
      if (resolved.level === "blocked") {
        hiddenCount++;
        return;
      }
      const rootDomain = resolved.info.rootDomain;
      let entry = byRoot.get(rootDomain);
      if (!entry) {
        entry = {
          domain: rootDomain,
          count: 0,
          visibility: policyStore.rootPolicies[rootDomain] || "root_only",
          sampleTitles: [],
          profile: profilesStore[rootDomain] || null
        };
        byRoot.set(rootDomain, entry);
      }
      entry.count++;
      if (includeSampleTitles && entry.sampleTitles.length < maxSamples) {
        const t = String(node.title || "").trim();
        if (t && !entry.sampleTitles.includes(t)) {
          entry.sampleTitles.push(t);
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) walk(c);
    }
  }
  for (const r of tree) walk(r);

  let items = Array.from(byRoot.values()).sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
  if (onlyUnprofiled) {
    items = items.filter((d) => !d.profile);
  }
  const totalPublicDomains = items.length;
  items = items.slice(0, limit).map((d) => {
    const row = {
      domain: d.domain,
      count: d.count,
      visibility: d.visibility,
      profiled: Boolean(d.profile)
    };
    if (includeSampleTitles) row.sampleTitles = d.sampleTitles;
    if (d.profile) {
      row.profile = {
        category: d.profile.category || "",
        siteType: d.profile.siteType || "",
        summary: d.profile.summary || "",
        tags: Array.isArray(d.profile.tags) ? d.profile.tags : []
      };
    }
    return row;
  });

  return {
    totalPublicDomains,
    returnedCount: items.length,
    hiddenPrivateBookmarks: hiddenCount,
    domains: items
  };
}

async function saveDomainProfilesForMcp(args) {
  const privacy = getPrivacyEngine();
  const entries = Array.isArray(args.profiles) ? args.profiles : [];
  if (entries.length === 0) {
    throw new Error("profiles 不能为空数组");
  }
  const syncToBookmarkMeta = args.syncToBookmarkMeta !== false;
  const [policyStore, profilesStore, tree] = await Promise.all([
    loadPrivacyStore(),
    loadDomainProfiles(),
    syncToBookmarkMeta ? chrome.bookmarks.getTree() : Promise.resolve([])
  ]);

  const savedDomains = [];
  const skippedDomains = [];

  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const domain = String(raw.domain || "").trim().toLowerCase();
    if (!domain || !domain.includes(".")) continue;
    if (policyStore.rootPolicies[domain] === "blocked") {
      skippedDomains.push({ domain, reason: "blocked" });
      continue;
    }

    const tags = Array.isArray(raw.tags)
      ? raw.tags.map((t) => String(t || "").trim().replace(/^#+/, "")).filter(Boolean).slice(0, 12)
      : [];
    const category = String(raw.category || "").trim().slice(0, 60);
    const siteType = String(raw.siteType || "").trim().slice(0, 60);
    const summary = String(raw.summary || "").trim().slice(0, 300);

    profilesStore[domain] = {
      domain,
      category,
      siteType,
      summary,
      tags,
      updatedAt: Date.now()
    };
    savedDomains.push(domain);
  }

  await chrome.storage.local.set({ [MCP_DOMAIN_PROFILES_KEY]: profilesStore });

  let syncedBookmarks = 0;
  if (syncToBookmarkMeta && savedDomains.length > 0) {
    const savedSet = new Set(savedDomains);
    const metaRes = await chrome.storage.local.get(BOOKMARK_META_STORAGE_KEY);
    const metaStore =
      metaRes[BOOKMARK_META_STORAGE_KEY] && typeof metaRes[BOOKMARK_META_STORAGE_KEY] === "object"
        ? metaRes[BOOKMARK_META_STORAGE_KEY]
        : { byId: {} };
    if (!metaStore.byId || typeof metaStore.byId !== "object") metaStore.byId = {};

    function walkSync(node) {
      if (node.url) {
        const resolved = privacy.resolveBookmarkPolicy(node.url, policyStore);
        if (resolved.level !== "blocked" && savedSet.has(resolved.info.rootDomain)) {
          const prof = profilesStore[resolved.info.rootDomain];
          const cur = metaStore.byId[node.id] || { tags: [], note: "" };
          const tagSet = new Set(Array.isArray(cur.tags) ? cur.tags : []);
          if (prof.category) tagSet.add(prof.category);
          for (const t of prof.tags) tagSet.add(t);
          const mergedTags = Array.from(tagSet).slice(0, 24);
          const nextNote = cur.note && cur.note.trim() ? cur.note : prof.summary || prof.siteType || "";
          metaStore.byId[node.id] = {
            tags: mergedTags,
            note: nextNote,
            url: node.url,
            updatedAt: Date.now()
          };
          syncedBookmarks++;
        }
      }
      if (Array.isArray(node.children)) {
        for (const c of node.children) walkSync(c);
      }
    }
    for (const r of tree) walkSync(r);
    await chrome.storage.local.set({ [BOOKMARK_META_STORAGE_KEY]: metaStore });
  }

  return {
    savedCount: savedDomains.length,
    savedDomains,
    skippedDomains,
    syncedBookmarks
  };
}

/* ==================== 快照与回滚 ==================== */

async function createBookmarkSnapshot(label = "") {
  const tree = await chrome.bookmarks.getTree();
  const stats = countTreeStats(tree);
  const snapshot = {
    id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: new Date().toISOString(),
    label: label || "MCP 自动快照",
    bookmarkCount: stats.bookmarks,
    folderCount: stats.folders,
    tree
  };

  const stored = await chrome.storage.local.get(MCP_SNAPSHOTS_KEY);
  const list = Array.isArray(stored[MCP_SNAPSHOTS_KEY]) ? stored[MCP_SNAPSHOTS_KEY] : [];
  list.unshift(snapshot);
  if (list.length > MCP_MAX_SNAPSHOTS) {
    list.length = MCP_MAX_SNAPSHOTS;
  }
  await chrome.storage.local.set({ [MCP_SNAPSHOTS_KEY]: list });

  return {
    snapshotId: snapshot.id,
    createdAt: snapshot.createdAt,
    label: snapshot.label,
    bookmarkCount: snapshot.bookmarkCount,
    folderCount: snapshot.folderCount
  };
}

async function listBookmarkSnapshots() {
  const stored = await chrome.storage.local.get(MCP_SNAPSHOTS_KEY);
  const list = Array.isArray(stored[MCP_SNAPSHOTS_KEY]) ? stored[MCP_SNAPSHOTS_KEY] : [];
  return list.map((s) => ({
    snapshotId: s.id,
    createdAt: s.createdAt,
    label: s.label,
    bookmarkCount: s.bookmarkCount,
    folderCount: s.folderCount
  }));
}

async function restoreBookmarkSnapshot(snapshotId, dryRun = false, fromUi = false) {
  if (!fromUi && !dryRun) {
    assertWriteAllowed();
  }
  const stored = await chrome.storage.local.get(MCP_SNAPSHOTS_KEY);
  const list = Array.isArray(stored[MCP_SNAPSHOTS_KEY]) ? stored[MCP_SNAPSHOTS_KEY] : [];
  const snap = snapshotId ? list.find((s) => s.id === snapshotId) : list[0];
  if (!snap) {
    throw new Error(snapshotId ? `未找到快照: ${snapshotId}` : "当前没有任何可恢复的快照");
  }

  const currentTree = await chrome.bookmarks.getTree();
  const currentMaps = buildNodeMaps(currentTree);
  const snapMaps = buildNodeMaps(snap.tree);

  const planned = [];
  for (const [id, orig] of snapMaps.byId.entries()) {
    if (id === "0" || orig.parentId === "0") continue;
    const cur = currentMaps.byId.get(id);
    if (!cur) continue;
    const titleChanged = (cur.title || "") !== (orig.title || "");
    const parentChanged = cur.parentId !== orig.parentId;
    if (titleChanged || parentChanged) {
      planned.push({
        id,
        type: orig.url ? "bookmark" : "folder",
        titleBefore: cur.title || "",
        titleAfter: orig.title || "",
        fromParentId: cur.parentId,
        toParentId: orig.parentId
      });
    }
  }

  if (dryRun) {
    return {
      dryRun: true,
      snapshotId: snap.id,
      snapshotLabel: snap.label,
      changesCount: planned.length,
      preview: planned.slice(0, 100)
    };
  }

  const idRemap = new Map();
  async function ensureFolderTree(node) {
    if (node.id !== "0" && node.parentId !== "0" && !node.url) {
      const targetParent = idRemap.get(node.parentId) || node.parentId;
      const existing = currentMaps.byId.get(node.id);
      if (existing && !existing.url) {
        if ((existing.title || "") !== (node.title || "")) {
          await chrome.bookmarks.update(node.id, { title: node.title || "" });
        }
        if (existing.parentId !== targetParent) {
          await chrome.bookmarks.move(node.id, { parentId: targetParent });
        }
      } else {
        const created = await chrome.bookmarks.create({
          parentId: targetParent,
          title: node.title || ""
        });
        idRemap.set(node.id, created.id);
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (!child.url) await ensureFolderTree(child);
      }
    }
  }
  for (const root of snap.tree) {
    await ensureFolderTree(root);
  }

  let restoredCount = 0;
  const errors = [];
  for (const [id, orig] of snapMaps.byId.entries()) {
    if (!orig.url) continue;
    const targetParent = idRemap.get(orig.parentId) || orig.parentId;
    const cur = currentMaps.byId.get(id);
    if (!cur) continue;
    try {
      if ((cur.title || "") !== (orig.title || "")) {
        await chrome.bookmarks.update(id, { title: orig.title || "" });
        restoredCount++;
      }
      if (cur.parentId !== targetParent) {
        await chrome.bookmarks.move(id, { parentId: targetParent });
        restoredCount++;
      }
    } catch (err) {
      errors.push({ id, error: err?.message || String(err) });
    }
  }

  return {
    dryRun: false,
    snapshotId: snap.id,
    restoredOperations: restoredCount,
    recreatedFolders: idRemap.size,
    errors
  };
}

/* ==================== MCP Tool 分发 ==================== */

async function dispatchMcpTool(tool, args) {
  switch (tool) {
    case "list_domains": {
      return await listDomainsForMcp(args);
    }

    case "save_domain_profiles": {
      return await saveDomainProfilesForMcp(args);
    }

    case "get_bookmark_tree": {
      const folderId = args.folderId ? String(args.folderId) : null;
      const [roots, policyStore, profilesStore, bookmarksBarId] = await Promise.all([
        folderId ? chrome.bookmarks.getSubTree(folderId) : chrome.bookmarks.getTree(),
        loadPrivacyStore(),
        loadDomainProfiles(),
        getBookmarksBarNodeId()
      ]);
      const options = {
        maxDepth: Number.isInteger(args.maxDepth) ? args.maxDepth : null,
        onlyFolders: Boolean(args.onlyFolders),
        compact: args.compact !== false
      };
      const stats = { visibleBookmarks: 0, folders: 0, hiddenPrivateCount: 0 };
      const serialized = roots
        .map((r) => serializeTreeNodeWithPrivacy(r, options, policyStore, profilesStore, stats, 0))
        .filter(Boolean);
      return {
        bookmarksBarId,
        allowWrite: mcpState.allowWrite,
        stats,
        tree: serialized
      };
    }

    case "search_bookmarks": {
      const privacy = getPrivacyEngine();
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const folderId = args.folderId ? String(args.folderId) : null;
      const onlyFolders = Boolean(args.onlyFolders);
      const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 500);
      const [roots, policyStore, profilesStore] = await Promise.all([
        folderId ? chrome.bookmarks.getSubTree(folderId) : chrome.bookmarks.getTree(),
        loadPrivacyStore(),
        loadDomainProfiles()
      ]);
      const { byId, pathById } = buildNodeMaps(roots);
      const matches = [];
      for (const [id, node] of byId.entries()) {
        if (id === "0") continue;
        const isFolder = !node.url;
        if (onlyFolders && !isFolder) continue;

        if (isFolder) {
          if (query && !(node.title || "").toLowerCase().includes(query)) continue;
          matches.push({
            id: node.id,
            type: "folder",
            title: node.title || "",
            parentId: node.parentId,
            path: pathById.get(id) || ""
          });
        } else {
          const sanitized = privacy.sanitizeBookmarkNode(node, policyStore, profilesStore);
          if (!sanitized) continue; // blocked 节点彻底不可搜
          if (query) {
            // 只在允许暴露的字段上搜索，杜绝通过查询反推私有 URL/token
            const searchable = [sanitized.title, sanitized.domain, sanitized.host || "", sanitized.url || ""]
              .join(" ")
              .toLowerCase();
            if (!searchable.includes(query)) continue;
          }
          matches.push({
            ...sanitized,
            parentId: node.parentId,
            path: pathById.get(id) || ""
          });
        }

        if (matches.length >= limit) break;
      }
      return { count: matches.length, items: matches };
    }

    case "create_folder": {
      assertWriteAllowed();
      const title = String(args.title || "").trim();
      if (!title) throw new Error("文件夹标题 title 不能为空");
      const parentId = args.parentId ? String(args.parentId) : await getBookmarksBarNodeId();
      const createSpec = { parentId, title };
      if (Number.isInteger(args.index) && args.index >= 0) createSpec.index = args.index;
      const created = await chrome.bookmarks.create(createSpec);
      return { id: created.id, title: created.title, parentId: created.parentId };
    }

    case "rename_bookmark": {
      assertWriteAllowed();
      const id = String(args.id || "");
      const title = String(args.title || "").trim();
      if (!id || !title) throw new Error("必须提供 id 和非空 title");
      const [nodes, policyStore] = await Promise.all([chrome.bookmarks.get(id), loadPrivacyStore()]);
      const existing = nodes[0];
      if (!existing) throw new Error(`未找到节点: ${id}`);
      assertNodeNotBlocked(existing, policyStore);
      const snap = await createBookmarkSnapshot(`重命名: ${existing.title} -> ${title}`);
      const updated = await chrome.bookmarks.update(id, { title });
      return {
        snapshotId: snap.snapshotId,
        id: updated.id,
        beforeTitle: existing.title,
        afterTitle: updated.title
      };
    }

    case "move_bookmark": {
      assertWriteAllowed();
      const id = String(args.id || "");
      const parentId = String(args.parentId || "");
      if (!id || !parentId) throw new Error("必须提供 id 和目标 parentId");
      const [nodes, policyStore] = await Promise.all([chrome.bookmarks.get(id), loadPrivacyStore()]);
      const existing = nodes[0];
      if (!existing) throw new Error(`未找到节点: ${id}`);
      assertNodeNotBlocked(existing, policyStore);
      const snap = await createBookmarkSnapshot(`移动: ${existing.title}`);
      const dest = { parentId };
      if (Number.isInteger(args.index) && args.index >= 0) dest.index = args.index;
      const moved = await chrome.bookmarks.move(id, dest);
      return {
        snapshotId: snap.snapshotId,
        id: moved.id,
        title: moved.title,
        fromParentId: existing.parentId,
        toParentId: moved.parentId
      };
    }

    case "apply_reorg_plan": {
      return await applyReorgPlan(args);
    }

    case "create_snapshot": {
      return await createBookmarkSnapshot(typeof args.label === "string" ? args.label : "手动快照");
    }

    case "list_snapshots": {
      return { snapshots: await listBookmarkSnapshots() };
    }

    case "restore_snapshot": {
      return await restoreBookmarkSnapshot(
        args.snapshotId ? String(args.snapshotId) : "",
        Boolean(args.dryRun),
        false
      );
    }

    default:
      throw new Error(`未知工具: ${tool}`);
  }
}

async function applyReorgPlan(args) {
  const dryRun = args.dryRun !== false;
  if (!dryRun) {
    assertWriteAllowed();
  }
  const privacy = getPrivacyEngine();
  const createFolders = Array.isArray(args.createFolders) ? args.createFolders : [];
  const updates = Array.isArray(args.updates) ? args.updates : [];
  const [defaultBarId, tree, policyStore] = await Promise.all([
    getBookmarksBarNodeId(),
    chrome.bookmarks.getTree(),
    loadPrivacyStore()
  ]);
  const { byId, pathById } = buildNodeMaps(tree);

  const tempFolders = new Map();
  const plannedFolders = [];
  const validationErrors = [];

  for (let i = 0; i < createFolders.length; i++) {
    const f = createFolders[i] || {};
    const title = String(f.title || "").trim();
    if (!title) {
      validationErrors.push(`createFolders[${i}]: 缺少 title`);
      continue;
    }
    const tempId = f.tempId ? String(f.tempId) : `temp_folder_${i}`;
    const parentTempId = f.parentTempId ? String(f.parentTempId) : "";
    const parentId = f.parentId ? String(f.parentId) : defaultBarId;
    if (parentTempId) {
      if (!tempFolders.has(parentTempId)) {
        validationErrors.push(`createFolders[${i}]: parentTempId '${parentTempId}' 必须在前面先定义`);
        continue;
      }
    } else if (!byId.has(parentId)) {
      validationErrors.push(`createFolders[${i}]: parentId '${parentId}' 不存在`);
      continue;
    }
    const parentPath = parentTempId ? tempFolders.get(parentTempId).path : pathById.get(parentId) || "";
    const entry = {
      tempId,
      title,
      parentId: parentTempId ? null : parentId,
      parentTempId: parentTempId || null,
      path: parentPath ? `${parentPath}/${title}` : title
    };
    tempFolders.set(tempId, entry);
    plannedFolders.push(entry);
  }

  const plannedUpdates = [];
  for (let i = 0; i < updates.length; i++) {
    const u = updates[i] || {};
    const id = String(u.id || "");
    const existing = byId.get(id);
    if (!existing) {
      validationErrors.push(`updates[${i}]: 节点 id '${id}' 不存在`);
      continue;
    }
    if (id === "0" || existing.parentId === "0") {
      validationErrors.push(`updates[${i}]: 不允许修改系统根节点 '${id}'`);
      continue;
    }
    if (existing.url && privacy.resolveBookmarkPolicy(existing.url, policyStore, existing.id).level === "blocked") {
      validationErrors.push(`updates[${i}]: 节点 '${id}' 属于私人隐藏域名，MCP 禁止操作`);
      continue;
    }

    const nextTitle = typeof u.title === "string" && u.title.trim() ? u.title.trim() : null;
    const targetTempId = u.parentTempId ? String(u.parentTempId) : null;
    const targetParentId = u.parentId ? String(u.parentId) : null;

    if (targetTempId && !tempFolders.has(targetTempId)) {
      validationErrors.push(`updates[${i}]: parentTempId '${targetTempId}' 未在 createFolders 中定义`);
      continue;
    }
    if (targetParentId && !byId.has(targetParentId)) {
      validationErrors.push(`updates[${i}]: parentId '${targetParentId}' 不存在`);
      continue;
    }

    const fromPath = pathById.get(existing.parentId) || "";
    const toPath = targetTempId
      ? tempFolders.get(targetTempId).path
      : targetParentId
        ? pathById.get(targetParentId) || ""
        : fromPath;

    plannedUpdates.push({
      id,
      type: existing.url ? "bookmark" : "folder",
      beforeTitle: existing.title || "",
      afterTitle: nextTitle || existing.title || "",
      fromParentPath: fromPath,
      toParentPath: toPath,
      nextTitle,
      targetParentId,
      targetTempId,
      index: Number.isInteger(u.index) && u.index >= 0 ? u.index : null
    });
  }

  if (dryRun) {
    return {
      dryRun: true,
      allowWrite: mcpState.allowWrite,
      valid: validationErrors.length === 0,
      validationErrors,
      summary: {
        foldersToCreate: plannedFolders.length,
        itemsToUpdate: plannedUpdates.length
      },
      plannedFolders: plannedFolders.map((f) => ({ tempId: f.tempId, title: f.title, path: f.path })),
      plannedUpdates: plannedUpdates.map((u) => ({
        id: u.id,
        type: u.type,
        beforeTitle: u.beforeTitle,
        afterTitle: u.afterTitle,
        fromParentPath: u.fromParentPath,
        toParentPath: u.toParentPath
      }))
    };
  }

  if (validationErrors.length > 0) {
    throw new Error(`整理计划校验失败，未执行修改:\n${validationErrors.join("\n")}`);
  }

  const snap = await createBookmarkSnapshot(
    typeof args.snapshotLabel === "string" && args.snapshotLabel.trim()
      ? args.snapshotLabel.trim()
      : `MCP 批量整理 (${plannedFolders.length} 新目录, ${plannedUpdates.length} 项调整)`
  );

  const createdFolderIdMap = new Map();
  const createdFoldersResult = [];
  for (const f of plannedFolders) {
    const resolvedParentId = f.parentTempId ? createdFolderIdMap.get(f.parentTempId) : f.parentId;
    const created = await chrome.bookmarks.create({ parentId: resolvedParentId, title: f.title });
    createdFolderIdMap.set(f.tempId, created.id);
    createdFoldersResult.push({ tempId: f.tempId, id: created.id, title: created.title, parentId: created.parentId });
  }

  let renamedCount = 0;
  let movedCount = 0;
  const runtimeErrors = [];

  for (const u of plannedUpdates) {
    try {
      if (u.nextTitle && u.nextTitle !== u.beforeTitle) {
        await chrome.bookmarks.update(u.id, { title: u.nextTitle });
        renamedCount++;
      }
      const resolvedParent = u.targetTempId ? createdFolderIdMap.get(u.targetTempId) : u.targetParentId;
      if (resolvedParent || u.index != null) {
        const dest = {};
        if (resolvedParent) dest.parentId = resolvedParent;
        if (u.index != null) dest.index = u.index;
        await chrome.bookmarks.move(u.id, dest);
        movedCount++;
      }
    } catch (err) {
      runtimeErrors.push({ id: u.id, error: err?.message || String(err) });
    }
  }

  return {
    dryRun: false,
    snapshotId: snap.snapshotId,
    createdFolders: createdFoldersResult,
    renamedCount,
    movedCount,
    errors: runtimeErrors
  };
}

/* ==================== 生命周期与消息接口 ==================== */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  if (msg.type === "MCP_GET_STATUS") {
    sendResponse(getMcpPublicStatus());
    return false;
  }
  if (msg.type === "MCP_UPDATE_SETTINGS") {
    saveMcpSettings(msg.payload || {}).then((status) => sendResponse(status));
    return true;
  }
  if (msg.type === "MCP_GET_PRIVACY_OVERVIEW") {
    buildPrivacyOverviewForUi()
      .then((overview) => sendResponse({ ok: true, overview }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (msg.type === "MCP_SET_DOMAIN_POLICY") {
    const p = msg.payload || {};
    savePrivacyPolicy(p.scope, p.target, p.level)
      .then(() => buildPrivacyOverviewForUi())
      .then((overview) => sendResponse({ ok: true, overview }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (msg.type === "MCP_SET_DOMAIN_POLICIES_BATCH") {
    const changes = Array.isArray(msg.payload?.changes) ? msg.payload.changes : [];
    savePrivacyPoliciesBatch(changes)
      .then(() => buildPrivacyOverviewForUi())
      .then((overview) => sendResponse({ ok: true, overview }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (msg.type === "MCP_LIST_SNAPSHOTS") {
    listBookmarkSnapshots().then((snapshots) => sendResponse({ snapshots }));
    return true;
  }
  if (msg.type === "MCP_RESTORE_SNAPSHOT") {
    restoreBookmarkSnapshot(msg.snapshotId || "", false, true)
      .then((res) => sendResponse({ ok: true, result: res }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  return false;
});

function initMcpBridge() {
  try {
    chrome.alarms.create(MCP_ALARM_NAME, { periodInMinutes: 0.5 });
  } catch (_) {}
  loadMcpSettings().then(() => {
    if (mcpState.enabled) ensureMcpPolling();
  });
}

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === MCP_ALARM_NAME && mcpState.enabled) {
      ensureMcpPolling();
    }
  });
}

initMcpBridge();
