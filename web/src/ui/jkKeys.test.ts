import { describe, expect, it } from "vitest";
import { jkArrow, stepIndex } from "./jkKeys";
import { moveCategory } from "./settingsView";
import { nextEnabled } from "./selectMenu";

describe("j and k as arrows (STRM-787)", () => {
  it("maps plain j to ArrowDown and k to ArrowUp", () => {
    expect(jkArrow({ key: "j" })).toBe("ArrowDown");
    expect(jkArrow({ key: "k" })).toBe("ArrowUp");
  });

  it("leaves modified, uppercase and other keys alone", () => {
    expect(jkArrow({ key: "j", metaKey: true })).toBe("j");
    expect(jkArrow({ key: "k", ctrlKey: true })).toBe("k");
    expect(jkArrow({ key: "j", altKey: true })).toBe("j");
    expect(jkArrow({ key: "J", shiftKey: true })).toBe("J");
    expect(jkArrow({ key: "ArrowDown" })).toBe("ArrowDown");
    expect(jkArrow({ key: "Enter" })).toBe("Enter");
  });

  it("steps through a sidebar's rows, wrapping, and starts from an end with no focus", () => {
    expect(stepIndex(4, 0, 1)).toBe(1);
    expect(stepIndex(4, 3, 1)).toBe(0);
    expect(stepIndex(4, 0, -1)).toBe(3);
    expect(stepIndex(4, -1, 1)).toBe(0);
    expect(stepIndex(4, -1, -1)).toBe(3);
    expect(stepIndex(0, -1, 1)).toBe(-1);
  });

  it("moves the Settings category list with j and k", () => {
    const all = ["general", "reading", "privacy"] as never[];
    expect(moveCategory(all, all[0], jkArrow({ key: "j" }))).toBe(all[1]);
    expect(moveCategory(all, all[0], jkArrow({ key: "k" }))).toBe(all[2]);
  });

  it("moves a Settings dropdown over its enabled values with j and k", () => {
    const enabled = [true, false, true];
    expect(nextEnabled(enabled, 0, jkArrow({ key: "j" }) === "ArrowDown" ? 1 : -1)).toBe(2);
    expect(nextEnabled(enabled, 0, jkArrow({ key: "k" }) === "ArrowUp" ? -1 : 1)).toBe(2);
  });
});
