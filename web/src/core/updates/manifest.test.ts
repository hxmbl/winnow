import { describe, expect, it } from "vitest";
import {
  APPIMAGE_KEYS,
  EXPECTED_DESKTOP_PLATFORM_KEYS,
  MAC_KEYS,
  assetUrl,
  assertValidUpdaterManifest,
  buildManifest,
  updaterManifestErrors,
} from "./manifest";

const input = {
  version: "1.5.0",
  tag: "v1.5.0",
  repo: "hxmbl/winnow",
  notes: "## What's Changed\n* Automatic updates",
  pubDate: "2026-10-21T18:00:00Z",
  macos: { name: "Winnow_1.5.0_universal.app.tar.gz", signature: "c2lnLW1hYw==\n" },
  appimage: { name: "Winnow_1.5.0_amd64.AppImage", signature: "c2lnLWxpbnV4" },
};

describe("latest.json", () => {
  it("points both mac architectures at the one universal tarball", () => {
    const manifest = buildManifest(input);
    const url = "https://github.com/hxmbl/winnow/releases/download/v1.5.0/Winnow_1.5.0_universal.app.tar.gz";
    for (const key of MAC_KEYS) expect(manifest.platforms[key]).toEqual({ signature: "c2lnLW1hYw==", url });
    expect(manifest.platforms["darwin-aarch64"]).toEqual(manifest.platforms["darwin-x86_64"]);
  });

  it("points Linux at the AppImage, and carries the version, notes and date", () => {
    const manifest = buildManifest(input);
    for (const key of APPIMAGE_KEYS) {
      expect(manifest.platforms[key].url).toBe(
        "https://github.com/hxmbl/winnow/releases/download/v1.5.0/Winnow_1.5.0_amd64.AppImage",
      );
    }
    expect(manifest.version).toBe("1.5.0");
    expect(manifest.notes).toContain("Automatic updates");
    expect(manifest.pub_date).toBe("2026-10-21T18:00:00Z");
    expect(Object.keys(manifest.platforms).sort()).toEqual([...MAC_KEYS, ...APPIMAGE_KEYS].sort());
  });

  it("rejects any missing desktop target and any missing or empty signature in a normal release", () => {
    let message = "";
    try {
      buildManifest({ ...input, macos: null });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    for (const key of MAC_KEYS) expect(message).toContain(`missing platform: ${key}`);

    expect(() => buildManifest({ ...input, macos: null, appimage: null })).toThrow(/missing platform/);
    expect(() => buildManifest({ ...input, appimage: { name: "x.AppImage", signature: "  " } })).toThrow(/empty signature/);
    expect(() => buildManifest({ ...input, macos: { name: "x.app.tar.gz", signature: "" } })).toThrow(/empty signature/);
  });

  it("validates a complete generated manifest against schema, exact keys, and same-release assets", () => {
    const manifest = buildManifest(input);
    expect(Object.keys(manifest.platforms).sort()).toEqual([...EXPECTED_DESKTOP_PLATFORM_KEYS].sort());

    const attached = new Set<string>();
    for (const platform of Object.values(manifest.platforms)) {
      const name = platform.url.slice(platform.url.lastIndexOf("/") + 1);
      attached.add(decodeURIComponent(name));
      attached.add(`${decodeURIComponent(name)}.sig`);
    }
    const options = {
      releaseAssets: [...attached],
      urlPrefix: assetUrl(input.repo, input.tag, ""),
    };
    expect(() => assertValidUpdaterManifest(manifest, options)).not.toThrow();

    for (const key of EXPECTED_DESKTOP_PLATFORM_KEYS) {
      const incomplete = { ...manifest, platforms: { ...manifest.platforms } };
      delete incomplete.platforms[key];
      expect(updaterManifestErrors(incomplete, options)).toContain(`missing platform: ${key}`);
    }
  });

  it("rejects unexpected keys, bad schema, empty signatures, foreign URLs, and absent release assets", () => {
    const manifest = buildManifest(input);
    const [key, platform] = Object.entries(manifest.platforms)[0];
    const attachedName = decodeURIComponent(platform.url.slice(platform.url.lastIndexOf("/") + 1));

    expect(updaterManifestErrors({ ...manifest, platforms: { ...manifest.platforms, extra: platform } })).toContain(
      "unexpected platform: extra",
    );
    expect(updaterManifestErrors({ ...manifest, version: "" })).toContain("schema: `version` is required");
    expect(updaterManifestErrors({ ...manifest, version: "1.5" })).toContain("schema: `version` must be valid semver");
    expect(updaterManifestErrors({ ...manifest, pub_date: "not a date" })).toContain(
      "schema: `pub_date` must be an RFC 3339 timestamp",
    );
    expect(updaterManifestErrors({ ...manifest, pub_date: "2026-02-30T18:00:00Z" })).toContain(
      "schema: `pub_date` must be an RFC 3339 timestamp",
    );
    expect(updaterManifestErrors({ ...manifest, pub_date: "2026-02-28T18:00:00Z" })).not.toContain(
      "schema: `pub_date` must be an RFC 3339 timestamp",
    );
    for (const bad of ["2026-02-28T24:00:00Z", "2026-02-28T23:60:00Z", "2026-02-28T12:00:00+24:00"]) {
      expect(updaterManifestErrors({ ...manifest, pub_date: bad })).toContain(
        "schema: `pub_date` must be an RFC 3339 timestamp",
      );
    }
    expect(updaterManifestErrors({ ...manifest, pub_date: "2026-02-28T23:59:59Z" })).not.toContain(
      "schema: `pub_date` must be an RFC 3339 timestamp",
    );
    expect(
      updaterManifestErrors({ ...manifest, platforms: { ...manifest.platforms, [key]: { ...platform, signature: " " } } }),
    ).toContain(`platform ${key}: \`signature\` is missing or empty`);
    expect(
      updaterManifestErrors(
        { ...manifest, platforms: { ...manifest.platforms, [key]: { ...platform, url: "https://example.com/x" } } },
        { urlPrefix: assetUrl(input.repo, input.tag, "") },
      ),
    ).toContain(`platform ${key}: URL is not in this release (https://example.com/x)`);
    const escapedReleaseUrl = platform.url.replace(`/${input.tag}/`, `/${input.tag}/../v1.4.0/`);
    expect(
      updaterManifestErrors(
        { ...manifest, platforms: { ...manifest.platforms, [key]: { ...platform, url: escapedReleaseUrl } } },
        { urlPrefix: assetUrl(input.repo, input.tag, "") },
      ),
    ).toContain(`platform ${key}: URL is not in this release (${escapedReleaseUrl})`);
    const extraPathUrl = platform.url.replace(`/${input.tag}/`, `/${input.tag}/extra/`);
    expect(
      updaterManifestErrors(
        { ...manifest, platforms: { ...manifest.platforms, [key]: { ...platform, url: extraPathUrl } } },
        { urlPrefix: assetUrl(input.repo, input.tag, "") },
      ),
    ).toContain(`platform ${key}: URL is not in this release (${extraPathUrl})`);
    expect(updaterManifestErrors(manifest, { releaseAssets: [] })).toContain(
      `platform ${key}: URL asset is not attached to this release (${attachedName})`,
    );
  });

  it("supports only an explicitly reduced, explicitly requested platform key set", () => {
    const partial = buildManifest(
      { ...input, appimage: null },
      { expectedPlatforms: [...MAC_KEYS], allowPartial: true },
    );
    expect(Object.keys(partial.platforms).sort()).toEqual([...MAC_KEYS].sort());

    expect(() => buildManifest({ ...input, appimage: null }, { expectedPlatforms: [...MAC_KEYS] })).toThrow(
      /allowPartial/,
    );
    expect(() => buildManifest(input, { expectedPlatforms: [...MAC_KEYS], allowPartial: true })).not.toThrow();
  });

  it("escapes asset names in URLs", () => {
    expect(assetUrl("hxmbl/winnow", "v1.5.0", "a b.tar.gz")).toBe(
      "https://github.com/hxmbl/winnow/releases/download/v1.5.0/a%20b.tar.gz",
    );
  });
});
