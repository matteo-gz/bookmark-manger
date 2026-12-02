# 书签栏管家 Pro (Chrome Manifest V3 扩展)

专为批量整理 Chrome 书签栏打造的全屏三栏多列可视化管理扩展，采用零构建依赖的原生 `HTML + CSS + ES Modules` 架构，支持直接在 Chrome 中加载运行。

## 核心特性

1. **三栏大屏 + 多列网格/紧凑列表双视图**
   - **左栏**：智能筛选视图（书签栏根目录、全部书签汇总、最近添加、重复网址检查）+ 可折叠完整目录树。
   - **中栏**：多列响应式卡片网格与高密列表一键切换，支持 `Shift` 连续多选、批量移动、批量打开、批量删除。
   - **右栏**：**🔥 高频分词云**与**🌐 网站域名透视**双模面板，支持直接搜索高频分词、按中英文筛选、按全库或当前列表统计词频，点击任意分词即可精准筛选对应书签（支持多词叠加）。
2. **纯本地统计语义空间引擎（2D 星云图谱 + 3D 球体星系）**
   - **🪐 3D 语义空间星系**：基于三维斐波那契球面排布与三维力导向物理引擎，支持左键 360° 惯性旋转、滚轮纵深穿行星团内部、右键平移、自动环绕自转、深空视差星尘及左下角可点击切换正/俯/侧视图的 X/Y/Z 陀螺仪罗盘。
   - **🌌 2D 语义空间星图**：支持 60fps 弹簧引力物理牵引、发光语义星云团块、鹰眼小地图；且 2D 与 3D 均支持**空间框选一键建文件夹**、**Dijkstra 两点语义寻路**与**丝滑镜头飞行巡航**。
   - **🧬 搜索语义近邻词扩展**：搜索或点击任意分词时，自动推荐语义空间距离最近的一阶伴生词与二阶桥接关联词（例如搜 `React` 可经由 `前端` 推荐潜在关联词 `Vue`）。
   - **🧭 单条书签相似发现（More Like This）**：点击任意书签的相似关联图标或右键菜单，基于 L2 语义向量余弦相似度（Cosine Similarity）跨文件夹找出主题最相近的其他书签。
   - **🧠 按语义空间聚类自动建组**：突破传统按网站域名归类的局限，利用凝聚层次余弦聚类将来自不同网站但同属一个主题领域的书签自动聚合成主题文件夹。
3. **智能中英文分词与高频热词检索**
   - 基于浏览器 V8/ICU 原生 `Intl.Segmenter('zh-CN', { granularity: 'word' })` + 技术复合词保护与中英文停用词过滤，零外部词典体积开销。
   - 在 IndexedDB `BookmarkManagerProDB` (v2) 中建立 `word_stats` 词频统计表（按文档频率 DF 统计）与 `by_segment` 多值索引；点击顶部搜索框即可弹出高频分词热榜，输入时实时联想匹配高频分词。
3. **书签栏可视化编辑与拖拽同步**
   - 支持在书签栏原序模式下直接拖拽卡片调整前后顺序（已处理同目录前后索引偏移与多选锚点排序）。
   - 支持将单个或多个书签/子文件夹直接拖拽到中间文件夹卡片、左侧目录树节点或顶部面包屑路径中，所有变更实时同步至 Chrome 原生书签栏。
3. **基于 IndexedDB 倒排索引的极速搜索与多维筛选**
   - 内置 `BookmarkManagerProDB` IndexedDB 数据库（可在 Chrome DevTools → **Application → Storage → IndexedDB** 查看 `nodes` 与 `sync_meta` 表），采用 `multiEntry: true` 的 `by_token` B-Tree 多值索引存储中英文词元与后缀。
   - 按 `/` 或 `Ctrl + K` 快速聚焦搜索框，支持**空格多关键词组合查询**（AND 交集检索，如 `github 文档`）、相关性权重排序（标题精确匹配 > 标题前缀 > 标题包含 > 域名匹配 > 网址匹配 > 目录路径）及多关键词高亮。
   - 支持按添加时间（今天 / 7天 / 30天 / 90天 / 更早）、节点类型及网站域名组合筛选，点击搜索结果路径标签可直接定位至所在文件夹。
4. **按网站域名智能归类**
   - 自动解析主域名并映射常见中英文站点名称（如 `GitHub`、`稀土掘金`、`哔哩哔哩`、`知乎` 等），支持设置建文件夹数量阈值、修改预览目录名及自动复用同名目录。
5. **书签备份导出与安全恢复**
   - 支持导出 `.json` 结构化完整备份与浏览器标准 `.html`（Netscape 格式）书签文件。
   - 支持导入 `.json` / `.html` 文件，提供「安全新建时间戳备份目录（零覆盖风险）」与「智能同名合并并跳过重复网址」两种恢复模式。

## 在 Google Chrome 中安装与调试

1. 打开独立安装的 **Google Chrome** 浏览器，在地址栏输入并访问：
   ```text
   chrome://extensions/
   ```
2. 打开页面右上角的 **「开发者模式」(Developer mode)** 开关。
3. 点击左上角的 **「加载已解压的扩展程序」(Load unpacked)**，选择本项目文件夹：
   ```text
   C:\Users\justo\.gemini\antigravity\scratch\chrome-bookmark-manager
   ```
4. 点击浏览器右上角拼图图标将 **「书签栏管家 Pro」** 固定到工具栏：
   - 点击扩展图标（或使用快捷键 `Alt + Shift + B`）即可打开独立全屏管理页；
   - 在任意网页点击鼠标右键，也可快速执行「快速收藏当前页到书签栏」。

## 可选：接管 Chrome 新标签页 (New Tab)

如果你希望每次打开新标签页（`Ctrl + T`）时直接展示此管理面板，只需在 `manifest.json` 中加入以下字段并在 `chrome://extensions/` 点击刷新按钮即可：

```json
"chrome_url_overrides": {
  "newtab": "manager.html"
}
```

## 目录结构

```text
chrome-bookmark-manager/
├── manifest.json            # Chrome Manifest V3 扩展配置
├── background.js            # 后台 Service Worker（管理标签页唤起与右键菜单）
├── manager.html             # 全屏三栏多列管理主页面
├── css/
│   └── styles.css           # 响应式三栏布局与深浅色主题样式
├── js/
│   ├── app.js                    # 界面渲染、拖拽排序、多选与弹窗交互控制
│   ├── semantic-space.js         # 本地语义空间引擎（TF-IDF + PPMI + 二阶扩散 + 2D/3D 投影 + 余弦聚类）
│   ├── semantic-map-view.js      # 交互式 2D 语义空间星图引擎（星云凸包 / 框选 / 寻路 / 小地图）
│   ├── semantic-space-3d-view.js # 交互式 3D 语义空间星系引擎（三维轨道相机 / 景深透视 / XYZ 罗盘）
│   ├── idb-search-engine.js      # IndexedDB (BookmarkManagerProDB v3) 倒排、词频与语义向量库
│   ├── word-segmenter.js         # 基于原生 Intl.Segmenter 的中英文智能分词与词频聚合模块
│   ├── bookmark-service.js  # Chrome Bookmarks API 封装与离线演示回退层
│   ├── domain-classifier.js # 域名解析、站点识别与按域名自动归类预览算法
│   └── backup-utils.js      # JSON / 标准 HTML 书签导出、解析与导入恢复
└── icons/                   # 16 / 32 / 48 / 128 多尺寸扩展图标
```


## 本地 LLM · MCP 协议接入

内置零依赖 Node.js MCP Server（`mcp-server/index.mjs`），同时支持 **Streamable HTTP** 与 **stdio** 两种协议，可直接让本地 LLM（Ollama、Open WebUI、Cursor、Claude Desktop、Antigravity 等）读取并整理 Chrome / Edge 实时书签目录结构与标题。

### 1. 启动 Streamable HTTP 模式（推荐给 Ollama / Open WebUI / 本地脚本）
```bash
node mcp-server/index.mjs --http --port 18765
```
- MCP Endpoint：`http://127.0.0.1:18765/mcp`
- 健康检查：`http://127.0.0.1:18765/health`

### 2. stdio 模式配置（Claude Desktop / Cursor / Antigravity）
```json
{
  "mcpServers": {
    "bookmark-manager": {
      "command": "node",
      "args": ["<仓库路径>/mcp-server/index.mjs", "--stdio", "--port", "18765"]
    }
  }
}
```
> 若 18765 端口已有 `--http` 实例运行，`--stdio` 会自动代理到该实例并共享同一个浏览器扩展连接。

### 3. 提供的 MCP 工具
- `get_bookmark_tree`：读取当前书签目录树（支持 `folderId`、`maxDepth`、`onlyFolders` 节省上下文）
- `search_bookmarks`：按关键词或目录检索书签/文件夹
- `create_folder` / `rename_bookmark` / `move_bookmark`：单项目录与标题调整
- `apply_reorg_plan`：**批量目录重构与标题整理**（默认 `dryRun: true` 先校验并预览前后差异；确认后传 `dryRun: false` 正式执行，执行前自动保存完整快照）
- `create_snapshot` / `list_snapshots` / `restore_snapshot`：手动快照、查看快照列表及一键回滚（也可在管理页顶部 **MCP 状态栏** 中直接点击一键回滚）
