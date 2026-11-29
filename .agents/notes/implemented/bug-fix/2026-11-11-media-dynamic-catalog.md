# Agent Note: 创作目录按模型家族刷新与视频参数保留

Status: implemented

## Problem

服务器分组已包含Seedance，但客户端profile只接受精确型号，刷新后仍丢弃。UI与Rust双层按固定尺寸/时长名单拒绝用户参数，部分视频payload还遗漏resolution和参考图。

## Decision

复用授权分组目录和真实令牌权限复验；profile按明确媒体家族/token识别新型号，保留已知默认值及Veo退役，文本模型不混入。进入页面、切换分组、窗口回焦重新读取，刷新模型读取当前组，刷新分组重取授权分组快照；无自动轮询目录。视频尺寸/比例、分辨率、时长改成格式校验与建议值，Seedance映射到metadata，统一视频与xAI传递参考图。图片既有实现不扩大。原账号/分组/单次提交/鉴权content下载保持。

## Alternatives considered

- 每加一个型号改白名单最快，但无法满足目录自动更新。
- 所有模型当视频会把文本模型混入且生成错误协议；限定媒体家族识别，不宣称任意未知协议自动适配。
- 删除校验但不改请求构造会无声丢参数，必须同时覆盖前端与原生payload。

## Testing

创作参数只在账号、分组与当前模型对应的参数已经恢复后展示和允许提交。分组目录回焦刷新期间，已编辑且与已选模型兼容的本机偏好仍可保存；收费生成继续等待权限和模型校验，不把本地偏好当作授权。测试逐次检查重开后的可编辑画质，不允许先呈现 auto 再变为 max；另用可控的分组请求验证刷新期间改画质后立刻关闭也能恢复。两项反例均先在旧实现失败，覆盖图片画质和快速切换视频时长的原有断言保留，不延长超时、不重发模型请求。

真实目录解析夹具含新Seedance且文本/Veo不出现；新型号与显式1080p/时长/参考图构造正确。组件刷新出现新型号且保持旧选择/参数；前后端格式校验一致。现有任务恢复、下载、单次提交回归通过。无收费生成，不发布或部署。

## Consequences

仅有字符串目录时，无法从不带媒体标识的别名推断协议；新协议仍需适配。参数放行不保证上游接受。新行为需编译客户端后使用，当前运行客户端不会因源码修改热更新。

## Verification

Frontend parameter regression and native catalog regression failed before the fix. After the fix: 38 native media tests, 79 frontend media/parameter/save tests, TypeScript and renderer build passed. Local HTTP catalog fixtures verify new Seedance visibility and text/Veo exclusion; payload tests check reference data, 1080p, duration and pixel-to-ratio normalization. Browser inspection with synthetic IPC confirmed Seedance selection and retention of 21:9/1080p/30 seconds after refresh. No paid generation or app installation was performed.

## Related notes

This supersedes exact model filtering in [catalog filtering](2026-11-09-media-group-catalog-filter.md) and video preset restrictions in [P1/P2](../../implemented/feature/2026-11-10-media-studio-p1-p2.md). Existing image options, authorization, saved records and content download remain. Video reference limits (16 files, 10 MiB each, 64 MiB total) are local resource protection, not claims about provider capabilities.


## 2026-11-30 网关视频规格与分组别名

账号模型接口提供第一版媒体规格后，可用精确模型 ID 识别视频及平台别名。同一名称在不同分组可有不同规格，提交时重新读取该账号的所选分组，复用同一条目校验参数并构造请求。表单已使用网关规格而提交时规格消失，需要刷新后重新选择。旧平台和没有规格的型号沿用已有媒体家族适配。

从模型名维护一张 H3 别名表会遗漏渠道新名称，也无法表达各分组时长与分辨率的差别。参考图入口、粘贴、从图片创建视频和原生数量检查共用目录约束。旧偏好和历史草稿缺少分辨率时取当前规格默认值，明确选择过的失效值保留并提示重新选择。

本地 HTTP 目录夹具覆盖 H3 与别名的授权查询、原生提交校验和实际 JSON 字段，另测参考图数组及字符串时长。组件回归覆盖旧偏好和提交到 IPC 的显式分辨率。macOS WebKit 加载实际创作组件、注入模拟目录，两个名称均隐藏上传按钮并展示 768P、2K。真实账号的付费生成未执行。
