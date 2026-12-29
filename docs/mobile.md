# 移动端（Mobile）子模块

## 定位

`mobile/` 是本项目的**移动端（Mobile）** Git 子模块目录，完整挂载自
`https://github.com/newbieQQ/opencode-mobile`，默认跟踪 `main` 分支。

它不是主仓库源码的一部分：主仓库在 git 树中只为它记录一个 gitlink（提交指针），
移动端的源码、提交历史和分支都保存在独立仓库中。

## 目录职责

`mobile/` 实际顶层结构：

| 路径 | 职责 |
| --- | --- |
| `android/` | OpenCode for Android：Kotlin、Jetpack Compose、Gradle 工程（含 `app`、`core`、`feature`、`server`、`build-logic`、`docs`、`scripts` 等模块） |
| `ios/` | OpenCode for iOS：SwiftUI、TCA，Tuist 风格 `Project.swift` 工程（含 `OpenCode`、`OpenCodeTests`、`OpenCodeWidgets`、`OpenCodeShare`、`OpenCodeNotifications`、`scripts` 等） |
| `relay/` | 通知中继（Notify relay）：把完成回调转发到 APNs 与 FCM，基于 Cloudflare Worker 与 Bun |
| `packages/` | 移动端共享包，目前包含 `packages/voice-logs/`（开发者语音日志接收端，TypeScript Worker） |
| `.github/` | 移动端仓库自身的 CI、发布流程、Issue 模板与 CODEOWNERS |
| `AGENTS.md`、`README.md`、`LICENSE`、`.gitignore` | 移动端仓库的说明、代理规则与许可 |

## 完整克隆与固定提交的关系

- 主仓库添加子模块时执行的是完整克隆（未加 `--depth` / `--single-branch`），
  因此 `mobile/` 内包含 `opencode-mobile` 的全部远程分支（如 `origin/islands-ui`、
  `origin/dev`、`origin/main`、`origin/official`）与完整提交历史。
- 主仓库的 gitlink 锁定移动仓 `main` 上的提交 `17ccdf84e1348c3c2dc6a0254b6c590fbf6673d3`。
  Android [v0.0.8](https://github.com/newbieQQ/opencode-mobile/releases/tag/v0.0.8) 和 v0.0.7 使用同一份源码。
  发布工作流在构建时写入版本名和版本码，v0.0.8 的版本码为 20，可从版本码 18 的 v0.0.7 升级。
  普通 `git submodule update` 只会检出这个锁定的提交，不会自动漂移到远端分支的最新提交。
- 需要更新主仓库记录的移动端版本时，在 `mobile/` 内检出目标提交（或拉取并切换分支），
  回到主仓库 `git add mobile` 并提交新的 gitlink。

## 常用操作

初始化 / 拉取子模块：

```sh
git submodule update --init --recursive -- mobile
```

更新到主仓库锁定的提交（不漂移）：

```sh
git submodule update -- mobile
```

在 `mobile/` 内开发并提交后，回主仓库更新子模块指针：

```sh
cd mobile
git checkout main
git pull
git add -A && git commit -m "..."
cd ..
git add mobile
git commit -m "chore(mobile): update mobile submodule"
```

多工作树交接：主工作树与另一工作树共用同一个 `opencode-mobile` 上游仓库，但各自记录
自己的 gitlink 提交。若在另一工作树中更新了 `mobile/` 指针，回到主工作树后执行
`git submodule update --init --recursive -- mobile` 即可检出该工作树锁定的提交；
不要在两个工作树中同时向同一个子模块检出目录写入。若某工作树尚未挂载子模块，同样执行
上述 `git submodule update --init --recursive -- mobile` 初始化即可。

## 主仓库工具链隔离

主仓库的 lint、格式化与打包工具链不扫描、不改写根级 `mobile/`：

- `.oxlintrc.json` 的 `ignorePatterns` 包含 `"mobile/**"`；
- `.prettierignore` 包含 `mobile/**`；
- `script/pack.ts` 在读取 / 改写各 `package.json` 版本号之前，会按主仓库根目录的相对路径
  排除 `mobile/` 下的所有 `package.json`（仅匹配根级 `mobile/` 前缀，不会误伤
  `packages/mobile/package.json` 或 `mobile-other/package.json` 这类路径）；
- 根目录 `package.json` 的 `workspaces` 不包含 `mobile/`。

## MYOC 发布与签名说明

- MYOC 硬规则：移动端（`mobile/`）与主仓的改动在推送到 `origin` 前，均须先合并到各自的 `main` 分支；移动端先合并并推送其 `main`，主仓再更新子模块指针、合并并推送到主仓 `main`。
- 桌面端与移动端均通过各自的受保护 GitHub Environment `myoc-release` 发布正式 GitHub Release：
  桌面端使用主仓库的 `.github/workflows/myoc-windows.yml`，移动端使用 `mobile/` 内的
  `.github/workflows/myoc-android.yml`。
- Android 正式签名依赖 `myoc-release` 的 Environment Secrets（`MYOC_KEYSTORE_BASE64`、
  `MYOC_KEYSTORE_PASSWORD`、可选 `MYOC_KEY_ALIAS` / `MYOC_KEY_PASSWORD`）以及
  Environment Variable `MYOC_KEYSTORE_CERT_SHA256`（锁定证书指纹，发布前会校验签名证书与之一致）。
- Android 覆盖升级要求长期保持同一签名证书、同一发布工作流，且 `versionCode`
  （取自 `github.run_number`）严格递增；轮换证书或更换工作流会导致已安装用户无法覆盖升级。
- Windows x64 试用包仅在 `main` 手动构建。示例命令为
  `gh workflow run myoc-windows.yml --ref main -f version=0.0.2 -f preview=true -f publish_release=false`。
  试用构建保留仓库规则检查、Windows 编译、版本核验和 SHA-256 校验文件生成，跳过全量 Clippy 和 Web 检查。
  从 Actions 下载 `MYOC-Windows-x64-preview`（保留 5 天），校验内层 `MYOC-V0.0.2-preview.<短提交号>-Windows-x64.zip`，
  解压到独立目录后运行 `opencode-desktop.exe`。试用包不创建标签或 Release，正式发布仍需通过全量检查。
- 主仓库的 `Latest` 专用于 MYOC Windows x64 稳定版。移动端在移动仓库发布。
  Windows 正式版使用签名的客户端内更新。密钥配置、首次升级、手动修复和重跑发布作业的说明见
  [MYOC Windows 客户端内更新](myoc-windows-updates.md)。
