# 贡献指南

感谢你愿意改进题舟。项目优先接受能够增强本地学习闭环、数据可迁移性、知识库质量和隐私安全的改动。

## 开始之前

1. 对较大的功能先创建 Issue，说明使用场景、数据流和兼容性影响。
2. 不要提交第三方题库、课程讲义、受保护知识包、真实 API Key、真实服务器 IP/私钥、数据库或个人学习记录。
3. 新增 AI 功能时，必须说明哪些数据会发送给模型，并提供无 AI 或本地模型的降级路径。
4. 修改知识库格式时，必须考虑旧 Vault 的兼容与稳定题号。

## 本地开发与防退化门禁

要求 Node.js 24 或兼容版本、npm 和 Windows 开发环境。知识库工坊的 MarkItDown 功能还需要 Python 3.10 以上版本。

```powershell
npm ci
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
```

提交前必须全部通过以上门禁；涉及渲染层核心交互、路由、离线同步或布局改动时，额外执行真实浏览器回归：

```powershell
npm run test:e2e:web
```

### 长期迭代防退化 5 道硬门禁（CI 与单元测试自动强制）

1. **严格 Lint & React Hooks**：`.oxlintrc.json` 将 `react-hooks/rules-of-hooks`、`react-hooks/exhaustive-deps`、`no-unused-vars` 设为 `error`，并在 GitHub Actions 与 `scripts/release.mjs` 中作为必过项。
2. **全局路由唯一注册表**：所有前端路由必须登记在 `src/shared/routes.ts`（`APP_ROUTES`）。`tests/platform-boundaries.test.ts` 会静态扫描全仓 `navigate(...)` / `to="..."`，拦截死路由与拼写漂移。
3. **全局存储键注册表与账号隔离**：所有 `localStorage` 键必须登记在 `src/renderer/src/services/storage-keys.ts` 并显式声明 `account | device` 作用域，严禁业务代码裸写 `tizhou:` / `tizhou.` 字面量。
4. **文件体量棘轮守卫**：`tests/platform-boundaries.test.ts` 限制**新增源文件不超过 600 行**；存量超 600 行文件按基线只准降、不准涨；降回 600 行以内后从豁免名单永久移除。
5. **跨平台边界 & Web E2E**：主进程 / 服务端 / 渲染层 / 共享层依赖边界由 `tests/platform-boundaries.test.ts` 锁定；每次 push 均在 Linux CI 上运行 Playwright Web E2E。

### 日常迭代 4 条纪律

1. **修 bug 先补红测**：任何线上或回归 bug，先补一条可复现失败的单元测试或 E2E 用例，再改业务代码。
2. **复杂状态与视图分离**：单页关联状态超过 5 个（筛选联动、草稿队列、异步提交、切题重置）时，抽离纯函数 / `useReducer` 状态机（参考 `exam-run-state.ts`、`trainer-filter-state.ts`、`trainer-session-state.ts`、`shenlun-solution-state.ts`），并配套纯单测。
3. **动老文件顺手降棘轮**：修改存量豁免大文件时，优先抽离独立子组件或纯逻辑模块，并同步下调 `LEGACY_FILE_LINE_CEILINGS` 基线。
4. **写操作先持久化再推进本地状态**：离线队列、草稿保存与答题提交统一遵循「落盘成功后再更新完成态/进度」，失败保留用户输入并支持幂等重试。

## 线上发布与回滚

- **官网静态站**：`bash website/deploy/deploy.sh`（自动构建 `website/`、原子替换并校验重载 Nginx）。
- **服务端 + Web/PWA**：`bash scripts/deploy-server.sh`（自动构建 `dist-server` 与 `dist-web`、停机备份、原子替换、重启容器并执行 `/api/health` 探针，健康检查失败自动回滚到上一版本）。
- 两个发布脚本统一从本地未提交的 `website/deploy/.env.deploy` 读取主机配置，严禁将真实服务器地址或密钥写入仓库。

## Pull Request

- 一个 PR 聚焦一个问题，并写清用户可见变化。
- 对修复提供复现步骤与回归测试，对新功能提供验证步骤。
- 涉及界面时说明空状态、加载状态、错误状态和窄窗口表现。
- 涉及 LLM 时补充 Prompt 契约、结构化输出校验和模拟模型测试；测试不得依赖付费 API。
- 保持原料只读、用户数据独立保存和人工审核后发布等安全边界。

提交贡献即表示你有权提供相关代码，并同意其按项目 MIT License 发布。
