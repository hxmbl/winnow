import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { execFile, writeFile } = vi.hoisted(() => ({
  execFile: vi.fn<(command: string, args: string[]) => string>(),
  writeFile: vi.fn<(path: string, contents: string) => void>(),
}));
vi.mock("node:child_process", () => ({ execFileSync: execFile }));
vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
  writeFileSync: writeFile,
}));

const originalArgv = process.argv;
const cliExit = new Error("CLI exited");
const app = (bundle: string, pids?: string) => [
  `"Winnow" bundleID="${bundle}"`,
  ...(pids === undefined ? [] : [`    coalition: 42 { ${pids} }`]),
].join("\n");

type ProcessSample = {
  executable?: string;
  usage?: string;
  footprint?: string;
  summary?: string;
};

function mockMacOS(listing: string, samples: Record<string, ProcessSample> = {}) {
  execFile.mockImplementation((command, args) => {
    if (command === "lsappinfo" && args.join(" ") === "list") return listing;
    const sample = samples[args.at(-1) ?? ""];
    if (sample) {
      const invocation = [command, ...args.slice(0, -1)].join(" ");
      const output = {
        "ps -o comm= -p": sample.executable,
        "ps -o rss= -o %cpu= -p": sample.usage,
        "footprint -p": sample.footprint,
        "vmmap -summary": sample.summary,
      }[invocation];
      if (output !== undefined) return output;
    }
    throw new Error(`Command unavailable: ${command} ${args.join(" ")}`);
  });
}

async function runSampler(...args: string[]) {
  process.argv = [process.execPath, "memory-footprint.mjs", ...args];
  await import("../../../scripts/memory-footprint.mjs");
}

const stdout = () => vi.mocked(console.log).mock.calls.flat().join("\n");

async function expectCliError(args: string[], exitCode: number, diagnostic: string | RegExp) {
  await expect(runSampler(...args)).rejects.toBe(cliExit);
  expect(process.exit).toHaveBeenCalledExactlyOnceWith(exitCode);
  expect(console.error).toHaveBeenCalledExactlyOnceWith(diagnostic);
  expect(console.log).not.toHaveBeenCalled();
  expect(writeFile).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetModules();
  execFile.mockReset();
  writeFile.mockReset();
  vi.spyOn(process, "exit").mockImplementation(() => { throw cliExit; });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-12T09:10:11Z"));
});

afterEach(() => {
  process.argv = originalArgv;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("memory footprint sampler", () => {
  it.each([
    ["bundle", []],
    ["samples", ["--peak"]],
    ["interval", ["--out", "unused.csv"]],
    ["out", []],
  ] as const)("rejects --%s without an operand before running any commands", async (option, tail) => {
    await expectCliError([`--${option}`, ...tail], 2, `--${option} needs a value`);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([
    ["samples", "0", "an integer", 1],
    ["samples", "1.5", "an integer", 1],
    ["samples", "abc", "an integer", 1],
    ["interval", "0.009", "a number", 0.01],
    ["interval", "-1", "a number", 0.01],
    ["interval", "Infinity", "a number", 0.01],
  ])("rejects --%s %s before sampling", async (option, input, kind, minimum) => {
    await expectCliError(
      [`--${option}`, input], 2,
      `--${option} must be ${kind} of at least ${minimum} (got "${input}")`,
    );
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([
    ["a different bundle", app("app.winnow.desktop.copy", "301")],
    ["an entry without a coalition", app("app.winnow.desktop")],
    ["unavailable LaunchServices output", undefined],
  ])("reports no running app for %s", async (_scenario, listing) => {
    if (listing !== undefined) mockMacOS(listing);
    else execFile.mockImplementation(() => { throw new Error("lsappinfo unavailable"); });
    await expectCliError(["--peak", "--out", "unused.csv"], 1, 'No running app with bundle id "app.winnow.desktop".');
    expect(execFile.mock.calls.map(([command]) => command)).toEqual(["lsappinfo"]);
  });

  it("samples the default bundle six times and waits only between samples", async () => {
    mockMacOS(app("app.winnow.desktop", "101"), {
      "101": { executable: "/Applications/Winnow.app/Contents/MacOS/winnow", usage: "1024 0", footprint: "Footprint: 3 MB" },
    });

    await runSampler();

    expect(stdout()).toContain("bundle app.winnow.desktop  pids 101");
    expect(stdout().split("\n").slice(2).map((row) => row.trim().split(/\s+/))).toEqual(
      [1, 2, 3, 4, 5, 6].map((sample) => ["09:10:11", String(sample), "main", "1", "0", "3"]),
    );
    expect(vi.mocked(Atomics.wait).mock.calls.map((call) => call[3])).toEqual([5000, 5000, 5000, 5000, 5000]);
    expect(writeFile).not.toHaveBeenCalled();
    expect(execFile.mock.calls.some(([command]) => command === "vmmap")).toBe(false);
  });

  it("writes CSV for only the selected coalition, retaining zero and missing measurements distinctly", async () => {
    const bundle = "app.winnow.profile";
    mockMacOS([app(`${bundle}.other`, "301"), app(bundle, " 101   102\t103 104 105 106 107 "), app("app.winnow.desktop", "401")].join("\n"), {
      "101": { executable: "/Applications/Winnow Profile.app/Contents/MacOS/winnow", usage: " 1536  2.5 ", footprint: "Footprint: 35.6 MB" },
      "102": { executable: "com.apple.WebKit.WebContent", usage: "2048 0.5", footprint: "Footprint: 1.25 GB" },
      "103": { executable: "com.apple.WebKit.Networking", usage: "512 0", footprint: "Footprint: 768 KB" },
      "104": { executable: "com.apple.WebKit.GPU", usage: "0 0", footprint: "Footprint: 256 KB" },
      "105": { executable: "com.apple.audio.SandboxHelper", footprint: "Footprint: unavailable" },
      "106": { executable: "com.apple.MTLCompilerService", usage: "2048 0" },
      "107": { executable: "/usr/libexec/other", usage: "1024 1", footprint: "Footprint: 4 MB" },
    });

    await runSampler("--bundle", bundle, "--samples", "2", "--interval", "0.01", "--out", "memory report.csv");

    const processRows = [
      "101,main,2,2.5,36",
      "102,webcontent,2,0.5,1280",
      "103,networking,1,0,1",
      "104,gpu,0,0,0",
      "105,audio,0,0,",
      "106,metal,2,0,",
      "107,helper,1,1,4",
    ];
    expect(writeFile).toHaveBeenCalledExactlyOnceWith("memory report.csv", [
      "time,sample,pid,role,rss_mb,cpu,footprint_mb",
      ...[1, 2].flatMap((sample) => processRows.map((row) => `09:10:11,${sample},${row}`)),
      "",
    ].join("\n"));
    expect(stdout()).toMatch(/audio\s+0\s+0\s+\?/);
    expect(stdout()).toContain("wrote memory report.csv");
    expect(vi.mocked(Atomics.wait).mock.calls.map((call) => call[3])).toEqual([10]);
  });

  it("prints available peaks and only the relevant WebContent regions", async () => {
    mockMacOS(app("app.winnow.desktop", "101 102 103 104"), {
      "101": {
        executable: "/Applications/Winnow.app/Contents/MacOS/winnow",
        summary: "Physical footprint: 35M\nREGION TYPE\nMALLOC_SMALL  9M",
      },
      "102": {
        executable: "com.apple.WebKit.WebContent",
        summary: [
          "Physical footprint: 207M",
          "Physical footprint (peak): 731M",
          "",
          "REGION TYPE                       DIRTY",
          "WebKit Malloc                      124M",
          "JS JIT generated code               7M",
          "owned unmapped (graphics)           61M",
          "STACK                               12M",
          "",
          "MALLOC_TINY                         99M",
        ].join("\n"),
      },
      "103": { executable: "com.apple.WebKit.GPU", summary: "Physical footprint (peak): 5M" },
      "104": { executable: "com.apple.WebKit.Networking" },
    });

    await runSampler("--samples", "1", "--peak");

    expect(stdout()).toContain("main [101] current 35M, peak unknown");
    expect(stdout()).toContain("webcontent [102] current 207M, peak 731M");
    expect(stdout()).toContain("WebKit Malloc                      124M");
    expect(stdout()).toContain("JS JIT generated code               7M");
    expect(stdout()).toContain("owned unmapped (graphics)           61M");
    expect(stdout()).not.toMatch(/MALLOC_SMALL|MALLOC_TINY|STACK|\[103\]|\[104\]/);
    expect(Atomics.wait).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });
});
