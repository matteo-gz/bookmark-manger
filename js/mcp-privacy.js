/**
 * 书签栏管家 Pro - MCP 隐私脱敏与分级授权引擎
 *
 * 同时兼容 MV3 Service Worker (importScripts) 与普通页面 (<script>)，
 * 挂载在 globalThis.BookmarkMcpPrivacy 上。
 *
 * 四级可见性策略（子域规则优先于主域规则；私有/内网地址强制 blocked）：
 *   - "blocked"   : 私人隐藏 —— MCP 完全不可见、不可检索、不可修改
 *   - "root_only" : 仅暴露主域 eTLD+1（默认，如 www.apple.com/a?token=1 -> apple.com）
 *   - "host_only" : 暴露完整子域名（如 a.github.com），不暴露路径与查询参数
 *   - "full_url"  : 完全公开完整 URL（如 csdn.net 文章页）
 */

(function initBookmarkMcpPrivacy(rootScope) {
  const PRIVACY_LEVELS = ["blocked", "root_only", "host_only", "full_url"];

  // 常见二级公共后缀（eTLD），确保 news.sina.com.cn -> sina.com.cn 而非 com.cn
  const MULTI_PART_SUFFIXES = new Set([
    "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn", "mil.cn",
    "com.hk", "org.hk", "edu.hk", "gov.hk", "net.hk",
    "com.tw", "org.tw", "edu.tw", "gov.tw", "net.tw", "idv.tw",
    "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk",
    "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "ed.jp",
    "co.kr", "or.kr", "go.kr", "ac.kr", "re.kr",
    "com.au", "net.au", "org.au", "edu.au", "gov.au",
    "com.sg", "org.sg", "edu.sg", "gov.sg",
    "com.my", "org.my", "edu.my", "gov.my",
    "com.br", "org.br", "gov.br", "edu.br",
    "co.in", "org.in", "gov.in", "ac.in", "net.in",
    "co.nz", "org.nz", "govt.nz", "ac.nz",
    "co.za", "org.za", "gov.za",
    "com.mx", "org.mx", "gob.mx",
    "com.tr", "org.tr", "gov.tr",
    "com.vn", "org.vn", "gov.vn",
    "com.ar", "org.ar", "gob.ar",
    "eu.org", "github.io", "gitlab.io", "pages.dev", "vercel.app", "netlify.app"
  ]);

  const PRIVATE_TLDS = new Set([
    "local", "localhost", "internal", "intranet", "lan", "home", "corp", "localdomain", "private"
  ]);

  function isPrivateIp(host) {
    // IPv6 loopback / link-local / unique-local
    if (host.startsWith("[") || host.includes(":")) {
      const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
      if (bare === "::1" || bare.startsWith("fe80:") || bare.startsWith("fc") || bare.startsWith("fd")) {
        return true;
      }
      return true; // 裸 IPv6 默认按私有地址处理
    }

    // IPv4
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!ipv4) return false;
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return true; // 裸公网 IP 也默认视为非域名私有/自建服务
  }

  function extractRootDomain(host) {
    const parts = host.split(".").filter(Boolean);
    if (parts.length < 2) return "";
    if (parts.length >= 3) {
      const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
      if (MULTI_PART_SUFFIXES.has(lastTwo)) {
        return `${parts[parts.length - 3]}.${lastTwo}`;
      }
    }
    return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  }

  function extractDomainInfo(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") {
      return { isPrivate: true, host: "", rootDomain: "", protocol: "" };
    }
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (_) {
      return { isPrivate: true, host: "", rootDomain: "", protocol: "" };
    }

    const protocol = (parsed.protocol || "").toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") {
      return { isPrivate: true, host: "", rootDomain: "", protocol };
    }

    const host = (parsed.hostname || "").toLowerCase().replace(/\.$/, "");
    if (!host || host === "localhost" || !host.includes(".") || isPrivateIp(host)) {
      return { isPrivate: true, host, rootDomain: "", protocol };
    }

    const tld = host.slice(host.lastIndexOf(".") + 1);
    if (PRIVATE_TLDS.has(tld)) {
      return { isPrivate: true, host, rootDomain: "", protocol };
    }

    const rootDomain = extractRootDomain(host);
    if (!rootDomain) {
      return { isPrivate: true, host, rootDomain: "", protocol };
    }

    return { isPrivate: false, host, rootDomain, protocol };
  }

  function normalizePolicyLevel(level) {
    return PRIVACY_LEVELS.includes(level) ? level : "root_only";
  }

  function resolveBookmarkPolicy(rawUrl, policyStore, nodeId) {
    const info = extractDomainInfo(rawUrl);
    if (info.isPrivate) {
      return { level: "blocked", reason: "private_address", info };
    }
    const bookmarkPolicies = policyStore?.bookmarkPolicies || {};
    const hostPolicies = policyStore?.hostPolicies || {};
    const rootPolicies = policyStore?.rootPolicies || {};

    if (nodeId && bookmarkPolicies[nodeId] && PRIVACY_LEVELS.includes(bookmarkPolicies[nodeId])) {
      return { level: bookmarkPolicies[nodeId], reason: "bookmark_override", info };
    }
    if (hostPolicies[info.host] && PRIVACY_LEVELS.includes(hostPolicies[info.host])) {
      return { level: hostPolicies[info.host], reason: "host_override", info };
    }
    if (rootPolicies[info.rootDomain] && PRIVACY_LEVELS.includes(rootPolicies[info.rootDomain])) {
      return { level: rootPolicies[info.rootDomain], reason: "root_policy", info };
    }
    return { level: "root_only", reason: "default", info };
  }

  function sanitizeBookmarkNode(node, policyStore, profilesStore) {
    const resolved = resolveBookmarkPolicy(node.url, policyStore, node.id);
    if (resolved.level === "blocked") {
      return null;
    }

    const out = {
      id: node.id,
      type: "bookmark",
      title: node.title || "",
      domain: resolved.info.rootDomain,
      visibility: resolved.level
    };

    if (resolved.level === "host_only" || resolved.level === "full_url") {
      out.host = resolved.info.host;
    }
    if (resolved.level === "full_url") {
      out.url = node.url;
    }

    const profile = profilesStore?.[resolved.info.rootDomain];
    if (profile) {
      out.domainProfile = {
        category: profile.category || "",
        siteType: profile.siteType || "",
        summary: profile.summary || ""
      };
    }

    return out;
  }

  rootScope.BookmarkMcpPrivacy = {
    PRIVACY_LEVELS,
    extractDomainInfo,
    normalizePolicyLevel,
    resolveBookmarkPolicy,
    sanitizeBookmarkNode
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
