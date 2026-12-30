import { recoveryText as tr } from "@/lib/desktopRecovery";
import { getFeedbackContext } from "@/lib/feedbackContext";
import { toast } from "@/lib/toast";
import { settingsApi } from "@/lib/api/settings";
import { extractErrorMessage } from "@/utils/errorUtils";
import type { YuanhengToolId } from "@/lib/api";
import { dt } from "./desktopI18n";
import type { ToolLifecyclePhase } from "@/lib/toolLifecycleState";

export function toolInstallLabel(phase?: ToolLifecyclePhase) {
  if (phase === "cancelling") return dt("正在停止安装…");
  return phase === "verifying" ? dt("正在验证安装…") : dt("正在安装，请稍候…");
}

export function showToolInstallError(
  error: unknown,
  tool?: string,
  redetect?: () => Promise<unknown>,
) {
  const { scope } = getFeedbackContext();
  const message = extractErrorMessage(error) || dt("安装失败");
  const needsNode = /\[(?:NODE|NPM)_RUNTIME_REQUIRED\]/.test(message);
  const verify = /\[TOOL_(?:MISSING|BROKEN|WSL|DESKTOP_ONLY)\]/.test(message);
  if (message.includes("[INSTALL_CANCELLED]")) {
    toast.info(dt("安装已停止；请先重新检测，取消不会回滚已写文件"));
    return;
  }
  const npm = message.includes("[NPM_RUNTIME_REQUIRED]");
  const headline = needsNode
    ? npm
      ? tr(
          "installNpm",
          "已找到 Node.js，但 npm 无法运行。请修复同一环境的 npm",
        )
      : tr("installNode", "未找到可用的 Node.js，请安装 Node.js LTS 后重新检测")
    : message;
  toast.error(headline, {
    feedbackTool: tool,
    feedbackSource: needsNode
      ? npm
        ? "install.npm"
        : "install.node"
      : "install",
    description:
      verify && tool === "claude" && !message.includes("[TOOL_DESKTOP_ONLY]")
        ? dt("Claude Code 是命令行工具，与 Claude Desktop 分开检测。")
        : undefined,
    duration: needsNode ? 15_000 : 8_000,
    action: needsNode
      ? {
          label: dt("下载 Node.js LTS"),
          onClick: () => {
            void settingsApi
              .openExternal("https://nodejs.org/en/download")
              .catch(() => {
                toast.error(dt("无法打开下载页，请手动访问 nodejs.org"));
              });
          },
        }
      : verify && redetect
        ? {
            label: dt("重新检测"),
            onClick: () => {
              if (getFeedbackContext().scope !== scope) return;
              void redetect().catch(() => toast.error(dt("检测失败，请重试")));
            },
          }
        : undefined,
  });
}

export function cliToolHint(cmd: string) {
  return dt(
    "这是命令行工具，安装后不会生成应用图标。点击“启动”即可在终端运行 {{cmd}}。",
    { cmd },
  );
}

export function showToolLaunchError(
  message: string,
  app: YuanhengToolId,
  command?: string,
) {
  const automationDenied = message.startsWith("[MACOS_TERMINAL_AUTOMATION]");
  // Bare codex would skip the managed session bridge and any selected speed.
  const manualCommand = automationDenied && app !== "codex" && command;
  toast.error(
    automationDenied
      ? dt(
          "macOS 未允许 Meta API 控制“终端”（-1743）。请在“系统设置 → 隐私与安全性 → 自动化”中开启权限。",
        )
      : message,
    {
      feedbackTool: app,
      feedbackSource: "launch",
      description: manualCommand
        ? dt("也可以直接打开系统终端，输入 {{cmd}} 启动。", {
            cmd: manualCommand,
          })
        : undefined,
    },
  );
}
