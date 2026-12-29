<script lang="ts">
  // The in-app manual: a scrollable reference covering every feature. Opened
  // from the top bar (📖). Pure content - no app state.
  import { settings } from "../model/settings.svelte";
  import { combosLabel } from "../model/keymap";

  import { onMount } from "svelte";

  /** `start`: a section id to open at ("smart", "partner"…) - "How do I…?"
   *  links straight to the part of the manual it summarizes. */
  let { onclose, start }: { onclose: () => void; start?: string } = $props();
  const mac = settings.isMac;
  const km = $derived(settings.keymap);
  const mod = mac ? "⌘" : "Ctrl+";

  const SECTIONS = [
    { id: "start", label: "Getting started" },
    { id: "grid", label: "The flow grid" },
    { id: "sheets", label: "Sheets & positions" },
    { id: "marks", label: "Marks & colors" },
    { id: "spread", label: "Spread view" },
    { id: "cells", label: "Multi-item cells" },
    { id: "partner", label: "Flowing with a partner" },
    { id: "prep", label: "Prep clocks & timer" },
    { id: "bank", label: "The argument bank" },
    { id: "answer", label: "Linking an answer" },
    { id: "search", label: "Doc search (library)" },
    { id: "smart", label: "Smart blocks" },
    { id: "doc", label: "The speech doc" },
    { id: "quick", label: "Quick cards" },
    { id: "docstyle", label: "Doc style & headings" },
    { id: "senddoc", label: "Sending to the doc" },
    { id: "fonts", label: "Fonts & zoom" },
    { id: "keys", label: "Keyboard shortcuts" },
    { id: "macros", label: "Macros & snippets" },
    { id: "import", label: "Importing .docx" },
    { id: "files", label: "Saving & files" },
    { id: "tournaments", label: "Tournaments & dashboard" },
    { id: "toolbar", label: "Toolbar & top bar" },
    { id: "settings", label: "Settings" },
  ];

  let active = $state("start");
  let bodyEl = $state<HTMLElement>();

  function go(id: string) {
    active = id;
    bodyEl?.querySelector(`#sec-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  onMount(() => {
    if (start && SECTIONS.some((s) => s.id === start)) {
      active = start;
      bodyEl?.querySelector(`#sec-${start}`)?.scrollIntoView({ block: "start" });
    }
  });
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && onclose()} />
<div class="backdrop" role="presentation" onclick={onclose}>
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="panel" role="dialog" aria-modal="true" tabindex="-1" aria-label="Nimbus manual" onclick={(e) => e.stopPropagation()}>
    <div class="head">
      <img class="logo" src="/logo.png" alt="" />
      <div>
        <h1>Nimbus Manual</h1>
        <p class="sub">Everything the app can do - flow, doc, and settings.</p>
      </div>
      <button class="close" onclick={onclose} aria-label="Close">×</button>
    </div>

    <div class="cols">
      <nav class="toc">
        {#each SECTIONS as s (s.id)}
          <button class:active={active === s.id} onclick={() => go(s.id)}>{s.label}</button>
        {/each}
      </nav>

      <div class="body" bind:this={bodyEl}>
        <section id="sec-start">
          <h2>Getting started</h2>
          <p>
            Nimbus is a flowing tool for competitive debate (Policy / LD / PF). It
            combines paper's strengths - seeing many flows at once and interacting
            with arguments spatially - with a laptop's: typing speed, copy/paste,
            search, and full <b>.docx</b> speech-doc integration.
          </p>
          <p>
            The whole app is <b>local-first and offline</b>: nothing depends on
            tournament wifi, and everything you do is saved to your machine.
          </p>
          <ul>
            <li>A <b>round</b> is one debate. Open or create one from the dashboard.</li>
            <li>Inside a round, columns are <b>speeches</b> and rows are <b>arguments</b>.</li>
            <li>Each position (case, off-case, DA…) is a <b>sheet</b> - a tab at the bottom.</li>
          </ul>
        </section>

        <section id="sec-grid">
          <h2>The flow grid</h2>
          <p>
            The grid already exists like paper or Excel - every cell is directly
            editable, no "create a cell" step. Just click and type.
          </p>
          <ul>
            <li><b>Enter</b> / <b>↓</b> - next row. <b>Tab</b> - next speech. Arrows move the cursor.</li>
            <li><kbd>{combosLabel(km.insertRowBelow, mac)}</kbd> adds a row and <kbd>{combosLabel(km.deleteRow, mac)}</kbd> deletes one, or use the toolbar.</li>
            <li><b>Row 0 of a sheet</b> is the page-name cell (it says "Page name" while empty) - typing in it renames the sheet everywhere.</li>
            <li>Paste from anywhere - it's standardized to <b>plain text</b> and takes the column's color. Multi-cell (tabs/newlines) spreads across cells like Excel.</li>
            <li><b>Undo / redo</b>: <kbd>{mod}Z</kbd> / <kbd>{mac ? "⌘⇧Z" : "Ctrl+Shift+Z"}</kbd> - 300 steps deep.</li>
          </ul>
        </section>

        <section id="sec-sheets">
          <h2>Sheets & positions</h2>
          <p>Sheets are the tabs at the bottom (Excel-style).</p>
          <ul>
            <li><b>New sheet</b>: <kbd>{combosLabel(km.newSheet, mac)}</kbd>, or the <b>+</b> tab.</li>
            <li><b>Switch</b>: <kbd>{combosLabel(km.prevSheet, mac)}</kbd> / <kbd>{combosLabel(km.nextSheet, mac)}</kbd>, or <kbd>{mod}1</kbd>–<kbd>{mod}9</kbd> to jump.</li>
            <li><b>Reorder</b>: drag a tab, or <kbd>{combosLabel(km.moveSheetLeft, mac)}</kbd> / <kbd>{combosLabel(km.moveSheetRight, mac)}</kbd>.</li>
            <li><b>Rename / delete</b>: right-click a tab, or edit its page-name cell (the top row).</li>
            <li>Off-case pages start at the 1NC column; overviews at the block - no wasted columns, like a Verbatim template.</li>
          </ul>
          <h3>Cross-ex</h3>
          <p>
            The <b>+</b> tab offers <b>Cross-ex (Q&amp;A)</b>: questions on the left, answers on the right,
            <kbd>Enter</kbd> to move from question to answer to the next question.
          </p>
          <ul>
            <li>The bar at the top says whose cross-ex it is: <b>Cross-ex of 1AC · 1NC · 2AC · 2NC</b> (LD: AC · NC). The headers then say who asks and who answers. In <b>PF</b> it's the three crossfires - <b>Case CF · Reb CF · Grand CF</b> - where both teams ask.</li>
            <li>A new cross-ex page takes the speech you pick. On a page that already has one, clicking another speech jumps to that speech's cross-ex page, making it the first time - so each cross-ex keeps its own questions.</li>
            <li>Each one is its own tab (<b>1AC CX</b>, <b>2AC CX</b>…), and it shares with your partner like any other sheet.</li>
          </ul>
        </section>

        <section id="sec-marks">
          <h2>Marks & colors</h2>
          <p>
            Ink follows the <b>speech side</b>, not the page: aff columns are blue,
            neg red - on every sheet, like flowing with two pens. From the ribbon
            (Debate group) or keys you can mark cells:
          </p>
          <ul>
            <li><b>Dropped</b> (<kbd>{combosLabel(km.markDropped, mac)}</kbd>) - a conceded argument.</li>
            <li><b>Star</b> (<kbd>{combosLabel(km.markStarred, mac)}</kbd>) - must-answer. Stars on your other pages show in a gold strip by the tabs; click one to jump to it, × to unstar.</li>
            <li><b>Impact !</b> (<kbd>{combosLabel(km.markImpact, mac)}</kbd>) - an impact the other team keeps extending, so you don't drop it. Shows an orange ! on the cell and rides in the same strip as stars.</li>
            <li><b>Analytic</b> (<kbd>{combosLabel(km.markAnalytic, mac)}</kbd>) - green ink, your own analysis.</li>
            <li><b>Card</b> (<kbd>{combosLabel(km.markCard, mac)}</kbd>) - evidence, purple ink.</li>
            <li><b>Extend</b> (<kbd>{combosLabel(km.extendArg, mac)}</kbd>) - draws an arrow carrying the argument to the next same-side speech.</li>
            <li>Set a custom color with the ribbon <b>A</b> swatch, or <b>Auto color</b> to return to side ink. All defaults are configurable in Settings.</li>
            <li><b>Underline</b> with <kbd>{combosLabel(km.underline, mac)}</kbd>, like Word: select text to underline it, or press it with nothing selected to underline what you type next (press again to stop).</li>
          </ul>
          <p>
            <b>Argument lookup</b> (<kbd>{combosLabel(km.authorLookup, mac)}</kbd>): autocomplete
            from arguments banked out of imported docs.
          </p>
        </section>

        <section id="sec-spread">
          <h2>Spread view</h2>
          <p>
            See several sheets at once - the paper-on-your-desk view. Toggle with
            <kbd>{combosLabel(km.toggleSpread, mac)}</kbd> or the <b>Stack / Split</b> buttons.
          </p>
          <ul>
            <li><b>Stack</b> = vertical, columns aligned across flows. <b>Split</b> = side-by-side.</li>
            <li>Use the picker bar to toggle sheets on/off the desk, or <kbd>{mod}1</kbd>–<kbd>9</kbd>.</li>
            <li>Drag to reorder panels; drag the dividers to resize. Each panel scrolls on its own.</li>
          </ul>
        </section>

        <section id="sec-cells">
          <h2>Multi-item cells</h2>
          <p>
            A single flow cell can hold several sub-entries - a block's cards plus
            your own responses. Insert a block from Doc Search and it expands into
            an <b>expandable cell</b>: a header, then each card.
          </p>
          <ul>
            <li>Click <b>▸ N items</b> to expand/collapse. It stays put across saves.</li>
            <li><b>+ response</b> adds your own answer (an analytic); press <b>Enter</b> in a response to add another below.</li>
            <li>Hover between items for a <b>+</b> to insert a response anywhere in the list.</li>
            <li><b>×</b> removes a card or response; <b>clear</b> (on the header) drops the whole block.</li>
            <li>Click anywhere in the cell to start editing its header.</li>
          </ul>

          <h3>Answering a block part by part</h3>
          <p>
            Expand a block and <b>every speech after it</b> gets its own tile for
            each part, lined up exactly with the part it answers. So you answer
            the 1NC's third card in the 2AC, they answer that in the block, you
            answer that in the 1AR - the argument keeps its own row all the way
            to the last speech.
          </p>
          <ul>
            <li>Each tile is a real flow cell: mark it a <b>card</b> or an <b>analytic</b>, colour it, bold it, star it - the ribbon buttons and the keyboard shortcuts both work while your cursor is in one.</li>
            <li><b>Enter</b> drops to the next part's tile, so you can flow straight down a block.</li>
            <li><kbd>{combosLabel(km.insertRowBelow, mac)}</kbd> / <kbd>{combosLabel(km.insertRowAbove, mac)}</kbd> insert a blank row <b>into the block</b>, below or above the argument you're on, and put the cursor in it - the same keys that make a row anywhere else on the flow. Rows you add are answerable down the flow like any other.</li>
            <li>Each partner lane keeps its <b>own</b> answers, so you and your partner aren't typing in the same box.</li>
            <li><b>Collapse the block and the whole chain folds away</b> with it - the header keeps a <b>· N resp</b> badge and a read-only summary. Expand it again and everything is where you left it.</li>
          </ul>
        </section>

        <section id="sec-partner">
          <h2>Flowing with a partner</h2>
          <p>
            <b>Partner flow</b> in the top bar pairs two copies of Nimbus over
            the internet so you and your partner see each other type. One of you
            starts and reads out the <b>6-character code</b>; the other types it
            in; the first approves, with the joiner's email shown.
          </p>
          <ul>
            <li><b>One flow, together</b> - you both work on the same flow.</li>
            <li><b>A flow each</b> - you keep your own flow and open your partner's beside it. Both are live and <b>both are editable</b>, so you can drop a block onto their page while they're speaking. The <b>Mine / Theirs</b> switcher in the top bar says whose page you're typing on, and their flow renders in a different colour so you can't mistake it.</li>
            <li>A small outline and a <b>Partner</b> pill show where their cursor is.</li>
            <li><b>Their cells are read-only while you're connected</b>, so a stray keystroke can't replace something they just wrote. Empty cells in their lane are still yours to fill, and you can always select and copy theirs.</li>
            <li>Opening a different flow mid-session is safe - anything your partner writes while you're away is fetched as soon as you come back to it.</li>
            <li><b>You always save to your own file.</b> Your partner's flow is never written to your disk under your file's name - that rule is not adjustable.</li>
            <li>Nothing about a flow is stored on a server; the connection is only a relay. Close the panel and flowing carries on.</li>
          </ul>

          <h3>Sharing a speech doc</h3>
          <p>
            While you're connected, <b>Share</b> in the speech doc's tab row sends the doc you're in to
            your partner. They get a note with <b>Open it</b> / <b>Not now</b>. Once they open it, you're
            both in the same doc, like a Google Doc: every edit shows up on both screens right away, and a
            purple line with their name shows where they are.
          </p>
          <ul>
            <li>You can both type at once, even in the same card. Undo only takes back your own edits.</li>
            <li>If the connection drops, keep working. Your edits go through when it's back.</li>
            <li>In the rare case you both change the same spot while apart and your edit can't be kept, your version is saved under <b>Closed</b> in the doc tabs.</li>
            <li><b>Stop</b> ends the sharing for both of you, and you each keep your copy. Closing the doc does the same.</li>
            <li>The doc goes straight from one Nimbus to the other and is never stored on a server. Your partner needs Nimbus 1.8.6 or newer.</li>
          </ul>

          <h3>Partner lanes</h3>
          <p>
            Pick <b>I'm Aff</b> or <b>I'm Neg</b> when you make a flow and every
            opponent speech you have to flow while your partner preps splits into
            two columns - one for you, one for them - so you are never typing
            over each other.
          </p>
          <ul>
            <li>
              Flowing <b>neg</b> you get two <b>2AC</b> columns and two
              <b>1AR</b> columns. Flowing <b>aff</b>, two <b>1NC</b>, two
              <b>Neg Block</b> and two <b>2NR</b> columns.
            </li>
            <li>
              Two speeches never split: a <b>1AC</b>, because it is read off a
              prepared document, and whichever speech <em>closes the round</em>,
              because there is nothing left to prep behind it. That is why the
              2NR gets lanes and the 2AR does not - flowing aff you are taking
              the 2NR down while your partner writes the 2AR.
            </li>
            <li>Both lanes answer the <b>same</b> speech, not each other.</li>
            <li>
              In a live session each of you sees <b>your own</b> lane headed
              <b>You</b> and the other headed <b>Partner</b> - so the same column
              is labelled differently on each computer, on purpose.
            </li>
            <li>
              <b>⇤</b> on any lane header collapses <em>that</em> lane - your own
              as readily as your partner's - and <b>⇥</b> on the one still
              showing brings it back. Collapsing is purely visual: it never
              changes what your speech doc says. A group always keeps one lane on
              screen, so there is always a header to click.
            </li>
            <li>
              <b>Importing a speech doc</b> fills <em>your</em> lane, not your
              partner's - so you can both import the same 1NC without landing on
              top of each other.
            </li>
            <li>The side is chosen when the flow is created and can't be switched later.</li>
            <li>
              <b>If the connection drops</b>, the partner button turns amber and
              says <b>reconnecting</b> - keep flowing, and everything you write
              is sent as soon as it comes back. It only says <b>live</b> when
              your partner is actually there.
            </li>
            <li>
              <b>Grey "minimized" or "away"</b> means your partner's Nimbus is
              minimized or quiet - giving a speech in CardMirror, say. You're
              still connected and nothing is lost: everything you flow reaches
              them, and their edits arrive when they're back. It turns red only
              if their Nimbus actually disconnects.
            </li>
            <li>
              <b>Rejoining.</b> Reopen a flow you were sharing and the partner
              panel offers the room back. Hosting resumes the same code, so your
              partner reconnects on their own; joining needs their approval
              again. It never reconnects by itself - joining replaces your flow
              with their copy, so that stays your call.
            </li>
          </ul>
        </section>

        <section id="sec-prep">
          <h2>Prep clocks &amp; the timer</h2>
          <ul>
            <li>Both teams' prep sits in the <b>ribbon</b>, on the right. Press ▶ to run one - starting one stops the other, and it stops itself at 0:00.</li>
            <li>Click the time to correct it by hand when nobody stopped the clock; right-click to reset it.</li>
            <li>Prep length is in Settings → Appearance → Prep clocks, per event: 8 minutes for policy, 4 for LD, 3 for PF by default.</li>
            <li><b>⏱ Timer</b> in the top bar (<kbd>{combosLabel(km.toggleTimer, mac)}</kbd>) is the separate speech stopwatch, with countdown presets - the open round's event's speech times (LD: AC, NC, 1AR, NR; PF: case, crossfire, rebuttal, summary, final focus). Edit each event's five in Settings → Appearance → Timer presets.</li>
          </ul>
          <h3>Popping the timer out</h3>
          <ul>
            <li>The pop-out button on the timer (next to ✕) moves it into its own small window that <b>stays on top of other apps</b> - over a maximized CardMirror, even while you click into it. It keeps counting as it moves; the ↓ button docks it back.</li>
            <li><b>XS · S · M · L</b> set its size (XS is just the time and a ▶ button), the square button puts it in a corner or at the top/bottom of the screen, and you can drag it by its top strip or the numbers and resize it from the corner. It opens where you left it.</li>
            <li><b>Shortcuts from any app</b>: <kbd>Ctrl+Alt+Space</kbd> starts/pauses and <kbd>Ctrl+Alt+R</kbd> resets - in Nimbus, and from CardMirror while the timer is popped out. Change them in Settings → Appearance → Timer alarm.</li>
            <li>At 0:00 the alarm <b>keeps ringing until you stop it</b>: press start/pause, reset, or click the flashing time. Pick the sound and volume, or import your own, in <b>Settings → Appearance → Timer alarm</b>.</li>
          </ul>
        </section>

        <section id="sec-bank">
          <h2>The argument bank</h2>
          <p>
            <kbd>{combosLabel(km.authorLookup, mac)}</kbd> in a cell opens the
            bank: start typing an author or a tag and it completes the argument
            for you, with the author in bold, so a card you've read before takes
            a couple of keystrokes.
          </p>
          <ul>
            <li><b>Enter</b> takes the author; <b>Tab</b> takes the author and the tag.</li>
            <li>The bank fills up from the docs you import, and holds analytics as well as carded arguments.</li>
            <li><b>Arguments</b> in the top bar edits what it offers.</li>
          </ul>
        </section>

        <section id="sec-answer">
          <h2>Linking an answer to an argument</h2>
          <p>
            <kbd>{combosLabel(km.replyToArg, mac)}</kbd> (or <b>↩ Answer</b> in
            the ribbon) jumps to your reply in the next opposing speech and
            records what it answers, so sending it to the speech doc writes
            <b>“AT: the argument you actually meant”</b> instead of guessing at
            whatever sits to the left.
          </p>
          <ul>
            <li>The cell shows a small <b>↩</b> tag naming the argument it answers.</li>
            <li>It's stored as the speech, not the column, so it survives renaming and reordering.</li>
            <li>Use it to answer your <b>partner's</b> lane deliberately - that's the case the left-to-right guess can't get right on its own.</li>
            <li>The header ends with the speech you're answering in (<b>AT: Jiang '25---1AR</b>). For the <b>neg block</b>, choose <b>---2NC</b>, <b>---1NR</b> or nothing in <b>Settings → Flow &amp; Formats → Answer headers</b>.</li>
          </ul>
        </section>

        <section id="sec-search">
          <h2>Doc search (your library)</h2>
          <p>
            <kbd>{combosLabel(km.openDocSearch, mac)}</kbd> opens Doc Search - search your
            prep files and insert cards straight into the flow.
          </p>
          <ul>
            <li>Add folders in <b>Settings → Library</b>. Nimbus lists the .docx and .cmir (CardMirror) files inside.</li>
            <li>Search <b>By name</b> (filename/heading) or <b>By content</b> (inside the cards).</li>
            <li>
              <b>By content needs the documents read once.</b> Choosing it doesn't start
              anything - press <b>Index</b> in the bar to scan, and <b>Stop</b> whenever you
              like; whatever has been read is kept and searchable, and pressing Index again
              picks up where it left off. Searching always works on whatever is already indexed.
            </li>
            <li>
              <b>Prep stored online isn't downloaded.</b> With Dropbox or OneDrive keeping
              files in the cloud rather than on your computer, reading one to search inside it
              would download it. Those are skipped and shown as a count
              (<b>⇣ n not downloaded</b>) - click it if you do want them fetched.
            </li>
            <li>Dive into a file to browse its Pocket / Hat / Block / Tag structure, then insert.</li>
            <li>Inserting fills the flow cell only - it never auto-adds to your speech doc.</li>
          </ul>
        </section>

        <section id="sec-smart">
          <h2>Smart blocks</h2>
          <p>
            Load the files for a round, and Nimbus offers the block that answers what the
            other team just said. Open it with the <b>✦ Smart blocks</b> button in the
            bottom-right corner of the flow.
          </p>
          <ul>
            <li>
              <b>Kit</b> - the files for this round. Add them with <b>Add files…</b> or drop
              .docx or .cmir files onto the panel. Pick the exact files you want (the newest midterms
              file, not every copy) - suggestions only ever come from these.
            </li>
            <li>
              <b>Library</b> - pin 📌 a file to keep it in <b>every</b> round's kit: T, theory,
              framework, your case neg. Unpin it to keep it in the current round only.
              Kit files follow the real file: edit it, click back into Nimbus, and the new version
              is used. A file kept as a saved copy (marked <i>copy</i>) is linked back to the real
              file once your Doc Search library has it.
            </li>
            <li>
              <b>Each sheet uses its own file.</b> Nimbus links a sheet to the file named for
              it ("India CP" → your India CP file), so two counterplans' <i>AT: Perm</i> blocks
              never mix. In a file holding many positions (a 2AC file with a section per CP),
              a sheet uses only its own section. Change any link under <b>Which file each sheet uses</b>.
            </li>
            <li>
              <b>Files follow your side.</b> Files named <i>2AC</i>, <i>1AR</i> or <i>AFF</i> are
              the aff's; <i>Case Neg</i> and <i>NEG</i> files are the neg's. The other side's
              files are marked <i>not used</i> and never suggested.
            </li>
            <li>
              <b>Advantage pages.</b> When you're neg, your case negs answer every advantage page.
              When you're aff, your 2AC and 1AR files do - only the sections you pick: under each
              file in <b>Kit</b>, click <b>Adv pages use</b> and tick pockets or hats (e.g. Case + Turns).
              Set a sheet to <b>No file</b> to turn it off there.
            </li>
            <li>
              <b>Answering 2AC / 1AR</b> (aff): 2AC files only answer into your 2AC, 1AR files
              only into your 1AR. It moves to the 1AR by itself once the neg block is flowed;
              click either to pin it.
            </li>
            <li>
              <b>2AC off-case</b> (aff, on the 2AC): ticked, each off-case page named for its
              position ("Midterms DA") lists every block under that position in your 2AC file,
              in order - click down the list and they stack in your 2AC. A block that answers a
              flowed argument is marked with it and goes in that row. Unticked, only advantage
              pages get suggestions. The page's position is found by name, preferring the
              heading that matches more of it - an <i>Economy DA</i> page takes
              <i>DA---Economy</i>, not your case's <i>Economy</i> hat.
            </li>
            <li>
              <b>Your 2AC</b> (with 2AC off-case ticked): a box at the top lists every off-case
              page and how much of your 2AC is on it. <b>Send all to doc</b> sends every page's
              2AC to your speech doc in one go, each under its page name, in the box's order -
              <b>T first</b>, then your tabs; drag a page by its <b>⋮⋮</b> to move it. <b>Send</b>
              does one page.
            </li>
            <li>
              <b>LD and PF:</b> "2AC" and "1AR" here mean your first and second answering speeches,
              so in LD they're the <b>1AR</b> and <b>2AR</b> (a <i>1ARs</i> file feeds the 1AR), in PF your
              <b>Rebuttal</b> and <b>Summary</b> (name PF files <i>Pro …</i> / <i>Con …</i>). The tray shows
              the real names.
            </li>
            <li>
              <b>Suggestions</b> appear when an argument the other team made - in either
              partner's lane - matches a block, and your answer cell is still empty. Each block
              is offered once per page, under the argument it answers best, and disappears from
              the page once it's there. <b>Insert</b> puts the whole block in your next speech on
              that row, linked as the answer to that argument. Or <b>drag</b> it onto any cell -
              a suggestion or a 2AC-list block, with its tables kept. <b>×</b> dismisses one. Answering
              the cell yourself (or your partner answering it) clears it.
            </li>
            <li>
              <b>Overviews</b> lists the overview blocks for the sheet you're on: the first block
              under each <b>Main</b> heading (Uniqueness, Link, Internal, Impact). When you're aff,
              it also lists each advantage's impact overview - the first block of each advantage
              in a 2AC file's CASE section.
            </li>
            <li>
              <b>File</b> shows the sheet's file the way Doc Search does inside a file - search,
              POC / HAT / BLK / CARD levels, fold and unfold.
            </li>
            <li>
              In Overviews and File, <b>click</b> a block to put it in the selected cell, or
              <b>drag</b> it onto any cell. Doc Search (<kbd>{combosLabel(km.openDocSearch, mac)}</kbd>)
              still works exactly as before. Clicked and dragged inserts - from here or from Doc
              Search - keep the card exactly, charts and tables included, when you send it to the
              speech doc.
            </li>
            <li>
              Suggestions match your <b>block headings</b>, so they work best when headings name
              what they answer ("AT: Say No", "Perm: Do Both"). It's a beta - it matches words,
              it doesn't read cards.
            </li>
          </ul>
        </section>

        <section id="sec-doc">
          <h2>The speech doc</h2>
          <p>
            The speech doc <b>is</b> CardMirror: it uses CardMirror's real schema,
            importer, and exporter, so cards render and round-trip identically
            (highlight = spoken, underline = the cut, emphasis = boxed power word,
            small = unread). Open it with <kbd>{combosLabel(km.toggleDoc, mac)}</kbd> or the Speech doc button.
          </p>
          <p class="foot">
            CardMirror is by Anthony Trufanov - Required Notice: Copyright &copy; 2026
            Anthony Trufanov, used under PolyForm Noncommercial 1.0.0. See
            <b>Credits &amp; license</b> at the end of this manual.
          </p>
          <ul>
            <li><b>Structure</b> pills: Pocket <kbd>{mod}1</kbd>, Hat <kbd>{mod}2</kbd>, Block <kbd>{mod}3</kbd>, Tag <kbd>{mod}4</kbd>, Analytic <kbd>{mod}5</kbd>, Undertag <kbd>{mod}6</kbd>, Body <kbd>{mod}0</kbd>.</li>
            <li><b>Read markings</b>: Cite <kbd>{mod}9</kbd>, Emphasis <kbd>{mod}↓</kbd>, Underline <kbd>{mod}↑</kbd>, Clear <kbd>{mod}←</kbd>. Plus B / I / strikethrough and highlight colors.</li>
            <li><b>Find in doc</b> (<kbd>{mod}F</kbd>): highlights every match; Enter / Shift-Enter cycle.</li>
            <li><b>Verbatim keys</b>: Pocket <kbd>F4</kbd>, Hat <kbd>F5</kbd>, Block <kbd>F6</kbd>, Tag <kbd>F7</kbd>, Cite <kbd>F8</kbd>, Underline <kbd>F9</kbd>, Emphasis <kbd>F10</kbd>, Highlight <kbd>F11</kbd>, Clear <kbd>F12</kbd>. With nothing selected, Cite, Underline, Emphasis and Clear act on the word you're in.</li>
            <li><b>Shrink</b> a card's unread text with <kbd>{combosLabel(km.docShrink, mac)}</kbd> (press again for smaller), and bring it back with <kbd>{combosLabel(km.docRegrow, mac)}</kbd>.</li>
            <li><b>Get around</b>: <kbd>{combosLabel(km.docPrevHeading, mac)}</kbd> / <kbd>{combosLabel(km.docNextHeading, mac)}</kbd> jump between headings, <kbd>{combosLabel(km.docMoveUp, mac)}</kbd> / <kbd>{combosLabel(km.docMoveDown, mac)}</kbd> move a card or a whole block.</li>
            <li><b>Read mode</b> (<kbd>{combosLabel(km.docReadMode, mac)}</kbd>): shows only the read-aloud text and locks the doc, so a stray key can't change a card. <kbd>Space</kbd> marks where you stopped with the time; press it again there to take the mark out. The line at the bottom shows the read time for the whole doc and for the card you're on.</li>
            <li><b>Standardize highlighting</b> (the ▾ beside the highlight color): rewrite every highlight to one color - optionally keeping one color as an exception.</li>
            <li><b>Backspace</b> on an empty heading/tag removes it. Empty headings don't clutter the outline.</li>
            <li><b>Outline</b> (☰) jumps to any heading; collapse to Pocket / Hat / Block. In a narrow doc it opens over the page. Buttons that don't fit are in the <b>⋯</b> menu.</li>
            <li><b>Maximize</b> to fill the window, or <b>Pop out</b> into its own window. Drag the divider to resize; it can go narrow.</li>
            <li><b>Multiple docs</b>: the tab bar above the doc holds several independent docs - <b>+</b> makes a new one, <b>Open</b> imports a <b>.docx</b> into its own doc, double-click a tab to rename, <b>×</b> to close. A closed doc can be brought back from <b>Closed</b> beside the tabs. Each keeps its own content, saved automatically.</li>
            <li><b>Pop out</b> (⇱ on a tab) opens a doc in its own window - you can have several out at once. The <b>main</b> doc (the flow-linked one) is always the docked tab; click a tab to make it the main.</li>
            <li><b>The speech doc</b> (<b>★</b>): click the star on any doc's tab to mark it as your speech doc - the one you're building. The star turns gold. Setting it makes that doc the docked/main doc so sends always land in it.</li>
            <li><b>Send to speech</b> (<kbd>`</kbd> / <kbd>~</kbd>, fixed): from any other doc (typically a source doc popped out into its own window), press this to send the current card/selection to your <b>★ speech doc</b> at its cursor - like Verbatim/CardMirror. If the speech doc isn't open, the card is appended to it.</li>
            <li><b>Where sends land</b> - no toggle, the app follows what you select: a <b>highlight, one cell, or a range of cells</b> drops <b>at your cursor</b>; the <b>↕ Send Entire Row</b> button sends the whole speech in <b>flow order</b> (mirrors the flow, de-dupes).</li>
            <li>All doc shortcuts are rebindable in <b>Settings → Keyboard → Speech doc</b>.</li>
          </ul>
        </section>

        <section id="sec-quick">
          <h2>Quick cards</h2>
          <p>
            A reusable library of rich-text snippets - your go-to blocks, tags, or
            analytics you drop in again and again. Open the palette with
            <kbd>{combosLabel(km.docQuickCards, mac)}</kbd> or the <b>★ Quick</b> button.
          </p>
          <ul>
            <li><b>Save</b>: select text in the doc, open Quick Cards, click <b>＋ Save selection</b>, give it a name and optional tags.</li>
            <li><b>Insert</b>: open the palette, search by name / tag / text, and click a card (or Enter for the top match) to drop it at the cursor.</li>
            <li><b>Copy</b> puts a card on the clipboard with its formatting, to paste anywhere.</li>
            <li><b>Delete</b> with the <b>×</b> on any card.</li>
            <li><b>On the flow</b>: the <b>★</b> button in the top bar opens the same library - <b>drag a card onto the grid</b>, or click it to drop into the current cell (as plain text).</li>
            <li>The library persists across sessions and is saved with your setup.</li>
          </ul>
        </section>

        <section id="sec-docstyle">
          <h2>Doc style & headings</h2>
          <p>
            <b>Settings → Appearance → Speech Doc Style & Headings</b> lets you match
            how your CardMirror renders evidence, with a live preview:
          </p>
          <ul>
            <li><b>Heading sizes</b> (pt): Pocket / Hat / Block / Tag / Cite.</li>
            <li><b>Colors</b>: analytic and undertag ink.</li>
            <li><b>Marks</b>: emphasis boxed / bold / italic (+ box thickness), pocket box (+ thickness), underline bold, undertag italic / bold.</li>
            <li><b>Reset to Verbatim defaults</b> any time.</li>
          </ul>
          <p>To resize just some text, select it and use the ribbon's font-size <b>− / +</b> while the doc is focused.</p>
        </section>

        <section id="sec-senddoc">
          <h2>Sending to the doc</h2>
          <p>Cards reach the doc only when you ask - flowing an opponent's cards never touches your speech.</p>
          <ul>
            <li><b>⌖ Send Cell(s)</b> sends the selected cell - or a whole range of cells - at the cursor. <b>↕ Send Entire Row</b> sends the whole speech in flow order.</li>
            <li>Either way, content lands in <b>flow order</b> (top to bottom) - not just appended at the bottom - and re-sending updates rather than duplicating.</li>
            <li>A plain typed cell sends as an <b>analytic</b>; a card sends as a card; a multi-item cell sends its header, cards, and responses in order.</li>
            <li>The ribbon's <b>B / I / A color / font-size</b> act on the doc whenever the doc is the surface you last clicked into.</li>
          </ul>
          <h3>Answer numbers (experimental)</h3>
          <p>
            Turn on <b>Answer numbers</b> in <b>Settings → Experimental</b> and your answers
            carry the number of the argument they answer: your <b>2NC/1NR</b> by the 2AC's
            (<b>2AC1</b>, <b>2AC 2-3</b>), your <b>2AC</b> on advantage pages by the 1NC's (<b>1NC1</b>).
            Off-case 2ACs and later speeches (1AR, 2NR, 2AR) aren't numbered. In <b>LD</b> it's the
            <b>1AR</b> (by the NC, advantage pages) and the <b>NR</b> (by the 1AR); in <b>PF</b>, the rebuttals.
          </p>
          <ul>
            <li>Each new answer you put in the column takes the next number by itself - the badge on the cell shows it.</li>
            <li><b>Grouping:</b> click a badge and press <b>Group with…</b> the number before or after it (2AC 2 + 2AC 3 → <b>2AC 2-3</b>), or select several answers and press <kbd>{combosLabel(km.answerGroup, mac)}</kbd>. <b>Ungroup</b> splits it back.</li>
            <li><b>Skipped or missed an argument?</b> Click the badge and press <b>+</b> (or <b>−</b>): that answer and every one after it move a number. You can still type a number (<b>3</b>, <b>2-3</b>) in the box.</li>
            <li><b>Another card for the same answer:</b> press <kbd>{combosLabel(km.insertRowBelow, mac)}</kbd> under it - the new row keeps that answer's number.</li>
            <li><b>Went back up the flow?</b> An answer you put above others takes the number after the answer above it, and the ones below move up a number.</li>
            <li><b>An overview, or anything that answers no one argument:</b> click its badge and press <b>No number</b>. It keeps its own heading, goes at the top of the speech, and the answers after it move down a number.</li>
            <li>To set up the NEXT answer before you type it, use the column header's <b>‹ ›</b> and <b>+</b>, or <kbd>{combosLabel(km.answerNext, mac)}</kbd> / <kbd>{combosLabel(km.answerPrev, mac)}</kbd> and <kbd>{combosLabel(km.answerGroup, mac)}</kbd>.</li>
            <li>Sending the column (<kbd>{combosLabel(km.sendRowToDoc, mac)}</kbd>) puts your answers in <b>number order</b>, each under its number and a <b>[xxx]</b> line with what they said, then what's under your block - however you inserted them. These sends add to the end of the doc.</li>
            <li>Only your own answers are numbered - never the other team's columns, so it doesn't matter how you and your partner flowed them.</li>
          </ul>
          <h3>Sending to CardMirror or Falcon instead</h3>
          <p>
            <b>Send to</b> in the top bar chooses between Nimbus's own speech doc,
            <b>CardMirror Desktop</b> and <b>Falcon</b>. Cards go straight across - highlighting,
            cites, images and structure all survive, and it doesn't steal your
            focus mid-round.
          </p>
          <ul>
            <li>Needs <b>CardMirror 1.5.0 or newer</b> running. <b>There is no plugin to install</b> - earlier versions of Nimbus needed one and no longer do.</li>
            <li>The dropdown beside it picks which CardMirror document receives sends; leave it on <b>Auto</b> to use whichever one CardMirror has starred as the speech doc.</li>
            <li><b>Falcon</b> just needs to be open. The first time, Falcon asks whether to let Nimbus in - click <b>Allow</b> and that card lands; you can change it later in Falcon's Settings → General → Linked apps.</li>
            <li>If CardMirror or Falcon isn't running, the card goes to your <b>clipboard</b> instead so nothing is lost - paste it wherever you meant it to go.</li>
          </ul>
        </section>

        <section id="sec-fonts">
          <h2>Fonts & zoom</h2>
          <ul>
            <li><b>Default font</b> (Settings → Appearance) drives the flow and doc. <b>Lexend</b> and <b>Calibri</b> are bundled and work offline (Calibri via the metric-compatible Carlito, so cards lay out the same).</li>
            <li><b>Pinch to zoom</b> the flow or the doc on a trackpad. Or <kbd>{combosLabel(km.zoomIn, mac)}</kbd> / <kbd>{combosLabel(km.zoomOut, mac)}</kbd> / <kbd>{combosLabel(km.zoomReset, mac)}</kbd> for the flow.</li>
          </ul>
        </section>

        <section id="sec-keys">
          <h2>Keyboard shortcuts</h2>
          <p>
            The core motions - Enter, Tab, arrows - are fixed muscle memory.
            Everything else is rebindable in <b>Settings → Keyboard</b>, grouped
            into Rows, Flowing & marks, Send to speech doc, Answer numbers, Sheets, View & zoom, App, and Speech doc.
            Multiple bindings per action are allowed.
          </p>
        </section>

        <section id="sec-macros">
          <h2>Macros & snippets</h2>
          <ul>
            <li><b>Macros</b> are plain JavaScript (Settings → Editing) bound to a key - run as one undo step. The <code>flow</code> API can type, move, insert rows, and set marks for one-key argument blocks.</li>
            <li><b>Abbreviations</b> expand as you type (e.g. a short trigger → a long phrase).</li>
          </ul>
        </section>

        <section id="sec-import">
          <h2>Importing .docx</h2>
          <p>
            From a round's home page, import a Verbatim-convention <b>.docx</b>
            (Heading 1–4 = Pocket / Hat / Block / Tag). 1NC docs create sheets;
            answer docs (AT: / A2…) fuzzy-match existing sheets. Every doc's cards
            are also <b>banked</b> for argument lookup.
          </p>
        </section>

        <section id="sec-files">
          <h2>Saving & files</h2>
          <ul>
            <li>Everything autosaves to your machine (a heartbeat plus a flush on blur/close). Your work is never only in memory.</li>
            <li><kbd>{mod}S</kbd> saves the open flow to a <b>.nimbus</b> file; double-click a .nimbus file to open it.</li>
            <li><b>Excel (.xlsx)</b> works too - save as either, and convert between them from the dashboard. Both formats are first-class; neither is going away.</li>
            <li>Renaming a flow renames its file, and renaming the file's round retitles it - the name on the dashboard is the round's own title, not the filename.</li>
            <li>Export an HTML report or a round file from a round's home page. Settings (keybinds, macros, snippets, colors) back up and restore as a bundle.</li>
          </ul>
        </section>

        <section id="sec-tournaments">
          <h2>Tournaments &amp; the dashboard</h2>
          <p>
            <b>View flows</b> on the home screen (or <kbd>F</kbd>) opens your tournaments and recent flows; <b>Start flowing</b> at the top left (or <kbd>Esc</kbd>) goes back. Flows are grouped by tournament. <b>Link a folder</b>
            points a tournament at a folder on disk - a Dropbox folder is fine -
            and every flow inside it, <b>including ones in per-round subfolders</b>,
            shows up under it.
          </p>
          <ul>
            <li><b>+ New tournament</b>: type the name you want to see in Nimbus, press <b>Create</b>, then pick the folder its flows go in (or make one with <b>New folder</b> in the picker). The name is only a label - renaming it never touches the folder.</li>
            <li>If a tournament's folder has a <b>flows</b> folder inside, new flows save straight into it, and <b>Save As</b> opens in the folder a flow already lives in.</li>
            <li>Renamed or moved a folder? The tournament says <b>Folder not found</b> - click <b>Find it…</b> and pick it again. The folder button opens it in File Explorer / Finder.</li>
            <li><b>Unlink</b> only hides a tournament from Nimbus; nothing is deleted, and it stays hidden.</li>
            <li>A flow that exists in more than one place collapses to a single row with an <b>N copies</b> badge; hover it to see the other paths. Nothing is deleted or hidden without a trace.</li>
            <li>Tournaments start collapsed; one you make during a session stays open.</li>
            <li><b>Reorder them</b> by dragging the <b>⠿</b> handle at the left of a folder, or by focusing it and pressing <kbd>↑</kbd> / <kbd>↓</kbd>. The order is saved.</li>
            <li>Flows that aren't under any linked folder sit under <b>Not in a tournament</b>.</li>
            <li><b>Judges</b> (top right of the home screen): every judge you've had - from a round's <b>Judges</b> box and its <b>Judge decision</b> ballots - with how they voted and the notes you wrote. Search by name, or by something in your notes; click a round to open it.</li>
          </ul>
        </section>

        <section id="sec-toolbar">
          <h2>The toolbar &amp; top bar</h2>
          <ul>
            <li>The <b>top bar</b> carries the panels - speech doc, quick cards, timer, arguments, partner flow, manual, settings. <b>⤡</b> condenses it to icons when you want the vertical room. It keeps its words while they fit, switches to icons when they don't, and only as a last resort starts a second row - nothing is ever cut off.</li>
            <li>Pick the <b>toolbar style</b> in <b>Settings → Appearance</b>: <b>Simple</b> (word buttons, the default), <b>Traditional</b> (icons) or <b>Retro</b> (icons, classic Windows look).</li>
            <li>The <b>ribbon</b> has two densities - full and condensed - switched by the button on its right.</li>
            <li>It resizes itself to fit whatever room it has, including when the speech doc is open beside it, and wraps onto a second row rather than cutting buttons off. The prep clocks stay pinned to the right so they're always reachable.</li>
            <li>In the condensed ribbon the text-size and zoom readouts are hidden - zoom keeps its shortcuts and pinch, and text size is in Settings.</li>
          </ul>
        </section>

        <section id="sec-settings">
          <h2>Settings</h2>
          <p><kbd>{combosLabel(km.openSettings, mac)}</kbd> opens Settings, split into tabs:</p>
          <ul>
            <li><b>Appearance</b> - theme, colors, default font, sizes, and the Speech Doc Style editor. Eight themes: Light, Snow, Paper, Cream, Sky and Mist, plus Slate and Dark.</li>
            <li><b>Sheet tabs</b> - top or bottom, and <b>Tab size</b> (Compact / Regular / Large). Smaller tabs leave more of the window for the flow.</li>
            <li><b>My column</b> - which side your own column sits on when a speech is split between you and your partner. Changes only your screen, never theirs and never the speech doc.</li>
            <li><b>Editing</b> - macros and abbreviations.</li>
            <li><b>Keyboard</b> - every rebindable shortcut, grouped.</li>
            <li><b>Library</b> - folders Doc Search indexes.</li>
            <li><b>Backup &amp; privacy</b> - export/import your setup, check for updates, and <b>Share anonymous usage stats</b>: counts like "opened a flow", never your flows, cards or anything you type. <b>Show what's sent</b> shows it word for word; switch it off any time. If Nimbus ever froze or crashed, <b>Copy diagnostics</b> copies its local crash &amp; freeze log for you to paste to us - it's never sent on its own.</li>
          </ul>
          <h3>Updating</h3>
          <p>
            From 1.2.1 onward Nimbus checks for a new version on its own shortly
            after it starts, and offers to install it. You can also check any time
            from <b>Settings → Backup &amp; privacy</b>. Updates are signed, so Nimbus will
            refuse anything that didn't come from us.
          </p>
          <p class="foot">Reopen this manual anytime from the Manual button in the top bar.</p>
        </section>

        <section>
          <h2>Credits &amp; license</h2>
          <p>
            Nimbus is built together with
            <b>Asaw2011</b> (github.com/Asaw2011/nimbus).
          </p>
          <p>
            The speech doc engine is <b>CardMirror</b> by <b>Anthony Trufanov</b>
            (github.com/ant981228/cardmirror) - the real schema, importer and
            exporter, vendored into Nimbus.
          </p>
          <p>
            <b>Required Notice: Copyright &copy; 2026 Anthony Trufanov.</b>
            CardMirror is used under the PolyForm Noncommercial License 1.0.0
            (polyformproject.org/licenses/noncommercial/1.0.0). That license
            forbids commercial use.
          </p>
        </section>
      </div>
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 60;
    padding: 24px;
  }
  .panel {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 14px;
    width: min(920px, 96vw);
    height: min(760px, 92vh);
    display: flex;
    flex-direction: column;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.4);
    overflow: hidden;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 16px 20px;
    border-bottom: 1px solid var(--border);
  }
  .logo { width: 34px; height: 34px; object-fit: contain; }
  h1 { margin: 0; font-size: 18px; }
  .sub { margin: 2px 0 0; font-size: 12px; color: var(--text-dim); }
  .close {
    margin-left: auto;
    background: none;
    border: none;
    color: var(--text-dim);
    font-size: 24px;
    cursor: pointer;
    line-height: 1;
  }
  .cols { display: flex; flex: 1; min-height: 0; }
  .toc {
    width: 210px;
    flex-shrink: 0;
    border-right: 1px solid var(--border);
    overflow-y: auto;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .toc button {
    text-align: left;
    background: none;
    border: none;
    color: var(--text);
    font-size: 13px;
    padding: 7px 10px;
    border-radius: 6px;
    cursor: pointer;
    font-family: inherit;
  }
  .toc button:hover { background: color-mix(in srgb, var(--accent) 12%, transparent); }
  .toc button.active { background: color-mix(in srgb, var(--accent) 20%, transparent); font-weight: 600; }
  .body {
    flex: 1;
    overflow-y: auto;
    padding: 8px 26px 40px;
    scroll-behavior: smooth;
  }
  section { padding-top: 18px; }
  h2 {
    font-size: 16px;
    margin: 0 0 8px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--border);
  }
  /* Sub-heading inside a section - no rule under it, so it reads as part of the
     section rather than starting a new one. */
  h3 {
    font-size: 13.5px;
    margin: 14px 0 6px;
    color: var(--text);
  }
  p { font-size: 13.5px; line-height: 1.55; color: var(--text); margin: 0 0 10px; }
  ul { margin: 0 0 10px; padding-left: 20px; }
  li { font-size: 13.5px; line-height: 1.6; margin-bottom: 4px; }
  code {
    font-family: ui-monospace, Menlo, monospace;
    font-size: 12px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0 4px;
  }
  kbd {
    background: var(--kbd-bg);
    border: 1px solid var(--kbd-border);
    border-radius: 4px;
    padding: 0 5px;
    font-size: 11px;
    white-space: nowrap;
  }
  .foot { color: var(--text-dim); font-size: 12px; margin-top: 12px; }
</style>
