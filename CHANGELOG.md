# Changelog

All notable changes to Winnow are listed here, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Each version's section is its release notes: the release workflow puts it at the top
of the GitHub release ("What's new", above Downloads) and in `latest.json`'s `notes`.
A version without a section is not released. Write changes under **Unreleased** as
they land; `web/scripts/bump-version.mjs` moves them under the new version. A stable
version's section covers everything since the previous stable version, so people who
skipped the betas see it all; a pre-release's section covers what that pre-release
adds. See `native/README.md`, "Cutting a release".

## [Unreleased]

## [1.12.2] - 2026-12-31

### Fixed

- Opened emails no longer pile up in memory during long sessions.
- Moving, starring and marking mail read now saves to the local cache.
- Polished the glass theme.

### Changed

- Updated dependencies: Vite 8.4.6, Tokio 1.55.0, keyring-core 1.1.1 (secure sign-in storage), tiny_http 0.12.2 (Google sign-in), notify-rust (desktop notifications) and lucide-react 1.96 (icons). No changes to how Winnow works.

## [1.12.1] - 2026-12-21

### Changed

- Updated dependencies: Vite 8.4.4, TypeScript 7.1 and lucide-react 1.94 (icons). No changes to how Winnow works.

## [1.12.0] - 2026-12-19

### Added

- The Inbox now tells you when new mail lands in Spam: "3 new emails classified as spam", with Open Spam Folder and a close. It counts what arrived since you last opened Spam or dismissed it, per account, on phone and desktop (STRM-831).

### Changed

- Swiping a conversation on a phone now trashes (or, in the Trash, restores) the whole conversation in that mailbox, with one Undo, instead of only its newest message; Mark read clears the whole conversation too (STRM-859).

### Fixed

- On a phone, the selection count in the bulk-action bar is no longer cut off ("14 …"); on very narrow screens Snooze, Move to and smart filters move into a More menu so the count always fits. Long-pressing a row while scrolled to the bottom no longer jumps the list towards the top or selects extra rows (STRM-866).
- Undoing a move of snoozed mail (a swipe, Delete or Move to, from Snoozed) now puts it back in Snoozed with its original wake time, so it still comes back to your Inbox when it should. Before, Undo left it in the Archive and it never woke (STRM-930).
- On a 380px-wide phone, the bulk-action bar now fits a four-digit selection count with every action still in view; the last button (smart filters) was cut off.

## [1.11.0] - 2026-12-14

### Added

- `j` and `k` now move down and up everywhere the arrow keys walk a list: the sidebar, popover menus, the account switcher, and Settings' category list, option cards and dropdowns. In Settings, Enter steps into a category's controls and Escape climbs back to the category list instead of closing Settings (STRM-787).
- Gmail-style `g` shortcuts: press `g` then `i`, `a`, `s` or `t` to jump to Inbox, Archive, Settings or Trash.
- Promotional emails now show the Promos icon on their row, like urgent, security and important mail (STRM-803).
- Verification-code detection now finds mixed letter-digit codes near a keyword, and letter-prefixed codes like `VW - 123456`, copying the prefix and hyphen too (STRM-853, STRM-841).

### Changed

- A large mailbox feels quicker: the filter rail is counted in one pass instead of two, mailbox unread counts in one pass instead of six, and search no longer rebuilds its index when you move between conversations (STRM-844, STRM-845, STRM-846).
- Winnow uses less memory on big mailboxes: background body prefetching is capped and drops windows you've scrolled past, the message you open is always fetched first, and cached email bodies are held to a byte budget, evicting the least recently used (STRM-823, STRM-822).
- Updated rustls to 0.23.48, the Tauri dialog, fs and window-state plugins, tauri-build, sha2, the Windows bindings (0.101) and the Android keyring store (2.0), the Kotlin Gradle plugin (2.5.0), the Tauri JS API, Vite, Playwright, Oxlint and Lucide icons, and moved serde and pin-project-lite off yanked versions.

### Fixed

- Release publishing now fails closed when updater targets, signatures, schema, or release assets are incomplete; reduced-platform updater releases require explicit configuration and are shown as reduced support (STRM-775).
- Source-code line numbers in review or build emails (`engine.rs, lines 1712-1720`) are no longer offered as verification codes (STRM-871).

### Security

- Updated serde_json to 1.0.157 for RUSTSEC-2026-0649 and RUSTSEC-2026-0650.

## [1.10.2] - 2026-12-02

### Changed

- macOS release builds now use Apple's classic linker when needed, prefer Xcode 26 for the Liquid Glass icon and fall back to the standard icon on older runners, so releases complete reliably across the available macOS images.
- Updated the Android Gradle wrapper, web build and test tooling, React type definitions, PostCSS and Lucide icons.

## [1.10.1] - 2026-11-24

### Added

- Playwright visual-audit scripts and before/after screenshots for the inbox, reader, filters, sidebar, phone panels and pressed interaction states across desktop and phone viewports, in light and dark themes.

### Changed

- Migrated web linting from ESLint to Oxlint and upgraded TypeScript to 7, keeping the existing TypeScript, React Hooks and React Refresh rule coverage. Updated the affected assertions; the full 4,297-test suite, typecheck and both lint passes are green.

## [1.10.0] - 2026-11-18

### Added

- Settings → Reading → Sort from bottom, off by default: lists messages from the bottom up, so the first result sits nearest your thumb. The first and every new view open there, and Home, the dock's Inbox tab and the floating shortcut return to whichever edge the list starts from. On the phone, pull-to-refresh is off in this mode — its visual top is the oldest end, so the Inbox tab is the way back (STRM-663).

### Changed

- A large mailbox feels quicker again. Catching up after time offline and each batch of arriving mail do less repeated work — messages that haven't changed are recognised instead of rebuilt, views hold still while a sync is in progress and refresh once at the end, and sorted lists are remembered between updates — so the inbox is ready sooner after a sync (STRM-581).
- Shift+K/Shift+J now extend the selection up and down (STRM-665). They no longer jump to the first or last message.
- Cmd/Ctrl+K jumps to the first message and Cmd/Ctrl+J jumps to the last (STRM-666).
- Phone: in a mailbox from the menu, the dock's menu button now centres that mailbox's icon, with the chevron beside it (STRM-617).
- Liquid Glass polish, without changing the identity: a read row's sender now leads the scan in full ink (weight still means unread, and only unread), the subject and preview keep a wider gap, buttons and list rows answer a press — the fill deepens one step and the button gives a little, none under reduced motion — compose and dock taps tick where the platform has haptics, and the split divider marks the boundary between list and reader at rest (STRM-664).

## [1.9.1] - 2026-11-14

### Changed

- Phone: when you're in a mailbox from the menu, such as Archive, Trash, Spam or Drafts, the dock's menu button widens to show that mailbox's icon beside the chevron, so you can see where you are (STRM-616).

## [1.9.0] - 2026-11-14

### Added

- Settings → Privacy → Remove link trackers, on by default: well-known tracking tags such as `utm_source`, `fbclid` and `gclid` are taken off the links in a message as it is shown, so the site you open is not told which email you came from. Links that look signed or tied to your account, link shorteners and redirect links, and sign-in, verify, reset and unsubscribe links are left exactly as sent (STRM-471).

### Fixed

- Android: coming back from a link opened in the browser no longer shows a blank screen until you tap.

## [1.8.0] - 2026-11-08

### Added

- Escape clears the search when no filters are active, including from inside the search field; a second Escape lets the field go.
- Shift+K selects the first message in the list, and Shift+J selects the last.

### Changed

- `u` now undoes the last action and `⇧U` redoes it; marking read or unread is `m` only. `z`, `Ctrl+Z` and `⌘Z` still undo.
- Refactor of app internals into smaller, feature-focused modules without changing user-facing behavior.

## [1.7.3] - 2026-11-05

### Security

- Added validation to secret name functions to ensure only valid Winnow secret names are accepted at the IPC boundary. Secret names must be `gmail.tokens`, `google.oauth-client`, or `gmail.tokens@{account}` where the account is 4-24 lowercase alphanumeric characters.
- Fixed embedded IPv4 address extraction for 6to4 addresses in the proxy.
- Changed PlayWright ver to v1.65.0

## [1.7.2] - 2026-11-02

### Security

- Remediated minimatch advisory by overriding to ^11.0.4. The vulnerable path requires optimizationLevel >= 2, which no caller in this build sets.

### Changed

- Upgraded the ESLint stack to ESLint 10 with supported linting rules. Fixed lint findings exposed by the newer @eslint/js recommended rules.
- The Android notification bar icon now shows the Winnow relay mark (two paper planes) instead of a simple envelope, matching the app's branding.

## [1.7.1] - 2026-10-29

### Added

- The Inbox now says when sender pictures are off, with Keep off and Turn on, and what turning them on sends. If Remote images is set to Never it says that is what pauses them, and opens Privacy settings rather than changing anything. Keep off hides it for good.
- Your own Google profile picture now shows beside your account: in the sidebar, the account switcher and the Accounts page, with your initial as before when there isn't one. Signing in now also asks Google for your basic profile (your name and picture). There's no setting or button for it. If you signed in before this, your account keeps its initial until your next trip to Google (signing in again, or turning on contacts, drafts or Drive links), which asks for it too with your account already chosen. You never lose Gmail access, and there's nothing to add on your Google Cloud consent screen.
- The ring around your account's picture now takes the picture's main colour, made dark or light enough to stand out on the light, dark and OLED themes. Without a picture, or with a mostly grey one, it keeps the account's colour as before.

### Changed

- Building Winnow yourself is documented in BUILDING.md: what to install (with the exact packages for Debian and Ubuntu, Arch and Fedora), the web app, the desktop app on Linux and macOS, and the Android app. The README keeps a short version.
- "Show brand logos" and "Gravatar photos" are now one switch, Sender pictures, in Settings › Privacy. It is still off by default and still paused while Remote images is set to Never. If you had either one on, Sender pictures is on after the update.

## [1.7.0] - 2026-10-29

### Added

- Background sync on Android. With "Keep syncing while closed" on (Settings → Notifications & sync, on by default) and notifications on, Winnow checks Gmail about once a minute even when the app is closed, and tells you about new mail as it does while it's open. Delete and Mark read work from the notification with the app closed; a reply typed there waits until you next open Winnow. While it runs Android shows a silent "Checking for new mail" notification, as it does for any app that keeps working in the background: Hide it opens its settings, and hiding it doesn't stop syncing. If Android is restricting Winnow's battery use, an Allow button asks it to stop, so new mail isn't held back while the phone is idle. Syncing starts again after the phone restarts or Winnow updates.
- New-mail notifications take themselves down once the email no longer needs you: read, archived, deleted, snoozed or moved, in Winnow or in Gmail anywhere else. On Android and Linux each one goes by itself and the "12 new messages" summary counts down with them; in the browser each one closes; on macOS a batch goes once all of it is dealt with. Signing out of an account takes its notifications with it.
- Instant mail on Android through the Gmail app. Turn on "Instant mail via the Gmail app" in Settings → Notifications & sync and allow Notification access for Winnow when Android asks. When the Gmail app gets new mail, Winnow checks straight away, even with the app closed, and shows its own notification in place of Gmail's (Gmail's is only taken down once Winnow's is showing). It needs the Gmail app installed and signed in to the same accounts, with its notifications allowed. Winnow looks only at the Gmail app's notifications and ignores every other app's.
- Export and import settings. Settings → About → Export settings saves how Winnow is set up to a small file: appearance, reading and compose choices, privacy switches, notifications and sync, the update switch, the reader's width and Dev Options. It never includes your sign-in, Google client, accounts, mail, contacts, hidden or muted senders, or anything Winnow has learnt from you. In the browser the file downloads, on a computer a save dialog asks where, and on Android the system's save screen opens so you can put it in Downloads or anywhere else. Import settings… reads that file on another device, shows exactly what it would change, and changes nothing until you press Apply; anything it doesn't recognise is ignored, and a file from a newer Winnow is refused.

### Changed

- Smart filter corrections no longer make a rule for your whole workplace when you use a personal account. If you've written to three or more people at a domain, Winnow treats it like your own: correcting mail from two colleagues teaches a rule for each of them, not for everyone at the company. This is worked out on your device from your Sent mail.
- Clicking Winnow's menu bar (tray) icon now shows and hides the window. If the window is in front of you, the click hides it; if it's hidden, minimised or behind another app, the click brings it back.
- Icons are drawn at four sizes with one stroke weight throughout the app, so icons next to each other no longer differ by a pixel or two. Dialogs come in three widths, and spacing, dividers and section labels are more consistent. The inbox-clear messages are plainer.
- Buttons are consistent across the app: every filled and outlined button now comes in the same three heights with the same padding and weight, so two buttons side by side no longer differ by a pixel or two.
- A smart filter chip that's switched on no longer glows, and the open account's avatar no longer has a halo: the coloured ring, the tint and the tick already show which is on.
- The demo's Connect Gmail button is now a quieter secondary button, so Compose is the one filled button on screen. The unread count on the phone's Inbox tab is grey like every other count, and tooltip shortcut keys use the same text size as the tooltip.
- Smart filters now have icons. Each chip on the filter rail shows its icon before the name, and an inbox row marks Unsafe, Urgent, Security or Important mail with that filter's icon next to the time (hover it to see the name). Important uses the marker you know from Gmail, and Urgent a warning triangle.
- Smart filter colours now mean something: warm colours for mail that needs attention, blue for trust (Security, Top contacts, New contacts), green for money (Promos, Receipts), brown for deliveries. Quieter filters such as Unread, Files, Newsletters and Read later are plain grey.
- Dev Options → Debug log keeps up to 10,000 lines and records far more: every step of signing in, sync stages, network errors, and the app going to the background and back, including the app's own native side on Android and desktop. Copying a full log no longer freezes the screen.
- Clearing the debug log now asks first, so one tap can't throw away a log you haven't copied yet.
- Smart filter icons are all the same size now. Each one fills the same square, so the Important marker no longer looks bigger than the Deliveries box, on the filter rail, in inbox rows and in the reader. Inbox row icons also line up in one column next to the time.
- On a phone, the reader's ••• menu (Star, Mark unread, Show as, View Original, Unsubscribe and the rest) is now the same frosted glass as the action pill it opens from, instead of a solid black sheet. The other menus you open on a phone, such as Snooze from the pill, the account menu and the menu behind a sender's picture, match it. The frost is a little thicker than the pill's so every word stays readable over a busy email or a photo. With "reduce transparency" or high-contrast colours turned on in your phone's settings, menus stay solid.
- On a phone, tapping the Inbox button in the bottom bar while a smart filter (like Important) is on now turns the filter off and shows all your mail, the same as tapping All. With no filter on, it still takes you back to the top of the list, and from another mailbox it still just opens Inbox.
- Background sync on Android checks for new mail every 5 minutes instead of every minute, which uses less battery. With "Instant mail via the Gmail app" on, it checks every 10 minutes as a backup, since the Gmail app's notifications bring new mail sooner.
- Scrolling an open email with the ↓ and ↑ keys now glides instead of jumping, and holding a key down scrolls smoothly. Moving to the next or previous message with j and k (or the reader's next and previous buttons) glides the message list along too, instead of snapping it, while the message itself opens straight away. With reduced motion turned on in your system settings both still move in one go.
- Updating Winnow now shows what it's actually doing at each step instead of just "Updating…": downloading (with how far it's got), verifying the download, then installing or opening the installer. The Update button beside the version, the status pill and Settings → About all show the same step, and About has a progress bar while it downloads. If an update fails, it says why in plain words, for example that the download didn't match the release's checksum or that the connection dropped. This works in the desktop apps and on Android.
- On a phone, tapping Inbox also scrolls the smart filters back to the start, so the first one is in view again.
- A large mailbox feels quicker. Typing in search, selecting a message and turning a smart filter on or off do less repeated work, so each update takes roughly a quarter to a half less time with 5,000 messages (search keystrokes about twice as fast). Catching up after time offline asks Gmail for changes in pages five times larger, so it takes fewer round trips. On the desktop app, background sync no longer wakes the computer four times a second between checks.

### Fixed

- Settings switches are easier to press: tap anywhere on a setting's name to flip its switch, and the switch itself answers a 48×48 area (the (?) button keeps its own job). In the dark and OLED themes an off switch is now a visible grey instead of nearly black on black. "Keep syncing while closed" now shows your setting: on the desktop it can be turned back on after you turn it off.
- The Copy button on code blocks inside emails is readable in the dark themes again. It was a light grey icon on a white button, and turned dark when you hovered it.
- A row with a one-time code no longer pushes its time out of line: the Copy chip now sits on the preview line, so every row's time stays in the same column on phone and desktop.
- Signing in on Android 15 no longer stops at "127.0.0.1 took too long to respond" after you pick your account. Android was pausing Winnow while Google's page was open, so Winnow couldn't catch Google's answer. Winnow now stays running until you're back, with a small "Signing in to Winnow" notification while it waits.
- Tapping a new-mail notification on Android now opens that email, in the right account, instead of just opening Winnow. It works whether Winnow was open in the background or fully closed (including notifications from background sync), and if the email hasn't reached the app yet, Winnow fetches it first. Tapping a "new messages" summary opens that account's inbox.
- The numbers on smart filter chips now count conversations, the same rows the list shows, so they match the count at the top of the screen. Before, a chip counted every message in a thread: in the demo, Action needed read 13 on its chip while the list beside it held 11 conversations.

### Security

- Updated the Kotlin build tooling for the Android app to 2.4.21 (GHSA-r937-wjx7-w2jp). It's only used to build the app, so the app itself works exactly as before.

## [1.6.4] - 2026-10-26

### Changed

- Syncing no longer pushes the app down. The "Syncing 1 change…" bar across the top is now a small spinner beside the status pill (or where the pill sits), and it only appears when a sync takes more than a moment. Changes waiting offline show as a small cloud in the same place; hover it to read why.

## [1.6.3] - 2026-10-25

A security release, with one small change to how accounts look.

### Changed

- The account you're in now glows in its colour instead of showing a dot, on the avatar in the top bar and sidebar, the account switcher and the Accounts page. Every account keeps a thin ring in its colour, so you can still tell them apart.

### Security

- Removed the `zip` library that three critical path-traversal advisories flag (RUSTSEC-2026-0367, -0368, -0369). The updater only used it for Windows updates, which Winnow doesn't build, so no released app contained that code. Updates on macOS and the AppImage work as before.
- Updated tokio to 1.53.3 (RUSTSEC-2026-0386).

## [1.6.2] - 2026-10-25

A maintenance release. Winnow should look and behave exactly as it did in 1.6.1.

### Changed

- Moved the styling to Tailwind CSS v4. A 134-screen sweep across light, dark and Very dark themes showed no visual changes.
- Updated React to 19.3.1.

### Security

- Updated the test tooling to Vitest 5, which clears advisories in the old test runner (it never shipped inside the app).

## [1.6.1] - 2026-10-24

### Added

- About links to Winnow's source on GitHub.

### Changed

- Sender pictures are kept on the device, so avatars draw at once and offline, within tighter cache limits.
- Blur sensitive info moved to Settings → Privacy.
- Switching smart filters animates: the chips ease on and the list fades and slides in.
- The status pill fades out instead of blinking off.
- The debug log keeps 2,000 lines.

### Fixed

- In the smart filters sheet, the ticks and "Why it's here" scroll together.
- A beta install now sees the final release of the same version as newer: builds report their release tag.

## [1.6.0] - 2026-10-24

Everything from the 1.6.0 betas, for everyone on the stable channel.

### Added

- Offline mail that really saves: each account's mailbox, message bodies and attachments (up to 10 MB each) are kept on the device and download in the background, newest first. Settings → Notifications & sync shows how much is saved, with Remove downloads.
- When Gmail can't be reached, your cached inbox stays usable with a red "Failed to connect to Gmail" bar, and changes wait in the queue. Only real account problems still block.
- Blur sensitive info, in steps: email addresses, then passwords, postal addresses and names. Best effort.
- On a phone, the reader shows the open message's place in its mailbox (N of M), top right.
- Native builds check for updates on every tenth launch, if automatic checks are on.
- Dev Options, hidden until you tap About's version ten times: Pure Plain Text, View Original, Show filter scores, a redacted debug log, and on native builds Send test notification, Check now and Beta updates.

### Changed

- The attention line counts emails about deliveries and security.
- The desktop reader toolbar lines up with the top bar.

### Fixed

- Mail deleted in Gmail is now removed from Winnow too, and its notification is withdrawn.
- Pre-releases never reach the stable update channel.

## [1.6.0-beta.2] - 2026-10-24 (pre-release)

### Added

- When Gmail can't be reached, your cached inbox stays usable with a red "Failed to connect to Gmail" bar, and changes wait in the queue. Only real account problems (revoked access, a bad client) still block.
- Censor email addresses became Blur sensitive info, with levels: off, email addresses, then passwords, postal addresses and names.

### Changed

- The Accounts sheet is solid, and code boxes in the debug log and What's new use the app's rounded corners.

## [1.6.0-beta] - 2026-10-24 (pre-release)

### Added

- Offline mail that really saves: each account's mailbox, bodies and attachments are kept on the device and download in the background. Mail deleted in Gmail is deleted here too.
- Settings → Appearance → Censor email addresses.
- Dev Options (tap About's version ten times): Pure Plain Text, View Original, Show filter scores, Debug log, and on native builds Send test notification, Check now and Beta updates.
- Native builds check for updates on every tenth launch.

### Changed

- The attention line counts emails about deliveries and security.
- The desktop reader toolbar shares the top bar's centre line.

### Fixed

- Pre-releases never reach the stable update channel unless Beta updates is on.

## [1.5.5] - 2026-10-23

### Added

- On a phone, swipe the reader's action pill to step to the next or previous message.
- An update button beside the version (tap the logo): Check for updates, then Update. Native builds only.

### Changed

- Android notifications use Gmail's button order (Delete, Mark read, Reply) and show the sender's picture or monogram.

## [1.5.4] - 2026-10-23

### Fixed

- On a phone, sheets and menus opened from Settings sit above the dock.

### Security

- Every release carries `SHA256SUMS`, and the app checks a downloaded APK or `.deb` against it before opening the installer. A missing list or a mismatch is refused.

## [1.5.3] - 2026-10-23

### Added

- Swipe actions and long-press work with a stylus such as the S Pen.

## [1.5.2] - 2026-10-22

A small fix-up release for the Android phone layout.

### Changed

- Newsletters with wide padding fit the phone screen without splitting words: Winnow keeps whole words together and zooms the message to fit. On phones the email body uses the full width of the screen.
- The README has been rewritten.

### Fixed

- The account switcher is reachable again on Android phones: its menu no longer opens underneath the dock.

## [1.5.1] - 2026-10-22

A small fix-up release for Send later and Snooze.

### Fixed

- Editing or cancelling a scheduled message sent from another account now uses that account's draft and Drafts, instead of leaving a stray copy behind.
- Two Winnow windows no longer wipe each other's snoozes and scheduled messages.

## [1.5.0] - 2026-10-21

### Added

- Automatic updates: Winnow updates itself on macOS and the Linux AppImage, the `.deb` opens the installer, and Android downloads the new APK. What's new shows what changed in every version you skipped.
- A five-step tour over the demo inbox for first-time users (Settings → About → Show the tour again).
- An Accounts page: switch accounts, set each one's colour and notifications, sign out, add an account or open the demo inbox.
- Docker: `docker compose up -d` runs the web app and its proxy (`ghcr.io/hxmbl/winnow`, amd64 and arm64). Each start fetches the newest verified release, so restarting is the update.
- One-click unsubscribe in the reader when a newsletter offers it.
- A setting for the unread count on the Dock and app icon.
- Open the demo inbox from the account switcher.
- A Liquid Glass macOS icon, a new DMG background and a bigger menu bar icon.

### Changed

- The phone menu matches the desktop order, with Inbox at the bottom.

### Removed

- Windows builds. On Windows, use Docker or host the web app.

### Fixed

- The sign-in sheet closes once your first account is connected.
- The undo pill goes away on its own after 6 seconds.
- The unread badge clears at zero.
- Plain-text emails lose leftover filler characters.

## [1.4.0] - 2026-10-21

### Added

- Multiple Gmail accounts: an account switcher, a From picker, per-account settings, and notifications that open the right account's message.
- Snooze (a Snoozed mailbox; mail wakes to the top of the Inbox) and Send later (a Scheduled mailbox with Edit, Send now and Cancel).
- Email bodies follow the dark and Very dark themes, with a per-message toggle back to the original colours.
- Four more accents (Rose, Green, Blue, Graphite) and a custom colour, kept readable in every mode.
- Gmail-style Android notifications: sender, subject, preview.

### Changed

- Liquid Glass on the floating bars, and the accent only on buttons and other actions.
- OLED mode is called Very dark, and light mode is near white.
- Smart filter chip counts follow an active search and each other: a chip counts what tapping it would show.
- A lighter, smaller inbox-clear screen.

### Fixed

- SVG brand logos draw at full size in notifications.

## [1.3.5] - 2026-10-20

### Fixed

- Newsletters keep their own stylesheet, fenced to that one message, so their phone layout applies instead of a zoomed-down desktop table.

## [1.3.4] - 2026-10-20

Includes everything meant for 1.3.3, which was tagged but never released.

### Added

- Large attachments (over 25 MB) can go as Google Drive links. Winnow asks for Drive access the first time, never at sign-in, and only shares the files it uploaded (Settings → Privacy).
- New-mail notifications show the sender's picture on Android, Linux and Windows.

### Changed

- Smart filters apply to the open mailbox, and chips with nothing in them step back.
- Fixed-width HTML email is scaled to fit a phone.
- Multi-value settings are dropdowns, and Keyboard shortcuts appears on touch devices once a keyboard is used.
- "Why it's here" moved to the bottom of the email, next to Change smart filters.
- The phone chip rail lost its joining band, and dark chips are more vibrant.
- Inbox clear shows a single plane.
- No motion blur on the filter chips while scrolling.

### Fixed

- Drive links in a reopened draft are shared when the message actually goes out (after the undo window, or when the offline queue sends it). If Drive access is gone, Winnow asks first, and an abandoned send takes back only the sharing it added.
- Smart filter chips stay pills while held.

### Security

- Remote images set to Never also pauses Gravatar and brand-logo lookups.

## [1.3.3] - 2026-10-19 (not released)

Tagged, but its build was cancelled before release. Its changes shipped in 1.3.4.

## [1.3.2] - 2026-10-19

### Added

- A thumb-first phone layout: a compose top bar (Cancel with Delete Draft or Save Draft, Send top right), a floating reader pill that folds while you read, and confirmations before deleting forever and signing out.
- Settings → Appearance → Left-handed, which mirrors the reader pill and the compose button.

### Fixed

- The status pill no longer covers the demo strip's Connect Gmail.
- Phone chrome stays solid with forced colours, and a few colours were darkened for contrast.
- Compose suggestions show the name first.
- Keyboard shortcuts are a two-column grid, and Settings categories fit on one line.

## [1.3.1] - 2026-10-19

### Added

- Undo for every move: archive and trash on desktop, batch actions, the row menu and the reader, plus `z` / Ctrl+Z / ⌘Z.
- The demo offers "Back to your inbox" when you're signed in.

### Fixed

- The status pill could land over the top bar after leaving an account for the demo, notably on Android.
- Phone Settings has a solid backdrop, so the inbox no longer shows through as it opens.

## [1.3.0] - 2026-10-19

Everything from 1.3.0-beta, for everyone on the stable channel.

### Added

- Smart filters that learn from your corrections, with "Why it's here" in plain English. Learning stays on your device and can be reset in Settings.
- Undo send with a window you choose, and an offline queue that sends when you're back online.
- Attachments in the reader (image previews, open PDFs) and in compose (up to 25 MB).
- Notification actions: Reply, Delete and Mark read, and an option to hide previews on the lock screen.
- Optional native Google sign-in on Android; otherwise sign-in opens in a Custom Tab.
- A resumable, step-by-step Google setup guide.
- A calm inbox-clear screen.
- One status pill for action notices (Undo, sending, Draft saved) instead of separate strips.
- A new action bar at the top of the reader, and `[` opens and closes the sidebar.

### Changed

- The top bar floats over the list in frosted glass, the first email always clears it, and Home jumps to the top. Tap the logo to show the version.
- A correction moves only that sender's mail for that filter; a whole domain needs corrections from two or more addresses there.
- Opening, archiving and scrolling a big inbox do less work.
- Archived and deleted rows slide away, and menus pop open.

### Removed

- Labels (Label as, label chips and label mailboxes). Winnow no longer changes your account's labels.

## [1.3.0-beta] - 2026-10-18 (pre-release)

A pre-release for testing. Native Android Google sign-in and the notification actions had not been tested on real devices.

### Added

- A frosted floating top bar; tap the Winnow logo to show or hide the version.
- The top email always clears the bar, and the Home key jumps back to the top.
- Undo send with a window you choose in Settings, and an offline queue for mail sent offline.
- Label chips and label mailboxes, attachments in the reader (image previews, open PDFs) and attachments when composing (up to 25 MB).
- A resumable, step-by-step guide for connecting your own Google client.
- A calm screen when there's nothing left in your inbox.
- Optional native Google sign-in on Android, for self-built APKs; otherwise sign-in opens in a Custom Tab.
- Smart filters that learn from your corrections, with "Why it's here" in plain English.
- Reply, Delete and Mark read from a notification, and an option to hide previews on the lock screen.

## [1.2.2] - 2026-10-18

### Added

- Back to top on phones: a "Top" pill appears once you've scrolled more than a screen.
- Pull to refresh on phones, replacing the "Synced just now / Sync now" strip once an account is connected.

### Changed

- On desktop, the search bar and filter chips float over the mail list in frosted glass.
- Softer glass on every pill, which eases when it changes (and doesn't animate with reduced motion).
- Archive and Sent swapped places in the dock menu.

### Fixed

- Tapping Inbox in the expanded dock menu works again.

## [1.2.1] - 2026-10-18

### Added

- A floating dock on phones: Inbox and Sent on a frosted pill, with compose beside it. Expand grows it into the mailbox menu.
- Swipe actions: left to Trash (restore, in Trash), right to toggle read, each with Undo. Turn them off in Settings → Reading.
- Haptics on Android for swipes and long-press.

### Changed

- Each smart filter is its own floating glass pill.

### Fixed

- Android sign-in no longer fails with "Failed to fetch" after approving in Google, and the "Signed in" page has a Back to Winnow button.

## [1.2.0] - 2026-10-18

### Added

- A Drafts mailbox: Gmail drafts reopen in the composer and save as you type.
- Undo send after a delay you choose (Off, 5, 10, 20 or 30 seconds).
- Label as: add or remove Gmail labels, or create one.
- Android Back closes menus, sheets, the composer, the sidebar, Settings and the open message before leaving the app.
- A five-step Google setup walkthrough with links to each Cloud Console page.
- New light, dark and themed launcher icons, and a favicon that follows your system theme.

### Changed

- The phone dock is Inbox, Sent, Archive; Settings moved to the menu's account row, and the menu is reversed so Inbox sits nearest your thumb.
- Urgent is marked in its filter chip's colour.

### Removed

- Mark all read. Winnow marks a message read when you open it.

### Security

- The web build sets a strict Content-Security-Policy.

## [1.1.1] - 2026-10-17

### Changed

- The Android APK is release-signed. If you have an earlier `-debug` APK installed, uninstall it once before installing this one.

## [1.1.0] - 2026-10-17

### Added

- The Android app (Android 7+).
- Compose a new message, with Cc/Bcc and `mailto:` links; reply and forward dock inside the reader, Reply all by default, and drafts autosave to Gmail.
- Messages are marked read when opened (Settings → Reading).
- Settings is a full page with categories, controls and an explanation of each setting.
- Gravatar photos, off by default.
- Drag from a sender's avatar to select a range, and Select all from this sender.
- A resizable divider between the list and the reader.
- Import your Google client's JSON by file, drop or paste.

### Changed

- The Winnow logo replaces the sidebar icon, and the phone menu opens with a second tap on Inbox.
- Smart filters can no longer be hidden from the rail.

### Security

- Signing out revokes Winnow's access at Google and erases drafts, message bodies and late sync writes kept on the device.
- Remote images and emails are loaded without a Referer.
- Android app data is excluded from cloud backup and device transfer.

## [1.0.1] - 2026-10-15

### Changed

- Release builds start automatically when a version is tagged.

## [1.0.0] - 2026-10-15

The first release of Winnow rebuilt as a React and Tauri desktop app, with the web app as the product.

### Added

- A Gmail client that sorts the inbox into smart filters, with a sentence on what needs your attention.
- Bring your own Google OAuth client: Winnow ships none, and a setup sheet walks you through it. A demo mailbox works without one.
- Fast sync: the inbox first, message bodies on open, and polling while the window is focused.
- Sender pictures from Google contacts (opt-in) or brand logos (off by default), and recipient suggestions in compose.
- One-time codes detected on the device, with a copy chip on the row and a bar in the reader.
- Multi-select, a sender menu and a Gmail-style context menu.
- A phone layout, a floating sidebar over a soft blur, and light, dark and OLED themes with several accents.

[Unreleased]: https://github.com/hxmbl/winnow/compare/v1.12.2...HEAD
[1.12.2]: https://github.com/hxmbl/winnow/compare/v1.12.1...v1.12.2
[1.12.1]: https://github.com/hxmbl/winnow/compare/v1.12.0...v1.12.1
[1.12.0]: https://github.com/hxmbl/winnow/compare/v1.11.0...v1.12.0
[1.11.0]: https://github.com/hxmbl/winnow/compare/v1.10.2...v1.11.0
[1.10.2]: https://github.com/hxmbl/winnow/compare/v1.10.1...v1.10.2
[1.10.1]: https://github.com/hxmbl/winnow/compare/v1.10.0...v1.10.1
[1.10.0]: https://github.com/hxmbl/winnow/compare/v1.9.1...v1.10.0
[1.9.1]: https://github.com/hxmbl/winnow/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/hxmbl/winnow/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/hxmbl/winnow/compare/v1.7.3...v1.8.0
[1.7.3]: https://github.com/hxmbl/winnow/compare/v1.7.2...v1.7.3
[1.7.2]: https://github.com/hxmbl/winnow/compare/v1.7.1...v1.7.2
[1.7.1]: https://github.com/hxmbl/winnow/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/hxmbl/winnow/compare/v1.6.4...v1.7.0
[1.6.4]: https://github.com/hxmbl/winnow/compare/v1.6.3...v1.6.4
[1.6.3]: https://github.com/hxmbl/winnow/compare/v1.6.2...v1.6.3
[1.6.2]: https://github.com/hxmbl/winnow/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/hxmbl/winnow/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/hxmbl/winnow/compare/v1.5.5...v1.6.0
[1.6.0-beta.2]: https://github.com/hxmbl/winnow/compare/v1.6.0-beta...v1.6.0-beta.2
[1.6.0-beta]: https://github.com/hxmbl/winnow/compare/v1.5.5...v1.6.0-beta
[1.5.5]: https://github.com/hxmbl/winnow/compare/v1.5.4...v1.5.5
[1.5.4]: https://github.com/hxmbl/winnow/compare/v1.5.3...v1.5.4
[1.5.3]: https://github.com/hxmbl/winnow/compare/v1.5.2...v1.5.3
[1.5.2]: https://github.com/hxmbl/winnow/compare/v1.5.1...v1.5.2
[1.5.1]: https://github.com/hxmbl/winnow/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/hxmbl/winnow/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/hxmbl/winnow/compare/v1.3.5...v1.4.0
[1.3.5]: https://github.com/hxmbl/winnow/compare/v1.3.4...v1.3.5
[1.3.4]: https://github.com/hxmbl/winnow/compare/v1.3.2...v1.3.4
[1.3.3]: https://github.com/hxmbl/winnow/compare/v1.3.2...v1.3.3
[1.3.2]: https://github.com/hxmbl/winnow/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/hxmbl/winnow/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/hxmbl/winnow/compare/v1.2.2...v1.3.0
[1.3.0-beta]: https://github.com/hxmbl/winnow/compare/v1.2.2...v1.3.0-beta
[1.2.2]: https://github.com/hxmbl/winnow/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/hxmbl/winnow/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/hxmbl/winnow/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/hxmbl/winnow/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/hxmbl/winnow/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/hxmbl/winnow/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/hxmbl/winnow/releases/tag/v1.0.0
