import {
  MCODE_DOWNLOAD_URL,
  MCODE_PRIMARY_DOWNLOAD_URL,
} from "@/config/yuanhengBrand";

const suffixes = {
  "macos-arm64": "arm64.dmg",
  "macos-x64": "x64.dmg",
  "windows-x64": "x64.exe",
} as const;

type PackageId = keyof typeof suffixes;
export function currentMcodePlatform(): PackageId | undefined {
  // Tauri supplies the compile target even when WebKit masks Apple Silicon as Intel.
  const platform = import.meta.env.TAURI_ENV_PLATFORM;
  const arch = import.meta.env.TAURI_ENV_ARCH;
  if (platform === "macos" || platform === "darwin") {
    if (arch === "aarch64") return "macos-arm64";
    if (arch === "x86_64") return "macos-x64";
  }
  if (platform === "windows" && arch === "x86_64") return "windows-x64";
  if (/Windows.*(?:Win64|WOW64|x64)/i.test(navigator.userAgent))
    return "windows-x64";
  return undefined;
}

export function selectMcodeDownload(
  data: unknown,
  id = currentMcodePlatform(),
) {
  if (!id || !data || typeof data !== "object") return;
  const { source, catalog } = data as Record<string, unknown>;
  if (
    (source !== "meta-api.com" && source !== "download.meta-api.vip") ||
    !catalog ||
    typeof catalog !== "object"
  )
    return;
  const { version, packages } = catalog as Record<string, unknown>;
  if (
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    !Array.isArray(packages)
  )
    return;
  const matches = packages.filter((pkg) => pkg?.id === id);
  if (matches.length !== 1) return;
  const pkg = matches[0];
  const filename = `Mcode-${version}-${suffixes[id]}`;
  const url = `${MCODE_DOWNLOAD_URL}/releases/${version}/${filename}`;
  const directUrl = `${MCODE_PRIMARY_DOWNLOAD_URL}/releases/${version}/${filename}`;
  const backupUrl = `https://github.com/Raymi-Labs/yuanheng-switch/releases/download/mcode-v${version}/${filename}`;
  if (
    pkg.filename !== filename ||
    pkg.url !== url ||
    (pkg.directUrl !== undefined && pkg.directUrl !== directUrl) ||
    pkg.backupUrl !== backupUrl ||
    !Number.isSafeInteger(pkg.size) ||
    pkg.size <= 0 ||
    pkg.size > 512 * 1024 ** 2 ||
    typeof pkg.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(pkg.sha256)
  )
    return;
  const usePrimary = source === "meta-api.com";
  return {
    source,
    version,
    size: pkg.size as number,
    url: usePrimary ? directUrl : url,
    backupUrl,
    landingUrl: usePrimary ? MCODE_PRIMARY_DOWNLOAD_URL : MCODE_DOWNLOAD_URL,
  };
}
