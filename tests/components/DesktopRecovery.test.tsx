import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DesktopRecovery } from "@/components/desktop/DesktopRecovery";
import {
  getRestartRequiredApps,
  markRestartRequired,
} from "@/components/desktop/desktopRestartState";
import { classifyRecovery, recoveryEvent } from "@/lib/desktopRecovery";
import {
  getFeedbackContext,
  updateFeedbackContext,
} from "@/lib/feedbackContext";
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  launchTool: vi.fn(),
  openTokens: vi.fn(),
  getLoopbackProxyCompatibility: vi.fn(),
  navigate: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  sync: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@/lib/api", () => ({ yuanhengApi: mocks }));
vi.mock("@/lib/toast", () => ({ toast: mocks }));
vi.mock("@/lib/query/yuanheng", () => ({
  yuanhengKeys: { diagnostics: ["diag"], tools: ["tools"] },
  useRefreshYuanheng: () => ({ mutateAsync: mocks.sync }),
}));
vi.mock("@/components/desktop/YuanhengHealthCard", () => ({
  YuanhengHealthCard: ({ credentialPrompt }: { credentialPrompt: string }) => (
    <div>{credentialPrompt}</div>
  ),
}));
function open(
  action: string,
  tool = "codex",
  scope = getFeedbackContext().scope,
  ruleId?: string,
) {
  act(() => {
    window.dispatchEvent(
      new CustomEvent(recoveryEvent, {
        detail: { action, scope, tool, ruleId },
      }),
    );
  });
}
function account(userId: string) {
  act(() => updateFeedbackContext({ userId, view: "home", tool: "codex" }));
}
function mount() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <DesktopRecovery navigate={mocks.navigate} />
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  account("one");
});
it("never equates a bare network failure, 403 or denied token with a stopped Core or a deletion", () => {
  for (const failure of [
    "10061",
    "HTTP 403",
    "模型目录鉴权检查失败（HTTP 401）",
    "HTTP 404",
    "network=timeout",
  ])
    expect(classifyRecovery(failure)).toBeUndefined();
  expect(classifyRecovery("[CORE_PORT_MISMATCH] Core 状态探测失败")?.[2]).toBe(
    "routes",
  );
  expect(classifyRecovery("读取账号模型失败：network=proxy_tunnel")?.[2]).toBe(
    "proxy",
  );
  expect(classifyRecovery("连接元衡模型接口失败：network=timeout")?.[2]).toBe(
    "check",
  );
  expect(classifyRecovery("统一令牌已删除")?.[2]).toBe("credentials");
  expect(classifyRecovery("[TOKEN_DELETED]")?.[2]).toBe("credentials");
  expect(classifyRecovery("[TOKEN_UNKNOWN]")).toBeUndefined();
});

it.each([
  ["TOKEN_DISABLED", "统一令牌已停用", "重新启用"],
  ["TOKEN_EXPIRED", "统一令牌已过期", "延长有效期"],
  ["TOKEN_EXPIRY_CHECK", "按本机时间，统一令牌已过期", "本机日期和时间"],
  ["TOKEN_QUOTA_EXHAUSTED", "统一令牌的独立额度已用完", "账号余额分开计算"],
  ["TOKEN_STATUS_INVALID", "统一令牌状态异常", "核对令牌状态"],
  ["TOKEN_DUPLICATE", "发现多枚同名统一令牌", "改名"],
  ["TOKEN_ROUTING_INVALID", "统一令牌路由配置无效", "多分组路由"],
  ["IMAGE_TOKEN_DISABLED", "图片令牌已停用", "重新启用"],
  ["IMAGE_TOKEN_EXPIRED", "图片令牌已过期", "延长有效期"],
  ["IMAGE_TOKEN_EXPIRY_CHECK", "按本机时间，图片令牌已过期", "本机日期和时间"],
  [
    "IMAGE_TOKEN_QUOTA_EXHAUSTED",
    "图片令牌的独立额度已用完",
    "账号余额分开计算",
  ],
  ["IMAGE_TOKEN_STATUS_INVALID", "图片令牌状态异常", "核对令牌状态"],
])(
  "guides %s without rotating or changing a token",
  async (code, title, hint) => {
    mount();
    const rule = classifyRecovery(`读取统一令牌失败: [${code}] private-name`)!;
    open(rule[2], "chatgpt-desktop", undefined, rule[0]);
    const dialog = screen.getByRole("dialog", { name: title });
    expect(dialog).toHaveTextContent(hint);
    expect(dialog).toHaveTextContent(
      code.startsWith("IMAGE_") ? "元衡图片 -" : "元衡桌面端 - 统一令牌",
    );
    expect(dialog).not.toHaveTextContent("private-name");
    expect(mocks.openTokens).not.toHaveBeenCalled();
    mocks.openTokens.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "前往令牌管理" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.openTokens).toHaveBeenCalledOnce();
    expect(mocks.openTokens).toHaveBeenCalledWith("one");
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
  },
);

it("keeps the guidance available if the window fails and drops it on account change", async () => {
  mount();
  const old = getFeedbackContext().scope;
  open("tokens", "codex", old, "imageToken.quota");
  expect(screen.queryByRole("dialog")).toBeNull();
  open("tokens", "codex", old, "token.quota");
  mocks.openTokens.mockRejectedValueOnce(new Error("private-name"));
  fireEvent.click(screen.getByRole("button", { name: "前往令牌管理" }));
  await waitFor(() =>
    expect(mocks.error).toHaveBeenCalledWith(
      "无法打开令牌管理，请检查网络和登录状态后重试。",
    ),
  );
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  account("two");
  open("tokens", "codex", old, "token.quota");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.openTokens).toHaveBeenCalledOnce();
});
it("only opens the correct accordion when navigating; never enables a proxy", async () => {
  mount();
  open("proxy");
  expect(mocks.navigate).toHaveBeenCalledWith("network");
  const click = vi.fn();
  render(
    <button data-recovery-panel="proxy" aria-expanded="false" onClick={click}>
      panel
    </button>,
  );
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(mocks.invoke).not.toHaveBeenCalled();
});
it("drops stale intents and closes the confirmation on account changes", () => {
  mount();
  const old = getFeedbackContext().scope;
  open("core");
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  account("two");
  open("credentials", "codex", old);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("credentials")).toBeNull();
  expect(mocks.invoke).not.toHaveBeenCalled();
});
it("checks only the current general catalog, without calling a diagnostic or model", async () => {
  mocks.invoke.mockResolvedValue("ready");
  mount();
  open("check");
  expect(mocks.invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
  await waitFor(() => expect(mocks.success).toHaveBeenCalledOnce());
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  expect(mocks.invoke).toHaveBeenCalledWith("check_desktop_catalog", {
    owner: "one",
    voice: false,
  });
  expect(mocks.sync).not.toHaveBeenCalled();
});
it("requires a pending restart and explicit consent, and retains the warning when verification fails", async () => {
  mount();
  open("restart", "chatgpt-desktop");
  expect(screen.queryByRole("dialog")).toBeNull();
  markRestartRequired("chatgpt-desktop");
  open("restart", "chatgpt-desktop");
  fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
  expect(mocks.launchTool).not.toHaveBeenCalled();
  mocks.getLoopbackProxyCompatibility.mockResolvedValue({
    supported: true,
    desktopProcesses: 1,
    unverifiedProcesses: 1,
  });
  mocks.launchTool.mockResolvedValue(true);
  open("restart", "chatgpt-desktop");
  fireEvent.click(screen.getByRole("button", { name: "重启并应用" }));
  await waitFor(() => expect(mocks.error).toHaveBeenCalledOnce());
  expect(mocks.launchTool).toHaveBeenCalledTimes(1);
  expect(mocks.launchTool).toHaveBeenCalledWith("chatgpt-desktop", true);
  expect(getRestartRequiredApps().has("chatgpt-desktop")).toBe(true);
  expect(mocks.success).not.toHaveBeenCalled();
});
it("does not retry a failed Core restoration or replace configuration", async () => {
  mount();
  mocks.invoke.mockRejectedValue(new Error("[CORE_LISTENER]"));
  open("core");
  fireEvent.click(screen.getByRole("button", { name: "检查并恢复" }));
  await waitFor(() => expect(mocks.error).toHaveBeenCalledOnce());
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  expect(mocks.invoke).toHaveBeenCalledWith("recover_desktop_core");
  expect(mocks.success).not.toHaveBeenCalled();
});
