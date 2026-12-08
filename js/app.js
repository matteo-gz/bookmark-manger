/**
 * 书签栏管家 Pro - 全屏多列管理页主控制器 (app.js)
 * 严格遵循 Manifest V3 CSP 安全规范（无内联脚本与内联事件处理器）
 */

import { BookmarkService } from "./bookmark-service.js";
import {
  parseDomainInfo,
  getDomainBadgeColor,
  buildDomainGroupingPlan
} from "./domain-classifier.js";
import {
  countTreeStats,
  serializeBookmarksToJson,
  serializeBookmarksToHtml,
  triggerFileDownload,
  parseBackupContent,
  restoreBookmarks
} from "./backup-utils.js";
import {
  idbSearchEngine,
  parseSearchQueryTokens
} from "./idb-search-engine.js";
import { aggregateWordFrequencies } from "./word-segmenter.js";
import { buildSemanticClusteringPlan } from "./semantic-space.js";
import { SemanticMapView } from "./semantic-map-view.js";
import { SemanticSpace3DView } from "./semantic-space-3d-view.js";
import {
  OperationHistory,
  snapshotSubtree,
  captureMoveOrigins
} from "./operation-history.js";
import {
  bookmarkMetaStore,
  parseTagsInput
} from "./bookmark-meta.js";

const PREFS_KEY = "bm_pro_ui_prefs_v1";
const MCP_DOMAIN_PROFILES_KEY = "bm_mcp_domain_profiles_v1";
const MCP_PRIVACY_KEY = "bm_mcp_privacy_policies_v1";

const state = {
  tree: [],
  nodeById: new Map(),
  allBookmarks: [],
  allFolders: [],
  duplicateUrlSet: new Set(),
  bookmarksBarId: "1",
  domainProfiles: {}, // rootDomain -> { category, siteType, summary, tags }
  privacyStore: { rootPolicies: {}, hostPolicies: {}, bookmarkPolicies: {} },

  // 当前导航视图：'folder' | 'all' | 'recent' | 'duplicates' | 'tagged' | ...
  viewType: "folder",
  currentFolderId: "1",
  includeSubfolders: false,

  // 搜索与多维筛选
  searchQuery: "",
  timeFilter: "all",
  typeFilter: "all",
  categoryFilter: "all",
  privacyFilter: "all",
  domainFilter: "",
  selectedSegments: new Map(), // key -> displayWord (支持点击高频分词精准过滤，可叠加多个)
  selectedTags: new Map(), // key(lower) -> displayTag（本地用户标签筛选，可叠加）
  sortBy: "index",
  layout: "grid", // 'grid' | 'list'
  theme: "light",
  railCollapsed: false,

  // 右侧高频分词 / 本地标签 / 域名透视
  railTab: "words", // 'words' | 'tags' | 'domains'
  wordSearchFilter: "",
  tagSearchFilter: "",
  wordScope: "global", // 'global' | 'view'
  wordLang: "all", // 'all' | 'zh' | 'en'
  batchTagTargetIds: [],

  // IndexedDB 检索状态与防竞态序号
  querySeq: 0,
  lastSearchMetrics: null, // { hitCount, elapsedMs }

  // 目录树展开状态与多选状态
  expandedFolders: new Set(["1", "2"]),
  selectedIds: new Set(),
  lastClickedCheckId: null,
  renderedItems: [],

  // 拖拽状态
  dragIds: [],

  // 弹窗上下文状态
  editingContext: null, // { mode: 'create-bm'|'create-folder'|'edit', nodeId?: string, defaultParentId?: string }
  movingIds: [],
  selectedMoveTargetId: null,
  domainPlan: null,
  semanticClusterPlan: null,
  mapInstance: null,
  map3dInstance: null,
  autoRotate3D: false,
  cosmos3D: true,
  currentLassoBookmarkIds: [],
  parsedBackup: null
};

function getActiveSpaceMap() {
  return state.viewType === "semantic-3d" ? state.map3dInstance : state.mapInstance;
}

// ==================== 初始化与偏好持久化 ====================

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return;
    const prefs = JSON.parse(raw);
    if (prefs.layout === "grid" || prefs.layout === "list") state.layout = prefs.layout;
    if (prefs.theme === "dark" || prefs.theme === "light") state.theme = prefs.theme;
    if (typeof prefs.railCollapsed === "boolean") state.railCollapsed = prefs.railCollapsed;
    if (typeof prefs.autoRotate3D === "boolean") state.autoRotate3D = prefs.autoRotate3D;
    if (typeof prefs.cosmos3D === "boolean") state.cosmos3D = prefs.cosmos3D;
    if (typeof prefs.includeSubfolders === "boolean") state.includeSubfolders = prefs.includeSubfolders;
    if (Array.isArray(prefs.expandedFolders) && prefs.expandedFolders.length > 0) {
      state.expandedFolders = new Set(prefs.expandedFolders);
    }
  } catch {
    // ignore invalid localStorage prefs
  }
}

function savePrefs() {
  try {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        layout: state.layout,
        theme: state.theme,
        railCollapsed: state.railCollapsed,
        autoRotate3D: state.autoRotate3D,
        cosmos3D: state.cosmos3D,
        includeSubfolders: state.includeSubfolders,
        expandedFolders: Array.from(state.expandedFolders)
      })
    );
  } catch {
    // ignore quota errors
  }
}

function applyThemeAndLayout() {
  document.documentElement.setAttribute("data-theme", state.theme);
  const workspace = document.getElementById("workspace");
  const railBtn = document.getElementById("btn-toggle-rail");
  workspace.classList.toggle("rail-collapsed", state.railCollapsed);
  railBtn.classList.toggle("active", !state.railCollapsed);

  document.getElementById("btn-view-grid").classList.toggle("active", state.layout === "grid");
  document.getElementById("btn-view-list").classList.toggle("active", state.layout === "list");
  const container = document.getElementById("items-container");
  container.className = state.layout === "grid" ? "items-grid" : "items-list";
}

// ==================== 数据加载与索引构建 ====================

async function refreshTree() {
  const tree = await BookmarkService.getTree();
  state.tree = tree;
  state.nodeById.clear();
  state.allBookmarks = [];
  state.allFolders = [];

  const rootChildren = tree[0]?.children || [];
  const barNode =
    rootChildren.find((n) => n.folderType === "bookmarks-bar") ||
    rootChildren.find((n) => n.id === "1") ||
    rootChildren[0];
  if (barNode) {
    state.bookmarksBarId = barNode.id;
    state.expandedFolders.add(barNode.id);
  }

  const urlCount = new Map();

  function walk(node, pathTitles = []) {
    if (!node) return;
    state.nodeById.set(node.id, node);

    if (node.id !== "0") {
      node._pathTitles = pathTitles;
      node._pathText = pathTitles.join(" / ");
      if (node.url) {
        node._domainInfo = parseDomainInfo(node.url);
        state.allBookmarks.push(node);
        urlCount.set(node.url, (urlCount.get(node.url) || 0) + 1);
      } else {
        state.allFolders.push(node);
      }
    }

    if (Array.isArray(node.children)) {
      const nextPath = node.id === "0" ? [] : [...pathTitles, node.title || "未命名"];
      for (const child of node.children) {
        walk(child, nextPath);
      }
    }
  }

  walk(tree[0], []);

  state.duplicateUrlSet = new Set();
  for (const [url, count] of urlCount.entries()) {
    if (count > 1) state.duplicateUrlSet.add(url);
  }

  // 确保 currentFolderId 仍然有效
  if (!state.nodeById.has(state.currentFolderId) || state.nodeById.get(state.currentFolderId)?.url) {
    state.currentFolderId = state.bookmarksBarId;
  }

  // 剔除已不存在的已选 ID
  for (const id of Array.from(state.selectedIds)) {
    if (!state.nodeById.has(id)) state.selectedIds.delete(id);
  }

  // 本地标签/备注：按书签树清理孤儿，并尝试用 url 回挂
  if (!bookmarkMetaStore.loaded) {
    await bookmarkMetaStore.load();
  }
  await bookmarkMetaStore.syncWithTree(state.nodeById);
  for (const bm of state.allBookmarks) {
    bm._meta = bookmarkMetaStore.get(bm.id);
  }

  // 全量同步写入 IndexedDB 倒排索引库
  await syncIndexedDBIndex();

  await renderAll();
}

async function syncIndexedDBIndex() {
  const statusEl = document.getElementById("idb-status-text");
  try {
    const stats = await idbSearchEngine.syncFromTree(state.tree);
    if (statusEl) {
      statusEl.textContent = `IndexedDB 已索引 (${stats.uniqueWords} 分词 · ${stats.tokenEntries} 词条)`;
    }
    return stats;
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = "IndexedDB 不可用";
    }
    console.error("IndexedDB sync error:", err);
    return null;
  }
}

// ==================== 辅助工具函数 ====================

/**
 * @param {string} message
 * @param {{ undoable?: boolean, durationMs?: number }} [options]
 */
function showToast(message, options = {}) {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = options.undoable ? "toast toast-undoable" : "toast";

  const text = document.createElement("span");
  text.className = "toast-message";
  text.textContent = message;
  el.appendChild(text);

  if (options.undoable && OperationHistory.canUndo()) {
    const peek = OperationHistory.peek();
    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "toast-undo-btn";
    undoBtn.textContent = "撤销";
    undoBtn.title = peek
      ? `撤销：${peek.label}（Ctrl/⌘+Z）`
      : "撤销上一步整理操作（Ctrl/⌘+Z）";
    undoBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      el.remove();
      performUndo();
    });
    el.appendChild(undoBtn);

    const hint = document.createElement("span");
    hint.className = "toast-undo-hint";
    hint.textContent = "Ctrl/⌘+Z";
    el.appendChild(hint);
  }

  container.appendChild(el);
  const duration = options.durationMs ?? (options.undoable ? 6500 : 2600);
  setTimeout(() => {
    el.remove();
  }, duration);
}

function showUndoableToast(message) {
  showToast(message, { undoable: true });
}

async function performUndo() {
  const peek = OperationHistory.peek();
  if (!peek) {
    showToast("没有可撤销的操作");
    return;
  }
  const label = peek.label;
  const result = await OperationHistory.undo(BookmarkService);
  if (result.ok) {
    showToast(`已撤销：${result.label || label}`);
    await refreshTree();
  } else {
    showToast(`撤销失败：${result.error || "未知错误"}`);
    await refreshTree();
  }
}

/**
 * 记录一批节点移动，便于撤销时按原 parentId/index 还原
 * @param {string[]} ids
 * @param {string} label
 */
function pushMoveHistory(ids, label) {
  const moves = captureMoveOrigins(ids, state.nodeById);
  if (!moves.length) return;
  OperationHistory.push({
    type: "move",
    label,
    moves
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function highlightMatch(text, query) {
  const raw = String(text ?? "");
  const tokens = parseSearchQueryTokens(query);
  if (tokens.length === 0) return escapeHtml(raw);

  // 按词长降序组合正则，防止短词截断长词且避免破坏 HTML 转义字符
  const uniqueTokens = Array.from(new Set(tokens)).sort((a, b) => b.length - a.length);
  const pattern = uniqueTokens
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  if (!pattern) return escapeHtml(raw);

  const regex = new RegExp(`(${pattern})`, "gi");
  const parts = raw.split(regex);
  const lowerSet = new Set(uniqueTokens.map((t) => t.toLowerCase()));

  return parts
    .map((part) =>
      lowerSet.has(part.toLowerCase())
        ? `<mark class="hl">${escapeHtml(part)}</mark>`
        : escapeHtml(part)
    )
    .join("");
}

function formatShortDate(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 检查 candidateId 是否为 folderId 自身或其后代（防止文件夹拖入自身造成死循环）
 */
function isSelfOrDescendant(folderId, candidateTargetId) {
  if (folderId === candidateTargetId) return true;
  let curr = state.nodeById.get(candidateTargetId);
  while (curr && curr.parentId) {
    if (curr.parentId === folderId) return true;
    curr = state.nodeById.get(curr.parentId);
  }
  return false;
}

function canMoveItemsToFolder(itemIds, targetFolderId) {
  const target = state.nodeById.get(targetFolderId);
  if (!target || target.url || targetFolderId === "0") return false;
  for (const id of itemIds) {
    const node = state.nodeById.get(id);
    if (!node || BookmarkService.isSystemRootFolder(node)) return false;
    if (!node.url && isSelfOrDescendant(id, targetFolderId)) return false;
  }
  return true;
}

/**
 * 当前视图是否允许原位拖拽调整顺序
 */
function isReorderAllowed() {
  return (
    state.viewType === "folder" &&
    !state.searchQuery.trim() &&
    state.selectedSegments.size === 0 &&
    state.selectedTags.size === 0 &&
    state.timeFilter === "all" &&
    state.typeFilter === "all" &&
    state.categoryFilter === "all" &&
    state.privacyFilter === "all" &&
    !state.includeSubfolders &&
    !state.domainFilter &&
    state.sortBy === "index"
  );
}

function toggleUserTagFilter(tag) {
  const display = String(tag || "").trim();
  if (!display) return;
  const key = display.toLowerCase();
  if (state.selectedTags.has(key)) state.selectedTags.delete(key);
  else state.selectedTags.set(key, display);
  renderAll();
}

function renderActiveTagChips() {
  const wrap = document.getElementById("active-tag-chips");
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const [key, tag] of state.selectedTags.entries()) {
    const chip = document.createElement("div");
    chip.className = "active-filter-chip user-tag-chip";
    const span = document.createElement("span");
    span.textContent = `标签：${tag}`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.title = "移除此标签过滤";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => {
      state.selectedTags.delete(key);
      renderAll();
    });
    chip.append(span, closeBtn);
    wrap.appendChild(chip);
  }
}

function renderTagSuggestionButtons(container, onPick) {
  if (!container) return;
  container.innerHTML = "";
  const stats = bookmarkMetaStore.listTagStats().slice(0, 18);
  for (const item of stats) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tag-suggest-btn";
    btn.textContent = item.tag;
    btn.title = `使用标签「${item.tag}」（${item.count}）`;
    btn.addEventListener("click", () => onPick(item.tag));
    container.appendChild(btn);
  }
}

function appendTagToInput(inputEl, tag) {
  if (!inputEl) return;
  const existing = parseTagsInput(inputEl.value);
  const next = parseTagsInput([...existing, tag].join(","));
  inputEl.value = next.join(", ");
  inputEl.focus();
}

// ==================== 视图计算与渲染 ====================

async function renderAll() {
  renderTopStats();
  renderSmartCounts();
  renderFolderTree();
  await renderMainItemsAndDomainRail();
  renderBreadcrumbs();
  renderBatchBar();
}

function renderTopStats() {
  const statsEl = document.getElementById("global-stats");
  statsEl.textContent = `共 ${state.allBookmarks.length} 个书签 · ${state.allFolders.length} 个文件夹`;
}

function renderSmartCounts() {
  const barFolder = state.nodeById.get(state.bookmarksBarId);
  document.getElementById("count-bar").textContent = String(barFolder?.children?.length || 0);
  document.getElementById("count-all").textContent = String(state.allBookmarks.length);

  const sevenDaysAgo = Date.now() - 7 * 86400000;
  const recentCount = state.allBookmarks.filter((b) => (b.dateAdded || 0) >= sevenDaysAgo).length;
  document.getElementById("count-recent").textContent = String(recentCount);

  const dupCount = state.allBookmarks.filter((b) => state.duplicateUrlSet.has(b.url)).length;
  document.getElementById("count-duplicates").textContent = String(dupCount);

  const taggedCount = state.allBookmarks.filter(
    (b) => (b._meta?.tags?.length || 0) > 0 || Boolean(b._meta?.note)
  ).length;
  const taggedCountEl = document.getElementById("count-tagged");
  if (taggedCountEl) taggedCountEl.textContent = String(taggedCount);

  const semEdgesEl = document.getElementById("count-semantic-edges");
  if (semEdgesEl) {
    semEdgesEl.textContent = String(idbSearchEngine.lastSyncStats.semanticEdges || 0);
  }

  document.querySelectorAll("#smart-views .nav-item").forEach((btn) => {
    const key = btn.dataset.smart;
    const isActive =
      (key === "bar" &&
        state.viewType === "folder" &&
        state.currentFolderId === state.bookmarksBarId &&
        !state.searchQuery.trim()) ||
      (key !== "bar" && state.viewType === key && !state.searchQuery.trim());
    btn.classList.toggle("active", isActive);
  });
}

function renderFolderTree() {
  const treeContainer = document.getElementById("folder-tree");
  treeContainer.innerHTML = "";
  const rootChildren = state.tree[0]?.children || [];

  function buildFolderDom(folder, depth) {
    const subFolders = (folder.children || []).filter((c) => !c.url);
    const totalDirectItems = (folder.children || []).length;
    const isExpanded = state.expandedFolders.has(folder.id);

    const wrapper = document.createElement("div");

    const row = document.createElement("div");
    row.className = "tree-row";
    if (
      state.viewType === "folder" &&
      state.currentFolderId === folder.id &&
      !state.searchQuery.trim()
    ) {
      row.classList.add("active");
    }
    row.style.paddingLeft = `${6 + depth * 15}px`;
    row.dataset.folderId = folder.id;

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = `tree-toggle ${subFolders.length === 0 ? "invisible" : ""}`;
    toggleBtn.textContent = isExpanded ? "▾" : "▸";
    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (state.expandedFolders.has(folder.id)) {
        state.expandedFolders.delete(folder.id);
      } else {
        state.expandedFolders.add(folder.id);
      }
      savePrefs();
      renderFolderTree();
    });

    const iconSpan = document.createElement("span");
    iconSpan.className = "tree-folder-icon";
    iconSpan.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>`;

    const titleSpan = document.createElement("span");
    titleSpan.className = "tree-title";
    titleSpan.textContent = folder.title || "未命名文件夹";

    const badgeSpan = document.createElement("span");
    badgeSpan.className = "tree-badge";
    badgeSpan.textContent = String(totalDirectItems);

    row.append(toggleBtn, iconSpan, titleSpan, badgeSpan);

    // 点击切换目录
    row.addEventListener("click", () => {
      state.viewType = "folder";
      state.currentFolderId = folder.id;
      state.selectedIds.clear();
      if (state.searchQuery) {
        state.searchQuery = "";
        document.getElementById("search-input").value = "";
        document.getElementById("btn-clear-search").classList.add("hidden");
      }
      state.expandedFolders.add(folder.id);
      savePrefs();
      renderAll();
    });

    // 右键菜单
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openContextMenu(e.clientX, e.clientY, folder);
    });

    // 目录树节点本身也可拖拽（非系统顶级目录）
    if (!BookmarkService.isSystemRootFolder(folder)) {
      row.draggable = true;
      row.addEventListener("dragstart", (e) => {
        state.dragIds = [folder.id];
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", folder.id);
      });
      row.addEventListener("dragend", () => {
        state.dragIds = [];
        clearAllDropIndicators();
      });
    }

    // 作为拖拽投放目标文件夹
    bindFolderDropTarget(row, folder.id);

    wrapper.appendChild(row);

    if (subFolders.length > 0 && isExpanded) {
      const childContainer = document.createElement("div");
      for (const sub of subFolders) {
        childContainer.appendChild(buildFolderDom(sub, depth + 1));
      }
      wrapper.appendChild(childContainer);
    }

    return wrapper;
  }

  for (const rootFolder of rootChildren) {
    treeContainer.appendChild(buildFolderDom(rootFolder, 0));
  }
}

function renderBreadcrumbs() {
  const container = document.getElementById("breadcrumbs");
  container.innerHTML = "";

  if (state.searchQuery.trim()) {
    const label = document.createElement("span");
    label.className = "crumb-btn current";
    const metrics = state.lastSearchMetrics;
    const metricsText = metrics
      ? ` · 命中 ${metrics.hitCount} 项 (IndexedDB ${metrics.elapsedMs}ms)`
      : "";
    label.textContent = `🔍 搜索「${state.searchQuery.trim()}」${metricsText}`;
    container.appendChild(label);
    return;
  }

  if (state.selectedSegments.size > 0 && state.wordScope === "global") {
    const words = Array.from(state.selectedSegments.values()).join(" + ");
    const label = document.createElement("span");
    label.className = "crumb-btn current";
    label.textContent = `🏷️ IndexedDB 全库高频分词检索：「${words}」`;
    container.appendChild(label);
    return;
  }

  if (state.selectedTags.size > 0 && state.viewType === "folder") {
    const tags = Array.from(state.selectedTags.values()).join(" + ");
    const label = document.createElement("span");
    label.className = "crumb-btn current";
    label.textContent = `🏷️ 本地标签筛选：「${tags}」`;
    container.appendChild(label);
    return;
  }

  if (state.viewType !== "folder") {
    const titles = {
      all: "🗂️ 全部书签汇总",
      recent: "🕒 最近添加的书签",
      duplicates: "🔁 重复网址书签检查",
      tagged: "🏷️ 已打本地标签 / 备注的书签",
      "semantic-map": "🌌 2D 语义空间星图（拖拽节点弹性牵引 · 按住 Shift 框选建组）",
      "semantic-3d": "🪐 3D 语义空间星系（左键 360° 旋转 · 右键平移 · 滚轮穿行星团 · 点击左下 X/Y/Z 罗盘切视角）"
    };
    const label = document.createElement("span");
    label.className = "crumb-btn current";
    label.textContent = titles[state.viewType] || "书签列表";
    container.appendChild(label);
    return;
  }

  // 构建当前文件夹的祖先链
  const chain = [];
  let curr = state.nodeById.get(state.currentFolderId);
  while (curr && curr.id !== "0") {
    chain.unshift(curr);
    curr = state.nodeById.get(curr.parentId);
  }

  chain.forEach((folder, idx) => {
    if (idx > 0) {
      const sep = document.createElement("span");
      sep.className = "crumb-sep";
      sep.textContent = "/";
      container.appendChild(sep);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `crumb-btn ${idx === chain.length - 1 ? "current" : ""}`;
    btn.textContent = folder.title || "未命名";
    btn.addEventListener("click", () => {
      state.currentFolderId = folder.id;
      state.selectedIds.clear();
      renderAll();
    });
    // 允许直接将书签拖拽到面包屑上级目录上完成上移
    bindFolderDropTarget(btn, folder.id);
    container.appendChild(btn);
  });
}

async function getBaseCandidateNodes(seq) {
  const q = state.searchQuery.trim();

  // 有搜索词时直接通过 IndexedDB B-Tree 倒排索引检索并按相关性得分排序
  if (q) {
    const searchRes = await idbSearchEngine.search({
      query: q,
      domainFilter: "",
      timeFilter: "all",
      typeFilter: "all"
    });
    if (seq !== state.querySeq) return null;

    const seen = new Set();
    const matchedNodes = [];
    for (const id of searchRes.ids) {
      const node = state.nodeById.get(id);
      if (!node || seen.has(id)) continue;
      seen.add(id);
      matchedNodes.push(node);
    }

    // 补齐仅命中本地标签/备注的书签（不依赖 IndexedDB）
    const tokens = parseSearchQueryTokens(q);
    for (const bm of state.allBookmarks) {
      if (seen.has(bm.id)) continue;
      if (bookmarkMetaStore.matchesSearchTokens(bm.id, tokens)) {
        seen.add(bm.id);
        matchedNodes.push(bm);
      }
    }

    state.lastSearchMetrics = {
      hitCount: matchedNodes.length,
      elapsedMs: searchRes.elapsedMs
    };
    return matchedNodes;
  }

  state.lastSearchMetrics = null;

  // 若在「全库词频 (IndexedDB)」模式下点击了高频分词标签，直接走 IndexedDB by_segment 精确索引跨目录捞取
  if (state.selectedSegments.size > 0 && state.wordScope === "global") {
    const segKeys = Array.from(state.selectedSegments.keys());
    const segMatchedIds = await idbSearchEngine.queryBookmarkIdsBySegments(segKeys);
    if (seq !== state.querySeq) return null;
    return segMatchedIds
      .map((id) => state.nodeById.get(id))
      .filter(Boolean);
  }

  if (state.viewType === "all") {
    return [...state.allBookmarks];
  }
  if (state.viewType === "recent") {
    return [...state.allBookmarks].sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
  }
  if (state.viewType === "duplicates") {
    return state.allBookmarks
      .filter((b) => state.duplicateUrlSet.has(b.url))
      .sort((a, b) => a.url.localeCompare(b.url));
  }
  if (state.viewType === "tagged") {
    return state.allBookmarks.filter(
      (b) => (b._meta?.tags?.length || 0) > 0 || Boolean(b._meta?.note)
    );
  }

  // 仅按本地标签筛选且仍在文件夹导航时，改为全库书签以便跨文件夹聚合
  if (state.selectedTags.size > 0) {
    return [...state.allBookmarks];
  }

  const folder = state.nodeById.get(state.currentFolderId);
  if (!folder) return [];
  if (state.includeSubfolders) {
    const collected = [];
    const walk = (n) => {
      for (const c of n.children || []) {
        if (c.url) collected.push(c);
        else walk(c);
      }
    };
    walk(folder);
    return collected;
  }
  return folder.children ? [...folder.children] : [];
}

async function renderMainItemsAndDomainRail() {
  const seq = ++state.querySeq;

  const mapStage = document.getElementById("semantic-map-stage");
  const itemsScroll = document.getElementById("items-scroll");
  const isMapMode =
    (state.viewType === "semantic-map" || state.viewType === "semantic-3d") &&
    !state.searchQuery.trim() &&
    state.selectedSegments.size === 0 &&
    state.selectedTags.size === 0;

  if (isMapMode) {
    mapStage.classList.remove("hidden");
    itemsScroll.classList.add("hidden");
    document.getElementById("semantic-expansion-bar").classList.add("hidden");
    renderActiveSegmentChips();
    renderActiveTagChips();
    renderDomainRail(state.allBookmarks);
    await renderWordsRail(state.allBookmarks, seq);
    renderUserTagsRail();
    await renderSemanticStarMap();
    return;
  }

  state.map3dInstance?.setActive(false);
  mapStage.classList.add("hidden");
  itemsScroll.classList.remove("hidden");

  const baseNodes = await getBaseCandidateNodes(seq);
  if (!baseNodes || seq !== state.querySeq) return;

  // 渲染搜索或分词筛选时的「语义近邻词扩展推荐条」
  await renderSemanticExpansionBar(seq);
  if (seq !== state.querySeq) return;

  const now = Date.now();
  const day = 86400000;

  // 先做时间、节点类型与 LLM 画像分类过滤（用于统计右侧域名分布）
  const preDomainFiltered = baseNodes.filter((node) => {
    if (state.typeFilter === "bookmarks" && !node.url) return false;
    if (state.typeFilter === "folders" && node.url) return false;

    if (state.categoryFilter !== "all") {
      if (!node.url) return false;
      const root = (node._domainInfo?.rootDomain || "").toLowerCase();
      const cat = (state.domainProfiles?.[root]?.category || "").trim() || "未分类";
      if (cat !== state.categoryFilter) return false;
    }

    if (state.privacyFilter !== "all") {
      if (!node.url) return false;
      const privacy = globalThis.BookmarkMcpPrivacy;
      if (!privacy) return false;
      const resolved = privacy.resolveBookmarkPolicy(node.url, state.privacyStore, node.id);
      if (state.privacyFilter === "exposed" && resolved.level === "blocked") return false;
      if (state.privacyFilter === "blocked" && resolved.level !== "blocked") return false;
      if (state.privacyFilter === "root_only" && resolved.level !== "root_only") return false;
      if (state.privacyFilter === "host_only" && resolved.level !== "host_only") return false;
      if (state.privacyFilter === "full_url" && resolved.level !== "full_url") return false;
      if (state.privacyFilter === "explicit" && resolved.reason !== "bookmark_override") return false;
    }

    if (state.timeFilter !== "all") {
      const added = node.dateAdded || 0;
      if (state.timeFilter === "older") {
        if (added >= now - 90 * day) return false;
      } else {
        const days = Number(state.timeFilter);
        if (added < now - days * day) return false;
      }
    }
    return true;
  });

  // 渲染右侧域名统计透视栏 & 高频分词 / 本地标签面板
  renderDomainRail(preDomainFiltered);
  await renderWordsRail(preDomainFiltered, seq);
  if (seq !== state.querySeq) return;
  renderUserTagsRail();

  // 应用激活的分词筛选胶囊（兼容搜索模式与当前目录局部筛选模式）
  let finalItems = preDomainFiltered;
  renderActiveSegmentChips();
  renderActiveTagChips();
  if (state.selectedSegments.size > 0) {
    const requiredKeys = Array.from(state.selectedSegments.keys());
    finalItems = finalItems.filter((n) => {
      if (!n.url) return false;
      const nodeSegKeys = new Set((n._segmentsMeta || []).map((s) => s.key));
      return requiredKeys.every((rk) => nodeSegKeys.has(rk));
    });
  }

  if (state.selectedTags.size > 0) {
    const requiredTags = Array.from(state.selectedTags.keys());
    finalItems = finalItems.filter(
      (n) => n.url && bookmarkMetaStore.hasAllTags(n.id, requiredTags)
    );
  }

  // 应用域名过滤
  const domainChip = document.getElementById("active-domain-chip");
  if (state.domainFilter) {
    finalItems = finalItems.filter(
      (n) => n.url && n._domainInfo?.rootDomain === state.domainFilter
    );
    domainChip.classList.remove("hidden");
    document.getElementById("active-domain-label").textContent = `域名：${state.domainFilter}`;
  } else {
    domainChip.classList.add("hidden");
  }

  if (state.searchQuery.trim() && state.lastSearchMetrics) {
    state.lastSearchMetrics.hitCount = finalItems.length;
    renderBreadcrumbs();
  }

  // 排序（搜索模式下 sortBy==='index' 保持 IndexedDB 相关性打分顺序）
  const effectiveSort =
    !state.searchQuery.trim() && state.viewType === "recent" && state.sortBy === "index"
      ? "date-desc"
      : state.sortBy;

  if (effectiveSort !== "index") {
    finalItems = [...finalItems].sort((a, b) => {
      // 文件夹默认排在前面便于浏览
      if (!a.url && b.url) return -1;
      if (a.url && !b.url) return 1;

      if (effectiveSort === "date-desc") {
        return (b.dateAdded || 0) - (a.dateAdded || 0);
      }
      if (effectiveSort === "date-asc") {
        return (a.dateAdded || 0) - (b.dateAdded || 0);
      }
      if (effectiveSort === "title-asc") {
        return (a.title || "").localeCompare(b.title || "", "zh-CN");
      }
      if (effectiveSort === "domain-asc") {
        const da = a._domainInfo?.rootDomain || "";
        const db = b._domainInfo?.rootDomain || "";
        return da.localeCompare(db) || (a.title || "").localeCompare(b.title || "", "zh-CN");
      }
      return 0;
    });
  }

  state.renderedItems = finalItems;
  renderItemCards(finalItems);
  syncSelectAllCheckbox();
}

function toggleSegmentFilter(key, displayWord) {
  const normKey = key.toLowerCase();
  if (state.selectedSegments.has(normKey)) {
    state.selectedSegments.delete(normKey);
  } else {
    state.selectedSegments.set(normKey, displayWord || key);
  }
  renderAll();
}

function renderUserTagsRail() {
  const listEl = document.getElementById("user-tag-cloud-list");
  const subtitleEl = document.getElementById("tags-rail-subtitle");
  if (!listEl || !subtitleEl) return;

  const kw = state.tagSearchFilter.trim().toLowerCase();
  let stats = bookmarkMetaStore.listTagStats();
  if (kw) {
    stats = stats.filter((item) => item.tag.toLowerCase().includes(kw));
  }

  subtitleEl.textContent =
    stats.length > 0
      ? `共 ${stats.length} 个本地标签 · 点击筛选（可叠加）`
      : "尚未添加本地标签：编辑书签或批量打标签后会出现在这里";

  listEl.innerHTML = "";
  if (stats.length === 0) {
    const empty = document.createElement("div");
    empty.className = "rail-empty-hint";
    empty.textContent = kw ? "没有匹配的本地标签" : "暂无本地标签";
    listEl.appendChild(empty);
    return;
  }

  for (const item of stats) {
    const key = item.tag.toLowerCase();
    const isActive = state.selectedTags.has(key);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `word-chip user-tag-chip-btn ${isActive ? "active" : ""}`;
    chip.title = `点击筛选带标签「${item.tag}」的书签`;
    const labelSpan = document.createElement("span");
    labelSpan.className = "word-chip-label";
    labelSpan.textContent = item.tag;
    const countSpan = document.createElement("span");
    countSpan.className = "word-chip-count";
    countSpan.textContent = String(item.count);
    chip.append(labelSpan, countSpan);
    chip.addEventListener("click", () => toggleUserTagFilter(item.tag));
    listEl.appendChild(chip);
  }
}

function renderActiveSegmentChips() {
  const wrap = document.getElementById("active-segment-chips");
  if (!wrap) return;
  wrap.innerHTML = "";

  for (const [key, word] of state.selectedSegments.entries()) {
    const chip = document.createElement("div");
    chip.className = "active-filter-chip seg-chip";
    const span = document.createElement("span");
    span.textContent = `分词：${word}`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.title = "移除此分词过滤";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => {
      state.selectedSegments.delete(key);
      renderAll();
    });
    chip.append(span, closeBtn);
    wrap.appendChild(chip);
  }
}

async function renderWordsRail(viewNodes, seq) {
  const listEl = document.getElementById("word-cloud-list");
  const subtitleEl = document.getElementById("words-rail-subtitle");
  if (!listEl || !subtitleEl) return;

  let words = [];
  const kw = state.wordSearchFilter.trim().toLowerCase();

  if (state.wordScope === "global") {
    words = await idbSearchEngine.queryHighFrequencyWords({
      keyword: kw,
      lang: state.wordLang,
      limit: 140
    });
    if (seq && seq !== state.querySeq) return;
    const totalUnique = idbSearchEngine.lastSyncStats.uniqueWords || words.length;
    subtitleEl.textContent = kw
      ? `匹配「${kw}」的高频分词：${words.length} 个`
      : `IndexedDB 全库共提炼 ${totalUnique} 个高频词（点击筛选）`;
  } else {
    const viewWords = aggregateWordFrequencies(viewNodes);
    words = viewWords
      .filter((item) => {
        if (state.wordLang !== "all" && item.lang !== state.wordLang) return false;
        if (kw && !item.key.includes(kw) && !item.word.toLowerCase().includes(kw)) {
          return false;
        }
        return true;
      })
      .slice(0, 140);
    subtitleEl.textContent = kw
      ? `当前视图匹配「${kw}」：${words.length} 个`
      : `当前视图共提炼 ${words.length} 个分词（点击筛选）`;
  }

  listEl.innerHTML = "";

  if (words.length === 0) {
    const empty = document.createElement("div");
    empty.style.padding = "20px 8px";
    empty.style.textAlign = "center";
    empty.style.color = "var(--text-muted)";
    empty.style.fontSize = "12.5px";
    empty.width = "100%";
    empty.textContent = kw
      ? `未找到包含「${kw}」的分词，试试其他关键词`
      : "暂无可用分词数据";
    listEl.appendChild(empty);
    return;
  }

  for (let i = 0; i < words.length; i++) {
    const item = words[i];
    const isActive = state.selectedSegments.has(item.key);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `word-chip ${isActive ? "active" : ""} ${
      i < 8 && item.count >= 2 ? "hot" : ""
    }`;
    chip.title = `点击筛选包含分词「${item.word}」的 ${item.count} 个书签（支持多词叠加）`;

    const labelSpan = document.createElement("span");
    labelSpan.className = "word-chip-label";
    labelSpan.textContent = item.word;

    const countSpan = document.createElement("span");
    countSpan.className = "word-chip-count";
    countSpan.textContent = String(item.count);

    chip.append(labelSpan, countSpan);
    chip.addEventListener("click", () => {
      // 若当前处于 2D 或 3D 语义空间模式，直接在星图/星系中丝滑变焦旋转飞行定位到该概念恒星！
      if (
        (state.viewType === "semantic-map" || state.viewType === "semantic-3d") &&
        !state.searchQuery.trim() &&
        state.selectedSegments.size === 0 &&
        getActiveSpaceMap()?.flyToWordKey(item.key)
      ) {
        return;
      }
      toggleSegmentFilter(item.key, item.word);
    });
    listEl.appendChild(chip);
  }
}

async function renderSearchSuggestDropdown() {
  const dropdown = document.getElementById("search-suggest-dropdown");
  const searchInput = document.getElementById("search-input");
  if (!dropdown || document.activeElement !== searchInput) {
    dropdown?.classList.add("hidden");
    return;
  }

  const rawVal = searchInput.value;
  const endsWithSpace = /\s$/.test(rawVal);
  const tokens = parseSearchQueryTokens(rawVal);
  const partialToken = !endsWithSpace && tokens.length > 0 ? tokens[tokens.length - 1] : "";

  const suggestions = await idbSearchEngine.queryHighFrequencyWords({
    keyword: partialToken,
    lang: "all",
    limit: 16
  });

  // 过滤掉已经在搜索框完整输入过的词
  const existingSet = new Set(endsWithSpace ? tokens : tokens.slice(0, -1));
  const candidates = suggestions.filter((s) => !existingSet.has(s.key));

  if (candidates.length === 0) {
    dropdown.classList.add("hidden");
    return;
  }

  dropdown.innerHTML = "";
  const header = document.createElement("div");
  header.className = "suggest-header";
  header.textContent = partialToken
    ? `💡 匹配「${partialToken}」的高频分词（点击补全检索）`
    : "🔥 IndexedDB 书签高频分词热榜（点击直接搜索，支持多词组合）";

  const chipsWrap = document.createElement("div");
  chipsWrap.className = "suggest-chips";

  for (const item of candidates) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "suggest-chip";
    btn.innerHTML = `<span>${escapeHtml(item.word)}</span><span class="suggest-chip-count">${item.count}</span>`;

    // 使用 mousedown 阻止输入框失焦收起面板，确保点击一触即达
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const prefixTokens = endsWithSpace ? tokens : tokens.slice(0, -1);
      const nextQuery = [...prefixTokens, item.word].join(" ") + " ";
      searchInput.value = nextQuery;
      state.searchQuery = nextQuery;
      document.getElementById("btn-clear-search").classList.remove("hidden");
      renderAll();
      renderSearchSuggestDropdown();
    });

    chipsWrap.appendChild(btn);
  }

  dropdown.append(header, chipsWrap);
  dropdown.classList.remove("hidden");
}

function renderDomainRail(nodes) {
  const domainListEl = document.getElementById("domain-list");
  const subtitleEl = document.getElementById("rail-subtitle");
  domainListEl.innerHTML = "";

  const counts = new Map();
  let bookmarkTotal = 0;

  for (const n of nodes) {
    if (!n.url) continue;
    bookmarkTotal += 1;
    const info = n._domainInfo || parseDomainInfo(n.url);
    const key = info.rootDomain;
    if (!counts.has(key)) {
      counts.set(key, { domain: key, label: info.label, count: 0 });
    }
    counts.get(key).count += 1;
  }

  const sorted = Array.from(counts.values()).sort((a, b) => b.count - a.count);
  const profiledDomains = sorted.filter((item) => Boolean(state.domainProfiles?.[item.domain.toLowerCase()])).length;
  subtitleEl.textContent =
    profiledDomains > 0
      ? `当前范围 ${bookmarkTotal} 条 · ${sorted.length} 个域名（已画像 ${profiledDomains}）`
      : `当前范围共 ${bookmarkTotal} 个书签 · ${sorted.length} 个域名`;

  if (profiledDomains > 0 && bookmarkTotal > 0) {
    const groupBtn = document.createElement("button");
    groupBtn.type = "button";
    groupBtn.className = "btn btn-secondary domain-profile-group-btn";
    groupBtn.textContent = "✨ 按画像分类一键建组";
    groupBtn.title = "按 LLM 识别的域名一级分类，将当前视图中的书签自动归类到对应文件夹";
    groupBtn.addEventListener("click", () => runGroupByDomainCategory(nodes));
    domainListEl.appendChild(groupBtn);
  }

  if (sorted.length === 0) {
    const empty = document.createElement("div");
    empty.style.padding = "20px 8px";
    empty.style.textAlign = "center";
    empty.style.color = "var(--text-muted)";
    empty.style.fontSize = "12.5px";
    empty.textContent = "当前列表暂无可统计的网页书签（进入包含书签的目录或切换「全部书签汇总」即可查看）";
    domainListEl.appendChild(empty);
    return;
  }

  const maxCount = sorted[0].count;

  for (const item of sorted) {
    const profile = state.domainProfiles?.[item.domain.toLowerCase()] || null;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `domain-row ${state.domainFilter === item.domain ? "active" : ""}`;

    const top = document.createElement("div");
    top.className = "domain-row-top";

    const nameSpan = document.createElement("span");
    nameSpan.className = "domain-row-name";
    nameSpan.textContent = item.label;
    nameSpan.title = profile?.summary
      ? `${item.label} (${item.domain})\n${profile.category ? "[" + profile.category + "] " : ""}${profile.siteType || ""}\n${profile.summary}`
      : `${item.label} (${item.domain})`;

    const countSpan = document.createElement("span");
    countSpan.className = "domain-row-count";
    countSpan.textContent = `${item.count}`;

    top.append(nameSpan, countSpan);

    const barTrack = document.createElement("div");
    barTrack.className = "domain-bar-track";
    const barFill = document.createElement("div");
    barFill.className = "domain-bar-fill";
    barFill.style.width = `${Math.max(8, Math.round((item.count / maxCount) * 100))}%`;
    barTrack.appendChild(barFill);

    if (profile && (profile.category || profile.siteType)) {
      const metaEl = document.createElement("div");
      metaEl.className = "domain-row-profile";
      const catText = profile.category ? `[${profile.category}] ` : "";
      metaEl.textContent = `${catText}${profile.siteType || ""}`.trim();
      metaEl.title = profile.summary || metaEl.textContent;
      btn.append(top, metaEl, barTrack);
    } else {
      btn.append(top, barTrack);
    }
    btn.addEventListener("click", () => {
      state.domainFilter = state.domainFilter === item.domain ? "" : item.domain;
      renderMainItemsAndDomainRail();
    });

    domainListEl.appendChild(btn);
  }
}

async function loadDomainProfilesStore() {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    try {
      const res = await chrome.storage.local.get([MCP_DOMAIN_PROFILES_KEY, MCP_PRIVACY_KEY]);
      const raw = res?.[MCP_DOMAIN_PROFILES_KEY];
      state.domainProfiles = raw && typeof raw === "object" ? raw : {};
      const priv = res?.[MCP_PRIVACY_KEY];
      state.privacyStore = {
        rootPolicies: priv?.rootPolicies && typeof priv.rootPolicies === "object" ? priv.rootPolicies : {},
        hostPolicies: priv?.hostPolicies && typeof priv.hostPolicies === "object" ? priv.hostPolicies : {},
        bookmarkPolicies: priv?.bookmarkPolicies && typeof priv.bookmarkPolicies === "object" ? priv.bookmarkPolicies : {}
      };
    } catch (_) {
      state.domainProfiles = {};
      state.privacyStore = { rootPolicies: {}, hostPolicies: {}, bookmarkPolicies: {} };
    }
  }
  rebuildTopbarCategoryFilter();
}

async function setBookmarkPrivacyOverride(bookmarkId, level) {
  await setBookmarksPrivacyBatch([bookmarkId], level);
}

async function setBookmarksPrivacyBatch(bookmarkIds, level) {
  if (!Array.isArray(bookmarkIds) || bookmarkIds.length === 0) return 0;
  if (typeof chrome === "undefined" || !chrome.storage?.local) return 0;
  const res = await chrome.storage.local.get(MCP_PRIVACY_KEY);
  const raw = res?.[MCP_PRIVACY_KEY];
  const store = {
    rootPolicies: raw?.rootPolicies && typeof raw.rootPolicies === "object" ? { ...raw.rootPolicies } : {},
    hostPolicies: raw?.hostPolicies && typeof raw.hostPolicies === "object" ? { ...raw.hostPolicies } : {},
    bookmarkPolicies: raw?.bookmarkPolicies && typeof raw.bookmarkPolicies === "object" ? { ...raw.bookmarkPolicies } : {}
  };
  let count = 0;
  for (const id of bookmarkIds) {
    if (!id) continue;
    if (!level || level === "default") {
      delete store.bookmarkPolicies[id];
    } else {
      store.bookmarkPolicies[id] = level;
    }
    count++;
  }
  state.privacyStore = store;
  await chrome.storage.local.set({ [MCP_PRIVACY_KEY]: store });
  renderItemCards(state.renderedItems);
  return count;
}

let openPrivacyMenuEl = null;

function closeOpenPrivacyMenu() {
  if (openPrivacyMenuEl) {
    openPrivacyMenuEl.remove();
    openPrivacyMenuEl = null;
  }
}

document.addEventListener("click", closeOpenPrivacyMenu);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeOpenPrivacyMenu();
});

function createBookmarkPrivacyControl(node) {
  const privacy = globalThis.BookmarkMcpPrivacy;
  if (!privacy || !node?.url) return null;

  const resolved = privacy.resolveBookmarkPolicy(node.url, state.privacyStore, node.id);
  const wrap = document.createElement("div");
  wrap.className = "bm-privacy-col";
  wrap.addEventListener("click", (e) => e.stopPropagation());

  if (resolved.reason === "private_address") {
    const badge = document.createElement("span");
    badge.className = "bm-privacy-locked";
    badge.textContent = "内网已屏蔽";
    badge.title = "内网/本地地址已由系统强制屏蔽，MCP 永远不可见、不可操作";
    wrap.appendChild(badge);
    return wrap;
  }

  const explicit = state.privacyStore?.bookmarkPolicies?.[node.id] || "";
  const activeKey = explicit || "default";
  const levelShort = {
    blocked: "隐藏",
    root_only: "主域",
    host_only: "子域",
    full_url: "全URL"
  };

  const inheritedResolved = privacy.resolveBookmarkPolicy(node.url, state.privacyStore, null);
  const inheritedText = levelShort[inheritedResolved.level] || "主域";
  const effectiveLevel = explicit || inheritedResolved.level;
  const effectiveText = levelShort[effectiveLevel] || "主域";

  const pill = document.createElement("button");
  pill.type = "button";
  pill.className = `bm-privacy-pill ${explicit ? "is-explicit" : "is-inherited"} eff-${effectiveLevel}`;
  pill.textContent = explicit ? `${effectiveLevel === "blocked" ? "🔒 " : ""}${effectiveText}` : `默认·${inheritedText}`;
  pill.title = explicit
    ? `单条锁定：${effectiveText}（点击切换或恢复默认）`
    : `继承域名规则：${inheritedText}（点击可单条切换权限）`;

  pill.addEventListener("click", (e) => {
    e.stopPropagation();
    const alreadyOpen = openPrivacyMenuEl && openPrivacyMenuEl.dataset.bmId === node.id;
    closeOpenPrivacyMenu();
    if (alreadyOpen) return;

    const menu = document.createElement("div");
    menu.className = "bm-privacy-popover mcp-seg-group";
    menu.dataset.bmId = node.id;
    menu.addEventListener("click", (ev) => ev.stopPropagation());

    const segs = [
      { value: "default", label: `默认(${inheritedText})`, effClass: `eff-${inheritedResolved.level}` },
      { value: "blocked", label: "隐藏" },
      { value: "root_only", label: "主域" },
      { value: "host_only", label: "子域" },
      { value: "full_url", label: "全URL" }
    ];

    for (const s of segs) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isActive = s.value === activeKey;
      btn.className = `mcp-seg-btn seg-${s.value}${s.effClass ? " " + s.effClass : ""}${isActive ? " active" : ""}`;
      btn.textContent = s.label;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeOpenPrivacyMenu();
        if (s.value !== activeKey) {
          setBookmarkPrivacyOverride(node.id, s.value);
        }
      });
      menu.appendChild(btn);
    }

    const rect = pill.getBoundingClientRect();
    menu.style.position = "fixed";
    menu.style.top = `${Math.min(rect.bottom + 4, window.innerHeight - 40)}px`;
    menu.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
    document.body.appendChild(menu);
    openPrivacyMenuEl = menu;
  });

  wrap.appendChild(pill);
  return wrap;
}

function rebuildTopbarCategoryFilter() {
  const sel = document.getElementById("filter-category");
  if (!sel) return;
  const prev = state.categoryFilter || "all";
  const counts = new Map();
  let profiledTotal = 0;

  for (const bm of state.allBookmarks) {
    const root = (bm._domainInfo?.rootDomain || parseDomainInfo(bm.url).rootDomain || "").toLowerCase();
    const cat = (state.domainProfiles?.[root]?.category || "").trim();
    if (cat) {
      profiledTotal++;
      counts.set(cat, (counts.get(cat) || 0) + 1);
    }
  }

  sel.innerHTML = `<option value="all">${profiledTotal > 0 ? `全部画像分类 (${counts.size})` : "全部画像分类"}</option>`;
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [cat, cnt] of sorted) {
    const opt = document.createElement("option");
    opt.value = cat;
    opt.textContent = `${cat} (${cnt})`;
    sel.appendChild(opt);
  }
  if (profiledTotal > 0 && state.allBookmarks.length > profiledTotal) {
    const opt = document.createElement("option");
    opt.value = "未分类";
    opt.textContent = `未分类 (${state.allBookmarks.length - profiledTotal})`;
    sel.appendChild(opt);
  }
  if (prev !== "all" && (counts.has(prev) || prev === "未分类")) {
    sel.value = prev;
  } else {
    state.categoryFilter = "all";
    sel.value = "all";
  }
}

async function runGroupByDomainCategory(nodes) {
  const candidates = (nodes || []).filter((n) => Boolean(n.url));
  const groups = new Map();
  for (const bm of candidates) {
    const root = (bm._domainInfo?.rootDomain || parseDomainInfo(bm.url).rootDomain || "").toLowerCase();
    const cat = (state.domainProfiles?.[root]?.category || "").trim();
    if (!cat) continue;
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(bm);
  }
  if (groups.size === 0) {
    showToast("当前范围没有带 LLM 域名画像分类的书签", "info");
    return;
  }

  const targetParentId = state.viewType === "folder" && state.currentFolderId ? state.currentFolderId : state.bookmarksBarId;
  const previewLines = Array.from(groups.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .map(([cat, list]) => `• ${cat}（${list.length} 条）`)
    .join("\n");

  if (!confirm(`将在当前目录按 LLM 域名画像分类创建/复用 ${groups.size} 个文件夹并移动书签：\n\n${previewLines}\n\n确认执行吗？`)) {
    return;
  }

  try {
    const parentNode = state.nodeById.get(targetParentId);
    const existingFolders = new Map();
    for (const child of parentNode?.children || []) {
      if (!child.url && child.title) {
        existingFolders.set(child.title.trim(), child.id);
      }
    }

    let movedCount = 0;
    for (const [cat, list] of groups.entries()) {
      let folderId = existingFolders.get(cat);
      if (!folderId) {
        const created = await BookmarkService.create({ parentId: targetParentId, title: cat });
        folderId = created.id;
        existingFolders.set(cat, folderId);
      }
      for (const bm of list) {
        if (bm.parentId !== folderId) {
          await BookmarkService.move(bm.id, { parentId: folderId });
          movedCount++;
        }
      }
    }

    await refreshTree();
    showToast(`已按画像分类整理 ${movedCount} 条书签到 ${groups.size} 个目录`, "success");
  } catch (err) {
    showToast(`按画像分类建组失败：${err?.message || err}`, "error");
  }
}

function renderItemCards(items) {
  const container = document.getElementById("items-container");
  container.innerHTML = "";
  container.className = state.layout === "grid" ? "items-grid" : "items-list";

  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = `
      <div style="font-size: 34px;">📭</div>
      <h3>当前视图下没有匹配的书签或文件夹</h3>
      <p>你可以点击右上角新建书签/文件夹，或清除上方的搜索与筛选条件。</p>
    `;
    container.appendChild(empty);
    return;
  }

  const showPathTag = Boolean(
    state.searchQuery.trim() || state.viewType !== "folder" || state.includeSubfolders
  );
  const canReorder = isReorderAllowed();

  for (const node of items) {
    const isFolder = !node.url;
    const isSelected = state.selectedIds.has(node.id);
    const isSystemRoot = BookmarkService.isSystemRootFolder(node);

    const card = document.createElement("div");
    card.className = `bm-item ${isSelected ? "selected" : ""}`;
    card.dataset.id = node.id;

    // 复选框（系统根目录不可勾选删除/移动）
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "bm-check";
    checkbox.checked = isSelected;
    checkbox.disabled = isSystemRoot;
    checkbox.addEventListener("click", (e) => {
      e.stopPropagation();
      handleItemCheck(node.id, checkbox.checked, e.shiftKey);
    });

    // 图标区（文件夹 SVG 或 书签 Favicon + 彩色首字母兜底）
    const iconBox = document.createElement("div");
    iconBox.className = `bm-icon-wrap ${isFolder ? "folder-icon-box" : ""}`;

    if (isFolder) {
      iconBox.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>`;
    } else {
      const info = node._domainInfo || parseDomainInfo(node.url);
      const badgeColor = getDomainBadgeColor(info.rootDomain);
      const renderAvatar = () => {
        iconBox.innerHTML = "";
        const avatar = document.createElement("div");
        avatar.className = "bm-letter-avatar";
        avatar.style.background = badgeColor;
        avatar.textContent = info.initial;
        iconBox.appendChild(avatar);
      };

      const faviconUrl = BookmarkService.getFaviconUrl(node.url, 32);
      if (faviconUrl) {
        const img = document.createElement("img");
        img.className = "bm-favicon";
        img.src = faviconUrl;
        img.alt = "";
        img.loading = "lazy";
        img.addEventListener("error", renderAvatar);
        iconBox.appendChild(img);
      } else {
        renderAvatar();
      }
    }

    // 主体信息区
    const mainArea = document.createElement("div");
    mainArea.className = "bm-main";

    const titleEl = document.createElement("div");
    titleEl.className = "bm-title";
    titleEl.innerHTML = highlightMatch(
      node.title || (isFolder ? "未命名文件夹" : node.url),
      state.searchQuery
    );
    titleEl.title = node.title || node.url || "";

    const subEl = document.createElement("div");
    subEl.className = "bm-sub";
    if (isFolder) {
      const childCount = (node.children || []).length;
      const subFolderCount = (node.children || []).filter((c) => !c.url).length;
      subEl.textContent =
        subFolderCount > 0
          ? `${childCount} 项（含 ${subFolderCount} 个子文件夹）`
          : `${childCount} 个书签`;
    } else {
      subEl.innerHTML = highlightMatch(node.url, state.searchQuery);
      subEl.title = node.url;
    }

    mainArea.append(titleEl, subEl);

    // 附加标签区（所属路径、重复提示、日期）
    const metaTags = document.createElement("div");
    metaTags.className = "bm-meta-tags";

    if (showPathTag && node._pathText) {
      const pathTag = document.createElement("span");
      pathTag.className = "bm-tag path-tag";
      pathTag.textContent = `📁 ${node._pathText}`;
      pathTag.title = `点击定位到所在目录：${node._pathText}`;
      pathTag.addEventListener("click", (e) => {
        e.stopPropagation();
        if (node.parentId && state.nodeById.has(node.parentId)) {
          jumpToFolder(node.parentId);
        }
      });
      metaTags.appendChild(pathTag);
    }

    if (!isFolder && state.duplicateUrlSet.has(node.url)) {
      const dupTag = document.createElement("span");
      dupTag.className = "bm-tag dup-tag";
      dupTag.textContent = "重复网址";
      metaTags.appendChild(dupTag);
    }

    // LLM 域名画像分类胶囊（点击可直接按该画像分类筛选）
    const rootKey = !isFolder ? (node._domainInfo?.rootDomain || "").toLowerCase() : "";
    const domainProfile = rootKey ? state.domainProfiles?.[rootKey] || null : null;
    const profileCategory = (domainProfile?.category || "").trim();
    if (!isFolder && profileCategory) {
      const catTag = document.createElement("span");
      const isActiveCat = state.categoryFilter === profileCategory;
      catTag.className = `bm-tag profile-cat-tag ${isActiveCat ? "active" : ""}`;
      const siteType = (domainProfile?.siteType || "").trim();
      const shortType = siteType && siteType !== profileCategory && siteType.length <= 12 ? ` · ${siteType}` : "";
      catTag.textContent = `✦ ${profileCategory}${shortType}`;
      catTag.title = [
        `画像分类：${profileCategory}`,
        siteType ? `网站类型：${siteType}` : "",
        domainProfile?.summary ? `简介：${domainProfile.summary}` : "",
        "点击按此画像分类筛选"
      ]
        .filter(Boolean)
        .join("\n");
      catTag.addEventListener("click", (e) => {
        e.stopPropagation();
        state.categoryFilter = state.categoryFilter === profileCategory ? "all" : profileCategory;
        const sel = document.getElementById("filter-category");
        if (sel) sel.value = state.categoryFilter;
        renderMainItemsAndDomainRail();
      });
      metaTags.appendChild(catTag);
    }

    // 本地用户标签（chrome.storage / localStorage 叠加层）
    const userMeta = node._meta || bookmarkMetaStore.get(node.id);
    const displayUserTags =
      !isFolder && Array.isArray(userMeta.tags)
        ? userMeta.tags.filter((t) => !profileCategory || t.toLowerCase() !== profileCategory.toLowerCase())
        : [];
    if (!isFolder && displayUserTags.length > 0) {
      for (const tag of displayUserTags.slice(0, 6)) {
        const userTag = document.createElement("span");
        const active = state.selectedTags.has(tag.toLowerCase());
        userTag.className = `bm-tag user-tag ${active ? "active" : ""}`;
        userTag.textContent = `#${tag}`;
        userTag.title = `本地标签「${tag}」· 点击筛选`;
        userTag.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleUserTagFilter(tag);
        });
        metaTags.appendChild(userTag);
      }
      if (displayUserTags.length > 6) {
        const more = document.createElement("span");
        more.className = "bm-tag user-tag";
        more.textContent = `+${displayUserTags.length - 6}`;
        metaTags.appendChild(more);
      }
    }

    if (!isFolder && userMeta.note) {
      const noteTag = document.createElement("span");
      noteTag.className = "bm-tag note-tag";
      noteTag.textContent = "备注";
      noteTag.title = userMeta.note;
      metaTags.appendChild(noteTag);
    }

    // 展示该书签提取出的前 3 个核心语义分词标签（点击可按该分词筛选同类书签）
    if (!isFolder && Array.isArray(node._segmentsMeta) && node._segmentsMeta.length > 0) {
      for (const seg of node._segmentsMeta.slice(0, 3)) {
        const segTag = document.createElement("span");
        segTag.className = `bm-tag seg-tag ${
          state.selectedSegments.has(seg.key) ? "active" : ""
        }`;
        segTag.textContent = `#${seg.display}`;
        segTag.title = `点击筛选包含分词「${seg.display}」的所有书签`;
        segTag.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleSegmentFilter(seg.key, seg.display);
        });
        metaTags.appendChild(segTag);
      }
    }

    if (node.dateAdded) {
      const dateTag = document.createElement("span");
      dateTag.className = "bm-tag";
      dateTag.textContent = formatShortDate(node.dateAdded);
      metaTags.appendChild(dateTag);
    }

    if (metaTags.childElementCount > 0) {
      mainArea.appendChild(metaTags);
    }

    mainArea.addEventListener("click", (e) => {
      if (isFolder) {
        jumpToFolder(node.id);
      } else {
        openBookmarkUrl(node.url, e.ctrlKey || e.metaKey);
      }
    });

    // 右侧快捷操作按钮组
    const actionsEl = document.createElement("div");
    actionsEl.className = "bm-actions";

    if (!isSystemRoot) {
      if (!isFolder) {
        const simBtn = createIconActionButton(
          "相似书签推荐 (语义空间余弦相似度)",
          `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>`,
          () => openSimilarBookmarksModal(node.id)
        );
        actionsEl.appendChild(simBtn);
      }
      const editBtn = createIconActionButton(
        "编辑",
        `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`,
        () => openEditModal({ mode: "edit", nodeId: node.id })
      );
      const moveBtn = createIconActionButton(
        "移动到其他文件夹",
        `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polyline points="12 11 16 15 12 19"/><line x1="8" y1="15" x2="16" y2="15"/></svg>`,
        () => openMoveModal([node.id])
      );
      const delBtn = createIconActionButton(
        "删除",
        `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>`,
        () => confirmAndDeleteNodes([node.id]),
        true
      );
      actionsEl.append(editBtn, moveBtn, delBtn);
    }

    const privacyControl = !isFolder ? createBookmarkPrivacyControl(node) : null;
    if (privacyControl && state.layout === "grid") {
      mainArea.appendChild(privacyControl);
      card.append(checkbox, iconBox, mainArea, actionsEl);
    } else if (privacyControl) {
      card.append(checkbox, iconBox, mainArea, privacyControl, actionsEl);
    } else {
      card.append(checkbox, iconBox, mainArea, actionsEl);
    }

    // 右键菜单
    card.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openContextMenu(e.clientX, e.clientY, node);
    });

    // 拖拽能力（支持多选批量拖拽、同目录前后插入排序与跨文件夹拖入）
    if (!isSystemRoot) {
      card.draggable = true;
      card.addEventListener("dragstart", (e) => {
        if (state.selectedIds.has(node.id) && state.selectedIds.size > 1) {
          state.dragIds = Array.from(state.selectedIds).filter(
            (id) => !BookmarkService.isSystemRootFolder(state.nodeById.get(id))
          );
        } else {
          state.dragIds = [node.id];
        }
        card.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", state.dragIds.join(","));
      });

      card.addEventListener("dragend", () => {
        card.classList.remove("dragging");
        state.dragIds = [];
        clearAllDropIndicators();
      });
    }

    bindCardDropBehavior(card, node, canReorder);

    container.appendChild(card);
  }
}

function createIconActionButton(title, svgHtml, onClick, isDanger = false) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `bm-act-btn ${isDanger ? "danger" : ""}`;
  btn.title = title;
  btn.innerHTML = svgHtml;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function jumpToFolder(folderId) {
  state.viewType = "folder";
  state.currentFolderId = folderId;
  state.selectedIds.clear();
  if (state.searchQuery) {
    state.searchQuery = "";
    document.getElementById("search-input").value = "";
    document.getElementById("btn-clear-search").classList.add("hidden");
  }
  // 展开沿途所有父文件夹
  let curr = state.nodeById.get(folderId);
  while (curr && curr.id !== "0") {
    state.expandedFolders.add(curr.id);
    curr = state.nodeById.get(curr.parentId);
  }
  savePrefs();
  renderAll();
}

function openBookmarkUrl(url, background = false) {
  if (!url) return;
  if (BookmarkService.isExtensionEnv() && chrome.tabs?.create) {
    chrome.tabs.create({ url, active: !background });
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

// ==================== 多选与批量操作 ====================

function handleItemCheck(nodeId, checked, shiftKey) {
  if (shiftKey && state.lastClickedCheckId && state.lastClickedCheckId !== nodeId) {
    const ids = state.renderedItems.map((n) => n.id);
    const start = ids.indexOf(state.lastClickedCheckId);
    const end = ids.indexOf(nodeId);
    if (start !== -1 && end !== -1) {
      const [lo, hi] = start < end ? [start, end] : [end, start];
      for (let i = lo; i <= hi; i++) {
        const item = state.renderedItems[i];
        if (BookmarkService.isSystemRootFolder(item)) continue;
        if (checked) state.selectedIds.add(item.id);
        else state.selectedIds.delete(item.id);
      }
    }
  } else {
    if (checked) state.selectedIds.add(nodeId);
    else state.selectedIds.delete(nodeId);
  }

  state.lastClickedCheckId = nodeId;
  renderItemCards(state.renderedItems);
  syncSelectAllCheckbox();
  renderBatchBar();
}

function syncSelectAllCheckbox() {
  const selectAllEl = document.getElementById("checkbox-select-all");
  const selectable = state.renderedItems.filter(
    (n) => !BookmarkService.isSystemRootFolder(n)
  );
  if (selectable.length === 0) {
    selectAllEl.checked = false;
    selectAllEl.indeterminate = false;
    return;
  }
  const selectedInView = selectable.filter((n) => state.selectedIds.has(n.id)).length;
  selectAllEl.checked = selectedInView === selectable.length;
  selectAllEl.indeterminate = selectedInView > 0 && selectedInView < selectable.length;
}

function renderBatchBar() {
  const bar = document.getElementById("batch-bar");
  const count = state.selectedIds.size;
  if (count === 0) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  document.getElementById("batch-count").textContent = String(count);
}

// ==================== 拖拽排序与跨目录移动 ====================

function clearAllDropIndicators() {
  document
    .querySelectorAll(".drop-before, .drop-after, .drop-inside")
    .forEach((el) => el.classList.remove("drop-before", "drop-after", "drop-inside"));
}

function bindFolderDropTarget(element, targetFolderId) {
  element.addEventListener("dragover", (e) => {
    if (!state.dragIds.length) return;
    if (!canMoveItemsToFolder(state.dragIds, targetFolderId)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    clearAllDropIndicators();
    element.classList.add("drop-inside");
  });

  element.addEventListener("dragleave", () => {
    element.classList.remove("drop-inside");
  });

  element.addEventListener("drop", async (e) => {
    e.preventDefault();
    element.classList.remove("drop-inside");
    const ids = [...state.dragIds];
    state.dragIds = [];
    if (!ids.length || !canMoveItemsToFolder(ids, targetFolderId)) return;

    const folder = state.nodeById.get(targetFolderId);
    const label = `移动 ${ids.length} 项到「${folder?.title || "目标文件夹"}」`;
    pushMoveHistory(ids, label);
    for (const id of ids) {
      await BookmarkService.move(id, { parentId: targetFolderId });
    }
    state.selectedIds.clear();
    showUndoableToast(`已将 ${ids.length} 项移动到「${folder?.title || "目标文件夹"}」`);
    await refreshTree();
  });
}

function computeDropZoneOnCard(e, card, targetNode, canReorder) {
  const isFolder = !targetNode.url;
  const rect = card.getBoundingClientRect();
  const ratio =
    state.layout === "grid"
      ? (e.clientX - rect.left) / Math.max(1, rect.width)
      : (e.clientY - rect.top) / Math.max(1, rect.height);

  if (!canReorder) {
    if (isFolder && canMoveItemsToFolder(state.dragIds, targetNode.id)) {
      return "inside";
    }
    return null;
  }

  if (isFolder) {
    if (ratio < 0.25) return "before";
    if (ratio > 0.75) return "after";
    return canMoveItemsToFolder(state.dragIds, targetNode.id) ? "inside" : null;
  }

  return ratio < 0.5 ? "before" : "after";
}

function bindCardDropBehavior(card, targetNode, canReorder) {
  card.addEventListener("dragover", (e) => {
    if (!state.dragIds.length) return;
    if (state.dragIds.includes(targetNode.id)) return;

    const zone = computeDropZoneOnCard(e, card, targetNode, canReorder);
    if (!zone) return;

    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    clearAllDropIndicators();
    card.classList.add(`drop-${zone}`);
  });

  card.addEventListener("dragleave", () => {
    card.classList.remove("drop-before", "drop-after", "drop-inside");
  });

  card.addEventListener("drop", async (e) => {
    e.preventDefault();
    const zone = computeDropZoneOnCard(e, card, targetNode, canReorder);
    clearAllDropIndicators();

    const ids = [...state.dragIds];
    state.dragIds = [];
    if (!zone || !ids.length || ids.includes(targetNode.id)) return;

    if (zone === "inside") {
      if (!canMoveItemsToFolder(ids, targetNode.id)) return;
      pushMoveHistory(ids, `移入文件夹「${targetNode.title || "未命名"}」`);
      for (const id of ids) {
        await BookmarkService.move(id, { parentId: targetNode.id });
      }
      state.selectedIds.clear();
      showUndoableToast(`已移入文件夹「${targetNode.title || "未命名"}」`);
      await refreshTree();
      return;
    }

    // 同目录或跨目录锚点精确重排（避免批量移动时索引漂移）
    const parentId = targetNode.parentId;
    if (!canMoveItemsToFolder(ids, parentId)) return;

    pushMoveHistory(ids, "调整书签排序");
    let anchorId = targetNode.id;
    const currentSide = zone; // 'before' | 'after'
    let didMove = false;

    for (const id of ids) {
      const freshTree = await BookmarkService.getTree();
      const parentFolder = findNodeInRawTree(freshTree[0], parentId);
      if (!parentFolder || !Array.isArray(parentFolder.children)) break;

      const anchorIdx = parentFolder.children.findIndex((c) => c.id === anchorId);
      if (anchorIdx === -1) break;

      const draggedIdx = parentFolder.children.findIndex((c) => c.id === id);
      const insertBeforeIndex = currentSide === "before" ? anchorIdx : anchorIdx + 1;

      const isNoOp =
        draggedIdx !== -1 &&
        (insertBeforeIndex === draggedIdx || insertBeforeIndex === draggedIdx + 1);

      if (!isNoOp) {
        await BookmarkService.move(id, { parentId, index: insertBeforeIndex });
        didMove = true;
      }

      if (currentSide === "after") {
        anchorId = id;
      }
    }

    if (!didMove) {
      OperationHistory.discardLast("调整书签排序");
      return;
    }

    showUndoableToast("已更新书签栏排序");
    await refreshTree();
  });
}

function findNodeInRawTree(root, id) {
  if (!root) return null;
  if (root.id === id) return root;
  if (Array.isArray(root.children)) {
    for (const c of root.children) {
      const found = findNodeInRawTree(c, id);
      if (found) return found;
    }
  }
  return null;
}

// ==================== 新建 / 编辑 / 删除 / 移动弹窗 ====================

function populateFolderSelect(selectEl, selectedFolderId, excludeNodeId = null) {
  selectEl.innerHTML = "";
  const rootChildren = state.tree[0]?.children || [];

  function walk(folder, depth) {
    if (excludeNodeId && isSelfOrDescendant(excludeNodeId, folder.id)) return;
    const opt = document.createElement("option");
    opt.value = folder.id;
    opt.textContent = `${"　".repeat(depth)}📁 ${folder.title || "未命名文件夹"}`;
    if (folder.id === selectedFolderId) opt.selected = true;
    selectEl.appendChild(opt);

    for (const child of folder.children || []) {
      if (!child.url) walk(child, depth + 1);
    }
  }

  for (const r of rootChildren) {
    walk(r, 0);
  }
}

function setEditMetaFieldsVisible(show) {
  const tagsGroup = document.getElementById("group-edit-tags");
  const noteGroup = document.getElementById("group-edit-note");
  tagsGroup?.classList.toggle("hidden", !show);
  noteGroup?.classList.toggle("hidden", !show);
  if (!show) {
    const tagsInput = document.getElementById("input-edit-tags");
    const noteInput = document.getElementById("input-edit-note");
    if (tagsInput) tagsInput.value = "";
    if (noteInput) noteInput.value = "";
    const suggest = document.getElementById("edit-tag-suggestions");
    if (suggest) suggest.innerHTML = "";
  }
}

function openEditModal({ mode, nodeId = null, defaultParentId = null }) {
  const modal = document.getElementById("modal-edit");
  const titleHeading = document.getElementById("modal-edit-title");
  const titleInput = document.getElementById("input-edit-title");
  const urlGroup = document.getElementById("group-edit-url");
  const urlInput = document.getElementById("input-edit-url");
  const parentGroup = document.getElementById("group-edit-parent");
  const parentSelect = document.getElementById("select-edit-parent");
  const tagsInput = document.getElementById("input-edit-tags");
  const noteInput = document.getElementById("input-edit-note");

  const activeParent =
    defaultParentId ||
    (state.viewType === "folder" ? state.currentFolderId : state.bookmarksBarId);

  state.editingContext = { mode, nodeId };

  if (mode === "create-bm") {
    titleHeading.textContent = "新建书签";
    titleInput.value = "";
    urlInput.value = "https://";
    urlInput.required = true;
    urlGroup.classList.remove("hidden");
    parentGroup.classList.remove("hidden");
    populateFolderSelect(parentSelect, activeParent);
    setEditMetaFieldsVisible(true);
    tagsInput.value = "";
    noteInput.value = "";
    renderTagSuggestionButtons(document.getElementById("edit-tag-suggestions"), (tag) =>
      appendTagToInput(tagsInput, tag)
    );
  } else if (mode === "create-folder") {
    titleHeading.textContent = "新建文件夹";
    titleInput.value = "";
    urlInput.value = "";
    urlInput.required = false;
    urlGroup.classList.add("hidden");
    parentGroup.classList.remove("hidden");
    populateFolderSelect(parentSelect, activeParent);
    setEditMetaFieldsVisible(false);
  } else if (mode === "edit" && nodeId) {
    const node = state.nodeById.get(nodeId);
    if (!node) return;
    const isFolder = !node.url;
    titleHeading.textContent = isFolder ? "编辑文件夹" : "编辑书签";
    titleInput.value = node.title || "";
    if (isFolder) {
      urlInput.value = "";
      urlInput.required = false;
      urlGroup.classList.add("hidden");
      setEditMetaFieldsVisible(false);
    } else {
      urlInput.value = node.url || "";
      urlInput.required = true;
      urlGroup.classList.remove("hidden");
      const meta = node._meta || bookmarkMetaStore.get(node.id);
      setEditMetaFieldsVisible(true);
      tagsInput.value = (meta.tags || []).join(", ");
      noteInput.value = meta.note || "";
      renderTagSuggestionButtons(document.getElementById("edit-tag-suggestions"), (tag) =>
        appendTagToInput(tagsInput, tag)
      );
    }
    parentGroup.classList.remove("hidden");
    populateFolderSelect(
      parentSelect,
      node.parentId,
      isFolder ? node.id : null
    );
  }

  modal.classList.remove("hidden");
  setTimeout(() => titleInput.focus(), 40);
}

async function handleEditFormSubmit(e) {
  e.preventDefault();
  const ctx = state.editingContext;
  if (!ctx) return;

  const title = document.getElementById("input-edit-title").value.trim();
  const url = document.getElementById("input-edit-url").value.trim();
  const targetParentId = document.getElementById("select-edit-parent").value;
  const tags = parseTagsInput(document.getElementById("input-edit-tags")?.value || "");
  const note = (document.getElementById("input-edit-note")?.value || "").trim();

  try {
    if (ctx.mode === "create-bm") {
      const created = await BookmarkService.create({ parentId: targetParentId, title, url });
      if (created?.id && (tags.length > 0 || note)) {
        await bookmarkMetaStore.set(created.id, { tags, note, url: created.url || url });
      }
      showToast("书签已添加到书签栏");
    } else if (ctx.mode === "create-folder") {
      const created = await BookmarkService.create({ parentId: targetParentId, title });
      state.expandedFolders.add(targetParentId);
      state.expandedFolders.add(created.id);
      savePrefs();
      showToast(`已新建文件夹「${title}」`);
    } else if (ctx.mode === "edit" && ctx.nodeId) {
      const node = state.nodeById.get(ctx.nodeId);
      if (node) {
        await BookmarkService.update(ctx.nodeId, {
          title,
          url: node.url ? url : undefined
        });
        if (targetParentId && targetParentId !== node.parentId) {
          await BookmarkService.move(ctx.nodeId, { parentId: targetParentId });
        }
        if (node.url) {
          await bookmarkMetaStore.set(ctx.nodeId, {
            tags,
            note,
            url: url || node.url
          });
        }
        showToast("已保存修改");
      }
    }

    closeModal("modal-edit");
    await refreshTree();
  } catch (err) {
    showToast(`操作失败：${err.message || err}`);
  }
}

function openBatchTagModal(ids) {
  const bookmarkIds = ids.filter((id) => Boolean(state.nodeById.get(id)?.url));
  if (bookmarkIds.length === 0) {
    showToast("请先勾选至少一个书签（文件夹不支持本地标签）");
    return;
  }
  state.batchTagTargetIds = bookmarkIds;
  document.getElementById("modal-batch-tag-title").textContent =
    `为 ${bookmarkIds.length} 个书签追加标签`;
  const input = document.getElementById("input-batch-tags");
  input.value = "";
  renderTagSuggestionButtons(document.getElementById("batch-tag-suggestions"), (tag) =>
    appendTagToInput(input, tag)
  );
  document.getElementById("modal-batch-tag").classList.remove("hidden");
  setTimeout(() => input.focus(), 40);
}

async function handleConfirmBatchTag() {
  const tags = parseTagsInput(document.getElementById("input-batch-tags").value);
  if (!tags.length) {
    showToast("请输入至少一个标签");
    return;
  }
  const ids = state.batchTagTargetIds.filter((id) => Boolean(state.nodeById.get(id)?.url));
  if (!ids.length) {
    closeModal("modal-batch-tag");
    return;
  }
  const urlById = new Map();
  for (const id of ids) {
    const node = state.nodeById.get(id);
    if (node?.url) urlById.set(id, node.url);
  }
  const changed = await bookmarkMetaStore.addTagsToMany(ids, tags, urlById);
  closeModal("modal-batch-tag");
  state.batchTagTargetIds = [];
  showToast(
    changed > 0
      ? `已为 ${changed} 个书签追加标签：${tags.join("、")}`
      : "所选书签已包含这些标签，无需更新"
  );
  await refreshTree();
}

async function confirmAndDeleteNodes(ids) {
  const validIds = ids.filter((id) => {
    const n = state.nodeById.get(id);
    return n && !BookmarkService.isSystemRootFolder(n);
  });
  if (validIds.length === 0) return;

  const hasNonEmptyFolder = validIds.some((id) => {
    const n = state.nodeById.get(id);
    return n && !n.url && (n.children?.length || 0) > 0;
  });

  const msg =
    validIds.length === 1
      ? `确定要删除「${state.nodeById.get(validIds[0])?.title || "该项"}」吗？${
          hasNonEmptyFolder ? "\n注意：文件夹内的所有子书签也会被一并删除！" : ""
        }`
      : `确定要批量删除选中的 ${validIds.length} 项吗？${
          hasNonEmptyFolder ? "\n其中包含非空文件夹，内部书签将被一并删除！" : ""
        }`;

  if (!window.confirm(msg)) return;

  // 若某个节点的父文件夹也在待删除列表中，跳过子节点避免重复报错
  const idSet = new Set(validIds);
  const topLevelDeleteIds = validIds.filter((id) => {
    let curr = state.nodeById.get(id);
    while (curr && curr.parentId) {
      if (idSet.has(curr.parentId)) return false;
      curr = state.nodeById.get(curr.parentId);
    }
    return true;
  });

  const restores = [];
  for (const id of topLevelDeleteIds) {
    const node = state.nodeById.get(id);
    if (node) {
      restores.push(snapshotSubtree(node));
    }
  }

  for (const id of topLevelDeleteIds) {
    const node = state.nodeById.get(id);
    if (node) {
      await BookmarkService.remove(id, !node.url);
    }
    state.selectedIds.delete(id);
  }

  const deleteLabel =
    topLevelDeleteIds.length === 1
      ? `删除「${restores[0]?.title || "该项"}」`
      : `批量删除 ${topLevelDeleteIds.length} 项`;
  OperationHistory.push({
    type: "delete",
    label: deleteLabel,
    restores
  });

  showUndoableToast(`已删除 ${topLevelDeleteIds.length} 项`);
  await refreshTree();
}

function openMoveModal(ids) {
  const movableIds = ids.filter((id) => {
    const n = state.nodeById.get(id);
    return n && !BookmarkService.isSystemRootFolder(n);
  });
  if (movableIds.length === 0) return;

  state.movingIds = movableIds;
  state.selectedMoveTargetId = state.bookmarksBarId;
  document.getElementById("modal-move-title").textContent = `移动 ${movableIds.length} 项到文件夹`;
  document.getElementById("move-folder-search").value = "";
  document.getElementById("input-quick-subfolder").value = "";
  renderMoveFolderList("");
  document.getElementById("modal-move").classList.remove("hidden");
}

function renderMoveFolderList(filterKeyword = "") {
  const listEl = document.getElementById("move-folder-list");
  listEl.innerHTML = "";
  const kw = filterKeyword.trim().toLowerCase();
  const rootChildren = state.tree[0]?.children || [];

  function walk(folder, depth) {
    if (!canMoveItemsToFolder(state.movingIds, folder.id)) return;

    const fullPath = [...(folder._pathTitles || []), folder.title || "未命名"].join(" / ");
    const matches =
      !kw ||
      (folder.title || "").toLowerCase().includes(kw) ||
      fullPath.toLowerCase().includes(kw);

    if (matches) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `move-folder-item ${
        state.selectedMoveTargetId === folder.id ? "selected" : ""
      }`;
      btn.style.paddingLeft = kw ? "10px" : `${10 + depth * 16}px`;
      btn.textContent = kw ? `📁 ${fullPath}` : `📁 ${folder.title || "未命名"}`;
      btn.addEventListener("click", () => {
        state.selectedMoveTargetId = folder.id;
        renderMoveFolderList(filterKeyword);
      });
      listEl.appendChild(btn);
    }

    for (const c of folder.children || []) {
      if (!c.url) walk(c, depth + 1);
    }
  }

  for (const r of rootChildren) {
    walk(r, 0);
  }
}

// ==================== 按网站域名智能归类弹窗 ====================

function openDomainGroupModal(preferredScope = null) {
  const scopeSelect = document.getElementById("select-domain-scope");
  if (preferredScope) {
    scopeSelect.value = preferredScope;
  } else if (state.selectedIds.size > 0) {
    scopeSelect.value = "selected";
  } else if (state.viewType === "folder") {
    scopeSelect.value = "current";
  } else {
    scopeSelect.value = "bar";
  }

  recomputeDomainPlanPreview();
  document.getElementById("modal-domain-group").classList.remove("hidden");
}

function getDomainGroupingContext() {
  const scope = document.getElementById("select-domain-scope").value;
  let targetParentFolderId =
    state.viewType === "folder" ? state.currentFolderId : state.bookmarksBarId;
  let bookmarks = [];

  if (scope === "selected") {
    bookmarks = Array.from(state.selectedIds)
      .map((id) => state.nodeById.get(id))
      .filter((n) => n && n.url);
    if (bookmarks.length > 0 && bookmarks[0].parentId) {
      targetParentFolderId = bookmarks[0].parentId;
    }
  } else if (scope === "bar") {
    targetParentFolderId = state.bookmarksBarId;
    const bar = state.nodeById.get(state.bookmarksBarId);
    bookmarks = (bar?.children || []).filter((n) => n.url);
  } else {
    const folder = state.nodeById.get(targetParentFolderId);
    bookmarks = (folder?.children || []).filter((n) => n.url);
  }

  const targetFolder = state.nodeById.get(targetParentFolderId);
  const existingSubfolders = (targetFolder?.children || []).filter((n) => !n.url);

  return { targetParentFolderId, targetFolder, bookmarks, existingSubfolders };
}

function recomputeDomainPlanPreview() {
  const minCount = Number(document.getElementById("select-domain-min").value) || 2;
  const singletonMode = document.getElementById("select-domain-singletons").value;
  const { targetParentFolderId, targetFolder, bookmarks, existingSubfolders } =
    getDomainGroupingContext();

  const plan = buildDomainGroupingPlan(bookmarks, {
    minCount,
    singletonMode,
    existingSubfolders
  });

  state.domainPlan = {
    targetParentFolderId,
    groups: plan.groups
  };

  const summaryEl = document.getElementById("domain-plan-summary");
  const listEl = document.getElementById("domain-plan-list");
  const execBtn = document.getElementById("btn-execute-domain-group");
  listEl.innerHTML = "";

  if (plan.groups.length === 0) {
    summaryEl.textContent =
      bookmarks.length === 0
        ? "所选范围内没有待整理的直属网页书签。"
        : `共有 ${bookmarks.length} 个书签，但没有满足阈值（≥ ${minCount} 个同域名）的分组。你可以将阈值调为「≥ 1 个」。`;
    execBtn.disabled = true;
    return;
  }

  execBtn.disabled = false;
  summaryEl.textContent = `将在「${
    targetFolder?.title || "书签栏"
  }」下整理 ${plan.totalAffected} 个书签到 ${plan.groups.length} 个分类文件夹中${
    plan.keptSingletonsCount > 0
      ? `（另有 ${plan.keptSingletonsCount} 个独立域名书签保留原位）`
      : ""
  }。你可以直接修改下方文件夹名称：`;

  plan.groups.forEach((group) => {
    const row = document.createElement("div");
    row.className = "plan-row";

    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = group.selected;
    check.addEventListener("change", () => {
      group.selected = check.checked;
    });

    const folderInput = document.createElement("input");
    folderInput.type = "text";
    folderInput.className = "plan-folder-input";
    folderInput.value = group.folderName;
    folderInput.addEventListener("input", () => {
      group.folderName = folderInput.value.trim() || group.domain;
    });

    const meta = document.createElement("div");
    meta.className = "plan-domain-meta";
    meta.textContent = `${group.domain} · 包含 ${group.bookmarks.length} 个书签`;
    meta.title = group.bookmarks.map((b) => b.title).join("\n");

    const statusBadge = document.createElement("span");
    statusBadge.className = `plan-badge ${group.existingFolderId ? "reuse" : ""}`;
    statusBadge.textContent = group.existingFolderId ? "合并至已有同名目录" : "新建目录";

    row.append(check, folderInput, meta, statusBadge);
    listEl.appendChild(row);
  });
}

async function executeDomainGrouping() {
  if (!state.domainPlan) return;
  const { targetParentFolderId, groups } = state.domainPlan;
  const selectedGroups = groups.filter((g) => g.selected && g.bookmarks.length > 0);
  if (selectedGroups.length === 0) {
    showToast("请至少勾选一个要归类的域名分组");
    return;
  }

  const targetFolder = state.nodeById.get(targetParentFolderId);
  const existingByName = new Map();
  for (const sub of targetFolder?.children || []) {
    if (!sub.url && sub.title) {
      existingByName.set(sub.title.trim().toLowerCase(), sub.id);
    }
  }

  const bookmarkIds = selectedGroups.flatMap((g) => g.bookmarks.map((b) => b.id));
  const moveOrigins = captureMoveOrigins(bookmarkIds, state.nodeById);
  const createdFolderIds = [];

  let movedTotal = 0;
  let createdFolders = 0;

  for (const group of selectedGroups) {
    const cleanTitle = (group.folderName || group.domain).trim();
    const key = cleanTitle.toLowerCase();
    let destFolderId = existingByName.get(key) || null;

    if (!destFolderId) {
      const created = await BookmarkService.create({
        parentId: targetParentFolderId,
        title: cleanTitle
      });
      destFolderId = created.id;
      existingByName.set(key, destFolderId);
      state.expandedFolders.add(targetParentFolderId);
      createdFolderIds.push(created.id);
      createdFolders += 1;
    }

    for (const bm of group.bookmarks) {
      await BookmarkService.move(bm.id, { parentId: destFolderId });
      movedTotal += 1;
    }
  }

  OperationHistory.push({
    type: "organize",
    label: `按域名归类 ${movedTotal} 个书签`,
    moves: moveOrigins,
    removes: createdFolderIds
  });

  state.selectedIds.clear();
  savePrefs();
  closeModal("modal-domain-group");
  showUndoableToast(
    `归类完成：已整理 ${movedTotal} 个书签（新建 ${createdFolders} 个文件夹）`
  );
  await refreshTree();
}

// ==================== 书签备份导出与恢复弹窗 ====================

function openBackupModal() {
  state.parsedBackup = null;
  document.getElementById("backup-export-summary").textContent =
    `当前共有 ${state.allBookmarks.length} 个书签、${state.allFolders.length} 个文件夹，支持完整导出与跨浏览器恢复。`;
  document.getElementById("backup-file-label").textContent =
    "点击选择或拖拽 .json / .html 备份文件到此处";
  document.getElementById("input-backup-file").value = "";
  document.getElementById("backup-import-options").classList.add("hidden");

  populateFolderSelect(
    document.getElementById("select-import-target"),
    state.bookmarksBarId
  );

  document.getElementById("modal-backup").classList.remove("hidden");
}

async function handleBackupFileSelected(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = parseBackupContent(text, file.name);
    state.parsedBackup = parsed;

    document.getElementById("backup-file-label").textContent = `已加载文件：${file.name}`;
    document.getElementById("backup-parsed-info").textContent =
      `成功解析 ${parsed.format} 备份：识别到 ${parsed.stats.bookmarks} 个书签，${parsed.stats.folders} 个文件夹。`;
    document.getElementById("backup-import-options").classList.remove("hidden");
  } catch (err) {
    state.parsedBackup = null;
    document.getElementById("backup-import-options").classList.add("hidden");
    showToast(err.message || "解析备份文件失败");
  }
}

async function handleExecuteImport() {
  if (!state.parsedBackup) return;
  const targetFolderId = document.getElementById("select-import-target").value;
  const mode = document.getElementById("select-import-mode").value;
  const btn = document.getElementById("btn-execute-import");

  btn.disabled = true;
  btn.textContent = "正在导入恢复中...";

  try {
    const result = await restoreBookmarks(
      BookmarkService,
      state.parsedBackup.roots,
      { targetFolderId, mode }
    );
    state.expandedFolders.add(targetFolderId);
    if (result.containerId) state.expandedFolders.add(result.containerId);
    savePrefs();
    closeModal("modal-backup");
    showToast(
      `导入完成：新增 ${result.createdBookmarks} 个书签、${result.createdFolders} 个文件夹${
        result.skippedDuplicates > 0 ? `（跳过 ${result.skippedDuplicates} 个重复项）` : ""
      }`
    );
    await refreshTree();
  } catch (err) {
    showToast(`导入出错：${err.message || err}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "开始执行导入恢复";
  }
}

// ==================== 右键上下文菜单 ====================

function openContextMenu(x, y, node) {
  const menu = document.getElementById("context-menu");
  menu.innerHTML = "";
  const isFolder = !node.url;
  const isSystemRoot = BookmarkService.isSystemRootFolder(node);

  const addItem = (label, onClick, isDanger = false) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `ctx-item ${isDanger ? "danger" : ""}`;
    btn.textContent = label;
    btn.addEventListener("click", () => {
      hideContextMenu();
      onClick();
    });
    menu.appendChild(btn);
  };

  const addDivider = () => {
    const d = document.createElement("div");
    d.className = "ctx-divider";
    menu.appendChild(d);
  };

  if (isFolder) {
    addItem("打开此文件夹", () => jumpToFolder(node.id));
    addItem("在此新建书签...", () =>
      openEditModal({ mode: "create-bm", defaultParentId: node.id })
    );
    addItem("在此新建子文件夹...", () =>
      openEditModal({ mode: "create-folder", defaultParentId: node.id })
    );
    const directBookmarks = (node.children || []).filter((c) => c.url);
    if (directBookmarks.length > 0) {
      addItem(`打开文件夹内全部书签 (${directBookmarks.length})`, () => {
        if (
          directBookmarks.length > 10 &&
          !window.confirm(`确定要同时打开 ${directBookmarks.length} 个网页标签页吗？`)
        ) {
          return;
        }
        directBookmarks.forEach((b, i) => openBookmarkUrl(b.url, i > 0));
      });
    }
  } else {
    addItem("在新标签页打开", () => openBookmarkUrl(node.url, false));
    addItem("在后台标签页打开", () => openBookmarkUrl(node.url, true));
    addItem("🧭 查看相似书签 (语义空间)", () => openSimilarBookmarksModal(node.id));
    addItem("复制网址链接", async () => {
      await navigator.clipboard.writeText(node.url);
      showToast("已复制书签网址到剪贴板");
    });
    addItem("编辑本地标签 / 备注...", () =>
      openEditModal({ mode: "edit", nodeId: node.id })
    );
    if (node.parentId && (state.searchQuery || state.viewType !== "folder")) {
      addItem("跳转到所在文件夹", () => jumpToFolder(node.parentId));
    }
  }

  if (!isSystemRoot) {
    addDivider();
    addItem(isFolder ? "重命名 / 移动..." : "编辑书签...", () =>
      openEditModal({ mode: "edit", nodeId: node.id })
    );
    addItem("移动到其他文件夹...", () => openMoveModal([node.id]));
    addDivider();
    addItem("删除", () => confirmAndDeleteNodes([node.id]), true);
  }

  menu.classList.remove("hidden");
  const menuRect = menu.getBoundingClientRect();
  const posX = Math.min(x, window.innerWidth - menuRect.width - 10);
  const posY = Math.min(y, window.innerHeight - menuRect.height - 10);
  menu.style.left = `${Math.max(8, posX)}px`;
  menu.style.top = `${Math.max(8, posY)}px`;
}

function hideContextMenu() {
  document.getElementById("context-menu").classList.add("hidden");
}

function closeModal(modalId) {
  document.getElementById(modalId)?.classList.add("hidden");
}

// ==================== 语义空间四大核心交互（星图 / 近邻扩展 / 相似书签 / 语义建组） ====================

/**
 * 1. 搜索与分词的「语义空间近邻词扩展推荐条」
 */
async function renderSemanticExpansionBar(seq) {
  const bar = document.getElementById("semantic-expansion-bar");
  const chipsWrap = document.getElementById("semantic-expansion-chips");
  if (!bar || !chipsWrap) return;

  const queryTokens = parseSearchQueryTokens(state.searchQuery);
  const activeSegKeys = Array.from(state.selectedSegments.keys());
  const seeds = [...queryTokens, ...activeSegKeys];

  if (seeds.length === 0) {
    bar.classList.add("hidden");
    return;
  }

  const neighbors = await idbSearchEngine.querySemanticNeighborWords(seeds, 10);
  if (seq !== state.querySeq) return;

  if (neighbors.length === 0) {
    bar.classList.add("hidden");
    return;
  }

  chipsWrap.innerHTML = "";
  for (const nb of neighbors) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `sem-exp-chip ${nb.hop === 1 ? "direct" : ""}`;
    const pct = Math.round(nb.score * 100);
    btn.title =
      nb.hop === 1
        ? `一阶直接共现近邻词（语义关联度 ${pct}%）· 点击扩展检索`
        : `经由「${nb.bridgeWord}」推导出的二阶潜在语义近邻词（关联度 ${pct}%）· 点击切换检索`;
    btn.innerHTML = `<span>${escapeHtml(nb.word)}</span><span class="sem-exp-score">${pct}%</span>`;

    btn.addEventListener("click", () => {
      if (state.searchQuery.trim()) {
        // 搜索模式下点击关联词直接切换到该关联词或组合检索
        const searchInput = document.getElementById("search-input");
        searchInput.value = nb.word;
        state.searchQuery = nb.word;
        document.getElementById("btn-clear-search").classList.remove("hidden");
        renderAll();
      } else {
        toggleSegmentFilter(nb.key, nb.word);
      }
    });

    chipsWrap.appendChild(btn);
  }

  bar.classList.remove("hidden");
}

/**
 * 2. 交互式 2D 语义空间星图渲染、框选建组、语义寻路与连续跳转检查器
 */
async function renderSemanticStarMap() {
  const stageEl = document.getElementById("semantic-map-stage");
  const canvas2d = document.getElementById("semantic-canvas");
  const canvas3d = document.getElementById("semantic-canvas-3d");
  const inspector = document.getElementById("map-node-inspector");
  const tooltip = document.getElementById("map-hover-tooltip");
  const btnAutoRotate = document.getElementById("btn-map-autorotate");
  const btnBackdrop = document.getElementById("btn-map-backdrop");
  const is3D = state.viewType === "semantic-3d";

  document.getElementById("btn-dim-2d").classList.toggle("active", !is3D);
  document.getElementById("btn-dim-3d").classList.toggle("active", is3D);
  btnAutoRotate.classList.toggle("hidden", !is3D);
  btnBackdrop.classList.toggle("hidden", !is3D);

  btnAutoRotate.classList.toggle("active-pill", state.autoRotate3D);
  btnAutoRotate.setAttribute("aria-pressed", String(state.autoRotate3D));
  btnBackdrop.classList.toggle("active-pill", state.cosmos3D);
  btnBackdrop.setAttribute("aria-pressed", String(state.cosmos3D));
  stageEl.classList.toggle("cosmos-3d", is3D && state.cosmos3D);

  canvas2d.classList.toggle("hidden", is3D);
  canvas3d.classList.toggle("hidden", !is3D);

  const sharedCallbacks = {
    onSelectNode: (node, neighbors, hasBackHistory) => {
      if (!node) {
        inspector.classList.add("hidden");
        return;
      }
      renderMapInspector(node, neighbors, hasBackHistory);
    },
    onActivateNode: (node) => {
      if (node.kind === "word") {
        state.viewType = "all";
        state.selectedSegments.clear();
        state.selectedSegments.set(node.rawKey, node.label);
        tooltip.classList.add("hidden");
        renderAll();
      } else if (node.kind === "bookmark" && node.url) {
        openBookmarkUrl(node.url, false);
      }
    },
    onLassoSelection: (payload) => {
      handleMapLassoSelection(payload);
    },
    onPathResult: (pathInfo) => {
      renderMapPathBanner(pathInfo);
    },
    onHoverTooltip: (hit, cx, cy) => {
      if (!hit) {
        tooltip.classList.add("hidden");
        return;
      }
      tooltip.innerHTML =
        hit.kind === "word"
          ? `<strong>#${escapeHtml(hit.label)}</strong> · 关联 ${hit.count} 条书签<br/><span style="opacity:0.75">拖拽可弹性牵引星系 · 单击查看邻域 · 双击切列表</span>`
          : `<strong>${escapeHtml(hit.label)}</strong><br/><span style="opacity:0.75">${escapeHtml(hit.domain || hit.url)} · 双击直接打开</span>`;
      tooltip.classList.remove("hidden");
      const tx = Math.min(cx + 14, window.innerWidth - 300);
      const ty = Math.min(cy + 14, window.innerHeight - 80);
      tooltip.style.left = `${tx}px`;
      tooltip.style.top = `${ty}px`;
    }
  };

  const snapshot = await idbSearchEngine.getSemanticGraphSnapshot();

  if (is3D) {
    if (!state.map3dInstance) {
      state.map3dInstance = new SemanticSpace3DView(canvas3d, sharedCallbacks);
    }
    state.map3dInstance.setAutoRotate(state.autoRotate3D);
    state.map3dInstance.setCosmosBackdrop(state.cosmos3D);
    state.map3dInstance.setActive(true);
    state.map3dInstance.setGraphData(snapshot);
  } else {
    state.map3dInstance?.setActive(false);
    if (!state.mapInstance) {
      state.mapInstance = new SemanticMapView(canvas2d, sharedCallbacks);
    }
    state.mapInstance.setGraphData(snapshot);
  }
}

async function handleMapLassoSelection(payload) {
  const bar = document.getElementById("map-lasso-bar");
  const summaryEl = document.getElementById("map-lasso-summary");
  const inputEl = document.getElementById("input-lasso-folder");

  if (!payload) {
    state.currentLassoBookmarkIds = [];
    bar.classList.add("hidden");
    return;
  }

  const bmIdSet = new Set(payload.bookmarkIds || []);
  // 若用户框选了概念恒星但当时在「纯概念词」投影模式，自动纳入这些概念词关联的书签！
  if (bmIdSet.size === 0 && payload.wordKeys?.length > 0) {
    for (const wk of payload.wordKeys) {
      const ids = await idbSearchEngine.queryBookmarkIdsBySegments([wk]);
      ids.forEach((id) => bmIdSet.add(id));
    }
  }

  state.currentLassoBookmarkIds = Array.from(bmIdSet).filter((id) => state.nodeById.has(id));
  if (state.currentLassoBookmarkIds.length === 0) {
    bar.classList.add("hidden");
    return;
  }

  summaryEl.textContent = `⬚ 已圈选 ${state.currentLassoBookmarkIds.length} 个空间关联书签`;
  inputEl.value = payload.suggestedName || "语义框选主题组";
  bar.classList.remove("hidden");
}

function renderMapPathBanner(pathInfo) {
  const banner = document.getElementById("map-path-banner");
  const chainEl = document.getElementById("map-path-chain");
  if (!pathInfo) {
    banner.classList.add("hidden");
    return;
  }

  chainEl.innerHTML = "";
  if (pathInfo.status === "waiting_target") {
    chainEl.innerHTML = `<span>🎯 起点：<strong>${escapeHtml(
      pathInfo.startNode.label
    )}</strong> —— 请在星图中点击另一个目标节点探测语义桥梁路径</span>`;
  } else if (pathInfo.status === "unreachable") {
    chainEl.innerHTML = `<span>⚠️ <strong>${escapeHtml(
      pathInfo.startNode.label
    )}</strong> 与 <strong>${escapeHtml(
      pathInfo.endNode.label
    )}</strong> 在当前连线密度阈值下暂无连通路径（可调低顶部「连线密度」滑块重试）</span>`;
  } else if (pathInfo.status === "found") {
    const label = document.createElement("span");
    label.textContent = `🔗 发现 ${pathInfo.nodes.length - 1} 跳语义关联路径：`;
    chainEl.appendChild(label);

    pathInfo.nodes.forEach((n, idx) => {
      if (idx > 0) {
        const arrow = document.createElement("span");
        arrow.textContent = "──►";
        arrow.style.color = "var(--text-muted)";
        chainEl.appendChild(arrow);
      }
      const pill = document.createElement("span");
      pill.className = "path-step-pill";
      pill.textContent = `${n.kind === "word" ? "#" : "🔖 "}${
        n.label.length > 14 ? `${n.label.slice(0, 14)}…` : n.label
      }`;
      pill.title = "点击飞行聚焦到此路径节点";
      pill.addEventListener("click", () => {
        getActiveSpaceMap()?.flyToNodeId(n.id);
      });
      chainEl.appendChild(pill);
    });
  }

  banner.classList.remove("hidden");
}

function renderMapInspector(node, neighbors, hasBackHistory = false) {
  const inspector = document.getElementById("map-node-inspector");
  inspector.innerHTML = "";

  const topRow = document.createElement("div");
  topRow.className = "inspector-top-row";

  if (hasBackHistory) {
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "link-btn";
    backBtn.textContent = "← 返回上一节点";
    backBtn.addEventListener("click", () => getActiveSpaceMap()?.navigateBack());
    topRow.appendChild(backBtn);
  } else {
    topRow.appendChild(document.createElement("span"));
  }

  const pinBtn = document.createElement("button");
  pinBtn.type = "button";
  pinBtn.className = "link-btn";
  pinBtn.textContent = node.pinned ? "📌 已锁定位置" : "📍 锁定坐标";
  pinBtn.addEventListener("click", () => {
    node.pinned = !node.pinned;
    pinBtn.textContent = node.pinned ? "📌 已锁定位置" : "📍 锁定坐标";
    getActiveSpaceMap()?.render();
  });
  topRow.appendChild(pinBtn);

  const title = document.createElement("h4");
  title.className = "inspector-title";
  title.textContent =
    node.kind === "word" ? `🔥 概念恒星：${node.label}` : `🔖 书签：${node.label}`;

  const sub = document.createElement("div");
  sub.className = "inspector-sub";
  sub.textContent =
    node.kind === "word"
      ? `出现在 ${node.count} 条书签中 · 点击下方邻居可连续飞行巡航`
      : `${node.domain || node.url} · 点击下方邻居可飞行跳转`;

  const nbList = document.createElement("div");
  nbList.className = "inspector-neighbors";
  for (const nb of neighbors.slice(0, 10)) {
    const row = document.createElement("div");
    row.className = "inspector-nb-item clickable";
    row.title = "点击丝滑飞行定位到此关联节点";
    const left = document.createElement("span");
    left.textContent = `${nb.node.kind === "word" ? "#" : "📄 "}${nb.node.label}`;
    left.style.overflow = "hidden";
    left.style.textOverflow = "ellipsis";
    left.style.whiteSpace = "nowrap";

    const right = document.createElement("span");
    right.style.color = "var(--primary)";
    right.style.fontWeight = "600";
    right.style.flexShrink = "0";
    right.textContent = `${
      nb.edgeType === "word-diffused" ? "二阶 " : ""
    }${Math.round(nb.weight * 100)}%`;

    row.append(left, right);
    row.addEventListener("click", () => {
      getActiveSpaceMap()?.flyToNodeId(nb.node.id);
    });
    nbList.appendChild(row);
  }

  const btnRow = document.createElement("div");
  btnRow.style.display = "flex";
  btnRow.style.flexWrap = "wrap";
  btnRow.style.gap = "6px";
  btnRow.style.marginTop = "4px";

  if (node.kind === "word") {
    const filterBtn = document.createElement("button");
    filterBtn.type = "button";
    filterBtn.className = "btn btn-sm btn-primary";
    filterBtn.textContent = "在列表中查看书签";
    filterBtn.addEventListener("click", () => {
      state.viewType = "all";
      state.selectedSegments.clear();
      state.selectedSegments.set(node.rawKey, node.label);
      renderAll();
    });

    const archiveStarBtn = document.createElement("button");
    archiveStarBtn.type = "button";
    archiveStarBtn.className = "btn btn-sm btn-secondary";
    archiveStarBtn.textContent = "📁 归档为文件夹";
    archiveStarBtn.title = `将包含「${node.label}」的所有书签一键移入书签栏同名文件夹`;
    archiveStarBtn.addEventListener("click", async () => {
      const ids = await idbSearchEngine.queryBookmarkIdsBySegments([node.rawKey]);
      if (!ids.length) return;
      if (
        !window.confirm(
          `确定在「书签栏」下创建/复用文件夹「${node.label}」并归入对应的 ${ids.length} 条书签吗？`
        )
      ) {
        return;
      }
      await createFolderAndMoveIds(node.label, ids);
    });

    btnRow.append(filterBtn, archiveStarBtn);
  } else {
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn btn-sm btn-primary";
    openBtn.textContent = "打开网页";
    openBtn.addEventListener("click", () => openBookmarkUrl(node.url, false));

    const simBtn = document.createElement("button");
    simBtn.type = "button";
    simBtn.className = "btn btn-sm btn-secondary";
    simBtn.textContent = "相似书签";
    simBtn.addEventListener("click", () => openSimilarBookmarksModal(node.rawId));

    const locateBtn = document.createElement("button");
    locateBtn.type = "button";
    locateBtn.className = "btn btn-sm btn-secondary";
    locateBtn.textContent = "所在目录";
    locateBtn.addEventListener("click", () => {
      const bm = state.nodeById.get(node.rawId);
      if (bm?.parentId) jumpToFolder(bm.parentId);
    });

    btnRow.append(openBtn, simBtn, locateBtn);
  }

  inspector.append(topRow, title, sub, nbList, btnRow);
  inspector.classList.remove("hidden");
}

async function createFolderAndMoveIds(folderTitle, bookmarkIds) {
  const bar = state.nodeById.get(state.bookmarksBarId);
  const existing = (bar?.children || []).find(
    (c) => !c.url && (c.title || "").trim().toLowerCase() === folderTitle.trim().toLowerCase()
  );
  const movableIds = bookmarkIds.filter((id) => state.nodeById.has(id));
  const moveOrigins = captureMoveOrigins(movableIds, state.nodeById);
  const createdFolderIds = [];

  let targetFolder = existing;
  if (!targetFolder) {
    targetFolder = await BookmarkService.create({
      parentId: state.bookmarksBarId,
      title: folderTitle.trim() || "星图主题组"
    });
    createdFolderIds.push(targetFolder.id);
  }

  for (const id of movableIds) {
    await BookmarkService.move(id, { parentId: targetFolder.id });
  }

  OperationHistory.push({
    type: "organize",
    label: `归档 ${movableIds.length} 条至「${targetFolder.title}」`,
    moves: moveOrigins,
    removes: createdFolderIds
  });

  state.expandedFolders.add(state.bookmarksBarId);
  savePrefs();
  showUndoableToast(`已将 ${movableIds.length} 条书签归档至「${targetFolder.title}」`);
  await refreshTree();
}

/**
 * 3. 单条书签「相似书签发现」(More Like This - 余弦相似度)
 */
async function openSimilarBookmarksModal(bookmarkId) {
  const targetNode = state.nodeById.get(bookmarkId);
  if (!targetNode || !targetNode.url) return;

  const profile = await idbSearchEngine.getBookmarkSemanticProfile(bookmarkId);
  const targetBox = document.getElementById("similar-target-box");
  const listEl = document.getElementById("similar-results-list");
  targetBox.innerHTML = "";
  listEl.innerHTML = "";

  const targetTitle = document.createElement("div");
  targetTitle.style.fontWeight = "700";
  targetTitle.textContent = `目标书签：${targetNode.title || targetNode.url}`;

  const vecRow = document.createElement("div");
  vecRow.className = "similar-vec-row";
  const topVecEntries = Object.entries(profile.vector || {}).slice(0, 8);
  for (const [term, w] of topVecEntries) {
    const pill = document.createElement("span");
    pill.className = "similar-vec-pill";
    pill.textContent = `${term} (${w.toFixed(2)})`;
    vecRow.appendChild(pill);
  }
  targetBox.append(targetTitle, vecRow);

  const sims = (profile.similarBookmarks || [])
    .map((item) => ({
      ...item,
      bm: state.nodeById.get(item.id)
    }))
    .filter((x) => x.bm);

  if (sims.length === 0) {
    const empty = document.createElement("div");
    empty.style.padding = "24px";
    empty.style.textAlign = "center";
    empty.style.color = "var(--text-muted)";
    empty.textContent = "当前全库中暂无与该书签具有显著语义重叠的其他书签。";
    listEl.appendChild(empty);
  } else {
    for (const item of sims) {
      const row = document.createElement("div");
      row.className = "similar-bm-row";

      const info = document.createElement("div");
      info.className = "similar-bm-info";

      const titleLink = document.createElement("div");
      titleLink.className = "similar-bm-title";
      titleLink.textContent = item.bm.title || item.bm.url;
      titleLink.addEventListener("click", () => openBookmarkUrl(item.bm.url, false));

      const meta = document.createElement("div");
      meta.className = "similar-bm-meta";

      const folderSpan = document.createElement("span");
      folderSpan.style.cursor = "pointer";
      folderSpan.style.color = "var(--primary)";
      folderSpan.textContent = `📁 ${item.bm._pathText || "书签栏"}`;
      folderSpan.addEventListener("click", () => {
        closeModal("modal-similar");
        if (item.bm.parentId) jumpToFolder(item.bm.parentId);
      });

      const sharedSpan = document.createElement("span");
      sharedSpan.textContent = `共鸣特征词：${(item.sharedWords || []).join("、")}`;

      meta.append(folderSpan, sharedSpan);
      info.append(titleLink, meta);

      const badge = document.createElement("div");
      badge.className = "sim-score-badge";
      badge.textContent = `余弦相似 ${Math.round(item.score * 100)}%`;

      row.append(info, badge);
      listEl.appendChild(row);
    }
  }

  document.getElementById("modal-similar").classList.remove("hidden");
}

/**
 * 4. 按语义空间聚类自动建组（跨不同网站合并同主题书签）
 */
function openSemanticClusterModal(preferredScope = null) {
  const scopeSelect = document.getElementById("select-sem-scope");
  if (preferredScope) {
    scopeSelect.value = preferredScope;
  } else if (state.selectedIds.size > 0) {
    scopeSelect.value = "selected";
  } else if (state.viewType === "folder") {
    scopeSelect.value = "current";
  } else {
    scopeSelect.value = "bar";
  }

  recomputeSemanticClusterPreview();
  document.getElementById("modal-semantic-cluster").classList.remove("hidden");
}

function recomputeSemanticClusterPreview() {
  const scope = document.getElementById("select-sem-scope").value;
  const granularity = document.getElementById("select-sem-granularity").value;
  const minClusterSize = Number(document.getElementById("select-sem-min").value) || 2;

  let targetParentFolderId =
    state.viewType === "folder" ? state.currentFolderId : state.bookmarksBarId;
  let bookmarks = [];

  if (scope === "selected") {
    bookmarks = Array.from(state.selectedIds)
      .map((id) => state.nodeById.get(id))
      .filter((n) => n && n.url);
    if (bookmarks.length > 0 && bookmarks[0].parentId) {
      targetParentFolderId = bookmarks[0].parentId;
    }
  } else if (scope === "bar") {
    targetParentFolderId = state.bookmarksBarId;
    const bar = state.nodeById.get(state.bookmarksBarId);
    bookmarks = (bar?.children || []).filter((n) => n.url);
  } else {
    const folder = state.nodeById.get(targetParentFolderId);
    bookmarks = (folder?.children || []).filter((n) => n.url);
  }

  const targetFolder = state.nodeById.get(targetParentFolderId);
  const existingSubfolders = (targetFolder?.children || []).filter((n) => !n.url);

  const plan = buildSemanticClusteringPlan(
    bookmarks,
    idbSearchEngine.bookmarkSemanticCache,
    { granularity, minClusterSize, existingSubfolders }
  );

  state.semanticClusterPlan = {
    targetParentFolderId,
    groups: plan.groups
  };

  const summaryEl = document.getElementById("sem-cluster-summary");
  const listEl = document.getElementById("sem-cluster-list");
  const execBtn = document.getElementById("btn-execute-sem-cluster");
  listEl.innerHTML = "";

  if (plan.groups.length === 0) {
    summaryEl.textContent =
      bookmarks.length < minClusterSize
        ? "所选范围内的直属网页书签数量不足，请选择包含更多书签的范围。"
        : "在当前聚类粒度下未发现满足最小数量的相似主题簇，可尝试切换为「宽泛大领域（≥ 16%）」。";
    execBtn.disabled = true;
    return;
  }

  execBtn.disabled = false;
  summaryEl.textContent = `基于语义向量相似度，将在「${
    targetFolder?.title || "书签栏"
  }」下把 ${plan.totalAffected} 个书签聚合成 ${plan.groups.length} 个跨站点主题文件夹${
    plan.unclusteredCount > 0 ? `（另有 ${plan.unclusteredCount} 个独立书签保留原位）` : ""
  }：`;

  for (const group of plan.groups) {
    const row = document.createElement("div");
    row.className = "plan-row";

    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = group.selected;
    check.addEventListener("change", () => {
      group.selected = check.checked;
    });

    const folderInput = document.createElement("input");
    folderInput.type = "text";
    folderInput.className = "plan-folder-input";
    folderInput.value = group.folderName;
    folderInput.addEventListener("input", () => {
      group.folderName = folderInput.value.trim() || "语义主题组";
    });

    const meta = document.createElement("div");
    meta.className = "plan-domain-meta";
    meta.textContent = `${group.bookmarks.length} 个书签 · 跨越 ${group.domainCount} 个域名 · 核心词: ${group.keywords.join("/")}`;
    meta.title = group.bookmarks.map((b) => `• ${b.title} (${b._domainInfo?.rootDomain})`).join("\n");

    const badge = document.createElement("span");
    badge.className = `plan-badge ${group.existingFolderId ? "reuse" : ""}`;
    badge.textContent = group.existingFolderId ? "合并同名目录" : "新建主题组";

    row.append(check, folderInput, meta, badge);
    listEl.appendChild(row);
  }
}

async function executeSemanticClustering() {
  if (!state.semanticClusterPlan) return;
  const { targetParentFolderId, groups } = state.semanticClusterPlan;
  const selectedGroups = groups.filter((g) => g.selected && g.bookmarks.length > 0);
  if (selectedGroups.length === 0) {
    showToast("请至少勾选一个要创建的语义主题簇");
    return;
  }

  const targetFolder = state.nodeById.get(targetParentFolderId);
  const existingByName = new Map();
  for (const sub of targetFolder?.children || []) {
    if (!sub.url && sub.title) {
      existingByName.set(sub.title.trim().toLowerCase(), sub.id);
    }
  }

  const bookmarkIds = selectedGroups.flatMap((g) => g.bookmarks.map((b) => b.id));
  const moveOrigins = captureMoveOrigins(bookmarkIds, state.nodeById);
  const createdFolderIds = [];

  let movedTotal = 0;
  let createdCount = 0;

  for (const group of selectedGroups) {
    const cleanTitle = (group.folderName || "语义主题组").trim();
    const key = cleanTitle.toLowerCase();
    let destFolderId = existingByName.get(key) || null;

    if (!destFolderId) {
      const created = await BookmarkService.create({
        parentId: targetParentFolderId,
        title: cleanTitle
      });
      destFolderId = created.id;
      existingByName.set(key, destFolderId);
      state.expandedFolders.add(targetParentFolderId);
      createdFolderIds.push(created.id);
      createdCount += 1;
    }

    for (const bm of group.bookmarks) {
      await BookmarkService.move(bm.id, { parentId: destFolderId });
      movedTotal += 1;
    }
  }

  OperationHistory.push({
    type: "organize",
    label: `按语义建组 ${movedTotal} 个书签`,
    moves: moveOrigins,
    removes: createdFolderIds
  });

  state.selectedIds.clear();
  savePrefs();
  closeModal("modal-semantic-cluster");
  showUndoableToast(
    `语义聚类完成：已整理 ${movedTotal} 个书签至 ${createdCount} 个新主题组`
  );
  await refreshTree();
}

// ==================== 全局事件绑定 ====================

function bindEvents() {
  // 手动点击顶栏 IndexedDB 徽标可立即重建全量索引
  document.getElementById("btn-idb-status").addEventListener("click", async () => {
    const stats = await syncIndexedDBIndex();
    if (stats) {
      showToast(
        `IndexedDB 索引已重建：${stats.bookmarks} 书签 / ${stats.folders} 目录 / ${stats.tokenEntries} 词条 (${stats.syncDurationMs}ms)`
      );
    }
  });

  // 非扩展环境下展示演示提示条
  if (!BookmarkService.isExtensionEnv()) {
    document.getElementById("demo-banner").classList.remove("hidden");
    document.getElementById("btn-reset-demo").addEventListener("click", async () => {
      BookmarkService.resetMockData();
      showToast("已重置本地演示书签数据");
      await refreshTree();
    });
  }

  // 搜索与高频分词联想下拉
  const searchInput = document.getElementById("search-input");
  const clearSearchBtn = document.getElementById("btn-clear-search");
  const suggestDropdown = document.getElementById("search-suggest-dropdown");

  searchInput.addEventListener("focus", () => {
    renderSearchSuggestDropdown();
  });

  searchInput.addEventListener("blur", () => {
    setTimeout(() => suggestDropdown.classList.add("hidden"), 120);
  });

  searchInput.addEventListener("input", () => {
    state.searchQuery = searchInput.value;
    clearSearchBtn.classList.toggle("hidden", !state.searchQuery);
    renderAll();
    renderSearchSuggestDropdown();
  });

  clearSearchBtn.addEventListener("click", () => {
    state.searchQuery = "";
    searchInput.value = "";
    clearSearchBtn.classList.add("hidden");
    searchInput.focus();
    renderAll();
    renderSearchSuggestDropdown();
  });

  // 右侧三模面板切换与高频分词 / 本地标签检索过滤
  const tabWords = document.getElementById("tab-rail-words");
  const tabTags = document.getElementById("tab-rail-tags");
  const tabDomains = document.getElementById("tab-rail-domains");
  const panelWords = document.getElementById("rail-panel-words");
  const panelTags = document.getElementById("rail-panel-tags");
  const panelDomains = document.getElementById("rail-panel-domains");

  function setRailTab(tab) {
    state.railTab = tab;
    tabWords.classList.toggle("active", tab === "words");
    tabTags.classList.toggle("active", tab === "tags");
    tabDomains.classList.toggle("active", tab === "domains");
    panelWords.classList.toggle("hidden", tab !== "words");
    panelTags.classList.toggle("hidden", tab !== "tags");
    panelDomains.classList.toggle("hidden", tab !== "domains");
    if (tab === "tags") renderUserTagsRail();
  }

  tabWords.addEventListener("click", () => setRailTab("words"));
  tabTags.addEventListener("click", () => setRailTab("tags"));
  tabDomains.addEventListener("click", () => setRailTab("domains"));

  document.getElementById("input-word-filter").addEventListener("input", (e) => {
    state.wordSearchFilter = e.target.value;
    renderMainItemsAndDomainRail();
  });

  document.getElementById("input-tag-filter").addEventListener("input", (e) => {
    state.tagSearchFilter = e.target.value;
    renderUserTagsRail();
  });

  document.getElementById("select-word-scope").addEventListener("change", (e) => {
    state.wordScope = e.target.value;
    renderAll();
  });

  document.getElementById("select-word-lang").addEventListener("change", (e) => {
    state.wordLang = e.target.value;
    renderMainItemsAndDomainRail();
  });

  document.getElementById("filter-time").addEventListener("change", (e) => {
    state.timeFilter = e.target.value;
    renderMainItemsAndDomainRail();
  });

  document.getElementById("filter-type").addEventListener("change", (e) => {
    state.typeFilter = e.target.value;
    renderMainItemsAndDomainRail();
  });

  const filterCategoryEl = document.getElementById("filter-category");
  if (filterCategoryEl) {
    filterCategoryEl.addEventListener("change", (e) => {
      state.categoryFilter = e.target.value;
      renderMainItemsAndDomainRail();
    });
  }

  const filterPrivacyEl = document.getElementById("filter-privacy");
  if (filterPrivacyEl) {
    filterPrivacyEl.addEventListener("change", (e) => {
      state.privacyFilter = e.target.value;
      renderMainItemsAndDomainRail();
    });
  }

  document.getElementById("btn-clear-domain").addEventListener("click", () => {
    state.domainFilter = "";
    renderMainItemsAndDomainRail();
  });

  document.getElementById("sort-select").addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    renderMainItemsAndDomainRail();
  });

  // 布局与主题切换
  document.getElementById("btn-view-grid").addEventListener("click", () => {
    state.layout = "grid";
    savePrefs();
    applyThemeAndLayout();
  });

  document.getElementById("btn-view-list").addEventListener("click", () => {
    state.layout = "list";
    savePrefs();
    applyThemeAndLayout();
  });

  document.getElementById("btn-toggle-rail").addEventListener("click", () => {
    state.railCollapsed = !state.railCollapsed;
    savePrefs();
    applyThemeAndLayout();
  });

  document.getElementById("btn-toggle-theme").addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    savePrefs();
    applyThemeAndLayout();
    getActiveSpaceMap()?.render();
  });

  // 左侧智能视图导航
  document.querySelectorAll("#smart-views .nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.smart;
      state.selectedIds.clear();
      if (state.searchQuery) {
        state.searchQuery = "";
        searchInput.value = "";
        clearSearchBtn.classList.add("hidden");
      }
      if (target === "bar") {
        state.viewType = "folder";
        state.currentFolderId = state.bookmarksBarId;
      } else {
        state.viewType = target;
      }
      renderAll();
    });
  });

  // 展开/收起全部目录树
  document.getElementById("btn-expand-collapse-all").addEventListener("click", (e) => {
    if (state.expandedFolders.size > 2) {
      state.expandedFolders = new Set([state.bookmarksBarId]);
      e.target.textContent = "展开全部";
    } else {
      state.allFolders.forEach((f) => state.expandedFolders.add(f.id));
      e.target.textContent = "收起全部";
    }
    savePrefs();
    renderFolderTree();
  });

  // 全选框
  document.getElementById("checkbox-select-all").addEventListener("change", (e) => {
    const checked = e.target.checked;
    for (const item of state.renderedItems) {
      if (BookmarkService.isSystemRootFolder(item)) continue;
      if (checked) state.selectedIds.add(item.id);
      else state.selectedIds.delete(item.id);
    }
    renderItemCards(state.renderedItems);
    renderBatchBar();
  });

  // 批量操作栏按钮
  document.getElementById("btn-batch-clear").addEventListener("click", () => {
    state.selectedIds.clear();
    renderItemCards(state.renderedItems);
    syncSelectAllCheckbox();
    renderBatchBar();
  });

  document.getElementById("btn-batch-move").addEventListener("click", () => {
    openMoveModal(Array.from(state.selectedIds));
  });

  document.getElementById("btn-batch-tag").addEventListener("click", () => {
    openBatchTagModal(Array.from(state.selectedIds));
  });

  document.getElementById("btn-confirm-batch-tag").addEventListener("click", () => {
    handleConfirmBatchTag();
  });

  document.getElementById("input-batch-tags").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleConfirmBatchTag();
    }
  });

  document.getElementById("btn-batch-domain").addEventListener("click", () => {
    openDomainGroupModal("selected");
  });

  document.getElementById("btn-batch-semantic").addEventListener("click", () => {
    openSemanticClusterModal("selected");
  });

  document.getElementById("btn-batch-open").addEventListener("click", () => {
    const urls = Array.from(state.selectedIds)
      .map((id) => state.nodeById.get(id))
      .filter((n) => n && n.url)
      .map((n) => n.url);
    if (urls.length === 0) {
      showToast("所选项中没有可打开的网页书签");
      return;
    }
    if (
      urls.length > 10 &&
      !window.confirm(`确定要同时打开选中的 ${urls.length} 个网页吗？`)
    ) {
      return;
    }
    urls.forEach((u, idx) => openBookmarkUrl(u, idx > 0));
  });

  document.getElementById("btn-batch-delete").addEventListener("click", () => {
    confirmAndDeleteNodes(Array.from(state.selectedIds));
  });

  // 顶部高频操作按钮
  document.getElementById("btn-new-bookmark").addEventListener("click", () =>
    openEditModal({ mode: "create-bm" })
  );
  document.getElementById("btn-new-folder").addEventListener("click", () =>
    openEditModal({ mode: "create-folder" })
  );
  document.getElementById("btn-domain-organize").addEventListener("click", () =>
    openDomainGroupModal()
  );
  document.getElementById("btn-semantic-cluster").addEventListener("click", () =>
    openSemanticClusterModal()
  );
  document.getElementById("btn-rail-organize").addEventListener("click", () =>
    openDomainGroupModal()
  );
  document.getElementById("btn-backup").addEventListener("click", openBackupModal);

  // 2D / 3D 语义空间维度一键切换与空间操控事件绑定
  document.getElementById("btn-dim-2d").addEventListener("click", () => {
    if (state.viewType !== "semantic-map") {
      state.viewType = "semantic-map";
      renderAll();
    }
  });

  document.getElementById("btn-dim-3d").addEventListener("click", () => {
    if (state.viewType !== "semantic-3d") {
      state.viewType = "semantic-3d";
      renderAll();
    }
  });

  const btnAutoRotate = document.getElementById("btn-map-autorotate");
  btnAutoRotate.addEventListener("click", () => {
    const next = !state.autoRotate3D;
    state.autoRotate3D = next;
    btnAutoRotate.classList.toggle("active-pill", next);
    btnAutoRotate.setAttribute("aria-pressed", String(next));
    state.map3dInstance?.setAutoRotate(next);
    savePrefs();
  });

  const btnBackdrop = document.getElementById("btn-map-backdrop");
  btnBackdrop.addEventListener("click", () => {
    const next = !state.cosmos3D;
    state.cosmos3D = next;
    btnBackdrop.classList.toggle("active-pill", next);
    btnBackdrop.setAttribute("aria-pressed", String(next));
    document.getElementById("semantic-map-stage").classList.toggle("cosmos-3d", next);
    state.map3dInstance?.setCosmosBackdrop(next);
    savePrefs();
  });

  const setMapToolActive = (mode) => {
    const mapBtns = {
      explore: document.getElementById("btn-map-tool-explore"),
      lasso: document.getElementById("btn-map-tool-lasso"),
      path: document.getElementById("btn-map-tool-path")
    };
    Object.entries(mapBtns).forEach(([k, b]) => b.classList.toggle("active", k === mode));
    state.mapInstance?.setInteractionMode(mode);
    state.map3dInstance?.setInteractionMode(mode);
    if (mode === "path") {
      renderMapPathBanner({
        status: "waiting_target",
        startNode: { label: "（请点击第 1 个节点作为起点）" }
      });
    } else {
      document.getElementById("map-path-banner").classList.add("hidden");
    }
  };

  document
    .getElementById("btn-map-tool-explore")
    .addEventListener("click", () => setMapToolActive("explore"));
  document
    .getElementById("btn-map-tool-lasso")
    .addEventListener("click", () => setMapToolActive("lasso"));
  document
    .getElementById("btn-map-tool-path")
    .addEventListener("click", () => setMapToolActive("path"));

  const spotlightInput = document.getElementById("input-map-spotlight");
  spotlightInput.addEventListener("input", () => {
    getActiveSpaceMap()?.setSpotlightQuery(spotlightInput.value);
  });
  spotlightInput.addEventListener("keydown", (e) => {
    const activeMap = getActiveSpaceMap();
    if (e.key === "Enter" && activeMap) {
      const hits = activeMap.setSpotlightQuery(spotlightInput.value);
      if (hits.length > 0) {
        activeMap.flyToNodeId(hits[0].id);
      } else {
        showToast("当前空间视图中未匹配到该关键词节点");
      }
    }
  });

  document.getElementById("select-map-mode").addEventListener("change", (e) => {
    state.mapInstance?.setDisplayMode(e.target.value);
    state.map3dInstance?.setDisplayMode(e.target.value);
  });

  document.getElementById("range-map-threshold").addEventListener("input", (e) => {
    const val = Number(e.target.value);
    document.getElementById("label-map-threshold").textContent = `${Math.round(val * 100)}%`;
    state.mapInstance?.setMinEdgeWeight(val);
    state.map3dInstance?.setMinEdgeWeight(val);
  });

  const btnPhysics = document.getElementById("btn-map-physics");
  btnPhysics.addEventListener("click", () => {
    const next = !btnPhysics.classList.contains("active-pill");
    btnPhysics.classList.toggle("active-pill", next);
    state.mapInstance?.setPhysicsEnabled(next);
    state.map3dInstance?.setPhysicsEnabled(next);
  });

  const btnNebula = document.getElementById("btn-map-nebula");
  btnNebula.addEventListener("click", () => {
    const next = !btnNebula.classList.contains("active-pill");
    btnNebula.classList.toggle("active-pill", next);
    state.mapInstance?.setShowNebulae(next);
    state.map3dInstance?.setShowNebulae(next);
  });

  document.getElementById("btn-map-zoom-in").addEventListener("click", () => {
    getActiveSpaceMap()?.zoomBy(1.25);
  });
  document.getElementById("btn-map-zoom-out").addEventListener("click", () => {
    getActiveSpaceMap()?.zoomBy(0.8);
  });
  document.getElementById("btn-map-fit").addEventListener("click", () => {
    getActiveSpaceMap()?.fitToScreen(true);
  });
  document.getElementById("btn-map-reheat").addEventListener("click", () => {
    getActiveSpaceMap()?.reheatPhysics(0.85);
  });

  document.getElementById("btn-clear-path").addEventListener("click", () => {
    setMapToolActive("explore");
  });

  // 空间框选动作条按钮
  document.getElementById("btn-lasso-create-folder").addEventListener("click", async () => {
    if (!state.currentLassoBookmarkIds.length) return;
    const folderName =
      document.getElementById("input-lasso-folder").value.trim() || "星图框选主题组";
    const ids = [...state.currentLassoBookmarkIds];
    getActiveSpaceMap()?.clearLasso();
    await createFolderAndMoveIds(folderName, ids);
  });

  document.getElementById("btn-lasso-move").addEventListener("click", () => {
    if (!state.currentLassoBookmarkIds.length) return;
    openMoveModal([...state.currentLassoBookmarkIds]);
  });

  document.getElementById("btn-lasso-open").addEventListener("click", () => {
    const urls = state.currentLassoBookmarkIds
      .map((id) => state.nodeById.get(id)?.url)
      .filter(Boolean);
    if (!urls.length) return;
    if (urls.length > 10 && !window.confirm(`确定同时打开框选的 ${urls.length} 个网页吗？`)) {
      return;
    }
    urls.forEach((u, i) => openBookmarkUrl(u, i > 0));
  });

  document.getElementById("btn-lasso-cancel").addEventListener("click", () => {
    getActiveSpaceMap()?.clearLasso();
  });

  // 按语义空间自动聚类弹窗控制
  ["select-sem-scope", "select-sem-granularity", "select-sem-min"].forEach((id) => {
    document.getElementById(id).addEventListener("change", recomputeSemanticClusterPreview);
  });
  document
    .getElementById("btn-execute-sem-cluster")
    .addEventListener("click", executeSemanticClustering);

  // 编辑表单提交
  document.getElementById("form-edit").addEventListener("submit", handleEditFormSubmit);

  // 移动弹窗交互
  document.getElementById("move-folder-search").addEventListener("input", (e) => {
    renderMoveFolderList(e.target.value);
  });

  document.getElementById("btn-create-quick-subfolder").addEventListener("click", async () => {
    const input = document.getElementById("input-quick-subfolder");
    const name = input.value.trim();
    if (!name || !state.selectedMoveTargetId) return;
    const created = await BookmarkService.create({
      parentId: state.selectedMoveTargetId,
      title: name
    });
    input.value = "";
    await refreshTree();
    state.selectedMoveTargetId = created.id;
    renderMoveFolderList(document.getElementById("move-folder-search").value);
    showToast(`已新建子文件夹「${name}」`);
  });

  document.getElementById("btn-confirm-move").addEventListener("click", async () => {
    if (!state.selectedMoveTargetId || !state.movingIds.length) return;
    const dest = state.nodeById.get(state.selectedMoveTargetId);
    const movingIds = [...state.movingIds];
    pushMoveHistory(
      movingIds,
      `移动 ${movingIds.length} 项到「${dest?.title || "目标目录"}」`
    );
    for (const id of movingIds) {
      await BookmarkService.move(id, { parentId: state.selectedMoveTargetId });
    }
    state.selectedIds.clear();
    closeModal("modal-move");
    showUndoableToast(
      `已将 ${movingIds.length} 项移动到「${dest?.title || "目标目录"}」`
    );
    await refreshTree();
  });

  // 域名归类弹窗交互
  ["select-domain-scope", "select-domain-min", "select-domain-singletons"].forEach((id) => {
    document.getElementById(id).addEventListener("change", recomputeDomainPlanPreview);
  });
  document
    .getElementById("btn-execute-domain-group")
    .addEventListener("click", executeDomainGrouping);

  // 备份导出与导入恢复交互
  document.getElementById("btn-export-json").addEventListener("click", () => {
    const fileData = serializeBookmarksToJson(state.tree);
    triggerFileDownload(fileData);
    showToast(`已导出 ${fileData.filename}`);
  });

  document.getElementById("btn-export-html").addEventListener("click", () => {
    const fileData = serializeBookmarksToHtml(state.tree);
    triggerFileDownload(fileData);
    showToast(`已导出通用书签文件 ${fileData.filename}`);
  });

  const fileInput = document.getElementById("input-backup-file");
  const dropzone = document.getElementById("backup-dropzone");

  fileInput.addEventListener("change", () => {
    if (fileInput.files?.[0]) {
      handleBackupFileSelected(fileInput.files[0]);
    }
  });

  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => {
    dropzone.classList.remove("dragover");
  });
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    if (e.dataTransfer.files?.[0]) {
      handleBackupFileSelected(e.dataTransfer.files[0]);
    }
  });

  document
    .getElementById("btn-execute-import")
    .addEventListener("click", handleExecuteImport);

  // 通用关闭弹窗与右键菜单
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });

  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.classList.add("hidden");
    });
  });

  document.addEventListener("click", hideContextMenu);

  // 全局键盘快捷键（/ 或 Ctrl+K 聚焦搜索框，Ctrl/⌘+Z 撤销整理，Esc 关闭弹窗或取消多选）
  document.addEventListener("keydown", (e) => {
    const activeTag = document.activeElement?.tagName?.toUpperCase();
    const inInput =
      activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT";

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
      if (!inInput) {
        e.preventDefault();
        performUndo();
      }
      return;
    }

    if ((e.key === "/" && !inInput) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
      return;
    }

    if (e.key === "Escape") {
      hideContextMenu();
      const openModals = Array.from(
        document.querySelectorAll(".modal-backdrop:not(.hidden)")
      );
      if (openModals.length > 0) {
        openModals.forEach((m) => m.classList.add("hidden"));
        return;
      }
      if (state.selectedIds.size > 0) {
        state.selectedIds.clear();
        renderItemCards(state.renderedItems);
        syncSelectAllCheckbox();
        renderBatchBar();
      }
    }
  });

  const batchPrivacyEl = document.getElementById("select-batch-privacy");
  if (batchPrivacyEl) {
    batchPrivacyEl.addEventListener("change", async (e) => {
      const level = e.target.value;
      e.target.value = "";
      if (!level) return;
      const bmIds = [];
      const seen = new Set();
      const collect = (node) => {
        if (!node) return;
        if (node.url) {
          if (!seen.has(node.id)) {
            seen.add(node.id);
            bmIds.push(node.id);
          }
        } else if (Array.isArray(node.children)) {
          for (const c of node.children) collect(c);
        }
      };
      for (const id of state.selectedIds) {
        collect(state.nodeById.get(id));
      }
      if (bmIds.length === 0) {
        showToast("选中的项目中没有可设置的网页书签", "info");
        return;
      }
      const labelMap = {
        blocked: "私人隐藏",
        root_only: "仅主域",
        host_only: "公开子域",
        full_url: "完全公开 URL",
        default: "继承域名默认"
      };
      const updated = await setBookmarksPrivacyBatch(bmIds, level);
      showToast(`已将 ${updated} 条书签的 MCP 隐私权限设为「${labelMap[level] || level}」`, "success");
    });
  }

  const includeSubEl = document.getElementById("checkbox-include-subfolders");
  if (includeSubEl) {
    includeSubEl.checked = Boolean(state.includeSubfolders);
    includeSubEl.addEventListener("change", (e) => {
      state.includeSubfolders = Boolean(e.target.checked);
      savePrefs();
      renderMainItemsAndDomainRail();
    });
  }

  // 订阅 Chrome 原生书签栏实时变更自动同步
  BookmarkService.subscribeChanges(() => {
    refreshTree();
  });

  // 订阅 MCP 域名画像与隐私策略变更，主界面实时生效
  if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      let needRender = false;
      if (changes[MCP_DOMAIN_PROFILES_KEY]) {
        const nextVal = changes[MCP_DOMAIN_PROFILES_KEY].newValue;
        state.domainProfiles = nextVal && typeof nextVal === "object" ? nextVal : {};
        rebuildTopbarCategoryFilter();
        needRender = true;
      }
      if (changes[MCP_PRIVACY_KEY]) {
        const priv = changes[MCP_PRIVACY_KEY].newValue;
        state.privacyStore = {
          rootPolicies: priv?.rootPolicies && typeof priv.rootPolicies === "object" ? priv.rootPolicies : {},
          hostPolicies: priv?.hostPolicies && typeof priv.hostPolicies === "object" ? priv.hostPolicies : {},
          bookmarkPolicies: priv?.bookmarkPolicies && typeof priv.bookmarkPolicies === "object" ? priv.bookmarkPolicies : {}
        };
        needRender = true;
      }
      if (needRender) {
        renderMainItemsAndDomainRail();
      }
    });
  }
}

// 启动应用
async function bootstrap() {
  loadPrefs();
  applyThemeAndLayout();
  bindEvents();
  try {
    await bookmarkMetaStore.load();
  } catch (err) {
    console.error("Bookmark meta load error:", err);
  }
  await loadDomainProfilesStore();
  await refreshTree();
  rebuildTopbarCategoryFilter();
}

bootstrap();
