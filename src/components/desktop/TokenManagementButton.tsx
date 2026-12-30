import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { yuanhengApi } from "@/lib/api";
import { recoveryText as tr } from "@/lib/desktopRecovery";
import { getFeedbackContext } from "@/lib/feedbackContext";
import { toast } from "@/lib/toast";

export function TokenManagementButton({
  userId,
  onOpened,
  disabled,
}: {
  userId: string;
  onOpened?: () => void;
  disabled?: boolean;
}) {
  const [opening, setOpening] = useState(false);
  const busy = useRef(false);
  const open = async () => {
    if (busy.current) return;
    const { scope } = getFeedbackContext();
    busy.current = true;
    setOpening(true);
    try {
      if (!(await yuanhengApi.openTokens(userId))) throw new Error();
      if (getFeedbackContext().scope === scope) onOpened?.();
    } catch {
      if (getFeedbackContext().scope === scope)
        toast.error(
          tr("tokensFailed", "无法打开令牌管理，请检查网络和登录状态后重试。"),
        );
    } finally {
      busy.current = false;
      setOpening(false);
    }
  };
  return (
    <Button
      type="button"
      size="sm"
      disabled={disabled || opening}
      onClick={() => void open()}
    >
      {opening ? tr("working", "处理中…") : tr("openTokens", "前往令牌管理")}
    </Button>
  );
}
