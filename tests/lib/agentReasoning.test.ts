import { describe, it, expect } from "vitest";
import {
  reasoningForGroup,
  reasoningForSelection,
  toolReasoningLevels,
} from "@/lib/agentReasoning";

it("does not silently reset a retired saved level on the same model", () => {
  expect(reasoningForSelection("ultra", ["low"], "ultra")).toBe("ultra");
  expect(reasoningForSelection("ultra", ["low"])).toBe("auto");
  expect(reasoningForSelection("auto", ["low"], "ultra")).toBe("auto");
});
describe("native reasoning capabilities", () => {
  it("intersects supported native levels without invented remapping", () => {
    expect(
      toolReasoningLevels("workbuddy", "gpt-6-astra", ["low", "max", "ultra"]),
    ).toEqual(["low", "max"]);
    expect(
      toolReasoningLevels("gemini", "gpt-6-astra", ["low", "high"]),
    ).toEqual([]);
    expect(
      toolReasoningLevels("gemini", "gemini-3-pro", ["low", "high", "xhigh"]),
    ).toEqual(["low", "high"]);
    expect(
      toolReasoningLevels("claude", "claude-sonnet-5", [
        "low",
        "high",
        "xhigh",
        "max",
      ]),
    ).toEqual(["low", "high", "xhigh", "max"]);
    expect(
      toolReasoningLevels("accio-work", "gpt-6-astra", ["low", "ultra"]),
    ).toEqual(["low", "ultra"]);
  });
});

it("scopes choices and defaults without mistaking an empty list for missing data", () => {
  const connection = {
    reasoningLevels: { m: ["low" as const] },
    reasoningDefaults: { m: "low" as const },
    groupReasoningProfiles: {
      vip: { m: { supportedLevels: ["ultra" as const] } },
      auto: { m: { supportedLevels: [] } },
      narrow: {
        m: {
          supportedLevels: ["high" as const],
          defaultLevel: "high" as const,
        },
      },
    },
  };
  expect(reasoningForGroup(connection, "m", "vip")).toEqual({
    levels: ["ultra"],
    defaultLevel: undefined,
  });
  expect(reasoningForGroup(connection, "m", "auto")).toEqual({
    levels: [],
    defaultLevel: undefined,
  });
  expect(reasoningForGroup(connection, "m", "narrow")).toEqual({
    levels: ["high"],
    defaultLevel: "high",
  });
  expect(reasoningForGroup(connection, "m")).toEqual({
    levels: ["low"],
    defaultLevel: "low",
  });
});
