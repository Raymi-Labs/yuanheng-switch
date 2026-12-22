import { useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  CheckCircle2,
  Download,
  ImageIcon,
  Info,
  Loader2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { toast } from "@/lib/toast";
import type { YuanhengToolId } from "@/lib/api/yuanheng";
import { toolLabel } from "@/config/desktopTools";
import { useImagegen } from "@/hooks/useImagegen";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { CompactSelectPicker } from "./CompactSelectPicker";
import { dt } from "./desktopI18n";

export function ImagegenCapabilityCard({ tool }: { tool: YuanhengToolId }) {
  const capability = useImagegen(tool);
  const [saving, setSaving] = useState(false);
  const alive = useRef(true);
  const currentContext = useRef(capability.contextKey);
  currentContext.current = capability.contextKey;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const status = capability.query.data;
  const statusKnown = Boolean(status) && !capability.query.isError;
  const supported = statusKnown && Boolean(status?.supported);
  const selectedModel =
    status?.catalogChecked &&
    status.selectedImageModel &&
    status.imageModels.includes(status.selectedImageModel)
      ? status.selectedImageModel
      : null;
  const repairable = supported && status?.enabled && status.repairable;
  const ready = Boolean(status?.ready && selectedModel && !status.error);
  const groupOptions = [
    { value: "", label: dt("请选择图片分组"), disabled: true },
    ...(capability.groups.isError ? [] : (capability.groups.data ?? [])).map(
      (group) => ({
        value: group.id,
        label: group.description
          ? `${group.id} · ${group.description}`
          : group.id,
      }),
    ),
  ];
  const busy = capability.busy || saving;
  const label = toolLabel(tool);
  const reportError = (error: unknown) =>
    toast.error(dt("图像能力操作失败"), { description: String(error) });

  const install = async () => {
    const context = capability.contextKey;
    try {
      if (repairable) await capability.repair();
      else await capability.install();
      if (alive.current && currentContext.current === context)
        toast.success(
          repairable ? dt("已备份并修复图像技能") : dt("图像能力已安装或更新"),
        );
    } catch (error) {
      if (alive.current && currentContext.current === context)
        reportError(error);
    }
  };
  const toggle = async (enabled: boolean) => {
    try {
      await capability.setEnabled(enabled);
    } catch (error) {
      reportError(error);
    }
  };
  const configureGroup = async (group: string) => {
    if ((status?.imageGroup ?? "") === group && ready) return;
    const context = capability.contextKey;
    try {
      await capability.configureGroup(group || null);
      if (alive.current && currentContext.current === context)
        toast.success(dt("图片分组已更新"));
    } catch (error) {
      if (alive.current && currentContext.current === context)
        reportError(error);
    }
  };
  const refresh = () => {
    void capability.query.refetch();
    if (supported) void capability.groups.refetch();
  };
  const exportOffice = async () => {
    const context = capability.contextKey;
    setSaving(true);
    try {
      const filePath = await save({
        defaultPath: "yuanheng-imagegen-workbuddy.zip",
        filters: [{ name: "ZIP", extensions: ["zip"] }],
      });
      if (!filePath || !alive.current || currentContext.current !== context)
        return;
      const path = await capability.exportSkill(filePath);
      if (alive.current && currentContext.current === context)
        toast.success(dt("办公技能包已导出"), { description: path });
    } catch (error) {
      if (alive.current && currentContext.current === context)
        reportError(error);
    } finally {
      if (alive.current) setSaving(false);
    }
  };

  return (
    <section
      aria-label={dt("{{tool}} 图像生成能力", { tool: label })}
      className="mt-4 overflow-hidden rounded-lg border border-emerald-600/20 bg-card"
    >
      <div className="flex flex-wrap items-start gap-4 px-5 py-4">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-600">
          <ImageIcon className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-sm font-semibold">
              {dt("YuanHeng 图像生成")}
            </h2>
            <span className="rounded bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
              {dt("最新可用版本 · 质量优先")}
            </span>
          </div>
          <p className="mt-2 text-xs leading-5 text-muted-foreground">
            {dt("聊天中需要图片时可调用此技能，生成或编辑后继续对话。")}
          </p>
          {capability.query.isPending && (
            <p role="status" className="mt-2 text-xs text-muted-foreground">
              {dt("正在检查图像能力…")}
            </p>
          )}
          {capability.query.isError && (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {dt("无法检查图像能力，请重试。")}
            </p>
          )}
          {statusKnown && !status?.supported && (
            <p role="status" className="mt-2 text-xs text-muted-foreground">
              {dt("当前工具暂不支持此图像技能。请选择其他工具。")}
            </p>
          )}
          {supported && (
            <>
              <div
                className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs"
                aria-live="polite"
              >
                <span>
                  {status?.enabled
                    ? dt("图像技能已启用")
                    : dt("图像技能未启用")}
                </span>
                <span className="text-muted-foreground">
                  {status?.configured
                    ? dt("元衡连接已配置")
                    : dt("元衡连接未配置")}
                </span>
                {ready && (
                  <span className="flex items-center gap-1 text-emerald-600">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    {dt("图像能力已就绪")}
                  </span>
                )}
                {status?.enabled &&
                  status.configured &&
                  selectedModel &&
                  !status.ready &&
                  !status.error && (
                    <span className="text-muted-foreground">
                      {dt("等待本地连接就绪")}
                    </span>
                  )}
              </div>
              <div className="mt-3 space-y-2 rounded-md border bg-background/50 p-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <span className="inline-flex items-center gap-1 text-xs font-medium">
                    {dt("图片分组")}
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            aria-label={dt("图片分组规则")}
                            className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <Info className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-64">
                          {status?.fallbackImageGroup
                            ? dt(
                                "所选组没有该模型时使用「{{group}}」，按实际使用的分组计费；请求失败不自动换组重发。",
                                { group: status.fallbackImageGroup },
                              )
                            : dt("仅图片 Skill 使用此分组；聊天配置不变。")}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </span>
                  <CompactSelectPicker
                    label={dt("{{tool}} 图片分组", { tool: label })}
                    value={status?.imageGroup ?? ""}
                    options={groupOptions}
                    disabled={busy || capability.groups.isLoading}
                    triggerClassName="w-full sm:w-72 text-xs"
                    onChange={(group) => void configureGroup(group)}
                  />
                  {!ready && !repairable && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void configureGroup(status?.imageGroup || "生图和视频")
                      }
                    >
                      {dt(
                        status?.imageGroup ? "更新图片连接" : "连接生图和视频",
                      )}
                    </Button>
                  )}
                </div>
                {capability.groups.isLoading && (
                  <p role="status" className="text-xs text-muted-foreground">
                    {dt("正在读取可选图片分组…")}
                  </p>
                )}
                {capability.groups.isError && (
                  <p role="alert" className="text-xs text-destructive">
                    {dt("无法读取图片分组，请重新检查图像能力。")}
                  </p>
                )}
                {status?.configured && !status.error && (
                  <p
                    role="status"
                    className="break-words text-xs text-muted-foreground"
                  >
                    {selectedModel
                      ? dt("当前自动选择：{{model}}", { model: selectedModel })
                      : status.catalogChecked && status.imageModels.length === 0
                        ? dt(
                            "当前连接没有可用的 GPT 图像模型，请选择其他图片分组。",
                          )
                        : dt("图片模型目录尚未确认，请检查图像能力。")}
                  </p>
                )}
              </div>
              {status?.error && (
                <p
                  role="alert"
                  className="mt-2 break-words text-xs text-destructive"
                >
                  {repairable
                    ? dt("本地技能有改动，修复将备份原文件并恢复内置版本。")
                    : status.error}
                </p>
              )}
              {tool === "workbuddy" && (
                <p className="mt-2 text-xs leading-5 text-muted-foreground">
                  {dt(
                    "开发模式安装到 ~/.codebuddy/skills；办公模式请导出 ZIP 后在 WorkBuddy 中导入。导入包仅限本机使用。",
                  )}
                </p>
              )}
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {supported && (
            <>
              <Switch
                aria-label={dt("在 {{tool}} 中启用图像生成", { tool: label })}
                checked={Boolean(status?.enabled)}
                disabled={busy}
                onCheckedChange={(enabled) => void toggle(enabled)}
              />
              <Button
                size="sm"
                variant={status?.enabled && !repairable ? "outline" : "default"}
                disabled={busy}
                onClick={() => void install()}
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : status?.enabled ? (
                  <RefreshCw className="h-4 w-4" />
                ) : (
                  <Sparkles className="h-4 w-4" />
                )}
                {repairable
                  ? dt("备份并修复")
                  : status?.enabled
                    ? dt("更新能力")
                    : dt("安装并启用")}
              </Button>
              {tool === "workbuddy" && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !status?.enabled}
                  onClick={() => void exportOffice()}
                >
                  <Download className="h-4 w-4" />
                  {dt("导出办公模式 ZIP")}
                </Button>
              )}
            </>
          )}
          {!capability.query.isPending && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || capability.query.isFetching}
              onClick={refresh}
            >
              <RefreshCw
                className={`h-4 w-4${capability.query.isFetching ? " animate-spin" : ""}`}
              />
              {dt("检查图像能力")}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
