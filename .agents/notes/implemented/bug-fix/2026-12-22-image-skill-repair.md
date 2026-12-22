# Agent Note: 在原操作位修复当前工具的图片技能

Status: implemented

## Problem

已启用的图片技能副本内容变化时，状态和普通更新都会拒绝覆盖。用户看到更新图片连接，校验却与分组无关，手工搬目录容易动错工具。

## Existing capabilities and impact

[图像卡片](../../../../src/components/desktop/ImagegenCapabilityCard.tsx)通过工具状态展示错误。[技能服务](../../../../src-tauri/src/services/skill/builtin_imagegen.rs)已校验共享源、应用绑定与文件树。与[多应用技能](../../implemented/feature/2026-10-23-multi-app-image-skill.md)和[自动安装](../../implemented/feature/2026-10-23-automatic-image-skill.md)部分重叠，保留自动更新保护和每工具隔离。分组、福利路由、创作页与模型选择笔记不涉及本地文件恢复。

## Decision

[状态查询](../../../../src-tauri/src/commands/yuanheng/imagegen.rs)仅在受管副本内容不一致且绑定有效时返回 repairable。卡片将「更新能力」替换为「备份并修复」，隐藏易误点的连接更新按钮。[修复命令](../../../../src-tauri/src/commands/skill_imagegen.rs)只接收工具名，在生命周期锁内复核记录、启用状态、目录、绑定和共享源摘要。先准备和校验新副本，再将完整旧目录移到配置目录的 imagegen-backups 下，最后放入新副本。沿用已有图片连接并重新同步当前目标，不创建令牌。Codex CLI 和桌面沿用共享副本。

后台和普通安装仍拒绝替换修改过的内容。未托管、绑定缺失或异常、存在链接或隐藏文件、共享源不可信均不授予修复权限。修复使用当前已安装且通过校验的共享版本，升级仍走原安装流程。

## Alternatives considered

- 自动覆盖可以省去点击，但会在启动时擅自更改本地文件。
- 增加单独入口或弹窗会让用户判断该更新哪个对象。普通安装还可能被其他工具的修改阻塞。

## Consequences

原件保留在技能扫描和卸载备份清理范围外，按目标、时间和随机标识区分，没有自动清理策略。跨卷或文件占用导致备份失败时保留原件。放入新目录失败时尝试还原，若原路径被占用则保留备份并报告位置。文件修复成功后连接同步仍可能独立失败。

## Verification

- Rust 图像相关 64 项测试通过，覆盖备份失败、替换失败回滚、重复点击、其他工具修改不受影响、绑定与共享源异常，以及原分组恢复就绪。
- 前端卡片、查询、IPC 和多语言共 39 项测试通过，验证单击、失败保留入口、无额外配置调用和错误文本无法自行授权。类型及格式检查通过。
- 临时目录与合成连接验证，未在 Windows 真机、签名安装包或真实付费生成环境验收。
