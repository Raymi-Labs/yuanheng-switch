import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import zh from "@/i18n/locales/zh.json";
import { settingsApi } from "@/lib/api";
import { toast } from "@/lib/toast";
import { GlobalCommandPalette } from "@/components/desktop/GlobalCommandPalette";
import {
  McodeExperienceButton,
  McodeExperienceDialog,
  useMcodeExperience,
} from "@/components/desktop/McodeExperienceDialog";

function Harness({ palette = false }) {
  const experience = useMcodeExperience();
  const [open, setOpen] = useState(palette);
  return (
    <>
      <McodeExperienceButton experience={experience} />
      <GlobalCommandPalette
        open={open}
        onOpenChange={setOpen}
        activeApp="codex"
        visibleApps={{
          claude: true,
          "claude-desktop": true,
          codex: true,
          gemini: true,
          grokbuild: true,
          opencode: true,
          openclaw: true,
          hermes: true,
        }}
        onNavigate={vi.fn()}
        onSetActiveApp={vi.fn()}
        onOpenHelp={vi.fn()}
        onOpenMcode={experience.show}
      />
      <McodeExperienceDialog experience={experience} />
    </>
  );
}

describe("Mcode experience", () => {
  beforeEach(async () => {
    localStorage.clear();
    i18n.addResourceBundle("zh-CN", "translation", zh);
    await i18n.changeLanguage("zh-CN");
  });
  afterEach(() => vi.restoreAllMocks());

  it("clears the unread dot, returns focus and remembers the visit after remount", async () => {
    const user = userEvent.setup();
    const view = render(<Harness />);
    const trigger = screen.getByRole("button", { name: zh.mcode.entry });
    expect(screen.getByTestId("mcode-unread")).toBeInTheDocument();
    await user.click(trigger);
    expect(
      screen.getByRole("dialog", { name: "体验全新版本 · Mcode" }),
    ).toBeVisible();
    expect(screen.queryByTestId("mcode-unread")).toBeNull();
    await user.click(screen.getByRole("button", { name: zh.mcode.later }));
    await waitFor(() => expect(trigger).toHaveFocus());
    view.unmount();
    render(<Harness />);
    expect(screen.queryByTestId("mcode-unread")).toBeNull();
    expect(screen.getByRole("button", { name: zh.mcode.entry })).toBeEnabled();
  });

  it("opens and clears the dot in memory when storage is unavailable", async () => {
    const getStorage = vi
      .spyOn(window, "localStorage", "get")
      .mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
    render(<Harness />);
    expect(screen.getByTestId("mcode-unread")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: zh.mcode.entry }));
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.queryByTestId("mcode-unread")).toBeNull();
    getStorage.mockRestore();
  });

  it("opens the official landing page only on request and allows retry after an error", async () => {
    const external = vi
      .spyOn(settingsApi, "openExternal")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const error = vi.spyOn(toast, "error").mockReturnValue("error");
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: zh.mcode.entry }));
    expect(external).not.toHaveBeenCalled();
    const download = screen.getByRole("button", { name: zh.mcode.download });
    await user.click(download);
    expect(error).toHaveBeenCalledWith(zh.mcode.downloadError);
    await user.click(download);
    expect(external.mock.calls).toEqual([
      ["https://meta-api.com/mcode"],
      ["https://meta-api.com/mcode"],
    ]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("opens the same introduction from a filtered command palette", async () => {
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
    const user = userEvent.setup();
    render(<Harness palette />);
    await user.type(screen.getByRole("combobox"), "mcode");
    await user.keyboard("{Enter}");
    expect(
      await screen.findByRole("dialog", { name: "体验全新版本 · Mcode" }),
    ).toBeVisible();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByTestId("mcode-unread")).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: zh.mcode.entry }),
      ).toHaveFocus(),
    );
  });
});
