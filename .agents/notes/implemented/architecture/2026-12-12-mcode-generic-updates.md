# Agent Note: Mcode 使用 R2 Generic 自动更新源

Status: implemented

## Problem

Mcode 的 R2 下载页提供三平台安装包，但桌面端内置的更新检查需要 electron-updater 清单与平台更新载荷。只发布 DMG/EXE 无法完成 macOS 与 Windows 的应用内检查、下载和重启更新。

## Decision

Mcode 构建通过 `MCODE_DESKTOP_UPDATE_FEED_URL` 设置 electron-builder Generic 更新源；缺失或空白值保留 GitHub 更新配置和 mock fallback，配置值先验证为无空白、HTTPS 且具有 hostname 的 URL，再去除末尾斜线。预览构建不生成更新源。T3 桌面更新器将 `app-update.yml` 中 `provider: generic` 与受管 feed 一样处理 release notes，避免 releaseName 与版本不匹配时丢弃该 feed 的说明。

Mcode 交付工作流检查每个 macOS DMG、ZIP、ZIP blockmap 与 `latest-mac.yml`，并检查 Windows EXE、EXE blockmap 与 `latest.yml`；签名 macOS DMG 和 ZIP 中解出的 app 均验证 Developer ID、签名、票据及 Generic feed 配置。GitHub Release 与 R2 版本目录包含 11 个不可变文件：三种安装器、三份 SHA-256 文件、两个 macOS ZIP 和三个 blockmap。每个构建收据同时绑定安装器元数据与该平台全部文件的大小和 SHA-256。

同步脚本从已核验的 ZIP/EXE 流式计算 SHA-512，并生成 `mcode/update/latest-mac.yml` 与 `mcode/update/latest.yml`。它先校验 Release 全部资产，再逐个写入并公开校验不可变对象；仅在 downloads 与两份更新清单没有更高版本时，才以 `no-cache, no-store, must-revalidate` 发布两份 YAML、下载页和 downloads.json。官网目录仍只列三种安装器。

Mcode 更新分发与 [YuanHeng 桌面 R2 安装包](2026-10-13-r2-desktop-delivery.md)部分共用不可变对象校验和先资产后指针的发布原则；两者保持独立的构建、收据和清单契约。

## Alternatives considered

- 继续只发布 DMG/EXE 并复用下载目录：electron-updater 还需要版本清单、macOS ZIP 和差分 blockmap，安装器页面不能代替这些文件。
- 只生成下载页 `downloads.json`：桌面端更新器直接读取 app-update.yml 指定的 Generic feed，不会将下载目录清单解释为更新 manifest。
- 使用 GitHub provider 作为 Mcode 的唯一 feed：更新载荷会绕过指定的 `download.meta-api.vip/mcode/update` R2 更新入口。

## Verification

R2 与桌面交付回归共 28 项通过；工作流 YAML 可解析。T3 构建配置 lint/type 检查、desktop TypeScript 检查通过；指定的两个桌面测试文件共 65 项通过。由同步脚本实际生成的两个更新清单均由 T3 `parseUpdateManifest` 解析，macOS 含 arm64/x64 两个文件，Windows 含 x64 一个文件，均保留对应版本化相对 URL。真实签名构建、GitHub Release、R2 上传及公网更新尚未由本地测试执行。

## Consequences

每个版本的 R2 更新载荷与安装器共用一个版本目录；manifest 更新受版本递增检查保护，公开校验失败时不会发布下载页指针。R2 每版增加 11 个不可变对象，macOS 自动更新载荷由 ZIP 提供，用户下载页仍展示三种安装器。
