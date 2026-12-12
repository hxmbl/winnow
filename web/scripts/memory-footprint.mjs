/**
 * Sample the physical footprint of a running macOS app and its WebKit helpers.
 *
 * `ps` RSS is a poor metric for WKWebView: idle WebContent often reports a low RSS
 * because much of its dirty memory has been swapped out. `footprint -p` reports the
 * process's physical footprint (dirty + compressed + IOKit), which is what Activity
 * Monitor's "Memory" column approximates and what we want to compare over time.
 *
 * WebKit runs each web view out of process, so the app's "memory" is the coalition:
 * the Tauri host plus WebKit's Networking, GPU, and WebContent XPC services. macOS
 * records that coalition in LaunchServices; we read it rather than guessing by name,
 * so other apps' WebKit processes cannot be counted by accident.
 *
 * Usage (macOS only):
 *
 *   node scripts/memory-footprint.mjs
 *   node scripts/memory-footprint.mjs --bundle app.winnow.desktop --samples 12 --interval 5
 *   node scripts/memory-footprint.mjs --out /tmp/winnow-memory.csv --peak
 *
 * `--peak` also prints each process's lifetime peak and the WebContent region
 * breakdown from `vmmap -summary` at the end of the run.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const value = args[i + 1];
  // A present option with no operand (or followed by another option) is a mistake, not
  // an absent option: failing here beats silently sampling with a default or null.
  if (value === undefined || value.startsWith("--")) {
    console.error(`--${name} needs a value`);
    process.exit(2);
  }
  return value;
};
const numberOption = (name, fallback, { integer = false, min = 0 } = {}) => {
  const raw = option(name, fallback);
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    console.error(`--${name} must be ${integer ? "an integer" : "a number"} of at least ${min} (got "${raw}")`);
    process.exit(2);
  }
  return value;
};
const flag = (name) => args.includes(`--${name}`);

const BUNDLE = option("bundle", "app.winnow.desktop");
const SAMPLES = numberOption("samples", "6", { integer: true, min: 1 });
const INTERVAL = numberOption("interval", "5", { min: 0.01 });
const OUT = option("out", null);
const PEAK = flag("peak");

function run(command, argv) {
  try {
    return execFileSync(command, argv, { encoding: "utf8", timeout: 15_000 });
  } catch {
    return "";
  }
}

function coalitionPids(bundle) {
  const listing = run("lsappinfo", ["list"]);
  const lines = listing.split("\n");
  const start = lines.findIndex((line) => line.includes(`bundleID="${bundle}"`));
  if (start < 0) return [];
  for (let i = start; i < Math.min(lines.length, start + 20); i += 1) {
    const match = lines[i].match(/coalition: \d+\s+\{\s*([\d\s]+)\s*\}/);
    if (match) return match[1].trim().split(/\s+/).map(Number);
  }
  return [];
}

function roleOf(pid) {
  const command = run("ps", ["-o", "comm=", "-p", String(pid)]).trim();
  if (command.endsWith("/winnow")) return "main";
  if (command.includes("WebKit.Networking")) return "networking";
  if (command.includes("WebKit.GPU")) return "gpu";
  if (command.includes("WebKit.WebContent")) return "webcontent";
  if (command.includes("audio.SandboxHelper")) return "audio";
  if (command.includes("MTLCompilerService")) return "metal";
  return "helper";
}

function footprintMB(pid) {
  const text = run("footprint", ["-p", String(pid)]);
  const match = text.match(/Footprint:\s+([\d.]+)\s+(KB|MB|GB)/);
  if (!match) return null;
  const value = Number(match[1]);
  return Math.round(value * (match[2] === "GB" ? 1024 : match[2] === "KB" ? 1 / 1024 : 1));
}

function psFields(pid) {
  const [rss, cpu] = run("ps", ["-o", "rss=", "-o", "%cpu=", "-p", String(pid)]).trim().split(/\s+/);
  return { rssKB: Number(rss) || 0, cpu: Number(cpu) || 0 };
}

function peakReport(pids) {
  for (const pid of pids) {
    const summary = run("vmmap", ["-summary", String(pid)]);
    const peak = summary.match(/Physical footprint \(peak\):\s+(\S+)/);
    const current = summary.match(/Physical footprint:\s+(\S+)/);
    if (!current) continue;
    console.log(`\n${roleOf(pid)} [${pid}] current ${current[1]}, peak ${peak ? peak[1] : "unknown"}`);
    if (roleOf(pid) !== "webcontent") continue;
    const table = summary.match(/REGION TYPE[\s\S]*?(?=\n\n|\nTOTAL, minus|$)/);
    if (!table) continue;
    const wanted = /(WebKit Malloc|JS JIT|JS VM Gigacage|MALLOC_SMALL|MALLOC_TINY|MALLOC_NANO|owned unmapped \(graphics\))/;
    for (const line of table[0].split("\n")) {
      if (wanted.test(line)) console.log(`  ${line.trim()}`);
    }
  }
}

const pids = coalitionPids(BUNDLE);
if (pids.length === 0) {
  console.error(`No running app with bundle id "${BUNDLE}".`);
  process.exit(1);
}

const rows = [];
console.log(`bundle ${BUNDLE}  pids ${pids.join(" ")}`);
console.log("time      sample  role        rss(MB)  cpu%  footprint(MB)");
for (let sample = 1; sample <= SAMPLES; sample += 1) {
  const time = new Date().toISOString().slice(11, 19);
  for (const pid of pids) {
    const role = roleOf(pid);
    const memory = footprintMB(pid);
    const { rssKB, cpu } = psFields(pid);
    rows.push({ time, sample, pid, role, rssMB: Math.round(rssKB / 1024), cpu, footprintMB: memory });
    console.log(
      `${time}  ${String(sample).padStart(6)}  ${role.padEnd(10)}  ${String(Math.round(rssKB / 1024)).padStart(7)}  ${String(cpu).padStart(4)}  ${String(memory ?? "?").padStart(13)}`,
    );
  }
  if (sample < SAMPLES) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, INTERVAL * 1000);
}

if (OUT) {
  const csv = [
    "time,sample,pid,role,rss_mb,cpu,footprint_mb",
    ...rows.map((row) => [row.time, row.sample, row.pid, row.role, row.rssMB, row.cpu, row.footprintMB ?? ""].join(",")),
  ].join("\n");
  writeFileSync(OUT, `${csv}\n`);
  console.log(`\nwrote ${OUT}`);
}

if (PEAK) peakReport(pids);
