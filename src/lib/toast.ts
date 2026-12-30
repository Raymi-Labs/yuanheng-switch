import {
  classifyRecovery,
  recoveryEvent,
  recoveryText,
  recoveryTitle,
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
  // Token management is account-wide. A batch can offer it while keeping all
  // per-tool results visible. Tool-specific repairs still require one target.
  const matched = classifyRecovery(text);
  const batch = feedbackTool === "multiple";
  const rule = batch && matched?.[2] !== "tokens" ? undefined : matched;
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
                detail: { action: rule[2], scope, tool, ruleId: rule[0] },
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
    batch && typeof message === "string"
      ? message.replace(/\[TOKEN_[A-Z_]+\]\s*/g, "")
      : rule && (recovery || rule[2] === "feedback" || rule[2] === "detect")
        ? recoveryTitle(rule)
        : message;
  return sonnerToast.error(headline, {
    ...options,
    ...(recovery && (rule?.[2] === "tokens" || rule?.[2] === "imageTokens")
      ? { description: undefined }
      : {}),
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
