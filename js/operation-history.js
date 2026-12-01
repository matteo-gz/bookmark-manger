/**
 * 可撤销整理操作历史栈
 * 通过捕获反向操作（move 回原位 / recreate 已删节点 / remove 新建文件夹）
 * 在 Chrome bookmarks API 与本地 mock 环境下准确还原书签树。
 */

const MAX_STACK = 20;

/**
 * 深拷贝节点子树快照（不含运行时索引字段以外的副作用）
 * @param {object} node
 * @returns {object}
 */
export function snapshotSubtree(node) {
  if (!node) return null;
  const snap = {
    title: node.title || "",
    parentId: node.parentId,
    index: typeof node.index === "number" ? node.index : 0
  };
  if (node.url) {
    snap.url = node.url;
  } else {
    snap.children = Array.isArray(node.children)
      ? node.children.map((c) => snapshotSubtree(c))
      : [];
  }
  return snap;
}

/**
 * 捕获若干节点当前所在位置，供移动类操作撤销
 * @param {string[]} ids
 * @param {Map<string, object>} nodeById
 * @returns {Array<{id: string, parentId: string, index: number, title: string, url?: string}>}
 */
export function captureMoveOrigins(ids, nodeById) {
  const origins = [];
  for (const id of ids) {
    const n = nodeById.get(id);
    if (!n || n.parentId == null) continue;
    origins.push({
      id,
      parentId: n.parentId,
      index: typeof n.index === "number" ? n.index : 0,
      title: n.title || "",
      url: n.url
    });
  }
  return origins;
}

/**
 * 按原索引升序排序，便于撤销时按稳定顺序移回
 * @param {Array<{parentId: string, index: number}>} origins
 */
export function sortOriginsForRestore(origins) {
  return [...origins].sort((a, b) => {
    if (a.parentId === b.parentId) return a.index - b.index;
    return String(a.parentId).localeCompare(String(b.parentId));
  });
}

async function recreateSubtree(bookmarkService, snap, parentId, index) {
  const created = await bookmarkService.create({
    parentId,
    title: snap.title || "",
    url: snap.url,
    index
  });
  if (!snap.url && Array.isArray(snap.children)) {
    for (let i = 0; i < snap.children.length; i++) {
      await recreateSubtree(bookmarkService, snap.children[i], created.id, i);
    }
  }
  return created;
}

/**
 * @typedef {object} HistoryEntry
 * @property {string} type
 * @property {string} label
 * @property {Array<object>} [restores] 删除撤销：待重建子树
 * @property {Array<{id:string,parentId:string,index:number}>} [moves] 移动撤销
 * @property {string[]} [removes] 整理时新建、撤销时需删除的文件夹 id
 * @property {number} createdAt
 */

export const OperationHistory = {
  /** @type {HistoryEntry[]} */
  stack: [],

  /**
   * 压入一条可撤销记录
   * @param {Omit<HistoryEntry, 'createdAt'>} entry
   */
  push(entry) {
    if (!entry || !entry.label) return;
    const hasWork =
      (entry.restores && entry.restores.length > 0) ||
      (entry.moves && entry.moves.length > 0) ||
      (entry.removes && entry.removes.length > 0);
    if (!hasWork) return;

    this.stack.push({
      ...entry,
      restores: entry.restores ? entry.restores.map((r) => ({ ...r })) : [],
      moves: entry.moves ? entry.moves.map((m) => ({ ...m })) : [],
      removes: entry.removes ? [...entry.removes] : [],
      createdAt: Date.now()
    });
    while (this.stack.length > MAX_STACK) {
      this.stack.shift();
    }
  },

  peek() {
    return this.stack.length ? this.stack[this.stack.length - 1] : null;
  },

  /**
   * 丢弃栈顶记录（用于压入后发现实际无变更）
   * @param {string} [expectedLabel]
   */
  discardLast(expectedLabel) {
    const last = this.peek();
    if (!last) return null;
    if (expectedLabel && last.label !== expectedLabel) return null;
    return this.stack.pop() || null;
  },

  canUndo() {
    return this.stack.length > 0;
  },

  clear() {
    this.stack = [];
  },

  /**
   * 弹出并执行最近一次操作的反向动作
   * @param {typeof import('./bookmark-service.js').BookmarkService} bookmarkService
   * @returns {Promise<{ok: boolean, label?: string, error?: string}>}
   */
  async undo(bookmarkService) {
    const entry = this.stack.pop();
    if (!entry) {
      return { ok: false, error: "没有可撤销的操作" };
    }

    try {
      // 1) 先把移动过的节点移回原 parent/index（按原索引升序）
      const moves = sortOriginsForRestore(entry.moves || []);
      for (const m of moves) {
        try {
          await bookmarkService.move(m.id, {
            parentId: m.parentId,
            index: m.index
          });
        } catch (err) {
          // 节点可能已被外部删除，跳过单项继续
          console.warn("undo move skipped:", m.id, err);
        }
      }

      // 2) 删除本次整理新建的文件夹（移回书签后应为空；非空则跳过以免误删）
      if ((entry.removes || []).length > 0) {
        const tree = await bookmarkService.getTree();
        const findNode = (root, id) => {
          if (!root) return null;
          if (root.id === id) return root;
          for (const c of root.children || []) {
            const hit = findNode(c, id);
            if (hit) return hit;
          }
          return null;
        };
        for (const folderId of entry.removes) {
          try {
            const folder = findNode(tree[0], folderId);
            if (!folder) continue;
            if ((folder.children || []).length > 0) {
              console.warn("undo skip non-empty created folder:", folderId);
              continue;
            }
            await bookmarkService.remove(folderId, true);
          } catch (err) {
            console.warn("undo remove folder skipped:", folderId, err);
          }
        }
      }

      // 3) 重建已删除节点（按原 sibling index 升序）
      const restores = [...(entry.restores || [])].sort((a, b) => {
        if (a.parentId === b.parentId) return (a.index || 0) - (b.index || 0);
        return String(a.parentId).localeCompare(String(b.parentId));
      });
      for (const snap of restores) {
        await recreateSubtree(
          bookmarkService,
          snap,
          snap.parentId,
          typeof snap.index === "number" ? snap.index : undefined
        );
      }

      return { ok: true, label: entry.label };
    } catch (err) {
      return {
        ok: false,
        label: entry.label,
        error: err?.message || String(err)
      };
    }
  }
};
