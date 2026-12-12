import {
  classifyRecovery,
  recoveryEvent,
  recoveryText,
} from "./desktopRecovery";
import { toast as sonnerToast } from "sonner";
import i18n from "i18next";
import { recordFeedbackError } from "./errorFeedback";
import { getFeedbackContext, openErrorFeedback } from "./feedbackContext";

// Keep Sonner's callable API and existing actions. Only errors gain a report action.
type ToastOptions = NonNullable<Parameters<typeof sonnerToast.error>[1]>;
const error = (
  message: Parameters<typeof sonnerToast.error>[0],
  input?: ToastOptions & { feedbackTool?: string; feedbackSource?: string },
) => {
  const { feedbackTool, feedbackSource, ...options } = input ?? {};
  const text = [message, options?.description]
    .filter((value): value is string => typeof value === "string")
    .join("\n");
  const context = getFeedbackContext();
  const scope = context.scope;
  const rule = feedbackTool === "multiple" ? undefined : classifyRecovery(text);
  const tool =
    feedbackTool ??
    (context.view === "voiceClone" ? "voiceClone" : context.tool);
  const source =
    [feedbackSource, rule?.[0]].filter(Boolean).join(".") || "notification";
  const entry = recordFeedbackError(source, text || "[non-text error]", {
    view: context.view,
    tool,
  });
  const recovery =
    rule &&
    context.userId &&
    !options.action &&
    !options.cancel &&
    rule[2] !== "feedback" &&
    (rule[2] !== "restart" ||
      (feedbackSource === "launch" && feedbackTool === "chatgpt-desktop"))
      ? {
          label: recoveryText(rule[2], rule[4]),
          onClick: () => {
            if (getFeedbackContext().scope !== scope) return;
            window.dispatchEvent(
              new CustomEvent(recoveryEvent, {
                detail: { action: rule[2], scope, tool },
              }),
            );
          },
        }
      : undefined;
  const action = {
    label: i18n.t("feedback.reportError", { defaultValue: "反馈此问题" }),
    onClick: () =>
      openErrorFeedback(
        getFeedbackContext().scope === scope ? entry.id : undefined,
      ),
  };
  const headline =
    rule && (recovery || rule[2] === "feedback" || rule[2] === "detect")
      ? recoveryText(rule[0].replace(".", "_"), rule[3])
      : message;
  return sonnerToast.error(headline, {
    ...options,
    duration: options?.duration ?? 8000,
    ...(recovery
      ? { action: recovery, cancel: action }
      : options?.action
        ? options.cancel
          ? {}
          : { cancel: action }
        : { action }),
  });
};

export const toast = Object.assign(
  (...args: Parameters<typeof sonnerToast>) => sonnerToast(...args),
  sonnerToast,
  { error },
);
