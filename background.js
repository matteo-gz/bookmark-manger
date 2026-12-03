/**
 * 书签栏管家 Pro - Background Service Worker (Manifest V3)
 * 负责打开/聚焦独立全屏管理页、注册网页右键快捷菜单，以及本地 MCP Bridge 通信
 */

importScripts("js/mcp-privacy.js", "js/mcp-bridge.js");

const MANAGER_PATH = "manager.html";

/**
 * 打开或聚焦已存在的全屏书签管理标签页
 */
async function openOrFocusManagerTab() {
  const managerUrl = chrome.runtime.getURL(MANAGER_PATH);
  const existingTabs = await chrome.tabs.query({ url: `${managerUrl}*` });

  if (existingTabs.length > 0) {
    const targetTab = existingTabs[0];
    await chrome.tabs.update(targetTab.id, { active: true });
    if (targetTab.windowId) {
      await chrome.windows.update(targetTab.windowId, { focused: true });
    }
    return;
  }

  await chrome.tabs.create({ url: managerUrl, active: true });
}

/**
 * 获取 Chrome 书签栏根文件夹 ID（兼容不同版本 Chrome）
 */
async function getBookmarksBarId() {
  const tree = await chrome.bookmarks.getTree();
  const rootChildren = tree[0]?.children || [];
  const barNode =
    rootChildren.find((n) => n.folderType === "bookmarks-bar") ||
    rootChildren.find((n) => n.id === "1") ||
    rootChildren[0];
  return barNode ? barNode.id : "1";
}

// 点击扩展图标时打开全屏管理页
chrome.action.onClicked.addListener(() => {
  openOrFocusManagerTab();
});

// 安装或更新扩展时初始化右键菜单
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "open-bookmark-manager",
      title: "打开书签栏管家全屏面板",
      contexts: ["action", "page"]
    });

    chrome.contextMenus.create({
      id: "quick-add-to-bar",
      title: "快速收藏当前页到书签栏",
      contexts: ["page"]
    });

    chrome.contextMenus.create({
      id: "quick-add-link-to-bar",
      title: "将此链接收藏到书签栏",
      contexts: ["link"]
    });
  });
});

// 处理右键菜单点击
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "open-bookmark-manager") {
    await openOrFocusManagerTab();
    return;
  }

  if (info.menuItemId === "quick-add-to-bar" && tab?.url) {
    if (tab.url.startsWith("chrome://") || tab.url.startsWith("chrome-extension://")) {
      return;
    }
    const barId = await getBookmarksBarId();
    const existing = await chrome.bookmarks.search({ url: tab.url });
    const alreadyInBar = existing.some((item) => item.parentId === barId);
    if (!alreadyInBar) {
      await chrome.bookmarks.create({
        parentId: barId,
        title: tab.title || tab.url,
        url: tab.url
      });
    }
    return;
  }

  if (info.menuItemId === "quick-add-link-to-bar" && info.linkUrl) {
    const barId = await getBookmarksBarId();
    const existing = await chrome.bookmarks.search({ url: info.linkUrl });
    const alreadyInBar = existing.some((item) => item.parentId === barId);
    if (!alreadyInBar) {
      await chrome.bookmarks.create({
        parentId: barId,
        title: info.selectionText || info.linkUrl,
        url: info.linkUrl
      });
    }
  }
});
