<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="题舟（Tizhou）：本地优先的开源考公学习工作台：从题本 PDF 直导入库，到训练、模考、错题复习与学习报告的完整学习闭环">
</p>

<p align="center">
  <a href="https://github.com/nghqqa/tizhou/releases/latest"><img src="https://img.shields.io/github/v/release/nghqqa/tizhou?label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2f855a.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%20%7C%20Web%2FPWA%20%7C%20Android%20%E9%A2%84%E8%A7%88-0078D4" alt="Windows | Web/PWA | Android 预览">
  <img src="https://img.shields.io/badge/%E6%B5%8B%E8%AF%95-1220%2B%20%E9%A1%B9%E5%8D%95%E5%85%83%20%2B%2049%20E2E-brightgreen" alt="1220+ 项单元测试与 49 项 E2E">
</p>

# 题舟 Tizhou — 开源免费考公学习工作台（Windows / Web / Android）

**题舟** 是一个**本地优先**的开源考公学习工作台：桌面端学习数据存在你自己的电脑上，无广告、无推送、无遥测；同时提供在线 **Web / PWA**（[tizhou.nghqqa.cn/app/](https://tizhou.nghqqa.cn/app/)）与 **Android 预览版**（Capacitor 封装，支持账号登录、恢复码与离线题包）。题库支持一键导入公共真题库，扫描版题本 PDF 也能在桌面端一键转成结构化题库；内置可选**备考规划 Agent**与透明的**本机长期学习记忆**（五协议 Tool Calling + 人工审批门禁），不装模型也能完整离线刷题。

> 题海行舟，终将上岸。

## 实机截图

以下截图均来自真实应用（1280×800，内置体验示例库数据）：

| 今日工作台                                                                          | 真题模考逐题复盘                                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| ![今日工作台：学习日历热力图、到期复习与科目掌握](./assets/readme/01-dashboard.jpg) | ![真题模考成绩单、模块正确率分布与逐题复盘](./assets/readme/03-exam-review.jpg) |

| 知识库工坊（PDF OCR 导入与人工门禁）                                                            | 申论作答与本地规则评分                                                        |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| ![知识库工坊：OCR 导入任务、来源页预览与人工确认门禁](./assets/readme/04-knowledge-builder.jpg) | ![申论作答：给定资料、草稿与本地规则评分结果](./assets/readme/05-shenlun.jpg) |

更多界面（专项练习图形推理图片选项直显等）见 [assets/readme/](assets/readme/)，或访问官网 [tizhou.nghqqa.cn](https://tizhou.nghqqa.cn)。

---

## 它能解决什么

| 备考中的常见困扰            | 题舟的做法                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 刷题 App 广告多、数据在云端 | 完全本地运行，数据存本机 SQLite，随时备份迁移                                                                 |
| 买的题本 PDF 躺着吃灰       | 题本 + 解析册同批导入：本地 OCR → 自动切题 → 按题号配答案 → 去重 → 抽查入库                                   |
| 真题只能纸质翻着做          | 导入你的真题卷或在桌面端一键下载线上公共真题库，按原题号整卷组卷、限时模考、自动评分                          |
| 错题散落各处没人管          | 错题自动归类，错因记录 + 间隔复习，可追问 AI 讲解                                                             |
| 申论写完没人改              | 草稿自动保存不丢失，AI 评估 + 本地规则评分兜底                                                                |
| 复盘规划靠人工翻记录        | 备考规划 Agent 自主查库诊断错因与模考耗时，结合本机长期记忆生成待确认行动提案，确认后一键开练、入复习或改计划 |

## 功能总览

- **题库直导**：题本/解析/答案册 PDF 一键导入，扫描件本地 OCR（逐页检测文字层，混合 PDF 不漏识别）；配对一致性自动校验，疑似套号错位整书拦截；切题结果先审核再发布，支持按任务撤销
  - 发布门禁：图形推理、图片题、配对待确认等高风险产物必须勾选「我已查看原始页面并确认内容正确」后才能入库，批量批准不会绕过确认；每道题可回跳来源 PDF 页对照核对
  - 适用性提示：文字为主模块（言语 / 判断 / 片段阅读）导入效果最佳；资料分析等**图表密集型材料依赖图表数字还原，OCR 后务必逐项核对材料数字**（识别置信度高不等于数字层级关系正确），或配合「AI 变式训练」生成替代练习
- **VLM 按页精校（可选）**：知识工坊审核详情对 OCR 产物调用你配置的视觉模型逐页核对表格数字与材料文本，建议对比采纳；与人工「编辑正文」双向同步，默认关闭，关闭时保持完全离线
- **行测训练**：顺序 / 随机 / 自适应三种模式，即时或汇总解析，断点续练；科目、模块、年份、地区、试卷、难度、关键词多维组合筛选，支持只练错题 / 只练收藏；汇总解析逐题对照你的选择与参考答案
- **图形推理**：混合卷图推小题按版面坐标自动绑定选项图，作答区与复盘区直接显示图片选项（纯图、图文混合均可）
- **真题原卷模考**：选卷即考，限时作答，交卷后成绩单（得分 / 正确率 / 用时）与**逐题复盘**：你的作答 vs 参考答案、选项对照、模块正确率分布，可筛「仅看错题与未答」；历史模考可随时回看；主观题自动保存，保存失败会阻止交卷并提供重试
- **错题复习**：错因记录、分级间隔复习、AI 深度讲解
- **AI 助教与备考规划 Agent（可选）**：支持「备考规划模式 / 纯问答模式」切换；兼容 OpenAI Chat/Responses、Anthropic、Google Gemini 与 Ollama 五协议原生 Tool Calling（不支持工具的模型自动降级 `<tool_call>` 文本协议）；内置 6 类只读查库工具与 5 类需**人工点击确认**后才执行落库的行动提案（开启专项训练、加入间隔复习、写入题目笔记、保存长期学习记忆、应用阶段学习计划），并配套透明可随时开关/增删的本机 SQLite 长期学习记忆抽屉
- **申论作答**：给定材料 + 题干 + 草稿自动保存 + AI 评估，支持按关键词检索申论题
- **学习分析**：今日工作台、学习报告、能力诊断、学习计划
- **数据安全**：每日自动备份、跨机迁移包、旧版本数据目录自动迁移
- **自动更新**：启动时默认在后台静默检查新版本并温和提醒（支持跳过特定版本或在设置中关闭），也可随时点击「检查更新」增量下载后一键安装

## 下载安装

### 系统要求

| 项目     | 要求                                                          |
| -------- | ------------------------------------------------------------- |
| 操作系统 | Windows 10 1809+ / Windows 11（64 位）                        |
| 内存     | 4 GB（推荐 8 GB）                                             |
| 硬盘     | 500 MB（应用）+ 200 MB（OCR 引擎）+ 题库空间                  |
| Python   | 可选；仅"扫描 PDF 导入"需要，未安装时应用会自动下载独立运行时 |
| 网络     | 仅下载引擎、检查更新、使用 AI 功能时需要；日常刷题完全离线    |

### 安装步骤

1. 下载 `tizhou-setup-X.X.X.exe`，两个通道任选（内容一致，国内推荐通道一）：
   - **国内镜像（高速）**：[cnb.cool/nghqqa/tizhou](https://cnb.cool/nghqqa/tizhou) 的 Releases 页
   - **GitHub Releases**：[github.com/nghqqa/tizhou/releases/latest](https://github.com/nghqqa/tizhou/releases/latest)
   - 下载后可用同页 `SHA256SUMS.txt` 校验完整性
2. 双击运行。Windows SmartScreen 提示"未知发布者"时，点击**更多信息 → 仍要运行**（应用未购买商业代码签名证书）
3. 安装完成即启动，**内置示例题库**可直接体验全部功能；正式刷题可在「今日工作台」或「应用设置 → 知识库」**一键导入线上 7 万+ 公共真题库**（先下约 35 MB 题库主体即可刷题，配图后台自动补齐）到本地离线使用，也可以导入你自己的 PDF / Markdown 资料

## 快速上手

```
3 分钟体验：装好应用 → 侧栏「专项练习」→ 开始答题
```

```
完整配置（约 10 分钟）：
1. 知识库工坊 → 安装转换引擎（约 200 MB，含 OCR 模型）
2. 知识库工坊 → 选择题本目录 → 直导题库 → 抽查 → 发布
3. 模型设置 → 选择服务商 → 填入 API Key → 测试连接（可选）
4. 开始刷题
```

📖 **[完整用户手册](docs/user-guide.md)**：安装更新、各功能模块用法、数据备份迁移、隐私说明、常见问题

📚 **[题库导入指南](docs/question-bank-import.md)**：三种导入渠道与题库格式说明

### 第三方题库与开源口径说明

Git 仓库与 Windows 桌面端安装包仅内置少量示例题库，不捆绑大型第三方题库文件；桌面端支持在应用内一键拉取独立托管的公共题库包至本机离线使用，托管的在线网页端与 Android 预览版面向个人非商业备考场景挂载同一份公开整理的公共题库（已注明来源与协议，如需自建私有库可按下方指南导入本地）：

- **行测真题**：`ERRRC/xingcezhenti` 整理了行测题目、配图与解析（[项目主页](https://github.com/ERRRC/xingcezhenti) · [使用条款](https://github.com/ERRRC/xingcezhenti/blob/main/LICENSE)），仅供个人非商业学习。
- **行测/申论拓展真题与补全**：`ProfessorZhi/gwy-zhenti` 收录历年行测与申论完整真题材料及参考答案，可供个人学习与题库补全校对。[项目主页](https://github.com/ProfessorZhi/gwy-zhenti)
- **申论真题与材料**：`ERRRC/kaogong-shuati` 收录了申论题目及配套材料，仅供个人学习备考，禁止商业使用。[项目主页及版权说明](https://github.com/ERRRC/kaogong-shuati#readme)
- **逻辑推理与片段阅读扩展**：`csitfun/LogiQA2.0_Chinese` 提供高质量中文逻辑与阅读理解评测集（CC BY-NC-SA 4.0，仅供非商业学习研究）。[项目主页](https://github.com/csitfun/LogiQA2.0_Chinese)

## 隐私承诺

- ❌ 不上传学习数据，不上传你导入的 PDF / Word 资料
- ❌ 不收集使用统计或诊断数据，无遥测
- ✅ API Key 使用 Windows DPAPI 加密存储，明文不落盘
- ✅ 仅在主动使用 AI 功能时调用你配置的模型服务；自动或手动检查更新只访问 CNB / GitHub Releases 版本信息，且可在「应用设置」关闭自动检查

## 开发者

<details>
<summary>技术栈 / 项目结构 / 命令</summary>

**技术栈**

| 层           | 技术                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| 桌面框架     | Electron 43（electron-vite 构建）                                                                     |
| 界面         | React 19 + Fluent UI 9，宣纸白 / 墨黑双主题                                                           |
| 数据         | SQLite（学习记录）+ Markdown（题库与知识文档）                                                        |
| OCR          | RapidOCR（PP-OCR 同源 ONNX 模型，本地离线）+ pypdfium2                                                |
| 更新         | electron-updater + GitHub Releases                                                                    |
| 网页端 / App | 复用同一套 React 界面（Vite 独立构建到 `dist-web/`，PWA + Capacitor 原生封装）+ Node 内置 http 服务端 |

**项目结构**

```
src/
├── main/              Electron 主进程：数据库、题库解析、OCR、AI、更新
├── renderer/          React 界面：训练、模考、知识中心、设置
├── shared/            类型契约、Prompt 协议、OCR 解析器
├── server/            Node 服务端与题库发布脚本（供网页端使用）
└── preload/           IPC 桥
tools/                 OCR worker（Python）、直导与题库扩容脚本、打包烟雾测试
tests/                 Vitest 单元测试（1220+ 项通过，含真实 OCR、服务端隔离与 Agent 运行时集成测试）
docs/                  用户手册、导入指南、UAT 清单、架构文档
```

**命令**

```bash
npm install
npm run dev            # 开发模式
npm test               # 运行全量单元测试
npm run test:e2e       # 运行 34 项 E2E（真实 Electron 实例）
npm run test:e2e:web   # 网页端多视口 E2E（先 build:web，再用无头 Chromium 跑 390 / 768 / 1180 / 1440 四个视口）
npm run typecheck      # 类型检查
npm run format:check   # 代码格式检查
npm run package        # 打包 Windows 安装包
npm run smoke:packaged # 打包后烟雾测试（输出到 dist-smoke/，不影响正式产物）
npm run release        # 一键发版流水线（门禁→打包→双端推送与 CI→双源上架→匿名校验→官网同步）
```

**网页端、移动端与服务端**

在线网页端已上线于 [tizhou.nghqqa.cn/app/](https://tizhou.nghqqa.cn/app/)（当前挂载 70,368 道真题、998 套行测模考卷（含 770 套 ≥100 题大卷）与 228 篇方法/知识文档），支持桌面浏览器、手机 / iPad 响应式 PWA 与 Android 预览版 APK。本地也可把 Markdown 题库发布成服务端只读题库后自托管运行：

```bash
npm run server:build-bank -- --vault "E:\path\to\your-vault"   # 发布题库：catalog.sqlite + assets/ + asset-manifest.json
npm run dev:server    # 终端一：Node 服务端（默认 127.0.0.1:8787，改动后自动重启）
npm run dev:web       # 终端二：网页端开发服务器，/api 代理到服务端
```

浏览器打开 <http://localhost:5173>。生产部署用 `npm run build:web && npm run build:server && npm run start:server`，由服务端单端口托管网页端。

网页端首次打开自动建立匿名会话，可直接刷题；在「账号与云同步」里注册或登录后，匿名期间的学习记录并入账号，换设备登录或用恢复码即可继续，还可以缓存离线题包，断网照常练习、联网后自动同步。服务端环境变量（监听地址、主密钥、AI 策略、会话与限流参数等）见 [`.env.example`](.env.example)。默认只监听本机回环地址；对外部署必须显式设置 `TIZHOU_SECRET_KEY`（加密用户 API Key 的主密钥），并把网页端的来源列进 `TIZHOU_WEB_ORIGIN`（见 [`docs/multiplatform-plan.md`](docs/multiplatform-plan.md)）。

网页端在电脑浏览器与 iPad 横屏下保持左侧导航，在手机与 iPad 竖屏下切换为底部「今日 / 刷题 / 错题 / 模考 / 我的」5 Tab 布局。`npm run build:web` 同时产出 PWA 清单、图标与 Service Worker：页面壳与静态资源缓存在本机，接口响应不缓存，断网重载后仍可打开已下载的离线题包（含图片）继续练习。

</details>

欢迎通过 [Issues](https://github.com/nghqqa/tizhou/issues) 反馈问题、[Pull Requests](https://github.com/nghqqa/tizhou/pulls) 贡献代码（先读 [CONTRIBUTING.md](CONTRIBUTING.md)）。发布前验证方式见 [UAT 清单](docs/uat-checklist.md)。

## 许可与致谢

[MIT](LICENSE)

- [RapidAI/RapidOCR](https://github.com/RapidAI/RapidOCR)：本地 OCR 识别
- [Microsoft MarkItDown](https://github.com/microsoft/markitdown)：文档格式转换
- [Electron](https://www.electronjs.org/) / [React](https://react.dev/) / [Fluent UI](https://github.com/microsoft/fluentui)：应用框架与界面

## 友情链接

- [答岸 · 考公助手](https://kaogong.zalize.com/)：在线公考题库、错题拆解与全真模考，支持 Web 与微信小程序

---

<p align="center"><em>题海行舟，终将上岸。</em></p>
