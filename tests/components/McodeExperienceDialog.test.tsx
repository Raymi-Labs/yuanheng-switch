import { useState } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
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
    vi.spyOn(settingsApi, "getMcodeDownloadCatalog").mockRejectedValue(
      new Error("offline"),
    );
    localStorage.clear();
    i18n.addResourceBundle("zh-CN", "translation", zh);
    await i18n.changeLanguage("zh-CN");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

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
      ["https://download.meta-api.vip/mcode"],
      ["https://download.meta-api.vip/mcode"],
    ]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  const filename = "Mcode-0.1.0-arm64.dmg";
  const landing = "https://download.meta-api.vip/mcode";
  const url = landing + "/releases/0.1.0/" + filename;
  const backupUrl =
    "https://github.com/Raymi-Labs/yuanheng-switch/releases/download/mcode-v0.1.0/" +
    filename;
  function mockCatalog(overrides = {}) {
    vi.stubEnv("TAURI_ENV_PLATFORM", "macos");
    vi.stubEnv("TAURI_ENV_ARCH", "aarch64");
    const catalog = {
      version: "0.1.0",
      packages: [
        {
          id: "macos-arm64",
          filename,
          size: 2 ** 20,
          sha256: "a".repeat(64),
          url,
          backupUrl,
          directUrl: `https://meta-api.com/mcode/releases/0.1.0/${filename}`,
          ...overrides,
        },
      ],
    };
    const response = { source: "download.meta-api.vip", catalog };
    vi.mocked(settingsApi.getMcodeDownloadCatalog).mockResolvedValue(response);
    return response;
  }

  it("keeps fallback links while loading and ignores a previous opening's result", async () => {
    const catalog = mockCatalog();
    let resolve!: (value: unknown) => void;
    vi.mocked(settingsApi.getMcodeDownloadCatalog)
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      )
      .mockRejectedValueOnce(new Error("timeout"));
    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: zh.mcode.entry });
    await user.click(trigger);
    expect(
      screen.getByRole("button", { name: zh.mcode.download }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: zh.mcode.backup })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: zh.mcode.later }));
    await user.click(trigger);
    await act(async () => resolve(catalog));
    expect(
      screen.getByRole("button", { name: zh.mcode.download }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: zh.mcode.allPlatforms }),
    ).toBeNull();
  });

  it("uses the official primary line only when the .com catalog source succeeded", async () => {
    const response = mockCatalog({
      directUrl: `https://meta-api.com/mcode/releases/0.1.0/${filename}`,
    });
    vi.mocked(settingsApi.getMcodeDownloadCatalog).mockResolvedValue({
      ...response,
      source: "meta-api.com",
    });
    const external = vi
      .spyOn(settingsApi, "openExternal")
      .mockResolvedValue(undefined);
    render(<Harness />);
    await userEvent.click(screen.getByRole("button", { name: zh.mcode.entry }));
    await userEvent.click(
      await screen.findByRole("button", {
        name: /官方高速下载.*0.1.0.*1.0 MiB/,
      }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: zh.mcode.allPlatforms }),
    );
    expect(external.mock.calls).toEqual([
      [`https://meta-api.com/mcode/releases/0.1.0/${filename}`],
      ["https://meta-api.com/mcode"],
    ]);
  });

  it("opens the matched installer, mirror and all-platform page", async () => {
    mockCatalog();
    const external = vi
      .spyOn(settingsApi, "openExternal")
      .mockResolvedValue(undefined);
    render(<Harness />);
    await userEvent.click(screen.getByRole("button", { name: zh.mcode.entry }));
    expect(settingsApi.getMcodeDownloadCatalog).toHaveBeenCalledWith();
    await userEvent.click(
      await screen.findByRole("button", {
        name: /R2.*0.1.0.*1.0 MiB/,
      }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: zh.mcode.backup }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: zh.mcode.allPlatforms }),
    );
    expect(external.mock.calls).toEqual([[url], [backupUrl], [landing]]);
  });

  it.each([
    undefined,
    { url: url.replace(".vip", ".vip.example.org") },
    { backupUrl: backupUrl.replace("/Raymi-Labs/", "/other/") },
    { url: url + "/../other" },
  ])(
    "keeps both fallback lines for an unavailable or untrusted catalog %j",
    async (overrides) => {
      if (overrides) mockCatalog(overrides);
      const external = vi
        .spyOn(settingsApi, "openExternal")
        .mockResolvedValue(undefined);
      render(<Harness />);
      await userEvent.click(
        screen.getByRole("button", { name: zh.mcode.entry }),
      );
      await userEvent.click(
        screen.getByRole("button", { name: zh.mcode.download }),
      );
      await userEvent.click(
        screen.getByRole("button", { name: zh.mcode.backup }),
      );
      expect(external.mock.calls).toEqual([
        [landing],
        ["https://github.com/Raymi-Labs/yuanheng-switch/releases?q=mcode-v"],
      ]);
    },
  );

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
