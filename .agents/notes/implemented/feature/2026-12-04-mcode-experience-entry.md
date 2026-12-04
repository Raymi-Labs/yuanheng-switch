# Agent Note: Mcode 独立体验入口

Status: implemented

## Problem

用户需要在下载前了解 Mcode 的编程能力，以及安装后如何继续使用原有配置、账号余额和创作工具。

## Decision

工具栏、快捷面板和关于页共用一个[介绍弹窗](../../../../src/components/desktop/McodeExperienceDialog.tsx)。用户选择下载后，客户端使用系统浏览器打开已校验的 R2 或 GitHub 链接，固定入口由[品牌配置](../../../../src/config/yuanhengBrand.ts)维护。首次打开介绍时记录本地已读标记，入口长期保留。

## Alternatives considered

直接跳转官网可以少一次点击，但用户在离开客户端前看不到安装和配置共存说明。

借用客户端更新器原地替换会中断当前客户端的媒体创作和外部工具工作流。独立下载让用户选择何时安装，并保留这两个入口各自的用途。

## Consequences

官网可以调整安装包和版本，无需重新分发当前客户端。官网需要长期维护下载地址，介绍文案变更仍需随客户端发布。存储不可用时，本次运行仍记住已读状态，重启后可能再次显示未读点。

## 下载分发与回退

弹窗打开时读取 R2 的 Mcode 目录，按客户端构建目标选择安装包。主备 URL 均须精确匹配该版本和平台的预期文件。无法确定架构、请求超时或目录异常时，下载页和 GitHub 版本列表仍可用。落地页列出全部架构，浏览器能识别芯片时标记推荐项。

[手动交付工作流](../../../../.github/workflows/mcode-delivery.yml)绑定 Mcode 提交和本仓库 Core，核对三份 receipt 后发布独立的 mcode-v 标签，并显式设置 latest=false。复用桌面分发的 R2 条件写入以保护同名安装包。Mcode 安装包上限为 512 MiB；公开文件全部核验后才发布入口和目录。旧版本重试保留较新的目录。独立命名空间使 Mcode 不会触发 Meta API 自动更新。

签名、公证和公开域名读回需要正式工作流验证。Mcode 源仓库若为私有，需配置只读 MCODE_REPO_READ_TOKEN。桌面原生 HTTP 命令从固定 HTTPS 地址读取 downloads.json，无需桶级 CORS 权限。请求禁用重定向，超时为 5 秒，响应体上限为 64 KiB。
