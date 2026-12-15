# 题舟多端改造：分阶段执行提示词

> 使用说明：按 **Phase 1 → Phase 5** 顺序，每次新开一个执行 AI 会话，直接复制对应阶段的提示词发给执行 AI。上一阶段验收通过并提交 Git Commit 后，再启动下一阶段。

---

## Phase 1 提示词：跨端边界解耦（不破坏现有桌面端）

```markdown
请你作为「题舟（tizhou）」仓库的高级全栈工程师，执行多端改造的 **Phase 1：跨端边界解耦**。

### 必读文档

先阅读 `docs/multiplatform-plan.md`（尤其是第 1、3、4 节）以及以下现有文件：

- `src/shared/contracts.ts`
- `src/preload/index.ts`
- `src/renderer/src/api.ts`
- `src/renderer/src/App.tsx`
- `src/renderer/src/services/ai-stream.ts`
- `src/renderer/src/services/agent-stream.ts`
- `src/renderer/src/services/shortcuts.ts`
- `src/renderer/src/components/MarkdownContent.tsx`
- `src/main/ipc/index.ts` 与 `src/main/ipc/types.ts`
- `src/main/services/ai.ts`（重点关注 `safeStorage` 的使用）

### 本阶段任务范围（仅做解耦，不起 HTTP Server，不改 UI 视觉）

1. **新增共享平台能力定义 `src/shared/platform.ts`**：
   - 定义 `PlatformTarget = 'desktop' | 'web' | 'capacitor'` 与 `PlatformCapabilities` 接口，以及 `getDefaultCapabilities(target)`。
2. **抽象前端传输层 `src/renderer/src/transport/`**：
   - `types.ts`：定义 `WorkbenchTransport` 接口（包含 `platform`、`capabilities`、`invoke`、`onSettingsUpdated`、`onAiStream`、`onAgentEvent`、`onFullscreenChanged`、`onUpdateStatus`、`resolveAssetUrl`）。
   - `electron-transport.ts`：封装现有 `window.workbench`，保持行为与桌面端完全一致。
   - `http-transport.ts`：实现基于 `fetch`（`POST /api/rpc`）、`EventSource`（`GET /api/events` 监听 `ai-stream` 与 `agent-event`）及 HTTP 图片地址拼接（`/api/assets?sourceFilePath=...&assetPath=...`）的传输层，预留 Token 读取与 `apiBaseUrl` 配置（支持环境变量 `VITE_API_BASE_URL`）。
   - `index.ts`：自动检测是否存在 `window.workbench` 来选择默认 Transport，并导出 `getTransport()` / `getCapabilities()`。
3. **消除 `src/renderer/src/` 中对 `window.workbench` 的直接引用**：
   - 改造 `api.ts`、`ai-stream.ts`、`agent-stream.ts`、`shortcuts.ts`、`App.tsx`、`MarkdownContent.tsx` 统一通过 `transport` 与 `capabilities` 访问。
   - `MarkdownContent.tsx` 中：当 `capabilities.assetUrlMode === 'http-url'` 时直接通过 `transport.resolveAssetUrl(...)` 生成 URL 渲染 `<img />`，不调用 `vault.asset` RPC；桌面端维持原有 `vault.asset` 行为与缓存不变。
   - `App.tsx` 中：根据 `capabilities` 条件渲染桌面专属导航项（如知识库工坊、学习环境）、检查更新按钮/横幅与全屏控制，桌面端行为保持 100% 不变。
4. **剥离 `src/main/services/ai.ts` 对 `electron.safeStorage` 的强耦合**：
   - 新增 `src/main/services/secret-cipher.ts`，定义 `SecretCipher` 接口并提供：
     - `AesGcmSecretCipher`（纯 Node `node:crypto` 实现，供后续服务端使用）
   - 在 `src/main/index.ts`（或独立桌面适配文件）实现 `ElectronSafeStorageCipher` 并注入 `AiService`，使 `src/main/services/ai.ts` **不再直接 `import` `electron`**。
5. **整理 `src/main/ipc/` 中纯业务路由与桌面宿主路由边界**：
   - 抽取一份 `src/shared/rpc-policy.ts`（定义 Web/App 允许调用的 RPC 白名单 `WEB_ALLOWED_RPC_METHODS` 与只读/禁止列表，供后续服务端与测试校验）。
   - 确保 `src/main/ipc/exam-handlers.ts` 和纯业务服务不依赖 `electron`。

### 严格禁止

- 不要修改现有数据库 schema（`migrations.ts`）。
- 不要引入新的第三方运行时依赖。
- 不要改变 Electron 桌面端任何现有交互和外观。

### 验收标准与验证命令

1. 新增单元测试覆盖：`PlatformCapabilities`、`ElectronTransport`、`HttpTransport`（mock `fetch`/`EventSource`）、`AesGcmSecretCipher` 加解密与错误密钥处理、`WEB_ALLOWED_RPC_METHODS` 严禁包含桌面高危接口。
2. 全局检索确认 `src/renderer/src/` 仅在 `transport/electron-transport.ts` 和 `transport/index.ts` 中出现 `window.workbench`。
3. 确认 `src/main/services/ai.ts` 不再导入 `electron`。
4. 全部运行通过：
   - `npm run typecheck`
   - `npm test`
   - `npm run build`

完成后请输出：修改文件清单、新增测试结果、以及与下一阶段（Phase 2）的接口衔接说明。
```

---

## Phase 2 提示词：Node 服务端 + 现有题库发布管线 + 网页端独立构建跑通

```markdown
请你作为「题舟（tizhou）」仓库的高级全栈工程师，执行多端改造的 **Phase 2：Node 服务端 + 现有题库发布管线 + 网页端（Web）跑通**。

### 必读文档

先阅读 `docs/multiplatform-plan.md`（尤其是第 2、4、5.1 节），并检查 Phase 1 已落地的 `src/shared/platform.ts`、`src/shared/rpc-policy.ts`、`src/renderer/src/transport/` 和 `src/main/services/secret-cipher.ts`。

### 本阶段任务范围

1. **现有题库发布构建脚本（复用 `VaultService`）**：
   - 新增 `src/server/build-bank.ts`（以及 `package.json` 脚本 `server:build-bank`）。
   - 输入现有 Markdown Vault 路径 `--vault <dir>` 和输出目录 `--out <dir>`：
     - 复用 `VaultService` 完成全量解析，生成只读 `catalog.sqlite`（包含 `vault_registry`、`questions`、`documents`、`app_meta`）。
     - 扫描题干/选项/解析/文档中引用的所有白名单图片附件，严格校验路径位于 Vault 目录内（拒绝 `..` 与符号链接逃逸），复制到 `<out>/assets/` 并生成 `asset-manifest.json`。
     - 输出汇总报告（题目数、文档数、附件数、跳过/告警数）。
2. **搭建轻量 Node 服务端 `src/server/`**：
   - 依赖选型：使用轻量 `hono` + `@hono/node-server`（或纯 Node `node:http`，保持依赖极简）。
   - 核心路由（严格对齐 Phase 1 `src/renderer/src/transport/http-transport.ts` 导出的协议常量与信封格式）：
     - `GET /api/health`：返回服务状态与题库统计（题目数/文档数）。
     - `POST /api/rpc`：
       - 请求体 `{ method, params }`；读取请求头 `X-Tizhou-Client-Id`；响应信封统一为 `{ ok: true, result }` 或 `{ ok: false, error }`（CORS 预检放行 `X-Tizhou-Client-Id` 与 `Authorization`）。
       - 严格使用 `isWebRpcAllowed(method)`（来自 `src/shared/rpc-policy.ts`）校验，不在白名单一律返回 HTTP `403` 与 `{ ok: false, error }`（注意：纯业务工厂中仍含 `vault.connect` 等受限方法，必须先过白名单再分发）。
       - 复用现有 `DatabaseService`、`StudyService`、`AiService`（`new AiService(database, AesGcmSecretCipher.fromEnv())`）、`AgentRuntime` 及 5 个纯业务工厂（`settings` / `vault` / `study` / `exam` / `insights-ai`），按请求构造轻量 `BusinessContext`，将 `pushEvent` 精确路由回发起请求的 `clientId`（或按 `requestId -> clientId` 映射），严禁全局广播。
       - Web 端 `bootstrap` 返回只读题库信息 + 当前用户工作台数据 + 服务端运行时标记。
     - `GET /api/events?clientId=...`：SSE 长连接，推送具名事件 `ai-stream`、`agent-event`、`settings-updated`（`data` 为 JSON，覆盖 `ai.askStream`、`agent.run` 与带 `requestId` 的 `constructed.evaluate`），带心跳保活与断线清理。
     - `GET /api/assets?sourceFilePath=...&assetPath=...`：查询 `asset-manifest.json` 定位 `<out>/assets/` 内的只读文件，拒绝任意路径穿越，返回正确 `Content-Type` 与 `Cache-Control`。
   - 开发与生产模式均支持静态托管 `dist-web/`（生产单端口部署，SPA fallback 到 `index.html`）。
3. **网页端独立构建配置 `vite.web.config.ts`**：
   - 复用 `src/renderer` 源码与 `@renderer` / `@shared` 别名（与 `electron.vite.config.ts` 一致），输出到 `dist-web/`。
   - 配置开发代理 `/api` 指向本地 `src/server` 端口。
   - 在 `package.json` 增加脚本：`dev:server`、`dev:web`、`build:web`、`build:server`、`start:server`。
4. **Web 端非桌面行为兜底与页面内桌面按钮裁剪**：
   - 按 `capabilities` 隐藏页面内部的桌面专属操作（例如设置页的本地备份/迁移/Vault 切换与快照、模型设置页的 VLM 知识工坊配置、报告页的 Obsidian 导出等）。
   - 导出 Markdown / 导出错题等调用桌面 `dialog` 的按钮：当 `!capabilities.localFileDialog` 时改为浏览器 Blob 下载或新窗口打印视图，不报错崩溃。
   - 核对 `tsconfig.node.json` / 新增 `tsconfig.server.json`，确保全仓库类型检查无遗漏。

### 严格禁止

- 不要在本阶段实现多用户账号与数据库分库（留给 Phase 3；本阶段服务端先用单数据目录验证全链路）。
- 不要破坏现有 Electron 桌面端构建和已有 E2E / 单元测试。
- 不要在 `/api/assets` 中允许基于用户输入直接 `path.join` 读取任意磁盘文件，必须经过白名单映射与边界校验。

### 验收标准与验证命令

1. 新增服务端集成测试（使用临时目录和 fixture/测试题库）：
   - 验证 `build-bank` 能正确生成 `catalog.sqlite` + `assets/` + `asset-manifest.json`。
   - 验证 `/api/health`、`/api/rpc`（白名单放行 + 非白名单返回 403）、`/api/assets`（正常取图 + 路径穿越攻击返回 400/403）、`/api/events` SSE 连通性。
2. 全部运行通过：
   - `npm run typecheck`
   - `npm test`
   - `npm run build`
   - `npm run build:web`

完成后请输出：如何用本地现有题库一键执行 `server:build-bank` 并启动 `dev:server` + `dev:web` 在浏览器里体验的完整命令说明。
```

---

## Phase 3 提示词：多用户隔离、零门槛账号云同步与轻离线题包

```markdown
请你作为「题舟（tizhou）」仓库的高级全栈工程师，执行多端改造的 **Phase 3：多用户隔离 + 零门槛账号云同步 + 轻离线题包**。

### 必读文档与衔接基线

先阅读 `docs/multiplatform-plan.md` 第 5 节（5.2、5.3、5.4）与第 6.2 节，并检查 Phase 2 已落地的服务端实现（继续保持**纯 `node:http`、零新增第三方运行时依赖**）：

- `src/server/http-server.ts`、`src/server/rpc.ts`、`src/server/events.ts`、`src/server/config.ts`、`src/server/secret-key.ts`、`src/server/bank/catalog.ts`
- `src/shared/server-protocol.ts`、`src/shared/platform.ts`
- `src/main/services/database.ts`、`src/main/services/db/*.ts`

### 本阶段任务范围

1. **拆分 `DatabaseService` 的只读题库连接与用户数据库连接（替代 Phase 2 的单库整表同步）**：
   - 在 `src/main/services/database.ts` 及其 `db/*` repo 中支持双库模式：`catalogDb`（只读题库：`vault_registry`, `questions`, `documents`）与 `userDb`（用户学习表：`attempts`, `wrong_questions`, `review_tasks`, `favorites`, `user_notes`, `learning_sessions`, `exam_sessions`, `constructed_drafts`, `constructed_attempts`, `learning_plans`, `plan_completions`, `ai_config`, `ai_training_attempts`, `ai_conversations`, `study_snippets`, `learner_memories`, `settings`）。
   - **关键约束**：Electron 桌面端默认 `catalogDb === userDb`（单库模式，零破坏）；服务端模式共享 `server-data/catalog/catalog.sqlite`（只读），不再往每个用户库里复制 4.6 万题，按用户打开独立的 `users/<userId>.sqlite`（带 LRU 连接池管理与 WAL 模式，避免大量文件句柄泄露）。
   - 仔细排查所有跨表 JOIN（例如 `wrong_questions` JOIN `questions`、`attempts` JOIN `questions`）与外键约束：若 `catalogDb !== userDb`，可在打开 `userDb` 时以只读方式 `ATTACH DATABASE '<catalog.sqlite>' AS catalog`（注意跨库外键限制与临时视图/表映射），或在 repo 层做安全查询，确保**全部现有统计、刷题、错题、模考、报告、诊断功能在分库模式下 100% 正常工作**。
2. **多用户鉴权与零门槛同步（`src/server/auth/`）**：
   - 维护 `auth.sqlite`：`users`（邮箱唯一、`node:crypto` `scrypt` 密码哈希）、`sessions`（签名/随机 Token + 过期时间）、`guests`、`recovery_codes`（哈希存储）、`ai_usage_daily`（每日 AI 配额统计）。
   - 实现 REST 路由（沿用 `src/server/http-server.ts` 的 Host/Origin 校验与 CORS 规则）：
     - `POST /api/auth/guest`：签发匿名 Guest 身份与 Token（免注册直接刷题）。
     - `POST /api/auth/register` & `POST /api/auth/login`：注册/登录；若携带未合并的 Guest Token，在事务内将 Guest 库学习数据幂等合并到正式用户库。
     - `POST /api/auth/logout` & `GET /api/auth/me`
     - `POST /api/auth/recovery-code/create` & `POST /api/auth/recovery-code/claim`：免注册跨设备恢复码迁移。
     - `DELETE /api/auth/account`：校验密码后彻底注销账号并删除对应用户库文件（满足 App Store 审核要求）。
   - 所有 `/api/rpc`、`/api/events`、`/api/offline-packs` 请求必须经鉴权中间件解析出 `userId`，仅操作该用户的 `userDb` 与该用户的 SSE 队列（`src/server/events.ts` 按 `userId + clientId` 双重绑定，防止跨用户抢占或窃听 `clientId`）。
   - **SSE 跨端鉴权兼容（重要）**：浏览器原生 `EventSource` 无法发送 `Authorization: Bearer` 头，且 iOS WKWebView（后续 Phase 5 Capacitor）常拦截跨源 Cookie。请采用「短时一次性 SSE Ticket（`POST /api/events/ticket` 走 Bearer 鉴权签发 30 秒单次票据 -> `GET /api/events?clientId=...&ticket=...`）」或将 `HttpTransport` 的 SSE 改为带 `Authorization` 头的 `fetch` 流式读取，切勿把长期 Token 放在 URL 查询串中。
   - **安全启动检查**：当监听非回环地址（如 `0.0.0.0`）且未显式设置 `TIZHOU_SECRET_KEY` 时输出强告警（或提供严格模式拒绝使用本机自动生成的 `secret.key`）。
3. **服务端 AI 模式策略（`TIZHOU_AI_MODE=byok | managed | hybrid`）**：
   - `byok`：用户自带 Key，经 `AesGcmSecretCipher` 加密存各自 `userDb`。
   - `managed`：统一使用环境变量配置的平台模型 Key，按日限额（Guest 与正式用户可独立配额），前端隐藏敏感 Key 配置。
   - `hybrid`：优先用户自带 Key，否则回落平台限额。
4. **轻离线题包（服务端 + 前端 IndexedDB）**：
   - 服务端提供 `GET /api/offline-packs`（按科目/模块拉取定量题目 JSON 及图片资源清单）与支持 `clientMutationId` 幂等去重的提交逻辑。
   - 前端新增 `src/renderer/src/services/offline-store.ts`（IndexedDB 封装）：缓存离线题包、断网时记录待同步队列、联网自动回传并去重。
5. **前端最小账号同步 UI**：
   - 当 `capabilities.accountSync === true` 时：首次进入自动初始化 Guest 会话；在设置/个人入口提供简洁的「账号与云同步」面板（登录/注册、当前匿名状态提示、生成/输入恢复码、退出登录、注销账号、离线题包管理）。

### 严格禁止

- 严禁出现任何跨用户数据串读、串写或 SSE 事件广播泄露。
- 严禁把平台 API Key 或用户解密后的 Key 返回给前端。
- 严禁破坏桌面端单库模式（`npm test` 现有全部数据库测试必须原样通过）。

### 验收标准与验证命令

1. 新增完备自动化测试：
   - 分库模式（`catalogDb` 只读 + `userDb` 独立）下跑通核心题库查询、作答、错题、SM-2 复习、模考、学习报告、能力诊断。
   - 多用户隔离测试：用户 A 与用户 B 的作答、错题、笔记、AI 配置、SSE 事件完全隔离。
   - 账号流程测试：Guest 刷题 -> 注册合并（无重复记录） -> 恢复码换机 -> 注销账号后文件清理与 Token 失效。
   - 离线同步幂等测试：相同 `clientMutationId` 重复提交不产生重复记录。
2. 全部运行通过：`npm run typecheck`、`npm test`、`npm run build`、`npm run build:web`。

完成后请输出：新增 API 清单、服务端环境变量说明（`.env.example`）、以及安全与隔离测试验证结果。
```

---

## Phase 4 提示词：移动端 / iPad 响应式 UI 重构与 PWA 完整适配

```markdown
请你作为「题舟（tizhou）」仓库的高级前端工程师与 UI 交互专家，执行多端改造的 **Phase 4：移动端 & iPad 响应式适配与 PWA 就绪**。

### 必读文档

先阅读 `docs/multiplatform-plan.md` 第 6.1 节，并检查：

- Phase 3 衔接基线：账号与云同步页已经存在，路由 `/account`（`src/renderer/src/pages/account/`，含登录注册、恢复码、退出与注销、离线题包与离线练习），只在 `capabilities.accountSync` 为真的端出现。本阶段把它作为「我的」页里的一个入口聚合进去，不要重写；账号注销入口必须保留（App Store 审核 5.1.1(v)）。
- `src/renderer/src/services/offline-store.ts` 已实现题包缓存、待同步队列与自动回传，本阶段只做界面适配（触控尺寸、底部操作栏、断网提示），不要改动队列与回传逻辑。

- `src/renderer/index.html`
- `src/renderer/src/App.tsx`
- `src/renderer/src/styles/layout.css`、`responsive.css`、`practice-exam.css`、`dashboard.css`、`shenlun.css`
- 核心页面：`DashboardPage.tsx`、`PracticePage.tsx`、`Trainer.tsx`、`ReviewPage.tsx`、`ExamHomePage.tsx`、`ExamRunPage.tsx`、`ShenlunSolutionPage.tsx`、`AiAssistantPage.tsx`

### 本阶段任务范围

1. **双形态应用壳（Responsive AppShell）**：
   - `≥900px`（电脑浏览器 / iPad 横屏）：维持桌面/平板左侧导航栏与双栏体验。
   - `<900px`（手机 / iPad 竖屏）：
     - 左侧边栏切换为底部固定 5 Tab 栏：**今日**（`/`）、**刷题**（`/practice`）、**错题**（`/review`）、**模考**（`/exam`）、**我的**（新增 `/me` 聚合页，收纳：账号同步、申论作答、行测/申论知识与方法、规律中心、AI 助教、学习报告、能力诊断、离线题包、应用设置、深浅色切换）。
     - 视口使用 `100dvh`，全面兼容 `env(safe-area-inset-top)` 与 `env(safe-area-inset-bottom)`，防止 iOS Safari 底部地址栏遮挡。
     - 在触屏设备（`@media (hover: none)`）隐藏仅桌面可用的快捷键角标（如 `Ctrl+K`、`Alt+Z`、`?`）。
2. **五大高频学习页面移动端深度适配**：
   - **今日工作台 (`DashboardPage`)**：窄屏转为单列卡片，顶部突出「一键继续刷题 / 今日待复习错题」主按钮。
   - **专项刷题 (`PracticePage` / `Trainer`)**：
     - 选项按钮最小触控高度 `≥44px`，增大点击热区；支持长按选项划掉排除（保持桌面端原有交互不变）。
     - 资料分析等带长材料的题目：窄屏改为可展开/收起的顶部材料抽屉，避免题干与选项滚太远；平板横屏保留左右双栏。
     - `TrainerSidebar` / `QuestionNavigatorGrid` 在 `<900px` 收纳为底部弹出题卡抽屉，底部固定操作栏（「上一题 / 题卡 / 下一题或交卷」）。
   - **错题复习 (`ReviewPage`)**：单手操作友好的底部 SM-2 评分栏；新增「导出 A4 打印错题本」按钮（Web 端生成干净的 `@media print` A4 排版，方便用户存 PDF 导入 GoodNotes / Notability）。
   - **模拟考试 (`ExamHomePage` / `ExamRunPage`)**：紧凑顶部倒计时条 + 底部题卡抽屉，防止窄屏溢出。
   - **AI 助教 (`AiAssistantPage`)**：窄屏侧栏会话列表改为抽屉弹出，底部输入框妥善处理移动端软键盘弹起。
3. **PWA 完整配置**：
   - 在 `src/renderer/public/`（或 `vite.web.config.ts`）补齐 `manifest.webmanifest`、PWA 多尺寸图标（192/512/maskable）、`apple-touch-icon`、`<meta name="apple-mobile-web-app-capable" content="yes">`、动态同步浅色/深色 `theme-color`。
   - 接入轻量 Service Worker（如 `vite-plugin-pwa` 或干净的自定义 SW），缓存静态壳资源，确保 `/api/*` 不被错误缓存且离线访问首页可正常打开离线题包。

### 严格禁止

- 不要破坏 Electron 桌面端在 `1440x920` 和 `1060x700` 下的现有布局与 E2E 测试。
- 不要改变现有品牌视觉基调（深浅色主题 Token 与 Phosphor 图标家族保持一致）。

### 验收标准与验证命令

1. 新增 Playwright Web 多视口冒烟测试（覆盖 `390x844` iPhone、`768x1024` iPad 竖屏、`1180x820` iPad 横屏、`1440x900` 桌面浏览器）：
   - 断言页面无横向滚动溢出（`scrollWidth <= clientWidth`）。
   - 断言 `<900px` 显示底部 Tab 栏且不显示桌面侧栏；`≥900px` 显示侧栏。
   - 走通「进入工作台 -> 专项刷题作答 -> 查看解析 -> 错题复习 -> 我的页面」完整流程。
2. 全部运行通过：`npm run typecheck`、`npm test`、`npm run build`、`npm run build:web`。

完成后请输出：移动端改动页面清单、视口验收结果，以及已知的 iOS/Android 浏览器细节注意事项。
```

---

## Phase 5 提示词：Capacitor 原生 App 端封装与双端原生能力接入

```markdown
请你作为「题舟（tizhou）」仓库的跨端移动工程师，执行多端改造的 **Phase 5：Capacitor 原生 App 端封装（Android + iOS）**。

### 必读文档

先阅读 `docs/multiplatform-plan.md` 第 6.3 节与第 7 节，并检查 Phase 1~4 已完成的 `vite.web.config.ts`、`vite.pwa.ts`、`src/shared/platform.ts`、`src/renderer/src/transport/http-transport.ts`、`src/renderer/src/services/offline-store.ts`、`src/renderer/src/services/shell-mode.ts`。

- Phase 3 衔接基线（令牌存储）：登录令牌与会话身份目前存在 localStorage（`tizhou.authToken`、`tizhou.authIdentity`）。`createHttpTransport` 的 `getToken` / `setToken` / `getIdentity` / `setIdentity` 选项就是为换成 Capacitor Preferences 预留的注入点，不要再造第二套存储。
- Phase 3 衔接基线（SSE）：流式事件用一次性票据流程（`POST /api/events/ticket` 换票据，再 `GET /api/events?clientId=...&ticket=...`），`EventSource` 在 Capacitor WebView 里同样可用；WebView 与服务端跨源时必须把 WebView 的来源列进 `TIZHOU_WEB_ORIGIN`，SSE 响应会带上 CORS 头。长期令牌不能放进地址栏。
- Phase 3 衔接基线（离线）：`OfflineStore.start(transport, target)` 的第二个参数可以是任意 `EventTarget`，联网监听基于它上面的 `online` / `offline` 事件，可由 `@capacitor/network` 在该对象上派发；回传另有退避重试，不依赖这两个事件。联网状态通过 `isOnline` 注入（网页端是 `navigator.onLine`），断网时题目图片走 IndexedDB 里的本地缓存；换网络监听方案时要保证它仍然有效。
- Phase 4 衔接基线（壳形态）：移动端布局由 `<html data-shell="mobile|desktop">` 驱动，判定在 `services/shell-mode.ts` 的 `resolveShellMode`（非桌面端且视口 <900px）。Capacitor 端 `target === 'capacitor'`，会自动走移动壳与底部 5 Tab，不需要另写一套布局；样式只在 `styles/mobile*.css` 里，以 `:root[data-shell='mobile']` 开头。手机上 AI 助教的回车保持换行、发送只靠显式按钮，这是明确的产品决定，不要改成回车发送。
- Phase 4 衔接基线（软键盘与安全区）：键盘占用的高度经 `services/viewport.ts` 由 visualViewport 写进 `--tz-keyboard-inset`，应用壳高度随之收缩；如果改用 `@capacitor/keyboard` 调整 WebView 高度，这个值会自然变成 0，两套机制不冲突。安全区靠 `env(safe-area-inset-*)`，状态栏样式是 `black-translucent`，WebView 必须铺到状态栏下方。
- Phase 4 衔接基线（Service Worker）：`services/pwa.ts` 只在 `target === 'web'` 时注册 SW，Capacitor 壳里没有 SW，离线能力完全由 IndexedDB 的离线题包承担。断网冷启动的兜底屏在 `pages/me/OfflineBootScreen.tsx`，Capacitor 下断网同样会走到它。
- Phase 4 衔接基线（跨源 CSP 与服务端 Host 白名单，**务必处理**）：
  1. `vite.pwa.ts` 当前的 `CSP_FOR_WEB` 中 `connect-src` 只含 `'self' http://localhost:* http://127.0.0.1:*`、`img-src` 只含 `'self' data: blob:`。在 Capacitor App 指向外部后端（`VITE_API_BASE_URL` 为生产域名或局域网 IP）或分域名部署时，必须把 `VITE_API_BASE_URL` 的 origin 自动加入 `connect-src` 与 `img-src`（否则 App 内所有 API 请求、SSE 和题图都会被 CSP 拦掉）。
  2. `src/server/http-server.ts` 的 `isRequestAllowed` 要求请求头 `Host` 必须在回环地址或 `TIZHOU_WEB_ORIGIN` 列表中。当 Capacitor WebView（Origin 为 `capacitor://localhost` / `https://localhost`）访问独立域名后端（如 `Host: api.tizhou.com`）或局域网 IP（如 `192.168.x.x:8787`）时，仅把 WebView Origin 配进 `TIZHOU_WEB_ORIGIN` 仍会被 `Host` 校验挡成 403——请补充显式配置（如 `TIZHOU_PUBLIC_HOSTS` 或服务端自身公开主机白名单）并与 CORS 规则联动测试。
- Phase 4 衔接基线（导出）：网页端打印走 `services/web-export.ts` 的 `openPrintView`（新窗口），弹窗被拦截时回退为页内 `components/PrintPreviewOverlay.tsx`；Capacitor 下应改为 `Filesystem.writeFile` 加 `Share.share`，入口是 `pages/practice/QuestionLibraryView.tsx` 的 `exportLibrary` 与 `libraryExportChannel` 的能力位判断。
- Phase 4 衔接基线（测试）：`npm run test:e2e:web` 用无头 Chromium 跑多视口冒烟（`e2e/web/`），依赖 `dist-web` 并校验产物新鲜度；桌面 E2E（`npm run test:e2e`）与它互相隔离。新增 Capacitor 桥接后要保证这两套仍然通过。

### 本阶段任务范围

1. **接入 Capacitor 工程**：
   - 安装 `@capacitor/core`、`@capacitor/cli`、`@capacitor/android`、`@capacitor/ios` 及核心官方插件：`@capacitor/app`、`@capacitor/status-bar`、`@capacitor/haptics`、`@capacitor/network`、`@capacitor/preferences`、`@capacitor/keyboard`、`@capacitor/share`、`@capacitor/filesystem`。
   - 新建 `capacitor.config.ts`：`appId: 'com.tizhou.app'`、`appName: '题舟'`、`webDir: 'dist-web'`，配置合理的 Android/iOS WebView scheme 与状态栏参数。
   - 在 `package.json` 增加脚本：`cap:sync`、`cap:android`、`cap:ios`、`build:app`。
   - 核对 `src/server/` 的 CORS 白名单，放行 `capacitor://localhost`、`https://localhost`、`http://localhost`（生产通过环境变量可配置允许来源）。
2. **原生平台桥接层（`src/renderer/src/platform/capacitor-bridge.ts`）**：
   - 准确识别 Capacitor 运行环境，使 `getCapabilities()` 返回 `target: 'capacitor'`。
   - **持久化凭据**：在 Capacitor 环境下通过 `@capacitor/preferences` 读写 Auth Token 与 Guest Token（替代易被清理的 `localStorage`），并在应用启动时安全水合到 `HttpTransport`。
   - **状态栏主题同步**：跟随浅色/深色模式自动调用 `StatusBar.setStyle` 与背景色设置。
   - **Android 硬件返回键**：监听 `App.addListener('backButton')`——优先关闭当前打开的 Dialog/Drawer -> 否则路由回退 -> 在底部根 Tab 时弹出 Toast“再按一次退出应用”，2 秒内再按退出。
   - **答题触觉反馈**：选项点击/交卷时调用轻震动（`Haptics.impact`），受应用设置中的开关控制（默认开启，可关闭）。
   - **原生导出与分享**：错题本/学习报告在 Capacitor 下通过 `Filesystem.writeFile` + `Share.share` 调起系统分享面板（可直接发给微信/GoodNotes/文件 App）。
   - **原生网络监听**：通过 `Network.addListener('networkStatusChange')` 联动 `offline-store.ts`，网络恢复时自动同步离线作答队列。
3. **发版与上架就绪文档（`docs/mobile-release-guide.md`）**：
   - 编写完整的 Android（keystore 签名、APK/AAB 构建、GitHub Releases 发布）与 iOS（Xcode 签名、TestFlight、App Store 审核清单：隐私政策 URL、账号注销入口核对、测试账号说明）操作指南。
   - 在应用「我的 -> 关于与隐私」页补齐隐私政策入口与版本号展示。

### 严格禁止

- 不要把密钥、keystore 文件、生产 `.env` 或签名证书提交进仓库（必须加入 `.gitignore`）。
- 不要影响桌面端 Electron 与纯 Web 端在无 Capacitor 环境下的正常构建与运行（所有 Capacitor 插件调用必须做环境守卫或安全封装）。

### 验收标准与验证命令

1. 新增单元测试覆盖 `capacitor-bridge.ts`（mock Capacitor 插件验证：Token 存储切换、返回键优先级、主题同步、无原生环境优雅降级）。
2. 全部运行通过：
   - `npm run typecheck`
   - `npm test`
   - `npm run build`
   - `npm run build:web`
   - `npx cap sync`（若当前环境允许初始化 `android/` 与 `ios/` 原生工程；若本地无 Android SDK / Xcode，请明确说明环境现状并确保同步与配置无报错）。

完成后请输出：App 构建验证结果、真机联调 API 地址配置方式、以及 Android APK 首次打包步骤。
```
