/**
 * 纯本地统计语义空间引擎 (SemanticSpaceEngine)
 *
 * 数学模型与算法管线：
 * 1. 平滑 TF-IDF 特征加权：区分核心主题词与泛化高频词。
 * 2. 词汇共现图谱 (PPMI + Ochiai 混合关联度)：
 *    - 同书签共现（强语义耦合，权重 1.0）
 *    - 同自定义文件夹上下文共现（弱上下文耦合，权重 0.32，帮助连接同目录不同字面词）
 * 3. 二阶语义扩散 (2-Hop Semantic Diffusion)：
 *    - 通过共享中间概念词推导未直接共现词汇间的潜在语义距离（如 React <-> 前端 <-> Vue）。
 * 4. 书签稠密化语义向量与余弦相似度 (Cosine Similarity)：
 *    - 将每条书签的原始词向量沿语义邻接矩阵做一步平滑扩散并做 L2 归一化，支持跨文件夹发现相似书签。
 * 5. 无监督语义主题聚类 (Agglomerative Cosine Community Clustering)：
 *    - 突破域名限制，按书签语义向量相似度自动聚合成主题簇并生成可读文件夹名称。
 */

import { extractBookmarkSegments } from "./word-segmenter.js";
import { parseDomainInfo } from "./domain-classifier.js";

const MAX_NEIGHBORS_PER_WORD = 20;
const MAX_SIMILAR_BOOKMARKS = 10;
const MAX_VECTOR_DIMS_PER_DOC = 28;

/**
 * 构建全库语义空间模型（词近邻关系、书签语义向量、相似书签推荐与二维星图拓扑数据）
 */
export function buildSemanticSpaceModel(bookmarkNodes) {
  const validBookmarks = bookmarkNodes.filter((b) => b && b.url);
  const N = validBookmarks.length;

  if (N === 0) {
    return {
      wordNeighborsMap: new Map(),
      bookmarkSemanticMap: new Map(),
      graphData: { wordNodes: [], bookmarkNodes: [], edges: [] },
      semanticEdgesCount: 0
    };
  }

  // 1. 提取每条书签的分词特征与目录分组上下文
  const docFeatures = []; // [{ bm, termWeights: Map<key, weight>, folderId }]
  const termDocFreq = new Map(); // key -> df
  const termDisplayVotes = new Map(); // key -> Map<display, count>
  const termLangMap = new Map();
  const folderDocsMap = new Map(); // parentId -> doc indices

  validBookmarks.forEach((bm, docIdx) => {
    const domainInfo = bm._domainInfo || parseDomainInfo(bm.url);
    const titleSegs = extractBookmarkSegments({
      title: bm.title || "",
      url: "",
      domainLabel: "",
      folderTitle: ""
    });
    const fullSegs =
      bm._segmentsMeta ||
      extractBookmarkSegments({
        title: bm.title || "",
        url: bm.url || "",
        domainLabel: domainInfo.label,
        folderTitle:
          bm._pathTitles?.length > 1
            ? bm._pathTitles[bm._pathTitles.length - 1]
            : ""
      });

    const titleKeySet = new Set(titleSegs.map((s) => s.key));
    const termWeights = new Map();

    for (const seg of fullSegs) {
      // 标题直出词汇权重更高 (2.0)，域名与目录补充上下文权重适中 (1.15)
      const w = titleKeySet.has(seg.key) ? 2.0 : 1.15;
      termWeights.set(seg.key, Math.max(termWeights.get(seg.key) || 0, w));
      termLangMap.set(seg.key, seg.lang);

      if (!termDisplayVotes.has(seg.key)) {
        termDisplayVotes.set(seg.key, new Map());
      }
      const votes = termDisplayVotes.get(seg.key);
      votes.set(seg.display, (votes.get(seg.display) || 0) + 1);
    }

    for (const key of termWeights.keys()) {
      termDocFreq.set(key, (termDocFreq.get(key) || 0) + 1);
    }

    docFeatures.push({ bm, termWeights, parentId: bm.parentId });

    // 仅对非顶级书签栏的自定义子文件夹建立弱上下文共现组
    if (bm.parentId && bm.parentId !== "0" && bm.parentId !== "1" && bm.parentId !== "2") {
      if (!folderDocsMap.has(bm.parentId)) folderDocsMap.set(bm.parentId, []);
      folderDocsMap.get(bm.parentId).push(docIdx);
    }
  });

  // 选出每个词的最佳展示形式与平滑 IDF
  const termDisplay = new Map();
  const termIdf = new Map();
  for (const [key, df] of termDocFreq.entries()) {
    const idf = Math.log(1 + (N + 1) / (df + 0.5));
    termIdf.set(key, idf);

    let bestForm = key;
    let maxV = -1;
    for (const [form, v] of (termDisplayVotes.get(key) || new Map()).entries()) {
      if (v > maxV || (v === maxV && /[A-Z]/.test(form))) {
        maxV = v;
        bestForm = form;
      }
    }
    termDisplay.set(key, bestForm);
  }

  // 2. 构建基于文档概率空间的一阶共现矩阵（同书签强共现 + 同子文件夹上下文弱共现）
  const pairWeightMap = new Map(); // "a\0b" (a < b) -> weighted doc co-occurrence

  const addPairWeight = (k1, k2, delta) => {
    if (k1 === k2) return;
    const [a, b] = k1 < k2 ? [k1, k2] : [k2, k1];
    const pairKey = `${a}\0${b}`;
    pairWeightMap.set(pairKey, (pairWeightMap.get(pairKey) || 0) + delta);
  };

  // 2a. 同书签内部词对共现（标题核心词之间权重更高，抑制 URL 路径尾缀噪音）
  for (const doc of docFeatures) {
    const entries = Array.from(doc.termWeights.entries());
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const [k1, w1] = entries[i];
        const [k2, w2] = entries[j];
        const pairStrength = w1 >= 1.8 && w2 >= 1.8 ? 1.0 : 0.68;
        addPairWeight(k1, k2, pairStrength);
      }
    }
  }

  // 2b. 同一自定义子文件夹下的兄弟书签词对弱共现
  for (const docIndices of folderDocsMap.values()) {
    const capped = docIndices.slice(0, 35);
    for (let i = 0; i < capped.length; i++) {
      const keysA = Array.from(docFeatures[capped[i]].termWeights.keys()).slice(0, 6);
      for (let j = i + 1; j < capped.length; j++) {
        const keysB = Array.from(docFeatures[capped[j]].termWeights.keys()).slice(0, 6);
        for (const ka of keysA) {
          for (const kb of keysB) {
            if (ka !== kb) addPairWeight(ka, kb, 0.28);
          }
        }
      }
    }
  }

  // 3. 基于文档频率 DF 计算平滑 PPMI + Ochiai 余弦混合一阶关联强度 W^(1)
  const firstOrderAdj = new Map(); // key -> Map<neighborKey, score>
  const ensureAdj = (map, k) => {
    if (!map.has(k)) map.set(k, new Map());
    return map.get(k);
  };

  const docCountNorm = Math.max(N, 2);
  for (const [pairKey, rawCo] of pairWeightMap.entries()) {
    const [a, b] = pairKey.split("\0");
    const dfA = termDocFreq.get(a) || 1;
    const dfB = termDocFreq.get(b) || 1;
    const co = Math.min(rawCo, Math.min(dfA, dfB));

    // 文档级点互信息 PMI = ln( P(a,b) / (P(a)*P(b)) )
    const pmi = Math.log((co * docCountNorm + 0.25) / (dfA * dfB + 0.25));
    const normPpmi = pmi > 0 ? Math.min(1, pmi / Math.log(docCountNorm + Math.E)) : 0;

    // 带拉普拉斯平滑 (0.45) 的 Ochiai 余弦关联度，优先奖励高频核心桥梁词
    const ochiai = co / Math.sqrt((dfA + 0.45) * (dfB + 0.45));

    const score = Number(Math.min(0.99, 0.38 * normPpmi + 0.62 * ochiai).toFixed(4));
    if (score >= 0.14) {
      ensureAdj(firstOrderAdj, a).set(b, score);
      ensureAdj(firstOrderAdj, b).set(a, score);
    }
  }

  // 4. 二阶语义扩散 (2-Hop Semantic Diffusion)：发现共享上下文桥接词的潜在近邻词
  const wordNeighborsMap = new Map(); // key -> [{ key, word, score, hop: 1|2, bridgeWord? }]
  let semanticEdgesCount = 0;

  for (const key of termDocFreq.keys()) {
    const directMap = firstOrderAdj.get(key) || new Map();
    const combinedScores = new Map(); // neighborKey -> { score, hop, bridgeWord }

    // 写入一阶直接关联词（同分时更高 DF 的枢纽概念词优先）
    const sortedDirect = Array.from(directMap.entries()).sort(
      (x, y) => y[1] - x[1] || (termDocFreq.get(y[0]) || 0) - (termDocFreq.get(x[0]) || 0)
    );
    for (const [nbKey, s1] of sortedDirect) {
      combinedScores.set(nbKey, { score: s1, hop: 1, bridgeWord: "" });
    }

    // 沿前 8 个最强一阶邻居向外扩散一步（2-hop）
    for (const [midKey, s1] of sortedDirect.slice(0, 8)) {
      if (s1 < 0.18) continue;
      const secondMap = firstOrderAdj.get(midKey);
      if (!secondMap) continue;

      for (const [targetKey, s2] of secondMap.entries()) {
        if (targetKey === key || s2 < 0.18) continue;
        // 采用几何平均衰减 (0.50 * sqrt(s1 * s2)) 保持与一阶相似度相同的量纲尺度
        const diffused = Number((0.5 * Math.sqrt(s1 * s2)).toFixed(4));
        if (diffused < 0.12) continue;

        const existing = combinedScores.get(targetKey);
        if (!existing) {
          combinedScores.set(targetKey, {
            score: diffused,
            hop: 2,
            bridgeWord: termDisplay.get(midKey) || midKey,
            bestPath: diffused
          });
        } else if (existing.hop === 1) {
          // 既有直接共现又有强二阶支撑，适度增强置信度
          existing.score = Number(Math.min(0.99, existing.score + diffused * 0.25).toFixed(4));
        } else {
          // 多条独立中间桥梁词共同指向同一目标词时（矩阵平方累加效应），显著提升二阶语义关联度
          existing.score = Number(Math.min(0.95, existing.score + diffused * 0.65).toFixed(4));
          if (diffused > (existing.bestPath || 0)) {
            existing.bestPath = diffused;
            existing.bridgeWord = termDisplay.get(midKey) || midKey;
          }
        }
      }
    }

    const neighbors = Array.from(combinedScores.entries())
      .map(([nbKey, info]) => ({
        key: nbKey,
        word: termDisplay.get(nbKey) || nbKey,
        df: termDocFreq.get(nbKey) || 1,
        score: info.score,
        hop: info.hop,
        bridgeWord: info.bridgeWord
      }))
      .sort((a, b) => b.score - a.score || b.df - a.df)
      .slice(0, MAX_NEIGHBORS_PER_WORD);

    semanticEdgesCount += neighbors.length;
    wordNeighborsMap.set(key, neighbors);
  }

  // 5. 构建每条书签的二阶平滑语义向量 (L2 Normalized Sparse Vector)
  const docVectors = []; // [{ id, bm, vec: Map<key, normWeight>, rawTerms: Set<key> }]

  for (const doc of docFeatures) {
    const expanded = new Map();
    const rawTerms = new Set(doc.termWeights.keys());

    // 5a. 原始 TF-IDF 分量
    for (const [tKey, tfWeight] of doc.termWeights.entries()) {
      const w = tfWeight * (termIdf.get(tKey) || 1);
      expanded.set(tKey, (expanded.get(tKey) || 0) + w);

      // 5b. 向该词的前 5 个强语义近邻扩散分量（系数 0.36），使不同用词但同主题的书签产生向量交集
      const nbs = wordNeighborsMap.get(tKey) || [];
      for (const nb of nbs.slice(0, 5)) {
        const diffusedW = w * nb.score * 0.36;
        expanded.set(nb.key, (expanded.get(nb.key) || 0) + diffusedW);
      }
    }

    // 截断保留最高权重的维度并执行 L2 单位向量归一化
    const topDims = Array.from(expanded.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_VECTOR_DIMS_PER_DOC);

    let normSq = 0;
    for (const [, val] of topDims) normSq += val * val;
    const norm = Math.sqrt(normSq) || 1;

    const unitVec = new Map();
    for (const [k, val] of topDims) {
      unitVec.set(k, Number((val / norm).toFixed(4)));
    }

    docVectors.push({
      id: doc.bm.id,
      bm: doc.bm,
      vec: unitVec,
      rawTerms
    });
  }

  // 6. 用倒排特征桶加速计算书签两两间的余弦相似度 (Cosine Similarity)，避免暴力 O(N^2 * D)
  const dimToDocIndices = new Map();
  docVectors.forEach((dv, idx) => {
    for (const [dimKey, weight] of dv.vec.entries()) {
      if (!dimToDocIndices.has(dimKey)) dimToDocIndices.set(dimKey, []);
      dimToDocIndices.get(dimKey).push({ idx, weight });
    }
  });

  const bookmarkSemanticMap = new Map(); // bmId -> { id, vectorObj, similarBookmarks }

  docVectors.forEach((dv, i) => {
    const dotProducts = new Map(); // otherIdx -> dotSum
    const sharedDimTracker = new Map(); // otherIdx -> [{ key, contribution }]

    for (const [dimKey, wA] of dv.vec.entries()) {
      const postings = dimToDocIndices.get(dimKey) || [];
      for (const { idx: j, weight: wB } of postings) {
        if (i === j) continue;
        const contrib = wA * wB;
        dotProducts.set(j, (dotProducts.get(j) || 0) + contrib);
        if (!sharedDimTracker.has(j)) sharedDimTracker.set(j, []);
        sharedDimTracker.get(j).push({ key: dimKey, contrib });
      }
    }

    const candidates = [];
    for (const [j, sim] of dotProducts.entries()) {
      if (sim < 0.1) continue;
      const topShared = (sharedDimTracker.get(j) || [])
        .sort((a, b) => b.contrib - a.contrib)
        .slice(0, 3)
        .map((x) => termDisplay.get(x.key) || x.key);

      candidates.push({
        id: docVectors[j].id,
        score: Number(Math.min(0.99, sim).toFixed(3)),
        sharedWords: topShared
      });
    }

    candidates.sort((a, b) => b.score - a.score);

    const vectorObj = {};
    for (const [k, v] of dv.vec.entries()) {
      vectorObj[termDisplay.get(k) || k] = v;
    }

    bookmarkSemanticMap.set(dv.id, {
      id: dv.id,
      vector: vectorObj,
      unitVecEntries: Array.from(dv.vec.entries()),
      similarBookmarks: candidates.slice(0, MAX_SIMILAR_BOOKMARKS)
    });
  });

  // 7. 构建供 2D 语义空间星图渲染的节点与边拓扑数据（并预计算初始二维引力投影坐标）
  const graphData = buildSemanticGraphSnapshot({
    validBookmarks,
    termDocFreq,
    termDisplay,
    termLangMap,
    wordNeighborsMap,
    bookmarkSemanticMap,
    docVectors
  });

  return {
    wordNeighborsMap,
    bookmarkSemanticMap,
    graphData,
    semanticEdgesCount: Math.floor(semanticEdgesCount / 2)
  };
}

/**
 * 为二维交互式语义空间星图生成带主题簇色彩与力导向收敛坐标的图谱快照
 */
function buildSemanticGraphSnapshot({
  validBookmarks,
  termDocFreq,
  termDisplay,
  termLangMap,
  wordNeighborsMap,
  bookmarkSemanticMap,
  docVectors
}) {
  // 选取最具代表性的 Top 48 高频词作为星图概念恒星节点
  const topWordKeys = Array.from(termDocFreq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 48)
    .map(([k]) => k);
  const topWordSet = new Set(topWordKeys);

  // 对概念词做快速连通社区染色（让同一语义星团拥有协调统一的主题色）
  const wordClusterMap = new Map();
  let nextClusterIdx = 0;
  for (const wk of topWordKeys) {
    if (wordClusterMap.has(wk)) continue;
    const cid = nextClusterIdx++;
    wordClusterMap.set(wk, cid);
    const nbs = wordNeighborsMap.get(wk) || [];
    for (const nb of nbs.slice(0, 4)) {
      if (topWordSet.has(nb.key) && nb.score >= 0.26 && !wordClusterMap.has(nb.key)) {
        wordClusterMap.set(nb.key, cid);
      }
    }
  }

  const totalClusters = Math.max(1, nextClusterIdx);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  // 为每个主题簇分配三维斐波那契球面中心坐标，使不同语义簇均匀分布在三维球体各象限
  const clusterCenters3D = new Map();
  for (let c = 0; c < totalClusters; c++) {
    const yNorm = totalClusters === 1 ? 0 : 1 - (c / (totalClusters - 1)) * 2;
    const rSlice = Math.sqrt(Math.max(0, 1 - yNorm * yNorm));
    const theta = goldenAngle * c;
    const sphereR = 205;
    clusterCenters3D.set(c, {
      x: Math.cos(theta) * rSlice * sphereR,
      y: yNorm * sphereR,
      z: Math.sin(theta) * rSlice * sphereR
    });
  }

  const wordNodes = topWordKeys.map((wk, idx) => {
    const cid = wordClusterMap.get(wk) || 0;
    const baseAngle = (cid / totalClusters) * Math.PI * 2 + (idx % 5) * 0.18;
    const radius = 150 + (idx % 4) * 55;
    const c3 = clusterCenters3D.get(cid) || { x: 0, y: 0, z: 0 };
    const phi3 = goldenAngle * idx;
    const zOff = ((idx % 7) - 3) * 18;
    return {
      id: `word:${wk}`,
      rawKey: wk,
      kind: "word",
      label: termDisplay.get(wk) || wk,
      lang: termLangMap.get(wk) || "en",
      count: termDocFreq.get(wk) || 1,
      cluster: cid,
      x: Math.cos(baseAngle) * radius,
      y: Math.sin(baseAngle) * radius,
      vx: 0,
      vy: 0,
      x3d: c3.x + Math.cos(phi3) * 42,
      y3d: c3.y + Math.sin(phi3) * 42,
      z3d: c3.z + zOff,
      vx3: 0,
      vy3: 0,
      vz3: 0
    };
  });

  // 选取最多 90 个代表性书签作为卫星节点投影入星图
  const cappedDocs = docVectors.slice(0, 90);
  const wordPosByKey = new Map(wordNodes.map((wn) => [wn.rawKey, wn]));

  const bookmarkGraphNodes = cappedDocs.map((dv, idx) => {
    // 初始位置放置在它最强关联概念词的附近轨道上
    let cx = 0,
      cy = 0;
    let cx3 = 0,
      cy3 = 0,
      cz3 = 0;
    let weightSum = 0;
    let dominantCluster = idx % totalClusters;
    let bestW = -1;

    for (const [tKey, w] of dv.vec.entries()) {
      const wn = wordPosByKey.get(tKey);
      if (wn) {
        cx += wn.x * w;
        cy += wn.y * w;
        cx3 += wn.x3d * w;
        cy3 += wn.y3d * w;
        cz3 += wn.z3d * w;
        weightSum += w;
        if (w > bestW) {
          bestW = w;
          dominantCluster = wn.cluster;
        }
      }
    }

    const jitterAngle = (idx * 2.39996) % (Math.PI * 2);
    const jitterZ = ((idx % 9) - 4) * 14;
    if (weightSum > 0) {
      cx = cx / weightSum + Math.cos(jitterAngle) * 42;
      cy = cy / weightSum + Math.sin(jitterAngle) * 42;
      cx3 = cx3 / weightSum + Math.cos(jitterAngle) * 38;
      cy3 = cy3 / weightSum + Math.sin(jitterAngle) * 38;
      cz3 = cz3 / weightSum + jitterZ;
    } else {
      cx = Math.cos(jitterAngle) * 260;
      cy = Math.sin(jitterAngle) * 260;
      cx3 = Math.cos(jitterAngle) * 230;
      cy3 = Math.sin(jitterAngle) * 230;
      cz3 = jitterZ * 3;
    }

    return {
      id: `bm:${dv.id}`,
      rawId: dv.id,
      kind: "bookmark",
      label: dv.bm.title || dv.bm.url,
      url: dv.bm.url,
      domain: dv.bm._domainInfo?.label || "",
      cluster: dominantCluster,
      x: cx,
      y: cy,
      vx: 0,
      vy: 0,
      x3d: cx3,
      y3d: cy3,
      z3d: cz3,
      vx3: 0,
      vy3: 0,
      vz3: 0
    };
  });

  // 构建边集合：词<->词 语义关联边 + 书签<->核心词 归属边 + 书签<->书签 强相似边
  const edges = [];
  const seenWordPairs = new Set();

  for (const wk of topWordKeys) {
    const nbs = wordNeighborsMap.get(wk) || [];
    for (const nb of nbs.slice(0, 5)) {
      if (!topWordSet.has(nb.key) || nb.score < 0.18) continue;
      const pairId = wk < nb.key ? `${wk}--${nb.key}` : `${nb.key}--${wk}`;
      if (seenWordPairs.has(pairId)) continue;
      seenWordPairs.add(pairId);
      edges.push({
        source: `word:${wk}`,
        target: `word:${nb.key}`,
        weight: nb.score,
        edgeType: nb.hop === 1 ? "word-direct" : "word-diffused"
      });
    }
  }

  const bmGraphIdSet = new Set(cappedDocs.map((d) => d.id));
  for (const dv of cappedDocs) {
    let linkedWords = 0;
    for (const [tKey, w] of dv.vec.entries()) {
      if (topWordSet.has(tKey) && w >= 0.22 && linkedWords < 2) {
        edges.push({
          source: `bm:${dv.id}`,
          target: `word:${tKey}`,
          weight: w,
          edgeType: "bm-word"
        });
        linkedWords += 1;
      }
    }

    const simEntry = bookmarkSemanticMap.get(dv.id);
    for (const sim of (simEntry?.similarBookmarks || []).slice(0, 2)) {
      if (bmGraphIdSet.has(sim.id) && sim.score >= 0.38 && dv.id < sim.id) {
        edges.push({
          source: `bm:${dv.id}`,
          target: `bm:${sim.id}`,
          weight: sim.score,
          edgeType: "bm-bm"
        });
      }
    }
  }

  // 离线预跑 65 步轻量弹簧斥力迭代，使初始星图分布自然舒展无重叠堆叠
  const allGraphNodes = [...wordNodes, ...bookmarkGraphNodes];
  const nodeById = new Map(allGraphNodes.map((n) => [n.id, n]));

  for (let iter = 0; iter < 65; iter++) {
    const temp = 1 - iter / 75;
    // 节点间库仑斥力
    for (let i = 0; i < allGraphNodes.length; i++) {
      const a = allGraphNodes[i];
      for (let j = i + 1; j < allGraphNodes.length; j++) {
        const b = allGraphNodes[j];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        const distSq = dx * dx + dy * dy + 1;
        if (distSq > 95000) continue;
        const dist = Math.sqrt(distSq);
        const repulse = ((a.kind === "word" && b.kind === "word" ? 2600 : 1100) / distSq) * temp;
        const fx = (dx / dist) * repulse;
        const fy = (dy / dist) * repulse;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }
    }

    // 语义关联边胡克引力
    for (const edge of edges) {
      const s = nodeById.get(edge.source);
      const t = nodeById.get(edge.target);
      if (!s || !t) continue;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.hypot(dx, dy) || 1;
      const idealLen = edge.edgeType === "bm-word" ? 68 : edge.edgeType === "bm-bm" ? 58 : 135;
      const pull = (dist - idealLen) * 0.038 * edge.weight * temp;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      s.vx += fx;
      s.vy += fy;
      t.vx -= fx;
      t.vy -= fy;
    }

    // 温和向心引力防止孤立点飘远
    for (const n of allGraphNodes) {
      n.vx -= n.x * 0.006;
      n.vy -= n.y * 0.006;
      n.x = Number((n.x + Math.max(-18, Math.min(18, n.vx))).toFixed(1));
      n.y = Number((n.y + Math.max(-18, Math.min(18, n.vy))).toFixed(1));
      n.vx *= 0.45;
      n.vy *= 0.45;
    }
  }

  // 同步预跑 55 步三维空间力导向排布 (R^3 库仑斥力 + 三维弹簧引力)，生成立体球面星系坐标
  for (let iter = 0; iter < 55; iter++) {
    const temp = 1 - iter / 65;
    for (let i = 0; i < allGraphNodes.length; i++) {
      const a = allGraphNodes[i];
      for (let j = i + 1; j < allGraphNodes.length; j++) {
        const b = allGraphNodes[j];
        const dx = a.x3d - b.x3d;
        const dy = a.y3d - b.y3d;
        const dz = a.z3d - b.z3d;
        const distSq = dx * dx + dy * dy + dz * dz + 4;
        if (distSq > 110000) continue;
        const dist = Math.sqrt(distSq);
        const repulse = ((a.kind === "word" && b.kind === "word" ? 3200 : 1350) / distSq) * temp;
        const fx = (dx / dist) * repulse;
        const fy = (dy / dist) * repulse;
        const fz = (dz / dist) * repulse;
        a.vx3 += fx;
        a.vy3 += fy;
        a.vz3 += fz;
        b.vx3 -= fx;
        b.vy3 -= fy;
        b.vz3 -= fz;
      }
    }

    for (const edge of edges) {
      const s = nodeById.get(edge.source);
      const t = nodeById.get(edge.target);
      if (!s || !t) continue;
      const dx = t.x3d - s.x3d;
      const dy = t.y3d - s.y3d;
      const dz = t.z3d - s.z3d;
      const dist = Math.hypot(dx, dy, dz) || 1;
      const idealLen = edge.edgeType === "bm-word" ? 72 : edge.edgeType === "bm-bm" ? 62 : 145;
      const pull = (dist - idealLen) * 0.04 * edge.weight * temp;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      const fz = (dz / dist) * pull;
      s.vx3 += fx;
      s.vy3 += fy;
      s.vz3 += fz;
      t.vx3 -= fx;
      t.vy3 -= fy;
      t.vz3 -= fz;
    }

    for (const n of allGraphNodes) {
      n.vx3 -= n.x3d * 0.006;
      n.vy3 -= n.y3d * 0.006;
      n.vz3 -= n.z3d * 0.006;
      n.x3d = Number((n.x3d + Math.max(-18, Math.min(18, n.vx3))).toFixed(1));
      n.y3d = Number((n.y3d + Math.max(-18, Math.min(18, n.vy3))).toFixed(1));
      n.z3d = Number((n.z3d + Math.max(-18, Math.min(18, n.vz3))).toFixed(1));
      n.vx3 *= 0.45;
      n.vy3 *= 0.45;
      n.vz3 *= 0.45;
    }
  }

  // 生成每个语义星云簇的主题名称（取簇内词频最高的 2 个核心概念词）
  const clusterWordsMap = new Map();
  for (const wn of wordNodes) {
    if (!clusterWordsMap.has(wn.cluster)) clusterWordsMap.set(wn.cluster, []);
    clusterWordsMap.get(wn.cluster).push(wn);
  }
  const clusters = [];
  for (const [cid, wList] of clusterWordsMap.entries()) {
    wList.sort((a, b) => b.count - a.count);
    const title =
      wList.length >= 2 ? `${wList[0].label} · ${wList[1].label}` : wList[0]?.label || "主题星团";
    clusters.push({ id: cid, title });
  }

  return {
    wordNodes: wordNodes.map(({ vx, vy, vx3, vy3, vz3, ...rest }) => rest),
    bookmarkNodes: bookmarkGraphNodes.map(({ vx, vy, vx3, vy3, vz3, ...rest }) => rest),
    edges,
    clusters
  };
}

/**
 * 基于语义向量余弦相似度对书签集合执行自动主题聚类（突破按网站域名归类的局限）
 * @param {Array} bookmarks 待聚类的书签列表
 * @param {Map} bookmarkSemanticMap 全库预计算的书签语义向量表
 * @param {Object} options
 * @param {'balanced'|'fine'|'broad'} options.granularity 聚类粒度
 * @param {number} options.minClusterSize 最小成簇书签数（默认 2）
 * @param {Array} options.existingSubfolders 目标目录下已有子文件夹（用于同名智能复用）
 */
export function buildSemanticClusteringPlan(
  bookmarks,
  bookmarkSemanticMap,
  { granularity = "balanced", minClusterSize = 2, existingSubfolders = [] } = {}
) {
  const threshold =
    granularity === "fine" ? 0.22 : granularity === "broad" ? 0.06 : 0.11;

  // 提取每条书签的稀疏单位向量
  const items = bookmarks
    .filter((b) => b && b.url)
    .map((bm) => {
      const sem = bookmarkSemanticMap.get(bm.id);
      const vecObj = sem?.vector || {};
      return { bm, vecObj };
    });

  // 凝聚层次聚类 (Average-Linkage Cosine Agglomerative Clustering)
  let clusters = items.map((it, idx) => ({
    id: idx,
    members: [it],
    centroid: new Map(Object.entries(it.vecObj))
  }));

  const cosineMapSim = (mapA, mapB) => {
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (const v of mapA.values()) normA += v * v;
    for (const v of mapB.values()) normB += v * v;
    if (normA === 0 || normB === 0) return 0;
    const [smaller, larger] = mapA.size <= mapB.size ? [mapA, mapB] : [mapB, mapA];
    for (const [k, v] of smaller.entries()) {
      if (larger.has(k)) dot += v * larger.get(k);
    }
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  };

  while (clusters.length > 1) {
    let bestI = -1;
    let bestJ = -1;
    let bestSim = -1;

    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const sim = cosineMapSim(clusters[i].centroid, clusters[j].centroid);
        if (sim > bestSim) {
          bestSim = sim;
          bestI = i;
          bestJ = j;
        }
      }
    }

    if (bestSim < threshold || bestI === -1) break;

    // 合并 bestI 与 bestJ 并更新质心向量
    const mergedMembers = [...clusters[bestI].members, ...clusters[bestJ].members];
    const newCentroid = new Map();
    for (const m of mergedMembers) {
      for (const [term, w] of Object.entries(m.vecObj)) {
        newCentroid.set(term, (newCentroid.get(term) || 0) + w);
      }
    }
    for (const [term, sumW] of newCentroid.entries()) {
      newCentroid.set(term, sumW / mergedMembers.length);
    }

    clusters[bestI] = {
      id: clusters[bestI].id,
      members: mergedMembers,
      centroid: newCentroid,
      cohesion: Number(bestSim.toFixed(2))
    };
    clusters.splice(bestJ, 1);
  }

  const existingByName = new Map();
  for (const f of existingSubfolders) {
    if (f && !f.url && f.title) {
      existingByName.set(f.title.trim().toLowerCase(), f);
    }
  }

  const groups = [];
  const unclustered = [];

  for (const c of clusters) {
    if (c.members.length < minClusterSize) {
      unclustered.push(...c.members.map((m) => m.bm));
      continue;
    }

    // 选取质心中权重最高的前 2~3 个代表概念词生成语义主题文件夹名称
    const topTerms = Array.from(c.centroid.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([term]) => term);

    const suggestedTitle =
      topTerms.length >= 2
        ? `${topTerms[0]} · ${topTerms[1]}`
        : topTerms[0] || "综合语义主题";

    const matchedExisting = existingByName.get(suggestedTitle.toLowerCase());
    const distinctDomains = new Set(
      c.members.map((m) => m.bm._domainInfo?.rootDomain || "").filter(Boolean)
    );

    groups.push({
      key: `cluster_${c.id}`,
      folderName: matchedExisting ? matchedExisting.title : suggestedTitle,
      existingFolderId: matchedExisting ? matchedExisting.id : null,
      keywords: topTerms,
      domainCount: distinctDomains.size,
      cohesion: c.cohesion || 0.5,
      bookmarks: c.members.map((m) => m.bm),
      selected: true
    });
  }

  groups.sort((a, b) => b.bookmarks.length - a.bookmarks.length);

  return {
    groups,
    unclusteredCount: unclustered.length,
    totalAffected: groups.reduce((s, g) => s + g.bookmarks.length, 0)
  };
}
