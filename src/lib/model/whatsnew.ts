// "What's new" - the patch notes shown once after the app updates itself, and
// on first launch of a freshly downloaded build.
//
// ⚠ The notes are BUNDLED, not fetched. Nimbus is used in rounds on tournament
// wifi and is designed to work offline forever after one sign-in; a patch-notes
// panel that needs the network would be blank exactly when someone opens the app
// in a competition room. It also means the notes always match the binary they
// shipped with, which a fetched "latest release" body does not.

import { APP_VERSION } from "./minversion";

export interface ReleaseNote {
  version: string;
  /** One line under the heading - what this release is about. */
  headline: string;
  items: string[];
  /**
   * ONLY for a release people must not skip (a fix that stops something
   * breaking mid-round). One short sentence on why. When set, the release
   * workflow puts it in the update manifest and the update banner turns into
   * an "Important update" banner that says it. Leave it out for everything
   * else: if every update is important, none of them is.
   *
   * It is read from THIS version's entry only, so it can never carry over to
   * the next release by accident. Only builds from 1.8.8 on show it.
   */
  important?: string;
}

/**
 * Newest first. Add an entry when you cut a release; nothing else needs editing.
 *
 * Keep entries user-facing: what changed for someone flowing a round, not which
 * files moved.
 */
export const RELEASE_NOTES: ReleaseNote[] = [
  {
    version: "1.8.12",
    headline: "Simpler home screen",
    items: [
      "Tournaments and recent flows moved off the home screen. Click **View flows** (or press F) to see them, and **Start flowing** at the top left (or Esc) to go back.",
      "The format menu on the home screen is cleaner.",
    ],
  },
  {
    version: "1.8.11",
    headline: "UI updates",
    items: ["Small UI updates and fixes."],
  },
  {
    version: "1.8.10",
    headline: "Keys in the speech doc leave your flow alone",
    items: [
      "Pressing Delete or Backspace in the speech doc no longer clears cells you still had selected on the flow. Copy and the mark shortcuts had the same problem and are fixed too. The cells stay selected.",
      "Same fix for other text boxes, like renaming a column or typing in search while cells are selected.",
    ],
  },
  {
    version: "1.8.9",
    headline: "Answer numbers keep your block names",
    items: [
      "With answer numbers on, your blocks keep their own names in the speech doc. The number goes on the [xxx] line instead (\"2AC1 [xxx] …\"), and a second block under the same number keeps its heading without a new number.",
      "Naming a page in the New flow box works again. Pages no longer come out \"(untitled)\" when you press Enter.",
      "If you close Nimbus while partner flowing and rejoin while your partner is still in the flow, Nimbus now says they're still there and offers Reconnect. Before, you waited on \"Waiting for them to join\" forever. Both sides' changes are kept.",
    ],
  },
  {
    version: "1.8.8",
    headline: "Important update: partner flowing stays connected",
    important: "Fixes partner flowing cutting out mid-round. Make sure your partner updates too.",
    items: [
      "If you flow with a partner, this one matters. On older versions, a wifi drop at the wrong moment could end partner flowing mid-round with \"Partner flowing isn't available on this account.\" 1.8.8 keeps you connected and just reconnects. Make sure your partner updates too.",
      "After a wifi drop or your laptop going to sleep, partner flowing now gets back on its fast connection by itself as soon as the wifi is back.",
    ],
  },
  {
    version: "1.8.7",
    headline: "Send to speech goes where your cursor is",
    items: [
      "` from another doc now puts the card at your speech doc's cursor, even when the speech doc isn't the tab you're looking at. It used to go to the end of the doc, under the last heading.",
      "Ctrl+Z in the speech doc takes back cards you sent to it with ` from another doc.",
      "Sending several cards in a row stacks them in order under the same heading. Before, the second one could land under the next heading down.",
      "Sending onto an empty line fills that line, so there's no blank gap above the card.",
      "Menus fit a short or split-screen window: the speech doc's ⋯ menu, Row and Send in the flow, right-click menus, the Smart blocks tray and the answer-number menu now scroll inside the space you can see instead of running off the bottom.",
      "In a brand-new speech doc, Pocket, Hat, Block, Tag and Analytic work right away. You no longer have to type something first.",
    ],
  },
  {
    version: "1.8.6",
    headline: "A much better speech doc, and you can share it with your partner",
    items: [
      "In a partner flow, Share (next to Open in the doc tabs) sends the doc you're in to your partner. Once they open it you're both in the same doc: every edit shows on both screens right away, and you can see where their cursor is. Stop ends it, and you each keep your copy. Your partner needs 1.8.6 too.",
      "The toolbar is two rows instead of five, the less used buttons are in the ⋯ menu, and the doc matches your toolbar style (Simple, Traditional or Retro). Your cards look exactly as before.",
      "Verbatim keys: F4-F7 for Pocket, Hat, Block and Tag, F8 Cite, F9 Underline, F10 Emphasis, F11 Highlight, F12 Clear. Ctrl+8 shrinks unread text, Page Up and Page Down jump between headings, Ctrl+Alt+Up/Down moves a card. Your old keys still work.",
      "The outline is its own panel: P/H/B/A as one group (each doc remembers which you picked), a search button that filters the headings, and the heading you're in highlighted. Clicking a heading leaves a little room above it.",
      "Drag a heading in the outline to move it in the doc, with everything under it. Hold Ctrl as you let go to copy it instead. Esc cancels, Ctrl+Z undoes.",
      "Big files stay smooth: find is instant (it used to freeze Nimbus for seconds on a huge 2AC file; past 10,000 matches the count shows 10,000+), read mode turns on instantly and marking your place no longer stalls, switching back to a doc you just had open is instant, and saving no longer hitches when you pause typing. Spellcheck now only checks the card you are typing in, so it no longer works through the whole file.",
      "Right-click a heading in the outline to copy, cut, duplicate or delete it with everything under it, select it in the doc, or number its cards. Ctrl-click or Shift-click to pick several headings, then drag or right-click them together.",
      "Drag cards on the page too: hover a card or heading and grab the dotted grip at its left. Ctrl as you let go copies; Esc cancels.",
      "Ctrl+Shift+S saves the doc to Word three ways, like CardMirror: As-Is (everything), Send Doc (without your analytics), or Marked Doc (only the cards you marked in read mode). Export and Send still work too.",
      "A tidier toolbar: it stays on one row whenever it can (the color strip, the words on Maximize / Pop out and Export step aside into menus first), and on two rows it no longer leaves a gap in the middle.",
      "Find and Replace (Ctrl+H), with match case, whole words and only-in-the-selection. Replace All is one undo. While you search, the outline shows how many matches sit under each heading.",
      "From CardMirror: Condense card (F3, one paragraph with small ¶ marks where the breaks were) and Uncondense, Copy previous cite (Alt+F8), card numbering (1., 2. and a), b), kept when you export), Copy as reference (select lines of a card to copy them small and gray under <<CITE FOR REFERENCE>>), and Remove links. All in the ⋯ menu.",
      "Read mode (Alt+R) locks the doc so you can't change a card mid-speech. Space marks where you stopped, with the time. The bottom of the doc shows how long the card you're on takes to read.",
      "Quick cards keep the first heading's formatting when you insert them, and have a Copy button.",
      "Closing a doc or clearing it can be undone, and each doc remembers where you were.",
      "Fixed some text going missing from certain Word files, and exports Word couldn't open when a picture caption had quotes in it.",
      "The zoom number stays on screen with the doc open or the toolbar compact.",
    ],
  },
  {
    version: "1.8.5",
    headline: "Trackpad zoom and layout fixes",
    items: [
      "Pinch on a trackpad now zooms the flow or the speech doc on Windows.",
      "Fixed the prep clocks sitting out of line with the buttons on the full-size toolbar. The toolbar also fits small windows without cutting off buttons.",
      "The flow stays readable when the RFD and speech doc are both open in a small window.",
      "Windows now shows Ctrl and Shift shortcuts everywhere instead of Mac symbols, plus smaller cleanup in Settings, the stars strip and the Retro toolbar.",
    ],
  },
  {
    version: "1.8.4",
    headline: "Better freeze reports",
    items: [
      "Improved freeze reports, so freezes are easier to track down and fix. Still anonymous, and never includes anything from your flows.",
      "Server-side updates.",
    ],
  },
  {
    version: "1.8.3",
    headline: "Top bar fits your screen",
    items: [
      "The top bar now fits itself to your window. Button names only shorten to icons when there's no room, one at a time, instead of all at once.",
    ],
  },
  {
    version: "1.8.2",
    headline: "Easier renaming",
    items: [
      "Fixed the flow name box getting squeezed to one letter in the top bar, so you can see what you're typing when you name or rename a flow.",
      "The rename button on the home screen is bigger and always visible, so it's easier to hit without opening the flow.",
    ],
  },
  {
    version: "1.8.1",
    headline: "Convert in the Manage panel",
    items: [
      "Added a Convert button to the Manage panel, under Import speech doc - turn a .nimbus flow into Excel or an Excel flow into .nimbus without leaving your round.",
    ],
  },
  {
    version: "1.8.0",
    headline: "Cleanup",
    items: [
      "Cleaned up wording across the app.",
      "Fixed tooltips getting cut off at the top of the screen.",
      "Minor bug fixes.",
    ],
  },
  {
    version: "1.7.9",
    headline: "CardMirror send to flow, impact mark, answer grouping",
    items: [
      "Alt+Z in CardMirror sends the tag under the cursor to the selected flow cell, with the author (needs the **Nimbus Flow** plugin). The cursor moves down a row.",
      "Alt+Z on a Block heading sends every tag under it. Alt+Z also works in the Nimbus doc pane.",
      "Added **Impact !** (orange) next to the star on the toolbar (Ctrl/⌘+Shift+1). Marked impacts show in the stars strip on other pages.",
      "Answer numbers are bigger. Click one to group with the previous answer, ungroup, or shift numbering with − / +. Shift+Alt+] groups selected answers.",
      "The toolbar now measures available space, so it no longer wraps on large or split screens.",
      "Fixed prep clocks jumping to a second row when you click one to edit the time.",
    ],
  },
  {
    version: "1.7.8",
    headline: "Name new flows on open",
    items: [
      "New flows open with the cursor in the name box. Type a name and press Enter. Click away to keep \"New Round\".",
    ],
  },
  {
    version: "1.7.7",
    headline: "Freeze fixes, partner status fixes",
    items: [
      "Fixed freezes while saving or opening files that are still syncing (Dropbox, iCloud). File work now runs in the background.",
      "Fixed partner flow showing \"disconnected\" while Nimbus is behind CardMirror or Word.",
      "Partner button: green when your partner is connected, grey **Partner · asleep** when their Nimbus is in the background (it catches up when opened), red when disconnected.",
      "Added **Copy diagnostics** in Settings → Backup & privacy. Copies the crash and freeze log.",
    ],
  },
  {
    version: "1.7.6",
    headline: "Rename from the top-left box",
    items: [
      "The ✎ box next to the back arrow renames the flow. Also shows in the compact top bar.",
      "Fixed update checks failing while a new version is being published.",
    ],
  },
  {
    version: "1.7.5",
    headline: "Leaner icon toolbar",
    items: [
      "Removed undo, redo, bold, italic and text color from the icon toolbar. The remaining buttons are bigger.",
      "Undo/redo are still Ctrl/⌘+Z and Ctrl/⌘+Shift+Z. The Simple toolbar (Settings -> Appearance -> Toolbar) keeps all five.",
    ],
  },
  {
    version: "1.7.4",
    headline: "Manage panel, rename in top bar",
    items: [
      "**☰ Manage** at the start of the page tabs replaces the Home tab. It opens a side panel with pages, Save, + Add RFD and Import speech doc. Close with ✕ or Ctrl/⌘+0.",
      "New flows open with Manage open.",
      "Click the flow name at the top left to rename it. The file is renamed to match.",
    ],
  },
  {
    version: "1.7.3",
    headline: "--- stays ---",
    items: [
      "Fixed Mac smart dashes turning --- into a long dash (—) in the flow and speech doc. Only Nimbus is affected.",
    ],
  },
  {
    version: "1.7.2",
    headline: "Anonymous usage stats",
    items: [
      "Added anonymous feature counts (\"opened a flow\", \"used Smart blocks\") tied to a random install ID.",
      "Only fixed event names are sent. No flows, cards, files, names or typed text.",
      "View or turn off in **Settings → Backup & privacy**. **Show what's sent** shows the data. Turning it off deletes anything unsent.",
    ],
  },
  {
    version: "1.7.1",
    headline: "RFD panel, cleaner round page",
    items: [
      "**+ Add RFD** (top right of a round page) or the **RFD** toolbar button opens an RFD panel beside the flow: judge, Aff/Neg vote, notes. Add more ballots for panels.",
      "Removed the Tournament, Judge and school boxes and Export & convert from the round page. Save as Excel with **Save As...** or **Convert** on the home screen.",
      "Import speech doc is now a button at the bottom of the round page.",
      "The sample file only shows on your first flow.",
    ],
  },
  {
    version: "1.7.0",
    headline: "Cloud is back",
    items: [
      "The cloud (with rain) is back above Nimbus on the home screen.",
    ],
  },
  {
    version: "1.6.9",
    headline: "New home screen start flow",
    items: [
      "Home screen is now your format and **Start flowing** (or N). Then pick **Solo** or **Partner**, and Aff or Neg for Partner. 1/2 to pick, Esc to go back.",
      "Click the format name above the button to change it.",
      "New layout: centered name and button, blue background with contour lines.",
      "Tournaments: centered heading, **+** makes a tournament, **Link a folder...** is a plain link. A tournament's **+ New flow** asks Solo or Partner.",
    ],
  },
  {
    version: "1.6.8",
    headline: "Judges list, Word-style underline, faster home screen",
    items: [
      "Added **Judges** on the home screen: every judge you've had, with decisions and your notes. Search by name or note. Click a round to open it.",
      "Ctrl+U (⌘U) underlines like Word: the selection, or what you type next. Press again to stop.",
      "Faster home screen list. Clicking back into Nimbus only reloads the card library if it changed.",
    ],
  },
  {
    version: "1.6.7",
    headline: "Cleaner New flow box",
    items: [
      "Removed the Side note, the Manage button next to Format, and the Excel tip from the New flow box. Formats are still in **Settings -> Flow & Formats**.",
    ],
  },
  {
    version: "1.6.6",
    headline: "Starred and pinned files",
    items: [
      "Added starred and pinned files in Settings → Library → Search Library. Pinned files are always first in Doc Search (⌘K). Starred files rank first when they match. Copies in other library folders are hidden.",
      "Includes 1.6.5: Send to Falcon and the Simple toolbar.",
    ],
  },
  {
    version: "1.6.5",
    headline: "Send to Falcon, Simple toolbar default",
    items: [
      "Added **Falcon** as a Send to target (top bar and the toolbar's Send ▾ menu), next to Speech doc and CardMirror. Keeps highlighting, cites and structure.",
      "The first Falcon send asks you to Allow Nimbus. Needs a Falcon with linked apps. If Falcon is closed, the card is copied to the clipboard.",
      "Send messages now say when the target doc is in read mode or blocks Nimbus. The first CardMirror send says it's waiting for approval.",
      "The Simple toolbar is now the default. Switch back in Settings → Appearance → Toolbar style.",
    ],
  },
  {
    version: "1.6.4",
    headline: "Stars on other pages",
    items: [
      "Starred cells show in a gold strip by the tabs on other pages. Click to jump, × to unstar, ▾ to hide the strip.",
    ],
  },
  {
    version: "1.6.3",
    headline: "Toolbar styles, no clipping, tournament folders",
    items: [
      "Added toolbar styles in Settings → Appearance → Toolbar style: **Traditional**, **Simple**, **Retro**.",
      "Fixed the toolbar and top bar cutting off buttons on small or scaled screens. They shrink, then switch to icons, then wrap.",
      "New tournament: type a name, press Create, then pick its folder. Renaming one doesn't affect the other.",
      "Moved or renamed tournament folders show \"Folder not found\" with a Find it… button. Added a button to open the folder in File Explorer / Finder.",
      "New flows save into a tournament's \"flows\" subfolder if it has one. Save As opens in the flow's current folder.",
      "Smart suggestions only show for the current page. The 2AC lists still cover every page.",
    ],
  },
  {
    version: "1.6.2",
    headline: "Hands-on guided tour",
    items: [
      "New guided tour on a practice page: pull blocks from the Midterms DA sample with Doc Search (⌘K), then Smart blocks, Send to Doc, Stack and partner flowing. Everyone is offered it once.",
      "New users start in the tour after setup. Esc skips it.",
      "Removed sample rounds. The tour's practice round isn't saved. Replay from Settings → Help or How do I… \"tour\".",
    ],
  },
  {
    version: "1.6.1",
    headline: "Sample card file",
    items: [
      "Added \"Midterms DA (sample)\" to Doc Search (⌘K) and the sample round's Smart blocks. The tour has a ⌘K step.",
    ],
  },
  {
    version: "1.6.0",
    headline: "Guided tour, cleaner toolbar, row jumps, smarter import",
    items: [
      "Added a guided tour: Settings → Help → Replay tour.",
      "Toolbar buttons show labels on one row. Row insert/delete are under **Row**, send buttons under **Send**.",
      "PgUp / PgDn jump several rows (set in Settings → Keyboard).",
      "Settings: search box, new Timers & Prep and Help tabs.",
      "Import reads whole-round docs (1NC/2NC/1NR), makes one page per off-case, handles inconsistent heading numbers, and names pages by position (Politics DA, the K) or \"OFF\". Toggle naming in Settings → Flow & Formats.",
      "PF contention pages show only that side's columns, in debate order.",
    ],
  },
  {
    version: "1.5.7",
    headline: "Answer numbers follow the flow, partner sync fix",
    items: [
      "Ctrl+Enter under an answer adds a row with the same number. Moving an answer up takes the lower number.",
      "The Smart blocks panel is smaller when the speech doc is split beside the flow.",
      "Blocks dragged from Doc Search (Ctrl+K) keep tables and charts when sent to the doc.",
      "Fixed a reconnecting partner's offline typing being wiped in cells that were empty on your side. Best when both have 1.5.7.",
    ],
  },
  {
    version: "1.5.6",
    headline: "Partner page sync fix",
    items: [
      "Fixed pages made while your partner was disconnected never reaching them. Missed pages, names, rows and contents now sync on reconnect. Best when both have 1.5.6.",
    ],
  },
  {
    version: "1.5.5",
    headline: "Drag suggestions, live kit files, overview numbering",
    items: [
      "Smart suggestions and 2AC list blocks can be dragged onto any cell. Dragged blocks keep tables in the doc.",
      "Kit files track the real file. Edits in Word or CardMirror apply when you click back into Nimbus. Saved copies relink to the Doc Search library file.",
      "Answer numbers: **No number** marks an overview. It goes to the top of the speech and later answers shift down.",
    ],
  },
  {
    version: "1.5.4",
    headline: "Send whole 2AC, answer numbers, section matching",
    items: [
      "Added **Your 2AC** (with **2AC off-case** on): lists each off-case page. **Send all to doc** sends every page under its page name. T goes first. Drag ⋮⋮ to reorder.",
      "Added **Answer numbers** (Settings → Experimental, off by default). 2NC/1NR answers get the 2AC number they answer (**2AC1**, **2AC 2-3**). 2AC answers on advantages get the 1NC's.",
      "Column header ‹ › and + skip or group numbers. Sending the column orders answers by number with a **[xxx]** line for what they said.",
      "Your 2AC, off-case lists and answer numbers work in LD (1AR, NR) and PF (rebuttals).",
      "LD/PF: prep starts at 4 min (LD) / 3 min (PF), event speech times, Contentions pages (PF: Pro / Con), overviews start at the NR or rebuttal, PF CX page has three crossfires. Prep is in Settings → Appearance → Prep clocks.",
      "Smart blocks matches **Economy DA** to **DA---Economy** instead of a case **Economy** block.",
    ],
  },
  {
    version: "1.5.3",
    headline: "How do I…, Ask AI, sample round, minimized partner",
    items: [
      "**How do I…?** (**?** top right, or Ctrl+/) answers with steps, your shortcut, and a button that does it.",
      "Added **Ask AI**: press Enter in How do I…? for an answer from Nimbus's help. Needs internet. Only your question is sent. Falls back to search offline.",
      "Added **Try a sample round** on the home screen. Only saved if you change something.",
      "The partner button turns grey **minimized** when your partner minimizes or switches apps, instead of yellow then red.",
      "1NC import: a position name under \"1NC---OFF\" (\"Midterms DA\", \"STATES CP.\") becomes the page name.",
      "K affs that are one big block import as one advantage page.",
      "1AC import leaves the Plan section unticked.",
      "Import and Export are always expanded on the round page.",
      "Wording: the empty top cell says **Page name**, the send key shows as ` (left of 1), partner lanes are columns, Smart blocks tabs have tooltips.",
    ],
  },
  {
    version: "1.5.2",
    headline: "Partner screen only for new flows",
    items: [
      "Only new **With a partner** flows open on the partner screen. Reopened flows go straight to the flow.",
      "The red partner button shows the person icon instead of a warning sign.",
    ],
  },
  {
    version: "1.5.1",
    headline: "Partner join screen, colored partner button",
    items: [
      "Partner flows open on the start/join session screen. Close it to continue.",
      "Partner button: green when connected, blinking yellow when lagging or reconnecting, red when not connected.",
    ],
  },
  {
    version: "1.5.0",
    headline: "Smart blocks: side-aware files, 2AC/1AR, off-case lists",
    items: [
      "Files follow your side: 2AC, 1AR and AFF files are aff, Case Neg and NEG files are neg. Off-side files are marked **not used**. **every sheet** no longer hides a file from its own pages.",
      "Added **Adv pages use** under 2AC and case neg files in **Kit**. Pick the pockets or hats your advantages use (e.g. Case + Turns).",
      "Added the **Answering 2AC / 1AR** switch. 2AC files answer into the 2AC, 1AR files into the 1AR. Switches to the 1AR when the neg block is flowed.",
      "Added **2AC off-case**: off-case pages named for a position (\"Midterms DA\", \"States CP\") list every block for it in your 2AC file. Blocks that answer a flowed argument are marked and go in that row.",
      "Each block is offered once per page and disappears once it's on the page.",
      "Smart blocks inserts keep charts and tables in the speech doc.",
    ],
  },
  {
    version: "1.4.9",
    headline: "Empty flows not saved, cloud back, update check errors",
    items: [
      "New flows are only saved after you add a page, type, or rename.",
      "The cloud is back at the top of the home screen.",
      "**Settings -> Check for updates** says when it can't connect instead of \"up to date\".",
    ],
  },
  {
    version: "1.4.8",
    headline: "Home screen cleanup, colored Add buttons",
    items: [
      "Settings and Manual moved to the top right. **Open a flow** and **Convert** are under **Start flowing**.",
      "Removed the cloud and tournament folder paths from the home screen.",
      "Fixed Recent flows appearing late when going back from a flow.",
      "Add buttons: Advantage is blue, Off-case red, Overview and CX grey.",
      "New pages no longer open a rename box. Rename with ✎ or the LABEL cell.",
      "Page color follows page type. Removed the color picker and the \"Saved to...\" path.",
    ],
  },
  {
    version: "1.4.7",
    headline: "Shift+arrow cell selection",
    items: [
      "Shift+arrows select a block of cells. Shift+Up/Down starts right away. Shift+Left/Right starts at the edge of the cell's text.",
      "Keyboard selections can be deleted, copied, dragged, or marked dropped / starred / analytic / card.",
    ],
  },
  {
    version: "1.4.6",
    headline: "Page type picker, one CX tab",
    items: [
      "Ctrl+T (⌘T) or **+** asks Advantage, Off-case, Overview or CX (1-4), then a prefilled name (Adv 2, Off 3...).",
      "All cross-exes live under one CX tab. The speech bar switches between them.",
      "Fixed home flashing every tournament open when going back.",
      "Dragging a cell selection past the edge scrolls the flow.",
      "Smart blocks Insert moves down a row, like Ctrl+K.",
    ],
  },
  {
    version: "1.4.5",
    headline: ".cmir support, pastes stay in one cell",
    items: [
      "Ctrl+K and Smart blocks support CardMirror .cmir files.",
      "Text pasted from outside Nimbus stays in one cell. Pasting a range of Nimbus cells still fills the range. Line splitting is in **Settings -> Editing -> Pasting**.",
      "Removed Smart block suggestions for the 1NC. 2AC onward is unchanged.",
      "The condensed toolbar is shorter.",
    ],
  },
  {
    version: "1.4.4",
    headline: "Pop-out timer, alarms, global shortcuts",
    items: [
      "Added a pop-out timer: a small window that stays on top, even over CardMirror. Docks back in one click.",
      "**XS · S · M · L** sizes, corner and edge placement, drag and resize. Reopens where you left it.",
      "**Ctrl+Alt+Space** starts/pauses and **Ctrl+Alt+R** resets, from any app while popped out. Change in **Settings -> Appearance -> Timer alarm**.",
      "The alarm rings until stopped and starts at 0:00 (was a second early). Five new sounds, a volume slider, and custom sounds.",
    ],
  },
  {
    version: "1.4.3",
    headline: "CX labels, block answer endings, partner sync",
    items: [
      "Cross-ex pages show **Cross-ex of 1AC · 1NC · 2AC · 2NC** with who asks and who answers. Click a speech to jump to its cross-ex.",
      "**~** answers no longer end in \"---Neg Block\". Pick **---2NC**, **---1NR** or nothing in **Settings -> Flow & Formats -> Answer headers**.",
      "Fixed the last characters of a cell not reaching your partner when you both typed at once.",
      "Partner flowing runs on Nimbus servers, with automatic fallback to the old ones.",
    ],
  },
  {
    version: "1.4.2",
    headline: "Custom flow formats",
    items: [
      "Added custom formats in **Settings -> Flow & Formats**: new or duplicated, with your own columns, names, sides and order.",
      "Each format has a **Use** button and a **✓ In use** badge. New or duplicated formats are selected.",
      "**Manage…** next to the new-flow format picker opens Flow & Formats. Custom formats are in the dropdown.",
      "Set how many rows a new sheet starts with.",
    ],
  },
  {
    version: "1.4.1",
    headline: "Smart blocks toggle, cross-ex flows, import fix",
    items: [
      "Smart blocks moved to **Settings -> Experimental**, off by default.",
      "Added **Cross-ex (Q&A)** flows from **+**: question and answer columns. Enter moves question, answer, next question.",
      "Importing pages no longer fills the argument bank. Use **Bank arguments only (no pages)** for that.",
      "Punctuation cleanup across the app.",
    ],
  },
  {
    version: "1.4.0",
    headline: "Smart blocks (beta)",
    items: [
      "Added **✦ Smart blocks** (bottom right of the flow). Drop in your files for the round and Nimbus suggests the block that answers each argument. One click puts it in your next speech.",
      "Each sheet uses its own file (\"India CP\" uses your India CP file). A 2AC file with a section per CP works too.",
      "Case Neg files cover every advantage sheet. On aff, so does your 2AC file's CASE section.",
      "Added the **Overviews** tab: the first block under each **Main** heading, plus advantage impact overviews from your 2AC file on aff.",
      "Added the **File** tab: browse the sheet's file with search and POC / HAT / BLK / CARD levels. Click to insert or drag onto a cell.",
      "Pin 📌 files to add them to every round's kit.",
    ],
  },
  {
    version: "1.3.5",
    headline: "Nimbus folder, first-run setup, Dark · White Doc",
    items: [
      "Loose flows live in a **Nimbus** folder in Documents, shown as Recent flows. Tournaments are folders in **Nimbus/tournaments**.",
      "Added first-run setup: theme, speech format, save location.",
      "Added a delete button to every flow row (asks to confirm).",
      "Added the **Dark · White Doc** theme.",
      "Toolbar tooltips, clearer \"AT:\" headers, bigger home screen cloud.",
    ],
  },
  {
    version: "1.3.4",
    headline: "Partner sync fixes, column labels, My column",
    items: [
      "Fixed the home page not scrolling to the bottom with many tournaments.",
      "Fixed partner edits being lost while you had another flow open. Missed edits are re-requested when the flow opens.",
      "Fixed the joining partner's column being labelled **Partner**. Your lane is saved with the flow.",
      "Partner cells are read-only during a live session. Empty ones are still editable.",
      "Drag tournaments (or use arrow keys) to reorder them.",
      "Added **Settings → My column**: show your column on the left or right.",
    ],
  },
  {
    version: "1.3.2",
    headline: "Themes back, tab sizes",
    items: [
      "Restored the Snow, Paper, Cream, Sky, Mist and Slate themes. Reselect in **Settings → Appearance**.",
      "Added **Settings → Sheet tabs → Tab size**: Compact, Regular (default), Large.",
    ],
  },
  {
    version: "1.3.1",
    headline: "Imported pages reach your partner",
    items: [
      "Fixed imported 1NC pages not reaching your partner. Large pages are now sent in chunks.",
      "Fixed large expanded blocks being cut off in partner sync.",
    ],
  },
  {
    version: "1.3.0",
    headline: "Two themes, icon set, prep clocks setting",
    items: [
      "Themes are now **Dark** and **Light**. Other themes switch to the nearest one.",
      "Replaced emoji with a matching icon set.",
      "The prep time setting moved to **Prep clocks** next to Timer presets. Click the ribbon time to change the current round.",
      "Spacing and alignment pass on the dashboard and settings.",
    ],
  },
  {
    version: "1.2.9",
    headline: "Freeze fix, opt-in content indexing",
    items: [
      "Fixed 1-2 second freezes on big flows. Undo history is now capped by memory instead of a fixed 300 steps.",
      "Partner sync idles when nobody is typing.",
      "Judge feedback is no longer shared between partners.",
      "**By content** search no longer reads your whole library on click. Indexing is a button, can be stopped, and skips online-only files unless you fetch them.",
    ],
  },
  {
    version: "1.2.8",
    headline: "One judge feedback box, reconnect catch-up",
    items: [
      "Judge feedback is one box: judge, winner and notes. Old entries are kept.",
      "Added an overall winner for panels.",
      "Fixed reconnects missing partner edits. Rejoining syncs the full flow and merges your offline edits.",
    ],
  },
  {
    version: "1.2.7",
    headline: "Two partner flowing fixes",
    items: [
      "Fixed the cursor jumping into the row above when your partner added a row.",
      "Fixed \"AT:\" headers naming your own argument, or missing when your partner flowed the argument.",
    ],
  },
  {
    version: "1.2.6",
    headline: "Partner flowing survives dropped connections",
    items: [
      "Edits made while disconnected are sent when the connection returns.",
      "The partner button turns amber when a live session is disconnected. \"live\" means your partner is connected.",
      "Added **Rejoin** in the partner panel for the flow you were sharing. Hosting reuses the same code. Never rejoins automatically.",
    ],
  },
  {
    version: "1.2.5",
    headline: "Partner typing and Doc Search fixes",
    items: [
      "Fixed only the first letter of your partner's typing showing when your cursor was in that cell.",
      "Fixed Doc Search not opening when library folders overlapped.",
    ],
  },
  {
    version: "1.2.4",
    headline: "2NR partner lanes",
    items: [
      "Flowing aff now splits the **1NC**, **Neg Block** and **2NR**.",
      "The 1AC and the round's last speech don't split.",
    ],
  },
  {
    version: "1.2.3",
    headline: "Lanes for every opponent speech",
    items: [
      "Flowing neg splits the **2AC** and **1AR**. Flowing aff splits the **1NC** and **Neg Block**.",
      "**⇤** on a lane header collapses that lane, **⇥** brings it back. Removed the Hide partner button.",
      "Speech doc imports fill your lane. Matching a doc to its column by filename works on split speeches.",
      "Fixed quick cards losing formatting when added to the flow.",
      "Fixed the what's-new panel reappearing every launch.",
    ],
  },
  {
    version: "1.2.1",
    headline: "Block answers down the flow, auto-updates",
    items: [
      "Added automatic updates.",
      "Expanded blocks get a tile per part in every later speech, lined up with the part it answers. Collapsing the block hides the chain.",
      "Ctrl+Enter inside a block adds a row below (Ctrl+Shift+Enter for above).",
      "Block parts are styled like flow cells.",
      "Fixed quick cards dropping the second heading in multi-block selections.",
      "Fixed dragging quick cards onto the flow.",
      "Toolbar buttons show labels: Speech doc, Quick cards, Timer, Arguments, Partner flow, Manual, Settings, Keys.",
      "Fixed toolbar Analytic / Card marking the whole cell instead of the block tile.",
      "Fixed Hide partner hiding your own lane in \"a flow each\" sessions.",
      "Fixed both partners seeing the same column as \"You\".",
      "Fixed Leave dropping you onto your partner's flow.",
      "The manual now covers partner flowing, lanes, prep clocks, the argument bank, answer links, tournaments and the toolbar.",
    ],
  },
  {
    version: "1.2.0",
    headline: "Partner flowing, prep clocks, CardMirror send",
    items: [
      "Added live partner flowing with a 6-character code: share one flow or keep one each. You always save to your own file.",
      "Added partner lanes: the opponent's second speech splits into a column each.",
      "Added **Answer this argument** (Ctrl+Shift+G). Jumps to your reply in the next opposing speech and links it for the \"AT:\" header.",
      "Added prep clocks for both teams in the toolbar. 8 minutes by default (Settings). Starting one stops the other. Click the time to edit it.",
      "Cards send straight to CardMirror with no plugin. Needs CardMirror 1.5.0 or newer.",
      "One toolbar in full or condensed width. It resizes to fit.",
      "Rename speeches per format in Settings, or double-click a column header.",
      "Fixed body text clumping in the speech doc and `---` turning into a dash.",
      "`.nimbus` files work again alongside Excel.",
    ],
  },
];

/** Numeric semver compare; missing parts count as 0. */
function cmp(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number(n) || 0);
  const pb = b.split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Everything released since `lastSeen`, newest first.
 *
 * An empty `lastSeen` is a machine that has never run Nimbus, so it gets only
 * the current version's notes - someone installing for the first time does not
 * want a changelog stretching back through releases they never ran.
 */
export function notesSince(lastSeen: string): ReleaseNote[] {
  if (!lastSeen) {
    const current = RELEASE_NOTES.find((n) => cmp(n.version, APP_VERSION) === 0);
    return current ? [current] : [];
  }
  return RELEASE_NOTES.filter(
    (n) => cmp(n.version, lastSeen) > 0 && cmp(n.version, APP_VERSION) <= 0,
  ).sort((a, b) => cmp(b.version, a.version));
}

/** Whether this launch should show the panel at all. */
export function hasUnseenNotes(lastSeen: string): boolean {
  return cmp(APP_VERSION, lastSeen || "0.0.0") > 0 && notesSince(lastSeen).length > 0;
}
