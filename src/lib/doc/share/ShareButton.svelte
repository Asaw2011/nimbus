<script lang="ts">
  // Share the doc on screen with your partner, or see how that's going.
  import type { Node as PMNode } from "prosemirror-model";
  import Icon from "$lib/ui/Icon.svelte";
  import { docShare } from "./hub.svelte";

  let { docId, name, getDoc }: { docId: string | null; name: string; getDoc: () => PMNode | null } = $props();

  const info = $derived(docId ? docShare.info[docId] : undefined);
  const who = $derived(docShare.partner);

  function share() {
    const doc = getDoc();
    if (docId && doc) docShare.share(docId, name, doc);
  }
</script>

{#if info && docId}
  <span class="share-state {info.state}" title={info.state === "on"
    ? `You and ${who} are both in this doc. Edits show up for both of you right away.`
    : info.state === "waiting"
      ? `${who} isn't connected right now. Keep working: it catches up when they're back.`
      : info.silent
        ? `Nothing heard back from ${who}'s Nimbus. Sharing a doc needs 1.8.6 or newer on both sides.`
        : `Waiting for ${who} to open it`}>
    <i></i>
    <span class="txt">{info.state === "on" ? `Shared with ${who}` : info.state === "waiting" ? `${who} is away` : info.silent ? `No answer - is ${who} on 1.8.6?` : `Waiting for ${who}`}</span>
    <button onclick={() => docShare.stop(docId)} title="Stop sharing. You each keep your copy.">Stop</button>
  </span>
{:else if docShare.canShare}
  <button class="share" onclick={share} title={`Share this doc live with ${who}: you both edit the same doc`}><Icon name="users" /> Share</button>
{/if}

<style>
  .share, .share-state {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg);
    color: var(--text);
    font-size: 12px;
    font-family: inherit;
    padding: 4px 8px;
    min-width: 0;
    max-width: 100%;
  }
  .share { cursor: pointer; flex-shrink: 0; }
  .share:hover { border-color: var(--accent); }
  .share-state { padding: 3px 4px 3px 8px; }
  .share-state.on { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, var(--bg)); }
  .txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  i { width: 7px; height: 7px; border-radius: 50%; background: #d99a1c; flex-shrink: 0; }
  .on i { background: #2fa85f; }
  .asking i { animation: blink 1.4s ease-in-out infinite; }
  @keyframes blink { 50% { opacity: 0.25; } }
  .share-state button {
    background: none;
    border: none;
    border-left: 1px solid var(--border);
    color: var(--text-dim);
    font: inherit;
    font-size: 11px;
    padding: 1px 4px 1px 7px;
    cursor: pointer;
  }
  .share-state button:hover { color: var(--text); }
</style>
