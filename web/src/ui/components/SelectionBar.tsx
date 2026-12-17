/**
 * The batch action bar for a multi-row selection.
 *
 * On the desktop it takes the place of the triage line above the list while anything is
 * selected; on a phone it replaces the top bar (select mode), at thumb size, with Cancel
 * where the mark was. Same verbs in both: archive (whatever that means in this mailbox),
 * delete, read or unread, move to another mailbox, and clear.
 *
 * The phone's count is the number alone ("selected" is read out, not drawn) and never
 * truncates (STRM-866: at 390px "14 selected" had shrunk to "14 …"). Seven 44px targets and
 * a count do not fit under 380px, so there Snooze, Move to and Change smart filters fold
 * into a More menu (`selectionMoreEntries`) and the count keeps its room down to 320px.
 * Both sets are in the DOM and a viewport query picks one, so nothing is measured.
 * From 380px to 430px the buttons sit edge to edge (their 44px targets stay whole), so a
 * four-digit count still fits beside all seven at 380px; a longer one makes the buttons
 * give up a few pixels each (down to 40px) rather than push the last one off the bar.
 */

import { useRef, useState } from "react";
import { AlarmClock, AlarmClockOff, Archive, ArchiveRestore, EllipsisVertical, FolderInput, ListFilter, MailMinus, MailOpen, Trash2, X } from "lucide-react";
import type { Mailbox } from "../../core/model/email";
import { MAILBOX_LABEL } from "../../core/model/email";
import { archiveLabel, moveTargets, selectionMoreEntries } from "../menus";
import { Menu } from "./Menu";
import { anchorFromElement, type MenuAnchor } from "../menuPlacement";
import { Icon, type IconSize } from "./Icon";

type Props = {
  count: number;
  mailbox: Mailbox;
  anyUnread: boolean;
  phone: boolean;
  onArchive: () => void;
  onTrash: () => void;
  onSetRead: (read: boolean) => void;
  onMove: (mailbox: Mailbox) => void;
  /** "Change smart filters…" for the selection. Absent outside the inbox. */
  onChangeFilters?: () => void;
  /** Open the snooze choices beside `trigger`. Absent where snoozing means nothing. */
  onSnooze?: (trigger: HTMLElement) => void;
  onClear: () => void;
};

export function SelectionBar({
  count,
  mailbox,
  anyUnread,
  phone,
  onArchive,
  onTrash,
  onSetRead,
  onMove,
  onChangeFilters,
  onSnooze,
  onClear,
}: Props) {
  const archive = archiveLabel(mailbox);
  // Scheduled sends are not mail yet: the one thing to do with several is cancel them.
  const scheduled = mailbox === "scheduled";
  const trashText = scheduled ? "Cancel schedule" : mailbox === "trash" ? "Delete forever" : "Delete";
  const moveButton = useRef<HTMLButtonElement>(null);
  const [moveAnchor, setMoveAnchor] = useState<MenuAnchor | null>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [moreAnchor, setMoreAnchor] = useState<MenuAnchor | null>(null);
  const moreEntries = phone
    ? selectionMoreEntries(mailbox, {
        snooze: onSnooze && (() => moreButton.current && onSnooze(moreButton.current)),
        move: onMove,
        changeFilters: onChangeFilters,
      })
    : [];

  const button = phone
    ? "flex h-11 w-11 min-w-10 shrink items-center justify-center rounded-ctl text-ink-icon transition-colors active:bg-surface-active focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
    : "flex h-8 shrink-0 items-center gap-1.5 rounded-ctl px-2.5 text-meta font-medium text-ink-body transition-colors hover:bg-sheen hover:text-ink focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring";
  const iconSize: IconSize = phone ? 20 : 16;
  const label = (text: string) => (phone ? <span className="sr-only">{text}</span> : <span>{text}</span>);
  // What folds into More on a narrow phone (see the header): hidden there, shown above it.
  const foldable = phone && moreEntries.length > 0 ? `${button} max-[380px]:hidden` : button;

  return (
    <div
      role="toolbar"
      aria-label={`${count} selected`}
      data-selection-bar={phone ? "phone" : "desktop"}
      className={
        phone
          ? "relative z-30 flex shrink-0 items-center gap-1 px-2 pb-1.5 pt-[max(0.5rem,env(safe-area-inset-top))] max-[430px]:gap-0"
          : // The desktop's, floating in the list's header in the chips' place: the
            // same glass as the bar above it.
            "wn-glass wn-glass-bar wn-glass-behind pointer-events-auto flex h-10 min-w-0 flex-1 items-center gap-1 rounded-ctl px-1.5"
      }
    >
      <button type="button" onClick={onClear} aria-label="Clear selection" title="Clear selection (Esc)" className={phone ? button : `${button} px-2`}>
        <Icon icon={X} size={iconSize} />
      </button>
      <span
        aria-live="polite"
        data-selection-count={count}
        className={
          phone
            ? "shrink-0 whitespace-nowrap pl-1 pr-1 tabular-nums text-read font-semibold text-ink"
            : "min-w-0 truncate pl-1 pr-2 tabular-nums text-ui font-semibold text-ink"
        }
      >
        {phone ? (
          <>
            {count}
            <span className="sr-only"> selected</span>
          </>
        ) : (
          `${count} selected`
        )}
      </span>
      <span className="flex-1" />
      {archive && (
        <button type="button" onClick={onArchive} aria-label={phone ? archive.label : undefined} className={button}>
          {mailbox === "snoozed" ? (
            <Icon icon={AlarmClockOff} size={iconSize} />
          ) : archive.restore ? (
            <Icon icon={ArchiveRestore} size={iconSize} />
          ) : (
            <Icon icon={Archive} size={iconSize} />
          )}
          {label(archive.label)}
        </button>
      )}
      {onSnooze && (
        <button
          type="button"
          data-selection-snooze=""
          aria-haspopup="menu"
          onClick={(event) => onSnooze(event.currentTarget)}
          aria-label={phone ? "Snooze" : undefined}
          title="Snooze (b)"
          className={foldable}
        >
          <Icon icon={AlarmClock} size={iconSize} />
          {label("Snooze")}
        </button>
      )}
      <button
        type="button"
        onClick={onTrash}
        aria-label={phone ? trashText : undefined}
        data-destructive={mailbox === "trash" ? "" : undefined}
        className={`${button} ${mailbox === "trash" ? "text-danger!" : ""}`}
      >
        {scheduled ? <Icon icon={AlarmClockOff} size={iconSize} /> : <Icon icon={Trash2} size={iconSize} />}
        {label(trashText)}
      </button>
      {!scheduled && (
      <button
        type="button"
        onClick={() => onSetRead(anyUnread)}
        aria-label={phone ? (anyUnread ? "Mark read" : "Mark unread") : undefined}
        className={button}
      >
        {anyUnread ? <Icon icon={MailOpen} size={iconSize} /> : <Icon icon={MailMinus} size={iconSize} />}
        {label(anyUnread ? "Mark read" : "Mark unread")}
      </button>
      )}
      {!scheduled && (
      <button
        ref={moveButton}
        type="button"
        aria-haspopup="menu"
        aria-expanded={moveAnchor !== null}
        aria-label={phone ? "Move to" : undefined}
        onClick={(event) => setMoveAnchor(anchorFromElement(event.currentTarget))}
        className={foldable}
      >
        <Icon icon={FolderInput} size={iconSize} />
        {label("Move to")}
      </button>
      )}
      {onChangeFilters && (
        <button
          type="button"
          data-selection-filters=""
          onClick={onChangeFilters}
          aria-label={phone ? "Change smart filters" : undefined}
          title="Change smart filters…"
          className={foldable}
        >
          <Icon icon={ListFilter} size={iconSize} />
          {label("Filters")}
        </button>
      )}
      {moreEntries.length > 0 && (
        <button
          ref={moreButton}
          type="button"
          data-selection-more=""
          aria-haspopup="menu"
          aria-expanded={moreAnchor !== null}
          aria-label="More actions"
          onClick={(event) => setMoreAnchor(anchorFromElement(event.currentTarget))}
          className={`${button} min-[380px]:hidden`}
        >
          <Icon icon={EllipsisVertical} size={iconSize} />
        </button>
      )}
      {moreAnchor && (
        <Menu
          label="More actions"
          testId="selection-more"
          anchor={moreAnchor}
          returnFocus={moreButton.current}
          onClose={() => setMoreAnchor(null)}
          items={moreEntries}
        />
      )}
      {moveAnchor && (
        <Menu
          label="Move to"
          testId="move"
          anchor={moveAnchor}
          returnFocus={moveButton.current}
          onClose={() => setMoveAnchor(null)}
          items={moveTargets(mailbox).map((target) => ({
            kind: "item" as const,
            id: `move-${target}`,
            label: MAILBOX_LABEL[target],
            onSelect: () => onMove(target),
          }))}
        />
      )}
    </div>
  );
}
