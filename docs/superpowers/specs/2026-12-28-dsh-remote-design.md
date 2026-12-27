# MYOC 桌面内置 DSH Remote 管理插件

MYOC 原生桌面随应用提供 DSH Remote 管理。新用户无需下载插件或填写本地路径。用户可以从标题栏的 DSH、命令面板或 `/dsh-remote` 打开管理窗口，也可以从设置登录自建服务器，在插件管理中停用或重新启用。保留扫码配对、设备与 OpenTunnel 隧道管理以及危险操作确认。启动桌面时不自动开启远程访问。

## 方案选择

采用随 MYOC 维护的源码副本。以 [DSH Remote 的桌面插件 1.0.0](https://github.com/newbieQQ/ds-harness-remote/tree/835bec3d0929ce96d4a5cf1ce2967d25ef1d213e/opencode) 为起点，保留 MIT 声明，后续按需同步。另一个方案是在构建时从固定版本的 DSH 仓库提取文件，更新更集中，但会增加检出依赖。选择源码副本让 MYOC 能独立构建和发布。

## 交付与兼容

沿用桌面内置插件机制，限定 Windows、macOS 和 Linux，排除浏览器。保留 `dsh-remote-manager`、全局 `config` 和原系统凭据键。旧全局配置仍引用 `opencode-dsh-remote` 时，只加载内置版本，停用时也不回退到旧包。其他插件的冲突提示与信任规则不变。保留 MYOC 原有配对功能。

不改用户配置、外部仓库、移动端或服务端。使用隔离的桌面数据验证入口、设置和启停，核对原生与 Web 打包结果。验证不使用个人登录凭据，不变更真实设备、隧道或远程开关。
