import { describe, expect, it } from "vitest";

import { DEFAULT_BODY_CACHE_BUDGET_BYTES, BodyCache, BODY_BYTES_PER_CHAR } from "./bodyCache";

const bytes = (text: string) => text.length * BODY_BYTES_PER_CHAR;

describe("BodyCache", () => {
  it("counts the bytes it holds", () => {
    const cache = new BodyCache();
    cache.set(1, "abc");
    cache.set(2, "defgh");

    expect(cache.stats()).toMatchObject({
      entries: 2,
      bytes: bytes("abc") + bytes("defgh"),
      budgetBytes: DEFAULT_BODY_CACHE_BUDGET_BYTES,
      evictions: 0,
    });
  });

  it("updates the accounting when a body is replaced", () => {
    const cache = new BodyCache();
    cache.set(1, "long body");
    cache.set(1, "short");

    expect(cache.stats()).toMatchObject({ entries: 1, bytes: bytes("short") });
    expect(cache.get(1)).toBe("short");
  });

  it("evicts the least recently used entry first", () => {
    const cache = new BodyCache([], { budgetBytes: bytes("aaaa") * 2 });
    cache.set(1, "aaaa");
    cache.set(2, "bbbb");

    // Reading 1 makes 2 the oldest.
    expect(cache.get(1)).toBe("aaaa");
    cache.set(3, "cccc");

    expect(cache.has(2)).toBe(false);
    expect(cache.has(1)).toBe(true);
    expect(cache.has(3)).toBe(true);
    expect(cache.stats().bytes).toBeLessThanOrEqual(bytes("aaaa") * 2);
  });

  it("keeps the newest entry even when it alone is over budget", () => {
    // A soft cap: one enormous newsletter should render, not go blank.
    const cache = new BodyCache([], { budgetBytes: bytes("aa") });
    cache.set(1, "a".repeat(100));

    expect(cache.get(1)).toHaveLength(100);
    expect(cache.stats()).toMatchObject({ entries: 1, bytes: bytes("a".repeat(100)), evictions: 0 });
  });

  it("drops everything older than an oversized entry", () => {
    const cache = new BodyCache([], { budgetBytes: bytes("aa") });
    cache.set(1, "a");
    cache.set(2, "b");
    cache.set(3, "c".repeat(100));

    expect([...cache.keys()]).toEqual([3]);
    expect(cache.stats().evictions).toBe(2);
  });

  it("reports every eviction to the caller", () => {
    const evicted: number[] = [];
    const cache = new BodyCache([], { budgetBytes: bytes("aa"), onEvict: (id) => evicted.push(id) });
    cache.set(1, "a");
    cache.set(2, "b");
    cache.set(3, "c");

    expect(evicted).toEqual([1]);
  });

  it("accounts for delete and clear", () => {
    const cache = new BodyCache();
    cache.set(1, "aaaa");
    cache.set(2, "bbbb");

    expect(cache.delete(1)).toBe(true);
    expect(cache.delete(1)).toBe(false);
    expect(cache.stats()).toMatchObject({ entries: 1, bytes: bytes("bbbb") });

    cache.clear();
    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0 });
  });

  it("honours the budget while filling from a sync", () => {
    const cache = new BodyCache(
      [
        [1, "aaaa"],
        [2, "bbbb"],
        [3, "cccc"],
      ],
      { budgetBytes: bytes("aaaa") * 2 },
    );

    // The most recent entries survive; the oldest fall away.
    expect([...cache.keys()]).toEqual([2, 3]);
    expect(cache.stats().bytes).toBe(bytes("bbbb") + bytes("cccc"));
  });
});
