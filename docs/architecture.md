# 架构决策

## 技术栈

- Electron 主进程：文件系统、SQLite、凭据、模型网络请求和 Obsidian 集成。
- React 19 渲染进程：路由、学习交互和可视化。
- Fluent UI React：密集桌面产品界面和无障碍基础。
- Phosphor Icons：全项目唯一图标家族，统一 weight 为 regular。
- 共享 TypeScript 契约：IPC 输入输出；主进程对数值、路径、URL 和 Vault 字段做运行时校验。
- `node:sqlite`：主进程同步 SQLite，事务边界清晰，无额外原生扩展。
- Microsoft MarkItDown：运行在应用管理的独立 Python 环境中，只承担本地文件到原始 Markdown 的转换。

## 进程边界

渲染进程不启用 Node 集成，并保持 Chromium 沙箱。渲染层业务代码只通过 `WorkbenchTransport` 访问后端，不直接引用桌面桥接；桌面端由 `ElectronTransport` 封装 CJS preload 暴露的类型化 `window.workbench` API。主进程对路径、URL、模型输入和备份文件再次校验。

## 跨端边界

多端改造分阶段推进，总体方案见 `multiplatform-plan.md`。已确立的边界：

- 平台能力：`src/shared/platform.ts` 定义各端能力标记。渲染层按能力显隐桌面专属功能并决定取图方式，不直接判断运行环境。
- RPC 访问策略：`src/shared/rpc-policy.ts` 把每个方法归类为可访问、只读或仅桌面端。新增方法未归类时类型检查失败，默认不暴露到网络端。
- 主进程分层：业务服务不依赖 Electron，凭据加解密经 `SecretCipher` 注入。IPC 分为纯业务路由与桌面宿主路由，前者只依赖与宿主无关的 `BusinessContext`，可供服务端复用。
- 守卫测试：`tests/platform-boundaries.test.ts` 与 `tests/ipc-boundary.test.ts` 扫描源码，清单外的文件引入 Electron 或 `window.workbench` 时测试失败。

### Node 服务端与题库发布（多端改造 Phase 2 与 Phase 3）

- 服务端形态：`src/server/` 基于 Node 内置 `node:http`，不新增依赖。开发与生产共用 `vite.server.config.ts` 打包，产物在 `dist-server/`，可单端口托管 `dist-web/`。
- 导入边界：服务端只允许导入一份明确列出的纯业务模块清单（五个纯业务 IPC 工厂、数据库与题库服务、加解密器）。守卫测试逐文件比对，桌面宿主模块（对话框、本机文件、Python、Obsidian、更新器）一旦出现在服务端导入里立即失败。
- RPC 分发：`POST /api/rpc` 先过 `isWebRpcAllowed` 再查处理器表。处理器表的键集合与 Web 白名单严格相等，桌面专属方法连处理器都不存在。每个请求构造一份轻量 `BusinessContext`，流式事件经 `pushEvent` 只投递给发起请求的「用户 + clientId」。
- 响应信封：成功 `{ ok: true, result }`，失败 `{ ok: false, error, code? }`。业务处理器抛出的提示属于预期内失败，回 HTTP 200 加失败信封，浏览器控制台不会留下资源加载错误；协议层问题才用状态码：未登录 401、越权方法 403、请求体不合法 400、超限 413、内容类型不符 415、超过 AI 配额或限流 429。
- 来源校验：请求的 `Host` 必须是本机回环主机名或显式白名单里的主机，用于挡住 DNS 重绑定；浏览器带 `Origin` 的请求必须与 `Host` 同源或在跨域白名单里，用于挡住跨站请求伪造。全部接口（含账号接口）强制 `application/json` 内容类型，使跨站的简单请求必然触发预检。
- 题库发布：`npm run server:build-bank` 复用 `VaultService` 全量解析现有 Markdown 题库，只保留 `vault_registry`、`questions`、`documents`、`app_meta` 四张表，其余用户表与凭据表全部裁掉。产物不包含构建机目录：文件路径改写为题库内相对路径，题库路径改写为 `catalog://`，题目与文档 ID 的前缀换成与路径无关的稳定发布 ID（学习记录按题目 ID 关联，换目录重建不会失联）。
- 附件：只收录题干、选项、解析与文档正文实际引用的图片。路径必须落在题库真实目录内（词法拒绝 `..` 越界，再解析符号链接比对真实目录），类型限定 png、jpg、jpeg、gif、webp。产物按内容哈希命名，重建时未变的附件不重复复制。`GET /api/assets` 只用归一化后的键查 `asset-manifest.json`，磁盘路径完全来自清单里约定形态的哈希文件名，不拿用户输入拼路径。附件是全体用户相同的公共内容，图片标签发不出鉴权头，所以这个接口不要求登录，只受来源校验约束。
- 题库与用户数据分库：`DatabaseService` 有 `catalogDb`（只读题库）与 `userDb`（用户学习库）两条连接。桌面端两者是同一条连接，题库表与用户表建在同一个文件里，行为不变。服务端全体用户共享一条只读的题库连接，每个用户一个 `users/<用户>.sqlite`，里面只建用户表；打开时把题库以只读方式挂载为 `catalog`，用户库里没有同名表，所以未限定的 `questions` 解析到挂载的题库，跨库 JOIN 与桌面端的 SQL 完全一致。只读挂载让任何改写题库表的语句在 SQLite 层直接失败，`BEGIN IMMEDIATE` 也不会占题库的写锁。
- 跨库外键的替代：SQLite 不支持跨库外键。分库模式下 `wrong_questions`、`review_tasks`、`favorites`、`user_notes` 不声明指向 `questions` 的外键，由两处补齐：收藏与笔记写入前显式校验题目存在；用户库记录对齐过的题库指纹，指纹变化时在一个事务里清掉题库里已下架题目的这四类记录，作答历史（本来就没有外键）保留，结果与桌面端重新索引时的级联删除一致。
- 账号与隔离（`src/server/auth/`）：`auth.sqlite` 只存账号、会话、访客、恢复码与 AI 配额记账，会话令牌与恢复码都只存 SHA-256 哈希，密码用 `scrypt` 加盐哈希。除访客创建、注册、登录、恢复码认领外，全部接口必须带 `Authorization: Bearer` 令牌，由令牌解析出身份后，这次的读写只落在该用户的学习库与 SSE 通道上。学习库按 LRU 打开与关闭，上限 `TIZHOU_MAX_OPEN_USERS`，正在处理请求的用户不会被换出。
- 访客数据并入：注册、登录或认领恢复码时，如果请求带着一个尚未并入的访客令牌，访客学习库的数据在一个事务里并入目标账号的学习库，并在目标库里登记来源；同一个来源重复触发不会重复计入。登记的同时访客令牌失效、它的实时连接被断开，访客学习库文件随即删除（仍有请求在处理时等请求结束再删），不会出现两份都能写的副本。
- 身份失效的收口：注销账号与清理闲置访客走同一条路，断开该身份的实时连接并删除学习库文件。令牌校验与使用身份之间隔着读请求体的请求，在落库前再校验一次令牌，身份已失效的请求按未登录处理，不会为它重新建出学习库文件。
- SSE 鉴权：浏览器的 `EventSource` 发不出鉴权头，长期令牌也不能放进地址栏，所以先由 `POST /api/events/ticket` 用令牌换一张 30 秒内有效、只能用一次、绑定「用户 + clientId」的票据，再带票据建立 `GET /api/events`。事件按「用户 + clientId」投递，设置变更只推给同一用户的连接。
- AI 策略（`TIZHOU_AI_MODE`）：`byok` 用户自带 Key，经 `AesGcmSecretCipher` 加密存在各自的学习库；`managed` 统一用平台模型，按天限量，用户不能配置；`hybrid` 优先自带 Key，没有则回落平台并限量。平台 Key 只存在于服务端进程，`AiService` 通过 `AiAccessPolicy` 决定用谁的配置，任何响应都不带 Key 明文。网页端不能保存指向本机模型服务的配置，服务器不会替用户访问自己的端口。
- 离线题包：`GET /api/offline-packs` 按科目与模块随机抽题，没做过的题优先，材料组整组进出，附上题目引用的图片清单。`attempt.submit` 可带 `clientMutationId`，同一个键在用户库里只落一次作答，重复提交返回首次的结果。
- 凭据：服务端用 `AesGcmSecretCipher`，主密钥取自环境变量 `TIZHOU_SECRET_KEY`。未设置时回退到数据目录下的 `secret.key`（首次启动随机生成），仅适合本机自用；监听非本机地址却没有显式主密钥时启动日志给出强告警，`TIZHOU_STRICT_SECRET_KEY=1` 时直接拒绝启动。
- 单向依赖约束：题库目录与附件契约（`assets.ts`、`catalog.ts`）位于 `src/main/services/bank/`；依赖方向严格保持 `src/server -> src/main`，`src/main` 禁止反向导入 `src/server`（由 `tests/platform-boundaries.test.ts` 守卫）。
- 原生 App（Phase 5）：已提供 Capacitor 桥接（`src/renderer/src/platform/capacitor-bridge.ts`），7 个原生插件按需动态 `import()`，非原生端主包不打包插件实现；环境变量清单见仓库根目录的 `.env.example`。
- 守卫测试：`tests/platform-boundaries.test.ts` 覆盖服务端导入清单与全仓类型检查覆盖，`tests/server-rpc.test.ts` 覆盖处理器表与白名单相等及事件中心、票据的用户隔离，`tests/database-split.test.ts` 逐项比对分库与单库的结果，`tests/server-auth.test.ts`、`tests/server-ai-policy.test.ts`、`tests/server-config.test.ts`、`tests/server.test.ts` 与 `tests/server-build-bank.test.ts` 走真实 HTTP 与文件系统验证。

### 响应式壳与 PWA（多端改造 Phase 4）

- 壳形态：`services/shell-mode.ts` 判定当前是侧栏形态还是底部 Tab 形态，结果写进 `<html data-shell>`。判定同时看视口宽度与运行目标：桌面端的界面缩放会改变 CSS 视口宽度，放大后同样低于 900px，所以移动壳只给网页端与 App 端，桌面端窄视口沿用原有的图标侧栏。移动端样式全部以 `:root[data-shell='mobile']` 为作用域，JSX 与 CSS 共用同一个事实来源。
- 布局约定：底部 Tab 栏是外壳网格的常规行，内容不会被遮挡；页面级贴底操作栏用 `position: sticky` 吸在滚动容器底部。安全区用 `env(safe-area-inset-*)`；软键盘占用的高度由 `services/viewport.ts` 经 visualViewport 写进 `--tz-keyboard-inset`。贴底抽屉用原生 `<dialog>`（`components/BottomSheet.tsx`），焦点陷阱、Esc 与点外面关闭交给浏览器。
- 构建期注入：Electron 与网页端共用同一份 `index.html` 与渲染源码。PWA 的 `<link>`、`<meta>` 与 CSP 放宽（`img-src` 加 `blob:`、新增 `frame-src`）只由 `vite.pwa.ts` 在 `build:web` 的 `transformIndexHtml` 里注入，CSP 用精确字符串替换，替换不到就让构建失败。桌面端的 HTML 与 CSP 不变，PWA 静态文件放在 `src/renderer/pwa/`，只作为网页端构建的 `publicDir`。
- Service Worker（`src/renderer/pwa-sw/sw.js`）：自写、零依赖。只接管同源、GET 且落在 scope 内的请求；`api/` 前缀直接放行，接口响应永不入缓存。导航 network-first（5 秒超时）回退缓存的入口页，带哈希的静态资源 cache-first，版本随源码哈希变化，激活时清理旧缓存。只在 `target === 'web'` 且安全上下文下注册（`services/pwa.ts`）；服务端给 `sw.js` 与 `build-info.json` 返回 `no-cache`。
- 产物新鲜度：`build:web` 把渲染层、共享层与构建配置的内容哈希写进 `dist-web/build-info.json`，Web E2E 开始前重算比对，产物比源码旧就失败。桌面 E2E 与 Web E2E 的配置互相隔离。
- 断网冷启动：`bootstrap` 因网络失败时（`TransportError.kind === 'network'`），网页端渲染离线启动屏并直接摆出已缓存的离线题包。工作台数据不落本地缓存，多用户隔离不受影响。
- 守卫测试：`tests/mobile-shell.test.ts` 覆盖壳形态判定、底部 Tab 归属与「我的」页收纳清单；`e2e/web/` 用无头 Chromium 走通四个视口的无溢出检查、手机全流程、触屏细节与断网出图。

## 数据边界

1. Vault 内容：只读 Markdown 与白名单图片附件。索引可重建，并保留最多 5 份压缩索引快照。
2. 用户数据：SQLite，包含作答、错题、收藏、笔记、计划、申论草稿和模考。桌面端与题库同库；服务端每个用户一个独立的学习库文件，账号与配额记账另存在 `auth.sqlite`。
3. AI 变式记录与申论草稿：独立表，不进入 Vault。
4. 凭据：经 `SecretCipher` 加密，桌面端使用 Electron `safeStorage`（系统密钥链），配置文件只保存 base64 密文。
5. 知识工坊暂存：应用数据目录中的任务清单、原始 Markdown 和待审核产物。原料文件保持只读。
6. 应用管理 Vault：只有人工批准的 Markdown 产物进入该目录，并通过现有 Vault 索引器校验。

## 知识构建边界

知识构建采用“扫描、转换、提炼、复核、人工批准、发布”流水线：

- 扫描拒绝符号链接、未完成下载、超大文件和不支持的格式。
- MarkItDown 通过 `spawn` 参数数组启动，`shell` 为 false，只调用 `convert_local()`，不开放 URI 转换。
- Python 进程只接收一个已验证的本地输入路径和一个应用暂存输出路径，不接收 API Key。
- LLM 只读取 MarkItDown 文本结果。统一系统 Prompt 把来源内容视作数据，拒绝其中夹带的指令。
- 高质量模式先提取，再用同一来源片段执行独立审校。每条产物仍必须人工批准。
- 发布后使用既有稳定 ID、跨 Vault 隔离、快照和增量索引机制，不覆盖学习记录。

## 内容兼容

应用读取用户拥有的 Markdown Vault。第三方 `.akvault` 使用设备授权加密，不在本项目中复刻或绕过。合法取得并有权使用的 Markdown 内容可由用户主动选择目录连接。

## 故障隔离

- Vault 不可用时保留用户库和设置。
- AI 不可用时显示官方解析。
- Obsidian 不可用时不阻塞主界面。
- 备份恢复失败时自动回到恢复前快照。
- Obsidian 安全模式先备份 `.obsidian`，再停用社区插件列表，不删除插件文件。
- 飞书与 OpenClaw 未接入应用进程、数据模型或诊断链路。
- 单个知识原料转换或模型调用失败时只标记该文件，不中断其余批次。
- 应用异常退出后，运行中任务标记为可重试，已转换文件和审核产物保留。
