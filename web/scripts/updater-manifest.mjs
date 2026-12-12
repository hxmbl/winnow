#!/usr/bin/env node
/**
 * Write and validate the Tauri updater's `latest.json` for a release (`.github/workflows/release.yml`).
 *
 *   node web/scripts/updater-manifest.mjs <dir-with-.sig-files> <version> <tag> <notes.md> <out.json> <release-assets.txt>
 *   node web/scripts/updater-manifest.mjs validate <latest.json> <release-assets.txt>
 *
 * Finds `*_universal.app.tar.gz.sig` and `*.AppImage.sig`, reads each signature, and
 * builds the manifest with `src/core/updates/manifest.ts`. The release-assets file is
 * one attached asset name per line (`gh release view --json assets --jq '.assets[].name'`).
 * The notes are the release's "What's new"; publishing can rewrite only the notes.
 *
 * Required platform keys default to every desktop updater target. Configuration:
 *   UPDATER_EXPECTED_PLATFORMS="darwin-aarch64,darwin-x86_64,..."  (comma-separated exact key set)
 *   UPDATER_ALLOW_PARTIAL_RELEASE=1                              (explicit reduced-platform opt-in)
 * `validate` reads TAG and GITHUB_REPOSITORY to check URLs against this release.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  APPIMAGE_KEYS,
  EXPECTED_DESKTOP_PLATFORM_KEYS,
  MAC_KEYS,
  assetUrl,
  assertValidUpdaterManifest,
  buildManifest,
} from "../src/core/updates/manifest.ts";

const FULL_PLATFORMS = [...EXPECTED_DESKTOP_PLATFORM_KEYS];
const REPO = process.env.GITHUB_REPOSITORY || "hxmbl/winnow";

const truthy = (value) => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
};

const splitPlatforms = (value) =>
  value
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);

const sorted = (keys) => [...keys].sort();
const sameKeys = (a, b) => {
  const left = sorted(a);
  const right = sorted(b);
  return left.length === right.length && left.every((key, index) => key === right[index]);
};

function readAssets(assetsFile) {
  return readFileSync(assetsFile, "utf8")
    .split(/\r?\n/)
    .map((name) => name.trim())
    .filter(Boolean);
}

function releaseConfiguration(env = process.env) {
  const allowPartial = truthy(env.UPDATER_ALLOW_PARTIAL_RELEASE);
  const rawExpected = env.UPDATER_EXPECTED_PLATFORMS;
  const configured = rawExpected?.trim();
  const expectedPlatforms = configured ? splitPlatforms(configured) : [...FULL_PLATFORMS];

  if (expectedPlatforms.length === 0) throw new Error("UPDATER_EXPECTED_PLATFORMS must name at least one platform key");
  if (new Set(expectedPlatforms).size !== expectedPlatforms.length) {
    throw new Error(`UPDATER_EXPECTED_PLATFORMS contains duplicates: ${expectedPlatforms.join(", ")}`);
  }
  const unknown = expectedPlatforms.filter((key) => !FULL_PLATFORMS.includes(key));
  if (unknown.length > 0) throw new Error(`UPDATER_EXPECTED_PLATFORMS has unknown key(s): ${unknown.join(", ")}`);

  if (allowPartial) {
    if (configured === undefined || !configured) {
      throw new Error(
        "UPDATER_ALLOW_PARTIAL_RELEASE requires UPDATER_EXPECTED_PLATFORMS to explicitly list the reduced key set",
      );
    }
  } else if (!sameKeys(expectedPlatforms, FULL_PLATFORMS)) {
    throw new Error(
      `a reduced UPDATER_EXPECTED_PLATFORMS key set requires UPDATER_ALLOW_PARTIAL_RELEASE=1; ` +
        `expected keys are ${FULL_PLATFORMS.join(", ")}`,
    );
  }

  return { allowPartial, expectedPlatforms };
}

function reportPartial(allowPartial, expectedPlatforms) {
  if (!allowPartial) return;
  const omitted = FULL_PLATFORMS.filter((key) => !expectedPlatforms.includes(key));
  console.log(
    `::warning title=Partial-platform release::Reduced updater platform support; ` +
      `supported: ${expectedPlatforms.join(", ")}; omitted: ${omitted.join(", ") || "(none)"}`,
  );
}

function usage() {
  console.error(
    "usage: updater-manifest.mjs <sig-dir> <version> <tag> <notes.md> <out.json> <release-assets.txt>\n" +
      "   or: updater-manifest.mjs validate <latest.json> <release-assets.txt>   (TAG selects the release)",
  );
  process.exit(2);
}

function validationOptions(expectedPlatforms, releaseAssets, tag) {
  return {
    expectedPlatforms,
    releaseAssets,
    urlPrefix: assetUrl(REPO, tag, ""),
  };
}

function validateMode(args) {
  const [manifestFile, assetsFile] = args;
  if (!manifestFile || !assetsFile) usage();
  const tag = process.env.TAG || process.env.RELEASE_TAG;
  if (!tag) throw new Error("validate needs TAG (or RELEASE_TAG) for same-release URL checks");

  const { allowPartial, expectedPlatforms } = releaseConfiguration(process.env);
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  assertValidUpdaterManifest(manifest, validationOptions(expectedPlatforms, readAssets(assetsFile), tag));
  reportPartial(allowPartial, expectedPlatforms);
  console.log(`Validated ${manifestFile}: ${sorted(Object.keys(manifest.platforms)).join(", ")}`);
}

function buildMode(args) {
  const [dir, version, tag, notesFile, out, assetsFile] = args;
  if (!dir || !version || !tag || !notesFile || !out || !assetsFile) usage();

  const { allowPartial, expectedPlatforms } = releaseConfiguration(process.env);
  const files = readdirSync(dir);
  const releaseAssets = readAssets(assetsFile);
  const artifact = (suffix) => {
    const sig = files.find((name) => name.endsWith(`${suffix}.sig`));
    if (!sig) return null;
    const name = sig.slice(0, -".sig".length);
    const signature = readFileSync(join(dir, sig), "utf8");
    if (!signature.trim()) throw new Error(`empty signature file ${join(dir, sig)} for ${name}`);
    return { name, signature };
  };

  const wantsMac = expectedPlatforms.some((key) => MAC_KEYS.includes(key));
  const wantsAppimage = expectedPlatforms.some((key) => APPIMAGE_KEYS.includes(key));
  const manifest = buildManifest(
    {
      version,
      tag,
      repo: REPO,
      notes: readFileSync(notesFile, "utf8").trim(),
      // PUB_DATE from the workflow (`date -u`), so the date does not depend on Node's locale.
      pubDate: process.env.PUB_DATE || new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      macos: wantsMac ? artifact("_universal.app.tar.gz") : null,
      appimage: wantsAppimage ? artifact(".AppImage") : null,
    },
    { expectedPlatforms, allowPartial },
  );

  // Re-check the exact generated JSON, including release-asset URLs and .sig files,
  // before anything can be written for a later upload step.
  assertValidUpdaterManifest(manifest, validationOptions(expectedPlatforms, releaseAssets, tag));
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  reportPartial(allowPartial, expectedPlatforms);
  console.log(`Wrote ${out}: ${Object.keys(manifest.platforms).join(", ")}`);
}

const args = process.argv.slice(2);
try {
  if (args[0] === "validate") validateMode(args.slice(1));
  else buildMode(args);
} catch (error) {
  console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
