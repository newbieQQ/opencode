# 移动端（Mobile）子模块

## 定位

`mobile/` 是本项目的**移动端（Mobile）** Git 子模块目录，完整挂载自
`https://github.com/newbieQQ/opencode-mobile`，默认跟踪 `islands-ui` 分支。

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
- 主仓库的 gitlink 锁定的是某个具体 commit SHA（当前为
  `b6317c63ddbf2489a364c72d1cc87ecb6bd49378`，位于 `islands-ui` 分支）。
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
git checkout islands-ui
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
