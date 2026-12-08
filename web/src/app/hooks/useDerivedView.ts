import { useMemo } from "react";
import type { Mailbox } from "../../core/model/email";
import type { Snapshot, WinnowStore } from "../../core/store/store";
import { MAILBOX_LABEL } from "../../core/model/email";
import { MAILBOX_ORDER } from "../../ui/mailboxNav";
import { buildPills } from "../../ui/rail";

type Options = {
  snapshot: Snapshot;
  store: WinnowStore;
};

/** Values derived from the open snapshot for navigation, the filter rail, and the list. */
export function useDerivedView({ snapshot, store }: Options) {
  const { view } = snapshot;

  // Keep the rail's faceted counts and ordering aligned with the open mailbox.
  const pills = useMemo(
    () =>
      buildPills(
        view.rail,
        view.railCounts,
        view.profile.topSenders,
        view.railSenderCounts,
        snapshot.activeFilters,
        view.railFacets,
      ),
    [view.rail, view.railCounts, view.profile.topSenders, view.railSenderCounts, snapshot.activeFilters, view.railFacets],
  );

  const emptyContext = useMemo(
    () => ({ mailbox: snapshot.mailbox, filters: snapshot.activeFilters }),
    [snapshot.mailbox, snapshot.activeFilters],
  );

  const unreadIds = useMemo(
    () => new Set(view.emails.filter((email) => email.unread).map((email) => email.id)),
    [view.emails],
  );

  const mailboxes = useMemo(() => {
    const account = store.accountKey();
    const unreadByMailbox = new Map<string, number>();
    for (const email of snapshot.all) {
      if (!email.unread) continue;
      unreadByMailbox.set(email.mailbox, (unreadByMailbox.get(email.mailbox) ?? 0) + 1);
    }
    let snoozedCount = 0;
    for (const record of snapshot.snoozes.snoozed) {
      if (record.account === account) snoozedCount += 1;
    }
    let scheduledCount = 0;
    for (const send of snapshot.scheduled) {
      if (send.account === account) scheduledCount += 1;
    }
    return MAILBOX_ORDER.map((id) => ({
      id,
      label: MAILBOX_LABEL[id],
      // Snoozed and Scheduled count their contents, not unread messages.
      unread:
        id === "snoozed"
          ? snoozedCount
          : id === "scheduled"
            ? scheduledCount
            : (unreadByMailbox.get(id) ?? 0),
    }));
  }, [snapshot.all, snapshot.snoozes, snapshot.scheduled, store]);

  const paletteUnread = useMemo(
    () => Object.fromEntries(mailboxes.map((mailbox) => [mailbox.id, mailbox.unread])) as Partial<Record<Mailbox, number>>,
    [mailboxes],
  );

  return { pills, emptyContext, unreadIds, mailboxes, paletteUnread };
}
