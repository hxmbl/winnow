import { describe, expect, it } from "vitest";
import { TaskCancelled, TaskQueue, TaskQueueFull, mapPool } from "./pool";

/** A promise with its resolver outside, so a test decides when work finishes. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("mapPool", () => {
  it("never has more than `concurrency` workers in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    await mapPool(
      Array.from({ length: 50 }, (_, i) => i),
      8,
      async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await tick();
        inFlight -= 1;
      },
    );
    expect(peak).toBe(8);
  });

  it("starts items in list order and returns results in list order", async () => {
    const started: number[] = [];
    const results = await mapPool([5, 4, 3, 2, 1], 2, async (n) => {
      started.push(n);
      await new Promise((resolve) => setTimeout(resolve, n));
      return n * 10;
    });
    expect(started).toEqual([5, 4, 3, 2, 1]);
    expect(results).toEqual([50, 40, 30, 20, 10]);
  });

  it("awaits onResult before a lane takes its next item", async () => {
    const events: string[] = [];
    await mapPool([1, 2], 1, async (n) => {
      events.push(`work ${n}`);
      return n;
    }, async (n) => {
      await tick();
      events.push(`done ${n}`);
    });
    expect(events).toEqual(["work 1", "done 1", "work 2", "done 2"]);
  });

  it("handles an empty list and a silly concurrency", async () => {
    expect(await mapPool([], 8, async () => 1)).toEqual([]);
    expect(await mapPool([1, 2], 0, async (n) => n)).toEqual([1, 2]);
  });

  it("is serial at concurrency 1 — the old engine's behaviour", async () => {
    let inFlight = 0;
    let peak = 0;
    await mapPool([1, 2, 3], 1, async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await tick();
      inFlight -= 1;
    });
    expect(peak).toBe(1);
  });
});

describe("TaskQueue", () => {
  it("caps concurrency and runs high priority before queued low priority", async () => {
    const queue = new TaskQueue(1);
    const order: string[] = [];
    const first = deferred();
    const a = queue.push(async () => {
      order.push("low-a");
      await first.promise;
    }, "low");
    const b = queue.push(async () => void order.push("low-b"), "low");
    const c = queue.push(async () => void order.push("high-c"), "high");

    expect(queue.active).toBe(1);
    expect(queue.pending).toBe(2);
    first.resolve();
    await Promise.all([a, b, c]);
    // The running job is not preempted, but the high one overtakes the queued low one.
    expect(order).toEqual(["low-a", "high-c", "low-b"]);
  });

  it("settles each push with its task's value or error", async () => {
    const queue = new TaskQueue(2);
    await expect(queue.push(async () => 42)).resolves.toBe(42);
    await expect(queue.push(async () => {
      throw new Error("nope");
    })).rejects.toThrow("nope");
    // A failure does not wedge the queue.
    await expect(queue.push(async () => "after")).resolves.toBe("after");
  });

  it("clear drops queued work with TaskCancelled and lets running work finish", async () => {
    const queue = new TaskQueue(1);
    const gate = deferred();
    const running = queue.push(async () => {
      await gate.promise;
      return "ran";
    });
    const queued = queue.push(async () => "never");
    queue.clear();
    await expect(queued).rejects.toBeInstanceOf(TaskCancelled);
    gate.resolve();
    await expect(running).resolves.toBe("ran");
  });

  it("bounds pending work by dropping the oldest speculative job", async () => {
    const queue = new TaskQueue(1, 2);
    const gate = deferred();
    const running = queue.push(async () => {
      await gate.promise;
    });
    const first = queue.push(async () => "first", "low", "prefetch:1");
    const second = queue.push(async () => "second", "low", "prefetch:2");
    const third = queue.push(async () => "third", "low", "prefetch:3");

    await expect(first).rejects.toBeInstanceOf(TaskCancelled);
    expect(queue.stats).toMatchObject({ active: 1, pending: 2, pendingLow: 2, capacity: 2 });
    gate.resolve();
    await running;
    await expect(second).resolves.toBe("second");
    await expect(third).resolves.toBe("third");
  });

  it("lets an opened message evict queued prefetch when the queue is full", async () => {
    const queue = new TaskQueue(1, 1);
    const gate = deferred();
    const order: string[] = [];
    const running = queue.push(async () => {
      await gate.promise;
    });
    const prefetch = queue.push(async () => void order.push("prefetch"), "low", "prefetch:1");
    const opened = queue.push(async () => void order.push("opened"), "high");

    await expect(prefetch).rejects.toBeInstanceOf(TaskCancelled);
    expect(queue.stats.pendingHigh).toBe(1);
    gate.resolve();
    await Promise.all([running, opened]);
    expect(order).toEqual(["opened"]);
  });

  it("rejects work when the queue is full and nothing speculative is left", async () => {
    const queue = new TaskQueue(1, 1);
    const gate = deferred();
    const running = queue.push(async () => {
      await gate.promise;
    });
    const queued = queue.push(async () => "queued", "high");
    const overflow = queue.push(async () => "overflow", "low");

    await expect(overflow).rejects.toBeInstanceOf(TaskQueueFull);
    gate.resolve();
    await running;
    await expect(queued).resolves.toBe("queued");
  });

  it("keeps offline work when a speculative job would overflow the queue", async () => {
    const queue = new TaskQueue(1, 1);
    const gate = deferred();
    const running = queue.push(async () => {
      await gate.promise;
    });
    const offline = queue.push(async () => "offline", "low");
    const prefetch = queue.push(async () => "prefetch", "low", "prefetch:1");

    await expect(prefetch).rejects.toBeInstanceOf(TaskQueueFull);
    gate.resolve();
    await running;
    await expect(offline).resolves.toBe("offline");
  });

  it("lets an opened message displace offline work when there is no prefetch to drop", async () => {
    const queue = new TaskQueue(1, 1);
    const gate = deferred();
    const running = queue.push(async () => {
      await gate.promise;
    });
    const offline = queue.push(async () => "offline", "low");
    const opened = queue.push(async () => "opened", "high");

    await expect(offline).rejects.toBeInstanceOf(TaskCancelled);
    gate.resolve();
    await running;
    await expect(opened).resolves.toBe("opened");
  });

  it("never rejects an opened message when the pending slots are all opens", async () => {
    const queue = new TaskQueue(1, 1);
    const gate = deferred();
    const running = queue.push(async () => {
      await gate.promise;
    });
    const older = queue.push(async () => "older", "high");
    const newer = queue.push(async () => "newer", "high");

    // The reader has moved on: the older open goes, the newest stays queued.
    await expect(older).rejects.toBeInstanceOf(TaskCancelled);
    expect(queue.stats).toMatchObject({ pendingHigh: 1, pendingLow: 0 });
    gate.resolve();
    await running;
    await expect(newer).resolves.toBe("newer");
  });

  it("promotes queued prefetch out of its window and to the front", async () => {
    const queue = new TaskQueue(1, 10);
    const gate = deferred();
    const order: string[] = [];
    const running = queue.push(async () => {
      await gate.promise;
    });
    const first = queue.push(async () => void order.push("first"), "low", "prefetch:1");
    const target = queue.push(async () => void order.push("target"), "low", "prefetch-around:2:7");
    const last = queue.push(async () => void order.push("last"), "low", "prefetch:3");

    expect(queue.promote("prefetch-around:2:7")).toBe(true);
    expect(queue.stats).toMatchObject({ pendingHigh: 1, pendingLow: 2 });
    // A window swap no longer owns the promoted job.
    expect(queue.dropTagged("prefetch-around:")).toEqual([]);

    gate.resolve();
    await Promise.all([running, first, target, last]);
    expect(order).toEqual(["target", "first", "last"]);
  });

  it("does not promote work that is already running", async () => {
    const queue = new TaskQueue(1, 2);
    const gate = deferred();
    const running = queue.push(async () => {
      await gate.promise;
    }, "low", "prefetch:1");

    expect(queue.promote("prefetch:1")).toBe(false);
    expect(queue.stats).toMatchObject({ active: 1, pendingHigh: 0, pendingLow: 0 });
    gate.resolve();
    await running;
  });

  it("moves a reopened opened-message job ahead of opens queued after it", async () => {
    const queue = new TaskQueue(1, 10);
    const gate = deferred();
    const order: string[] = [];
    const running = queue.push(async () => {
      await gate.promise;
    });
    const first = queue.push(async () => void order.push("first"), "high", "open:1");
    const second = queue.push(async () => void order.push("second"), "high", "open:2");

    // Newer opens are unshifted, so `second` is ahead of `first`. Reopening the first
    // message keeps its queue identity and brings it back to the front.
    expect(queue.promote("open:1", "open:1")).toBe(true);
    expect(queue.stats).toMatchObject({ pendingHigh: 2, pendingLow: 0 });
    gate.resolve();
    await Promise.all([running, first, second]);
    expect(order).toEqual(["first", "second"]);
  });

  it("drops only queued jobs with a matching tag", async () => {
    const queue = new TaskQueue(1, 10);
    const gate = deferred();
    const running = queue.push(async () => {
      await gate.promise;
    });
    const oldPrefetch = queue.push(async () => "old-prefetch", "low", "prefetch-around:1:11");
    const inbox = queue.push(async () => "inbox", "low", "prefetch-inbox:12");
    const untagged = queue.push(async () => "offline", "low");

    const dropped = queue.dropTagged("prefetch-around:");
    expect(dropped).toEqual(["prefetch-around:1:11"]);
    await expect(oldPrefetch).rejects.toBeInstanceOf(TaskCancelled);
    expect(queue.stats.pending).toBe(2);
    gate.resolve();
    await running;
    await expect(inbox).resolves.toBe("inbox");
    await expect(untagged).resolves.toBe("offline");
  });
});
