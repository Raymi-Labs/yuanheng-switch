import type { MediaModel } from "@/lib/api/media-studio";

// GPT Image edit API: https://developers.openai.com/api/reference/resources/images/methods/edit
export function mediaReferencePolicy(model: MediaModel | string) {
  const entry = typeof model === "string" ? undefined : model;
  const id = typeof model === "string" ? model : model.id;
  const spec = entry?.profile?.reference;
  const mode = spec?.mode ?? entry?.reference ?? "optional";
  const video = entry
    ? entry.kind === "video"
    : id.split(/[-_]/).some((part) => ["video", "seedance"].includes(part)) ||
      [
        "sora-",
        "kling-",
        "vidu",
        "MiniMax-Hailuo-",
        "MiniMax-H3",
        "wan2.",
      ].some((p) => id.startsWith(p));
  const gpt = !video && id.startsWith("gpt-image-");
  const localLimit = video || gpt ? 16 : 1;
  return {
    mode,
    maxCount:
      mode === "none" ? 0 : Math.min(spec?.maxCount ?? localLimit, localLimit),
    maxBytes: (gpt ? 50 : 10) * 1024 * 1024,
    exclusiveBytes: gpt,
    maxTotalBytes: video ? 64 * 1024 * 1024 : Infinity,
    mimeTypes:
      gpt || video
        ? ["image/png", "image/jpeg", "image/webp"]
        : ["image/png", "image/jpeg"],
  };
}

export function referenceBytes(raw: string) {
  const data = raw.split(",")[1] ?? "";
  return (
    (data.length * 3) / 4 -
    (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)
  );
}

export function referencesFit(
  model: MediaModel | string,
  references: string[],
) {
  const policy = mediaReferencePolicy(model);
  return (
    references.length <= policy.maxCount &&
    references.every((raw) => {
      const mime = raw.slice(5, raw.indexOf(";"));
      const bytes = referenceBytes(raw);
      return (
        policy.mimeTypes.includes(mime) &&
        (policy.exclusiveBytes
          ? bytes < policy.maxBytes
          : bytes <= policy.maxBytes)
      );
    }) &&
    references.reduce((sum, raw) => sum + referenceBytes(raw), 0) <=
      policy.maxTotalBytes
  );
}
