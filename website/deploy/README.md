# 题舟官网部署说明

官网是纯静态站点（`website/dist/`），部署到自有服务器即可，无需数据库与后端。
本文区分两种上线方式：**裸 IP 临时验证** 与 **域名 + HTTPS 正式对外**。

## 0. 前置条件

```bash
# 本地（Windows Git Bash / Linux 均可）
cd website && npm install
cp deploy/.env.deploy.example deploy/.env.deploy   # 填入真实服务器 IP、端口、账号
```

服务器上安装 Nginx 或 Caddy 二选一（推荐 Caddy：自动 HTTPS 免续期），
并创建站点目录 `/var/www/tizhou-website`（与配置模板中的 root 保持一致）。

## 1. 裸 IP 临时验证（HTTP，快速确认链路）

1. 服务器放行 80 端口（云服务器需同时在控制台安全组放行）。
2. 使用 `nginx.conf.example`（`server_name _;` 即可）或 `Caddyfile.example` 的方式 B。
3. 本地执行发布：

```bash
bash website/deploy/deploy.sh
```

4. 浏览器访问 `http://YOUR_SERVER_IP/`，确认页面、截图、下载按钮全部正常。

> 仅用于验证。正式对外宣传（小红书导流、社区置顶）务必先完成 HTTPS：
> 浏览器对 HTTP 站点的 exe 直链下载更容易触发拦截误报，微信/QQ 内打开 HTTP 站也会提示不安全。

## 2. 域名 + HTTPS 正式对外（推荐）

1. 在域名服务商处添加解析记录（A 记录）：`tizhou` → 服务器 IP，TTL 600 即可。
2. 服务器放行 80 与 443 端口。
3. 配置 Web 服务器：
   - Caddy：把 `Caddyfile.example` 方式 A 的域名改为你的域名，`systemctl reload caddy`，
     证书自动签发续期，无需 certbot。
   - Nginx：把 `nginx.conf.example` 的 `server_name` 改为你的域名，然后：

     ```bash
     certbot --nginx -d tizhou.nghqqa.cn   # 按实际域名修改
     ```

4. 本地再次执行 `bash website/deploy/deploy.sh`（或直接 reload，内容不变则无需重发）。
5. 检查项：
   - `https://域名/` 打开无混合内容告警；
   - 分享到微信/QQ 出现封面卡片（og:image 生效）；
   - 下载按钮跳转 Releases 页正常。

## 3. 日常更新

```bash
bash website/deploy/deploy.sh            # 构建 + 原子替换发布
bash website/deploy/deploy.sh --no-build # 仅发布（dist 已构建好时）
```

发布脚本先上传到 `.incoming` 临时目录再原子替换，失败时线上站点不受影响；
同时会根据 `website/src/release.ts` 自动同步 `/etc/nginx/snippets/tizhou-redirects.conf`（`/go/download-cnb` 等 302 跳转），经 `nginx -t` 校验后再重载。
回滚时把 `.old` 目录（如尚在）或任一历史 `dist` 重新上传即可。

## 3.5 查看官网访问量与下载转化率（仓库零第三方埋点）

仓库内官网静态代码本身**零 Cookie、零第三方统计脚本**；提供三种日志统计方式（均共用同一套 Nginx 访问日志解析口径）：

1. **线上私有看板（可选独立服务）**：若已在服务器启用 `tizhou-stats.service`，可访问 `https://tizhou.nghqqa.cn/stats?key=<你的密钥>`（密钥仅保存在服务器 `/etc/tizhou-stats.env`，切勿提交进仓库；未启用该服务或未携带正确密钥一律返回 404，Nginx `location ^~ /stats` 已设 `access_log off` 防止密钥落盘或污染访问计数）。
2. **本地一键可视化看板**：

```bash
npm run website:stats:ui              # 启动本地可视化看板并自动打开浏览器（仅监听 127.0.0.1，支持实时刷新）
```

3. **命令行报表**：

```bash
npm run website:stats                 # 命令行查看近 14 天汇总、按天趋势、来源渠道与下载率
npm run website:stats -- --days 1     # 仅查看今天
npm run website:stats -- --days 30    # 查看近 30 天
```

推广投放时在官网链接后附带 `?from=渠道名`（如 `https://tizhou.nghqqa.cn/?from=xhs`），
点击下载按钮会自动携带至 `/go/download-cnb?from=xhs`，统计报表即可按渠道核算访问 UV 与下载转化率。

> 如站长需要实时页面统计，可在运维层通过 Nginx `sub_filter` 注入自建隐私友好脚本（例如 `pulse.js` / Umami），与官网仓库源码保持解耦，发版覆盖目录不会相互干扰。

## 4. 自托管直链目录 `/downloads/`（Android 预览版 APK、公共题库与可选桌面镜像）

服务器上除官网目录外另有一个独立的下载目录 `/var/www/tizhou-downloads/`（对外路径 `/downloads/`），与官网目录互不影响，原子发版不会清空它。目前托管的文件与缓存策略：

| 文件                                        | 用途                                                              | 缓存策略                                     |
| ------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------- |
| `tizhou-vX.Y.Z-android-preview.apk`         | Android 预览版                                                    | 永久缓存（文件名带版本号）                   |
| `tizhou-public-bank.json`                   | 公共题库清单                                                      | 不缓存，每次回源校验（桌面端靠它发现新版本） |
| `tizhou-public-bank-<指纹12>.tar.gz`        | 公共题库整包，供 1.0.62 及更早桌面端使用                          | 永久缓存（文件名带内容指纹）                 |
| `tizhou-public-bank-<指纹12>-core.tar.br`   | 题库主体包（brotli 压缩，约为整包的 5%），1.0.63 起只下它即可刷题 | 永久缓存                                     |
| `tizhou-public-bank-<指纹12>-assets-NN.tar` | 配图分包，桌面端在题库可用后于后台补齐                            | 永久缓存                                     |
| `tizhou-public-bank-<指纹12>-assets/`       | 配图快照目录，桌面端查看题目时按需直取单张图片                    | 永久缓存                                     |
| 其它文件                                    | 可选的桌面安装包镜像                                              | 1 小时                                       |

缓存策略由 `nginx.conf.example` 顶部的 `map` 统一下发（必须位于 http 层），并且只对成功响应生效：404 不带缓存头，不会被 CDN 永久缓存。服务器真实配置若与模板有出入，以模板为准同步。

### 4.1 发布公共题库

打包在服务器上完成（若源目录 `/catalog` 与输出目录 `/out` 在宿主机直接运行并处于同一文件系统，快照目录会用硬链接几乎不占额外空间；如使用下方两个独立 Docker `-v` 挂载，容器内跨越挂载点会自动退化为复制一份图片副本，请预留约 660 MB 磁盘空间，或将共同父目录整体挂载到容器内）：

```bash
# 前置：npm run build:server 的产物已同步到 /opt/tizhou-server/dist-server
docker run --rm \
  -v /opt/tizhou-server/dist-server:/app/dist-server:ro \
  -v /opt/tizhou-server/package.json:/app/package.json:ro \
  -v /opt/tizhou-server/deps/node_modules:/app/node_modules:ro \
  -v /opt/tizhou-server/catalog:/catalog:ro \
  -v /var/www/tizhou-downloads:/out \
  -w /app node:24-slim \
  node --enable-source-maps /app/dist-server/pack-public-bank.js \
    --bank-dir /catalog --out-dir /out --name 题舟公共真题库
```

要点：

1. 四类产物先全部落盘，清单最后原子改名：客户端任何时候都不会读到指向缺失文件的清单。
2. 主体包用 brotli 最高质量压缩，大题库需要数分钟；发布机较慢时可加 `--brotli-quality 9`，体积差异很小。
3. 发布中途主体包尚未就绪时，新桌面端会自动退回整包；1.0.62 及更早桌面端只认整包。两者都不受发布过程影响。
4. 新指纹发布后，建议在 EdgeOne 控制台对主体包做一次 URL 预热，避免第一位用户命中冷节点回源。
5. 确认桌面端升到 1.0.63 及以上的比例足够后，可加 `--no-legacy-bundle` 不再产出整包以节省磁盘（要求同指纹整包已存在）。

Windows 桌面安装包默认走 CNB / GitHub Releases 分流，不占用这台服务器带宽。日后带宽充足时，也可以同样方式启用桌面端自托管直链：

1. 把 `tizhou-setup-X.X.X.exe` 上传到服务器 `/var/www/tizhou-downloads/`；
2. 确认 Nginx/Caddy 配置中的 `/downloads/` 段已生效；
3. 把 `website/src/release.ts` 里 `selfHosted.enabled` 改为 `true`，重新 `npm run build` 并发布。

## 5. 安全底线（务必遵守）

- 服务器 IP、SSH 端口、账号、私钥路径只存在于本地 `.env.deploy`（已被 .gitignore 忽略）；
- 任何提交进仓库的文件（脚本、配置模板、文档）只允许出现 `YOUR_SERVER_IP` 之类占位符；
- 服务器侧建议：`PasswordAuthentication no`、仅密钥登录、fail2ban。
