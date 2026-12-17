/**
 * The store's half of multi-account (1.4.0): entering an account replaces the screen
 * and the per-account learning without erasing anything; a notification's message opens
 * in the reader, fetched first when it is not cached; the From picker's defaults; and the
 * light sync of an account that is not open.
 */

import { describe, expect, it } from "vitest";
import { WinnowStore, type MailBackend } from "./store";
import { LearningModel } from "../learn/learning";
import { defaultFromAccount, draftFromAnotherAccount } from "../mail/fromAccount";
import { LightSync, MAX_LOOKUP_ATTEMPTS } from "../session/lightSync";
import { GmailError } from "../gmail/dto";
import type { Draft, Email } from "../model/email";
import { hashId } from "../model/ids";
import type { GmailClient } from "../gmail/client";

function email(gmailId: string, fields: Partial<Email> = {}): Email {
  return {
    id: hashId(gmailId),
    gmailId,
    threadId: `t-${gmailId}`,
    sender: "ada@example.com",
    subject: `subject ${gmailId}`,
    body: "words",
    receivedAt: 1_000,
    unread: true,
    mailbox: "inbox",
    attachments: [],
    category: "primary",
    starred: false,
    urgent: false,
    ...fields,
  } as Email;
}

function backend(fetched: Record<string, Email> = {}): MailBackend & { fetches: string[] } {
  const fetches: string[] = [];
  return {
    fetches,
    sync: async () => ({ emails: [email("cached1")], failed: 0, truncated: false }),
    toggleStar: async () => {},
    moveToMailbox: async () => {},
    setRead: async () => {},
    deletePermanently: async () => {},
    sendReply: async () => {},
    fetchAttachment: async () => ({ bytes: new Uint8Array(), filename: "x", mimeType: "x" }),
    fetchBody: async () => undefined,
    fetchMessage: async (gmailId) => {
      fetches.push(gmailId);
      return fetched[gmailId] ?? null;
    },
  };
}

describe("entering an account", () => {
  it("shows the next account's cached mail and its own learning, and persists nothing on the way", () => {
    const writes: unknown[] = [];
    const store = new WinnowStore({ seed: [email("demo1")] });
    store.attach({ onPersist: (patch) => writes.push(patch) });
    const learning = LearningModel.initial().toSnapshot();
    store.enterAccount("acct2xx", { learning, activeFilters: ["urgent"], mailbox: "archive" }, [email("b1")]);
    const snap = store.getSnapshot();
    expect(snap.accountId).toBe("acct2xx");
    expect(snap.all.map((m) => m.gmailId)).toEqual(["b1"]);
    expect(snap.mailbox).toBe("archive");
    expect(snap.activeFilters).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  it("a late sync of the old account cannot paint into the next one", async () => {
    let release: (value: { emails: Email[]; failed: number; truncated: boolean }) => void = () => {};
    const slow: MailBackend = { ...backend(), sync: () => new Promise((resolve) => (release = resolve)) };
    const store = new WinnowStore();
    store.enterAccount("acct1xx", {}, []);
    const connecting = store.connect(slow, { email: "a@x.example" }).catch(() => undefined);
    store.enterAccount("acct2xx", {}, [email("b1")]);
    release({ emails: [email("a-late")], failed: 0, truncated: false });
    await connecting;
    expect(store.getSnapshot().all.map((m) => m.gmailId)).not.toContain("a-late");
  });
});

describe("what counts as new in Spam (STRM-831)", () => {
  const T = 1_700_000_000_000;
  const setup = (saved: { spamSeenAt?: number | null; mailbox?: "inbox" | "spam" } = {}) => {
    const writes: Record<string, unknown>[] = [];
    const store = new WinnowStore();
    store.now = () => T;
    store.attach({ onPersist: (patch) => writes.push(patch) });
    store.enterAccount("acct1xx", saved, [email("s1", { mailbox: "spam", receivedAt: T - 10 })]);
    const marks = () => writes.filter((patch) => "spamSeenAt" in patch).map((patch) => patch.spamSeenAt);
    return { store, marks };
  };

  it("keeps the account's saved marker", () => {
    const { store, marks } = setup({ spamSeenAt: T - 100 });
    expect(store.getSnapshot().spamSeenAt).toBe(T - 100);
    expect(marks()).toEqual([]);
  });

  it("starts an account with no marker from now, and writes it when the account connects", async () => {
    const { store, marks } = setup();
    expect(store.getSnapshot().spamSeenAt).toBe(T);
    expect(marks()).toEqual([]);
    await store.connect(backend(), { email: "a@x.example" });
    expect(marks()).toEqual([T]);
  });

  it("opening Spam, leaving it, or dismissing the notice moves the marker to now", () => {
    const { store, marks } = setup({ spamSeenAt: T - 100 });
    let clock = T + 5;
    store.now = () => clock;
    store.setMailbox("archive");
    expect(marks()).toEqual([]);
    store.setMailbox("spam");
    clock += 5;
    store.setMailbox("inbox");
    clock += 5;
    store.dismissSpamNotice();
    expect(marks()).toEqual([T + 5, T + 10, T + 15]);
    expect(store.getSnapshot().spamSeenAt).toBe(T + 15);
  });

  it("opening straight into Spam counts as a look", () => {
    const { store } = setup({ spamSeenAt: T - 100, mailbox: "spam" });
    expect(store.getSnapshot().spamSeenAt).toBe(T);
  });

  it("the demo keeps no marker", () => {
    const store = new WinnowStore();
    store.dismissSpamNotice();
    expect(store.getSnapshot().spamSeenAt).toBeNull();
  });
});

describe("opening a notification's message", () => {
  it("opens the cached copy in the reader", async () => {
    const store = new WinnowStore();
    await store.connect(backend(), { email: "a@x.example" });
    expect(await store.openMessage("cached1")).toBe(true);
    expect(store.getSnapshot().selectedId).toBe(hashId("cached1"));
    expect(store.getSnapshot().mailbox).toBe("inbox");
  });

  it("fetches a message the cache does not have yet, then opens it", async () => {
    const store = new WinnowStore();
    const b = backend({ fresh9: email("fresh9", { subject: "Arrived just now" }) });
    await store.connect(b, { email: "a@x.example" });
    expect(await store.openMessage("fresh9", hashId("fresh9"))).toBe(true);
    expect(b.fetches).toEqual(["fresh9"]);
    expect(store.getSnapshot().selectedId).toBe(hashId("fresh9"));
    expect(store.getSnapshot().all.some((m) => m.subject === "Arrived just now")).toBe(true);
    // A second tap reads the copy now held.
    await store.openMessage("fresh9");
    expect(b.fetches).toEqual(["fresh9"]);
  });

  it("says no for a message Gmail no longer has", async () => {
    const store = new WinnowStore();
    await store.connect(backend(), { email: "a@x.example" });
    expect(await store.openMessage("gone1")).toBe(false);
    expect(store.getSnapshot().selectedId).toBeNull();
  });

  it("a summary opens the inbox, unfiltered, with nothing open", async () => {
    const store = new WinnowStore();
    await store.connect(backend(), { email: "a@x.example" });
    store.setMailbox("archive");
    store.openInbox();
    expect(store.getSnapshot()).toMatchObject({ mailbox: "inbox", selectedId: null, searchQuery: "" });
  });
});

describe("the From address", () => {
  it("a reply starts on the account that received the message, a new message on the open one", () => {
    expect(defaultFromAccount({ mode: "reply", receivedIn: "acct2xx", open: "acct1xx" })).toBe("acct2xx");
    expect(defaultFromAccount({ mode: "forward", receivedIn: "acct2xx", open: "acct1xx" })).toBe("acct2xx");
    expect(defaultFromAccount({ mode: "new", receivedIn: "acct2xx", open: "acct1xx" })).toBe("acct1xx");
    expect(defaultFromAccount({ mode: "reply", receivedIn: null, open: "acct1xx" })).toBe("acct1xx");
  });

  it("a reply from another account keeps threading by headers, not by this mailbox's thread id", () => {
    const draft: Draft = { to: ["ada@example.com"], cc: [], bcc: [], subject: "Re: plan", body: "yes", inReplyTo: "g1", threadId: "t1" };
    const routed = draftFromAnotherAccount(draft, { messageId: "<orig@mail.example>" });
    expect(routed.inReplyTo).toBeUndefined();
    expect(routed.threadId).toBeUndefined();
    expect(routed.replyHeaders).toEqual({ inReplyTo: "<orig@mail.example>", references: "<orig@mail.example>" });
    expect(draft.threadId).toBe("t1");
  });
});

describe("the light sync of an account that is not open", () => {
  function memory() {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
  }
  function client(unread: string[]) {
    const reads: string[] = [];
    const c = {
      list: async () => ({ messages: unread.map((id) => ({ id, threadId: id })), resultSizeEstimate: unread.length }),
      message: async (id: string) => {
        reads.push(id);
        return {
          id,
          threadId: id,
          labelIds: ["INBOX", "UNREAD"],
          internalDate: "5000",
          payload: { mimeType: "text/plain", headers: [{ name: "From", value: "Bob <bob@x.example>" }, { name: "Subject", value: `hello ${id}` }] },
        };
      },
    } as unknown as Pick<GmailClient, "list" | "message">;
    return { c, reads };
  }

  it("counts unread, notifies nothing already waiting, then only what is new", async () => {
    const storage = memory();
    const first = client(["a", "b"]);
    const light = new LightSync(first.c, storage);
    expect(await light.check()).toEqual({ unread: 2, fresh: [], left: [] });
    expect(first.reads).toEqual([]);
    const second = client(["c", "a", "b"]);
    const result = await new LightSync(second.c, storage).check();
    expect(result.unread).toBe(3);
    expect(result.fresh.map((m) => m.gmailId)).toEqual(["c"]);
    expect(second.reads).toEqual(["c"]);
    expect(result.left).toEqual([]);
  });

  it("says which ids are no longer unread in the Inbox, so their notifications can go", async () => {
    const storage = memory();
    await new LightSync(client(["a", "b", "c"]).c, storage).check();
    const result = await new LightSync(client(["c"]).c, storage).check();
    expect(result.unread).toBe(1);
    expect([...result.left].sort()).toEqual(["a", "b"]);
  });

  /** A client whose metadata reads fail for `failing` ids (with `status`) while they are listed there. */
  function flaky(unread: string[], failing: Map<string, number>) {
    const base = client(unread);
    const message = base.c.message.bind(base.c);
    const c = {
      list: base.c.list,
      message: async (id: string, format: "metadata") => {
        const status = failing.get(id);
        if (status !== undefined) {
          base.reads.push(id);
          throw new GmailError(`failed ${id}`, status);
        }
        return message(id, format);
      },
    } as unknown as Pick<GmailClient, "list" | "message">;
    return { c, reads: base.reads };
  }

  it("a metadata read that fails leaves its message eligible: the next check notifies it, once", async () => {
    const storage = memory();
    await new LightSync(client(["a"]).c, storage).check();
    const failing = new Map([["c", 503]]);
    const first = await new LightSync(flaky(["c", "b", "a"], failing).c, storage).check();
    expect(first.fresh.map((m) => m.gmailId)).toEqual(["b"]);
    failing.clear();
    const second = flaky(["c", "b", "a"], failing);
    const retried = await new LightSync(second.c, storage).check();
    expect(retried.fresh.map((m) => m.gmailId)).toEqual(["c"]);
    expect(second.reads).toEqual(["c"]);
    const third = client(["c", "b", "a"]);
    expect((await new LightSync(third.c, storage).check()).fresh).toEqual([]);
    expect(third.reads).toEqual([]);
  });

  it("two checks at once notify a new message once between them", async () => {
    const storage = memory();
    await new LightSync(client([]).c, storage).check();
    const run = client(["n"]);
    const light = new LightSync(run.c, storage);
    const [one, two] = await Promise.all([light.check(), light.check()]);
    expect([...one.fresh, ...two.fresh].map((m) => m.gmailId)).toEqual(["n"]);
    expect(two.unread).toBe(1);
    expect(run.reads).toEqual(["n"]);
  });

  it("a message Gmail no longer has (404) is resolved, not retried", async () => {
    const storage = memory();
    await new LightSync(client([]).c, storage).check();
    const gone = flaky(["x"], new Map([["x", 404]]));
    expect((await new LightSync(gone.c, storage).check()).fresh).toEqual([]);
    const next = client(["x"]);
    expect((await new LightSync(next.c, storage).check()).fresh).toEqual([]);
    expect(next.reads).toEqual([]);
  });

  it(`a read that keeps failing is given up after ${MAX_LOOKUP_ATTEMPTS} checks`, async () => {
    const storage = memory();
    await new LightSync(client([]).c, storage).check();
    const failing = new Map([["y", 500]]);
    let reads = 0;
    for (let i = 0; i < MAX_LOOKUP_ATTEMPTS + 2; i++) {
      const run = flaky(["y"], failing);
      expect((await new LightSync(run.c, storage).check()).fresh).toEqual([]);
      reads += run.reads.length;
    }
    expect(reads).toBe(MAX_LOOKUP_ATTEMPTS);
  });

  it("mail that was unread when the account was left is not news", async () => {
    const storage = memory();
    const light = new LightSync(client(["a"]).c, storage);
    light.seed(["a", "b"]);
    expect((await new LightSync(client(["a", "b"]).c, storage).check()).fresh).toEqual([]);
  });
});
