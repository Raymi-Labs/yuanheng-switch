import tauriConfig from "../../src-tauri/tauri.conf.json";

const githubReleaseManifest =
  "https://github.com/Raymi-Labs/yuanheng-switch/releases/latest/download/latest.json";
const primaryReleaseManifest =
  "https://meta-api.com/desktop/update/latest.json";
const yuanHengReleaseManifest =
  "https://meta-api.vip/desktop/update/latest.json";

describe("desktop updater config", () => {
  it("prefers the official meta-api.com endpoint and preserves fallbacks", () => {
    expect(tauriConfig.plugins.updater.endpoints).toEqual([
      primaryReleaseManifest,
      yuanHengReleaseManifest,
      githubReleaseManifest,
    ]);
  });
});
