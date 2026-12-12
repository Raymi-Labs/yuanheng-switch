import { fireEvent, render, screen } from "@testing-library/react";
import { VoiceClonePage } from "@/components/desktop/VoiceClonePage";
const api = vi.hoisted(() => ({ checkAccess: vi.fn(), generate: vi.fn() }));
vi.mock("@/lib/api", () => ({ voiceCloneApi: api }));
vi.mock("@/lib/query/yuanheng", () => ({
  useYuanhengConnection: () => ({
    data: { userId: "voice-owner", lastSyncedAt: 1 },
  }),
}));
vi.mock("@/components/desktop/YuanhengHealthCard", () => ({
  YuanhengHealthCard: ({
    onPromptClose,
  }: {
    onPromptClose: (saved: boolean) => void;
  }) => <button onClick={() => onPromptClose(true)}>Save</button>,
}));
beforeEach(() => vi.clearAllMocks());
it.each(["denied", "unknown"])(
  "does not suggest creating credentials on %s",
  async (value) => {
    api.checkAccess.mockResolvedValue(value);
    render(<VoiceClonePage />);
    const retry = await screen.findByRole("button", { name: "重新检查" });
    expect(screen.queryByRole("button", { name: "配置声音服务" })).toBeNull();
    fireEvent.click(retry);
    expect(api.checkAccess).toHaveBeenCalledTimes(2);
    expect(api.generate).not.toHaveBeenCalled();
  },
);
it.each(["missing", "invalid"])(
  "keeps a draft across in-page recovery for %s, without submitting it",
  async (value) => {
    api.checkAccess.mockResolvedValueOnce(value).mockResolvedValueOnce("ready");
    render(<VoiceClonePage />);
    const setup = await screen.findByRole("button", { name: "配置声音服务" });
    const text = document.querySelector("#voice-clone-text")!;
    fireEvent.change(text, { target: { value: "draft" } });
    fireEvent.click(setup);
    expect(api.checkAccess).toHaveBeenCalledWith("voice-owner");
    fireEvent.click(screen.getByText("Save"));
    await screen.findByRole("button", { name: "desktop.voiceClone.generate" });
    expect(text).toHaveValue("draft");
    expect(api.generate).not.toHaveBeenCalled();
  },
);

it("stops a late microphone grant after leaving the page", async () => {
  const old = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  const stop = vi.fn();
  const getUserMedia = vi
    .fn()
    .mockResolvedValue({ getTracks: () => [{ stop }] });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  try {
    api.checkAccess.mockResolvedValue("ready");
    const view = render(<VoiceClonePage />);
    const record = await screen.findByRole("button", {
      name: "desktop.voiceClone.startRecording",
    });
    fireEvent.click(record);
    fireEvent.click(record);
    view.unmount();
    await Promise.resolve();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  } finally {
    if (old) Object.defineProperty(navigator, "mediaDevices", old);
    else Reflect.deleteProperty(navigator, "mediaDevices");
  }
});
