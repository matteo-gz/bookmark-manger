/**
 * 交互式 2D 语义空间星图引擎 v2 (SemanticMapView)
 *
 * 深度空间交互特性：
 * 1. 60fps 实时弹簧力导向物理模拟：拖拽任一概念恒星时，关联词与卫星书签实时弹性跟随牵引，自动阻尼冷却。
 * 2. 语义星云团块 (Convex Hull Nebulae) + 语义缩放 LOD：远景看主题星云版图，近景自动浮现书签标题与关联度。
 * 3. 丝滑镜头飞行巡航 (Camera Fly-To Tween)：点击搜索匹配、右栏分词或详情面板邻居时平滑变焦飞行定位。
 * 4. 三大空间操控模式：
 *    - 漫游牵引模式 (explore)：拖拽弹性物理交互 + 按住 Shift 快捷框选
 *    - 空间框选建组 (lasso)：直接在 2D 星图上框选任意一片书签星群，一键归档新建主题文件夹或批量打开
 *    - 两点语义寻路 (path)：基于 Dijkstra 最短语义阻力算法，寻找任意两词/书签之间的多跳语义桥梁路径并流光高亮
 * 5. 左下角可点击导航的实时鹰眼小地图 (Minimap) 与光标悬停详情浮窗。
 */

const CLUSTER_COLORS = [
  "#6366f1",
  "#0284c7",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#8b5cf6",
  "#14b8a6",
  "#ea580c"
];

/**
 * Andrew 单调链二维凸包算法（用于绘制语义星云团块平滑边界）
 */
export function computeConvexHull(points) {
  if (points.length <= 2) return [...points];
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

/**
 * 基于语义关联权重的 Dijkstra 最短语义桥梁寻路
 */
export function findShortestSemanticPath(nodes, edges, startId, endId) {
  if (!startId || !endId || startId === endId) return null;
  const adj = new Map();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    if (!adj.has(e.source) || !adj.has(e.target)) continue;
    // 权重越高，语义阻力越小
    const cost = Math.max(0.05, 1.15 - e.weight);
    adj.get(e.source).push({ to: e.target, cost, edge: e });
    adj.get(e.target).push({ to: e.source, cost, edge: e });
  }

  const dist = new Map([[startId, 0]]);
  const prev = new Map();
  const visited = new Set();

  while (true) {
    let curr = null;
    let bestD = Infinity;
    for (const [id, d] of dist.entries()) {
      if (!visited.has(id) && d < bestD) {
        bestD = d;
        curr = id;
      }
    }
    if (!curr || curr === endId) break;
    visited.add(curr);

    for (const { to, cost } of adj.get(curr) || []) {
      if (visited.has(to)) continue;
      const nextD = bestD + cost;
      if (nextD < (dist.get(to) ?? Infinity)) {
        dist.set(to, nextD);
        prev.set(to, curr);
      }
    }
  }

  if (!prev.has(endId)) return null;
  const pathIds = [endId];
  let step = endId;
  while (prev.has(step)) {
    step = prev.get(step);
    pathIds.unshift(step);
  }
  return pathIds;
}

export class SemanticMapView {
  constructor(
    canvasEl,
    { onSelectNode, onActivateNode, onLassoSelection, onPathResult, onHoverTooltip } = {}
  ) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext("2d");
    this.onSelectNode = onSelectNode;
    this.onActivateNode = onActivateNode;
    this.onLassoSelection = onLassoSelection;
    this.onPathResult = onPathResult;
    this.onHoverTooltip = onHoverTooltip;

    this.rawGraph = { wordNodes: [], bookmarkNodes: [], edges: [], clusters: [] };
    this.nodes = [];
    this.edges = [];
    this.clustersMeta = new Map();
    this.nodeById = new Map();

    // 视图与物理控制参数
    this.displayMode = "hybrid"; // 'hybrid' | 'words' | 'bookmarks'
    this.interactionMode = "explore"; // 'explore' | 'lasso' | 'path'
    this.minEdgeWeight = 0.18;
    this.physicsEnabled = true;
    this.showNebulae = true;
    this.repulsionScale = 1.0;
    this.spotlightQuery = "";
    this.spotlightIds = new Set();

    // 实时物理引擎状态
    this.alpha = 0;
    this._rafId = null;

    // 摄像机与平滑飞行状态
    this.offsetX = 0;
    this.offsetY = 0;
    this.scale = 1.0;
    this._cameraAnim = null;

    // 交互状态
    this.hoveredNode = null;
    this.selectedNode = null;
    this.selectionHistory = []; // 支持节点跳转「返回上一步」
    this.draggingNode = null;
    this.isPanning = false;

    // 框选状态 (Lasso Box)
    this.isLassoing = false;
    this.lassoRect = null; // { x1, y1, x2, y2 } (screen coords)
    this.lassoSelectedIds = new Set();

    // 语义寻路状态 (Pathfinding)
    this.pathStartNode = null;
    this.pathEndNode = null;
    this.activePathIds = []; // [id1, id2, ...]
    this.activePathEdgeKeys = new Set();

    // 鹰眼小地图几何区域
    this.minimapRect = { x: 14, y: 0, w: 152, h: 106 };

    this.pointerDownPos = { x: 0, y: 0 };
    this.lastPointerPos = { x: 0, y: 0 };
    this.didMoveDuringPress = false;

    this._bindCanvasEvents();
    this._setupResizeObserver();
  }

  setGraphData(graphSnapshot) {
    // 保留已有节点的手动位置避免每次轻微更新完全跳变
    const prevPos = new Map(this.nodes.map((n) => [n.id, { x: n.x, y: n.y, pinned: n.pinned }]));
    this.rawGraph = graphSnapshot || { wordNodes: [], bookmarkNodes: [], edges: [], clusters: [] };
    this.clustersMeta = new Map(
      (this.rawGraph.clusters || []).map((c) => [c.id, c.title])
    );

    this._rebuildVisibleGraph(prevPos);
    if (prevPos.size === 0) {
      this.fitToScreen(false);
    }
    this.reheatPhysics(0.45);
  }

  setDisplayMode(mode) {
    this.displayMode = mode;
    this._rebuildVisibleGraph();
    this.reheatPhysics(0.35);
  }

  setInteractionMode(mode) {
    this.interactionMode = mode;
    if (mode !== "lasso") {
      this.lassoSelectedIds.clear();
      this.onLassoSelection?.(null);
    }
    if (mode !== "path") {
      this.clearPath();
    }
    this._updateCursor();
    this._ensureLoop();
  }

  setMinEdgeWeight(threshold) {
    this.minEdgeWeight = Number(threshold) || 0.18;
    this._rebuildVisibleGraph();
    this.reheatPhysics(0.25);
  }

  setPhysicsEnabled(enabled) {
    this.physicsEnabled = Boolean(enabled);
    if (this.physicsEnabled) {
      this.reheatPhysics(0.6);
    } else {
      this.render();
    }
  }

  setShowNebulae(show) {
    this.showNebulae = Boolean(show);
    this.render();
  }

  setSpotlightQuery(query) {
    this.spotlightQuery = (query || "").trim().toLowerCase();
    this.spotlightIds.clear();
    if (this.spotlightQuery) {
      for (const n of this.nodes) {
        if (
          n.label.toLowerCase().includes(this.spotlightQuery) ||
          (n.domain || "").toLowerCase().includes(this.spotlightQuery)
        ) {
          this.spotlightIds.add(n.id);
        }
      }
    }
    this._ensureLoop();
    return Array.from(this.spotlightIds).map((id) => this.nodeById.get(id)).filter(Boolean);
  }

  reheatPhysics(alpha = 0.75) {
    this.alpha = Math.max(this.alpha, alpha);
    this._ensureLoop();
  }

  clearPath() {
    this.pathStartNode = null;
    this.pathEndNode = null;
    this.activePathIds = [];
    this.activePathEdgeKeys.clear();
    this.onPathResult?.(null);
    this.render();
  }

  clearLasso() {
    this.lassoSelectedIds.clear();
    this.lassoRect = null;
    this.onLassoSelection?.(null);
    this.render();
  }

  zoomBy(factor) {
    const rect = this.canvas.getBoundingClientRect();
    const cx = (rect.width || 800) / 2;
    const cy = (rect.height || 600) / 2;
    const nextScale = Math.max(0.28, Math.min(3.6, this.scale * factor));
    const wx = (cx - this.offsetX) / this.scale;
    const wy = (cy - this.offsetY) / this.scale;
    this.scale = nextScale;
    this.offsetX = cx - wx * this.scale;
    this.offsetY = cy - wy * this.scale;
    this.render();
  }

  /**
   * 丝滑镜头飞行定位到指定节点 ID 或分词 key
   */
  flyToNodeId(nodeId, pushHistory = true) {
    const target = this.nodeById.get(nodeId);
    if (!target) return false;

    if (pushHistory && this.selectedNode && this.selectedNode.id !== target.id) {
      this.selectionHistory.push(this.selectedNode.id);
      if (this.selectionHistory.length > 20) this.selectionHistory.shift();
    }

    this.selectedNode = target;
    this._emitSelectNode(target);

    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || 800;
    const h = rect.height || 600;
    const endScale = Math.max(this.scale, target.kind === "word" ? 1.28 : 1.45);
    const endOffsetX = w / 2 - target.x * endScale;
    const endOffsetY = h / 2 - target.y * endScale;

    this._cameraAnim = {
      startTime: performance.now(),
      duration: 420,
      startScale: this.scale,
      endScale,
      startX: this.offsetX,
      endX: endOffsetX,
      startY: this.offsetY,
      endY: endOffsetY
    };

    this._ensureLoop();
    return true;
  }

  flyToWordKey(wordKey) {
    return this.flyToNodeId(`word:${(wordKey || "").toLowerCase()}`);
  }

  navigateBack() {
    while (this.selectionHistory.length > 0) {
      const prevId = this.selectionHistory.pop();
      if (this.nodeById.has(prevId)) {
        this.flyToNodeId(prevId, false);
        return true;
      }
    }
    return false;
  }

  fitToScreen(animate = true) {
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || 800;
    const h = rect.height || 600;

    if (this.nodes.length === 0) {
      this.scale = 1;
      this.offsetX = w / 2;
      this.offsetY = h / 2;
      this.render();
      return;
    }

    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const n of this.nodes) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }

    const spanX = Math.max(260, maxX - minX + 160);
    const spanY = Math.max(220, maxY - minY + 160);
    const endScale = Math.max(0.42, Math.min(w / spanX, h / spanY, 1.4));
    const endX = w / 2 - ((minX + maxX) / 2) * endScale;
    const endY = h / 2 - ((minY + maxY) / 2) * endScale;

    if (!animate) {
      this.scale = endScale;
      this.offsetX = endX;
      this.offsetY = endY;
      this.render();
      return;
    }

    this._cameraAnim = {
      startTime: performance.now(),
      duration: 360,
      startScale: this.scale,
      endScale,
      startX: this.offsetX,
      endX,
      startY: this.offsetY,
      endY
    };
    this._ensureLoop();
  }

  _rebuildVisibleGraph(prevPos = null) {
    const posLookup = prevPos || new Map(this.nodes.map((n) => [n.id, { x: n.x, y: n.y, pinned: n.pinned }]));

    const wordList = (this.rawGraph.wordNodes || []).map((n) => {
      const saved = posLookup.get(n.id);
      return {
        ...n,
        x: saved ? saved.x : n.x,
        y: saved ? saved.y : n.y,
        vx: 0,
        vy: 0,
        pinned: saved?.pinned || false,
        radius: Math.min(25, 10.5 + Math.sqrt(n.count || 1) * 3.5)
      };
    });

    const bmList = (this.rawGraph.bookmarkNodes || []).map((n) => {
      const saved = posLookup.get(n.id);
      return {
        ...n,
        x: saved ? saved.x : n.x,
        y: saved ? saved.y : n.y,
        vx: 0,
        vy: 0,
        pinned: saved?.pinned || false,
        radius: 6.8
      };
    });

    if (this.displayMode === "words") {
      this.nodes = wordList;
    } else if (this.displayMode === "bookmarks") {
      this.nodes = bmList;
    } else {
      this.nodes = [...wordList, ...bmList];
    }

    this.nodeById = new Map(this.nodes.map((n) => [n.id, n]));
    this.edges = (this.rawGraph.edges || []).filter((e) => {
      if (!this.nodeById.has(e.source) || !this.nodeById.has(e.target)) return false;
      return e.weight >= this.minEdgeWeight;
    });

    if (this.selectedNode) {
      this.selectedNode = this.nodeById.get(this.selectedNode.id) || null;
    }
  }

  _ensureLoop() {
    if (this._rafId) return;
    const tick = (now) => {
      this._rafId = null;
      let needsNextFrame = false;

      // 1. 摄像机平滑插值动画 (easeOutCubic)
      if (this._cameraAnim) {
        const t = Math.min(1, (now - this._cameraAnim.startTime) / this._cameraAnim.duration);
        const ease = 1 - Math.pow(1 - t, 3);
        this.scale =
          this._cameraAnim.startScale +
          (this._cameraAnim.endScale - this._cameraAnim.startScale) * ease;
        this.offsetX =
          this._cameraAnim.startX + (this._cameraAnim.endX - this._cameraAnim.startX) * ease;
        this.offsetY =
          this._cameraAnim.startY + (this._cameraAnim.endY - this._cameraAnim.startY) * ease;
        if (t >= 1) this._cameraAnim = null;
        else needsNextFrame = true;
      }

      // 2. 60fps 弹簧引力物理步进
      if (this.physicsEnabled && (this.alpha > 0.008 || this.draggingNode)) {
        this._stepPhysics();
        if (this.draggingNode) {
          this.alpha = Math.max(this.alpha, 0.28);
        } else {
          this.alpha *= 0.962;
        }
        needsNextFrame = true;
      }

      // 3. 当存在激活/悬停连线流光粒子或聚光灯呼吸环时保持动画帧
      if (
        this.canvas.offsetParent &&
        (this.hoveredNode ||
          this.selectedNode ||
          this.activePathIds.length > 0 ||
          this.spotlightIds.size > 0)
      ) {
        needsNextFrame = true;
      }

      this.render(now);

      if (needsNextFrame && this.canvas.offsetParent) {
        this._rafId = requestAnimationFrame(tick);
      }
    };

    this._rafId = requestAnimationFrame(tick);
  }

  _stepPhysics() {
    const nodes = this.nodes;
    const len = nodes.length;
    const alpha = this.alpha;

    // 库仑斥力
    for (let i = 0; i < len; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < len; j++) {
        const b = nodes[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const distSq = dx * dx + dy * dy + 4;
        if (distSq > 90000) continue;
        const dist = Math.sqrt(distSq);
        const baseCharge = a.kind === "word" && b.kind === "word" ? 1650 : 680;
        const force = ((baseCharge * this.repulsionScale) / distSq) * alpha;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }
    }

    // 弹簧引力（拖拽某节点时连接的边赋予更灵敏的牵引系数！）
    for (const e of this.edges) {
      const s = this.nodeById.get(e.source);
      const t = this.nodeById.get(e.target);
      if (!s || !t) continue;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ideal = e.edgeType === "bm-word" ? 66 : e.edgeType === "bm-bm" ? 56 : 138;
      const dragBoost =
        this.draggingNode && (s === this.draggingNode || t === this.draggingNode) ? 2.4 : 1.0;
      const pull = (dist - ideal) * 0.042 * e.weight * alpha * dragBoost;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      s.vx += fx;
      s.vy += fy;
      t.vx -= fx;
      t.vy -= fy;
    }

    // 中心弱重力与速度阻尼积分
    for (const n of nodes) {
      if (n === this.draggingNode || n.pinned) {
        n.vx = 0;
        n.vy = 0;
        continue;
      }
      n.vx -= n.x * 0.004 * alpha;
      n.vy -= n.y * 0.004 * alpha;
      n.vx *= 0.62;
      n.vy *= 0.62;
      n.x += Math.max(-16, Math.min(16, n.vx));
      n.y += Math.max(-16, Math.min(16, n.vy));
    }
  }

  _emitSelectNode(node) {
    if (!node) {
      this.onSelectNode?.(null, [], false);
      return;
    }
    const { connectedEdges } = this._getConnectedNeighbors(node.id);
    const richNeighbors = connectedEdges
      .map((ce) => ({
        node: this.nodeById.get(ce.neighborId),
        weight: ce.weight,
        edgeType: ce.edgeType
      }))
      .filter((x) => x.node);
    this.onSelectNode?.(node, richNeighbors, this.selectionHistory.length > 0);
  }

  _setupResizeObserver() {
    if (typeof ResizeObserver === "undefined") return;
    this._ro = new ResizeObserver(() => {
      this._syncCanvasResolution();
      this.render();
    });
    if (this.canvas.parentElement) {
      this._ro.observe(this.canvas.parentElement);
    }
  }

  _syncCanvasResolution() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.floor(rect.width * dpr);
    const targetH = Math.floor(rect.height * dpr);

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      this.canvas.style.width = `${rect.width}px`;
      this.canvas.style.height = `${rect.height}px`;
    }
    this.minimapRect.y = rect.height - this.minimapRect.h - 14;
  }

  _screenToWorld(sx, sy) {
    return {
      x: (sx - this.offsetX) / this.scale,
      y: (sy - this.offsetY) / this.scale
    };
  }

  _hitTestNode(sx, sy) {
    const { x, y } = this._screenToWorld(sx, sy);
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i];
      const hitR = n.radius + 4 / this.scale;
      const dx = x - n.x;
      const dy = y - n.y;
      if (dx * dx + dy * dy <= hitR * hitR) {
        return n;
      }
    }
    return null;
  }

  _hitTestMinimap(sx, sy) {
    const m = this.minimapRect;
    return sx >= m.x && sx <= m.x + m.w && sy >= m.y && sy <= m.y + m.h;
  }

  _jumpFromMinimap(sx, sy) {
    if (!this._minimapBounds) return;
    const m = this.minimapRect;
    const { minX, minY, scaleM } = this._minimapBounds;
    const wx = (sx - (m.x + 8)) / scaleM + minX;
    const wy = (sy - (m.y + 8)) / scaleM + minY;
    const rect = this.canvas.getBoundingClientRect();
    this.offsetX = rect.width / 2 - wx * this.scale;
    this.offsetY = rect.height / 2 - wy * this.scale;
    this.render();
  }

  _getConnectedNeighbors(nodeId) {
    const connectedIds = new Set([nodeId]);
    const connectedEdges = [];
    for (const edge of this.edges) {
      if (edge.source === nodeId) {
        connectedIds.add(edge.target);
        connectedEdges.push({
          neighborId: edge.target,
          weight: edge.weight,
          edgeType: edge.edgeType
        });
      } else if (edge.target === nodeId) {
        connectedIds.add(edge.source);
        connectedEdges.push({
          neighborId: edge.source,
          weight: edge.weight,
          edgeType: edge.edgeType
        });
      }
    }
    connectedEdges.sort((a, b) => b.weight - a.weight);
    return { connectedIds, connectedEdges };
  }

  _updateCursor() {
    if (this.interactionMode === "lasso") {
      this.canvas.style.cursor = "crosshair";
    } else if (this.interactionMode === "path") {
      this.canvas.style.cursor = this.hoveredNode ? "pointer" : "cell";
    } else {
      this.canvas.style.cursor = this.hoveredNode ? "pointer" : "grab";
    }
  }

  _bindCanvasEvents() {
    this.canvas.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      this._cameraAnim = null;
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      // 点击左下角鹰眼小地图直接跳转视口
      if (this._hitTestMinimap(sx, sy)) {
        this._jumpFromMinimap(sx, sy);
        return;
      }

      this.pointerDownPos = { x: sx, y: sy };
      this.lastPointerPos = { x: sx, y: sy };
      this.didMoveDuringPress = false;

      // 框选模式（或漫游模式下按住 Shift 键）启动矩形框选
      if (this.interactionMode === "lasso" || e.shiftKey) {
        this.isLassoing = true;
        this.lassoRect = { x1: sx, y1: sy, x2: sx, y2: sy };
        this.lassoSelectedIds.clear();
        return;
      }

      const hit = this._hitTestNode(sx, sy);
      if (hit && this.interactionMode === "explore") {
        this.draggingNode = hit;
        this.canvas.style.cursor = "grabbing";
        this._ensureLoop();
      } else if (!hit) {
        this.isPanning = true;
        this.canvas.style.cursor = "grabbing";
      }
    });

    window.addEventListener("mousemove", (e) => {
      if (!this.canvas.offsetParent) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      const dx = sx - this.lastPointerPos.x;
      const dy = sy - this.lastPointerPos.y;
      if (Math.hypot(sx - this.pointerDownPos.x, sy - this.pointerDownPos.y) > 4) {
        this.didMoveDuringPress = true;
      }

      if (this.isLassoing && this.lassoRect) {
        this.lassoRect.x2 = sx;
        this.lassoRect.y2 = sy;
        this._computeLassoHits();
        this.render();
        return;
      }

      if (this.draggingNode) {
        this.draggingNode.x += dx / this.scale;
        this.draggingNode.y += dy / this.scale;
        this.lastPointerPos = { x: sx, y: sy };
        this._ensureLoop();
        return;
      }

      if (this.isPanning) {
        this.offsetX += dx;
        this.offsetY += dy;
        this.lastPointerPos = { x: sx, y: sy };
        this.render();
        return;
      }

      // 悬停气泡与邻域高亮
      if (sx >= 0 && sy >= 0 && sx <= rect.width && sy <= rect.height) {
        const hit = this._hitTestMinimap(sx, sy) ? null : this._hitTestNode(sx, sy);
        if (hit !== this.hoveredNode) {
          this.hoveredNode = hit;
          this._updateCursor();
          this._ensureLoop();
        }
        this.onHoverTooltip?.(hit, e.clientX, e.clientY);
      } else if (this.hoveredNode) {
        this.hoveredNode = null;
        this.onHoverTooltip?.(null, 0, 0);
        this.render();
      }
    });

    window.addEventListener("mouseup", (e) => {
      if (this.isLassoing) {
        this.isLassoing = false;
        this._computeLassoHits();
        this.lassoRect = null;
        this._emitLassoResult();
        this.render();
        return;
      }

      if (!this.didMoveDuringPress) {
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        if (sx >= 0 && sy >= 0 && sx <= rect.width && sy <= rect.height && !this._hitTestMinimap(sx, sy)) {
          const clicked = this._hitTestNode(sx, sy);
          if (this.interactionMode === "path") {
            this._handlePathModeClick(clicked);
          } else if (clicked) {
            if (this.selectedNode && this.selectedNode.id !== clicked.id) {
              this.selectionHistory.push(this.selectedNode.id);
            }
            this.selectedNode = clicked;
            this._emitSelectNode(clicked);
          } else if (this.isPanning) {
            this.selectedNode = null;
            this._emitSelectNode(null);
          }
        }
      }

      this.draggingNode = null;
      this.isPanning = false;
      this._updateCursor();
      this._ensureLoop();
    });

    this.canvas.addEventListener("dblclick", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const hit = this._hitTestNode(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) {
        this.onActivateNode?.(hit);
      }
    });

    this.canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this._cameraAnim = null;
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        const zoomFactor = e.deltaY < 0 ? 1.13 : 0.88;
        const nextScale = Math.max(0.28, Math.min(3.6, this.scale * zoomFactor));

        const wx = (sx - this.offsetX) / this.scale;
        const wy = (sy - this.offsetY) / this.scale;
        this.scale = nextScale;
        this.offsetX = sx - wx * this.scale;
        this.offsetY = sy - wy * this.scale;

        this.render();
      },
      { passive: false }
    );
  }

  _computeLassoHits() {
    if (!this.lassoRect) return;
    const minSx = Math.min(this.lassoRect.x1, this.lassoRect.x2);
    const maxSx = Math.max(this.lassoRect.x1, this.lassoRect.x2);
    const minSy = Math.min(this.lassoRect.y1, this.lassoRect.y2);
    const maxSy = Math.max(this.lassoRect.y1, this.lassoRect.y2);

    this.lassoSelectedIds.clear();
    if (maxSx - minSx < 6 && maxSy - minSy < 6) return;

    for (const n of this.nodes) {
      const sx = n.x * this.scale + this.offsetX;
      const sy = n.y * this.scale + this.offsetY;
      if (sx >= minSx && sx <= maxSx && sy >= minSy && sy <= maxSy) {
        this.lassoSelectedIds.add(n.id);
      }
    }
  }

  _emitLassoResult() {
    const selectedNodes = Array.from(this.lassoSelectedIds)
      .map((id) => this.nodeById.get(id))
      .filter(Boolean);
    const bmIds = selectedNodes.filter((n) => n.kind === "bookmark").map((n) => n.rawId);
    const wordLabels = selectedNodes
      .filter((n) => n.kind === "word")
      .sort((a, b) => b.count - a.count)
      .map((n) => n.label);

    if (bmIds.length === 0 && wordLabels.length === 0) {
      this.onLassoSelection?.(null);
      return;
    }

    const suggestedName =
      wordLabels.length >= 2
        ? `${wordLabels[0]} · ${wordLabels[1]}`
        : wordLabels[0] || "星图框选主题组";

    this.onLassoSelection?.({
      bookmarkIds: bmIds,
      wordKeys: selectedNodes.filter((n) => n.kind === "word").map((n) => n.rawKey),
      suggestedName
    });
  }

  _handlePathModeClick(clicked) {
    if (!clicked) {
      this.clearPath();
      return;
    }

    if (!this.pathStartNode || (this.pathStartNode && this.pathEndNode)) {
      this.pathStartNode = clicked;
      this.pathEndNode = null;
      this.activePathIds = [clicked.id];
      this.activePathEdgeKeys.clear();
      this.onPathResult?.({
        status: "waiting_target",
        startNode: clicked
      });
      this._ensureLoop();
      return;
    }

    if (clicked.id === this.pathStartNode.id) return;
    this.pathEndNode = clicked;

    const pathIds = findShortestSemanticPath(
      this.nodes,
      this.edges,
      this.pathStartNode.id,
      this.pathEndNode.id
    );

    this.activePathEdgeKeys.clear();
    if (!pathIds) {
      this.activePathIds = [this.pathStartNode.id, this.pathEndNode.id];
      this.onPathResult?.({
        status: "unreachable",
        startNode: this.pathStartNode,
        endNode: this.pathEndNode
      });
    } else {
      this.activePathIds = pathIds;
      for (let i = 0; i < pathIds.length - 1; i++) {
        const a = pathIds[i];
        const b = pathIds[i + 1];
        this.activePathEdgeKeys.add(a < b ? `${a}--${b}` : `${b}--${a}`);
      }
      this.onPathResult?.({
        status: "found",
        nodes: pathIds.map((id) => this.nodeById.get(id)).filter(Boolean)
      });
    }
    this._ensureLoop();
  }

  _drawSmoothNebulaHulls(ctx, isDark) {
    if (!this.showNebulae) return;
    const byCluster = new Map();
    for (const n of this.nodes) {
      if (!byCluster.has(n.cluster)) byCluster.set(n.cluster, []);
      byCluster.get(n.cluster).push(n);
    }

    for (const [cid, group] of byCluster.entries()) {
      if (group.length < 2) continue;
      const color = CLUSTER_COLORS[cid % CLUSTER_COLORS.length];
      let cx = 0,
        cy = 0;
      for (const p of group) {
        cx += p.x;
        cy += p.y;
      }
      cx /= group.length;
      cy /= group.length;

      ctx.save();
      if (group.length === 2) {
        const r = Math.hypot(group[0].x - group[1].x, group[0].y - group[1].y) / 2 + 42;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
      } else {
        const hull = computeConvexHull(group);
        const pad = 42;
        const expanded = hull.map((p) => {
          const dx = p.x - cx;
          const dy = p.y - cy;
          const d = Math.hypot(dx, dy) || 1;
          return { x: p.x + (dx / d) * pad, y: p.y + (dy / d) * pad };
        });

        // 二次贝塞尔平滑闭合曲线绘制柔和星云团块
        ctx.beginPath();
        const len = expanded.length;
        const firstMid = {
          x: (expanded[len - 1].x + expanded[0].x) / 2,
          y: (expanded[len - 1].y + expanded[0].y) / 2
        };
        ctx.moveTo(firstMid.x, firstMid.y);
        for (let i = 0; i < len; i++) {
          const curr = expanded[i];
          const next = expanded[(i + 1) % len];
          const mid = { x: (curr.x + next.x) / 2, y: (curr.y + next.y) / 2 };
          ctx.quadraticCurveTo(curr.x, curr.y, mid.x, mid.y);
        }
        ctx.closePath();
      }

      ctx.fillStyle = color;
      ctx.globalAlpha = isDark ? 0.075 : 0.06;
      ctx.fill();

      ctx.strokeStyle = color;
      ctx.globalAlpha = isDark ? 0.22 : 0.18;
      ctx.lineWidth = 1.2 / this.scale;
      ctx.setLineDash([6 / this.scale, 6 / this.scale]);
      ctx.stroke();

      // 绘制星云主题大类水印标题（远景缩放时尤为清晰直观）
      const clusterTitle = this.clustersMeta.get(cid);
      if (clusterTitle) {
        ctx.setLineDash([]);
        ctx.globalAlpha = this.scale < 0.85 ? 0.72 : 0.34;
        ctx.font = `700 ${Math.max(12, 14 / Math.pow(this.scale, 0.45))}px sans-serif`;
        ctx.fillStyle = color;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`✦ ${clusterTitle}`, cx, cy);
      }
      ctx.restore();
    }
  }

  _drawMinimap(ctx, width, height, isDark) {
    if (this.nodes.length === 0 || width < 480) return;
    const m = this.minimapRect;
    m.y = height - m.h - 14;

    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const n of this.nodes) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }
    const pad = 60;
    minX -= pad;
    maxX += pad;
    minY -= pad;
    maxY += pad;
    const spanX = Math.max(100, maxX - minX);
    const spanY = Math.max(100, maxY - minY);
    const scaleM = Math.min((m.w - 16) / spanX, (m.h - 16) / spanY);
    this._minimapBounds = { minX, minY, scaleM };

    ctx.save();
    ctx.fillStyle = isDark ? "rgba(15, 23, 42, 0.86)" : "rgba(255, 255, 255, 0.88)";
    ctx.strokeStyle = isDark ? "#334155" : "#cbd5e1";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(m.x, m.y, m.w, m.h, 8);
    ctx.fill();
    ctx.stroke();

    for (const n of this.nodes) {
      const mx = m.x + 8 + (n.x - minX) * scaleM;
      const my = m.y + 8 + (n.y - minY) * scaleM;
      ctx.fillStyle = CLUSTER_COLORS[n.cluster % CLUSTER_COLORS.length];
      ctx.globalAlpha = n.kind === "word" ? 0.9 : 0.45;
      ctx.beginPath();
      ctx.arc(mx, my, n.kind === "word" ? 2.4 : 1.4, 0, Math.PI * 2);
      ctx.fill();
    }

    // 当前主画布视口框
    const tl = this._screenToWorld(0, 0);
    const br = this._screenToWorld(width, height);
    const vx = Math.max(m.x + 2, m.x + 8 + (tl.x - minX) * scaleM);
    const vy = Math.max(m.y + 2, m.y + 8 + (tl.y - minY) * scaleM);
    const vw = Math.min(m.w - 4, (br.x - tl.x) * scaleM);
    const vh = Math.min(m.h - 4, (br.y - tl.y) * scaleM);

    ctx.globalAlpha = 1;
    ctx.strokeStyle = "#6366f1";
    ctx.lineWidth = 1.4;
    ctx.strokeRect(vx, vy, Math.max(8, vw), Math.max(8, vh));
    ctx.restore();
  }

  render(now = performance.now()) {
    this._syncCanvasResolution();
    const dpr = window.devicePixelRatio || 1;
    const width = this.canvas.width / dpr;
    const height = this.canvas.height / dpr;
    if (width <= 0 || height <= 0) return;

    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    const ctx = this.ctx;

    ctx.save();
    ctx.scale(dpr, dpr);

    // 1. 空间网格背景
    ctx.fillStyle = isDark ? "#0b1121" : "#f5f7fc";
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    ctx.translate(this.offsetX, this.offsetY);
    ctx.scale(this.scale, this.scale);

    // 同心引力轨道环
    ctx.strokeStyle = isDark ? "rgba(148, 163, 184, 0.07)" : "rgba(100, 116, 139, 0.08)";
    ctx.lineWidth = 1 / this.scale;
    for (const r of [150, 300, 450]) {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 2. 绘制柔和发光的语义星云团块背景
    this._drawSmoothNebulaHulls(ctx, isDark);

    const hasPath = this.activePathIds.length > 1;
    const pathNodeSet = new Set(this.activePathIds);
    const focusNode = this.hoveredNode || this.selectedNode;
    const focusSet = focusNode ? this._getConnectedNeighbors(focusNode.id).connectedIds : null;

    // 3. 绘制关联边与动态流光粒子
    const particlePhase = (now * 0.00055) % 1;

    for (const edge of this.edges) {
      const s = this.nodeById.get(edge.source);
      const t = this.nodeById.get(edge.target);
      if (!s || !t) continue;

      const pairKey =
        edge.source < edge.target
          ? `${edge.source}--${edge.target}`
          : `${edge.target}--${edge.source}`;
      const isOnPath = hasPath && this.activePathEdgeKeys.has(pairKey);
      const isHighlighted =
        isOnPath ||
        (!hasPath && focusNode && (edge.source === focusNode.id || edge.target === focusNode.id));
      const isDimmed = (hasPath && !isOnPath) || (!hasPath && focusSet && !isHighlighted);

      ctx.save();
      if (edge.edgeType === "word-diffused" && !isOnPath) {
        ctx.setLineDash([5 / this.scale, 4 / this.scale]);
      }

      const color = isOnPath
        ? "#f59e0b"
        : CLUSTER_COLORS[s.cluster % CLUSTER_COLORS.length];

      if (isHighlighted) {
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.94;
        ctx.lineWidth = (isOnPath ? 3.2 : Math.max(1.8, edge.weight * 3.5)) / this.scale;
      } else {
        ctx.strokeStyle = isDark ? "#475569" : "#94a3b8";
        ctx.globalAlpha = isDimmed ? 0.06 : Math.min(0.5, 0.12 + edge.weight * 0.42);
        ctx.lineWidth = Math.max(0.85, edge.weight * 2.1) / this.scale;
      }

      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(t.x, t.y);
      ctx.stroke();

      // 在激活连线上绘制定向流动的语义能量粒子
      if (isHighlighted) {
        ctx.setLineDash([]);
        const from = focusNode && edge.target === focusNode.id ? t : s;
        const to = from === s ? t : s;
        for (const offset of [0, 0.5]) {
          const p = (particlePhase + offset) % 1;
          const px = from.x + (to.x - from.x) * p;
          const py = from.y + (to.y - from.y) * p;
          ctx.beginPath();
          ctx.arc(px, py, (isOnPath ? 3.5 : 2.6) / this.scale, 0, Math.PI * 2);
          ctx.fillStyle = isOnPath ? "#fbbf24" : color;
          ctx.globalAlpha = 0.95;
          ctx.fill();
        }

        if (edge.weight >= 0.2) {
          const mx = (s.x + t.x) / 2;
          const my = (s.y + t.y) / 2;
          ctx.font = `600 ${Math.max(9, 10 / this.scale)}px sans-serif`;
          ctx.fillStyle = isDark ? "#f1f5f9" : "#1e293b";
          ctx.textAlign = "center";
          ctx.fillText(`${Math.round(edge.weight * 100)}%`, mx, my - 4 / this.scale);
        }
      }

      ctx.restore();
    }

    // 4. 绘制节点（带聚光灯呼吸脉冲、框选高亮与语义缩放 LOD）
    const pulse = 1 + 0.18 * Math.sin(now * 0.006);
    const orderedNodes = [
      ...this.nodes.filter((n) => n.kind === "bookmark"),
      ...this.nodes.filter((n) => n.kind === "word")
    ];

    for (const node of orderedNodes) {
      const color = CLUSTER_COLORS[node.cluster % CLUSTER_COLORS.length];
      const isFocused = focusNode && focusNode.id === node.id;
      const isLassoHit = this.lassoSelectedIds.has(node.id);
      const isSpotlit = this.spotlightIds.has(node.id);
      const isPathNode = pathNodeSet.has(node.id);
      const isNeighbor = focusSet && focusSet.has(node.id);

      const isDimmed =
        (hasPath && !isPathNode) ||
        (!hasPath && this.spotlightIds.size > 0 && !isSpotlit) ||
        (!hasPath && !this.spotlightIds.size && focusSet && !isNeighbor && !isLassoHit);

      ctx.save();
      ctx.globalAlpha = isDimmed ? 0.15 : 1;

      // 搜索聚光灯 / 寻路节点 / 框选命中外环
      if (isSpotlit || isPathNode || isLassoHit) {
        ctx.beginPath();
        ctx.arc(
          node.x,
          node.y,
          (node.radius + 7 / this.scale) * (isSpotlit ? pulse : 1),
          0,
          Math.PI * 2
        );
        ctx.strokeStyle = isPathNode ? "#f59e0b" : "#6366f1";
        ctx.lineWidth = 2.4 / this.scale;
        ctx.stroke();
      }

      if (node.kind === "word") {
        if (isFocused || isNeighbor) {
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.radius + 5 / this.scale, 0, Math.PI * 2);
          ctx.fillStyle = color;
          ctx.globalAlpha = isFocused ? 0.3 : 0.16;
          ctx.fill();
          ctx.globalAlpha = 1;
        }

        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.lineWidth = (isFocused ? 2.8 : 1.6) / this.scale;
        ctx.strokeStyle = isDark ? "#0f172a" : "#ffffff";
        ctx.stroke();

        // LOD：远景只显示高频主恒星标签，中近景显示全部概念词
        if (this.scale >= 0.58 || node.count >= 2 || isFocused || isSpotlit || isPathNode) {
          const fontSize = Math.max(10.5, Math.min(14.5, 11.5 / Math.pow(this.scale, 0.35)));
          ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          ctx.fillStyle = isDark ? "#f8fafc" : "#0f172a";
          ctx.fillText(`${node.label} (${node.count})`, node.x, node.y + node.radius + 4 / this.scale);
        }
      } else {
        ctx.beginPath();
        ctx.arc(
          node.x,
          node.y,
          isFocused || isLassoHit ? node.radius * 1.35 : node.radius,
          0,
          Math.PI * 2
        );
        ctx.fillStyle = isLassoHit ? "#6366f1" : isDark ? "#1e293b" : "#ffffff";
        ctx.fill();
        ctx.lineWidth = (isFocused ? 2.6 : 1.8) / this.scale;
        ctx.strokeStyle = color;
        ctx.stroke();

        if (
          isFocused ||
          isNeighbor ||
          isSpotlit ||
          isPathNode ||
          isLassoHit ||
          this.scale >= 1.15 ||
          this.displayMode === "bookmarks"
        ) {
          const shortTitle =
            node.label.length > 20 ? `${node.label.slice(0, 20)}…` : node.label;
          ctx.font = `${10.5 / Math.pow(this.scale, 0.3)}px sans-serif`;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillStyle = isDark ? "#cbd5e1" : "#334155";
          ctx.fillText(shortTitle, node.x + node.radius + 5 / this.scale, node.y);
        }
      }

      ctx.restore();
    }

    ctx.restore();

    // 5. 绘制空间框选矩形虚线框 (Screen space)
    if (this.isLassoing && this.lassoRect) {
      const x = Math.min(this.lassoRect.x1, this.lassoRect.x2);
      const y = Math.min(this.lassoRect.y1, this.lassoRect.y2);
      const w = Math.abs(this.lassoRect.x2 - this.lassoRect.x1);
      const h = Math.abs(this.lassoRect.y2 - this.lassoRect.y1);
      ctx.save();
      ctx.fillStyle = "rgba(99, 102, 241, 0.12)";
      ctx.strokeStyle = "#6366f1";
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }

    // 6. 左下角鹰眼小地图
    this._drawMinimap(ctx, width, height, isDark);

    ctx.restore();
  }
}
