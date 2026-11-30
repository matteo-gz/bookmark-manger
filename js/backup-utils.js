/**
 * 书签备份导出与恢复工具模块
 * 支持：
 * 1. JSON 完整结构化导出与解析
 * 2. Netscape Bookmark HTML 标准格式导出与解析（兼容 Chrome / Edge / Firefox 原生导入导出）
 * 3. 安全恢复到独立备份文件夹 或 智能去重合并导入
 */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatDateStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatDateTimeReadable(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

/**
 * 统计节点树中的书签数与文件夹数
 */
export function countTreeStats(nodes) {
  let bookmarks = 0;
  let folders = 0;

  function walk(list, isTopRoot = false) {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item) continue;
      if (item.url) {
        bookmarks += 1;
      } else {
        if (!isTopRoot && item.id !== "0") folders += 1;
        if (Array.isArray(item.children)) {
          walk(item.children, false);
        }
      }
    }
  }

  walk(nodes, true);
  return { bookmarks, folders };
}

/**
 * 生成 JSON 完整备份文本与文件名
 */
export function serializeBookmarksToJson(tree) {
  const cleanNode = (node) => {
    const item = {
      title: node.title || "",
      dateAdded: node.dateAdded || Date.now()
    };
    if (node.folderType) item.folderType = node.folderType;
    if (node.url) {
      item.url = node.url;
    } else {
      item.children = Array.isArray(node.children)
        ? node.children.map(cleanNode)
        : [];
    }
    return item;
  };

  const rootChildren = (tree[0]?.children || []).map(cleanNode);
  const stats = countTreeStats(rootChildren);
  const payload = {
    app: "chrome-bookmark-manager-pro",
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    stats,
    roots: rootChildren
  };

  return {
    filename: `bookmarks-backup-${formatDateStamp()}.json`,
    mimeType: "application/json;charset=utf-8",
    content: JSON.stringify(payload, null, 2)
  };
}

/**
 * 生成标准 Netscape Bookmark HTML 格式（可直接导入任何主流浏览器）
 */
export function serializeBookmarksToHtml(tree) {
  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- This is an automatically generated file.",
    "     It will be read and overwritten.",
    "     DO NOT EDIT! -->",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
    "<DL><p>"
  ];

  function renderNodes(nodes, depth) {
    const indent = "    ".repeat(depth);
    for (const node of nodes) {
      if (!node) continue;
      const addDate = Math.floor((node.dateAdded || Date.now()) / 1000);
      if (node.url) {
        lines.push(
          `${indent}<DT><A HREF="${escapeHtml(node.url)}" ADD_DATE="${addDate}">${escapeHtml(
            node.title || node.url
          )}</A>`
        );
      } else {
        const isToolbar =
          node.folderType === "bookmarks-bar" || node.id === "1";
        const toolbarAttr = isToolbar ? ' PERSONAL_TOOLBAR_FOLDER="true"' : "";
        lines.push(
          `${indent}<DT><H3 ADD_DATE="${addDate}"${toolbarAttr}>${escapeHtml(
            node.title || "未命名文件夹"
          )}</H3>`
        );
        lines.push(`${indent}<DL><p>`);
        if (Array.isArray(node.children)) {
          renderNodes(node.children, depth + 1);
        }
        lines.push(`${indent}</DL><p>`);
      }
    }
  }

  const rootChildren = tree[0]?.children || [];
  renderNodes(rootChildren, 1);
  lines.push("</DL><p>");

  return {
    filename: `bookmarks-${formatDateStamp()}.html`,
    mimeType: "text/html;charset=utf-8",
    content: lines.join("\n")
  };
}

/**
 * 触发浏览器下载备份文件
 */
export function triggerFileDownload({ filename, mimeType, content }) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * 解析用户上传的 .json 或 .html 备份文件，统一返回标准树节点数组
 */
export function parseBackupContent(rawText, fileName = "") {
  const trimmed = (rawText || "").trim();
  if (!trimmed) {
    throw new Error("备份文件内容为空");
  }

  const isJson =
    fileName.toLowerCase().endsWith(".json") ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[");

  if (isJson) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("JSON 备份文件格式解析失败，请检查文件是否完整");
    }

    let roots = [];
    if (Array.isArray(parsed?.roots)) {
      roots = parsed.roots;
    } else if (Array.isArray(parsed)) {
      roots = parsed[0]?.id === "0" && parsed[0]?.children ? parsed[0].children : parsed;
    } else if (parsed?.children && Array.isArray(parsed.children)) {
      roots = parsed.children;
    } else {
      throw new Error("无法识别该 JSON 文件的书签结构");
    }

    const stats = countTreeStats(roots);
    return { format: "JSON", roots, stats };
  }

  // 解析 Netscape HTML 书签文件
  const parser = new DOMParser();
  const doc = parser.parseFromString(trimmed, "text/html");
  const rootDl = doc.querySelector("dl");
  if (!rootDl) {
    throw new Error("未在 HTML 文件中找到有效的书签列表 (<DL>)");
  }

  function parseDlElement(dlEl) {
    const items = [];
    const children = Array.from(dlEl.children);

    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      const tag = el.tagName.toUpperCase();

      if (tag === "DT") {
        // DT 内部通常包含 H3 (文件夹) 或 A (书签)，有时子 DL 在 DT 内部，有时紧跟在 DT 后面
        const directLink = Array.from(el.children).find(
          (c) => c.tagName.toUpperCase() === "A"
        );
        const directHeader = Array.from(el.children).find(
          (c) => c.tagName.toUpperCase() === "H3"
        );

        if (directLink) {
          const href = directLink.getAttribute("href") || "";
          if (href) {
            items.push({
              title: directLink.textContent.trim() || href,
              url: href
            });
          }
        } else if (directHeader) {
          const folderTitle = directHeader.textContent.trim() || "导入的文件夹";
          const isToolbar =
            directHeader.getAttribute("personal_toolbar_folder") === "true";
          let nestedDl = Array.from(el.children).find(
            (c) => c.tagName.toUpperCase() === "DL"
          );
          if (!nestedDl && children[i + 1]?.tagName.toUpperCase() === "DL") {
            nestedDl = children[i + 1];
            i += 1;
          }
          items.push({
            title: folderTitle,
            folderType: isToolbar ? "bookmarks-bar" : undefined,
            children: nestedDl ? parseDlElement(nestedDl) : []
          });
        }
      } else if (tag === "P") {
        // 某些浏览器生成的 HTML 会把 DT 包裹在 <p> 中
        const innerItems = parseDlElement(el);
        items.push(...innerItems);
      }
    }

    return items;
  }

  const roots = parseDlElement(rootDl);
  const stats = countTreeStats(roots);
  return { format: "HTML", roots, stats };
}

/**
 * 执行书签恢复 / 导入
 * @param {Object} bookmarkService BookmarkService 实例
 * @param {Array} parsedRoots 解析得到的树节点列表
 * @param {Object} options 导入选项
 * @param {string} options.targetFolderId 目标存放文件夹 ID（如书签栏 "1"）
 * @param {'new_folder'|'merge'} options.mode 'new_folder' 安全新建独立备份目录；'merge' 合并去重导入
 * @param {Function} options.onProgress 进度回调
 */
export async function restoreBookmarks(
  bookmarkService,
  parsedRoots,
  { targetFolderId, mode = "new_folder", onProgress } = {}
) {
  let createdBookmarks = 0;
  let createdFolders = 0;
  let skippedDuplicates = 0;

  // 若备份文件顶层就是单个「书签栏」系统目录且其同级只有系统目录，避免多余套壳可保留清晰层级
  let containerId = targetFolderId;

  if (mode === "new_folder") {
    const containerFolder = await bookmarkService.create({
      parentId: targetFolderId,
      title: `恢复的书签 (${formatDateTimeReadable()})`
    });
    containerId = containerFolder.id;
    createdFolders += 1;
  }

  // 获取当前最新树，用于合并模式下匹配已有同名文件夹与已有 URL
  const currentTree = await bookmarkService.getTree();
  const folderLookup = new Map();
  function indexCurrentFolders(node) {
    if (!node || node.url) return;
    folderLookup.set(node.id, node);
    if (Array.isArray(node.children)) {
      node.children.forEach(indexCurrentFolders);
    }
  }
  indexCurrentFolders(currentTree[0]);

  async function importNodeList(nodes, parentId) {
    const parentNode = folderLookup.get(parentId);
    const existingChildren = parentNode?.children || [];

    for (const item of nodes) {
      if (!item) continue;

      if (item.url) {
        if (mode === "merge") {
          const duplicate = existingChildren.some(
            (c) => c.url && c.url === item.url
          );
          if (duplicate) {
            skippedDuplicates += 1;
            continue;
          }
        }
        const created = await bookmarkService.create({
          parentId,
          title: item.title || item.url,
          url: item.url
        });
        existingChildren.push(created);
        createdBookmarks += 1;
        if (onProgress) onProgress({ createdBookmarks, createdFolders, skippedDuplicates });
      } else {
        // 文件夹节点
        let nextParentId = null;
        if (mode === "merge") {
          // 如果备份节点本身是「书签栏」且导入目标就是书签栏，直接展开其子项合并到目标书签栏
          const isBarWrapper =
            item.folderType === "bookmarks-bar" ||
            item.title === "书签栏" ||
            item.title === "Bookmarks bar" ||
            item.title === "Bookmarks Toolbar";
          if (isBarWrapper && parentId === targetFolderId) {
            nextParentId = targetFolderId;
          } else {
            const matchedFolder = existingChildren.find(
              (c) =>
                !c.url &&
                (c.title || "").trim().toLowerCase() ===
                  (item.title || "").trim().toLowerCase()
            );
            if (matchedFolder) {
              nextParentId = matchedFolder.id;
            }
          }
        }

        if (!nextParentId) {
          const newFolder = await bookmarkService.create({
            parentId,
            title: item.title || "未命名文件夹"
          });
          newFolder.children = [];
          folderLookup.set(newFolder.id, newFolder);
          existingChildren.push(newFolder);
          nextParentId = newFolder.id;
          createdFolders += 1;
        }

        if (Array.isArray(item.children) && item.children.length > 0) {
          await importNodeList(item.children, nextParentId);
        }
      }
    }
  }

  await importNodeList(parsedRoots, containerId);

  return {
    containerId,
    createdBookmarks,
    createdFolders,
    skippedDuplicates
  };
}
