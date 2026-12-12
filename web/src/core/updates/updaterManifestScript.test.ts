import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EXPECTED_DESKTOP_PLATFORM_KEYS, MAC_KEYS } from "./manifest";

const script = resolve(process.cwd(), "scripts/updater-manifest.mjs");
const version = "1.5.0";
const tag = "v1.5.0";
const repo = "hxmbl/winnow";
const universalTarball = `Winnow_${version}_universal.app.tar.gz`;
const appImage = `Winnow_${version}_amd64.AppImage`;
const universalSig = `${universalTarball}.sig`;
const appImageSig = `${appImage}.sig`;
const releaseAssets = [universalTarball, universalSig, appImage, appImageSig];

function resetSignatures(sigs: string): void {
  writeFileSync(join(sigs, universalSig), "universal-signature\n");
  writeFileSync(join(sigs, appImageSig), "appimage-signature\n");
}

function invoke(sigs: string, assets: string, out: string, args?: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, args ?? [script, sigs, version, tag, join(sigs, "notes.md"), out, assets], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_REPOSITORY: repo,
      PUB_DATE: "2026-10-21T18:00:00Z",
      TAG: tag,
      UPDATER_ALLOW_PARTIAL_RELEASE: "",
      UPDATER_EXPECTED_PLATFORMS: "",
      ...extraEnv,
    },
  });
}

describe("updater-manifest.mjs artifact validation", () => {
  it("accepts complete artifacts, rejects each incomplete artifact set, and validates output", () => {
    const root = mkdtempSync(join(tmpdir(), "winnow-updater-manifest-"));
    try {
      const sigs = join(root, "sigs");
      mkdirSync(sigs);
      writeFileSync(join(sigs, "notes.md"), "## What's Changed\n* Automatic updates\n");
      const assets = join(root, "release-assets.txt");
      writeFileSync(assets, `${releaseAssets.join("\n")}\n`);
      const out = join(root, "latest.json");

      resetSignatures(sigs);
      const complete = invoke(sigs, assets, out);
      expect(complete.status, complete.stderr).toBe(0);
      const manifest = JSON.parse(readFileSync(out, "utf8")) as { platforms: Record<string, unknown> };
      expect(Object.keys(manifest.platforms).sort()).toEqual([...EXPECTED_DESKTOP_PLATFORM_KEYS].sort());

      const validation = invoke(sigs, assets, out, [script, "validate", out, assets]);
      expect(validation.status, validation.stderr).toBe(0);

      for (const sig of [universalSig, appImageSig]) {
        resetSignatures(sigs);
        unlinkSync(join(sigs, sig));
        const incomplete = invoke(sigs, assets, join(root, `incomplete-${sig}.json`));
        expect(incomplete.status).not.toBe(0);
        expect(incomplete.stderr).toContain("missing platform");
      }

      resetSignatures(sigs);
      writeFileSync(assets, `${[universalSig, appImageSig].join("\n")}\n`);
      const incompleteRelease = invoke(sigs, assets, join(root, "incomplete-release.json"));
      expect(incompleteRelease.status).not.toBe(0);
      expect(incompleteRelease.stderr).toContain("URL asset is not attached to this release");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires explicit opt-in for reduced keys and prints supported and omitted platforms", () => {
    const root = mkdtempSync(join(tmpdir(), "winnow-updater-partial-"));
    try {
      const sigs = join(root, "sigs");
      mkdirSync(sigs);
      writeFileSync(join(sigs, "notes.md"), "notes\n");
      resetSignatures(sigs);
      const assets = join(root, "release-assets.txt");
      writeFileSync(assets, `${releaseAssets.join("\n")}\n`);
      const reduced = { UPDATER_EXPECTED_PLATFORMS: [...MAC_KEYS].join(",") };

      const rejected = invoke(sigs, assets, join(root, "rejected.json"), undefined, reduced);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain("UPDATER_ALLOW_PARTIAL_RELEASE=1");

      const accepted = invoke(sigs, assets, join(root, "partial.json"), undefined, {
        ...reduced,
        UPDATER_ALLOW_PARTIAL_RELEASE: "1",
      });
      expect(accepted.status, accepted.stderr).toBe(0);
      expect(accepted.stderr + accepted.stdout).toContain("Partial-platform release");
      expect(accepted.stderr + accepted.stdout).toContain(`supported: ${[...MAC_KEYS].join(", ")}`);
      expect(accepted.stderr + accepted.stdout).toContain("omitted: linux-x86_64, linux-x86_64-appimage");
      const manifest = JSON.parse(readFileSync(join(root, "partial.json"), "utf8")) as { platforms: Record<string, unknown> };
      expect(Object.keys(manifest.platforms).sort()).toEqual([...MAC_KEYS].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
