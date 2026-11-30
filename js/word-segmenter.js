/**
 * 智能中英文分词与高频关键词提取模块 (WordSegmenter)
 *
 * 核心实现：
 * 1. 基于浏览器/V8 原生内置的 ICU 分词标准 API：Intl.Segmenter("zh-CN", { granularity: "word" })
 *    无需引入数 MB 的外部词典，零体积开销、原生 C++ 级分词速度。
 * 2. 结合常见技术/互联网复合词修正（如将单字碎片合并为「优化」「大模型」「小程序」等）
 *    与中英文停用词（Stopwords）/ URL 协议噪音过滤，精准提炼有检索价值的「高频主题分词」。
 */

// 仅保护容易被基础 ICU 拆成单字碎片的专有词/术语（常规词组如「前端+开发」交由 Segmenter 切分以获得更高聚合度）
const PROTECTED_COMPOUND_WORDS = [
  "人工智能",
  "机器学习",
  "深度学习",
  "大模型",
  "性能优化",
  "响应式",
  "设计模式",
  "数据结构",
  "云原生",
  "微服务",
  "小程序",
  "公众号",
  "稀土掘金",
  "哔哩哔哩",
  "工作流",
  "知识库",
  "提示词"
];

// 中文虚词、代词及网页标题无意义噪音停用词
const ZH_STOPWORDS = new Set([
  "的", "了", "和", "与", "及", "或", "在", "是", "有", "也", "都", "就", "而", "及", "着", "之",
  "一个", "没有", "我们", "你们", "他们", "什么", "怎么", "如何", "为什么", "可以", "就是", "这个",
  "那个", "自己", "这里", "那里", "以及", "通过", "进行", "使用", "基于", "关于", "相关", "更多",
  "问题", "答案", "有问题", "就会有", "干杯", "欢迎", "访问", "登录", "注册", "网页", "网站",
  "首页", "主页", "官网", "官方", "平台", "中心", "页面", "正在", "加载", "查看", "全部", "其他",
  "未命名", "文件夹", "书签", "待阅读", "常用"
]);

// 英文停用词与 URL 结构噪音词
const EN_STOPWORDS = new Set([
  "http", "https", "www", "com", "cn", "net", "org", "edu", "gov", "io", "dev", "app", "ai",
  "co", "uk", "jp", "hk", "tw", "me", "cc", "xyz", "top", "info", "biz", "so",
  "html", "htm", "php", "jsp", "asp", "aspx", " index", "index", "home", "main", "default",
  "page", "view", "list", "detail", "item", "post", "article", "p", "v", "s", "zh", "en", "ch",
  "the", "and", "for", "with", "from", "that", "this", "are", "was", "were", "been", "have",
  "has", "had", "not", "but", "what", "all", "can", "when", "where", "who", "will", "more",
  "about", "into", "over", "after", "your", "their", "our", "out", "new", "how", "why",
  "learn", "docs", "doc"
]);

// 允许保留的高价值两字母英文缩写词（避免被短词过滤误伤）
const SHORT_TECH_ALLOWLIST = new Set([
  "ai", "ui", "ux", "js", "ts", "go", "py", "db", "os", "vm", "ci", "cd", "pr", "qa", "3d", "vr", "ar"
]);

const zhSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

/**
 * 判断字符串是否包含中文字符
 */
function hasChinese(str) {
  return /[\u4e00-\u9fff]/.test(str);
}

/**
 * 对单段文本执行智能中英文分词，返回保留原始大小写的词元列表
 */
export function segmentTextToWords(rawText) {
  if (!rawText || typeof rawText !== "string") return [];

  const results = [];
  const compoundHits = [];
  let workingText = rawText;

  // 1. 先提取受保护的高价值中文复合词并从待切分文本中占位剔除，避免同时产生「性能优化」与冗余子词「性能」「优化」
  for (const compound of PROTECTED_COMPOUND_WORDS) {
    if (workingText.includes(compound)) {
      compoundHits.push(compound);
      workingText = workingText.split(compound).join(" ");
    }
  }

  // 2. 使用浏览器原生 V8/ICU Intl.Segmenter 执行标准词汇粒度切分
  let rawTokens = [];
  if (zhSegmenter) {
    for (const part of zhSegmenter.segment(workingText)) {
      if (part.isWordLike) {
        rawTokens.push(part.segment.trim());
      }
    }
  } else {
    // 极端环境无 Intl.Segmenter 时的正则降级方案
    rawTokens = workingText.match(/[\u4e00-\u9fff]{2,}|[A-Za-z][A-Za-z0-9+#.-]{1,}/g) || [];
  }

  // 3. 中文常见词缀吸附（如 ICU 将「模块化」「容器化」「可扩展性」的尾缀单字切开时吸附回前词，避免向后错拼）
  const SUFFIX_CHARS = new Set(["化", "式", "性", "型", "端", "库", "栈", "件"]);
  const mergedTokens = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const curr = rawTokens[i];
    const next = rawTokens[i + 1];
    if (
      curr &&
      next &&
      hasChinese(curr) &&
      curr.length <= 3 &&
      SUFFIX_CHARS.has(next)
    ) {
      mergedTokens.push(curr + next);
      i += 1;
    } else {
      mergedTokens.push(curr);
    }
  }

  // 4. 过滤停用词、单字碎片、纯数字与噪音词
  for (const token of [...compoundHits, ...mergedTokens]) {
    if (!token) continue;
    const lower = token.toLowerCase();

    // 过滤纯数字（如年份 2026、端口号、ID 等）
    if (/^\d+$/.test(lower)) continue;

    if (hasChinese(token)) {
      // 中文词保留 >= 2 字且不在停用词表中的实词
      if (token.length < 2 || token.length > 10) continue;
      if (ZH_STOPWORDS.has(token)) continue;
      results.push(token);
    } else if (/^[a-z0-9+#.-]+$/i.test(token)) {
      // 英文/技术词过滤
      const cleanEn = token.replace(/^[.-]+|[.-]+$/g, "");
      const cleanLower = cleanEn.toLowerCase();
      if (!cleanLower || cleanLower.length > 24) continue;
      if (cleanLower.length < 2) continue;
      if (cleanLower.length === 2 && !SHORT_TECH_ALLOWLIST.has(cleanLower)) continue;
      if (EN_STOPWORDS.has(cleanLower)) continue;
      results.push(cleanEn);
    }
  }

  return results;
}

/**
 * 从单个书签节点提取去重后的核心语义分词列表
 * 主要提取自：书签标题 + 友好站点名称 + 所在自定义文件夹名 + URL 有意义路径词
 */
export function extractBookmarkSegments({ title = "", url = "", domainLabel = "", folderTitle = "" }) {
  let urlPathWords = "";
  if (url) {
    try {
      const parsed = new URL(url);
      // 取域名主品牌词与有意义的非哈希短路径词（跳过过长 ID 串）
      const hostParts = parsed.hostname
        .replace(/^www\./i, "")
        .split(".")
        .filter((p) => p && !EN_STOPWORDS.has(p.toLowerCase()));
      const pathParts = decodeURIComponent(parsed.pathname)
        .split(/[/_-]+/)
        .filter((p) => p && p.length >= 2 && p.length <= 18 && !/^\d+$/.test(p));
      urlPathWords = [...hostParts, ...pathParts.slice(0, 4)].join(" ");
    } catch {
      // ignore invalid URL
    }
  }

  const rawWords = [
    ...segmentTextToWords(title),
    ...segmentTextToWords(domainLabel),
    ...segmentTextToWords(folderTitle),
    ...segmentTextToWords(urlPathWords)
  ];

  // 同一书签内部按小写键去重（保证每个书签对某词的文档频率 DF 只计 1 次）
  const uniqueByKey = new Map();
  for (const w of rawWords) {
    const key = w.toLowerCase();
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, w);
    }
  }

  return Array.from(uniqueByKey.entries()).map(([key, display]) => ({
    key,
    display,
    lang: hasChinese(display) ? "zh" : "en"
  }));
}

/**
 * 对任意书签节点集合动态聚合计算高频分词排行榜（用于当前文件夹/筛选范围的局部词频透视）
 */
export function aggregateWordFrequencies(bookmarkNodes) {
  const statsMap = new Map();

  for (const bm of bookmarkNodes) {
    if (!bm || !bm.url) continue;
    const segs =
      bm._segmentsMeta ||
      extractBookmarkSegments({
        title: bm.title || "",
        url: bm.url || "",
        domainLabel: bm._domainInfo?.label || "",
        folderTitle:
          bm._pathTitles?.length > 1
            ? bm._pathTitles[bm._pathTitles.length - 1]
            : ""
      });

    for (const { key, display, lang } of segs) {
      if (!statsMap.has(key)) {
        statsMap.set(key, {
          key,
          word: display,
          lang,
          count: 0,
          casingVotes: new Map(),
          bookmarkIds: []
        });
      }
      const entry = statsMap.get(key);
      entry.count += 1;
      entry.bookmarkIds.push(bm.id);
      entry.casingVotes.set(display, (entry.casingVotes.get(display) || 0) + 1);
    }
  }

  const list = [];
  for (const entry of statsMap.values()) {
    // 选出出现次数最多的自然大小写形式（如 "GitHub" 优于 "github"）
    let bestWord = entry.word;
    let bestVotes = -1;
    for (const [form, votes] of entry.casingVotes.entries()) {
      if (votes > bestVotes || (votes === bestVotes && /[A-Z]/.test(form))) {
        bestVotes = votes;
        bestWord = form;
      }
    }
    list.push({
      key: entry.key,
      word: bestWord,
      lang: entry.lang,
      count: entry.count,
      bookmarkIds: entry.bookmarkIds
    });
  }

  list.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word, "zh-CN"));
  return list;
}
