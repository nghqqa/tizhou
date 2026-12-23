# 题舟（tizhou）移动端发版与上架指南（Android & iOS）

> 本文档覆盖「题舟」Capacitor 原生 App（`appId: com.tizhou.app`）的真机联调、Android 签名与发版、iOS TestFlight 与 App Store 审核清单。

---

## 1. 环境准备

| 平台        | 必需工具                           | 最低要求                                         |
| :---------- | :--------------------------------- | :----------------------------------------------- |
| **通用**    | Node.js / npm                      | Node 22+（当前项目使用 Node 24）                 |
| **Android** | JDK + Android Studio + Android SDK | JDK 21、Android SDK Platform 37、Build-Tools 36+ |
| **iOS**     | macOS + Xcode + CocoaPods / SPM    | macOS 14+、Xcode 16+（含 iOS SDK 18+）           |

> 仓库已配置 `.gitignore` 严格忽略所有签名密钥、证书与本地构建产物（`*.keystore`、`*.jks`、`key.properties`、`*.p8`、`*.cer`、`*.mobileprovision`、`android/local.properties`、`android/app/build/`、`ios/DerivedData/` 等）。**严禁**将密钥、证书或生产 `.env` 提交进 Git。

---

## 2. 真机联调与后端 API 地址配置

Capacitor App 运行在独立 WebView 源上：

- Android 默认 Origin：`https://localhost`（`capacitor.config.ts` 中 `androidScheme: 'https'`）
- iOS 默认 Origin：`capacitor://localhost`（`capacitor.config.ts` 中 `iosScheme: 'capacitor'`）

### 2.1 服务端配置（跨源 CORS + Host 白名单）

服务端默认放行 `capacitor://localhost`、`https://localhost`、`http://localhost` 作为 CORS Origin，但当 App 访问**独立域名后端**（如 `https://api.tizhou.example.com`）或**局域网 IP**（如 `http://192.168.1.10:8787`）时，必须配置 `TIZHOU_PUBLIC_HOSTS` 放行合法 `Host` 请求头（防 DNS 重绑定）：

```bash
# 1) 局域网真机联调（服务端监听所有网卡并放行本机局域网 IP:端口）
TIZHOU_HOST=0.0.0.0 \
TIZHOU_PORT=8787 \
TIZHOU_PUBLIC_HOSTS=192.168.1.10:8787 \
npm run start:server

# 2) 生产独立域名部署
TIZHOU_HOST=127.0.0.1 \
TIZHOU_PORT=8787 \
TIZHOU_PUBLIC_HOSTS=api.tizhou.example.com \
TIZHOU_WEB_ORIGIN=https://tizhou.example.com \
TIZHOU_SECRET_KEY=<32字节base64主密钥> \
npm run start:server
```

> 说明：`vite.pwa.ts` 会在构建期自动提取 `VITE_API_BASE_URL` 的 origin 并写入网页/App 的 CSP `connect-src` 与 `img-src`，无需手改 `index.html` 的 CSP。

### 2.2 构建期指定后端地址（推荐：打包与真机测试）

```bash
# Windows PowerShell
$env:VITE_API_BASE_URL = "http://192.168.1.10:8787"
npm run build:app

# macOS / Linux
VITE_API_BASE_URL=https://api.tizhou.example.com npm run build:app
```

> 如需在「关于与隐私」页展示在线隐私政策链接，构建时可同时传入：
> `VITE_PRIVACY_POLICY_URL=https://tizhou.example.com/privacy`

### 2.3 热更新实时联调（可选）

开发期可让 App WebView 直接加载局域网 Vite Dev Server：

```bash
# 终端 1：启动服务端
TIZHOU_HOST=0.0.0.0 TIZHOU_PUBLIC_HOSTS=192.168.1.10:5173,192.168.1.10:8787 npm run dev:server

# 终端 2：启动网页端 Vite（监听局域网）
npx vite --config vite.web.config.ts --host 0.0.0.0

# 终端 3：把 Dev Server 写入原生配置并同步（仅调试用，发版前务必清除环境变量重新 cap sync）
CAPACITOR_DEV_SERVER_URL=http://192.168.1.10:5173 npx cap sync
```

> 局域网使用 HTTP 明文接口（`http://192.168.x.x:8787`）时，Android 9+ 默认禁止明文 HTTP 流量：仅在 Debug 构建的 `AndroidManifest.xml` / `network_security_config.xml` 中放行局域网或开发调试，**生产 Release 包必须使用 HTTPS**。

---

## 3. Android 构建、签名与 GitHub Releases 发布

### 3.1 首次初始化 Android 工程（若仓库尚未生成 `android/`）

```bash
npm run build:web
npx cap add android
npx cap sync android
```

配置 Android SDK 路径：

- 设置环境变量 `ANDROID_HOME`（Windows 常见路径：`C:\Users\<用户名>\AppData\Local\Android\Sdk`；macOS：`~/Library/Android/sdk`），或在 `android/local.properties`（已 gitignore）中写入：
  ```properties
  sdk.dir=C:\\Users\\<用户名>\\AppData\\Local\\Android\\Sdk
  ```

### 3.2 构建 Debug APK（真机首次冒烟）

```bash
# 1. 指定后端地址并同步 Web 产物到 android/
#    Windows PowerShell: $env:VITE_API_BASE_URL="https://api.tizhou.example.com"
npm run build:app

# 2. 使用 Gradle 构建 Debug APK
cd android
./gradlew assembleDebug    # Windows PowerShell: .\gradlew.bat assembleDebug
```

产物位于：`android/app/build/outputs/apk/debug/app-debug.apk`。
连接 USB 调试手机后直接安装：`adb install -r android/app/build/outputs/apk/debug/app-debug.apk`。

### 3.3 生成正式签名 Keystore（仅需执行一次，离线妥善备份）

```bash
keytool -genkeypair -v \
  -keystore tizhou-release.jks \
  -alias tizhou \
  -keyalg RSA \
  -keysize 2048 \
  -validity 10000
```

在仓库根目录或 `android/` 下创建 `key.properties`（已被 `.gitignore` 忽略，**切勿提交**）：

```properties
storeFile=../../secrets/tizhou-release.jks
storePassword=<你的仓库密码>
keyAlias=tizhou
keyPassword=<你的别名密码>
```

在 `android/app/build.gradle` 的 `android {}` 块中读取 `key.properties` 并绑定到 `signingConfigs.release` 与 `buildTypes.release`（仅当 `key.properties` 存在时启用 release 签名，避免无密钥的 CI 环境报错）。

### 3.4 构建 Release APK 与 Google Play AAB

```bash
# 先打生产 Web 产物并同步
VITE_API_BASE_URL=https://api.tizhou.example.com \
VITE_PRIVACY_POLICY_URL=https://tizhou.example.com/privacy \
npm run build:app

cd android
# 1) 独立分发 APK（用于官网 / GitHub Releases）
./gradlew assembleRelease
# 产物：android/app/build/outputs/apk/release/app-release.apk

# 2) Google Play 上架专用 AAB
./gradlew bundleRelease
# 产物：android/app/build/outputs/bundle/release/app-release.aab
```

升级版本号时，请同步维护：

- `package.json` 的 `version`（自动注入应用内 `v{version}` 展示）
- `android/app/build.gradle` 的 `versionCode`（严格递增整数）与 `versionName`

### 3.5 发布到 GitHub Releases

1. 核对 `app-release.apk` 的 SHA-256 校验值：
   ```bash
   sha256sum android/app/build/outputs/apk/release/app-release.apk
   ```
2. 重命名为语义化文件名，例如：`tizhou-v1.0.63-android-preview.apk`。
3. 上传至服务器 `/var/www/tizhou-downloads/`，同步更新官网 `website/src/release.ts` 中的 `androidPreview` 字段，并在服务端数据目录写入或更新 `android-release.json`（如 `/opt/tizhou-server/data/android-release.json`，容器自动热读取无需重启）：
   ```json
   {
     "version": "1.0.63-preview",
     "minAndroid": "Android 8.0+",
     "fileName": "tizhou-v1.0.63-android-preview.apk",
     "downloadUrl": "https://tizhou.nghqqa.cn/downloads/tizhou-v1.0.63-android-preview.apk",
     "sizeHint": "4.95 MB",
     "sha256": "<64位小写sha256>",
     "releaseNotes": "说明本次更新要点"
   }
   ```
4. 移动端打开后会静默比对 `GET /api/android-release` 与内置版本号，并在「我的 → 关于与隐私」提供手动「检查更新」与一键跳系统浏览器下载按钮。
5. 若同步归档到 GitHub Releases，创建对应 Tag（如 `v1.0.63`）并上传 APK 与校验和。

---

## 4. iOS 签名、TestFlight 与 App Store 上架

> iOS 原生编译、签名与上传必须在 **macOS + Xcode** 环境下执行。

### 4.1 初始化并打开 Xcode 工程

```bash
VITE_API_BASE_URL=https://api.tizhou.example.com \
VITE_PRIVACY_POLICY_URL=https://tizhou.example.com/privacy \
npm run build:web

npx cap add ios     # 首次初始化（已有 ios/ 目录时跳过）
npx cap sync ios
npm run cap:ios     # 在 Xcode 中打开 ios/App/App.xcworkspace 或 App.xcodeproj
```

### 4.2 Xcode 签名与基础配置

1. 选中 Target `App` -> **Signing & Capabilities**：
   - 勾选 **Automatically manage signing**，选择你的 Apple Developer Team。
   - 确认 **Bundle Identifier** 为 `com.tizhou.app`。
2. 在 **General -> Identity** 中同步：
   - **Display Name**：`题舟`
   - **Version**：与 `package.json` 的 `version` 一致（如 `1.0.63`）
   - **Build**：每次上传 TestFlight 必须递增（建议与 Android `versionCode` 对齐，如 `10063`）
3. 核对 `Info.plist`：
   - 状态栏支持浅色/深色动态切换：`UIViewControllerBasedStatusBarAppearance = YES`。
   - 仅申请实际使用的权限；**不要**添加未使用的相机/相册/定位/通讯录权限声明，否则会被审核退回。
   - 生产环境确保不开启 `NSAllowsArbitraryLoads`（全站 HTTPS）。

### 4.3 打包上传 TestFlight

1. 在 Xcode 顶部设备选择器切换为 **Any iOS Device (arm64)**。
2. 菜单栏点击 **Product -> Archive**。
3. 归档完成后在 Organizer 窗口点击 **Distribute App -> App Store Connect -> Upload**。
4. 登录 [App Store Connect](https://appstoreconnect.apple.com) -> TestFlight：
   - 等待构建处理完成，填写出口合规声明（仅使用标准 HTTPS/系统加密选「无非豁免加密」或按实际情况勾选）。
   - 添加内部测试员与外部测试组，真机安装验证启动、登录、刷题、离线题包、深浅色状态栏、触觉反馈与系统分享。

### 4.4 App Store 审核强制核对清单

提交审核前逐项打勾，避免常见拒审项：

- [ ] **隐私政策 URL（Guideline 5.1.1）**：
  - 在 App Store Connect 的「App 隐私」与元数据中填写可公网 HTTPS 访问的隐私政策 URL。
  - 在构建 App 时设置 `VITE_PRIVACY_POLICY_URL`，确认 App 内 **「我的 -> 关于与隐私」** 能够正常展示隐私政策条款与外链，且展示准确版本号。
- [ ] **应用内账号注销入口（Guideline 5.1.1(v)）**：
  - 支持注册账号的 App **必须**在 App 内提供可自助完成的永久注销账号流程（不可只写发邮件联系客服）。
  - 核对路径：**「我的 -> 账号卡（/account）-> 注销账号」**，以及 **「我的 -> 关于与隐私 -> 前往账号与云同步（含注销入口）」**。
  - 确认注销调用 `DELETE /api/auth/account`，校验密码后删除账号记录、失效全部会话并物理删除 `users/<userId>.sqlite`。
- [ ] **访客免登录体验（Guideline 5.1.1）**：
  - 首次打开即自动签发匿名访客会话，无需强制注册即可直接刷题、看解析、模考。
- [ ] **审核测试账号与说明**：
  - 在 App Store Connect「App 审核信息 -> 登录信息」中提供一个预置好部分学习记录与错题的测试邮箱与密码，备注「支持免登录直接体验，也可使用该测试账号验证云同步与恢复码功能」。
  - 若后端处于 `byok` 模式，在审核备注中说明 AI 助教需用户自带兼容 OpenAI 协议的 API Key，不影响题库刷题、模考、错题本与离线题包等核心功能；或为测试账号启用 `hybrid` / `managed` 平台额度方便审核员直接体验 AI 助教。
- [ ] **App 隐私营养标签（Privacy Nutrition Labels）**：
  - 声明收集的数据类型：邮箱地址（仅当用户主动注册登录时，用于账号身份与跨设备同步，不用于广告追踪）。
  - 声明不进行跨 App 追踪（Tracking = No），无 IDFA 采集。
- [ ] **状态栏与刘海/灵动岛安全区**：
  - 在 iPhone（刘海/灵动岛机型）与 iPad 竖屏/横屏下检查顶部安全区、底部 Home Indicator 与软键盘弹出时的输入框可见性。
- [ ] **原生分享与无空壳感**：
  - 在错题本点击导出与学习报告点击导出，确认可拉起 iOS 原生 Share Sheet 分享到文件 App / GoodNotes / 微信。

---

## 5. 隐私政策摘要（参考模板） {#privacy-policy}

> 建议将该内容托管到独立 HTTPS 页面并配置为 `VITE_PRIVACY_POLICY_URL`。

1. **我们收集的信息**：仅在用户主动注册时收集电子邮箱（用于账号识别与跨设备同步）；刷题记录、错题、笔记、申论草稿、学习计划与 AI 对话仅用于提供备考功能本身。
2. **数据存储与隔离**：每位用户的学习数据独立存储在专属数据库文件中；用户自行配置的 AI API Key 在服务端使用 AES-256-GCM 加密存储；移动端的会话令牌保存在系统级偏好存储中，离线题包与图片缓存在本机。
3. **第三方共享**：我们不向任何广告商或数据经纪商出售或共享用户数据；仅当用户主动发起 AI 助教请求时，将对应题目与提问文本发送至用户配置或平台指定的模型服务商。
4. **用户权利与账号注销**：用户可随时在应用内「账号与云同步」页面导出数据、清空学习记录或永久注销账号；注销后将立即失效全部会话并物理删除对应学习数据库。

---

## 6. 发版前真机冒烟清单

1. **冷启动 & 免登录**：首次安装打开直接进入首页，自动获得访客会话，可正常拉取题库与图片。
2. **凭据持久化**：登录正式账号 -> 彻底杀掉 App 进程 -> 重新打开，仍保持登录态（数据存在 `@capacitor/preferences` 而非易清理的 `localStorage`）。
3. **状态栏主题同步**：在「我的」切换浅色/深色模式，顶部状态栏文字颜色与底色同步变化，WebView 正确铺到状态栏下方且内容不重叠。
4. **Android 硬件返回键**：
   - 打开答题卡/材料抽屉/弹窗 -> 按物理返回键先关闭浮层；
   - 在二级页面（如设置、账号、关于与隐私）-> 按返回键回到上一页；
   - 在底部 5 个根 Tab -> 首次按返回键弹 Toast「再按一次退出应用」，2 秒内再按退出应用。
5. **触觉反馈**：在专项练习/模考中点击选项（轻触）与交卷（确认震动）均有震动；到「应用设置」关闭「答题触觉反馈」并保存后不再震动。
6. **原生导出与分享**：在错题本导出 A4 错题本、在学习报告导出 Markdown，均能调起系统分享面板。
7. **离线题包与原生网络恢复**：下载离线题包 -> 手机开飞行模式 -> 仍可看图作答并本地判题 -> 关闭飞行模式恢复联网，待同步队列自动回传服务端且不重复计数。
8. **关于与隐私**：从「我的 -> 关于与隐私」核对版本号、隐私政策与账号注销跳转入口。
