# 客户端下载分发与更新恢复

## 客户端

当前客户端下载器按固定优先级顺序试探：`https://meta-api.com/desktop/update/releases/{version}/{name}?origin=1`、`https://meta-api.vip/desktop/update/releases/{version}/{name}?origin=1`、R2、GitHub。每个探测最多读取 256 KiB，探测失败/超时再走下一源；进入下载后，既有断流续传与持续低速切源仍生效。仅识别当前项目固定命名的三平台包，并继续识别裸 `.com`/`.vip` URL、历史 GitHub 仓库及 R2 URL；不向备用源传递额外认证头。Tauri 更新清单端点也按 `.com`、`.vip`、GitHub 排序。代理继续采用现有用户设置、环境或系统代理。

连接 10 秒、响应或连续无数据 15 秒受限；连续 8 秒低于 128 KiB/s 且尚有备用源时切换。每源最多两次下载尝试，第二轮允许持续慢速但仍有数据的线路，整个操作最多 30 分钟，包上限 256 MiB。这里的连接限制不含试下载，试下载各自最多 6 秒。

切源/断流时在本次操作内通过 Range 续传，校验范围和总长度；服务器忽略 Range 返回 200 则从零重下。字节暂存在内存，不跨点击重试或程序重启持久化。完整包必须用原有 Tauri 公钥与该版本签名验证；签名失败丢弃字节再尝试另一源。Tauri 安装、退出清理和重启顺序保持不变，后端互斥防止重复安装。

小块择源不保证后续每秒都最快，也不代表国内三网/海外所有地区测速。速度改善需在实际用户网络独立验收。

## 2026-12-12 Meta API 更新主线与 Mcode 下载

桌面更新清单首选 `meta-api.com/desktop/update/latest.json`，`meta-api.vip` 和 GitHub 保留备用。固定版本资产的候选为 `.com?origin=1`、`.vip?origin=1`、R2、Raymi-Labs GitHub；客户端按该顺序探测，连接失败或探测超时继续下一个源。下载中原有有界 Range 续传、慢速切换与 minisign 公钥/版本签名校验继续执行，签名成功前不交给 Tauri 安装器。

Mcode 目录命令首先请求 `https://meta-api.com/mcode/downloads.json`，仅接受 HTTP 200、64 KiB 内 JSON 和完整的三平台白名单目录；禁止重定向，以避免未部署 Nginx 时把 SPA HTML 当成成功目录。失败后请求 R2 的 `downloads.json`。返回对象携带成功来源，前端只有在 `.com` 来源通过目录校验后才生成 `.com/mcode/releases/...` 主链接；R2 回退仍以 R2 为主并保留 GitHub 备用。目录兼容 Mcode v0.3.7 的精确 R2 `url` 字段，并新增白名单 `directUrl`。

[Mcode Nginx 片段](../../deploy/nginx/mcode-download-location.conf)需分别合并到 `meta-api.com` 与 `meta-api.vip` 的 HTTPS server 后才会启用官网代理。其 `/mcode` 与目录请求禁止缓存，`/mcode/releases/` 使用关闭 buffering 的 Range 流式代理。此仓库修改不代表生产 Nginx 已更新；上线后需独立检查两个域名的目录来源、200、Range 206、包摘要和长时间传输。

## 源站缓存头

2026-10-12 检查发现版本包同时带 `public, max-age=31536000, immutable` 与 `no-store, no-cache...`。前者来自应用，后者来自源站 Nginx 通用代理 location。将 [下载专用 location](../../deploy/nginx/desktop-download-location.conf) 合并到实际 HTTPS server，可使下载包保留应用的缓存头，错误响应仍保留 `no-store`。该片段依赖现有 `nan_cluster` upstream，不是独立完整 Nginx 配置。

只读取 `/desktop/update/releases/` 的版本化公开文件；更新清单、上传接口、认证和 API 不迁移到此 location。先备份并记录现有配置 SHA-256，在副本合并后执行 `nginx -t -c <候选主配置>`；获准上线时再次核对旧配置摘要，替换后 `nginx -t`，再平滑 reload。失败恢复原文件；验证 200、206、HEAD、404、最新清单和正常 API，再保留备份。

上线后的成功响应应只有一套长期缓存策略，错误响应不能被长期缓存。验证实际公网响应，不能只验证 `localhost`。若入口中转层也添加禁止缓存头，需要在那里作相同范围的修复。

修复响应头不会自动产生 CDN 节点。本片段没有启用磁盘代理缓存，也不代表首次下载已经提速；面向国内与海外的下载 CDN/缓存中转仍应根据各地实测选择，在版本文件上传、签名及哈希校验通过后才发布更新清单。原域名路径可保留，旧客户端从服务器调整中受益。

## 验收

`cargo test --manifest-path src-tauri/Cargo.toml --lib services::update_download` 使用本地 HTTP 服务器验证故障恢复。可单独运行被忽略的 `live_signed_release_download` 测试，下载并校验当前公开正式版，但不执行安装或修改凭据。


## 2026-10-12 生产验收记录

用户单独授权后，源站已备份原配置并平滑重载；公网成功包只有一套长期缓存头，HEAD/206 正常，404、更新清单、API 状态继续禁止缓存。没有新增 CDN、修改 DNS 或变更业务部署。

本机镜像整包下载仍出现 60 秒只到约 1.8 MB 的慢速；源站自身读完整 23 MB 文件约 0.14–0.18 秒，源站绕公网入口中转下载则约 28 KB/s。说明缓存规则已修复，但还需要检查入口中转或网络链路；不能将缓存头正确等同为首次安装速度已经恢复。

### 入口与用户侧路径复核

当日 15:26 UTC 起复核，公开 DNS 的 `meta-api.vip` 仍指向 `154.44.1.123`；用户提供密钥的腾讯云硅谷服务器是 `170.106.186.141`，两者不是同一台服务器。以下请求使用同一 v0.1.74 Apple Silicon DMG（23,184,732 字节）；服务器侧使用 `--resolve` 固定目标，保留正常域名、SNI 与证书验证。

| 发起位置与路径 | 实测结果 |
| --- | --- |
| 腾讯云 → 源站 | 完整包 1.60 秒，约 14.49 MB/s |
| 腾讯云 → 本机 Nginx → 源站 | 完整包 1.61 秒，约 14.42 MB/s |
| 源站 → 腾讯云入口 → 源站 | 完整包 6.66 秒，约 3.48 MB/s |
| 源站 → 当前公网入口 | 请求 1 MiB 分段，25 秒仅收到 818,611 字节，约 32.7 KB/s，超时 |
| 腾讯云 → 当前公网入口 | 请求 1 MiB 分段，25 秒仅收到 863,668 字节，约 34.5 KB/s，超时 |
| Mac → 腾讯云入口，未显式使用 HTTP 代理 | 请求整包，30 秒仅收到 531,944 字节，约 17.7 KB/s，超时 |
| Mac → 现有系统 HTTP 代理 → 腾讯云入口 | 请求 1 MiB 分段，20 秒仅收到 347,571 字节，约 17.4 KB/s，超时 |
| Mac → GitHub Release | 请求整包，25 秒收到 19,595,264 字节，约 0.78 MB/s，超时 |

Mac 的“未显式使用 HTTP 代理”测试不排除系统隧道接管，不能称为国内裸连测速。这里 MB/KB 使用十进制单位；分段与整包大小不同，不能把速度比值当作全量迁移的加速承诺。

腾讯云现有 Nginx 回源、HTTPS 证书、完整下载、Windows `206` 分段、更新清单、API 状态与缺失文件 `404` 均通过检查；未发现 Nginx `limit_rate` / `proxy_limit_rate` 或本机流控队列限速，资源与网卡丢包计数未见异常。没有因此证明供应商带宽上限，也没有验证所有地区、运营商和高峰时段。

现有公网入口路径的低吞吐已从两个独立服务器复现，但 Mac 到腾讯云也慢，不能仅凭服务器之间测速就切换全站入口。客户端择源继续复用官方镜像与 GitHub；首次安装的后续工作是独立验证下载域名/CDN 的国内与海外路径，再决定迁移，避免同时影响 API/SSE。本次复核没有修改 DNS、腾讯云配置或新增 CDN。

## 2026-10-13 R2 下载实测

用户授权操作已登录的 Cloudflare 后，创建专用标准存储桶 `yuanheng-desktop-downloads`（APAC），上传公开 v0.1.76 Apple Silicon 更新包，连接独立自定义域 `download.meta-api.vip`，最低 TLS 1.2。仅此新域名服务测试文件；现有 `meta-api.vip` 解析、正式更新清单、客户端择源和发布流水线没有切换到 R2。公共开发地址 `r2.dev` 未启用；它不支持 CDN 缓存，不能代表此方案的分发性能，见 [Cloudflare R2 缓存文档](https://developers.cloudflare.com/cache/interaction-cloudflare-products/r2/)。

测试对象：[v0.1.76 ARM 更新包](https://download.meta-api.vip/desktop/update/releases/0.1.76/YuanHeng.Desktop_0.1.76_aarch64.app.tar.gz)，22,997,740 字节，SHA-256 `7c5369fc45331627de95bf05bb85b177e5bfeeaa1d272d568431784135b71bb6`，与 GitHub Release API 的资产摘要一致。这是更新归档，不是首次安装用的 DMG。

2026-10-13 00:48–00:52（北京时间）使用 curl 单连接请求同一完整文件，连接上限 8 秒、每次请求上限 25 秒。每个发起位置依次测试 R2 两次、原入口、GitHub 和 Range；第一轮不同位置并行执行，随后 Mac 单独复测，排除它们同时请求原入口的影响。MB/KB 均为十进制单位。

| 发起位置 | R2 首次观测 | R2 再次请求 | 同轮原入口 | GitHub |
| --- | --- | --- | --- | --- |
| Mac 当前网络 | MISS，6.93 秒，3.32 MB/s | HIT，4.83 秒，4.76 MB/s | 25 秒收到 1.77 MB，70.9 KB/s，超时 | 本轮 TLS 建连失败 |
| 腾讯云硅谷 | MISS，1.61 秒，14.32 MB/s | MISS，1.78 秒，12.90 MB/s | 25 秒收到 1.96 MB，78.5 KB/s，超时 | 1.21 秒，19.00 MB/s |
| 美国源站 | MISS，3.25 秒，7.07 MB/s | HIT，0.66 秒，34.76 MB/s | 25 秒收到 1.90 MB，75.8 KB/s，超时 | 0.62 秒，37.14 MB/s |
| Mac 单独复测 | HIT，3.24 秒，7.10 MB/s | HIT，3.02 秒，7.61 MB/s | 25 秒收到 1.54 MB，61.7 KB/s，超时 | 3.73 秒，6.16 MB/s |

缓存状态来自 `CF-Cache-Status`，重复请求不一定命中相同节点。Mac 命中 NRT，腾讯云请求先后落在 SEA/ATL/PDX，源站请求落在 YYZ/ATL；不能将“第二次请求”一律称为热缓存。Mac 的 curl 没有显式 HTTP 代理，但目标解析为 `198.18.*`，且系统 HTTP 代理已开启，仍属于现有代理/TUN 网络，不能作为中国大陆三网直连数据。

8 次 R2 整包下载均为 HTTP 200、完整字节数及 SHA-256 一致；四轮 `Range: bytes=100000-199999` 均为 HTTP 206、长度 100,000、总长正确，分段摘要也与原文件对应字节一致。成功包实际返回 `Cache-Control: max-age=14400`，已观测 MISS → HIT 和递增 Age；缺失文件为 404 / DYNAMIC。此次没有安装客户端，也没有创建新的 API 密钥或购买套餐。

此结果支持把 R2/CDN 作为正式下载源的候选，同时保留 GitHub；不证明 R2 在所有地区都比 GitHub 快。切换前仍需补齐国内直连、高峰期验证和所有平台安装包/签名的自动同步，并核对版本包长期缓存、清单不缓存及 404 策略。当前客户端只识别原官方镜像/GitHub 地址；直接将清单改成新主机会回到 Tauri 单源下载，必须先保留原路径的兼容跳转或明确扩展官方地址识别，验证切源和签名流程后再上线。不能修改全站 ServerAddress 来替代独立下载域名配置。

## R2 正式接入代码与上线步骤

2026-10-13：正式入口已启用 R2 临时跳转，长期桶级凭据已保存到 GitHub Actions Secrets。现有 12 版历史资产回填和当前 v0.1.76 的完整自动分发流程均已在 GitHub Actions 验证成功；v0.1.77 通过恢复流程完成 R2 校验后，已解除临时排除；后续版本统一使用新分发工作流。

[下载分发工作流](../../.github/workflows/desktop-delivery.yml) 可由 Desktop Release 复用，也可手动指定已发布的正式版本重试。它与原镜像共用 `desktop-update-mirror` 并发组，先执行 [R2 同步](../../scripts/sync-desktop-r2.py)，成功后才执行原平台镜像及 latest 发布。代码从工作流对应 ref 读取；重试现有版本时选择包含新流程的 `main`，不能改写旧标签。R2 缺少凭据或上传失败时停止，不悄悄退回旧发布顺序。

仓库需要 `R2_ACCOUNT_ID` Actions Variable，以及 `R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY` Actions Secrets。凭据仅授予 `yuanheng-desktop-downloads` 的对象读写权限，不能复用生产备份桶凭据。既有 `DESKTOP_UPDATE_PUBLISH_URL`、`DESKTOP_UPDATE_PUBLISH_TOKEN` 继续用于平台发布。同步使用固定版本的 boto3，在隔离环境安装，不修改客户端依赖。

同步前核对 GitHub Release 的正式状态、九个完整资产、大小、SHA-256、三个平台的清单地址及签名文件一致性；任何一项失败都不写入 R2。八个版本文件以条件写入发布，已有对象必须先逐字节摘要核对，仅允许内容相同的缓存元数据更新。每个对象都通过自定义域整包下载并再次核对 SHA-256。R2 只存版本文件并设置一年 immutable 缓存，`latest.json` 仍由平台发布并禁止缓存。签名真伪最终继续由原客户端公钥验证。

新下载器仅对精确匹配的 R2、旧镜像、GitHub 官方更新地址构造 R2/GitHub 两个候选；未知地址继续使用 Tauri 原行为。不携带额外认证头跨源请求，切源、Range、整体时间限制和完整签名检查保持原协议。择源结果取决于用户线路，并非强制每次都走 R2。

[R2 跳转 location](../../deploy/nginx/desktop-r2-download-location.conf) 是原下载 location 的替代项，不能同时加载。启用前必须确认其覆盖的源站版本文件都已在 R2 校验，且新发布流程已具备自动上传权限。只对实际存在的标准版本安装包/签名的 GET、HEAD 返回 `302` 和 `Cache-Control: no-store`，正文由 R2 传输。未知/缺失文件及其他方法仍交给应用处理。`?origin=1` 是公开只读诊断入口，用于平台镜像核对本地文件；它不改变上传认证。清单、下载目录 JSON、API/SSE 与 ServerAddress 不变。

上线时备份原 Nginx 文件，核对准备配置时记录的 SHA-256、`nginx -t` 后平滑重载。验证旧链接跳转、R2 整包及 206、`origin=1` 本地文件、缺失文件 404、清单/目录不缓存和正常 API。回滚恢复原 [下载 location](../../deploy/nginx/desktop-download-location.conf) 并重新校验/重载；本地安装包保留，不在这次迁移中清理。

准备阶段已验证：10 项 R2 离线测试、6 项镜像测试、11 项下载器测试、actionlint；真实 v0.1.76 九个资产和三平台清单/签名匹配；新下载器完整下载及签名校验 4.39 秒（未安装）；源站隔离 Nginx 实例的 8 项路由检查与完整候选配置 `nginx -t`。隔离路由测试的 origin 由固定响应模拟，不代表正式 API 的线上验收。

历史回填使用 [Backfill R2 desktop assets](../../.github/workflows/backfill-desktop-r2.yml)，输入正式版本 JSON 数组；最多两个版本并行，各自复用相同完整性校验，只写 R2，不更新平台或 latest。已有对象按条件写入并验证摘要，失败 job 可以单独重试。本机初次回填遇到 GitHub/TLS 和 HTTP/2 网络错误，迁移改由 GitHub Runner 执行；公网校验使用 HTTP/1.1 并对只读请求进行有上限的重试。

## 2026-10-13 正式迁移验收

- [历史回填 run 38286566279](https://github.com/nanashiwang/yuanheng-switch/actions/runs/38286566279)：12 个正式版本、96 个文件均通过 R2 写入与公开整包 SHA-256 校验；源站对应文件摘要也逐一与 GitHub 一致。
- [完整分发 run 38287449925](https://github.com/nanashiwang/yuanheng-switch/actions/runs/38287449925)：v0.1.76 的 R2 校验、平台镜像和 latest 更新全部成功。原平台保存清单时自动执行既有保留策略，移除了源站最旧 v0.1.61；R2 保留该版文件，本次未额外发起清理。
- 北京时间 02:00 源站备份为 `/var/backups/nginx/newapi-before-r2-20261012T180022Z.conf`，通过文件摘要门禁和 `nginx -t` 后平滑重载，Nginx active。为兼容并行的旧发布任务，最初临时排除 v0.1.77；恢复 run 38289621669 的 R2 步骤通过且新镜像使用 `origin=1` 后，北京时间 02:19 解除排除并再次校验/平滑重载。最终配置 SHA-256 为 `8a30a36c04be41d28ef3b8b2a45c5675103b111557945bfd73c59ddb80a8eeaa`。
- v0.1.76 的八个旧下载链接全部实测 `302 → 200`，最终主机为 `download.meta-api.vip`，字节数和 SHA-256 一致；五个二进制文件的精确 Range 校验通过。ARM DMG 的 `origin=1` 分段仍读源站且内容一致。
- 缺失文件 404 / no-store；更新清单、下载目录和 `/api/status` 为 200 JSON 且仍禁止缓存。浏览器点击官网 ARM 下载按钮实际取得 23,199,909 字节 DMG，SHA-256 一致，未安装。
- 切换后通过原公开下载入口复测同一 22,997,740 字节更新包：腾讯云硅谷 1.24 秒，美国源站 1.06 秒，均为 Cloudflare HIT、完整 SHA-256 一致。此前相同入口在两处均为每秒几十 KB 并超时；该对照确认大文件已绕过原慢速中转。
- 本机两路并行验收时，五个约 18–24 MB 二进制文件完整下载为 18.7–33.2 秒；当前代理/TUN 路线存在波动，不使用先前 3 秒采样作固定承诺。新对象返回一年 immutable；最初 UI 测试对象在旧边缘缓存到期前仍可能显示 4 小时缓存头，内容摘要未变化。

首次回填改由 GitHub Runner 完成后，已删除本地临时 R2 凭据；后续通过 Actions 加密 Secrets 注入。

### 客户端真实请求与旧版兼容

v0.1.77 的 [收尾恢复 run 38289621669](https://github.com/nanashiwang/yuanheng-switch/actions/runs/38289621669) 已完整成功，公开 latest/downloads 均为 0.1.77，正常 API 与缓存边界保持。该版 ARM 包经旧链接完整下载 7.63 秒，SHA-256、精确 Range 和 `origin=1` 比对均通过。

可选 `live_signed_release_download` 使用正式 `YuanHeng-Desktop-Updater` User-Agent、相同 reqwest 下载核心和原更新公钥。设置 `YUANHENG_SMOKE_SOURCE=direct` 可隔离新入口直链；设置为 `r2` 可隔离 R2；设置为 `legacy-mirror` 可复现旧版原链接跳转；不设置则验证正常择源。前两种分别完整下载并验签 v0.1.77 的 22,994,265 字节包，耗时 7.25 秒、9.12 秒，均未安装。这样避免双源 smoke 由 GitHub 成功而掩盖 R2 自身问题。

独立 Python urllib/3.9 的 HEAD 曾被 Cloudflare 返回 1010；curl、官网浏览器、无 UA reqwest，以及正式客户端 UA 的上述两条完整下载链均通过。该观测没有作为修改 WAF 的理由，也不能从检测脚本的 HEAD 失败推断客户端受阻。

### v0.1.78 自动发布闭环

[正式发布 run 38290472809](https://github.com/nanashiwang/yuanheng-switch/actions/runs/38290472809) 已全部成功：三平台构建、签名检查、集中发布九个 GitHub 资产，以及 R2 校验后发布平台镜像/latest。版本标签保持在 `2c829a0f23a4ee63925463ab4a38f9ca4cfea94e`；后续原生 smoke 与验收记录的补充不改写标签。

北京时间 03:20 后独立公网验收：八个旧链接均为 `302 → R2 200`，完整大小及 SHA-256 与 GitHub 一致；五个二进制文件的精确 Range、ARM 包 `origin=1` 本地读取均通过。新对象统一返回一年 immutable；404、latest/downloads JSON 和 API 状态仍禁止缓存。官网与两份清单均为 0.1.78；六个平台别名、签名、两种公告字段，以及三个安装包的文件名、大小与路径均对应正式 Release。

本机当前网络的五个整包下载为 2.39–4.05 秒（两路并行验收）；R2 单源原生 smoke 使用正式 UA 完整下载 22,995,885 字节并通过原公钥验签，用时 2.39 秒，未安装。首次 smoke 在获取原域名 latest 清单时出现一次 10 秒连接超时，重试原命令通过；大文件已绕过慢速入口，小清单与正常 API 仍使用原有链路，这次迁移不证明全站连接波动已解决。上述测试仍不是国内三网直连结果。

浏览器实际点击官网 Apple 芯片下载按钮，得到 23,200,777 字节 DMG，SHA-256 与 GitHub 资产一致，未安装；Cloudflare 控制台同时确认 v0.1.78 的八个对象已自动同步。


## 2026-10-17 新入口参与下载择优

v0.1.94 当时精确官方更新 URL 构造新入口 `?origin=1`、R2、GitHub 三个候选。2026-12-12 的当前候选顺序升级为 `.com?origin=1`、`.vip?origin=1`、R2、GitHub，并按优先级顺序探测；下载阶段仍保留 HTTP 不可用时有效前缀续传，以及 416、错误范围和签名失败时重置的原规则。旧客户端仍通过服务器保留的原地址兼容。

同日对 v0.1.93 的 23,416,225 字节 ARM DMG 测量：本机 Wi-Fi 路径新入口三次 3.195–3.459 秒；R2 成功样本 7.393–25.449 秒且另两次空回复。腾讯云硅谷观察点新入口 1.348–1.518 秒，R2 2.770–9.067 秒。成功下载均验证同一 SHA-256。系统代理路径两源都存在失败，因此客户端继续遵从用户代理，不能用该小样本承诺三网/高峰性能，也不把下载选路与模型 API 选路混为一谈。

官网在 newapi 的下载页使用直链主按钮及 R2/GitHub 手动备用；只有精确官方稳定版安装包能推导备用地址，保留其他 ServerAddress。官网代码发布与应用部署另行验收。首次升级到 v0.1.94 仍由旧客户端下载，三源用于升级后的后续更新。
