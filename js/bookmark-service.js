/**
 * 书签数据访问服务层 (BookmarkService)
 * 在 Chrome 扩展环境下直接读写 Chrome 原生书签栏 (chrome.bookmarks API)
 * 在普通浏览器预览环境下自动回退至 localStorage 演示数据，便于离线调试
 */

const MOCK_STORAGE_KEY = "bm_pro_mock_tree_v1";

function createDefaultMockTree() {
  const now = Date.now();
  const day = 86400000;
  return [
    {
      id: "0",
      title: "",
      children: [
        {
          id: "1",
          parentId: "0",
          index: 0,
          title: "书签栏",
          folderType: "bookmarks-bar",
          dateAdded: now - 90 * day,
          children: [
            {
              id: "101",
              parentId: "1",
              index: 0,
              title: "常用开发文档",
              dateAdded: now - 60 * day,
              children: [
                {
                  id: "201",
                  parentId: "101",
                  index: 0,
                  title: "MDN Web Docs - Web 开发技术文档",
                  url: "https://developer.mozilla.org/zh-CN/",
                  dateAdded: now - 45 * day
                },
                {
                  id: "202",
                  parentId: "101",
                  index: 1,
                  title: "Chrome Extensions 官方开发指南 (MV3)",
                  url: "https://developer.chrome.com/docs/extensions/",
                  dateAdded: now - 20 * day
                },
                {
                  id: "203",
                  parentId: "101",
                  index: 2,
                  title: "TypeScript Handbook 中文手册",
                  url: "https://www.typescriptlang.org/docs/",
                  dateAdded: now - 12 * day
                }
              ]
            },
            {
              id: "102",
              parentId: "1",
              index: 1,
              title: "AI 与效率工具",
              dateAdded: now - 30 * day,
              children: [
                {
                  id: "204",
                  parentId: "102",
                  index: 0,
                  title: "Google Gemini",
                  url: "https://gemini.google.com/",
                  dateAdded: now - 5 * day
                },
                {
                  id: "205",
                  parentId: "102",
                  index: 1,
                  title: "Google AI Studio",
                  url: "https://aistudio.google.com/",
                  dateAdded: now - 2 * day
                }
              ]
            },
            {
              id: "103",
              parentId: "1",
              index: 2,
              title: "GitHub - 代码托管平台",
              url: "https://github.com/",
              dateAdded: now - 25 * day
            },
            {
              id: "104",
              parentId: "1",
              index: 3,
              title: "GitHub Trending 今日热门开源项目",
              url: "https://github.com/trending",
              dateAdded: now - 3 * day
            },
            {
              id: "105",
              parentId: "1",
              index: 4,
              title: "稀土掘金 - 开发者技术社区",
              url: "https://juejin.cn/",
              dateAdded: now - 8 * day
            },
            {
              id: "106",
              parentId: "1",
              index: 5,
              title: "掘金前端热门文章",
              url: "https://juejin.cn/frontend",
              dateAdded: now - 1 * day
            },
            {
              id: "107",
              parentId: "1",
              index: 6,
              title: "哔哩哔哩 (゜-゜)つロ 干杯~-bilibili",
              url: "https://www.bilibili.com/",
              dateAdded: now - 14 * day
            },
            {
              id: "108",
              parentId: "1",
              index: 7,
              title: "B站科技区精选",
              url: "https://www.bilibili.com/v/tech/",
              dateAdded: now - 4 * day
            },
            {
              id: "109",
              parentId: "1",
              index: 8,
              title: "知乎 - 有问题，就会有答案",
              url: "https://www.zhihu.com/",
              dateAdded: now - 10 * day
            },
            {
              id: "110",
              parentId: "1",
              index: 9,
              title: "Stack Overflow - Where Developers Learn",
              url: "https://stackoverflow.com/",
              dateAdded: now - 18 * day
            }
          ]
        },
        {
          id: "2",
          parentId: "0",
          index: 1,
          title: "其他书签",
          folderType: "other",
          dateAdded: now - 90 * day,
          children: [
            {
              id: "301",
              parentId: "2",
              index: 0,
              title: "待阅读文章",
              dateAdded: now - 15 * day,
              children: [
                {
                  id: "302",
                  parentId: "301",
                  index: 0,
                  title: "Web.dev 性能优化指南",
                  url: "https://web.dev/learn/performance/",
                  dateAdded: now - 6 * day
                }
              ]
            }
          ]
        }
      ]
    }
  ];
}

export const BookmarkService = {
  _mockListeners: new Set(),

  /**
   * 当前是否处于真实的 Chrome 扩展环境
   */
  isExtensionEnv() {
    return Boolean(
      typeof chrome !== "undefined" &&
        chrome.bookmarks &&
        typeof chrome.bookmarks.getTree === "function"
    );
  },

  /**
   * 判断节点是否为不可重命名/删除/移动的系统顶级根文件夹
   */
  isSystemRootFolder(node) {
    if (!node) return true;
    return (
      node.id === "0" ||
      node.parentId === "0" ||
      Boolean(node.folderType) ||
      Boolean(node.unmodifiable)
    );
  },

  /**
   * 判断节点是否为文件夹（无 url 属性即为文件夹）
   */
  isFolder(node) {
    return Boolean(node && !node.url);
  },

  /**
   * 获取网站 Favicon 图标地址（使用 MV3 官方 _favicon 接口）
   */
  getFaviconUrl(pageUrl, size = 32) {
    if (!pageUrl) return "";
    if (this.isExtensionEnv() && chrome.runtime?.id) {
      const url = new URL(chrome.runtime.getURL("/_favicon/"));
      url.searchParams.set("pageUrl", pageUrl);
      url.searchParams.set("size", String(size));
      return url.toString();
    }
    return "";
  },

  /**
   * 获取完整书签树
   */
  async getTree() {
    if (this.isExtensionEnv()) {
      return await chrome.bookmarks.getTree();
    }
    return this._getMockTree();
  },

  /**
   * 新建书签或文件夹（url 为空则创建文件夹）
   */
  async create({ parentId, title, url, index }) {
    if (this.isExtensionEnv()) {
      const payload = { parentId, title: title || "" };
      if (url) payload.url = url;
      if (typeof index === "number") payload.index = index;
      return await chrome.bookmarks.create(payload);
    }

    const tree = this._getMockTree();
    const parent = this._findMockNode(tree[0], parentId);
    if (!parent || parent.url) throw new Error("目标父文件夹不存在");
    if (!Array.isArray(parent.children)) parent.children = [];

    const newNode = {
      id: String(Date.now() + Math.floor(Math.random() * 100000)),
      parentId,
      title: title || "",
      dateAdded: Date.now()
    };
    if (url) {
      newNode.url = url;
    } else {
      newNode.children = [];
    }

    const insertIdx =
      typeof index === "number"
        ? Math.max(0, Math.min(index, parent.children.length))
        : parent.children.length;
    parent.children.splice(insertIdx, 0, newNode);
    this._reindexChildren(parent);
    this._saveMockTree(tree);
    return newNode;
  },

  /**
   * 更新书签或文件夹标题 / URL
   */
  async update(id, { title, url }) {
    if (this.isExtensionEnv()) {
      const changes = {};
      if (typeof title === "string") changes.title = title;
      if (typeof url === "string") changes.url = url;
      return await chrome.bookmarks.update(id, changes);
    }

    const tree = this._getMockTree();
    const node = this._findMockNode(tree[0], id);
    if (!node) throw new Error("未找到指定书签节点");
    if (typeof title === "string") node.title = title;
    if (typeof url === "string" && node.url) node.url = url;
    this._saveMockTree(tree);
    return node;
  },

  /**
   * 移动书签或文件夹到目标父目录及插入槽位 (insertBeforeIndex)
   * 注意：insertBeforeIndex 为移动前目标父目录 children 数组中的插入位置 (0..children.length)
   * 与 Chromium BookmarkModel::Move 的原生行为完全一致
   */
  async move(id, { parentId, index }) {
    if (this.isExtensionEnv()) {
      const dest = { parentId };
      if (typeof index === "number") dest.index = index;
      return await chrome.bookmarks.move(id, dest);
    }

    const tree = this._getMockTree();
    const found = this._findMockNodeWithParent(tree[0], id);
    if (!found || !found.parent) throw new Error("无法移动根节点或不存在的节点");
    const { node, parent: oldParent } = found;
    const newParent = this._findMockNode(tree[0], parentId || oldParent.id);
    if (!newParent || newParent.url) throw new Error("目标不是有效文件夹");
    if (!Array.isArray(newParent.children)) newParent.children = [];

    const oldIndex = oldParent.children.findIndex((c) => c.id === id);
    let targetIdx =
      typeof index === "number"
        ? Math.max(0, Math.min(index, newParent.children.length))
        : newParent.children.length;

    // 与 Chromium 原生 C++ BookmarkModel::Move 保持 1:1 一致的同目录偏移逻辑
    if (oldParent.id === newParent.id && targetIdx > oldIndex) {
      targetIdx -= 1;
    }

    oldParent.children.splice(oldIndex, 1);
    node.parentId = newParent.id;
    newParent.children.splice(targetIdx, 0, node);
    this._reindexChildren(oldParent);
    if (oldParent.id !== newParent.id) {
      this._reindexChildren(newParent);
    }
    this._saveMockTree(tree);
    return node;
  },

  /**
   * 删除书签或递归删除非空文件夹
   */
  async remove(id, isFolderNode = false) {
    if (this.isExtensionEnv()) {
      if (isFolderNode) {
        await chrome.bookmarks.removeTree(id);
      } else {
        await chrome.bookmarks.remove(id);
      }
      return;
    }

    const tree = this._getMockTree();
    const found = this._findMockNodeWithParent(tree[0], id);
    if (!found || !found.parent) throw new Error("无法删除系统根目录");
    const idx = found.parent.children.findIndex((c) => c.id === id);
    if (idx !== -1) {
      found.parent.children.splice(idx, 1);
      this._reindexChildren(found.parent);
      this._saveMockTree(tree);
    }
  },

  /**
   * 订阅外部书签变更事件（防抖合并刷新）
   */
  subscribeChanges(callback) {
    let timer = null;
    const trigger = () => {
      clearTimeout(timer);
      timer = setTimeout(() => callback(), 120);
    };

    if (this.isExtensionEnv()) {
      const events = [
        chrome.bookmarks.onCreated,
        chrome.bookmarks.onRemoved,
        chrome.bookmarks.onChanged,
        chrome.bookmarks.onMoved,
        chrome.bookmarks.onChildrenReordered,
        chrome.bookmarks.onImportEnded
      ];
      for (const ev of events) {
        if (ev && typeof ev.addListener === "function") {
          ev.addListener(trigger);
        }
      }
      return () => {
        for (const ev of events) {
          if (ev && typeof ev.removeListener === "function") {
            ev.removeListener(trigger);
          }
        }
      };
    }

    this._mockListeners.add(trigger);
    return () => this._mockListeners.delete(trigger);
  },

  /**
   * 重置本地预览模式的演示数据
   */
  resetMockData() {
    if (this.isExtensionEnv()) return;
    localStorage.setItem(MOCK_STORAGE_KEY, JSON.stringify(createDefaultMockTree()));
    for (const fn of this._mockListeners) fn();
  },

  // --- 内部本地预览辅助方法 ---
  _getMockTree() {
    try {
      const raw = localStorage.getItem(MOCK_STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch {
      // ignore parse errors
    }
    const initial = createDefaultMockTree();
    localStorage.setItem(MOCK_STORAGE_KEY, JSON.stringify(initial));
    return initial;
  },

  _saveMockTree(tree) {
    localStorage.setItem(MOCK_STORAGE_KEY, JSON.stringify(tree));
    for (const fn of this._mockListeners) fn();
  },

  _findMockNode(root, id) {
    if (!root) return null;
    if (root.id === id) return root;
    if (Array.isArray(root.children)) {
      for (const child of root.children) {
        const match = this._findMockNode(child, id);
        if (match) return match;
      }
    }
    return null;
  },

  _findMockNodeWithParent(root, id, parent = null) {
    if (!root) return null;
    if (root.id === id) return { node: root, parent };
    if (Array.isArray(root.children)) {
      for (const child of root.children) {
        const match = this._findMockNodeWithParent(child, id, root);
        if (match) return match;
      }
    }
    return null;
  },

  _reindexChildren(folder) {
    if (!Array.isArray(folder.children)) return;
    folder.children.forEach((child, idx) => {
      child.index = idx;
      child.parentId = folder.id;
    });
  }
};
