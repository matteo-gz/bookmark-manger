/**
 * 基于浏览器原生 IndexedDB 的倒排检索、智能分词词频与语义空间向量数据库 (IDBSearchEngine v3)
 *
 * 数据库名称：BookmarkManagerProDB (v3)
 * Object Stores:
 *   1. nodes (keyPath: "id")
 *      - 存储书签与文件夹记录、倒排词条 tokens 与语义分词 segments
 *   2. word_stats (keyPath: "key")
 *      - 存储全库分词词频 count 及语义空间近邻词 neighbors (PPMI + 2-hop 二阶扩散)
 *   3. semantic_space (keyPath: "id")
 *      - 存储每条书签的 L2 归一化稀疏语义向量 vector、跨目录相似书签 similarBookmarks
 *      - 以及 id="__graph__" 的二维语义空间星图拓扑快照
 *   4. sync_meta (keyPath: "key")
 *      - 记录索引与语义空间同步指标
 */

import { parseDomainInfo } from "./domain-classifier.js";
import { BookmarkService } from "./bookmark-service.js";
import { extractBookmarkSegments } from "./word-segmenter.js";
import { buildSemanticSpaceModel } from "./semantic-space.js";

const DB_NAME = "BookmarkManagerProDB";
const DB_VERSION = 3;
const STORE_NODES = "nodes";
const STORE_WORDS = "word_stats";
const STORE_SEMANTIC = "semantic_space";
const STORE_META = "sync_meta";

const MAX_SUFFIX_LEN = 12;
const MAX_TOKENS_PER_NODE = 256;

export function buildIndexTokens({ title = "", url = "", domainLabel = "", host = "", pathText = "" }) {
  const tokenSet = new Set();

  let urlSegmentsText = host;
  if (url) {
    try {
      const u = new URL(url);
      urlSegmentsText = `${u.hostname} ${decodeURIComponent(u.pathname)} ${u.hash}`;
    } catch {
      urlSegmentsText = url.slice(0, 120);
    }
  }

  const combinedSource = `${title} ${domainLabel} ${urlSegmentsText} ${pathText}`.toLowerCase();
  const cjkMatches = combinedSource.match(/[\u4e00-\u9fff]+/g) || [];
  const asciiMatches = combinedSource.match(/[a-z0-9]+/g) || [];

  for (const word of asciiMatches) {
    if (word) tokenSet.add(word.slice(0, 24));
  }
  for (const seg of cjkMatches) {
    if (seg) tokenSet.add(seg.slice(0, MAX_SUFFIX_LEN));
  }

  for (const seg of cjkMatches) {
    for (let i = 1; i < seg.length; i++) {
      if (tokenSet.size >= MAX_TOKENS_PER_NODE) break;
      tokenSet.add(seg.slice(i, i + MAX_SUFFIX_LEN));
    }
  }

  for (const word of asciiMatches) {
    const clean = word.slice(0, 20);
    if (clean.length >= 2) {
      for (let i = 1; i < clean.length; i++) {
        if (tokenSet.size >= MAX_TOKENS_PER_NODE) break;
        tokenSet.add(clean.slice(i, i + MAX_SUFFIX_LEN));
      }
    }
  }

  return Array.from(tokenSet);
}

export function parseSearchQueryTokens(rawQuery) {
  const trimmed = (rawQuery || "").trim().toLowerCase();
  if (!trimmed) return [];
  return trimmed.split(/\s+/).filter(Boolean);
}

export function scoreSearchMatch(record, queryTokens) {
  let score = 0;
  const title = record.titleLower || "";
  const domain = `${record.rootDomain || ""} ${(record.domainLabel || "").toLowerCase()}`;
  const url = record.urlLower || "";
  const path = (record.pathText || "").toLowerCase();
  const segSet = new Set(record.segments || []);

  for (const qt of queryTokens) {
    let matchedCurrentToken = false;

    if (segSet.has(qt)) {
      score += 35;
      matchedCurrentToken = true;
    }

    if (title === qt) {
      score += 120;
      matchedCurrentToken = true;
    } else if (title.startsWith(qt)) {
      score += 70;
      matchedCurrentToken = true;
    } else if (title.includes(qt)) {
      score += 45;
      matchedCurrentToken = true;
    }

    if (domain.includes(qt)) {
      score += 30;
      matchedCurrentToken = true;
    }

    if (url.includes(qt)) {
      score += 20;
      matchedCurrentToken = true;
    }

    if (path.includes(qt)) {
      score += 10;
      matchedCurrentToken = true;
    }

    if (!matchedCurrentToken) {
      return -1;
    }
  }

  if (record.type === "folder") score += 5;
  return score;
}

function reqToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("IndexedDB 事务中止"));
  });
}

export class IDBBookmarkSearchEngine {
  constructor() {
    this._dbPromise = null;
    this.bookmarkSemanticCache = new Map();
    this.graphSnapshotCache = { wordNodes: [], bookmarkNodes: [], edges: [] };
    this.lastSyncStats = {
      syncedAt: 0,
      bookmarks: 0,
      folders: 0,
      uniqueWords: 0,
      semanticEdges: 0,
      tokenEntries: 0,
      syncDurationMs: 0
    };
  }

  openDB() {
    if (this._dbPromise) return this._dbPromise;

    this._dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("当前运行环境不支持 IndexedDB"));
        return;
      }

      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        const tx = event.target.transaction;

        let nodeStore;
        if (!db.objectStoreNames.contains(STORE_NODES)) {
          nodeStore = db.createObjectStore(STORE_NODES, { keyPath: "id" });
          nodeStore.createIndex("by_type", "type", { unique: false });
          nodeStore.createIndex("by_parent", "parentId", { unique: false });
          nodeStore.createIndex("by_domain", "rootDomain", { unique: false });
          nodeStore.createIndex("by_url", "url", { unique: false });
          nodeStore.createIndex("by_date", "dateAdded", { unique: false });
          nodeStore.createIndex("by_token", "tokens", { unique: false, multiEntry: true });
          nodeStore.createIndex("by_segment", "segments", { unique: false, multiEntry: true });
        } else {
          nodeStore = tx.objectStore(STORE_NODES);
          if (!nodeStore.indexNames.contains("by_segment")) {
            nodeStore.createIndex("by_segment", "segments", { unique: false, multiEntry: true });
          }
        }

        if (!db.objectStoreNames.contains(STORE_WORDS)) {
          const wordStore = db.createObjectStore(STORE_WORDS, { keyPath: "key" });
          wordStore.createIndex("by_count", "count", { unique: false });
          wordStore.createIndex("by_lang", "lang", { unique: false });
        }

        if (!db.objectStoreNames.contains(STORE_SEMANTIC)) {
          db.createObjectStore(STORE_SEMANTIC, { keyPath: "id" });
        }

        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: "key" });
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          this._dbPromise = null;
        };
        resolve(db);
      };

      req.onerror = () => {
        this._dbPromise = null;
        reject(req.error);
      };
    });

    return this._dbPromise;
  }

  /**
   * 全量同步书签树至 IndexedDB：构建倒排索引 + 分词词频表 + 语义空间向量与共现扩散网络
   */
  async syncFromTree(tree) {
    const t0 = performance.now();
    const db = await this.openDB();

    const records = [];
    const bookmarkNodesList = [];
    const wordStatsMap = new Map();
    let bookmarksCount = 0;
    let foldersCount = 0;
    let tokenEntriesCount = 0;

    function flatten(node, pathTitles = []) {
      if (!node) return;

      if (node.id !== "0") {
        const isFolder = !node.url;
        const isSystemRoot = BookmarkService.isSystemRootFolder(node);
        const pathText = pathTitles.join(" / ");
        const immediateFolderTitle =
          pathTitles.length > 1 ? pathTitles[pathTitles.length - 1] : "";

        const domainInfo = isFolder
          ? { host: "", rootDomain: "", label: "" }
          : parseDomainInfo(node.url);

        node._domainInfo = domainInfo;
        node._pathTitles = pathTitles;
        node._pathText = pathText;

        const segMeta =
          isFolder || isSystemRoot
            ? []
            : extractBookmarkSegments({
                title: node.title || "",
                url: node.url || "",
                domainLabel: domainInfo.label,
                folderTitle: immediateFolderTitle
              });

        node._segmentsMeta = segMeta;
        const segmentKeys = segMeta.map((s) => s.key);

        if (!isFolder) {
          bookmarkNodesList.push(node);
        }

        for (const { key, display, lang } of segMeta) {
          if (!wordStatsMap.has(key)) {
            wordStatsMap.set(key, {
              key,
              word: display,
              lang,
              count: 0,
              casingVotes: new Map(),
              bookmarkIds: []
            });
          }
          const wEntry = wordStatsMap.get(key);
          wEntry.count += 1;
          wEntry.bookmarkIds.push(node.id);
          wEntry.casingVotes.set(display, (wEntry.casingVotes.get(display) || 0) + 1);
        }

        const tokens = isSystemRoot
          ? []
          : buildIndexTokens({
              title: node.title || "",
              url: node.url || "",
              domainLabel: domainInfo.label,
              host: domainInfo.host,
              pathText
            });

        const finalTokens = Array.from(new Set([...tokens, ...segmentKeys]));
        tokenEntriesCount += finalTokens.length;
        if (isFolder) foldersCount += 1;
        else bookmarksCount += 1;

        records.push({
          id: node.id,
          type: isFolder ? "folder" : "bookmark",
          parentId: node.parentId || "0",
          index: node.index ?? 0,
          title: node.title || "",
          titleLower: (node.title || "").toLowerCase(),
          url: node.url || "",
          urlLower: (node.url || "").toLowerCase(),
          rootDomain: domainInfo.rootDomain || "",
          domainLabel: domainInfo.label || "",
          pathText,
          dateAdded: node.dateAdded || 0,
          isSystemRoot,
          segments: segmentKeys,
          tokens: finalTokens
        });
      }

      if (Array.isArray(node.children)) {
        const nextPath = node.id === "0" ? [] : [...pathTitles, node.title || "未命名"];
        for (const child of node.children) {
          flatten(child, nextPath);
        }
      }
    }

    flatten(tree[0], []);

    // 构建本地统计语义空间（TF-IDF + PPMI + 2-hop 二阶扩散 + 书签余弦相似向量 + 2D 星图投影）
    const semanticModel = buildSemanticSpaceModel(bookmarkNodesList);
    this.bookmarkSemanticCache = semanticModel.bookmarkSemanticMap;
    this.graphSnapshotCache = semanticModel.graphData;

    const wordRecords = [];
    for (const entry of wordStatsMap.values()) {
      let bestWord = entry.word;
      let bestVotes = -1;
      for (const [form, votes] of entry.casingVotes.entries()) {
        if (votes > bestVotes || (votes === bestVotes && /[A-Z]/.test(form))) {
          bestVotes = votes;
          bestWord = form;
        }
      }
      wordRecords.push({
        key: entry.key,
        word: bestWord,
        lang: entry.lang,
        count: entry.count,
        bookmarkIds: entry.bookmarkIds,
        neighbors: semanticModel.wordNeighborsMap.get(entry.key) || []
      });
    }

    const tx = db.transaction(
      [STORE_NODES, STORE_WORDS, STORE_SEMANTIC, STORE_META],
      "readwrite"
    );
    const nodeStore = tx.objectStore(STORE_NODES);
    const wordStore = tx.objectStore(STORE_WORDS);
    const semStore = tx.objectStore(STORE_SEMANTIC);
    const metaStore = tx.objectStore(STORE_META);

    nodeStore.clear();
    for (const rec of records) {
      nodeStore.put(rec);
    }

    wordStore.clear();
    for (const wRec of wordRecords) {
      wordStore.put(wRec);
    }

    semStore.clear();
    for (const semRec of semanticModel.bookmarkSemanticMap.values()) {
      semStore.put({
        id: semRec.id,
        vector: semRec.vector,
        similarBookmarks: semRec.similarBookmarks
      });
    }
    semStore.put({
      id: "__graph__",
      ...semanticModel.graphData
    });

    const syncDurationMs = Number((performance.now() - t0).toFixed(2));
    const stats = {
      key: "index_summary",
      syncedAt: Date.now(),
      bookmarks: bookmarksCount,
      folders: foldersCount,
      uniqueWords: wordRecords.length,
      semanticEdges: semanticModel.semanticEdgesCount,
      tokenEntries: tokenEntriesCount,
      syncDurationMs
    };
    metaStore.put(stats);

    await txDone(tx);
    this.lastSyncStats = stats;
    return stats;
  }

  /**
   * 查询指定搜索词或分词集合在语义空间中的「最近邻关联概念词」
   */
  async querySemanticNeighborWords(seedWords = [], limit = 10) {
    const cleanSeeds = seedWords
      .map((w) => (w || "").trim().toLowerCase())
      .filter(Boolean);
    if (cleanSeeds.length === 0) return [];

    const db = await this.openDB();
    const tx = db.transaction(STORE_WORDS, "readonly");
    const wordStore = tx.objectStore(STORE_WORDS);

    const allWordRecs = await reqToPromise(wordStore.getAll());
    const byKey = new Map(allWordRecs.map((r) => [r.key, r]));

    // 找到与种子词精确匹配或前缀匹配的核心词节点
    const matchedSeedKeys = new Set();
    for (const seed of cleanSeeds) {
      if (byKey.has(seed)) {
        matchedSeedKeys.add(seed);
      } else {
        for (const key of byKey.keys()) {
          if (key.includes(seed) || seed.includes(key)) {
            matchedSeedKeys.add(key);
          }
        }
      }
    }

    const aggNeighbors = new Map(); // nbKey -> { key, word, score, hop, bridgeWord, df }
    for (const sKey of matchedSeedKeys) {
      const rec = byKey.get(sKey);
      if (!rec?.neighbors) continue;
      for (const nb of rec.neighbors) {
        if (matchedSeedKeys.has(nb.key)) continue;
        const prev = aggNeighbors.get(nb.key);
        if (!prev || nb.score > prev.score) {
          aggNeighbors.set(nb.key, { ...nb });
        } else {
          // 多个种子词共同指向同一语义近邻词时叠加激励
          prev.score = Number(Math.min(0.99, prev.score + nb.score * 0.25).toFixed(3));
        }
      }
    }

    return Array.from(aggNeighbors.values())
      .sort((a, b) => b.score - a.score || (b.df || 0) - (a.df || 0))
      .slice(0, limit);
  }

  /**
   * 从 IndexedDB semantic_space 表读取单条书签的语义向量与跨文件夹相似书签列表
   */
  async getBookmarkSemanticProfile(bookmarkId) {
    if (this.bookmarkSemanticCache.has(bookmarkId)) {
      return this.bookmarkSemanticCache.get(bookmarkId);
    }
    const db = await this.openDB();
    const tx = db.transaction(STORE_SEMANTIC, "readonly");
    const rec = await reqToPromise(tx.objectStore(STORE_SEMANTIC).get(bookmarkId));
    return rec || { id: bookmarkId, vector: {}, similarBookmarks: [] };
  }

  /**
   * 获取二维语义空间星图快照数据
   */
  async getSemanticGraphSnapshot() {
    if (this.graphSnapshotCache?.wordNodes?.length > 0) {
      return this.graphSnapshotCache;
    }
    const db = await this.openDB();
    const tx = db.transaction(STORE_SEMANTIC, "readonly");
    const rec = await reqToPromise(tx.objectStore(STORE_SEMANTIC).get("__graph__"));
    return rec || { wordNodes: [], bookmarkNodes: [], edges: [] };
  }

  async queryHighFrequencyWords({ keyword = "", lang = "all", limit = 120 } = {}) {
    const db = await this.openDB();
    const tx = db.transaction(STORE_WORDS, "readonly");
    const wordStore = tx.objectStore(STORE_WORDS);

    const allWords = await reqToPromise(wordStore.getAll());
    const kw = (keyword || "").trim().toLowerCase();

    const filtered = allWords.filter((item) => {
      if (lang !== "all" && item.lang !== lang) return false;
      if (kw && !item.key.includes(kw) && !item.word.toLowerCase().includes(kw)) {
        return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (kw) {
        const aStarts = a.key.startsWith(kw) ? 1 : 0;
        const bStarts = b.key.startsWith(kw) ? 1 : 0;
        if (aStarts !== bStarts) return bStarts - aStarts;
      }
      return b.count - a.count || a.word.localeCompare(b.word, "zh-CN");
    });

    return filtered.slice(0, limit);
  }

  async queryBookmarkIdsBySegments(segmentKeys = []) {
    if (!segmentKeys.length) return [];
    const db = await this.openDB();
    const tx = db.transaction(STORE_NODES, "readonly");
    const segIndex = tx.objectStore(STORE_NODES).index("by_segment");

    let intersection = null;
    for (const seg of segmentKeys) {
      const normalized = seg.toLowerCase();
      const ids = await reqToPromise(segIndex.getAllKeys(IDBKeyRange.only(normalized)));
      const currentSet = new Set(ids);
      if (intersection === null) {
        intersection = currentSet;
      } else {
        const next = new Set();
        for (const id of intersection) {
          if (currentSet.has(id)) next.add(id);
        }
        intersection = next;
      }
      if (intersection.size === 0) return [];
    }

    return Array.from(intersection || []);
  }

  async search({
    query = "",
    domainFilter = "",
    timeFilter = "all",
    typeFilter = "all"
  } = {}) {
    const t0 = performance.now();
    const queryTokens = parseSearchQueryTokens(query);
    if (queryTokens.length === 0) {
      return { ids: [], elapsedMs: 0, candidateCount: 0 };
    }

    const db = await this.openDB();
    const tx = db.transaction(STORE_NODES, "readonly");
    const store = tx.objectStore(STORE_NODES);
    const tokenIndex = store.index("by_token");

    let candidateIdSet = null;
    let usedTokenIndex = false;

    for (const rawQt of queryTokens) {
      const cleanParts = rawQt.match(/[\u4e00-\u9fff]+|[a-z0-9]+/g);
      if (!cleanParts || cleanParts.length === 0) continue;

      cleanParts.sort((a, b) => b.length - a.length);
      const anchorPrefix = cleanParts[0].slice(0, MAX_SUFFIX_LEN);
      if (!anchorPrefix) continue;

      usedTokenIndex = true;
      const range = IDBKeyRange.bound(anchorPrefix, `${anchorPrefix}\uffff`);
      const matchedKeys = await reqToPromise(tokenIndex.getAllKeys(range));
      const currentSet = new Set(matchedKeys);

      if (candidateIdSet === null) {
        candidateIdSet = currentSet;
      } else {
        const intersected = new Set();
        for (const id of candidateIdSet) {
          if (currentSet.has(id)) intersected.add(id);
        }
        candidateIdSet = intersected;
      }

      if (candidateIdSet.size === 0) {
        return {
          ids: [],
          elapsedMs: Number((performance.now() - t0).toFixed(2)),
          candidateCount: 0
        };
      }
    }

    let candidateRecords = [];
    if (usedTokenIndex && candidateIdSet) {
      const fetchPromises = Array.from(candidateIdSet).map((id) =>
        reqToPromise(store.get(id))
      );
      const fetched = await Promise.all(fetchPromises);
      candidateRecords = fetched.filter(Boolean);
    } else {
      candidateRecords = await reqToPromise(store.getAll());
    }

    const now = Date.now();
    const day = 86400000;
    const scoredResults = [];

    for (const rec of candidateRecords) {
      if (rec.isSystemRoot) continue;
      if (typeFilter === "bookmarks" && rec.type !== "bookmark") continue;
      if (typeFilter === "folders" && rec.type !== "folder") continue;
      if (domainFilter && (rec.type !== "bookmark" || rec.rootDomain !== domainFilter)) {
        continue;
      }

      if (timeFilter !== "all") {
        const added = rec.dateAdded || 0;
        if (timeFilter === "older") {
          if (added >= now - 90 * day) continue;
        } else {
          const days = Number(timeFilter);
          if (added < now - days * day) continue;
        }
      }

      const score = scoreSearchMatch(rec, queryTokens);
      if (score >= 0) {
        scoredResults.push({ id: rec.id, score, dateAdded: rec.dateAdded || 0 });
      }
    }

    scoredResults.sort((a, b) => b.score - a.score || b.dateAdded - a.dateAdded);

    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    return {
      ids: scoredResults.map((r) => r.id),
      elapsedMs,
      candidateCount: candidateRecords.length
    };
  }
}

export const idbSearchEngine = new IDBBookmarkSearchEngine();
