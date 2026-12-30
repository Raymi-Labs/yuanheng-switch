# Agent Note: macOS 系统终端启动与命令行工具指引

Status: implemented

## Problem

v0.3.10 的用户安装 Hermes 后，在工作台点击「启动」收到 Terminal.app 的 Apple 事件授权错误 `-1743`。安装的是命令行工具，用户在「应用程序」中也找不到独立图标。此时重复安装无法改变 macOS 自动化授权状态。

原先的系统终端入口依赖 AppleScript。应用配置缺少 Apple 事件用途说明和签名权限，用户也可能主动拒绝控制终端。即使终端能打开，新安装的命令目录也可能还没有加入当前 PATH。按进程编号命名的临时脚本和同一供应商的配置可能被下一次启动覆盖，成功执行 `exec` 还会跳过退出清理。

## Existing capabilities and impact

[工作台](../../../../src/components/desktop/FocusToolCard.tsx)和[工具管理](../../../../src/components/desktop/ToolSetupGrid.tsx)已有命令行工具分类、命令映射、工作目录及安装验证。[工具启动](../../../../src-tauri/src/commands/misc.rs)、[Hermes 控制面板](../../../../src-tauri/src/commands/hermes.rs)、供应商终端和[会话恢复](../../../../src-tauri/src/session_manager/terminal/mod.rs)都可以复用现有终端选择和命令转义。配置、账号、计费和 Codex 会话桥接各自保留原有检查。

## Decision

- macOS 系统终端通过 `/usr/bin/open -b com.apple.Terminal` 打开一次性 `.command` 文件。提交打开请求失败才回退到已有 AppleScript。系统接受请求后不重复派发，避免意外执行两次。工具启动和供应商终端仍优先使用用户选择的第三方终端。
- [用途说明](../../../../src-tauri/Info.plist)与[签名权限](../../../../src-tauri/Entitlements.plist)供 iTerm2、Ghostty 及 AppleScript 回退使用。识别 `-1743` 后提供系统设置路径。用户的授权选择保持不变。
- 用 tempfile 为每次调用独立创建脚本和配置，关闭写句柄后交给终端。打开失败由 Rust 删除。Unix 脚本仅当前用户可读写和执行，开始执行即删除自身。供应商配置权限为 0600，工具退出后、切换交互式 Shell 之前删除，异常退出保留 EXIT 清理。Windows 仍由批处理负责启动和清理。
- Unix 启动工具时最多等三秒获取登录 Shell 的命令路径，只接受名称匹配的可执行绝对路径，保留软链接入口。超时或找不到时查已有安装目录，包括 `~/.local/bin`。将找到的目录放在该次启动的 PATH 首位。找不到路径时保留在终端按名称查找的机会。
- 两处卡片、安装完成提示及[帮助](../../../../src/components/desktop/HelpDrawer.tsx)解释图标和终端命令。[错误提示](../../../../src/components/desktop/toolInstallFeedback.ts)只在系统终端自动化授权失败时给出手动启动建议。凭据、分组和模型错误继续显示原有修复入口。直接运行 codex 会跳过会话桥接与本次速度设置，因此不提供该替代操作。

## Alternatives considered

- 只补齐签名权限和用途说明。改动集中，第三方终端也可受益。但系统终端仍会在用户拒绝自动化时失败。
- 所有终端一律使用打开文档的方式。可以省去 AppleScript，但会丢失现有 iTerm2 新标签和 Ghostty 已运行时新建窗口的行为。
- 给 Hermes 创建独立应用快捷方式。方便系统搜索，但会增加签名和卸载成本，还可能与同名桌面产品混淆。保留元衡内的启动入口和命令提示更符合当前安装内容。

## Consequences

默认系统终端可以在不发送自动化命令的情况下启动。每次启动使用独立文件，代价是终端可能回显临时文件路径。系统接收打开请求只表示已派发，无法确认第三方终端最终执行了命令。若终端接收后未执行脚本，临时文件仍可能留到系统清理。若遇到此类反馈，应先核对终端和系统事件，再考虑增加启动回执。

## Verification

- 本机 macOS 26.5 单独运行 `terminal_launch_services_executes_hermes_fixture`，通过真实 Terminal.app 执行模拟的 `hermes dashboard`，核对含空格及单引号的目录、参数、PATH、工作目录和脚本自删。默认测试跳过打开图形窗口。
- Rust 全量测试通过 2,977 项，覆盖脚本隔离、失败清理、配置在 exec 前删除、路径与软链接识别、AppleScript 回退和授权错误。前端 190 个文件共 1,486 项通过，包括安装与启动提示、预检失败不引导手动启动及四种译文的键和占位符检查。
- 本机没有安装真实 Hermes。上述测试不覆盖真实用户账号、iTerm2 权限弹窗或签名安装包首次启动。签名、公证及安装包检查由现有 [Desktop Release](../../../../.github/workflows/release.yml) 完成。
