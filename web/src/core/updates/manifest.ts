/**
 * The Tauri updater's `latest.json`, built by the release workflow
 * (`web/scripts/updater-manifest.mjs`) from the signed updater artifacts.
 *
 * Pure and dependency-free so the script can run it straight from TypeScript (Node's
 * type stripping) and the test suite can check it.
 *
 * Platform keys, as `tauri-plugin-updater` looks them up (`{os}-{arch}`, then
 * `{os}-{arch}-{installer}`):
 *
 * - macOS ships one universal app, so `darwin-aarch64` and `darwin-x86_64` (and their
 *   `-app` forms) all point at the same `.app.tar.gz` and its signature.
 * - Linux: `linux-x86_64` and `linux-x86_64-appimage` point at the AppImage. Only an
 *   AppImage install asks the updater (`updater.rs`); a `.deb` install never does, so
 *   it can never be handed the AppImage.
 */

export type SignedArtifact = {
  /** The release asset's file name, e.g. `Winnow_1.5.0_universal.app.tar.gz`. */
  name: string;
  /** The contents of its `.sig` file (minisign, base64), exactly as the CLI wrote it. */
  signature: string;
};

export type ManifestInput = {
  version: string;
  tag: string;
  /** `owner/repo`. */
  repo: string;
  /** The release notes: the release body's "What's new", i.e. the version's CHANGELOG.md section. */
  notes: string;
  /** RFC 3339. */
  pubDate: string;
  macos?: SignedArtifact | null;
  appimage?: SignedArtifact | null;
};

export type UpdaterManifest = {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, { signature: string; url: string }>;
};

export type BuildManifestOptions = {
  /**
   * The exact platform keys this release intends to support. Defaults to every
   * desktop updater target. A reduced set requires `allowPartial`.
   */
  expectedPlatforms?: readonly string[];
  /** Explicit opt-in for an intentionally reduced-platform release. */
  allowPartial?: boolean;
};

export type ValidateUpdaterManifestOptions = {
  /** The exact keys required. Defaults to every desktop updater target. */
  expectedPlatforms?: readonly string[];
  /** Names of files attached to the same release, when checking downloadable artifacts. */
  releaseAssets?: readonly string[];
  /** Required URL prefix (through the release's download directory) when checking a release. */
  urlPrefix?: string;
};

export const MAC_KEYS = ["darwin-aarch64", "darwin-x86_64", "darwin-aarch64-app", "darwin-x86_64-app"] as const;
export const APPIMAGE_KEYS = ["linux-x86_64", "linux-x86_64-appimage"] as const;
export const EXPECTED_DESKTOP_PLATFORM_KEYS: readonly string[] = [...MAC_KEYS, ...APPIMAGE_KEYS];

const has = (keys: readonly string[], key: string): boolean => keys.includes(key);
const sorted = (keys: readonly string[]): string[] => [...keys].sort();
const sameKeys = (a: readonly string[], b: readonly string[]): boolean => {
  const left = sorted(a);
  const right = sorted(b);
  return left.length === right.length && left.every((key, index) => key === right[index]);
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The download URL of a release asset. */
export function assetUrl(repo: string, tag: string, name: string): string {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function assetNameFromUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    const name = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    return name ? decodeURIComponent(name) : null;
  } catch {
    return null;
  }
}

function hasValidCalendarDay(value: string): boolean {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

/** Hours 00–23, minutes 00–59, seconds 00–60 (leap second), offset within ±23:59. */
function hasValidClock(value: string): boolean {
  const match = value.match(/T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/);
  if (!match) return false;
  const [hour, minute, second] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (hour > 23 || minute > 59 || second > 60) return false;
  if (match[4] !== undefined && (Number(match[4]) > 23 || Number(match[5]) > 59)) return false;
  return true;
}

function isValidRfc3339(value: string): boolean {
  // Date.parse normalises some out-of-range fields (e.g. 24:00 → next day), so the
  // calendar day and clock are checked explicitly.
  if (!RFC3339.test(value) || !hasValidCalendarDay(value) || !hasValidClock(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

/** Schema, completeness, signature, and (when given) release-asset checks for `latest.json`. */
export function updaterManifestErrors(manifest: unknown, options: ValidateUpdaterManifestOptions = {}): string[] {
  const errors: string[] = [];
  if (!isRecord(manifest)) return ["schema: latest.json must be a JSON object"];

  if (typeof manifest.version !== "string" || !manifest.version.trim()) errors.push("schema: `version` is required");
  else if (!SEMVER.test(manifest.version)) errors.push("schema: `version` must be valid semver");
  if (typeof manifest.notes !== "string") errors.push("schema: `notes` must be a string");
  if (typeof manifest.pub_date !== "string" || !isValidRfc3339(manifest.pub_date)) {
    errors.push("schema: `pub_date` must be an RFC 3339 timestamp");
  }

  const expectedPlatforms = [...(options.expectedPlatforms ?? EXPECTED_DESKTOP_PLATFORM_KEYS)];
  const expectedSet = new Set(expectedPlatforms);
  if (expectedPlatforms.length === 0) errors.push("expected platform key set must not be empty");
  if (expectedSet.size !== expectedPlatforms.length) errors.push("expected platform key set contains duplicates");
  if (!isRecord(manifest.platforms)) {
    errors.push("schema: `platforms` must be an object");
    return errors;
  }

  const actualPlatforms = Object.keys(manifest.platforms);
  const actualSet = new Set(actualPlatforms);
  for (const key of expectedPlatforms) {
    if (!actualSet.has(key)) errors.push(`missing platform: ${key}`);
  }
  for (const key of actualPlatforms) {
    if (!expectedSet.has(key)) errors.push(`unexpected platform: ${key}`);
  }

  const releaseAssets = options.releaseAssets ? new Set(options.releaseAssets) : null;
  for (const [key, platform] of Object.entries(manifest.platforms)) {
    if (!isRecord(platform)) {
      errors.push(`schema: platform ${key} must be an object`);
      continue;
    }

    const rawUrl = platform.url;
    let urlValid = false;
    let assetName: string | null = null;
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
      errors.push(`schema: platform ${key} has no \`url\``);
    } else {
      let url: URL | null = null;
      try {
        url = new URL(rawUrl);
        urlValid = true;
      } catch {
        errors.push(`schema: platform ${key} has an invalid \`url\``);
      }
      assetName = assetNameFromUrl(rawUrl);
      if (urlValid && !assetName) errors.push(`schema: platform ${key} URL has no asset name`);
      if (options.urlPrefix && url) {
        let expectedPrefix: URL | null = null;
        try {
          expectedPrefix = new URL(options.urlPrefix);
        } catch {
          errors.push(`platform ${key}: invalid expected release URL prefix (${options.urlPrefix})`);
        }
        if (expectedPrefix) {
          const expectedPathPrefix = expectedPrefix.pathname.endsWith("/")
            ? expectedPrefix.pathname
            : `${expectedPrefix.pathname}/`;
          const inReleaseDirectory = url.pathname.startsWith(expectedPathPrefix);
          const remainder = inReleaseDirectory ? url.pathname.slice(expectedPathPrefix.length) : "";
          const sameReleaseUrl =
            url.origin === expectedPrefix.origin &&
            url.username === "" &&
            url.password === "" &&
            url.search === "" &&
            url.hash === "" &&
            inReleaseDirectory &&
            remainder.length > 0 &&
            !remainder.includes("/");
          if (!sameReleaseUrl) errors.push(`platform ${key}: URL is not in this release (${rawUrl})`);
        }
      }
      if (releaseAssets && assetName && !releaseAssets.has(assetName)) {
        errors.push(`platform ${key}: URL asset is not attached to this release (${assetName})`);
      }
      if (releaseAssets && assetName && !releaseAssets.has(`${assetName}.sig`)) {
        errors.push(`platform ${key}: signature asset is not attached to this release (${assetName}.sig)`);
      }
    }

    if (typeof platform.signature !== "string" || !platform.signature.trim()) {
      errors.push(`platform ${key}: \`signature\` is missing or empty`);
    }
  }

  return errors;
}

export function assertValidUpdaterManifest(
  manifest: unknown,
  options: ValidateUpdaterManifestOptions = {},
): asserts manifest is UpdaterManifest {
  const errors = updaterManifestErrors(manifest, options);
  if (errors.length > 0) throw new Error(`invalid updater manifest:\n- ${errors.join("\n- ")}`);
}

/** `latest.json` for a release. Throws unless every required signed target is present. */
export function buildManifest(input: ManifestInput, options: BuildManifestOptions = {}): UpdaterManifest {
  const expectedPlatforms = [...(options.expectedPlatforms ?? EXPECTED_DESKTOP_PLATFORM_KEYS)];
  if (options.allowPartial) {
    if (options.expectedPlatforms === undefined) {
      throw new Error("a partial-platform release requires an explicitly reduced expectedPlatforms key set");
    }
  } else if (!sameKeys(expectedPlatforms, EXPECTED_DESKTOP_PLATFORM_KEYS)) {
    throw new Error("a reduced expected platform key set requires allowPartial");
  }

  const macKeys = expectedPlatforms.filter((key) => has(MAC_KEYS, key));
  const appimageKeys = expectedPlatforms.filter((key) => has(APPIMAGE_KEYS, key));
  const platforms: UpdaterManifest["platforms"] = {};
  const add = (keys: readonly string[], artifact: SignedArtifact | null | undefined) => {
    if (!artifact || keys.length === 0) return;
    const signature = artifact.signature.trim();
    if (!signature) throw new Error(`empty signature for ${artifact.name}`);
    for (const key of keys) platforms[key] = { signature, url: assetUrl(input.repo, input.tag, artifact.name) };
  };
  add(macKeys, input.macos);
  add(appimageKeys, input.appimage);

  const manifest: UpdaterManifest = {
    version: input.version.replace(/^v/, ""),
    notes: input.notes,
    pub_date: input.pubDate,
    platforms,
  };
  assertValidUpdaterManifest(manifest, { expectedPlatforms });
  return manifest;
}
