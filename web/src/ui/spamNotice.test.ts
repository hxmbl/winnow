import { describe, expect, it } from "vitest";
import { newSpamCount, spamNoticeShown, spamNoticeText } from "./spamNotice";
import type { Email, Mailbox } from "../core/model/email";

const mail = (id: number, mailbox: Mailbox, receivedAt: number) => ({ id, gmailId: `g-${id}`, mailbox, receivedAt }) as Email;

describe("the Inbox's spam notice (STRM-831)", () => {
  it("counts spam received after the account last looked, and nothing else", () => {
    const all = [mail(1, "spam", 100), mail(2, "spam", 200), mail(3, "spam", 300), mail(4, "inbox", 400), mail(5, "trash", 500)];
    expect(newSpamCount(all, 150)).toBe(2);
    expect(newSpamCount(all, 300)).toBe(0);
    expect(newSpamCount(all, 0)).toBe(3);
  });

  it("counts nothing with no marker (the demo, or no account)", () => {
    expect(newSpamCount([mail(1, "spam", 100)], null)).toBe(0);
  });

  it("shows in the Inbox only, and never at 0", () => {
    expect(spamNoticeShown("inbox", 2)).toBe(true);
    expect(spamNoticeShown("inbox", 0)).toBe(false);
    expect(spamNoticeShown("spam", 2)).toBe(false);
    expect(spamNoticeShown("archive", 2)).toBe(false);
  });

  it("says email and emails, never mails", () => {
    expect(spamNoticeText(1)).toBe("1 new email classified as spam");
    expect(spamNoticeText(3)).toBe("3 new emails classified as spam");
    expect(spamNoticeText(1200)).toBe("1,200 new emails classified as spam");
  });
});
