/**
 * 本地书签标签 / 备注元数据层（不写入 Chrome 原生书签树）
 *
 * 持久化：
 * - 扩展环境：chrome.storage.local
 * - 演示 / 预览：localStorage 同名键
 *
 * 数据结构（bm_pro_bookmark_meta_v1）：
 * {
 *   byId: {
 *     [bookmarkId]: { tags: string[], note: string, url?: string, updatedAt: number }
 *   }
 * }
 */

const STORAGE_KEY = "bm_pro_bookmark_meta_v1";
const MAX_TAG_LEN = 40;
const MAX_NOTE_LEN = 2000;
const MAX_TAGS_PER_NODE = 24;

export function normalizeTag(raw) {
  return String(raw || "")
    .trim()
    .replace(/^#+/, "")
    .replace(/\s+/g, " ")
    .slice(0, MAX_TAG_LEN);
}

/**
 * 解析标签输入：支持逗号 / 中文逗号 / 分号 / 空白分隔
 */
export function parseTagsInput(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const parts = text.split(/[,，;；\s]+/);
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const tag = normalizeTag(part);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS_PER_NODE) break;
  }
  return out;
}

export function emptyMeta() {
  return { tags: [], note: "" };
}

function hasChromeStorage() {
  return (
    typeof chrome !== "undefined" &&
    chrome?.storage?.local &&
    typeof chrome.storage.local.get === "function"
  );
}

async function storageGet(key) {
  if (hasChromeStorage()) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([key], (res) => {
          if (chrome.runtime?.lastError) {
            resolve(null);
            return;
          }
          resolve(res?.[key] ?? null);
        });
      } catch {
        resolve(null);
      }
    });
  }
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function storageSet(key, value) {
  if (hasChromeStorage()) {
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.set({ [key]: value }, () => {
          if (chrome.runtime?.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve();
        });
      } catch (err) {
        reject(err);
      }
    });
  }
  localStorage.setItem(key, JSON.stringify(value));
}

function sanitizeMetaRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const tags = parseTagsInput(
    Array.isArray(raw.tags) ? raw.tags.join(",") : String(raw.tags || "")
  );
  const note = String(raw.note || "").trim().slice(0, MAX_NOTE_LEN);
  if (!tags.length && !note) return null;
  return {
    tags,
    note,
    url: typeof raw.url === "string" ? raw.url : "",
    updatedAt: Number(raw.updatedAt) || Date.now()
  };
}

export class BookmarkMetaStore {
  constructor() {
    /** @type {Map<string, { tags: string[], note: string, url: string, updatedAt: number }>} */
    this.byId = new Map();
    this.loaded = false;
  }

  async load() {
    const payload = await storageGet(STORAGE_KEY);
    this.byId.clear();
    const byId = payload?.byId && typeof payload.byId === "object" ? payload.byId : {};
    for (const [id, raw] of Object.entries(byId)) {
      const clean = sanitizeMetaRecord(raw);
      if (clean) this.byId.set(String(id), clean);
    }
    this.loaded = true;
    return this;
  }

  async persist() {
    const byId = {};
    for (const [id, meta] of this.byId.entries()) {
      byId[id] = {
        tags: [...meta.tags],
        note: meta.note || "",
        url: meta.url || "",
        updatedAt: meta.updatedAt || Date.now()
      };
    }
    await storageSet(STORAGE_KEY, { byId, version: 1 });
  }

  get(id) {
    const meta = this.byId.get(String(id));
    if (!meta) return emptyMeta();
    return { tags: [...meta.tags], note: meta.note || "" };
  }

  hasContent(id) {
    const meta = this.byId.get(String(id));
    return Boolean(meta && (meta.tags.length > 0 || meta.note));
  }

  /**
   * 覆盖写入单条元数据；tags/note 皆空则删除记录
   */
  async set(id, { tags = [], note = "", url = "" } = {}) {
    const key = String(id);
    const cleanTags = parseTagsInput(
      Array.isArray(tags) ? tags.join(",") : String(tags || "")
    );
    const cleanNote = String(note || "").trim().slice(0, MAX_NOTE_LEN);
    const cleanUrl = typeof url === "string" ? url : this.byId.get(key)?.url || "";

    if (!cleanTags.length && !cleanNote) {
      this.byId.delete(key);
    } else {
      this.byId.set(key, {
        tags: cleanTags,
        note: cleanNote,
        url: cleanUrl,
        updatedAt: Date.now()
      });
    }
    await this.persist();
    return this.get(key);
  }

  /**
   * 批量为多条书签追加标签（不覆盖已有备注）
   * @returns {number} 实际变更条数
   */
  async addTagsToMany(ids, tagsToAdd, urlById = new Map()) {
    const adds = parseTagsInput(
      Array.isArray(tagsToAdd) ? tagsToAdd.join(",") : String(tagsToAdd || "")
    );
    if (!adds.length || !ids?.length) return 0;

    let changed = 0;
    for (const id of ids) {
      const key = String(id);
      const cur = this.get(key);
      const merged = parseTagsInput([...cur.tags, ...adds].join(","));
      if (
        merged.length === cur.tags.length &&
        merged.every((t, i) => t.toLowerCase() === (cur.tags[i] || "").toLowerCase())
      ) {
        // 也可能顺序不同但集合相同
        const curSet = new Set(cur.tags.map((t) => t.toLowerCase()));
        if (adds.every((t) => curSet.has(t.toLowerCase()))) continue;
      }
      const url = urlById.get(key) || this.byId.get(key)?.url || "";
      this.byId.set(key, {
        tags: merged,
        note: cur.note || "",
        url,
        updatedAt: Date.now()
      });
      changed += 1;
    }
    if (changed > 0) await this.persist();
    return changed;
  }

  /**
   * 与当前 Chrome 书签树对齐：
   * 1) 存活 id 保留并刷新 url
   * 2) 失踪 id 尝试按 url 回挂到现有书签
   * 3) 仍无法匹配的孤儿元数据删除
   */
  async syncWithTree(nodeById) {
    const liveIds = new Set();
    const urlToIds = new Map();

    for (const [id, node] of nodeById.entries()) {
      liveIds.add(String(id));
      if (node?.url) {
        const list = urlToIds.get(node.url) || [];
        list.push(String(id));
        urlToIds.set(node.url, list);
      }
    }

    /** @type {Map<string, any>} */
    const next = new Map();
    let remapped = 0;
    let pruned = 0;

    const mergeInto = (targetId, meta) => {
      const existing = next.get(targetId);
      if (!existing) {
        next.set(targetId, {
          tags: [...meta.tags],
          note: meta.note || "",
          url: meta.url || "",
          updatedAt: Date.now()
        });
        return;
      }
      next.set(targetId, {
        tags: parseTagsInput([...existing.tags, ...meta.tags].join(",")),
        note: existing.note || meta.note || "",
        url: existing.url || meta.url || "",
        updatedAt: Date.now()
      });
    };

    for (const [id, meta] of this.byId.entries()) {
      if (liveIds.has(id)) {
        const node = nodeById.get(id);
        next.set(id, {
          tags: [...meta.tags],
          note: meta.note || "",
          url: node?.url || meta.url || "",
          updatedAt: meta.updatedAt || Date.now()
        });
        continue;
      }

      const candidates = meta.url ? urlToIds.get(meta.url) || [] : [];
      const target =
        candidates.find((cid) => !next.has(cid) && !this.byId.has(cid)) ||
        candidates.find((cid) => !next.has(cid)) ||
        candidates[0] ||
        null;

      if (target) {
        mergeInto(target, meta);
        remapped += 1;
      } else {
        pruned += 1;
      }
    }

    const before = this.byId.size;
    this.byId = next;
    if (remapped > 0 || pruned > 0 || before !== next.size) {
      await this.persist();
    }
    return { remapped, pruned, kept: next.size };
  }

  listTagStats() {
    const counts = new Map();
    for (const meta of this.byId.values()) {
      for (const tag of meta.tags) {
        const key = tag.toLowerCase();
        const prev = counts.get(key);
        if (prev) prev.count += 1;
        else counts.set(key, { tag, count: 1 });
      }
    }
    return Array.from(counts.values()).sort(
      (a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN")
    );
  }

  hasAllTags(id, requiredTags) {
    if (!requiredTags?.length) return true;
    const meta = this.byId.get(String(id));
    if (!meta) return false;
    const set = new Set(meta.tags.map((t) => t.toLowerCase()));
    return requiredTags.every((t) => set.has(String(t).toLowerCase()));
  }

  /**
   * 判断标签/备注是否命中全部查询词（用于搜索补全，不依赖 IndexedDB）
   */
  matchesSearchTokens(id, tokens) {
    if (!tokens?.length) return false;
    const meta = this.byId.get(String(id));
    if (!meta) return false;
    const hay = `${meta.tags.join(" ")} ${meta.note}`.toLowerCase();
    return tokens.every((t) => hay.includes(String(t).toLowerCase()));
  }
}

export const bookmarkMetaStore = new BookmarkMetaStore();
