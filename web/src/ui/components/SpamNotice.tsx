import { useId } from "react";
import { ArrowUpRight, X } from "lucide-react";
import { MAILBOX_ICON } from "../menus";
import { QUIET_BUTTON } from "../quietButton";
import { SPAM_NOTICE_DISMISS, SPAM_NOTICE_OPEN, spamNoticeText } from "../spamNotice";
import { Icon } from "./Icon";

/** The quiet button, its touch target grown to 44px by an invisible layer (as `PictureNotice`'s). */
const NOTICE_BUTTON = `${QUIET_BUTTON} relative inline-flex items-center gap-1 before:absolute before:inset-x-0 before:-inset-y-2 before:content-['']`;
const CLOSE_BUTTON =
  "relative flex h-7 w-7 shrink-0 items-center justify-center rounded-ctl text-ink-muted transition-colors hover:bg-sheen hover:text-ink focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring before:absolute before:-inset-2 before:content-['']";

/**
 * "3 new emails classified as spam", at the top of the Inbox (STRM-831), on the phone and
 * the desktop alike. See `ui/spamNotice.ts` for what is new and when it shows.
 *
 * One slim line in `PictureNotice`'s sheen panel: the Spam mailbox's own icon
 * (`MAILBOX_ICON.spam`, the one the sidebar, the phone menu and Move to show for Spam),
 * the count, Open Spam Folder, and a close. A labelled region; the close is an icon
 * button with a name.
 */
export function SpamNotice({ count, onOpen, onDismiss }: { count: number; onOpen: () => void; onDismiss: () => void }) {
  const id = useId();
  return (
    <section
      aria-labelledby={`${id}-text`}
      data-spam-notice={count}
      className="mx-3 mb-2 mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-pane bg-sheen py-2 pl-3.5 pr-2"
    >
      <p id={`${id}-text`} className="flex min-w-0 flex-[1_1_12rem] items-center gap-2 text-ui font-semibold text-ink">
        <Icon icon={MAILBOX_ICON.spam} size={16} className="shrink-0 text-ink-muted" />
        <span aria-live="polite">{spamNoticeText(count)}</span>
      </p>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <button type="button" data-spam-notice-open="" onClick={onOpen} className={NOTICE_BUTTON}>
          {SPAM_NOTICE_OPEN}
          <Icon icon={ArrowUpRight} size={12} />
        </button>
        <button type="button" data-spam-notice-dismiss="" onClick={onDismiss} aria-label={SPAM_NOTICE_DISMISS} title="Dismiss" className={CLOSE_BUTTON}>
          <Icon icon={X} size={16} />
        </button>
      </div>
    </section>
  );
}
