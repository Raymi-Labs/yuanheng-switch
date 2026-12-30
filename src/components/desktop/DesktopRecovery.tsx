import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  getFeedbackContext,
  subscribeFeedbackContext,
} from "@/lib/feedbackContext";
import {
  recoveryEvent,
  recoveryText as tr,
  tokenGuidance,
  type RecoveryAction,
} from "@/lib/desktopRecovery";
import { yuanhengApi } from "@/lib/api";
import { yuanhengKeys, useRefreshYuanheng } from "@/lib/query/yuanheng";
import { toast } from "@/lib/toast";
import { extractErrorMessage } from "@/utils/errorUtils";
import {
  clearRestartRequired,
  getRestartRequiredApps,
} from "./desktopRestartState";
import { YuanhengHealthCard } from "./YuanhengHealthCard";
import { TokenManagementButton } from "./TokenManagementButton";
import type { DesktopView } from "./types";

interface Intent {
  action: RecoveryAction;
  ruleId?: string;
  scope: number;
  tool: string;
}
const valid = (i: Intent) =>
  getFeedbackContext().scope === i.scope && !!getFeedbackContext().userId;
const prompts = {
  restart: ["重启并应用", "重启 Codex 可能中断任务。请先保存工作。"],
  core: [
    "检查并恢复",
    "检查本地服务并在确认已退出时恢复。不会强制关闭进程或更换端口。",
  ],
  check: ["重新检查", "检查通用凭据的模型目录。不会发送模型请求。"],
  sync: ["同步模型目录", "刷新当前账号的模型目录，不自动切换分组。"],
} as const;

// Network and tool pages can be lazy-loaded. Never retain a stale focus request.
function focusPanel(i: Intent) {
  const network = i.action === "proxy" || i.action === "routes";
  const panel = network ? i.action : "dsh";
  const focus = () => {
    if (!valid(i)) return true;
    const target = document.querySelector<HTMLElement>(
      `[data-recovery-panel="${panel}"]`,
    );
    if (!target) return false;
    if (network && target.getAttribute("aria-expanded") === "false")
      target.click();
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "center" });
    return true;
  };
  if (focus()) return;
  const observer = new MutationObserver(() => {
    if (focus()) stop();
  });
  const stop = () => {
    observer.disconnect();
    window.clearTimeout(timer);
  };
  const timer = window.setTimeout(stop, 3000);
  observer.observe(document.body, { childList: true, subtree: true });
  return stop;
}

export function DesktopRecovery({
  navigate,
}: {
  navigate: (next: DesktopView) => void;
}) {
  const { scope, userId } = useSyncExternalStore(
    subscribeFeedbackContext,
    getFeedbackContext,
  );
  const [intent, setIntent] = useState<Intent>();
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const go = useRef(navigate);
  go.current = navigate;
  const cache = useQueryClient();
  const sync = useRefreshYuanheng();
  useEffect(() => {
    let stop: (() => void) | undefined;
    const open = (event: Event) => {
      const i = (event as CustomEvent<Intent>).detail;
      if (!i || !valid(i) || locked.current || intent?.scope === scope) return;
      stop?.();
      if (
        i.action === "proxy" ||
        i.action === "routes" ||
        i.action === "tools" ||
        i.action === "detect"
      ) {
        const network = i.action === "proxy" || i.action === "routes";
        go.current(network ? "network" : "tools");
        if (network || i.action === "tools") stop = focusPanel(i);
        return;
      }
      if (
        i.action === "restart" &&
        (i.tool !== "chatgpt-desktop" ||
          !getRestartRequiredApps().has("chatgpt-desktop"))
      )
        return;
      if (
        i.action === "credentials" ||
        i.action === "voice" ||
        tokenGuidance(i.ruleId)?.action === i.action ||
        Object.prototype.hasOwnProperty.call(prompts, i.action)
      )
        setIntent(i);
    };
    window.addEventListener(recoveryEvent, open);
    return () => {
      stop?.();
      window.removeEventListener(recoveryEvent, open);
    };
  }, [scope, intent]);
  if (!intent || !userId || scope !== intent.scope) return null;
  const close = () => setIntent(undefined);
  const { action } = intent;
  if (action === "tokens" || action === "imageTokens") {
    const guidance = tokenGuidance(intent.ruleId);
    if (!guidance || guidance.action !== action) return null;
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{guidance.title}</DialogTitle>
            <DialogDescription className="space-y-2">
              <span className="block">{guidance.location}</span>
              <span className="block">{guidance.hint}</span>
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap justify-end gap-2 px-6 pb-6">
            <Button size="sm" variant="outline" onClick={close}>
              {tr("later", "稍后处理")}
            </Button>
            <TokenManagementButton userId={userId} onOpened={close} />
          </div>
        </DialogContent>
      </Dialog>
    );
  }
  if (action === "credentials" || action === "voice")
    return (
      <YuanhengHealthCard credentialPrompt={action} onPromptClose={close} />
    );
  if (
    action !== "restart" &&
    action !== "core" &&
    action !== "check" &&
    action !== "sync"
  )
    return null;
  const title = tr(action, prompts[action][0]);
  const proceed = async () => {
    if (locked.current || !valid(intent)) return;
    locked.current = true;
    setBusy(true);
    try {
      if (action === "restart") {
        const before = await yuanhengApi.getLoopbackProxyCompatibility();
        if (!valid(intent)) return;
        if (
          !before.supported ||
          !getRestartRequiredApps().has("chatgpt-desktop")
        )
          throw new Error(tr("restartFailed", "未确认 Codex 重新启动"));
        const launched = await yuanhengApi.launchTool("chatgpt-desktop", true);
        if (!launched)
          throw new Error(tr("restartFailed", "未确认 Codex 重新启动"));
        if (!valid(intent)) return;
        const state = await yuanhengApi.getLoopbackProxyCompatibility();
        if (!valid(intent)) return;
        if (
          !state.supported ||
          !state.desktopProcesses ||
          state.unverifiedProcesses !== 0
        )
          throw new Error(tr("restartFailed", "未确认 Codex 重新启动"));
        clearRestartRequired("chatgpt-desktop");
        toast.success(tr("restarted", "Codex 已重新启动，请检查原任务"));
      } else if (action === "core") {
        await invoke("recover_desktop_core");
        if (!valid(intent)) return;
        toast.success(tr("coreReady", "本地服务已就绪，请重新尝试原操作"));
      } else if (action === "check") {
        const status = await invoke<string>("check_desktop_catalog", {
          owner: userId,
          voice: false,
        });
        if (!valid(intent)) return;
        if (status === "ready")
          toast.success(tr("catalogOk", "通用凭据的模型目录可访问"));
        else
          throw new Error(
            tr("checkFailed", "目录尚未验证，请查看智能体检详情"),
          );
        return;
      } else {
        await sync.mutateAsync();
        if (valid(intent))
          toast.success(tr("synced", "目录已同步，请重新选择分组与模型"));
        return;
      }
      if (valid(intent)) {
        void cache.invalidateQueries({ queryKey: yuanhengKeys.tools });
        void cache.resetQueries({ queryKey: yuanhengKeys.diagnostics });
      }
    } catch (error) {
      if (!valid(intent)) return;
      const core = action === "core";
      const details = extractErrorMessage(error);
      toast.error(
        core
          ? tr("coreFailed", "仍无法确认本地服务，请核对端口或导出诊断")
          : details || tr("checkFailed", "目录尚未验证，请查看智能体检详情"),
        {
          feedbackTool: intent.tool,
          feedbackSource: `recovery.${action}`,
          action: {
            label: tr("details", "检查详情"),
            onClick: () => {
              if (valid(intent)) go.current(core ? "network" : "home");
            },
          },
        },
      );
    } finally {
      locked.current = false;
      setBusy(false);
      close();
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {tr(`${action}Hint`, prompts[action][1])}
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2 p-6 pt-0">
          <Button disabled={busy} variant="outline" onClick={close}>
            {tr("later", "稍后处理")}
          </Button>
          <Button disabled={busy} onClick={() => void proceed()}>
            {busy ? tr("working", "处理中…") : title}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
