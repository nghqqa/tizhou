# 题舟多端架构改造方案（Desktop + Web/PWA + Capacitor App）

> 本文档是「题舟（tizhou）」向 **网页端（Web / PWA）+ 原生 App 端（Android / iOS）** 演进的权威技术方案。执行 AI 在任何阶段动手前必须先阅读本文档对应章节，严格遵守边界与验收标准。

## 1. 目标与核心原则

### 1.1 覆盖范围

- **保留并零破坏现有桌面端**：Electron 桌面版继续作为旗舰本地工作台（支持本地目录 Vault、Python MarkItDown/OCR 知识工坊、Obsidian 联动、本地 PDF 导出、自动更新）。
- **新增网页端（Web / PWA）**：一套 React 前端同时适配电脑浏览器、iPad（Safari 添加至主屏幕全屏）、手机浏览器。
- **新增 App 端（Android / iOS）**：基于 **Capacitor** 封装 Web 构建产物，复用 95%+ 前端代码，不另开 Flutter/React Native 第二套代码库。
- **暂不做微信小程序**：明确排除在当前路线之外。
- **题库策略**：直接复用现有 Markdown Vault 题库与图片附件，通过构建脚本一次性生成服务端只读题库与静态资源目录。

### 1.2 工程红线（所有阶段必须遵守）

1. **桌面端零回归**：每个阶段完成后，`npm run typecheck`、`npm test`、`npm run build` 必须全部通过，Electron 桌面端功能与本地数据兼容性不受影响。
2. **禁止泄露服务端敏感能力**：Web/App 走白名单 RPC 路由，**严禁**向网络端暴露本地文件系统、Python/OCR 执行、Obsidian 操控、应用更新、任意路径读写等桌面接口。
3. **跨用户严格隔离**：任何用户的答题记录、错题、笔记、申论草稿、学习计划、AI 对话、API Key 和 SSE 流式事件，严禁跨用户读写或串流。
4. **保持技术栈克制**：前端继续使用 React 19 + Vite + Zustand + TypeScript + Fluent UI / CSS；后端使用轻量 Node HTTP 服务（推荐 `hono` + `@hono/node-server`，继续使用 Node 内置 `node:sqlite`），不引入重型框架或冗余依赖。

---

## 2. 总体架构

```text
                       ┌──────────────────────────┐
                       │   现有 Markdown Vault     │  现有题库与附件源
                       │   + VaultService 索引器   │
                       └────────────┬─────────────┘
                                    │ npm run server:build-bank
                                    ▼
                 ┌─────────────────────────────────────┐
                 │  只读公共题库 catalog.sqlite         │ + 静态图片目录 assets/
                 │  (vault_registry/questions/documents)│
                 └──────────────────┬──────────────────┘
                                    │ ATTACH READ-ONLY
                       ┌────────────┴─────────────┐
                       │  Node API Server (src/server)
                       │  - 鉴权 (auth.sqlite: Guest/User/Recovery)
                       │  - 每用户独立库 users/<uid>.sqlite
│  - 白名单 POST /api/rpc
│  - 会话级 SSE GET /api/events（先用 POST /api/events/ticket 换一次性票据）
                       │  - 安全静态资源 GET /api/assets
                       │  - 离线题包 GET /api/offline-packs
                       └────────────┬─────────────┘
                                    │ 统一 WorkbenchTransport 协议
            ┌───────────────────────┼───────────────────────┐
            ▼                       ▼                       ▼
   Electron 桌面端            Web / PWA 网页端        Capacitor 原生 App
 (ElectronTransport)        (HttpSseTransport)       (HttpSseTransport + Native Bridge)
```

---

## 3. 现有代码解耦点清单（基于当前仓库实测）

### 3.1 前端对 Electron 的耦合点（极少，集中于 6 处）

1. `src/renderer/src/api.ts`：直接调用 `window.workbench.invoke`。
2. `src/renderer/src/App.tsx`：直接监听 `window.workbench.onFullscreenChanged`、`onUpdateStatus`、`onSettingsUpdated`，以及渲染桌面专属导航/更新弹窗/全屏按钮。
3. `src/renderer/src/services/ai-stream.ts`：直接监听 `window.workbench.onAiStream`。
4. `src/renderer/src/services/agent-stream.ts`：直接监听 `window.workbench.onAgentEvent`。
5. `src/renderer/src/services/shortcuts.ts`：读取 `window.workbench.platform`。
6. `src/renderer/src/components/MarkdownContent.tsx`（及 `OptionContent.tsx`）：图片统一走 `vault.asset` RPC 返回 data URL，无任何 `file://` 硬编码；在 Web/App 模式下改为直接拼装可被浏览器缓存的 HTTP URL。

### 3.2 后端对 Electron 的耦合点（集中于以下文件）

1. `src/main/services/ai.ts`：仅 2 处调用 `safeStorage` 加密/解密 API Key。
   - **改造方案**：抽离 `SecretCipher` 接口（`isAvailable()`, `encrypt(plain)`, `decrypt(cipher)`），桌面端注入 `ElectronSafeStorageCipher`，服务端注入 `AesGcmSecretCipher`（使用环境变量主密钥 `TIZHOU_SECRET_KEY`）。
2. `src/main/services/integrations.ts`：仅调用 `shell.openExternal`（Obsidian 属于桌面专属，服务端不加载）。
3. `src/main/services/pdf-export.ts`：调用离屏 `BrowserWindow.printToPDF`（桌面专属；Web/App 端改为前端生成打印视图 / 可下载 HTML 或 PDF 分享）。
4. `src/main/ipc/*.ts`：`dialog`、`shell`、`BrowserWindow` 和 `ipcMain`。
   - **改造方案**：将纯业务学习类 Handler（无 Electron 依赖）与桌面宿主类 Handler 拆开，让 `src/main/ipc/index.ts` 与 `src/server/rpc.ts` 复用同一套纯业务分发逻辑。

---

## 4. 端能力矩阵与 RPC 白名单设计

### 4.1 平台能力标记（`src/shared/platform.ts`）

```ts
export type PlatformTarget = 'desktop' | 'web' | 'capacitor'

export interface PlatformCapabilities {
  target: PlatformTarget
  localVault: boolean // 选择/切换本地 Markdown 目录、重建索引、快照回滚
  knowledgeBuilder: boolean // 本地 Python MarkItDown / OCR 知识工坊
  obsidian: boolean // Obsidian 联动与备份
  autoUpdate: boolean // Electron 应用内自动更新
  nativeFullscreen: boolean // F11 系统全屏切换
  nativeUiScale: boolean // 界面缩放由桌面主进程应用到窗口（网页端缩放是浏览器原生能力，不提供该设置项）
  localFileDialog: boolean // 系统原生存盘/选目录对话框
  accountSync: boolean // 账号登录、恢复码、多端云同步
  offlinePacks: boolean // 弱网/断网离线题包
  assetUrlMode: 'ipc-data-url' | 'http-url'
}
```

### 4.2 服务端 RPC 白名单分类

| 分类                     | 允许 Web/App 访问的方法                                                                                                                                                                                                                                                                                                                                                                | 说明                                                                                              |
| :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| **初始化与工作台**       | `bootstrap`, `dashboard.get`, `settings.get`, `settings.save`, `user.resetLearningData`                                                                                                                                                                                                                                                                                                | `bootstrap` 在服务端返回只读题库摘要 + 当前用户学习概览                                           |
| **只读题库与文档**       | `vault.active`, `vault.search`, `vault.listSummary`, `vault.question`, `vault.categories`, `vault.facets`, `documents.list`                                                                                                                                                                                                                                                            | 严禁开放 `vault.choose` / `vault.connect` / `vault.reindex` / `vault.switch` / `questions.update` |
| **刷题与错题复习**       | `questions.get`, `questions.userMeta`, `questions.library`, `questions.similar`, `wrongQuestion.setCause`, `practice.*`, `attempt.submit`, `favorite.*`, `note.*`, `review.*`, `snippets.*`                                                                                                                                                                                            | 全部读写当前用户的独立数据库                                                                      |
| **模考与申论**           | `exam.*`, `draft.save`, `draft.get`, `constructed.evaluate`, `constructed.saveSelfCheck`, `constructed.history`                                                                                                                                                                                                                                                                        | `constructed.evaluate` 走服务端 AI 策略                                                           |
| **报告与计划**           | `reports.get`, `diagnosis.get`, `plan.*`                                                                                                                                                                                                                                                                                                                                               | 报告导出在前端生成 Markdown Blob 下载，不走本地磁盘写路径                                         |
| **AI 助教与记忆**        | `ai.config.*`, `ai.providers`, `ai.models.discover`, `ai.test`, `ai.ask`, `ai.askStream`, `ai.stream.cancel`, `ai.conversations.*`, `aiTraining.*`, `agent.run`, `agent.cancel`, `agent.action.execute`, `memory.*`                                                                                                                                                                    | 受 `AI_MODE` 策略约束；`ai.askStream` / `agent.run` 通过当前用户的 SSE 通道推流                   |
| **明确禁止（桌面专属）** | `knowledgeBuilder.*`, `obsidian.*`, `integration.*`, `app.update.*`, `folder.pick`, `shell.openPath`, `backup.*`, `migration.*`, `diagnostics.*`, `runtime.status`, `window.fullscreen.*`, `vault.choose/connect/reindex/switch/snapshots/rollback/normalizeRegions/clearWarnings`, `questions.update`, `questions.library.export`, `reports.exportMarkdown`, `reports.exportObsidian` | 服务端统一返回 `403 Forbidden`（不可达白名单）                                                    |

---

## 5. 题库复用与多用户数据隔离设计

### 5.1 题库发布管线（复用现有 `VaultService`）

- 新增构建命令：`npm run server:build-bank -- --vault <Vault目录路径> --out <输出目录>`
- 流程：
  1. 复用 `VaultService` 解析现有 Markdown Vault，写入只读 `catalog.sqlite`（仅保留 `vault_registry`, `questions`, `documents`, `app_meta`）。
  2. 收集所有题目和文档引用的白名单图片附件，生成标准化相对路径并复制到 `<输出目录>/assets/`，写入 `asset-manifest.json`（校验所有路径严格位于 Vault 根目录内，禁止路径穿越和符号链接逃逸）。
  3. 服务端启动时只读打开 `catalog.sqlite`，图片由 `GET /api/assets?sourceFilePath=...&assetPath=...` 经白名单映射直接流式返回，响应头带 `Cache-Control: public, max-age=86400, immutable`（若带内容哈希）或 `ETag`。
- 发布时的归一化（Phase 2 落地）：题库产物不携带构建机目录。文件路径改写为题库内正斜杠相对路径，题库路径改写为 `catalog://<发布 ID>`，题目与文档 ID 的前缀由「安装路径哈希」换成与路径无关的稳定发布 ID（学习记录按题目 ID 关联，换目录或换机器重建不会让旧记录失联）。发布 ID 可用 `--id` 指定，默认沿用上一次构建的 ID，首次由题库目录名派生。
- 附件产物按内容哈希命名（`assets/<xx>/<sha256>.<ext>`），内容相同的图片只存一份；重建时未变的附件不重复复制，不再被引用的旧附件会被清理。

### 5.2 多用户存储架构（共享只读题库 + 每用户独立 SQLite）

- **为什么选择该方案**：
  - 完整复用现有 `src/main/services/db/*` 的全部 SQL 与事务逻辑，无需重写 20+ 张表与复杂统计查询，开发速度提升 5~10 倍。
  - 天然强隔离：单用户数据库损坏或注销账号不影响他人；用户数据导出/删除只需操作单个文件。
  - 单台 2C4G 云服务器配合 WAL 模式与连接池 LRU 缓存（如最多保持 128 个活跃句柄）即可稳定支撑数千日活。
- **目录布局**：
  ```text
  server-data/
  ├── catalog/
  │   ├── catalog.sqlite         # 只读公共题库（可热替换升级）
  │   └── assets/                # 题库图片附件
  ├── auth.sqlite                # 账号、会话 Token、匿名 Guest 映射、恢复码、AI 限额计数
  └── users/
      └── <userId>.sqlite        # 单用户学习库（不含 questions/documents 副本，仅存用户表）
  ```
- **跨库查询方式**：
  - 方案优先：对 `DatabaseService` 支持可选的 `catalogDatabasePath`，打开用户库后执行 `ATTACH DATABASE '<catalog.sqlite>' AS catalog`（只读），或在 `DatabaseService` 内部区分 `catalogDb`（只读，所有进程共享单例）与 `userDb`（按用户实例）。
  - **推荐实现**：在 `DatabaseService` 中显式拆分 `catalogDb` 与 `userDb`（桌面端 `catalogDb === userDb`，服务端 `catalogDb` 为全局只读单例、`userDb` 为用户库）。这样**无需 `ATTACH` 跨库锁竞争**，且 `questionRepo` 读 `catalogDb`、`studyRepo/analyticsRepo` 读 `userDb` + `catalogDb` 边界清晰、易测试！
- **Phase 2 过渡实现（已被 Phase 3 取代）**：拆分落地前服务端以单个用户库运行，题库表随用户库带入，启动时按主键 upsert 同步。
- **Phase 3 落地**：`DatabaseService` 暴露 `catalogDb`（只读题库）与 `userDb`（用户学习库），桌面端两者是同一条连接。服务端全体用户共享一条只读的题库连接；每个用户库打开时执行 `ATTACH DATABASE 'file:<catalog.sqlite>?mode=ro' AS catalog`，用户库里只建用户表，不建题库表，所以未限定的 `questions` 解析到挂载的题库，全部跨表 JOIN 沿用桌面端的 SQL。只读挂载让改写题库的语句在 SQLite 层直接失败，`BEGIN IMMEDIATE` 不占题库写锁，避免了多用户间的跨库锁竞争。
- **跨库外键**：SQLite 不支持跨库外键。分库模式下 `wrong_questions`、`review_tasks`、`favorites`、`user_notes` 不声明指向 `questions` 的外键，由 repo 层补齐：收藏与笔记写入前校验题目存在；用户库记录对齐过的题库指纹，指纹变化时清掉已下架题目的这四类记录，作答历史保留，结果与桌面端重新索引时的级联删除一致。
- **连接池**：`src/server/users/user-store.ts` 按 LRU 保持最多 `TIZHOU_MAX_OPEN_USERS`（默认 128）个打开的学习库，正在处理请求的用户不会被换出；每个用户的工作区各建一份业务服务，AI 流式请求的取消与 Agent 状态天然按用户隔离。

### 5.3 账号与零门槛同步（吸收「答岸」已验证路径）

1. **免登录即刷（Guest）**：Web/App 首次打开无 Token 时调用 `POST /api/auth/guest` 静默签发 `guestId` + 签名 Token，用户立即可刷题。
2. **注册/登录自动合并**：
   - `POST /api/auth/register`（邮箱 + 密码，`node:crypto` `scrypt` 加盐哈希）
   - `POST /api/auth/login`
   - 若请求携带未合并的 Guest Token，在事务内将 Guest 库中的 `attempts`、`wrong_questions`、`review_tasks`、`favorites`、`user_notes`、`exam_sessions`、`constructed_drafts`、`constructed_attempts`、`learning_plans`、`study_snippets`、`learner_memories` 按主键/时间戳幂等合并进正式用户库。
3. **免注册恢复码换机**：
   - `POST /api/auth/recovery-code` 生成 12 位一次性/可轮换恢复码（哈希存储于 `auth.sqlite`），新设备输入恢复码即可绑定到同一份学习库。
4. **账号注销（App Store 审核硬性要求）**：
   - `DELETE /api/auth/account` 校验密码后删除账号记录、失效全部会话并物理删除 `users/<userId>.sqlite`。

**Phase 3 落地细节**：

- 接口（均要求 JSON 请求体，沿用 Host / Origin 校验与 CORS 规则）：

  | 方法与路径                            | 鉴权         | 说明                                                                                                 |
  | :------------------------------------ | :----------- | :--------------------------------------------------------------------------------------------------- |
  | `POST /api/auth/guest`                | 无           | 签发访客身份与令牌；按客户端地址限流（`TIZHOU_AUTH_RATE_LIMIT`，默认每分钟 10 个）                   |
  | `POST /api/auth/register`             | 可选访客令牌 | 邮箱加密码（8 到 200 位，`scrypt` 哈希）；带着访客令牌时把访客数据并入新账号                         |
  | `POST /api/auth/login`                | 可选访客令牌 | 同上；账号不存在与密码错误的响应完全一致                                                             |
  | `POST /api/auth/logout`               | 必须         | 撤销当前会话                                                                                         |
  | `GET /api/auth/me`                    | 必须         | 当前身份、会话到期时间、AI 策略视图、是否有未用的恢复码                                              |
  | `POST /api/auth/recovery-code/create` | 必须         | 生成 12 位恢复码（形如 `XXXX-XXXX-XXXX`），同时作废旧的；明文只返回一次，服务端只存哈希              |
  | `POST /api/auth/recovery-code/claim`  | 可选访客令牌 | 认领恢复码：单次有效、默认 30 天过期；带着访客令牌时把访客数据并入恢复码所属账号                     |
  | `DELETE /api/auth/account`            | 必须         | 注册用户须带密码；访客凭令牌即可。删除账号记录、全部会话与学习库文件（仍有请求在处理时等它结束再删） |

- 并入是幂等的：目标学习库在一个事务里并入数据并登记来源，同一个来源重复触发（注册中途失败后重试）不会重复计入；登记的同时访客令牌失效、访客学习库文件删除。
- 会话令牌是 32 字节随机串，服务端只存 SHA-256 哈希；注册用户会话默认 30 天、访客 365 天，使用中自动顺延。
- 闲置访客超过 `TIZHOU_GUEST_RETENTION_DAYS`（默认 30 天）不再访问时，匿名身份与学习数据一并清理；注册过或留有未用恢复码的访客不受影响。
- SSE 鉴权：`POST /api/events/ticket`（Bearer）签发 30 秒内有效、只能用一次、绑定「用户 + clientId」的票据，`GET /api/events?clientId=...&ticket=...` 建连。长期令牌不出现在任何地址里；`src/server/events.ts` 按「用户 + clientId」投递，设置变更只推给同一用户。

### 5.4 AI 能力策略（支持可切换配置）

通过服务端环境变量 `TIZHOU_AI_MODE` 控制：

- `byok`（默认最省钱）：用户在 Web/App 填写自己的 API Key，经 `AesGcmSecretCipher` 加密后存在自己的用户库中，由服务端代发请求避免浏览器 CORS 问题。
- `managed`：服务端统一配置平台模型 Key，按账号类型限制每日调用次数（如匿名 5 次/日、登录用户 30 次/日），前端隐藏 Key 配置项。
- `hybrid`：默认走平台限额额度，允许用户填写自己的 Key 解除限额。

**Phase 3 落地细节**：

- 平台模型与限额由环境变量配置（完整说明见 `.env.example`）：`TIZHOU_AI_PLATFORM_PROVIDER` / `PROTOCOL` / `BASE_URL` / `MODEL` / `API_KEY`，`TIZHOU_AI_GUEST_DAILY_LIMIT`（默认 5）、`TIZHOU_AI_USER_DAILY_LIMIT`（默认 30）。`managed` 与 `hybrid` 没有配置平台模型时拒绝启动。
- 只有调用成功才计入配额：`ai.ask`、`ai.askStream`、`agent.run`、`constructed.evaluate`、`ai.test` 按次计入；参数校验失败或模型报错不占次数；模型列表查询不计。超限时回 HTTP 429，信封带 `code: "quota-exceeded"`。
- `AiService` 经可选的 `AiAccessPolicy` 决定「用谁的配置、发哪个 Key」，桌面端不提供策略，行为不变。平台 Key 只存在于服务端进程，任何响应都不带明文。
- 网页端不能保存指向本机模型服务（Ollama、LM Studio）的配置：这类服务只允许回环地址，放到服务器上等于让用户指挥服务器访问自己的端口。平台自己可以用本机模型。

---

## 6. 多端 UI 与离线体验规范

### 6.1 响应式断点（与现有 `responsive.css` 对齐）

- `≥900px`（PC 浏览器 / iPad 横屏）：左侧固定导航栏 + 资料分析/申论双栏布局。
- `<900px`（手机 / iPad 竖屏）：
  - 隐藏左侧栏，启用底部固定 5 Tab 导航：**今日**（`/`）、**刷题**（`/practice`）、**错题**（`/review`）、**模考**（`/exam`）、**我的**（`/me`，聚合申论作答、知识/规律、AI 助教、学习报告、离线题包、账号与设置）。
  - 全部视口使用 `100dvh` 并适配 `env(safe-area-inset-top)` / `env(safe-area-inset-bottom)`。
  - 所有选项与核心按钮最小触控高度 `≥44px`；触屏设备（`@media (hover: none)`）自动隐藏键盘快捷键提示。
  - 刷题页支持：材料折叠抽屉、选项长按划掉排除、底部弹出答题卡抽屉。
  - 错题本支持：一键生成适合 A4 打印 / 导入 GoodNotes & Notability 的错题本视图（`window.print()` 或原生导出分享）。

**Phase 4 落地细节**：

- **壳形态按端能力门控，不只按宽度**。桌面端的界面缩放走 `webContents.setZoomFactor`，放大后 CSS 视口同样会低于 900px，所以移动壳只在网页端与 App 端出现。判定集中在 `src/renderer/src/services/shell-mode.ts`（`resolveShellMode`），结果写进 `<html data-shell="mobile|desktop">`，移动端样式一律挂在它上面（`styles/mobile.css`、`mobile-practice.css`、`mobile-exam.css`、`mobile-ai.css`）；桌面端窄视口沿用 `responsive.css` 原有的 64px 图标侧栏。
- **布局**：底部 Tab 栏是外壳网格里的常规行而不是浮层，内容不会被它遮挡；页面级贴底操作栏用 `position: sticky` 吸在滚动容器底部。安全区用 `env(safe-area-inset-*)` 让开；软键盘占用的高度由 `services/viewport.ts` 经 visualViewport 写进 `--tz-keyboard-inset`，应用壳高度随之收缩（Android 由 `interactive-widget=resizes-content` 处理）。
- **`/me` 页**由 `buildMeGroups(capabilities)` 按导航原有分组生成，不写死清单，移动端不会丢任何入口；页顶是身份卡（进 `/account`，注销入口原样保留）与离线题包（`/account?section=offline` 直达），深浅色切换在页尾。
- **触屏**：`QuestionOptionList` 长按约 450ms 划除选项，抑制随后的 click 与 Android 的 contextmenu 重复触发，桌面右键不变；`@media (hover: none)` 下隐藏全部快捷键角标；输入类控件 16px 起，避免 iOS 聚焦时自动放大页面。
- **长材料**：`MobileMaterialSheet` 是吸顶栏加展开浮层，同材料的「第 N 问」切换条并排；平板横屏与桌面端仍是左右分栏。题卡等侧栏内容用原生 `<dialog>` 的 `BottomSheet` 贴底弹出，焦点陷阱、Esc 与点外面关闭由浏览器提供。
- **AI 助教**：手机上回车保持换行，发送只靠显式按钮；桌面端仍是 Ctrl+Enter。
- **错题本**：A4 打印视图沿用 Phase 2 的 `renderQuestionLibraryPdfHtml`，移动端在错题本顶部给出整行入口；弹窗被拦截时回退为页内 `PrintPreviewOverlay`（iframe 预览加打印按钮）。
- **断网冷启动**：`bootstrap` 因网络失败时，网页端渲染离线启动屏（复用 `OfflinePacksSection`），不缓存工作台数据，不触碰多用户隔离；在线启动后断网显示全局提示条。
- **PWA（仅 `build:web`）**：`vite.pwa.ts` 在构建期注入 manifest、apple-touch-icon、`apple-mobile-web-app-*` 与一深一浅两条 `theme-color`（运行时由 `services/theme-color.ts` 跟随主题改写），并把网页端 CSP 的 `img-src` 放宽 `blob:`、新增 `frame-src 'self' blob:`（离线题包图片与打印预览走 blob: 地址）。Electron 的 HTML 与 CSP 不变，PWA 文件不进 Electron 包。`src/renderer/pwa-sw/sw.js` 是自写的 Service Worker：预缓存入口页与带哈希的 JS/CSS，导航 network-first（5 秒超时）回退缓存入口，静态资源 cache-first，`/api/*` 与非 GET 一律不接管；只在 `target === 'web'` 且安全上下文下注册。服务端给 `sw.js` 与 `build-info.json` 返回 `Cache-Control: no-cache`。
- **构建产物新鲜度**：`build:web` 把渲染层与共享层源码的内容哈希写进 `dist-web/build-info.json`，`npm run test:e2e:web` 开始前重算比对，产物比源码旧就直接失败。桌面 E2E 与 Web E2E 的配置互相隔离（`e2e/vitest.config.ts` 只扫 `e2e/*.test.ts`，Web 用例在 `e2e/web/`）。
- **离线图片**（Phase 4 修复的三处缺陷，队列与回传逻辑未动）：`OfflineStore` 创建时接入 `navigator.onLine`，此前恒为在线，断网图片从不走本地缓存；图片缓存键改为「题库内相对路径」，与服务端 `resolveVaultAssetPath` 同口径，文档里带 `../`、中文、空格、查询串的地址此前与题包清单里的地址对不上；打开离线练习前等图片从 IndexedDB 读回内存，远程取图失败时再回退本地缓存。

### 6.2 轻离线题包（Weak-Network & Offline）

- 服务端提供 `GET /api/offline-packs`（按模块拉取 N 题及关联图片清单）。
- 客户端用 IndexedDB（`src/renderer/src/services/offline-store.ts`）缓存题包与待同步作答队列（每条记录带 `clientMutationId` UUID）。
- 断网时仍可进入离线专项练习并本地判题；恢复联网后自动将队列幂等同步至服务端 `attempt.submit` / `wrongQuestion.setCause`。

**Phase 3 落地细节**：

- `GET /api/offline-packs?subject=xingce&category=...&count=50`（须登录）：按科目与模块随机抽题，题量上限 200，没做过的题优先，材料组（资料分析一拖五等）整组进出；返回题目与题目引用的图片清单（只含题库内已收录的附件），地址可直接取图。
- 幂等：`attempt.submit` 可带 `clientMutationId`，同一个键在用户库里只落一次作答，重复提交返回首次的结果；学习计划进度不会因重放重复计数。幂等记录保留 30 天后清理。离线练习不采集错因，所以待同步队列里目前只有作答。
- `offline-store.ts` 的队列按身份归属：每条记录带着创建时的身份，只回传给该身份或它并入的账号，换了账号后不会把别人的离线作答记到当前账号上。
- 回传时机：入队时在线则立即回传；断网入队的记录在联网事件、身份变化时回传。另有一套 5 秒起步、最长 1 分钟的退避重试，不依赖浏览器的联网事件（路由器连着但没有外网时 `navigator.onLine` 始终为真）。
- 界面：导航「系统 · 账号与云同步」（路由 `/account`）提供登录注册、恢复码、退出与注销、离线题包下载与离线练习；仅在 `capabilities.accountSync` 为真的端出现。

### 6.3 Capacitor 原生 App 集成

- 使用 `@capacitor/core` + `@capacitor/android` + `@capacitor/ios`，`webDir: 'dist-web'`。
- 核心原生桥接（`src/renderer/src/platform/capacitor-bridge.ts`）：
  - `@capacitor/preferences` 持久化 Auth Token（避免 WebView 清理 `localStorage` 掉登录）。
  - `@capacitor/status-bar` 跟随浅色/深色主题切换状态栏文字颜色。
  - `@capacitor/app` 拦截 Android 物理返回键（先关弹窗/抽屉 -> 返回上一页 -> 首页二次确认退出）。
  - `@capacitor/haptics` 答题点选轻震动（可在设置关闭）。
  - `@capacitor/filesystem` + `@capacitor/share` 导出并分享错题 PDF / 学习报告。
  - `@capacitor/network` 触发离线作答队列自动同步。

---

## 7. 五阶段交付总览

| 阶段        | 主题                                  | 核心产出                                                                                                  | 验收底线                                                            |
| :---------- | :------------------------------------ | :-------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------ |
| **Phase 1** | 跨端边界解耦                          | `PlatformCapabilities`、`WorkbenchTransport`（Electron + HTTP）、`SecretCipher`、核心业务与 Electron 剥离 | 桌面端 0 回归，`typecheck + test + build` 全绿                      |
| **Phase 2** | Node 服务端 + 现有题库构建 + Web 构建 | `src/server/`、`server:build-bank`、白名单 RPC/SSE/Assets、`vite.web.config.ts`                           | 用现有题库起服务，浏览器完整刷题/看图/流式 AI 跑通                  |
| **Phase 3** | 多用户隔离 + 账号同步 + 轻离线题包    | `catalogDb/userDb` 拆分、`auth.sqlite`、匿名+登录合并+恢复码+注销、AI 策略、离线题包                      | 自动化测试覆盖多用户隔离、合并幂等、离线补传                        |
| **Phase 4** | 移动端 & iPad 响应式 UI + PWA         | `<900px` 底部 5 Tab、5 个核心页移动端重构、A4 打印/导出、PWA Manifest + SW                                | Playwright 多视口（390/768/1180/1440）无溢出、全流程通过            |
| **Phase 5** | Capacitor 原生 App 端                 | Android/iOS 工程、原生桥接（状态栏/返回键/震动/安全存储/分享）、发版与审核清单                            | `build:web + cap sync` 通过，Android Debug 包构建与真机冒烟清单完备 |
