import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { runToolLifecycleJob } from "@/lib/toolLifecycleState";
import { yuanhengApi } from "@/lib/api/yuanheng";
import { FocusToolCard } from "@/components/desktop/FocusToolCard";
import type {
  ModelSwitchBootstrapPhase,
  ModelSwitchCenterState,
} from "@/components/desktop/useModelSwitchCenter";

Object.defineProperty(Element.prototype, "scrollIntoView", {
  configurable: true,
  value: vi.fn(),
});

vi.mock("@/components/desktop/TraeInstallationActions", () => ({
  TraeInstallationActions: () => <p>TRAE installation actions</p>,
}));
vi.mock("@/components/desktop/AccioReleaseNotice", () => ({
  AccioReleaseNotice: () => <p>official version</p>,
}));
vi.mock("@/components/desktop/ToolDiagnosticDialog", () => ({
  ToolDiagnosticDialog: () => <button>诊断与报告</button>,
}));

function createSwitcher(
  bootstrapPhase: ModelSwitchBootstrapPhase,
  retryBootstrap = vi.fn().mockResolvedValue(undefined),
): ModelSwitchCenterState {
  return {
    connection: {
      connected: true,
      baseUrl: "https://cn.meta-api.vip",
      userId: "1024",
      account: null,
      models: [],
      groups: [],
      modelGroups: {},
      reasoningLevels: {},
      announcement: null,
      lastSyncedAt: null,
    },
    terminalModels: [],
    modelMeta: {},
    bootstrapPhase,
    bootstrapRefreshing: false,
    inventoryRefreshFailed: false,
    retryBootstrap,
    rows: [],
    runnableRows: [],
    installedApps: new Set(),
    downloadDialog: <></>,
    models: {},
    groups: {},
    reasoning: {},
    pendingApps: new Set(),
    installingApps: new Set(),
    restartRequiredApps: new Set(),
    launchDirectories: {},
    launchDirectoryPendingApps: new Set(),
    statusMap: new Map(),
    activationMap: new Map(),
    activationRefreshing: false,
    activationRefreshFailed: false,
    refreshActivation: vi.fn().mockResolvedValue(undefined),
    preflightResults: {},
    preflightPending: false,
    codexBridge: {} as ModelSwitchCenterState["codexBridge"],
    codexAccountMode: {
      data: {
        mode: "unknown",
        officialLoginAvailable: false,
        yuanhengAvailable: false,
        restartRequired: false,
        message: null,
      },
    } as ModelSwitchCenterState["codexAccountMode"],
    claudeDesktopMode: {
      refetch: vi.fn(),
      data: {
        mode: "yuanheng",
        yuanhengAvailable: true,
        restartRequired: false,
      },
      pending: false,
      error: false,
      setupRequested: false,
      switchMode: vi.fn(),
    },
    codexModePending: false,
    refreshModels: vi.fn(),
    install: vi.fn(),
    chooseDesktopPath: vi.fn(),
    applyModel: vi.fn(),
    applyModelGroup: vi.fn(),
    applyGroup: vi.fn(),
    applyReasoning: vi.fn(),
    switchCodexMode: vi.fn(),
    chooseLaunchDirectory: vi.fn(),
    launch: vi.fn(),
  };
}

describe("FocusToolCard", () => {
  it("switching to an unsupported group automatically returns to standard without blocking launch", async () => {
    const query = vi
      .spyOn(yuanhengApi, "getCodexLaunchTiers")
      .mockImplementation(async (_model, group) =>
        group === "supported"
          ? [{ id: "priority", name: "Fast ×2", description: "" }]
          : [],
      );
    const switcher = createSwitcher("ready");
    switcher.runnableRows = ["codex"];
    switcher.models = { codex: "gpt-6-astra" };
    switcher.groups = { codex: "unsupported" };
    switcher.installedApps = new Set(["codex"]);
    const { rerender } = render(
      <FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />,
    );
    await waitFor(() => expect(query).toHaveBeenCalled());
    expect(
      screen.queryByRole("combobox", { name: "本次启动速度" }),
    ).not.toBeInTheDocument();
    switcher.groups = { codex: "supported" };
    rerender(<FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />);
    const picker = await screen.findByRole("combobox", {
      name: "本次启动速度",
    });
    expect(
      screen.queryByRole("option", { name: "UltraFast ×6" }),
    ).not.toBeInTheDocument();
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("option", { name: "Fast ×2" }));
    switcher.groups = { codex: "unsupported" };
    await act(async () => {
      rerender(<FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />);
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("combobox", { name: "本次启动速度" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "启动 Codex" })).toBeEnabled();
    query.mockRestore();
  });
  it("starts this Codex terminal at the selected tier and preserves the visible choice", async () => {
    const query = vi
      .spyOn(yuanhengApi, "getCodexLaunchTiers")
      .mockResolvedValue([
        { id: "ultrafast", name: "UltraFast ×6", description: "" },
      ]);
    const switcher = createSwitcher("ready");
    switcher.runnableRows = ["codex"];
    switcher.models = { codex: "gpt-6-astra" };
    switcher.groups = { codex: "g" };
    switcher.installedApps = new Set(["codex"]);
    switcher.connection!.models = ["gpt-6-astra"];
    switcher.connection!.reasoningLevels = { "gpt-6-astra": ["high"] };
    switcher.launch = vi.fn().mockResolvedValue(true);
    render(<FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />);
    const speed = await screen.findByRole("combobox", { name: "本次启动速度" });
    await waitFor(() => expect(speed).toBeEnabled());
    fireEvent.click(speed);
    fireEvent.click(screen.getByRole("option", { name: "UltraFast ×6" }));
    expect(screen.getByText(/6倍费用请求/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "启动 Codex" }));
    expect(switcher.launch).toHaveBeenCalledWith(
      "codex",
      expect.any(Function),
      { tier: "ultrafast", model: "gpt-6-astra", group: "g", owner: "1024" },
    );
    await screen.findByText("最近启动：UltraFast ×6");
    expect(speed).toHaveTextContent("UltraFast ×6");
    fireEvent.click(speed);
    fireEvent.click(screen.getByRole("option", { name: "标准" }));
    expect(screen.getByText("最近启动：UltraFast ×6")).toBeVisible();
    query.mockRestore();
  });
  it("uses the selected group and offers explicit recovery for an obsolete desktop choice", () => {
    const switcher = createSwitcher("ready");
    const model = "future-fixture";
    switcher.rows = ["chatgpt-desktop"];
    switcher.runnableRows = ["chatgpt-desktop"];
    switcher.installedApps = new Set(["chatgpt-desktop"]);
    switcher.models = { "chatgpt-desktop": model };
    switcher.groups = { "chatgpt-desktop": "vip" };
    switcher.reasoning = { "chatgpt-desktop": "none" };
    switcher.connection!.models = [model];
    switcher.connection!.reasoningLevels = { [model]: [] };
    switcher.connection!.groupReasoningProfiles = {
      vip: {
        [model]: { supportedLevels: ["low", "ultra"], defaultLevel: "low" },
      },
    };
    render(<FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />);
    fireEvent.click(screen.getByRole("combobox", { name: /推理等级/ }));
    expect(screen.getByRole("option", { name: "极限" })).toBeVisible();
    expect(switcher.applyReasoning).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("option", {
        name: /恢复自动|Restore automatic|restoreAutomaticReasoning/,
      }),
    );
    expect(switcher.applyReasoning).toHaveBeenCalledWith(
      "chatgpt-desktop",
      "auto",
    );
  });
  it.each([
    "claude",
    "gemini",
    "grokbuild",
    "opencode",
    "openclaw",
    "hermes",
    "workbuddy",
    "dsh",
    "accio-work",
  ] as const)("shows and applies native reasoning for %s", (app) => {
    const switcher = createSwitcher("ready");
    const model = app === "gemini" ? "gemini-3-pro" : "gpt-6-astra";
    switcher.rows = [app];
    switcher.runnableRows = [app];
    switcher.installedApps = new Set([app]);
    switcher.models = { [app]: model };
    switcher.connection!.models = [model];
    switcher.connection!.reasoningLevels = { [model]: ["low", "high"] };
    render(<FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />);
    const picker = screen.getByRole("combobox", { name: /推理等级/ });
    expect(picker).toBeEnabled();
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("option", { name: "高" }));
    expect(switcher.applyReasoning).toHaveBeenCalledWith(app, "high");
  });

  it("launches an unverified installed Accio through the usual action", () => {
    const switcher = createSwitcher("ready");
    switcher.runnableRows = ["accio-work"];
    switcher.installedApps = new Set(["accio-work"]);
    switcher.statusMap.set("accio-work", {
      app: "accio-work",
      supported: true,
      configured: true,
      needsUpdate: false,
      model: "astra",
      recommendedModel: "astra",
      message: null,
      accioCompatibility: {
        installedVersion: "99.0.0",
        supportedVersions: ["0.37.1"],
        state: "unverified_version",
      },
    });
    render(
      <FocusToolCard
        switcher={switcher}
        focusApp="accio-work"
        onOpenTools={vi.fn()}
      />,
    );
    const launch = screen.getByRole("button", { name: /启动 Accio/ });
    expect(launch).toBeEnabled();
    fireEvent.click(launch);
    expect(switcher.launch).toHaveBeenCalledWith("accio-work");
    expect(screen.getByText(/已安装 Accio：99.0.0/)).toBeVisible();
  });
  it("shows Accio platform limitations without offering configure or launch", () => {
    const switcher = createSwitcher("ready");
    switcher.statusMap.set("accio-work", {
      app: "accio-work",
      supported: false,
      configured: false,
      needsUpdate: false,
      model: null,
      recommendedModel: null,
      message: null,
    });
    render(
      <FocusToolCard
        switcher={switcher}
        focusApp="accio-work"
        onOpenTools={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "暂不支持元衡配置和启动",
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(switcher.install).not.toHaveBeenCalled();
    expect(switcher.launch).not.toHaveBeenCalled();
  });
  it("TRAE is a peer picker option and never invokes managed setup or launch", async () => {
    const switcher = createSwitcher("loading");
    const onToolChange = vi.fn();
    render(
      <FocusToolCard
        switcher={switcher}
        focusApp="claude"
        availableTools={["claude", "workbuddy", "codex"]}
        onToolChange={onToolChange}
        onOpenTools={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "选择当前工具" }));
    fireEvent.click(await screen.findByRole("option", { name: "TRAE" }));
    expect(
      screen.getByRole("combobox", { name: "选择当前工具" }),
    ).toHaveTextContent("TRAE");
    expect(screen.getByRole("heading", { name: "TRAE" })).toBeVisible();
    expect(
      screen.queryByText("TRAE installation actions"),
    ).not.toBeInTheDocument();
    expect(onToolChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "TRAE 辅助配置" }));
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.getByText("TRAE installation actions")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByRole("combobox", { name: "选择当前工具" }));
    fireEvent.click(await screen.findByRole("option", { name: "Codex" }));
    expect(onToolChange).toHaveBeenCalledWith("codex");
    expect(
      screen.queryByRole("button", { name: "TRAE 辅助配置" }),
    ).not.toBeInTheDocument();
    expect(switcher.install).not.toHaveBeenCalled();
    expect(switcher.launch).not.toHaveBeenCalled();
    expect(switcher.applyModelGroup).not.toHaveBeenCalled();
  });

  it("external tool changes close the assisted dialog and restore the main card", async () => {
    const switcher = createSwitcher("ready");
    const props = {
      switcher,
      availableTools: ["claude", "codex"] as const,
      onToolChange: vi.fn(),
      onOpenTools: vi.fn(),
    };
    const view = render(
      <FocusToolCard
        {...props}
        availableTools={[...props.availableTools]}
        focusApp="claude"
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "选择当前工具" }));
    fireEvent.click(await screen.findByRole("option", { name: "TRAE" }));
    fireEvent.click(screen.getByRole("button", { name: "TRAE 辅助配置" }));
    expect(screen.getByRole("dialog")).toBeVisible();
    view.rerender(
      <FocusToolCard
        {...props}
        availableTools={[...props.availableTools]}
        focusApp="codex"
      />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "选择当前工具" }),
    ).toHaveTextContent("Codex");
    expect(switcher.launch).not.toHaveBeenCalled();
  });

  it.each(["loading", "error", "ready"] as const)(
    "%s 状态仍能切换当前工具",
    async (phase) => {
      const onToolChange = vi.fn();
      render(
        <FocusToolCard
          switcher={createSwitcher(phase)}
          focusApp="claude"
          availableTools={["claude", "codex"]}
          onToolChange={onToolChange}
          onOpenTools={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByRole("combobox", { name: "选择当前工具" }));
      fireEvent.click(await screen.findByRole("option", { name: "Codex" }));
      expect(onToolChange).toHaveBeenCalledWith("codex");
    },
  );

  it("加载期间保留焦点卡位置且不显示未安装结论", () => {
    render(
      <FocusToolCard
        switcher={createSwitcher("loading")}
        onOpenTools={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("正在检测本机工具")).toBeInTheDocument();
    expect(
      screen.queryByText("尚未检测到已安装的 AI 工具"),
    ).not.toBeInTheDocument();
  });

  it("没有可运行工具时显示安装引导", () => {
    const switcher = createSwitcher("ready");
    const onOpenTools = vi.fn();
    render(<FocusToolCard switcher={switcher} onOpenTools={onOpenTools} />);

    expect(screen.getByText("尚未检测到已安装的 AI 工具")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新检测" }));
    expect(switcher.retryBootstrap).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "打开工具管理" }));
    expect(onOpenTools).toHaveBeenCalledTimes(1);
  });

  it.each(["dsh", "codex", "claude"] as const)(
    "直接安装选中的 %s，不跳转工具管理",
    (app) => {
      const switcher = createSwitcher("ready");
      const onOpenTools = vi.fn();
      render(
        <FocusToolCard
          switcher={switcher}
          focusApp={app}
          onOpenTools={onOpenTools}
        />,
      );
      fireEvent.click(
        screen.getByText(app === "dsh" ? "官方下载" : "安装与配置"),
      );
      expect(switcher.install).toHaveBeenCalledWith(app);
      expect(onOpenTools).not.toHaveBeenCalled();
    },
  );

  it("桌面工具明确显示官方下载入口并复用安装观察", () => {
    const switcher = createSwitcher("ready");
    render(
      <FocusToolCard
        switcher={switcher}
        focusApp="workbuddy"
        onOpenTools={vi.fn()}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "打开 WorkBuddy 官方下载页" }),
    );
    expect(switcher.install).toHaveBeenCalledWith("workbuddy");
  });

  it.each(["installed", "error", "stale"])("%s 状态不触发重复安装", (state) => {
    const switcher = createSwitcher(state === "error" ? "error" : "ready");
    if (state === "installed") switcher.installedApps.add("dsh");
    if (state === "stale") switcher.inventoryRefreshFailed = true;
    const onOpenTools = vi.fn();
    render(
      <FocusToolCard
        switcher={switcher}
        focusApp="dsh"
        onOpenTools={onOpenTools}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "打开工具管理" }));
    expect(switcher.install).not.toHaveBeenCalled();
    expect(onOpenTools).toHaveBeenCalledOnce();
  });

  it("共享安装任务状态，阻止重复点击并支持取消、验证及失败后重试", async () => {
    const switcher = createSwitcher("ready");
    render(
      <FocusToolCard
        switcher={switcher}
        focusApp="dsh"
        onOpenTools={vi.fn()}
      />,
    );
    let finish!: () => void;
    let verify!: () => void;
    const cancel = vi.fn().mockResolvedValue(true);
    let job!: Promise<void>;
    act(() => {
      job = runToolLifecycleJob(
        ["dsh"],
        "install",
        (setCancel) => {
          setCancel(cancel);
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
        () =>
          new Promise((resolve) => {
            verify = resolve;
          }),
      );
    });
    expect(
      screen.getByRole("button", { name: "正在安装，请稍候…" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "重新检测" })).toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "取消安装" }));
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(
      screen
        .getAllByRole("button", { name: "正在停止安装…" })
        .every((button) => button.hasAttribute("disabled")),
    ).toBe(true);
    await act(async () => {
      finish();
    });
    expect(
      screen.getByRole("button", { name: "正在验证安装…" }),
    ).toBeDisabled();
    await act(async () => {
      verify();
      await job;
    });
    fireEvent.click(
      screen.getByRole("button", { name: "打开 DSH 官方下载页" }),
    );
    expect(switcher.install).toHaveBeenCalledOnce();
  });

  it("检测失败时提供重试而不是显示未安装", () => {
    const retryBootstrap = vi.fn().mockResolvedValue(undefined);
    render(
      <FocusToolCard
        switcher={createSwitcher("error", retryBootstrap)}
        onOpenTools={vi.fn()}
      />,
    );

    expect(screen.getByText("本机工具检测失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新检测" }));
    expect(retryBootstrap).toHaveBeenCalledTimes(1);
  });

  it("为非 Codex CLI 提供独立工作目录入口", () => {
    const switcher = createSwitcher("ready");
    switcher.rows = ["claude"];
    switcher.runnableRows = ["claude"];
    switcher.installedApps = new Set(["claude"]);
    switcher.models = { claude: "claude-sonnet" };
    switcher.launchDirectories = { claude: "/tmp/claude-project" };
    switcher.statusMap = new Map([
      [
        "claude",
        {
          app: "claude",
          supported: true,
          configured: true,
          needsUpdate: false,
          model: "claude-sonnet",
          recommendedModel: "claude-sonnet",
          message: null,
        },
      ],
    ]);

    render(<FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />);

    const directoryButton = screen.getByRole("button", {
      name: "选择 Claude 工作目录",
    });
    expect(directoryButton).toHaveTextContent("claude-project");
    fireEvent.click(directoryButton);
    expect(switcher.chooseLaunchDirectory).toHaveBeenCalledWith("claude");
  });

  it.each(["codex", "chatgpt-desktop"] as const)(
    "%s 未登录也可选择官方模式并查看登录步骤",
    (app) => {
      const switcher = createSwitcher("ready");
      switcher.rows = [app];
      switcher.runnableRows = [app];
      switcher.installedApps = new Set([app]);
      switcher.codexAccountMode.data!.mode = "yuanheng";
      const { rerender } = render(
        <FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />,
      );
      expect(screen.queryByText(/使用中转无需退出 ChatGPT 账号/)).toBeNull();
      const official = screen.getByRole("button", { name: "OpenAI" });
      expect(official).toBeEnabled();
      fireEvent.click(official);
      expect(switcher.switchCodexMode).toHaveBeenCalledWith("official");
      switcher.codexAccountMode.data!.mode = "official";
      rerender(<FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />);
      expect(screen.getByText(/若当前使用 API Key/)).toHaveTextContent(
        "Sign in with ChatGPT",
      );
      expect(
        screen.queryByText("使用 Codex 中已登录的 OpenAI 官方账号"),
      ).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Meta API" }));
      expect(switcher.switchCodexMode).toHaveBeenCalledWith("yuanheng");
    },
  );

  it("在当前模型行显示 Meta API/OpenAI 切换并允许切回 Meta API", () => {
    const switcher = createSwitcher("ready");
    switcher.rows = ["codex"];
    switcher.runnableRows = ["codex"];
    switcher.installedApps = new Set(["codex"]);
    switcher.models = { codex: "gpt-5.6" };
    switcher.connection!.reasoningLevels = { "gpt-5.6": ["high"] };
    switcher.codexAccountMode = {
      data: {
        mode: "official",
        officialLoginAvailable: true,
        yuanhengAvailable: true,
        restartRequired: false,
        message: null,
      },
    } as ModelSwitchCenterState["codexAccountMode"];

    render(<FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />);

    expect(screen.getByText("OpenAI 官方账号")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Meta API" })).toBeVisible();
    expect(screen.getByRole("button", { name: "OpenAI" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.queryByText("1 · 模型供应商")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Codex 推理等级")).not.toBeInTheDocument();
    expect(screen.queryByText("使用方式")).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        "历史对话沿用当前使用方式；旧模型不可用时，请在 Codex 中重新选择模型。",
      ),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Meta API" }));
    expect(switcher.switchCodexMode).toHaveBeenCalledWith("yuanheng");
  });

  it("保留旧快照提示，检测期间禁止再次点击且仍显示当前工具", () => {
    const switcher = createSwitcher("ready");
    switcher.runnableRows = ["codex"];
    switcher.inventoryRefreshFailed = true;
    switcher.bootstrapRefreshing = true;
    const { rerender } = render(
      <FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />,
    );
    expect(screen.getByText("当前工具")).toBeVisible();
    expect(screen.getByText(/仍显示上次本机快照/)).toBeVisible();
    const retry = screen.getByRole("button", { name: "重新检测" });
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(switcher.retryBootstrap).not.toHaveBeenCalled();
    switcher.bootstrapRefreshing = false;
    rerender(<FocusToolCard switcher={switcher} onOpenTools={vi.fn()} />);
    fireEvent.click(retry);
    expect(switcher.retryBootstrap).toHaveBeenCalledTimes(1);
  });

  it("为 Hermes 等 CLI 工具明确提示命令行属性及终端启动命令", () => {
    const uninstalled = createSwitcher("ready");
    const { rerender } = render(
      <FocusToolCard
        switcher={uninstalled}
        focusApp="hermes"
        onOpenTools={vi.fn()}
      />,
    );
    expect(
      screen.getByText(/这是命令行工具，安装后不会生成应用图标/),
    ).toHaveTextContent("hermes");

    const installed = createSwitcher("ready");
    installed.rows = ["hermes"];
    installed.runnableRows = ["hermes"];
    installed.installedApps = new Set(["hermes"]);
    installed.models = { hermes: "gpt-5" };
    installed.statusMap = new Map([
      [
        "hermes",
        {
          app: "hermes",
          supported: true,
          configured: true,
          needsUpdate: false,
          model: "gpt-5",
          group: "pro",
          recommendedModel: "gpt-5",
          message: null,
        },
      ],
    ]);
    rerender(
      <FocusToolCard
        switcher={installed}
        focusApp="hermes"
        onOpenTools={vi.fn()}
      />,
    );
    expect(screen.getByText("命令行工具 · 终端命令 hermes")).toBeVisible();
  });
});
