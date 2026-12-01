/**
 * 交互式 3D 语义空间星系引擎 (SemanticSpace3DView)
 *
 * 核心三维图形与物理能力：
 * 1. 真三维透视投影管线 (World R^3 -> Orbit Camera Matrix -> Perspective Divide -> Painter's Depth Sort)
 * 2. 360° 球面惯性轨道相机：左键自由旋转三维星系（含旋转动量阻尼）、滚轮纵深推进穿行星团内部、右键平移
 * 3. 自动环绕巡航 (Auto-Orbit Cruise) + 三维视差背景星尘场 + 可点击切换正/俯/侧视图的 X/Y/Z 三维坐标轴陀螺仪
 * 4. 实时三维力导向物理引擎：拖拽任意三维恒星沿相机平行平面移动时，周围三维关联星群弹性跟随牵引
 * 5. 三维镜头旋转推进飞行 (3D Fly-To)、三维空间框选一键建组、三维最短语义路径流光粒子穿梭
 */

import { findShortestSemanticPath } from "./semantic-map-view.js";

const CLUSTER_COLORS = [
  "#6366f1",
  "#38bdf8",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#a855f7",
  "#14b8a6",
  "#fb923c"
];

const FOCAL_LENGTH = 640;
const NEAR_CLIP = 35;

/**
 * 生成环绕外层天球的背景星尘粒子（营造强烈的三维深空纵深视差感）
 */
function createAmbientStars(count = 110) {
  const stars = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    const rad = 520 + (i % 5) * 65;
    stars.push({
      x: Math.cos(theta) * r * rad,
      y: y * rad,
      z: Math.sin(theta) * r * rad,
      size: 0.9 + (i % 3) * 0.55
    });
  }
  return stars;
}

export class SemanticSpace3DView {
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
    this.ambientStars = createAmbientStars(115);

    // 视图与物理控制参数
    this.displayMode = "hybrid";
    this.interactionMode = "explore"; // 'explore' | 'lasso' | 'path'
    this.minEdgeWeight = 0.18;
    this.physicsEnabled = true;
    this.showNebulae = true; // 在 3D 模式下控制天球经纬线参考网与簇核心光晕
    this.autoRotate = false; // 默认静止，由用户主动开启
    this.cosmos = true; // 深空幕布
    this.reducedMotionMQ =
      typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
    this.spotlightQuery = "";
    this.spotlightIds = new Set();

    // 三维轨道相机参数
    this.yaw = 0.42;
    this.pitch = 0.26;
    this.velYaw = 0;
    this.velPitch = 0;
    this.camDist = 660;
    this.target = { x: 0, y: 0, z: 0 };
    this.panX = 0;
    this.panY = 0;
    this._cameraAnim = null;

    // 3D 物理能量状态
    this.alpha = 0;
    this._rafId = null;
    this._active = false;

    // 投影缓存（供鼠标拾取与框选使用）
    this.projectedMap = new Map(); // id -> { sx, sy, zEye, persp, screenR, visible }

    // 交互状态
    this.hoveredNode = null;
    this.selectedNode = null;
    this.selectionHistory = [];
    this.draggingNode = null;
    this.isOrbiting = false;
    this.isPanning = false;

    // 框选与寻路
    this.isLassoing = false;
    this.lassoRect = null;
    this.lassoSelectedIds = new Set();

    this.pathStartNode = null;
    this.pathEndNode = null;
    this.activePathIds = [];
    this.activePathEdgeKeys = new Set();

    // 左下角三维坐标轴陀螺仪 (Axis Gizmo)
    this.gizmoCenter = { x: 56, y: 0, r: 36 };
    this._gizmoAxisTips = [];

    this.pointerDownPos = { x: 0, y: 0 };
    this.lastPointerPos = { x: 0, y: 0 };
    this.didMoveDuringPress = false;

    this._bindCanvasEvents();
    this._setupResizeObserver();
  }

  setActive(active) {
    this._active = Boolean(active);
    if (this._active) {
      this._ensureLoop();
    } else if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  setGraphData(graphSnapshot) {
    const prevPos = new Map(
      this.nodes.map((n) => [n.id, { x: n.x, y: n.y, z: n.z, pinned: n.pinned }])
    );
    this.rawGraph = graphSnapshot || { wordNodes: [], bookmarkNodes: [], edges: [], clusters: [] };
    this.clustersMeta = new Map(
      (this.rawGraph.clusters || []).map((c) => [c.id, c.title])
    );

    this._rebuildVisibleGraph(prevPos);
    if (prevPos.size === 0) {
      this.fitToScreen(false);
    }
    this.reheatPhysics(0.42);
  }

  setDisplayMode(mode) {
    this.displayMode = mode;
    this._rebuildVisibleGraph();
    this.reheatPhysics(0.32);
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
    this.reheatPhysics(0.22);
  }

  setPhysicsEnabled(enabled) {
    this.physicsEnabled = Boolean(enabled);
    if (this.physicsEnabled) this.reheatPhysics(0.55);
    else this.render();
  }

  setShowNebulae(show) {
    this.showNebulae = Boolean(show);
    this.render();
  }

  setAutoRotate(enabled) {
    this.autoRotate = Boolean(enabled);
    if (this.autoRotate) this._ensureLoop();
  }

  setCosmosBackdrop(enabled) {
    this.cosmos = Boolean(enabled);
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
    this._cameraAnim = null;
    this.camDist = Math.max(170, Math.min(1850, this.camDist / factor));
    this.render();
  }

  /**
   * 三维球面旋转 + 焦点推进丝滑飞行定位到指定节点！
   */
  flyToNodeId(nodeId, pushHistory = true) {
    const targetNode = this.nodeById.get(nodeId);
    if (!targetNode) return false;

    if (pushHistory && this.selectedNode && this.selectedNode.id !== targetNode.id) {
      this.selectionHistory.push(this.selectedNode.id);
      if (this.selectionHistory.length > 20) this.selectionHistory.shift();
    }

    this.selectedNode = targetNode;
    this._emitSelectNode(targetNode);

    // 计算能将该节点旋转到朝向观察者正前方的球面角 (yaw, pitch)
    const rXZ = Math.hypot(targetNode.x, targetNode.z);
    const desiredYaw = rXZ > 1 ? Math.atan2(targetNode.x, -targetNode.z) : this.yaw;
    const desiredPitch =
      Math.hypot(targetNode.x, targetNode.y, targetNode.z) > 1
        ? Math.max(-1.2, Math.min(1.2, Math.atan2(targetNode.y, Math.max(1, rXZ)) * 0.55))
        : 0.2;

    // 选择最短角度差避免多转一圈
    let deltaYaw = ((desiredYaw - this.yaw + Math.PI) % (Math.PI * 2)) - Math.PI;
    if (deltaYaw < -Math.PI) deltaYaw += Math.PI * 2;

    this.velYaw = 0;
    this.velPitch = 0;

    this._cameraAnim = {
      startTime: performance.now(),
      duration: 520,
      startYaw: this.yaw,
      endYaw: this.yaw + deltaYaw,
      startPitch: this.pitch,
      endPitch: desiredPitch,
      startDist: this.camDist,
      endDist: 420,
      startTarget: { ...this.target },
      endTarget: {
        x: targetNode.x * 0.65,
        y: targetNode.y * 0.65,
        z: targetNode.z * 0.65
      },
      startPanX: this.panX,
      startPanY: this.panY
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
    if (!animate) {
      this.target = { x: 0, y: 0, z: 0 };
      this.panX = 0;
      this.panY = 0;
      this.camDist = 660;
      this.yaw = 0.42;
      this.pitch = 0.26;
      this.render();
      return;
    }

    this._cameraAnim = {
      startTime: performance.now(),
      duration: 420,
      startYaw: this.yaw,
      endYaw: this.yaw,
      startPitch: this.pitch,
      endPitch: 0.24,
      startDist: this.camDist,
      endDist: 660,
      startTarget: { ...this.target },
      endTarget: { x: 0, y: 0, z: 0 },
      startPanX: this.panX,
      startPanY: this.panY
    };
    this._ensureLoop();
  }

  alignAxisView(axis) {
    const presets = {
      X: { yaw: Math.PI / 2, pitch: 0 },
      Y: { yaw: 0, pitch: Math.PI / 2 - 0.04 },
      Z: { yaw: 0, pitch: 0 }
    };
    const p = presets[axis];
    if (!p) return;
    this.velYaw = 0;
    this.velPitch = 0;
    this._cameraAnim = {
      startTime: performance.now(),
      duration: 380,
      startYaw: this.yaw,
      endYaw: p.yaw,
      startPitch: this.pitch,
      endPitch: p.pitch,
      startDist: this.camDist,
      endDist: 660,
      startTarget: { ...this.target },
      endTarget: { x: 0, y: 0, z: 0 },
      startPanX: this.panX,
      startPanY: this.panY
    };
    this._ensureLoop();
  }

  _rebuildVisibleGraph(prevPos = null) {
    const posLookup =
      prevPos ||
      new Map(this.nodes.map((n) => [n.id, { x: n.x, y: n.y, z: n.z, pinned: n.pinned }]));

    const wordList = (this.rawGraph.wordNodes || []).map((n) => {
      const saved = posLookup.get(n.id);
      return {
        ...n,
        x: saved ? saved.x : n.x3d ?? n.x ?? 0,
        y: saved ? saved.y : n.y3d ?? n.y ?? 0,
        z: saved ? saved.z : n.z3d ?? 0,
        vx: 0,
        vy: 0,
        vz: 0,
        pinned: saved?.pinned || false,
        baseRadius: Math.min(22, 9.5 + Math.sqrt(n.count || 1) * 3.2)
      };
    });

    const bmList = (this.rawGraph.bookmarkNodes || []).map((n) => {
      const saved = posLookup.get(n.id);
      return {
        ...n,
        x: saved ? saved.x : n.x3d ?? n.x ?? 0,
        y: saved ? saved.y : n.y3d ?? n.y ?? 0,
        z: saved ? saved.z : n.z3d ?? 0,
        vx: 0,
        vy: 0,
        vz: 0,
        pinned: saved?.pinned || false,
        baseRadius: 6.2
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

  /**
   * 将三维世界坐标 (wx, wy, wz) 经相机旋转矩阵与透视除法映射为屏幕坐标
   */
  _projectPoint(wx, wy, wz, width, height) {
    const dx = wx - this.target.x;
    const dy = wy - this.target.y;
    const dz = wz - this.target.z;

    const cosY = Math.cos(this.yaw);
    const sinY = Math.sin(this.yaw);
    const cosP = Math.cos(this.pitch);
    const sinP = Math.sin(this.pitch);

    const x1 = dx * cosY + dz * sinY;
    const z1 = -dx * sinY + dz * cosY;
    const y2 = dy * cosP - z1 * sinP;
    const z2 = dy * sinP + z1 * cosP;

    const zEye = z2 + this.camDist;
    if (zEye < NEAR_CLIP) {
      return { sx: 0, sy: 0, zEye, persp: 0, visible: false };
    }

    const persp = FOCAL_LENGTH / zEye;
    return {
      sx: width / 2 + this.panX + x1 * persp,
      sy: height / 2 + this.panY + y2 * persp,
      zEye,
      persp,
      visible: true
    };
  }

  /**
   * 将屏幕像素拖拽位移 (dsx, dsy) 反投影回节点所在深度的三维相机平行平面位移
   */
  _unprojectScreenDeltaToWorld(dsx, dsy, nodeZEye) {
    const persp = FOCAL_LENGTH / Math.max(NEAR_CLIP, nodeZEye);
    const dxCam = dsx / persp;
    const dyCam = dsy / persp;

    const cosY = Math.cos(this.yaw);
    const sinY = Math.sin(this.yaw);
    const cosP = Math.cos(this.pitch);
    const sinP = Math.sin(this.pitch);

    // Camera right vector = (cosY, 0, sinY)
    // Camera up vector    = (sinP * sinY, cosP, -sinP * cosY)
    return {
      dx: dxCam * cosY + dyCam * sinP * sinY,
      dy: dyCam * cosP,
      dz: dxCam * sinY - dyCam * sinP * cosY
    };
  }

  _ensureLoop() {
    if (this._rafId || !this._active) return;

    const tick = (now) => {
      this._rafId = null;
      if (!this._active || !this.canvas.offsetParent) return;

      let keepRunning = false;

      // 1. 3D 镜头平滑飞行插值
      if (this._cameraAnim) {
        const a = this._cameraAnim;
        const t = Math.min(1, (now - a.startTime) / a.duration);
        const ease = 1 - Math.pow(1 - t, 3);
        this.yaw = a.startYaw + (a.endYaw - a.startYaw) * ease;
        this.pitch = a.startPitch + (a.endPitch - a.startPitch) * ease;
        this.camDist = a.startDist + (a.endDist - a.startDist) * ease;
        this.target.x = a.startTarget.x + (a.endTarget.x - a.startTarget.x) * ease;
        this.target.y = a.startTarget.y + (a.endTarget.y - a.startTarget.y) * ease;
        this.target.z = a.startTarget.z + (a.endTarget.z - a.startTarget.z) * ease;
        this.panX = a.startPanX * (1 - ease);
        this.panY = a.startPanY * (1 - ease);
        if (t >= 1) this._cameraAnim = null;
        else keepRunning = true;
      } else if (!this.isOrbiting && !this.draggingNode && !this.isLassoing) {
        // 旋转阻尼惯性或自动深空巡航自转
        if (Math.abs(this.velYaw) > 0.0002 || Math.abs(this.velPitch) > 0.0002) {
          this.yaw += this.velYaw;
          this.pitch = Math.max(-1.48, Math.min(1.48, this.pitch + this.velPitch));
          this.velYaw *= 0.92;
          this.velPitch *= 0.92;
          keepRunning = true;
        } else if (
          this.autoRotate &&
          !this.hoveredNode &&
          !this.reducedMotionMQ?.matches
        ) {
          this.yaw += 0.0009; // 缓慢自转
          keepRunning = true;
        }
      }

      // 2. 三维力导向实时物理模拟
      if (this.physicsEnabled && (this.alpha > 0.008 || this.draggingNode)) {
        this._stepPhysics3D();
        if (this.draggingNode) {
          this.alpha = Math.max(this.alpha, 0.28);
        } else {
          this.alpha *= 0.96;
        }
        keepRunning = true;
      }

      if (
        this.hoveredNode ||
        this.selectedNode ||
        this.activePathIds.length > 0 ||
        this.spotlightIds.size > 0
      ) {
        keepRunning = true;
      }

      this.render(now);

      if (keepRunning) {
        this._rafId = requestAnimationFrame(tick);
      }
    };

    this._rafId = requestAnimationFrame(tick);
  }

  _stepPhysics3D() {
    const nodes = this.nodes;
    const len = nodes.length;
    const alpha = this.alpha;

    for (let i = 0; i < len; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < len; j++) {
        const b = nodes[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dz = a.z - b.z;
        const distSq = dx * dx + dy * dy + dz * dz + 6;
        if (distSq > 110000) continue;
        const dist = Math.sqrt(distSq);
        const charge = a.kind === "word" && b.kind === "word" ? 2100 : 880;
        const f = (charge / distSq) * alpha;
        const fx = (dx / dist) * f;
        const fy = (dy / dist) * f;
        const fz = (dz / dist) * f;
        a.vx += fx;
        a.vy += fy;
        a.vz += fz;
        b.vx -= fx;
        b.vy -= fy;
        b.vz -= fz;
      }
    }

    for (const e of this.edges) {
      const s = this.nodeById.get(e.source);
      const t = this.nodeById.get(e.target);
      if (!s || !t) continue;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dz = t.z - s.z;
      const dist = Math.hypot(dx, dy, dz) || 1;
      const ideal = e.edgeType === "bm-word" ? 72 : e.edgeType === "bm-bm" ? 60 : 148;
      const dragBoost =
        this.draggingNode && (s === this.draggingNode || t === this.draggingNode) ? 2.5 : 1.0;
      const pull = (dist - ideal) * 0.042 * e.weight * alpha * dragBoost;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      const fz = (dz / dist) * pull;
      s.vx += fx;
      s.vy += fy;
      s.vz += fz;
      t.vx -= fx;
      t.vy -= fy;
      t.vz -= fz;
    }

    for (const n of nodes) {
      if (n === this.draggingNode || n.pinned) {
        n.vx = 0;
        n.vy = 0;
        n.vz = 0;
        continue;
      }
      n.vx -= n.x * 0.004 * alpha;
      n.vy -= n.y * 0.004 * alpha;
      n.vz -= n.z * 0.004 * alpha;
      n.vx *= 0.62;
      n.vy *= 0.62;
      n.vz *= 0.62;
      n.x += Math.max(-16, Math.min(16, n.vx));
      n.y += Math.max(-16, Math.min(16, n.vy));
      n.z += Math.max(-16, Math.min(16, n.vz));
    }
  }

  _setupResizeObserver() {
    if (typeof ResizeObserver === "undefined") return;
    this._ro = new ResizeObserver(() => {
      if (!this._active) return;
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
    this.gizmoCenter.y = rect.height - 54;
  }

  _hitTestNode(sx, sy) {
    let bestHit = null;
    let minZEye = Infinity;

    for (const n of this.nodes) {
      const p = this.projectedMap.get(n.id);
      if (!p || !p.visible) continue;
      const hitR = Math.max(7, p.screenR + 4);
      const dx = sx - p.sx;
      const dy = sy - p.sy;
      if (dx * dx + dy * dy <= hitR * hitR && p.zEye < minZEye) {
        minZEye = p.zEye;
        bestHit = n;
      }
    }
    return bestHit;
  }

  _hitTestGizmoAxis(sx, sy) {
    for (const tip of this._gizmoAxisTips) {
      if (Math.hypot(sx - tip.sx, sy - tip.sy) <= 11) {
        return tip.axis;
      }
    }
    return null;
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
    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    this.canvas.addEventListener("mousedown", (e) => {
      if (!this._active) return;
      this._cameraAnim = null;
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      // 检测是否点击了左下角 X / Y / Z 三维陀螺仪坐标轴端点
      const hitAxis = this._hitTestGizmoAxis(sx, sy);
      if (hitAxis) {
        this.alignAxisView(hitAxis);
        return;
      }

      this.pointerDownPos = { x: sx, y: sy };
      this.lastPointerPos = { x: sx, y: sy };
      this.didMoveDuringPress = false;

      // 右键或中键拖拽平移 3D 视口
      if (e.button === 2 || e.button === 1) {
        this.isPanning = true;
        this.canvas.style.cursor = "move";
        return;
      }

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
      } else {
        this.isOrbiting = true;
        this.velYaw = 0;
        this.velPitch = 0;
        this.canvas.style.cursor = "grabbing";
      }
    });

    window.addEventListener("mousemove", (e) => {
      if (!this._active || !this.canvas.offsetParent) return;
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
        const proj = this.projectedMap.get(this.draggingNode.id);
        const delta3 = this._unprojectScreenDeltaToWorld(
          dx,
          dy,
          proj?.zEye || this.camDist
        );
        this.draggingNode.x += delta3.dx;
        this.draggingNode.y += delta3.dy;
        this.draggingNode.z += delta3.dz;
        this.lastPointerPos = { x: sx, y: sy };
        this._ensureLoop();
        return;
      }

      if (this.isOrbiting) {
        const sensitivity = 0.0065;
        this.velYaw = -dx * sensitivity;
        this.velPitch = -dy * sensitivity;
        this.yaw += this.velYaw;
        this.pitch = Math.max(-1.48, Math.min(1.48, this.pitch + this.velPitch));
        this.lastPointerPos = { x: sx, y: sy };
        this.render();
        return;
      }

      if (this.isPanning) {
        this.panX += dx;
        this.panY += dy;
        this.lastPointerPos = { x: sx, y: sy };
        this.render();
        return;
      }

      if (sx >= 0 && sy >= 0 && sx <= rect.width && sy <= rect.height) {
        const hitAxis = this._hitTestGizmoAxis(sx, sy);
        if (hitAxis) {
          this.canvas.style.cursor = "pointer";
          this.onHoverTooltip?.(null, 0, 0);
          return;
        }

        const hit = this._hitTestNode(sx, sy);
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
      if (!this._active) return;

      if (this.isLassoing) {
        this.isLassoing = false;
        this._computeLassoHits();
        this.lassoRect = null;
        this._emitLassoResult();
        this._ensureLoop();
        return;
      }

      if (!this.didMoveDuringPress && e.button === 0) {
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        if (
          sx >= 0 &&
          sy >= 0 &&
          sx <= rect.width &&
          sy <= rect.height &&
          !this._hitTestGizmoAxis(sx, sy)
        ) {
          const clicked = this._hitTestNode(sx, sy);
          if (this.interactionMode === "path") {
            this._handlePathModeClick(clicked);
          } else if (clicked) {
            if (this.selectedNode && this.selectedNode.id !== clicked.id) {
              this.selectionHistory.push(this.selectedNode.id);
            }
            this.selectedNode = clicked;
            this._emitSelectNode(clicked);
          } else if (this.isOrbiting) {
            this.selectedNode = null;
            this._emitSelectNode(null);
          }
        }
      }

      this.draggingNode = null;
      this.isOrbiting = false;
      this.isPanning = false;
      this._updateCursor();
      this._ensureLoop();
    });

    this.canvas.addEventListener("dblclick", (e) => {
      if (!this._active) return;
      const rect = this.canvas.getBoundingClientRect();
      const hit = this._hitTestNode(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) {
        this.onActivateNode?.(hit);
      }
    });

    this.canvas.addEventListener(
      "wheel",
      (e) => {
        if (!this._active) return;
        e.preventDefault();
        this._cameraAnim = null;
        const factor = e.deltaY < 0 ? 0.88 : 1.14;
        this.camDist = Math.max(170, Math.min(1850, this.camDist * factor));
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
      const p = this.projectedMap.get(n.id);
      if (!p || !p.visible) continue;
      if (p.sx >= minSx && p.sx <= maxSx && p.sy >= minSy && p.sy <= maxSy) {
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
        : wordLabels[0] || "3D星团框选主题组";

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
      this.onPathResult?.({ status: "waiting_target", startNode: clicked });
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

  _drawCelestialWireSphere(ctx, width, height, isDark) {
    if (!this.showNebulae) return;
    const R = 265;
    const steps = 40;
    ctx.save();
    ctx.strokeStyle = isDark ? "rgba(99, 102, 241, 0.14)" : "rgba(79, 70, 229, 0.12)";
    ctx.lineWidth = 1;

    // 3 条正交大圆环（赤道环 + 两条经线环），赋予极强的三维天球立体参照感
    const rings = [
      (t) => ({ x: Math.cos(t) * R, y: 0, z: Math.sin(t) * R }),
      (t) => ({ x: Math.cos(t) * R, y: Math.sin(t) * R, z: 0 }),
      (t) => ({ x: 0, y: Math.cos(t) * R, z: Math.sin(t) * R })
    ];

    for (const fn of rings) {
      ctx.beginPath();
      let penDown = false;
      for (let i = 0; i <= steps; i++) {
        const angle = (i / steps) * Math.PI * 2;
        const pt = fn(angle);
        const p = this._projectPoint(
          pt.x + this.target.x,
          pt.y + this.target.y,
          pt.z + this.target.z,
          width,
          height
        );
        if (p.visible) {
          if (!penDown) {
            ctx.moveTo(p.sx, p.sy);
            penDown = true;
          } else {
            ctx.lineTo(p.sx, p.sy);
          }
        } else {
          penDown = false;
        }
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawClusterCoreGlows(ctx, width, height, isDark) {
    if (!this.showNebulae) return;
    const byCluster = new Map();
    for (const n of this.nodes) {
      if (!byCluster.has(n.cluster)) byCluster.set(n.cluster, []);
      byCluster.get(n.cluster).push(n);
    }

    for (const [cid, group] of byCluster.entries()) {
      if (group.length < 2) continue;
      let cx = 0,
        cy = 0,
        cz = 0;
      for (const n of group) {
        cx += n.x;
        cy += n.y;
        cz += n.z;
      }
      cx /= group.length;
      cy /= group.length;
      cz /= group.length;

      const proj = this._projectPoint(cx, cy, cz, width, height);
      if (!proj.visible) continue;

      const color = CLUSTER_COLORS[cid % CLUSTER_COLORS.length];
      const glowR = Math.max(36, 95 * proj.persp);
      const grad = ctx.createRadialGradient(proj.sx, proj.sy, 2, proj.sx, proj.sy, glowR);
      grad.addColorStop(0, isDark ? `${color}28` : `${color}20`);
      grad.addColorStop(1, "transparent");

      ctx.save();
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(proj.sx, proj.sy, glowR, 0, Math.PI * 2);
      ctx.fill();

      const title = this.clustersMeta.get(cid);
      if (title && proj.persp >= 0.45) {
        ctx.globalAlpha = Math.min(0.62, proj.persp * 0.52);
        ctx.font = `700 ${Math.max(10, Math.min(14, 12.5 * proj.persp))}px sans-serif`;
        ctx.fillStyle = color;
        ctx.textAlign = "center";
        ctx.fillText(`✦ ${title}`, proj.sx, proj.sy - glowR * 0.42);
      }
      ctx.restore();
    }
  }

  _drawAxisGizmo(ctx, height, isDark) {
    const cx = this.gizmoCenter.x;
    const cy = height - 56;
    const len = 32;
    this.gizmoCenter.y = cy;

    const cosY = Math.cos(this.yaw);
    const sinY = Math.sin(this.yaw);
    const cosP = Math.cos(this.pitch);
    const sinP = Math.sin(this.pitch);

    const axes = [
      { axis: "X", color: "#ef4444", vx: 1, vy: 0, vz: 0 },
      { axis: "Y", color: "#10b981", vx: 0, vy: -1, vz: 0 },
      { axis: "Z", color: "#38bdf8", vx: 0, vy: 0, vz: 1 }
    ];

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, 42, 0, Math.PI * 2);
    ctx.fillStyle = isDark ? "rgba(15, 23, 42, 0.78)" : "rgba(255, 255, 255, 0.84)";
    ctx.strokeStyle = isDark ? "#334155" : "#cbd5e1";
    ctx.lineWidth = 1;
    ctx.fill();
    ctx.stroke();

    const projectedAxes = axes.map((a) => {
      const x1 = a.vx * cosY + a.vz * sinY;
      const z1 = -a.vx * sinY + a.vz * cosY;
      const y2 = a.vy * cosP - z1 * sinP;
      const z2 = a.vy * sinP + z1 * cosP;
      return {
        ...a,
        sx: cx + x1 * len,
        sy: cy + y2 * len,
        depth: z2
      };
    });

    // 从远到近绘制 X / Y / Z 轴
    projectedAxes.sort((a, b) => b.depth - a.depth);
    this._gizmoAxisTips = projectedAxes;

    for (const a of projectedAxes) {
      ctx.strokeStyle = a.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(a.sx, a.sy);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(a.sx, a.sy, 7.5, 0, Math.PI * 2);
      ctx.fillStyle = a.color;
      ctx.fill();

      ctx.fillStyle = "#ffffff";
      ctx.font = "700 9.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(a.axis, a.sx, a.sy + 0.5);
    }
    ctx.restore();
  }

  render(now = performance.now()) {
    this._syncCanvasResolution();
    const dpr = window.devicePixelRatio || 1;
    const width = this.canvas.width / dpr;
    const height = this.canvas.height / dpr;
    if (width <= 0 || height <= 0) return;

    const isDark =
      this.cosmos || document.documentElement.getAttribute("data-theme") === "dark";
    const ctx = this.ctx;

    ctx.save();
    ctx.scale(dpr, dpr);

    // 1. 深空径向渐变背景（三维沉浸式太空感，同时兼容亮色与暗色主题）
    const bgGrad = ctx.createRadialGradient(
      width / 2,
      height / 2,
      40,
      width / 2,
      height / 2,
      Math.max(width, height) * 0.72
    );
    if (isDark) {
      bgGrad.addColorStop(0, "#111a33");
      bgGrad.addColorStop(1, "#060a15");
    } else {
      bgGrad.addColorStop(0, "#f8faff");
      bgGrad.addColorStop(1, "#e8eef9");
    }
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // 2. 绘制三维视差背景星尘
    ctx.save();
    for (const star of this.ambientStars) {
      const sp = this._projectPoint(
        star.x + this.target.x,
        star.y + this.target.y,
        star.z + this.target.z,
        width,
        height
      );
      if (!sp.visible) continue;
      ctx.fillStyle = isDark ? "rgba(226, 232, 240, 0.35)" : "rgba(100, 116, 139, 0.25)";
      ctx.beginPath();
      ctx.arc(sp.sx, sp.sy, Math.max(0.6, star.size * sp.persp), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // 3. 天球经纬线网格参考球与主题簇三维体积光晕
    this._drawCelestialWireSphere(ctx, width, height, isDark);
    this._drawClusterCoreGlows(ctx, width, height, isDark);

    // 4. 投影全部三维节点并按相机深度 zEye 从远到近排序（画家算法遮挡关系）
    this.projectedMap.clear();
    const visibleItems = [];

    for (const n of this.nodes) {
      const p = this._projectPoint(n.x, n.y, n.z, width, height);
      const screenR = Math.max(2.6, n.baseRadius * p.persp);
      const rec = { ...p, screenR, node: n };
      this.projectedMap.set(n.id, rec);
      if (p.visible) visibleItems.push(rec);
    }

    visibleItems.sort((a, b) => b.zEye - a.zEye);

    const hasPath = this.activePathIds.length > 1;
    const pathNodeSet = new Set(this.activePathIds);
    const focusNode = this.hoveredNode || this.selectedNode;
    const focusSet = focusNode ? this._getConnectedNeighbors(focusNode.id).connectedIds : null;
    const particlePhase = (now * 0.0006) % 1;

    // 5. 按平均深度从远到近绘制三维语义连线与穿梭粒子
    const projectedEdges = [];
    for (const e of this.edges) {
      const ps = this.projectedMap.get(e.source);
      const pt = this.projectedMap.get(e.target);
      if (!ps?.visible || !pt?.visible) continue;
      projectedEdges.push({ edge: e, ps, pt, avgZ: (ps.zEye + pt.zEye) / 2 });
    }
    projectedEdges.sort((a, b) => b.avgZ - a.avgZ);

    for (const { edge, ps, pt, avgZ } of projectedEdges) {
      const pairKey =
        edge.source < edge.target
          ? `${edge.source}--${edge.target}`
          : `${edge.target}--${edge.source}`;
      const isOnPath = hasPath && this.activePathEdgeKeys.has(pairKey);
      const isHighlighted =
        isOnPath ||
        (!hasPath && focusNode && (edge.source === focusNode.id || edge.target === focusNode.id));
      const isDimmed = (hasPath && !isOnPath) || (!hasPath && focusSet && !isHighlighted);

      // 深度大气透视衰减系数（越远越柔和）
      const depthFog = Math.max(0.18, Math.min(1, 780 / Math.max(260, avgZ)));
      const color = isOnPath
        ? "#f59e0b"
        : CLUSTER_COLORS[ps.node.cluster % CLUSTER_COLORS.length];

      ctx.save();
      if (edge.edgeType === "word-diffused" && !isOnPath) {
        ctx.setLineDash([4, 4]);
      }

      if (isHighlighted) {
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.92;
        ctx.lineWidth = Math.max(1.5, (isOnPath ? 3.2 : edge.weight * 3.4) * ((ps.persp + pt.persp) / 2));
      } else {
        ctx.strokeStyle = isDark ? "#64748b" : "#94a3b8";
        ctx.globalAlpha = isDimmed ? 0.04 : (0.12 + edge.weight * 0.36) * depthFog;
        ctx.lineWidth = Math.max(0.7, edge.weight * 1.9 * ((ps.persp + pt.persp) / 2));
      }

      ctx.beginPath();
      ctx.moveTo(ps.sx, ps.sy);
      ctx.lineTo(pt.sx, pt.sy);
      ctx.stroke();

      if (isHighlighted) {
        ctx.setLineDash([]);
        const from = focusNode && edge.target === focusNode.id ? pt : ps;
        const to = from === ps ? pt : ps;
        for (const offset of [0, 0.5]) {
          const t = (particlePhase + offset) % 1;
          const px = from.sx + (to.sx - from.sx) * t;
          const py = from.sy + (to.sy - from.sy) * t;
          const pr = (from.persp + (to.persp - from.persp) * t) * (isOnPath ? 3.4 : 2.6);
          ctx.beginPath();
          ctx.arc(px, py, Math.max(1.6, pr), 0, Math.PI * 2);
          ctx.fillStyle = isOnPath ? "#fbbf24" : color;
          ctx.globalAlpha = 0.96;
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // 6. 从远到近绘制三维立体球体节点与清晰文字标注
    const pulse = 1 + 0.18 * Math.sin(now * 0.006);
    const labelQueue = [];

    for (const item of visibleItems) {
      const { node, sx, sy, screenR, zEye, persp } = item;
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

      const depthFog = Math.max(0.24, Math.min(1, 760 / Math.max(240, zEye)));

      ctx.save();
      ctx.globalAlpha = isDimmed ? 0.12 : depthFog;

      if (isSpotlit || isPathNode || isLassoHit || isFocused) {
        ctx.beginPath();
        ctx.arc(sx, sy, (screenR + 6) * (isSpotlit ? pulse : 1), 0, Math.PI * 2);
        ctx.strokeStyle = isPathNode ? "#f59e0b" : color;
        ctx.lineWidth = 2.2;
        ctx.stroke();
      }

      if (node.kind === "word") {
        // 柔光星核：外圈光晕 + 纯色实心圆 + 细高光环（取代厚重的塑料球渐变）
        const r = screenR * 0.78;
        const halo = ctx.createRadialGradient(sx, sy, r * 0.4, sx, sy, r * 2.4);
        halo.addColorStop(0, `${color}66`);
        halo.addColorStop(1, `${color}00`);
        ctx.beginPath();
        ctx.arc(sx, sy, r * 2.4, 0, Math.PI * 2);
        ctx.fillStyle = halo;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = isDark ? "rgba(255,255,255,0.75)" : "rgba(255,255,255,0.95)";
        ctx.stroke();

        if (persp >= 0.62 || node.count >= 2 || isFocused || isSpotlit || isPathNode) {
          const fontSize = Math.max(10, Math.min(14, 12 * Math.pow(persp, 0.6)));
          labelQueue.push({
            text: `${node.label} (${node.count})`,
            x: sx,
            y: sy + r + 4,
            font: `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif`,
            align: "center",
            baseline: "top",
            alpha: isDimmed ? 0.18 : Math.max(0.55, depthFog),
            priority:
              (isFocused || isSpotlit || isPathNode ? 1000 : 0) +
              (isNeighbor ? 300 : 0) +
              node.count * 4 +
              persp * 10
          });
        }
      } else {
        const r = isFocused || isLassoHit ? screenR * 1.35 : screenR;
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fillStyle = isLassoHit ? "#6366f1" : isDark ? "#1e293b" : "#ffffff";
        ctx.fill();
        ctx.lineWidth = Math.max(1.3, 1.9 * persp);
        ctx.strokeStyle = color;
        ctx.stroke();

        if (
          isFocused ||
          isNeighbor ||
          isSpotlit ||
          isPathNode ||
          isLassoHit ||
          persp >= 1.12 ||
          this.displayMode === "bookmarks"
        ) {
          const shortTitle =
            node.label.length > 20 ? `${node.label.slice(0, 20)}…` : node.label;
          labelQueue.push({
            text: shortTitle,
            x: sx + r + 5,
            y: sy,
            font: `${Math.max(10, Math.min(13, 10.5 * Math.pow(persp, 0.5)))}px sans-serif`,
            align: "left",
            baseline: "middle",
            alpha: isDimmed ? 0.18 : 0.95,
            priority:
              (isFocused || isSpotlit || isPathNode ? 900 : 0) + (isNeighbor ? 250 : 0) + persp * 5
          });
        }
      }

      ctx.restore();
    }

    // 6b. 标签统一碰撞检测：按优先级绘制，重叠的低优先级标签自动隐藏，并加描边保证可读
    labelQueue.sort((a, b) => b.priority - a.priority);
    const placed = [];
    ctx.save();
    ctx.lineJoin = "round";
    for (const lb of labelQueue) {
      ctx.font = lb.font;
      const w = ctx.measureText(lb.text).width;
      const h = parseFloat(lb.font.match(/(\d+(\.\d+)?)px/)?.[1] || 12) + 2;
      const x0 = lb.align === "center" ? lb.x - w / 2 : lb.x;
      const y0 = lb.baseline === "middle" ? lb.y - h / 2 : lb.y;
      const box = { x0: x0 - 2, y0: y0 - 1, x1: x0 + w + 2, y1: y0 + h + 1 };
      const hit = placed.some(
        (p) => box.x0 < p.x1 && box.x1 > p.x0 && box.y0 < p.y1 && box.y1 > p.y0
      );
      if (hit && lb.priority < 900) continue;
      placed.push(box);
      ctx.globalAlpha = lb.alpha;
      ctx.textAlign = lb.align;
      ctx.textBaseline = lb.baseline;
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = isDark ? "rgba(6, 10, 21, 0.85)" : "rgba(248, 250, 255, 0.9)";
      ctx.strokeText(lb.text, lb.x, lb.y);
      ctx.fillStyle = isDark ? "#f1f5f9" : "#0f172a";
      ctx.fillText(lb.text, lb.x, lb.y);
    }
    ctx.restore();

    // 7. 绘制三维框选矩形框
    if (this.isLassoing && this.lassoRect) {
      const x = Math.min(this.lassoRect.x1, this.lassoRect.x2);
      const y = Math.min(this.lassoRect.y1, this.lassoRect.y2);
      const w = Math.abs(this.lassoRect.x2 - this.lassoRect.x1);
      const h = Math.abs(this.lassoRect.y2 - this.lassoRect.y1);
      ctx.save();
      ctx.fillStyle = "rgba(99, 102, 241, 0.14)";
      ctx.strokeStyle = "#6366f1";
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }

    // 8. 左下角交互式 X / Y / Z 三维陀螺仪罗盘
    this._drawAxisGizmo(ctx, height, isDark);

    ctx.restore();
  }
}
