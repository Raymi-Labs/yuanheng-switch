import i18n from "i18next";

// Classifications only produce prompts. They never authorize configuration writes.
const recoveryRules = [
  [
    "core.port",
    /\[CORE_PORT_MISMATCH\]|Core 状态探测失败[^\n]*stage=http [^\n]*status=404\b/,
    "routes",
    "本地端口响应异常，请核对服务和端口",
    "检查端口",
  ],
  [
    "core.listener",
    /\[CORE_LISTENER\]/,
    "routes",
    "本地端口正在使用，服务身份未确认",
    "检查端口",
  ],
  [
    "core.pending",
    /\[CORE_STARTING\]/,
    "core",
    "本地服务进程仍在运行，但未通过连接检查",
    "检查并恢复",
  ],
  [
    "core.unknown",
    /\[CORE_UNCONFIRMED\]|Core 状态探测失败|本地模型路由启动失败|本地路由未就绪/,
    "core",
    "本地服务尚未就绪",
    "检查并恢复",
  ],
  [
    "voice.missing",
    /\[VOICE_CREDENTIAL\]|请先在连接诊断中选择支持声音模型的分组/,
    "voice",
    "声音服务尚未配置",
    "配置声音服务",
  ],
  [
    "credential.deleted",
    /统一令牌已删除/,
    "credentials",
    "统一令牌已删除",
    "恢复统一令牌",
  ],
  [
    "network.proxy",
    /network=proxy_tunnel\b/,
    "proxy",
    "无法连接出站代理",
    "检查代理",
  ],
  [
    "catalog.timeout",
    /(?:连接元衡模型接口失败|读取账号模型失败|读取分组模型失败)[^\n]*network=timeout\b/,
    "check",
    "读取模型目录超时，未重发模型请求",
    "重新检查",
  ],
  [
    "group.invalid",
    /\[GROUP_INVALID\]/,
    "feedback",
    "分组标识无效，请联系管理员核对",
    "反馈此问题",
  ],
  [
    "group.changed",
    /\[GROUP_CHANGED\]|不支持分组|分组的实时目录中|所选凭据分组已不可用|分组模型已变化/,
    "sync",
    "所选模型与当前分组不匹配",
    "同步模型目录",
  ],
  [
    "dsh.credential",
    /\[DSH_CREDENTIAL\]|DSH 托管凭据已被修改/,
    "tools",
    "DSH 凭据已变化，原配置已保留",
    "核对配置",
  ],
  [
    "dsh.desktop",
    /\[DSH_DESKTOP\]/,
    "tools",
    "DSH 桌面端的供应商或默认模型已变化",
    "核对配置",
  ],
  [
    "dsh.web",
    /\[DSH_WEB\]/,
    "tools",
    "DSH Web 的供应商或默认模型已变化",
    "核对配置",
  ],
  [
    "dsh.config",
    /\[DSH_(?:PENDING|HOME|READ)\]|DSH (?:配置已变化|托管供应商或默认模型已被修改|配置目录已变化|全局配置覆盖)/,
    "tools",
    "请核对 DSH 配置位置和托管设置",
    "核对配置",
  ],
  [
    "install.desktop",
    /\[TOOL_DESKTOP_ONLY\]/,
    "detect",
    "仅检测到 Claude Desktop，未找到 Claude Code 命令",
    "重新检测",
  ],
  [
    "install.missing",
    /\[TOOL_MISSING\]/,
    "detect",
    "当前环境未找到安装后的命令",
    "重新检测",
  ],
  [
    "install.broken",
    /\[TOOL_BROKEN\]/,
    "detect",
    "已找到命令，但版本检查未通过",
    "重新检测",
  ],
  [
    "install.wsl",
    /\[TOOL_WSL\]/,
    "detect",
    "请在所选 WSL 发行版中核对工具安装",
    "重新检测",
  ],
  [
    "desktop.restart",
    /Codex 已运行且本机绕过环境未确认/,
    "restart",
    "请保存当前任务，再重启 Codex",
    "重启并应用",
  ],
] as const;

export type RecoveryRule = (typeof recoveryRules)[number];
export type RecoveryAction = RecoveryRule[2];
export const recoveryEvent = "yuanheng:desktop-recovery";
export function classifyRecovery(message: string) {
  return recoveryRules.find(([, match]) => match.test(message));
}
export const recoveryText = (key: string, fallback: string) =>
  i18n.t(`recovery.${key}`, { defaultValue: fallback });
