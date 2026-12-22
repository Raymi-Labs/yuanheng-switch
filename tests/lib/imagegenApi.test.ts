import { beforeEach, describe, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
import { imagegenApi } from "@/lib/api/skills";
beforeEach(() => invoke.mockReset());
describe("image capability IPC", () => {
  it("preserves the actual tool for all dedicated commands", async () => {
    await imagegenApi.getStatus("dsh");
    expect(invoke).toHaveBeenLastCalledWith("get_imagegen_tool_status", {
      tool: "dsh",
    });
    await imagegenApi.listGroups("dsh");
    expect(invoke).toHaveBeenLastCalledWith("list_imagegen_groups", {
      tool: "dsh",
    });
    await imagegenApi.configureGroup("workbuddy", "image-standard");
    expect(invoke).toHaveBeenLastCalledWith("configure_imagegen_group", {
      tool: "workbuddy",
      group: "image-standard",
    });
    await imagegenApi.configureGroup("dsh", null);
    expect(invoke).toHaveBeenLastCalledWith("configure_imagegen_group", {
      tool: "dsh",
      group: null,
    });
    await imagegenApi.repair("chatgpt-desktop");
    expect(invoke).toHaveBeenLastCalledWith("repair_imagegen_for_tool", {
      tool: "chatgpt-desktop",
    });
    await imagegenApi.install("workbuddy");
    expect(invoke).toHaveBeenLastCalledWith("install_imagegen_for_tool", {
      tool: "workbuddy",
    });
    await imagegenApi.setEnabled("chatgpt-desktop", false);
    expect(invoke).toHaveBeenLastCalledWith("set_imagegen_tool_enabled", {
      tool: "chatgpt-desktop",
      enabled: false,
    });
    await imagegenApi.exportSkill("workbuddy", "/tmp/office.zip");
    expect(invoke).toHaveBeenLastCalledWith("export_imagegen_skill", {
      tool: "workbuddy",
      filePath: "/tmp/office.zip",
    });
  });
});
