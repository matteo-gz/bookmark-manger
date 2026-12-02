/**
 * 书签栏管家 Pro - MCP Local Bridge (Manifest V3 Service Worker)
 * 通过本机 127.0.0.1 长轮询连接本地 MCP Server，执行书签读取、重命名、目录调整与快照回滚。
 */

const MCP_DEFAULT_PORT = 18765;
const MCP_SETTINGS_KEY = "bm_mcp_bridge_settings_v1";
const MCP_SNAPSHOTS_KEY = "bm_mcp_snapshots_v1";
const MCP_MAX_SNAPSHOTS = 20;
const MCP_ALARM_NAME = "bm-mcp-keepalive";

const mcpState = {
  enabled: true,
  port: MCP_DEFAULT_PORT,
  connected: false,
  lastConnectedAt: 0,
  lastError: "",
  polling: false,
  abortController: null
};

async function loadMcpSettings() {
  try {
    const res = await chrome.storage.local.get(MCP_SETTINGS_KEY);
    const saved = res[MCP_SETTINGS_KEY];
    if (saved && typeof saved === "object") {
      if (typeof saved.enabled === "boolean") mcpState.enabled = saved.enabled;
      if (Number.isInteger(saved.port) && saved.port > 1024 && saved.port < 65535) {
        mcpState.port = saved.port;
      }
    }
  } catch (_) {}
}

async function saveMcpSettings(partial) {
  if (typeof partial.enabled === "boolean") mcpState.enabled = partial.enabled;
  if (Number.isInteger(partial.port) && partial.port > 1024 && partial.port < 65535) {
    mcpState.port = partial.port;
  }
  await chrome.storage.local.set({
    [MCP_SETTINGS_KEY]: { enabled: mcpState.enabled, port: mcpState.port }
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
    port: mcpState.port,
    connected: mcpState.connected,
    lastConnectedAt: mcpState.lastConnectedAt,
    lastError: mcpState.lastError,
    endpoint: `http://127.0.0.1:${mcpState.port}/mcp`
  };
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

/* ==================== 书签树辅助函数 ==================== */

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

function serializeTreeNode(node, options, depth = 0) {
  const isFolder = !node.url;
  const item = {
    id: node.id,
    title: node.title || ""
  };
  if (isFolder) {
    item.type = "folder";
    if (Array.isArray(node.children)) {
      if (options.maxDepth != null && depth >= options.maxDepth) {
        item.childCount = node.children.length;
      } else {
        item.children = node.children
          .filter((c) => (!options.onlyFolders ? true : !c.url))
          .map((c) => serializeTreeNode(c, options, depth + 1));
      }
    }
  } else {
    item.type = "bookmark";
    if (options.includeUrls !== false) {
      item.url = node.url;
    }
  }
  if (!options.compact && node.parentId != null) {
    item.parentId = node.parentId;
  }
  return item;
}

function countTreeStats(treeRoots) {
  let bookmarks = 0;
  let folders = 0;
  function walk(node) {
    if (node.url) {
      bookmarks++;
    } else if (node.id !== "0") {
      folders++;
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) walk(c);
    }
  }
  for (const r of treeRoots) walk(r);
  return { bookmarks, folders };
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

async function restoreBookmarkSnapshot(snapshotId, dryRun = false) {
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

  // 先确保快照中存在的文件夹都存在（按层级顺序重建已删文件夹）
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

  // 再恢复书签的标题与目录位置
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
    case "get_bookmark_tree": {
      const folderId = args.folderId ? String(args.folderId) : null;
      const roots = folderId
        ? await chrome.bookmarks.getSubTree(folderId)
        : await chrome.bookmarks.getTree();
      const options = {
        maxDepth: Number.isInteger(args.maxDepth) ? args.maxDepth : null,
        includeUrls: args.includeUrls !== false,
        onlyFolders: Boolean(args.onlyFolders),
        compact: args.compact !== false
      };
      const stats = countTreeStats(roots);
      const bookmarksBarId = await getBookmarksBarNodeId();
      return {
        bookmarksBarId,
        stats,
        tree: roots.map((r) => serializeTreeNode(r, options, 0))
      };
    }

    case "search_bookmarks": {
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const folderId = args.folderId ? String(args.folderId) : null;
      const onlyFolders = Boolean(args.onlyFolders);
      const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 500);
      const roots = folderId
        ? await chrome.bookmarks.getSubTree(folderId)
        : await chrome.bookmarks.getTree();
      const { byId, pathById } = buildNodeMaps(roots);
      const matches = [];
      for (const [id, node] of byId.entries()) {
        if (id === "0") continue;
        const isFolder = !node.url;
        if (onlyFolders && !isFolder) continue;
        if (query) {
          const hay = `${node.title || ""} ${node.url || ""}`.toLowerCase();
          if (!hay.includes(query)) continue;
        }
        matches.push({
          id: node.id,
          type: isFolder ? "folder" : "bookmark",
          title: node.title || "",
          url: node.url || undefined,
          parentId: node.parentId,
          path: pathById.get(id) || ""
        });
        if (matches.length >= limit) break;
      }
      return { count: matches.length, items: matches };
    }

    case "create_folder": {
      const title = String(args.title || "").trim();
      if (!title) throw new Error("文件夹标题 title 不能为空");
      const parentId = args.parentId ? String(args.parentId) : await getBookmarksBarNodeId();
      const createSpec = { parentId, title };
      if (Number.isInteger(args.index) && args.index >= 0) createSpec.index = args.index;
      const created = await chrome.bookmarks.create(createSpec);
      return { id: created.id, title: created.title, parentId: created.parentId };
    }

    case "rename_bookmark": {
      const id = String(args.id || "");
      const title = String(args.title || "").trim();
      if (!id || !title) throw new Error("必须提供 id 和非空 title");
      const existing = (await chrome.bookmarks.get(id))[0];
      if (!existing) throw new Error(`未找到节点: ${id}`);
      const snap = await createBookmarkSnapshot(`重命名: ${existing.title} -> ${title}`);
      const changes = { title };
      if (typeof args.url === "string" && args.url.trim() && existing.url) {
        changes.url = args.url.trim();
      }
      const updated = await chrome.bookmarks.update(id, changes);
      return {
        snapshotId: snap.snapshotId,
        id: updated.id,
        beforeTitle: existing.title,
        afterTitle: updated.title,
        url: updated.url
      };
    }

    case "move_bookmark": {
      const id = String(args.id || "");
      const parentId = String(args.parentId || "");
      if (!id || !parentId) throw new Error("必须提供 id 和目标 parentId");
      const existing = (await chrome.bookmarks.get(id))[0];
      if (!existing) throw new Error(`未找到节点: ${id}`);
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
        Boolean(args.dryRun)
      );
    }

    default:
      throw new Error(`未知工具: ${tool}`);
  }
}

async function applyReorgPlan(args) {
  const dryRun = args.dryRun !== false;
  const createFolders = Array.isArray(args.createFolders) ? args.createFolders : [];
  const updates = Array.isArray(args.updates) ? args.updates : [];
  const defaultBarId = await getBookmarksBarNodeId();

  const tree = await chrome.bookmarks.getTree();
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
  if (msg.type === "MCP_LIST_SNAPSHOTS") {
    listBookmarkSnapshots().then((snapshots) => sendResponse({ snapshots }));
    return true;
  }
  if (msg.type === "MCP_RESTORE_SNAPSHOT") {
    restoreBookmarkSnapshot(msg.snapshotId || "", false)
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
