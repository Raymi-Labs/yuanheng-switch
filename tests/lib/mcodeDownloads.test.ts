import { describe, expect, it } from "vitest";
import { selectMcodeDownload } from "@/lib/mcodeDownloads";

const filename = "Mcode-0.1.0-arm64.dmg";
const catalog = {
  version: "0.1.0",
  packages: [
    {
      id: "macos-arm64",
      filename,
      size: 2 ** 20,
      sha256: "a".repeat(64),
      url: `https://download.meta-api.vip/mcode/releases/0.1.0/${filename}`,
      backupUrl:
        "https://github.com/Raymi-Labs/yuanheng-switch/releases/download/mcode-v0.1.0/" +
        filename,
      directUrl: `https://meta-api.com/mcode/releases/0.1.0/${filename}`,
    },
  ],
};

describe("selectMcodeDownload", () => {
  it("keeps the R2 URL when the catalog came from R2", () => {
    expect(
      selectMcodeDownload(
        { source: "download.meta-api.vip", catalog },
        "macos-arm64",
      ),
    ).toMatchObject({
      url: catalog.packages[0].url,
      landingUrl: "https://download.meta-api.vip/mcode",
    });
  });

  it("uses the .com URL only when its validated catalog came from .com", () => {
    expect(
      selectMcodeDownload({ source: "meta-api.com", catalog }, "macos-arm64"),
    ).toMatchObject({
      url: catalog.packages[0].directUrl,
      landingUrl: "https://meta-api.com/mcode",
    });
  });

  it("rejects a non-whitelisted direct URL and malformed catalog wrappers", () => {
    const untrusted = structuredClone(catalog);
    untrusted.packages[0].directUrl =
      "https://meta-api.com.evil.test/mcode/releases/0.1.0/" + filename;
    expect(
      selectMcodeDownload(
        { source: "meta-api.com", catalog: untrusted },
        "macos-arm64",
      ),
    ).toBeUndefined();
    expect(selectMcodeDownload(catalog, "macos-arm64")).toBeUndefined();
  });
});
