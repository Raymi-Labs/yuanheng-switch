import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ExternalLink,
  GitBranch,
  Layers,
  Monitor,
  Sparkles,
} from "lucide-react";
import {
  MCODE_DOWNLOAD_URL,
  MCODE_GITHUB_RELEASES_URL,
  MCODE_PRODUCT_NAME,
} from "@/config/yuanhengBrand";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { settingsApi } from "@/lib/api";
import { selectMcodeDownload } from "@/lib/mcodeDownloads";
import { toast } from "@/lib/toast";

const seenKey = "yuanheng.mcode-preview-seen.v1";

export function useMcodeExperience() {
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(() => {
    try {
      return localStorage.getItem(seenKey) === "1";
    } catch {
      return false;
    }
  });
  const returnFocus = useRef<HTMLElement | null>(null);
  const toolbarRef = useRef<HTMLButtonElement>(null);

  function show(trigger?: HTMLElement) {
    returnFocus.current = trigger ?? toolbarRef.current;
    setOpen(true);
    setSeen(true);
    try {
      localStorage.setItem(seenKey, "1");
    } catch {
      // The in-memory marker still lasts for this session.
    }
  }
  return { open, setOpen, seen, show, returnFocus, toolbarRef };
}

type Experience = ReturnType<typeof useMcodeExperience>;

export function McodeExperienceButton({
  experience,
}: {
  experience: Experience;
}) {
  const { t } = useTranslation();
  const label = t("mcode.entry");
  return (
    <button
      type="button"
      ref={experience.toolbarRef}
      aria-label={label}
      title={label}
      aria-haspopup="dialog"
      onClick={(event) => experience.show(event.currentTarget)}
      className="relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-primary/25 bg-primary/5 px-2 text-xs font-medium text-primary transition-colors hover:bg-primary/10 lg:px-3"
    >
      <Sparkles aria-hidden="true" className="h-3.5 w-3.5" />
      <span className="hidden lg:inline">{label}</span>
      {!experience.seen && (
        <span
          aria-hidden="true"
          data-testid="mcode-unread"
          className="absolute right-0.5 top-0 h-1.5 w-1.5 rounded-full bg-primary ring-2 ring-background"
        />
      )}
    </button>
  );
}

const points = [
  { key: "workbench", icon: GitBranch },
  { key: "models", icon: Layers },
  { key: "coexist", icon: Monitor },
] as const;

export function McodeExperienceDialog({
  experience,
}: {
  experience: Experience;
}) {
  const { t } = useTranslation();
  const [pkg, setPkg] = useState<ReturnType<typeof selectMcodeDownload>>();
  useEffect(() => {
    if (!experience.open) {
      setPkg(undefined);
      return;
    }
    let cancelled = false;
    async function loadCatalog() {
      try {
        const catalog = await settingsApi.getMcodeDownloadCatalog();
        if (!cancelled) setPkg(selectMcodeDownload(catalog));
      } catch {
        // Both fallback links are already available.
      }
    }
    void loadCatalog();
    return () => {
      cancelled = true;
    };
  }, [experience.open]);

  async function download(url: string) {
    try {
      await settingsApi.openExternal(url);
    } catch {
      toast.error(t("mcode.downloadError"));
    }
  }
  return (
    <Dialog open={experience.open} onOpenChange={experience.setOpen}>
      <DialogContent
        zIndex="top"
        closeOnInteractOutside
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          experience.returnFocus.current?.focus();
        }}
        className="w-[calc(100%-2rem)] overflow-hidden rounded-2xl"
      >
        <DialogHeader className="items-start gap-2 text-left">
          <span className="rounded-full bg-primary/10 px-2 py-1 text-xs font-medium text-primary">
            {t("mcode.badge")}
          </span>
          <DialogTitle>
            {t("mcode.title", { product: MCODE_PRODUCT_NAME })}
          </DialogTitle>
        </DialogHeader>
        <ul className="min-h-0 space-y-5 overflow-y-auto px-6 py-5">
          {points.map(({ key, icon: Icon }) => (
            <li key={key} className="flex gap-3">
              <Icon
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0 text-primary"
              />
              <div>
                <h3 className="text-sm font-semibold">
                  {t(`mcode.${key}Title`)}
                </h3>
                <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                  {t(`mcode.${key}Body`)}
                </p>
              </div>
            </li>
          ))}
        </ul>
        <DialogFooter className="flex-wrap gap-2">
          <DialogClose asChild>
            <Button variant="outline">{t("mcode.later")}</Button>
          </DialogClose>
          {pkg && (
            <Button variant="outline" onClick={() => download(pkg.landingUrl)}>
              {t("mcode.allPlatforms")}
            </Button>
          )}
          <Button
            variant="outline"
            onClick={() =>
              download(pkg?.backupUrl ?? MCODE_GITHUB_RELEASES_URL)
            }
          >
            {t("mcode.backup")}
          </Button>
          <Button onClick={() => download(pkg?.url ?? MCODE_DOWNLOAD_URL)}>
            {pkg
              ? `${t(pkg.source === "meta-api.com" ? "mcode.primary" : "mcode.direct")} · ${pkg.version} · ${(pkg.size / 1024 ** 2).toFixed(1)} MiB`
              : t("mcode.download")}
            <ExternalLink aria-hidden="true" className="ml-1.5 h-4 w-4" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
