/**
 * 网站域名解析与按域名智能归类引擎
 * 支持提取主域名、匹配知名网站中文/品牌名称，并生成可视化归类预览方案
 */

const MULTI_PART_TLDS = new Set([
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "ac.cn",
  "com.hk",
  "edu.hk",
  "com.tw",
  "co.uk",
  "org.uk",
  "ac.uk",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.kr",
  "com.au",
  "com.sg"
]);

/**
 * 常见网站域名到友好文件夹名称的映射表
 */
const KNOWN_DOMAIN_LABELS = {
  "github.com": "GitHub",
  "github.io": "GitHub Pages",
  "gitlab.com": "GitLab",
  "gitee.com": "Gitee 码云",
  "stackoverflow.com": "Stack Overflow",
  "stackexchange.com": "Stack Exchange",
  "mozilla.org": "MDN / Mozilla",
  "chrome.com": "Chrome 开发文档",
  "web.dev": "Web.dev",
  "typescriptlang.org": "TypeScript",
  "reactjs.org": "React",
  "react.dev": "React",
  "vuejs.org": "Vue.js",
  "npmjs.com": "NPM",
  "nodejs.org": "Node.js",
  "python.org": "Python",
  "rust-lang.org": "Rust",
  "go.dev": "Go 语言",
  "juejin.cn": "稀土掘金",
  "csdn.net": "CSDN",
  "cnblogs.com": "博客园",
  "oschina.net": "开源中国",
  "segmentfault.com": "SegmentFault 思否",
  "v2ex.com": "V2EX",
  "zhihu.com": "知乎",
  "bilibili.com": "哔哩哔哩 (B站)",
  "youtube.com": "YouTube",
  "youtu.be": "YouTube",
  "google.com": "Google",
  "google.com.hk": "Google",
  "bing.com": "Bing 必应",
  "baidu.com": "百度",
  "openai.com": "OpenAI",
  "chatgpt.com": "ChatGPT",
  "claude.ai": "Claude",
  "anthropic.com": "Anthropic",
  "huggingface.co": "Hugging Face",
  "figma.com": "Figma",
  "canva.com": "Canva 可画",
  "dribbble.com": "Dribbble",
  "behance.net": "Behance",
  "notion.so": "Notion",
  "feishu.cn": "飞书",
  "larksuite.com": "Lark / 飞书",
  "yuque.com": "语雀",
  "qq.com": "腾讯 / 微信平台",
  "163.com": "网易",
  "aliyun.com": "阿里云",
  "cloud.tencent.com": "腾讯云",
  "cloudflare.com": "Cloudflare",
  "vercel.com": "Vercel",
  "netlify.com": "Netlify",
  "aws.amazon.com": "AWS",
  "microsoft.com": "Microsoft",
  "apple.com": "Apple",
  "wikipedia.org": "维基百科",
  "reddit.com": "Reddit",
  "x.com": "X (Twitter)",
  "twitter.com": "X (Twitter)",
  "weibo.com": "微博",
  "xiaohongshu.com": "小红书",
  "douban.com": "豆瓣",
  "taobao.com": "淘宝",
  "tmall.com": "天猫",
  "jd.com": "京东",
  "medium.com": "Medium"
};

/**
 * 从 URL 提取完整主机名 (去除 www.) 与可注册主域名
 */
export function parseDomainInfo(rawUrl) {
  if (!rawUrl) {
    return { host: "", rootDomain: "其他协议", label: "其他链接", initial: "#" };
  }

  try {
    const parsed = new URL(rawUrl);
    const protocol = parsed.protocol.replace(":", "").toLowerCase();

    if (protocol !== "http" && protocol !== "https") {
      return {
        host: `${protocol}://`,
        rootDomain: `${protocol}://`,
        label: `浏览器内部页 (${protocol})`,
        initial: protocol.charAt(0).toUpperCase() || "#"
      };
    }

    const cleanHost = parsed.hostname.toLowerCase().replace(/^www\./, "");

    // 处理 localhost 或纯 IP 地址
    if (
      cleanHost === "localhost" ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(cleanHost) ||
      cleanHost.endsWith(".local")
    ) {
      return {
        host: cleanHost,
        rootDomain: "localhost",
        label: "本地开发与内网",
        initial: "L"
      };
    }

    // 优先检查完整子域名映射（例如 gemini.google.com / cloud.tencent.com）
    if (cleanHost === "gemini.google.com" || cleanHost === "aistudio.google.com") {
      return {
        host: cleanHost,
        rootDomain: "gemini.google.com",
        label: "Google Gemini & AI",
        initial: "G"
      };
    }
    if ( KNOWN_DOMAIN_LABELS[cleanHost] ) {
      const label = KNOWN_DOMAIN_LABELS[cleanHost];
      return {
        host: cleanHost,
        rootDomain: cleanHost,
        label,
        initial: getInitialChar(cleanHost)
      };
    }

    // 计算主域名 (eTLD+1)
    const parts = cleanHost.split(".");
    let rootDomain = cleanHost;
    if (parts.length >= 3) {
      const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
      if (MULTI_PART_TLDS.has(lastTwo)) {
        rootDomain = parts.slice(-3).join(".");
      } else {
        rootDomain = parts.slice(-2).join(".");
      }
    }

    const mappedLabel = KNOWN_DOMAIN_LABELS[rootDomain];
    if (mappedLabel) {
      return {
        host: cleanHost,
        rootDomain,
        label: mappedLabel,
        initial: getInitialChar(rootDomain)
      };
    }

    // 为未知域名生成清晰易读的文件夹名称，如 "Cursor (cursor.com)"
    const brandPart = rootDomain.split(".")[0] || rootDomain;
    const capitalized =
      brandPart.length <= 3
        ? brandPart.toUpperCase()
        : brandPart.charAt(0).toUpperCase() + brandPart.slice(1);

    return {
      host: cleanHost,
      rootDomain,
      label: `${capitalized} (${rootDomain})`,
      initial: getInitialChar(brandPart)
    };
  } catch {
    return {
      host: "未知域名",
      rootDomain: "未知域名",
      label: "其他链接",
      initial: "#"
    };
  }
}

function getInitialChar(text) {
  if (!text) return "#";
  const ch = text.trim().charAt(0).toUpperCase();
  return /[A-Z0-9\u4e00-\u9fa5]/.test(ch) ? ch : "#";
}

/**
 * 根据域名字符串生成稳定的柔和主题色（用于无图标时的首字母徽标）
 */
export function getDomainBadgeColor(domain) {
  const palette = [
    "#4f46e5",
    "#2563eb",
    "#0284c7",
    "#0d9488",
    "#059669",
    "#7c3aed",
    "#9333ea",
    "#db2777",
    "#e11d48",
    "#ea580c",
    "#d97706"
  ];
  let hash = 0;
  const str = domain || "default";
  for (let i = 0; i < str.length; i++) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

/**
 * 为指定书签列表生成「按域名自动归类文件夹」的预览计划
 * @param {Array} bookmarks 待归类的书签节点数组（仅包含有 url 的书签）
 * @param {Object} options 配置项
 * @param {number} options.minCount 至少多少个同域名书签才独立建文件夹（默认 2）
 * @param {'keep'|'misc'} options.singletonMode 少于阈值的零散书签处理方式：'keep' 保留原位，'misc' 归入「其他网站」
 * @param {Array} options.existingSubfolders 目标文件夹下已有的子文件夹节点，用于自动复用同名文件夹
 */
export function buildDomainGroupingPlan(
  bookmarks,
  { minCount = 2, singletonMode = "keep", existingSubfolders = [] } = {}
) {
  const domainMap = new Map();

  for (const bm of bookmarks) {
    if (!bm || !bm.url) continue;
    const info = parseDomainInfo(bm.url);
    const key = info.rootDomain;
    if (!domainMap.has(key)) {
      domainMap.set(key, {
        domain: key,
        folderName: info.label,
        bookmarks: []
      });
    }
    domainMap.get(key).bookmarks.push(bm);
  }

  const existingFolderByName = new Map();
  for (const folder of existingSubfolders) {
    if (folder && !folder.url && folder.title) {
      existingFolderByName.set(folder.title.trim().toLowerCase(), folder);
    }
  }

  const groups = [];
  const singletons = [];

  for (const entry of domainMap.values()) {
    if (entry.bookmarks.length >= minCount) {
      const matchedFolder = existingFolderByName.get(
        entry.folderName.trim().toLowerCase()
      );
      groups.push({
        key: entry.domain,
        domain: entry.domain,
        folderName: matchedFolder ? matchedFolder.title : entry.folderName,
        existingFolderId: matchedFolder ? matchedFolder.id : null,
        bookmarks: entry.bookmarks,
        selected: true
      });
    } else {
      singletons.push(...entry.bookmarks);
    }
  }

  // 按书签数量降序排列
  groups.sort((a, b) => b.bookmarks.length - a.bookmarks.length);

  if (singletonMode === "misc" && singletons.length > 0) {
    const miscTitle = "其他零散网站";
    const matchedMisc = existingFolderByName.get(miscTitle.toLowerCase());
    groups.push({
      key: "__misc__",
      domain: "零散域名汇总",
      folderName: matchedMisc ? matchedMisc.title : miscTitle,
      existingFolderId: matchedMisc ? matchedMisc.id : null,
      bookmarks: singletons,
      selected: true,
      isMisc: true
    });
  }

  const totalAffected = groups.reduce((acc, g) => acc + g.bookmarks.length, 0);

  return {
    groups,
    keptSingletonsCount: singletonMode === "keep" ? singletons.length : 0,
    totalAffected
  };
}
