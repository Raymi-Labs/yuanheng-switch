import i18n from "i18next";

// Only a known code selects guidance. Never interpolate a platform message,
// token name or account identifier into the dialog.
function tokenRule(code: string, hint: keyof typeof tokenHints, title: string) {
  const image = code.startsWith("IMAGE_TOKEN_");
  return [
    `${image ? "imageToken" : "token"}.${hint}`,
    new RegExp(`\\[${code}\\]`),
    image ? "imageTokens" : "tokens",
    title,
    image ? "管理图片令牌" : "管理统一令牌",
    hint,
  ] as const;
}

const tokenRules = [
  tokenRule("TOKEN_DISABLED", "disabled", "统一令牌已停用"),
  tokenRule("TOKEN_EXPIRED", "expired", "统一令牌已过期"),
  tokenRule("TOKEN_EXPIRY_CHECK", "clock", "按本机时间，统一令牌已过期"),
  tokenRule("TOKEN_QUOTA_EXHAUSTED", "quota", "统一令牌的独立额度已用完"),
  tokenRule("TOKEN_STATUS_INVALID", "invalid", "统一令牌状态异常"),
  tokenRule("TOKEN_DUPLICATE", "duplicate", "发现多枚同名统一令牌"),
  tokenRule("TOKEN_ROUTING_INVALID", "routing", "统一令牌路由配置无效"),
  tokenRule("IMAGE_TOKEN_DISABLED", "disabled", "图片令牌已停用"),
  tokenRule("IMAGE_TOKEN_EXPIRED", "expired", "图片令牌已过期"),
  tokenRule("IMAGE_TOKEN_EXPIRY_CHECK", "clock", "按本机时间，图片令牌已过期"),
  tokenRule("IMAGE_TOKEN_QUOTA_EXHAUSTED", "quota", "图片令牌的独立额度已用完"),
  tokenRule("IMAGE_TOKEN_STATUS_INVALID", "invalid", "图片令牌状态异常"),
] as const;

const tokenHints = {
  disabled: "如需继续使用，请重新启用这枚令牌，保存后重试。",
  expired: "请延长有效期或设为长期有效，保存后重试。",
  clock: "请先核对本机日期和时间。如果令牌确实已过期，请延长有效期后重试。",
  quota:
    "令牌额度与账号余额分开计算。请调高这枚令牌的额度或设为不限额度，保存后重试。",
  invalid:
    "请核对令牌状态、有效期和额度。如果信息正常但仍无法使用，请提交反馈。",
  duplicate: "请确认要使用的令牌，将其余同名令牌改名后重试。",
  routing:
    "请检查多分组路由，确保首个分组与令牌分组一致，移除重复项和自动分组后重试。",
};

// Classifications only produce prompts. They never authorize configuration writes.
const recoveryRules = [
  ...tokenRules,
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
    /\[TOKEN_DELETED\]|统一令牌已删除/,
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

export function recoveryTitle(rule: RecoveryRule) {
  return recoveryText(rule[0].replace(".", "_"), rule[3]);
}

export function tokenGuidance(ruleId?: string) {
  const rule = tokenRules.find(([id]) => id === ruleId);
  if (!rule) return;
  const hint = rule[5];
  return {
    action: rule[2],
    title: recoveryTitle(rule),
    location:
      rule[2] === "imageTokens"
        ? recoveryText(
            "imageTokenLocation",
            "请在令牌管理中找到对应图片分组的专用令牌，默认名称以「元衡图片 - 」开头。",
          )
        : recoveryText(
            "tokenLocation",
            "请在令牌管理中找到「元衡桌面端 - 统一令牌」。如果改过名，请按新名称查找。",
          ),
    hint: recoveryText(`tokenHint_${hint}`, tokenHints[hint]),
  };
}
