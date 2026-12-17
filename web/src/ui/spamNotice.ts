/**
 * The Inbox's "3 new emails classified as spam" notice (STRM-831): what counts as new,
 * when it shows, and its words.
 *
 * Spam still arrives and now and then catches real mail, but nothing said so without
 * opening the folder. "New" is spam received after the account last looked at Spam
 * (`StoreState.spamSeenAt`: opened it, left it, or dismissed this notice), so dismissing
 * hides it until more arrives. Only in the Inbox, where the mail was expected, and never
 * at 0. `null` as the marker is the demo (or no account): no notice.
 */

import type { Email } from "../core/model/email";

/** How many spam messages were received after `seenAt`. */
export function newSpamCount(all: readonly Email[], seenAt: number | null): number {
  if (seenAt === null) return 0;
  let count = 0;
  for (const email of all) if (email.mailbox === "spam" && email.receivedAt > seenAt) count += 1;
  return count;
}

/** Whether the notice heads the list. */
export function spamNoticeShown(mailbox: string, count: number): boolean {
  return mailbox === "inbox" && count > 0;
}

/** "1 new email classified as spam", "3 new emails classified as spam". */
export function spamNoticeText(count: number): string {
  return `${count.toLocaleString("en-GB")} new ${count === 1 ? "email" : "emails"} classified as spam`;
}

export const SPAM_NOTICE_OPEN = "Open Spam Folder";
export const SPAM_NOTICE_DISMISS = "Dismiss spam notice";
