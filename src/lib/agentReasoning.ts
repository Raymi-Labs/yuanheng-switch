import type {
  YuanhengConnectionStatus,
  YuanhengReasoningLevel,
  YuanhengToolId,
} from "./api/yuanheng";
import definitions from "@/data/agent-reasoning-controls.json";

// Keep a saved choice on the same model so preflight can reject an obsolete level
// instead of silently writing Auto. A different model doesn't inherit invalid choices.
export function reasoningForSelection(
  requested: YuanhengReasoningLevel,
  supported: YuanhengReasoningLevel[],
  saved?: YuanhengReasoningLevel | null,
): YuanhengReasoningLevel {
  return requested === saved || supported.includes(requested)
    ? requested
    : "auto";
}
const rules: Record<
  string,
  { levels: string[] | null; modelPrefixes?: string[] }
> = definitions;
/** Shared with Rust. Native accepted values intersect the model catalog. */
export function toolReasoningLevels(
  app: YuanhengToolId,
  model: string | undefined,
  levels: YuanhengReasoningLevel[] = [],
): YuanhengReasoningLevel[] {
  const rule = rules[app];
  if (
    !rule ||
    (rule.modelPrefixes &&
      !rule.modelPrefixes.some((prefix) => model?.startsWith(prefix)))
  )
    return [];
  return levels.filter(
    (level) =>
      level !== "auto" && (!rule.levels || rule.levels.includes(level)),
  );
}

// Never fill an explicit denial or a missing group default from the account union.
export function reasoningForGroup(
  connection:
    | Pick<
        YuanhengConnectionStatus,
        "reasoningLevels" | "reasoningDefaults" | "groupReasoningProfiles"
      >
    | undefined,
  model: string,
  group?: string | null,
) {
  const scoped = group
    ? connection?.groupReasoningProfiles?.[group]?.[model]
    : undefined;
  if (scoped && Array.isArray(scoped.supportedLevels)) {
    return {
      levels: scoped.supportedLevels,
      defaultLevel: scoped.defaultLevel ?? undefined,
    };
  }
  return {
    levels: connection?.reasoningLevels[model] ?? [],
    defaultLevel: connection?.reasoningDefaults?.[model],
  };
}
