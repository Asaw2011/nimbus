// Minimal Supabase Realtime client - enough to run a partner flowing session,
// and nothing more.
//
// Supabase Realtime is a Phoenix channels server. The wire protocol is small
// and stable, so this speaks it directly instead of pulling in
// @supabase/supabase-js (~200KB + deps) for the one feature we use. That also
// matches how `auth.svelte.ts` already talks to the same project with raw
// fetch rather than the SDK.
//
// What this is used for: BROADCAST only. No database tables, no schema, no
// migrations - a channel is just a name, and the server relays messages
// between whoever joined it. Nothing about a flow is ever stored server-side.
//
// ⚠ This is NOT on the launch path and must never become so. A partner session
// is something you opt into from inside a flow; every failure here has to
// degrade to "you are flowing alone", never to a broken app.

/** Verified against the live project: a join + broadcast round-trip succeeds
 *  with only the publishable key, no user token and no extra project config. */
const SUPABASE_URL = "https://oovgzakdweswenhohgwh.supabase.co";
const SUPABASE_KEY = "sb_publishable_4xgCsUBklrsJUOspF4a6VA_maYxtlHg";

/** Phoenix expects a heartbeat well inside its 60s idle timeout. */
const HEARTBEAT_MS = 25_000;
/** Reconnect backoff, in order; the last value repeats forever. Deliberately
 *  capped low - tournament wifi drops constantly and we want to be back fast. */
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000];
/**
 * Heard nothing for this long while supposedly joined = the connection is dead
 * even though the socket still claims to be OPEN.
 *
 * ⚠ This is not paranoia, it is reproduced behaviour. A hidden tab (which is
 * what a minimised Tauri window is) has its timers throttled to roughly once a
 * minute, so our 25s heartbeat stops landing, the server drops us, and the
 * WebSocket sits at readyState OPEN receiving nothing - verified with a direct
 * probe that never arrived. Heartbeat replies alone keep this fresh in a normal
 * tab, so anything past 45s of total silence is genuinely wrong.
 */
const STALE_MS = 45_000;
/**
 * How long a "still there?" probe waits for an answer before the connection is
 * written off.
 *
 * ⚠ 1.7.7: silence alone used to be the verdict - past STALE_MS the socket was
 * torn down on the spot. But silence is also what a BACKGROUNDED window sees:
 * its own heartbeat timer was asleep, so nothing was asked and nothing came
 * back. That tore down healthy connections, flashed the partner "disconnected"
 * on the other laptop, and the reconnect then waited on the same sleeping
 * timer until someone clicked back into Nimbus. Now silence triggers a probe
 * (the server answers it instantly), and only a probe that goes UNANSWERED ends
 * the connection. A live socket answers in well under a second, even on bad
 * tournament wifi; a dead one never does.
 */
const PROBE_MS = 4_000;

export type RealtimeStatus =
  | "idle"
  | "connecting"
  | "joined"
  | "reconnecting"
  /** The relay refused us and retrying won't help - a dead end, not a wait. */
  | "refused"
  | "closed";

export interface PresencePeer {
  /** The presence key - our per-client id. */
  key: string;
  meta: Record<string, unknown>;
}

interface Handlers {
  onStatus?: (s: RealtimeStatus) => void;
  /** A broadcast from ANOTHER client (we never receive our own). */
  onMessage?: (event: string, payload: unknown) => void;
  /** The full peer list, recomputed on every presence change. */
  onPresence?: (peers: PresencePeer[]) => void;
  /**
   * The relay refused to let us join, and retrying without a token didn't help
   * either. Today that only happens if the project itself is misconfigured;
   * once the relay requires a subscription it is how "you aren't allowed on
   * this" reaches the UI, instead of an endless silent retry.
   */
  onRejected?: (response: unknown) => void;
}

/**
 * What `session.svelte.ts` holds. The whole of the sync layer talks to the
 * transport through exactly this, so the relay behind it can change without
 * the sync logic changing at all.
 */
export interface Channel {
  status: RealtimeStatus;
  /** Set once queued work had to be dropped; the two sides may disagree. */
  readonly overflowed: boolean;
  /** Broadcasts queued while down. */
  readonly pending: number;
  /** TRUE only if the frame really left. See SupabaseChannel.broadcast. */
  broadcast(event: string, payload: unknown, queueIfDown?: boolean): boolean;
  ensureFresh(): void;
  close(): void;
}

/**
 * One joined Supabase channel. Reconnects on its own until closed.
 *
 * ⚠ Unchanged from the Supabase-only builds apart from its name. It is the
 * fallback under the Cloudflare relay (see {@link DualChannel}), and every old
 * build still speaks only this.
 */
class SupabaseChannel implements Channel {
  status: RealtimeStatus = "idle";

  private ws: WebSocket | null = null;
  private ref = 0;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private closed = false;
  private joined = false;
  /** Broadcasts made while the socket was down, replayed on rejoin. Bounded so
   *  a long outage can't grow without limit - a resync covers the rest. */
  private outbox: Array<{ event: string; payload: unknown }> = [];
  private presence = new Map<string, PresencePeer>();
  /** Set once the outbox has had to drop a message. Past that point the two
   *  sides can no longer be assumed to agree, and the session says so rather
   *  than quietly diverging. */
  overflowed = false;
  /** When we last received ANY frame, including heartbeat replies. */
  private lastFrameAt = 0;

  constructor(
    private topic: string,
    private presenceKey: string,
    private presenceMeta: Record<string, unknown>,
    private handlers: Handlers,
    /**
     * Supplies a currently-valid access token, or "" when there isn't one.
     *
     * ⚠ Sent so the RELAY can tell who is connecting. Nothing checks it yet -
     * the server currently accepts the publishable key alone - but a token
     * cannot be added to a build that is already on someone's disk, so it ships
     * ahead of the check. When authorization is switched on, every client that
     * has updated by then keeps working and only genuinely old builds are cut
     * off; ship it late and the cutover strands everybody at once.
     *
     * Called before each connect, so a reconnect after a long round carries a
     * fresh token rather than the one from when the session started.
     */
    private getToken: () => Promise<string> = async () => "",
  ) {}

  /** The token sent on the current socket, so the heartbeat can notice when it
   *  has been rotated and tell the server about it mid-session. */
  private sentToken = "";

  /**
   * Which kind of channel we are joining. The ladder is: **public first, then
   * private if the relay refuses.**
   *
   * ⚠ This order is what makes the paywall a purely SERVER-SIDE switch, with no
   * new build and no coordinated release:
   *
   * - Today, public is allowed, so the first attempt succeeds and this costs
   *   exactly nothing - the behaviour is identical to before it existed.
   * - Turn "Allow public access to channels" off on the project, and the first
   *   attempt is refused. This client then retries privately with the user's
   *   token, which the RLS policy answers: subscribers are let in, everybody
   *   else is refused and told why.
   * - Builds without this ladder only ever ask for a public channel, so the
   *   same switch locks them out for good.
   *
   * Try-private-first would be tidier to read and worse to run: it would put an
   * extra round trip in front of every session today, for a check nothing is
   * making yet. Once a private join succeeds we stay private for the rest of
   * the session, so reconnects don't walk the ladder again.
   */
  private mode: "public" | "private" = "public";

  /** Oldest queued broadcasts are dropped past this; the peer resyncs instead. */
  static readonly OUTBOX_LIMIT = 500;

  connect(): void {
    if (this.closed) return;
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(
        `${SUPABASE_URL.replace(/^https/, "wss")}/realtime/v1/websocket` +
          `?apikey=${encodeURIComponent(SUPABASE_KEY)}&vsn=1.0.0`,
      );
    } catch {
      // Constructing a WebSocket can throw outright (bad URL, blocked scheme).
      // Treat it exactly like a failed connection so the retry loop owns it.
      this.scheduleRetry();
      return;
    }
    this.ws = ws;

    ws.onopen = async () => {
      // ⚠ The token is fetched HERE rather than before opening the socket, so a
      // slow or failed refresh can't stop us connecting - it only decides
      // whether a private join can prove who we are.
      let token = "";
      if (this.mode === "private") {
        try {
          token = await this.getToken();
        } catch {
          token = ""; // Refused below, which is the honest outcome.
        }
      }
      // The socket can be torn down while that await was in flight.
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      this.sentToken = token;
      this.send({
        topic: this.topic,
        event: "phx_join",
        payload: {
          config: {
            // We never want our own messages echoed back - the local store has
            // already applied them, and re-applying would fight the cursor.
            broadcast: { self: false },
            presence: { key: this.presenceKey },
            // Public today. See the note on `mode`.
            private: this.mode === "private",
          },
          // Only a private channel is authorised, and an empty token would be a
          // malformed credential rather than no credential.
          ...(token ? { access_token: token } : {}),
        },
      });
    };

    ws.onmessage = (e) => {
      let m: { topic?: string; event?: string; payload?: unknown; ref?: string };
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return; // Never let a malformed frame take the socket down.
      }
      this.lastFrameAt = Date.now();
      this.handleFrame(m);
    };

    ws.onerror = () => {
      // Errors are always followed by a close; let onclose drive the retry so
      // we can't schedule two reconnects for one failure.
    };

    ws.onclose = () => {
      this.joined = false;
      this.stopHeartbeat();
      this.clearProbe();
      if (this.closed) {
        this.setStatus("closed");
        return;
      }
      this.scheduleRetry();
    };
  }

  private handleFrame(m: {
    topic?: string;
    event?: string;
    payload?: unknown;
  }): void {
    if (m.topic !== this.topic && m.event !== "phx_reply") return;
    switch (m.event) {
      case "phx_reply": {
        const p = m.payload as { status?: string; response?: unknown } | undefined;
        if (m.topic === this.topic && p?.status === "ok" && !this.joined) {
          this.joined = true;
          this.lastFrameAt = Date.now();
          this.attempt = 0;
          this.setStatus("joined");
          this.startHeartbeat();
          this.track();
          this.flushOutbox();
        } else if (m.topic === this.topic && p?.status === "error" && !this.joined) {
          this.onJoinRejected(p.response);
        }
        break;
      }
      case "broadcast": {
        const p = m.payload as { event?: string; payload?: unknown } | undefined;
        if (p?.event) this.handlers.onMessage?.(p.event, p.payload);
        break;
      }
      case "presence_state": {
        this.presence.clear();
        this.mergeJoins(m.payload as PresenceMap);
        this.emitPresence();
        break;
      }
      case "presence_diff": {
        const d = m.payload as { joins?: PresenceMap; leaves?: PresenceMap };
        for (const key of Object.keys(d.leaves ?? {})) this.presence.delete(key);
        this.mergeJoins(d.joins ?? {});
        this.emitPresence();
        break;
      }
      case "phx_error":
      case "phx_close":
        // The SERVER dropped us from the topic while the socket stayed up.
        // Marking ourselves un-joined is not enough - nothing would ever
        // rejoin, and we would sit silently deaf. Tear the socket down and let
        // the retry loop own recovery.
        this.joined = false;
        this.forceReconnect();
        break;
    }
  }

  private mergeJoins(map: PresenceMap): void {
    for (const [key, v] of Object.entries(map ?? {})) {
      const meta = (v?.metas?.[0] ?? {}) as Record<string, unknown>;
      this.presence.set(key, { key, meta });
    }
  }

  private emitPresence(): void {
    this.handlers.onPresence?.([...this.presence.values()]);
  }

  /** Announce ourselves. Re-sent after every rejoin - presence is per-socket,
   *  so a reconnect starts with us absent from our own channel. */
  private track(): void {
    this.send({
      topic: this.topic,
      event: "presence",
      payload: {
        type: "presence",
        event: "track",
        payload: this.presenceMeta,
      },
    });
  }

  /**
   * Send a broadcast. Queued (not dropped) while the socket is down.
   *
   * Returns TRUE only if the frame actually went out. Queued is not sent, and
   * `joined` is not the same as deliverable: a socket can be closing, or
   * already dead, while we still think we are joined - so callers that must
   * know whether the far side really got it have to read this, not `joined`.
   *
   * `queueIfDown: false` is for traffic that REGENERATES itself - the cell
   * diff, which recomputes from scratch every tick. Queueing that is pointless
   * and actively harmful: it fills the outbox with work the next diff would
   * produce anyway, and an outbox that overflows is what marks the session
   * desynced.
   */
  broadcast(event: string, payload: unknown, queueIfDown = true): boolean {
    if (this.closed) return false;
    if (!this.joined) {
      if (!queueIfDown) return false;
      this.outbox.push({ event, payload });
      if (this.outbox.length > SupabaseChannel.OUTBOX_LIMIT) {
        this.outbox.shift();
        this.overflowed = true;
      }
      return false;
    }
    return this.send({
      topic: this.topic,
      event: "broadcast",
      payload: { type: "broadcast", event, payload },
    });
  }

  /** True when there is queued work waiting on the socket. */
  get pending(): number {
    return this.outbox.length;
  }

  private flushOutbox(): void {
    const queued = this.outbox;
    this.outbox = [];
    for (const q of queued) this.broadcast(q.event, q.payload);
  }

  /** True only when the frame actually reached the wire. */
  private send(frame: Record<string, unknown>): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify({ ...frame, ref: String(++this.ref) }));
      return true;
    } catch {
      // A send can fail on a socket that is closing; onclose drives recovery.
      return false;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      this.send({ topic: "phoenix", event: "heartbeat", payload: {} });
      // ⚠ Access tokens expire inside an hour; a round plus prep can outlast
      // one. Phoenix keeps the socket open either way, but once the relay
      // starts checking the token, an expired one makes the channel go quiet
      // rather than error - the worst possible failure mid-round. Rotate it on
      // the heartbeat we already send, and only when it has actually changed.
      void this.refreshToken();
    }, HEARTBEAT_MS);
  }

  /**
   * The relay refused the join.
   *
   * ⚠ Measured, not assumed: Supabase Realtime rejects a malformed or expired
   * JWT outright - the channel never joins and the socket just sits there. So
   * attaching a token is NOT free, and a client whose token is bad for a reason
   * it can't see (a rotated project secret, a skewed clock) would silently lose
   * partner flowing with no message.
   *
   * While nothing checks the token, one retry WITHOUT it restores exactly the
   * old behaviour, so a bad token can never be worse than no token. Once the
   * relay starts requiring one, that retry is refused too - which is the
   * correct outcome, and the point at which this should surface a real message
   * rather than a silent retry.
   */
  private onJoinRejected(response: unknown): void {
    if (this.mode === "public") {
      // Public is closed on this project - climb to a private, authorised join.
      this.mode = "private";
      this.forceReconnect();
      return;
    }
    // Private was refused too: this account genuinely isn't allowed on. Stop -
    // retrying forever would just look like a connection that never comes up.
    this.closed = true;
    this.stopHeartbeat();
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.handlers.onRejected?.(response);
    this.setStatus("refused");
  }

  /** Hand the relay a newer token if ours has been rotated since we joined. */
  private async refreshToken(): Promise<void> {
    // A public channel isn't authorised, so there is nothing to keep fresh -
    // and asking for a token on every heartbeat would be pure waste today.
    if (this.mode !== "private") return;
    let token = "";
    try {
      token = await this.getToken();
    } catch {
      return; // Keep the socket on the token it has; a retry follows in 25s.
    }
    if (!token || token === this.sentToken) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.sentToken = token;
    this.send({ topic: this.topic, event: "access_token", payload: { access_token: token } });
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private scheduleRetry(): void {
    if (this.closed || this.retry) return;
    const wait = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt++;
    this.setStatus("reconnecting");
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect();
    }, wait);
  }

  /**
   * Drop a connection that has gone quiet and reconnect.
   *
   * Call it whenever the app comes back to the foreground: while hidden we
   * cannot trust our own timers, so returning is the moment to find out
   * whether the connection survived.
   */
  ensureFresh(): void {
    if (this.closed || !this.joined) return;
    if (Date.now() - this.lastFrameAt < STALE_MS) return;
    this.probe();
  }

  /** Ask the server "still there?" and only reconnect if it doesn't answer.
   *  See PROBE_MS. Phoenix answers a heartbeat with a phx_reply, and ANY frame
   *  moves `lastFrameAt`. */
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probe(): void {
    if (this.probeTimer) return; // one at a time
    const askedAt = Date.now();
    if (!this.send({ topic: "phoenix", event: "heartbeat", payload: {} })) {
      this.forceReconnect(); // couldn't even send: the socket is gone
      return;
    }
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.closed || !this.joined) return;
      if (this.lastFrameAt >= askedAt) return; // answered - it was alive
      this.forceReconnect();
    }, PROBE_MS);
  }

  private clearProbe(): void {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
  }

  private forceReconnect(): void {
    if (this.closed) return;
    this.clearProbe();
    this.joined = false;
    try {
      this.ws?.close();   // onclose schedules the retry
    } catch {
      this.scheduleRetry();
    }
  }

  private setStatus(s: RealtimeStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.handlers.onStatus?.(s);
  }

  close(): void {
    this.closed = true;
    this.stopHeartbeat();
    this.clearProbe();
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.outbox = [];
    this.presence.clear();
    try {
      this.ws?.close();
    } catch {
      // Already gone; nothing to do.
    }
    this.ws = null;
    this.setStatus("closed");
  }
}

type PresenceMap = Record<string, { metas?: Array<Record<string, unknown>> }>;

// ===========================================================================
// The Cloudflare relay (relay/ in this repo) — the cheap path.
// ===========================================================================
//
// Supabase bills every broadcast twice between two partners (one sent, one
// received), and a partner-flowed round is ~27k of them. The relay is our own
// Worker + Durable Object, billed a fraction of that, with the SAME behaviours:
// no echo, in order, oversized frames refused loudly, "sent" means it left,
// presence, reconnect, stale detection. The protocol is documented at the top
// of relay/src/index.ts.

/**
 * Where the relay lives. Empty = no relay: every session runs on Supabase
 * exactly as before this existed.
 *
 * ⚠ It must be a domain Adam controls, so it can be re-pointed without an app
 * update if the hosting ever has to move.
 */
const RELAY_URL = "wss://relay.nimbusdebate.com";
/** A tester's override (localStorage): a ws(s):// URL, or "" to force Supabase. */
const RELAY_URL_KEY = "nimbus.relayUrl";

function relayUrl(): string {
  try {
    const o = globalThis.localStorage?.getItem(RELAY_URL_KEY);
    if (typeof o === "string") return o;
  } catch {
    // No storage (private window, tests) — the built-in default stands.
  }
  return RELAY_URL;
}

/**
 * Must equal MAX_FRAME_CHARS in relay/src/index.ts.
 *
 * ⚠ Checked BEFORE a frame is sent, and a frame over it is refused with
 * `false` — never sent and never queued. That keeps "sent means sent" honest:
 * a frame the relay would refuse is reported undelivered here, instead of
 * leaving and dying there, which is exactly how 1.3.1 lost an imported 1NC.
 * Nimbus frames are ≤48,000 chars today, so this should never fire.
 */
const RELAY_MAX_FRAME_CHARS = 256 * 1024;
/** Answered by the relay without waking it; keeps `lastFrameAt` fresh. */
const RELAY_HB = '{"t":"hb"}';
/** Consecutive login refusals before the relay is written off for this
 *  session. Supabase takes over, so a login problem can never end partner
 *  flowing — the relay may only ever make things better. */
const RELAY_AUTH_GIVE_UP = 4;
/** Close codes from relay/src/index.ts that end the relay for this session. */
const RELAY_CLOSE = { FORBIDDEN: 4003, BAD_ROOM: 4004, TOO_BIG: 4009, OFF: 4010, AUTH: 4011 } as const;

type RelayDeath = "off" | "forbidden" | "bad-room" | "auth";

interface RelayHandlers extends Handlers {
  /** The relay said no in a way retrying won't fix. Supabase takes over. */
  onDead?: (why: RelayDeath) => void;
}

/**
 * One room on the Cloudflare relay. The same shape as {@link SupabaseChannel}
 * — outbox, backoff, heartbeat, stale detection — so the two behave alike
 * under the coordinator.
 */
class RelayChannel implements Channel {
  status: RealtimeStatus = "idle";
  overflowed = false;

  private ws: WebSocket | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private closed = false;
  private joined = false;
  /** Serialized frames made while down, replayed on rejoin. */
  private outbox: string[] = [];
  private lastFrameAt = 0;
  private authFails = 0;

  constructor(
    private base: string,
    private room: string,
    private presenceKey: string,
    private presenceMeta: Record<string, unknown>,
    private handlers: RelayHandlers,
    private getToken: () => Promise<string>,
  ) {}

  connect(): void {
    if (this.closed) return;
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${this.base.replace(/\/+$/, "")}/v1/room/${encodeURIComponent(this.room)}`);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;

    ws.onopen = async () => {
      let token = "";
      try {
        token = await this.getToken();
      } catch {
        token = "";
      }
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      // No usable login at this moment (a refresh in flight, a blip offline).
      // That is a wait, not a refusal — try again on the ordinary backoff.
      if (!token) {
        this.forceReconnect();
        return;
      }
      this.lastFrameAt = Date.now();
      this.raw(JSON.stringify({ t: "join", token, key: this.presenceKey, meta: this.presenceMeta }));
    };

    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      let m: { t?: string; e?: unknown; p?: unknown; peers?: unknown; code?: unknown };
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      this.lastFrameAt = Date.now();
      switch (m.t) {
        case "joined":
          this.joined = true;
          this.attempt = 0;
          this.authFails = 0;
          this.setStatus("joined");
          this.startHeartbeat();
          this.flushOutbox();
          break;
        case "presence": {
          const peers = Array.isArray(m.peers) ? (m.peers as Array<{ key?: unknown; meta?: unknown }>) : [];
          this.handlers.onPresence?.(
            peers.map((p) => ({ key: String(p.key ?? ""), meta: (p.meta ?? {}) as Record<string, unknown> })),
          );
          break;
        }
        case "b":
          if (typeof m.e === "string") this.handlers.onMessage?.(m.e, m.p);
          break;
        case "err":
          if (m.code === "too_big") {
            console.error("[relay] a frame was refused as too big and was NOT delivered", m);
          }
          break;
      }
    };

    ws.onerror = () => {
      // Always followed by a close; onclose owns recovery.
    };

    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.joined = false;
      this.stopHeartbeat();
      this.clearProbe();
      // We can no longer see who is in the room.
      this.handlers.onPresence?.([]);
      if (this.closed) {
        this.setStatus("closed");
        return;
      }
      switch (e.code) {
        case RELAY_CLOSE.OFF:
          return this.die("off");
        case RELAY_CLOSE.FORBIDDEN:
          return this.die("forbidden");
        case RELAY_CLOSE.BAD_ROOM:
          return this.die("bad-room");
        case RELAY_CLOSE.AUTH:
          if (++this.authFails >= RELAY_AUTH_GIVE_UP) return this.die("auth");
          break;
        case RELAY_CLOSE.TOO_BIG:
          console.error("[relay] the relay closed us over an oversized frame; it was NOT delivered");
          break;
      }
      this.scheduleRetry();
    };
  }

  /** Same contract as SupabaseChannel.broadcast: TRUE only if it left. */
  broadcast(event: string, payload: unknown, queueIfDown = true): boolean {
    if (this.closed) return false;
    if (!this.joined && !queueIfDown) return false;
    const frame = JSON.stringify({ t: "b", e: event, p: payload });
    if (frame.length > RELAY_MAX_FRAME_CHARS) {
      console.error(`[relay] refusing to send a ${frame.length}-char "${event}" frame; the limit is ${RELAY_MAX_FRAME_CHARS}`);
      return false;
    }
    if (!this.joined) {
      this.outbox.push(frame);
      if (this.outbox.length > SupabaseChannel.OUTBOX_LIMIT) {
        this.outbox.shift();
        this.overflowed = true;
      }
      return false;
    }
    return this.raw(frame);
  }

  get pending(): number {
    return this.outbox.length;
  }

  private flushOutbox(): void {
    const queued = this.outbox;
    this.outbox = [];
    for (const f of queued) if (!this.joined || !this.raw(f)) this.outbox.push(f);
  }

  /** True only when the frame reached the wire. */
  private raw(s: string): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(s);
      return true;
    } catch {
      return false;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => this.raw(RELAY_HB), HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private die(why: RelayDeath): void {
    this.closed = true;
    this.stopHeartbeat();
    this.clearProbe();
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.outbox = [];
    this.setStatus("refused");
    this.handlers.onDead?.(why);
  }

  private scheduleRetry(): void {
    if (this.closed || this.retry) return;
    const wait = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt++;
    this.setStatus("reconnecting");
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect();
    }, wait);
  }

  /** Failed connection attempts since we were last joined. The coordinator
   *  reads this to tell "the relay is unreachable" from "our timers were
   *  asleep": a backgrounded window makes few attempts, a blocked one many. */
  get failedAttempts(): number {
    return this.attempt;
  }

  /**
   * Same staleness rule as SupabaseChannel.ensureFresh — plus: if a reconnect
   * is WAITING on its backoff timer, make it now.
   *
   * ⚠ This runs when the window comes back to the front. While hidden, that
   * 500ms backoff timer can be held back for up to a minute, so without this
   * a window brought back after a drop would sit "reconnecting" until the
   * throttled timer finally fired.
   */
  ensureFresh(): void {
    if (this.closed) return;
    if (!this.joined) {
      if (this.retry) {
        clearTimeout(this.retry);
        this.retry = null;
        this.connect();
      }
      return;
    }
    if (Date.now() - this.lastFrameAt < STALE_MS) return;
    this.probe();
  }

  /** Same as SupabaseChannel.probe: the relay answers a heartbeat at once
   *  (without even waking the room), and ANY frame moves `lastFrameAt`. */
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probe(): void {
    if (this.probeTimer) return;
    const askedAt = Date.now();
    if (!this.raw(RELAY_HB)) {
      this.forceReconnect();
      return;
    }
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.closed || !this.joined) return;
      if (this.lastFrameAt >= askedAt) return;
      note("relay: no answer to a probe - reconnecting");
      this.forceReconnect();
    }, PROBE_MS);
  }

  private clearProbe(): void {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
  }

  /**
   * Drop the socket and reconnect NOW.
   *
   * ⚠ Does not wait for the old socket's close event. On a dead network the
   * closing handshake can hang for a long time, and that is exactly when the
   * stale check calls this — so the old socket is abandoned (its handlers
   * ignore it from here on) and the retry starts immediately.
   */
  private forceReconnect(): void {
    if (this.closed) return;
    this.clearProbe();
    const ws = this.ws;
    this.ws = null;
    this.joined = false;
    this.stopHeartbeat();
    try {
      ws?.close(1000);
    } catch {
      // Already gone.
    }
    this.handlers.onPresence?.([]);
    this.scheduleRetry();
  }

  private setStatus(s: RealtimeStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.handlers.onStatus?.(s);
  }

  close(): void {
    this.closed = true;
    this.stopHeartbeat();
    this.clearProbe();
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.outbox = [];
    try {
      this.ws?.close(1000);
    } catch {
      // Already gone.
    }
    this.ws = null;
    this.setStatus("closed");
  }
}

// ===========================================================================
// The coordinator: which relay a session runs on.
// ===========================================================================

/** A message that arrived over Supabase waits this long for the same partner
 *  to turn up on the relay before the session settles on Supabase. */
const RELAY_GRACE_MS = 1_500;
/** The partner missing from the relay this long mid-session: also listen on
 *  Supabase, in case THEY had to fall back to it. */
const LURK_AFTER_MS = 8_000;
/** OUR relay connection down this long mid-session, with at least
 *  {@link RELAY_FAILOVER_ATTEMPTS} failed attempts, = the relay is unreachable
 *  from here (e.g. we moved onto wifi that blocks it): move to Supabase. Both
 *  conditions, because a backgrounded window's timers can sleep for a minute,
 *  and time alone would mistake a sleeping window for a blocked network. */
const RELAY_FAILOVER_MS = 30_000;
const RELAY_FAILOVER_ATTEMPTS = 4;
/** On Supabase, the partner seen on the relay again for this long (both
 *  connections up): move the session back onto the relay. Long enough that a
 *  relay flickering up for a moment doesn't bounce the session (each move
 *  resends the flow in full), short enough that the backup is only borrowed. */
const RELAY_RETURN_MS = 5_000;
/** Anything heard over Supabase this recently means someone is listening there,
 *  even if Supabase's presence list (which can trail a burst) hasn't caught up. */
const SUPA_HEARD_MS = 10_000;

/** Recent transport events, newest last, for diagnosing a real session
 *  (`globalThis.__nimbusRelayLog` in the console). Never persisted, never sent. */
const relayLog: string[] = [];
function note(event: string): void {
  relayLog.push(`${new Date().toISOString().slice(11, 23)} ${event}`);
  if (relayLog.length > 300) relayLog.shift();
}
try {
  (globalThis as { __nimbusRelayLog?: string[] }).__nimbusRelayLog = relayLog;
} catch {
  // Diagnostics only.
}
/** Anonymous usage counts (src/lib/telemetry listens): one fixed word per
 *  transport event, nothing else. An event, not an import, so this module stays
 *  dependency-free and a stats problem can never reach the sync path. */
function count(
  what: "relay" | "supabase" | "moved_to_supabase" | "back_to_relay" | "relay_drop" | "refused",
): void {
  try {
    globalThis.dispatchEvent?.(new CustomEvent("nimbus:sync", { detail: what }));
  } catch {
    // Counts only.
  }
}

/**
 * Runs a session on the Cloudflare relay when both partners can reach it, and
 * on Supabase when either one can't — decided per session, by where the
 * partner is actually heard.
 *
 * Until the partner is first heard it listens on BOTH and says everything on
 * both. The first message decides: over the relay settles it at once; over
 * Supabase waits {@link RELAY_GRACE_MS} for the same partner on the relay
 * first, so the cheap path wins whenever it works. That one rule covers:
 *  - an old build (Supabase only) on either side → Supabase;
 *  - wifi that blocks the relay's domain on either side → Supabase;
 *  - the emergency switch (the relay refusing with 4010) → Supabase;
 *  - both on new builds with a working relay → the relay.
 * Two partners can never settle on different relays, because each only
 * settles on the one it actually heard the other on.
 *
 * Mid-session, if the relay is lost for good (switched off, refusing the
 * login, or unreachable from here for {@link RELAY_FAILOVER_MS}), the session
 * moves to Supabase, and the partner — seeing us vanish from the relay —
 * starts listening there too and follows.
 *
 * ⚠ "The partner is missing from the relay" only counts while OUR OWN relay
 * connection is up and can see the room (the relay's presence list includes
 * ourselves). A brief drop on our side — routine for a backgrounded window —
 * empties our view of the room, and treating that as "they left" moved whole
 * sessions onto Supabase for good after a blip. Found in the Lab. Either move is
 * presented to the sync layer as an ordinary reconnect ("reconnecting", then
 * "joined" only once the partner is present on the new relay), so the existing
 * rejoin → resendEverything machinery re-delivers anything said into the gap.
 *
 * Supabase is the BACKUP, and it has a hard monthly message quota (blown in
 * Dec 2026 by the two leaks below). So, since 1.8.8:
 *  - Nothing is said on Supabase unless someone could hear it there
 *    ({@link supaHasListener}). A session waiting for its partner used to put
 *    every keystroke tick on both, for the whole round if they never came.
 *  - A session on Supabase keeps its relay connection retrying, and moves
 *    BACK to the relay once both partners are seen there for
 *    {@link RELAY_RETURN_MS}. A move to Supabase used to be for the rest of the
 *    session, so every relay blip (sleep, wifi) parked a pair on the backup.
 *  - Losing the relay (unreachable from here) only moves the session to
 *    Supabase once Supabase is joined AND the partner is there — so a Supabase
 *    that is down, blocked or over quota never takes a working session with it.
 *    Until then it keeps retrying the relay. And Supabase refusing us while we
 *    are on it sends the session back to the relay instead of ending it.
 */
class DualChannel implements Channel {
  status: RealtimeStatus = "idle";
  /** Which relay this session settled on; null until the partner is heard. */
  active: "relay" | "supabase" | null = null;

  private relay: RelayChannel | null = null;
  private supa: SupabaseChannel | null = null;
  private relayDead = false;
  private supaRefused = false;
  private relayPeers: PresencePeer[] = [];
  private supaPeers: PresencePeer[] = [];
  /** Supabase messages waiting out the grace period, in arrival order. */
  private held: Array<[string, unknown]> = [];
  private heldSince = 0;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private relayAbsentSince = 0;
  private lurkTimer: ReturnType<typeof setTimeout> | null = null;
  /** When OUR relay connection last dropped, mid-session; 0 while up. */
  private relayDownSince = 0;
  private failoverTimer: ReturnType<typeof setTimeout> | null = null;
  /** The relay has been unreachable from here long enough to fail over; we
   *  move the moment Supabase can actually carry the session. */
  private relayFailing = false;
  /** On Supabase: since when the partner has been seen on the relay with us. */
  private returnSince = 0;
  private returnTimer: ReturnType<typeof setTimeout> | null = null;
  /** Supabase's presence list has arrived on the current connection, so an
   *  empty one really means nobody else is there. */
  private supaPresenceKnown = false;
  /** When anything last arrived over Supabase. */
  private supaHeardAt = 0;
  /** Mid-session move in progress: "joined" is held back until the partner is
   *  on the new relay, so the rejoin hello it triggers actually reaches them. */
  private switching = false;
  private closed = false;

  constructor(
    private name: string,
    private key: string,
    private meta: Record<string, unknown>,
    private handlers: Handlers,
    private getToken: () => Promise<string>,
  ) {}

  start(): void {
    const url = relayUrl();
    if (!url) {
      // No relay configured: exactly the Supabase-only behaviour.
      this.active = "supabase";
      this.openSupa();
      return;
    }
    this.openRelay(url);
    this.openSupa();
  }

  // ---- the two transports -------------------------------------------------

  private openRelay(url: string): void {
    const ch: RelayChannel = new RelayChannel(url, this.name, this.key, this.meta, {
      onStatus: (s) => {
        if (this.relay === ch) this.onSubStatus("relay");
      },
      onMessage: (e, p) => {
        if (this.relay === ch) this.fromRelay(e, p);
      },
      onPresence: (peers) => {
        if (this.relay === ch) this.onRelayPresence(peers);
      },
      onDead: () => {
        if (this.relay === ch) this.onRelayDead();
      },
    }, this.getToken);
    this.relay = ch;
    ch.connect();
  }

  private openSupa(): void {
    if (this.supa || this.supaRefused || this.closed) return;
    this.supaPresenceKnown = false;
    const ch: SupabaseChannel = new SupabaseChannel(`realtime:${this.name}`, this.key, this.meta, {
      onStatus: () => {
        if (this.supa === ch) this.onSubStatus("supabase");
      },
      onMessage: (e, p) => {
        if (this.supa === ch) this.fromSupa(e, p);
      },
      onPresence: (peers) => {
        if (this.supa === ch) this.onSupaPresence(peers);
      },
      onRejected: (r) => {
        if (this.supa === ch) this.onSupaRejected(r);
      },
    }, this.getToken);
    this.supa = ch;
    ch.connect();
  }

  // ⚠ Detach BEFORE closing: close() reports "closed" synchronously, and that
  // must not be mistaken for news from a live transport.
  private closeRelay(): void {
    const ch = this.relay;
    this.relay = null;
    this.relayPeers = [];
    ch?.close();
  }

  private closeSupa(): void {
    const ch = this.supa;
    this.supa = null;
    this.supaPeers = [];
    this.supaPresenceKnown = false;
    this.dropHeld();
    ch?.close();
  }

  /**
   * Whether a frame said on Supabase could reach anyone. Only a definite "no"
   * holds it back: our presence list has arrived and shows nobody else, and
   * nothing has been heard there lately. Anything unknown (not joined yet —
   * the frame waits in the outbox as before — or presence not in yet) sends,
   * so a partner who is really there never misses a frame.
   */
  private supaHasListener(): boolean {
    if (!this.supa) return false;
    if (this.supa.status !== "joined" || !this.supaPresenceKnown) return true;
    if (this.others(this.supaPeers).length) return true;
    return Date.now() - this.supaHeardAt < SUPA_HEARD_MS;
  }

  /** The partner can be heard on the relay right now (both of us connected). */
  private relayHasPartner(): boolean {
    return !!this.relay && !this.relayDead && this.relaySees() && this.others(this.relayPeers).length > 0;
  }

  private others(peers: PresencePeer[]): PresencePeer[] {
    return peers.filter((p) => p.key !== this.key);
  }

  /** Whether our relay connection can currently see the room. The relay's
   *  presence list always includes ourselves while we are joined; an empty
   *  list means OUR connection is down, not that the room is empty. */
  private relaySees(): boolean {
    return this.relayPeers.some((p) => p.key === this.key);
  }

  // ---- arriving messages --------------------------------------------------

  private fromRelay(event: string, payload: unknown): void {
    if (this.active === null) this.settleOnRelay();
    // On Supabase and the partner is talking on the relay: they have moved
    // back already. Follow at once (they may have stopped listening on Supabase).
    else if (this.active === "supabase") this.switchToRelay();
    if (this.active !== "relay") return;
    // A message means the partner is here, so a move in progress is complete.
    if (this.switching) this.finishSwitch();
    this.handlers.onMessage?.(event, payload);
  }

  private fromSupa(event: string, payload: unknown): void {
    this.supaHeardAt = Date.now();
    if (this.active === "supabase") return this.deliverSupa(event, payload);
    if (this.relayDead || !this.relay) {
      this.switchToSupa();
      return this.deliverSupa(event, payload);
    }
    // Hold it: the same partner is most likely about to be heard on the relay,
    // and then this copy is a duplicate to throw away.
    this.held.push([event, payload]);
    if (!this.heldSince) this.heldSince = Date.now();
    this.checkGrace();
  }

  private deliverSupa(event: string, payload: unknown): void {
    // A message means the partner is here, so a move in progress is complete.
    if (this.switching) this.finishSwitch();
    this.handlers.onMessage?.(event, payload);
  }

  // ---- deciding -----------------------------------------------------------

  private settleOnRelay(): void {
    note("settled on the relay");
    count("relay");
    this.active = "relay";
    this.relayAbsentSince = 0;
    // The partner is on the relay; Supabase is no longer needed.
    this.closeSupa();
    this.clearLurk();
    this.emitPresence();
    this.syncStatus();
  }

  /**
   * Settle on Supabase: pre-session (the partner was only heard there) or
   * mid-session (the relay is gone, or the partner moved).
   */
  private switchToSupa(): void {
    const wasLive = this.active === "relay";
    note(wasLive ? "moved from the relay to Supabase mid-session" : "settled on Supabase");
    count(wasLive ? "moved_to_supabase" : "supabase");
    this.active = "supabase";
    this.clearFailover();
    // Presented to the sync layer as a reconnect (see the class comment). Set
    // before opening Supabase, whose own "connecting" must not leak through.
    if (wasLive) {
      this.switching = true;
      this.setStatus("reconnecting");
    }
    this.clearGrace();
    this.clearLurk();
    // ⚠ The relay stays open (it keeps retrying if it is down): it is how the
    // session finds its way back off the backup. Only a relay that refused us
    // for good is let go.
    if (this.relayDead) this.closeRelay();
    else this.relayAbsentSince = 0;
    if (!this.supa) this.openSupa();
    const held = this.held;
    this.held = [];
    this.heldSince = 0;
    this.trySwitchDone();
    for (const [e, p] of held) this.deliverSupa(e, p);
    this.emitPresence();
    if (!this.switching) this.syncStatus();
    if (!this.supa && this.supaRefused) this.giveUp(undefined);
  }

  private trySwitchDone(): void {
    if (!this.switching) return;
    const there =
      this.active === "relay"
        ? this.relay?.status === "joined" && this.others(this.relayPeers).length > 0
        : this.supa?.status === "joined" && this.others(this.supaPeers).length > 0;
    if (there) this.finishSwitch();
  }

  /**
   * Off the backup and back onto the relay — the partner is there (or Supabase
   * refused us and the relay is all we have). Presented to the sync layer as a
   * reconnect, exactly like the move the other way, so both sides announce a
   * rejoin and resend whatever was said into the gap.
   */
  private switchToRelay(): void {
    if (this.closed || this.active !== "supabase" || !this.relay || this.relayDead) return;
    note("moved back from Supabase to the relay");
    count("back_to_relay");
    this.clearReturn();
    this.active = "relay";
    this.relayFailing = false;
    this.relayAbsentSince = 0;
    this.switching = true;
    this.setStatus("reconnecting");
    this.closeSupa();
    this.trySwitchDone();
    this.emitPresence();
    if (!this.switching) this.syncStatus();
  }

  /** On Supabase with the partner visible on the relay: move back once that
   *  has held for {@link RELAY_RETURN_MS}. Also run from ensureFresh, because a
   *  backgrounded window's timers cannot be trusted to fire on time. */
  private checkReturn(): void {
    if (this.closed || this.active !== "supabase" || !this.relayHasPartner()) return this.clearReturn();
    if (!this.returnSince) this.returnSince = Date.now();
    const left = RELAY_RETURN_MS - (Date.now() - this.returnSince);
    if (left <= 0) return this.switchToRelay();
    if (!this.returnTimer) {
      this.returnTimer = setTimeout(() => {
        this.returnTimer = null;
        this.checkReturn();
      }, left + 10);
    }
  }

  private clearReturn(): void {
    if (this.returnTimer) clearTimeout(this.returnTimer);
    this.returnTimer = null;
    this.returnSince = 0;
  }

  private finishSwitch(): void {
    this.switching = false;
    // ⚠ "joined" after "reconnecting" is what makes the sync layer announce a
    // rejoin, which makes the partner resend everything we may have missed.
    this.setStatus("joined");
  }

  /** Held Supabase messages: settle on Supabase once the grace is over, unless
   *  the relay has settled it first. Also run from ensureFresh, because a
   *  backgrounded window's timers cannot be trusted to fire on time. */
  private checkGrace(): void {
    if (!this.heldSince || this.active === "supabase" || this.closed) return;
    // Mid-session: the partner reappearing on the relay settles it for the relay.
    if (this.active === "relay" && this.others(this.relayPeers).length) {
      this.dropHeld();
      this.stopLurk();
      return;
    }
    const left = RELAY_GRACE_MS - (Date.now() - this.heldSince);
    if (left <= 0) {
      // Held on PRESENCE alone (no message) while our own relay view is blank:
      // that is our blip, not their move. Stay put.
      if (this.active === "relay" && !this.held.length && !this.relaySees()) return this.dropHeld();
      return this.switchToSupa();
    }
    if (!this.graceTimer) {
      this.graceTimer = setTimeout(() => {
        this.graceTimer = null;
        this.checkGrace();
      }, left + 10);
    }
  }

  private dropHeld(): void {
    this.held = [];
    this.heldSince = 0;
    this.clearGrace();
  }

  private clearGrace(): void {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
  }

  // ---- presence -----------------------------------------------------------

  private onRelayPresence(peers: PresencePeer[]): void {
    this.relayPeers = peers;
    if (this.active === "relay") {
      if (!this.relaySees()) {
        // Our connection dropped; we can't see the room. Not evidence that the
        // partner left — the failover timer covers a relay that stays down.
        this.relayAbsentSince = 0;
        this.clearLurk();
      } else if (this.others(peers).length) {
        this.relayAbsentSince = 0;
        this.dropHeld();
        this.stopLurk();
      } else {
        if (!this.relayAbsentSince) this.relayAbsentSince = Date.now();
        this.checkLurk();
      }
      this.trySwitchDone();
    }
    if (this.active === "supabase") this.checkReturn();
    else this.emitPresence();
  }

  private onSupaPresence(peers: PresencePeer[]): void {
    this.supaPeers = peers;
    this.supaPresenceKnown = true;
    if (this.active === "supabase") {
      this.trySwitchDone();
      this.emitPresence();
      return;
    }
    if (this.active === "relay") {
      if (this.relayFailing) return this.tryFailover();
      // Lurking, and the partner showed up on Supabase while absent from the
      // relay — they may have fallen back. Same grace as a held message.
      if (this.others(peers).length && this.relaySees() && !this.others(this.relayPeers).length) {
        if (!this.heldSince) this.heldSince = Date.now();
        this.checkGrace();
      }
      return;
    }
    this.emitPresence();
  }

  /** Partner absent from the relay long enough: listen on Supabase as well. */
  private checkLurk(): void {
    if (this.active !== "relay" || !this.relayAbsentSince || this.supa || this.supaRefused || this.closed) return;
    const left = LURK_AFTER_MS - (Date.now() - this.relayAbsentSince);
    if (left <= 0) {
      this.clearLurk();
      note("partner missing from the relay; also listening on Supabase");
      this.openSupa();
      return;
    }
    if (!this.lurkTimer) {
      this.lurkTimer = setTimeout(() => {
        this.lurkTimer = null;
        this.checkLurk();
      }, left + 10);
    }
  }

  private stopLurk(): void {
    this.clearLurk();
    if (this.active === "relay" && this.supa) {
      note("partner back on the relay; stopped listening on Supabase");
      this.closeSupa();
    }
  }

  private clearLurk(): void {
    if (this.lurkTimer) clearTimeout(this.lurkTimer);
    this.lurkTimer = null;
  }

  private emitPresence(): void {
    if (this.active === "relay") return this.handlers.onPresence?.(this.relayPeers);
    if (this.active === "supabase") return this.handlers.onPresence?.(this.supaPeers);
    const all = new Map<string, PresencePeer>();
    for (const p of [...this.supaPeers, ...this.relayPeers]) all.set(p.key, p);
    this.handlers.onPresence?.([...all.values()]);
  }

  // ---- failures -----------------------------------------------------------

  /**
   * Our relay connection has been down a while: if it has also failed enough
   * attempts, the relay is unreachable from here — fail over to Supabase, but
   * only once Supabase can really carry the session ({@link tryFailover}). The
   * relay keeps retrying meanwhile, and coming back cancels the whole thing.
   */
  private checkFailover(): void {
    if (this.active !== "relay" || !this.relayDownSince || this.closed) return;
    const left = RELAY_FAILOVER_MS - (Date.now() - this.relayDownSince);
    const tries = this.relay?.failedAttempts ?? 0;
    if (left <= 0 && tries >= RELAY_FAILOVER_ATTEMPTS) {
      if (!this.relayFailing) {
        note(`relay unreachable for ${Math.round((Date.now() - this.relayDownSince) / 1000)}s after ${tries} attempts; looking for the partner on Supabase`);
        this.relayFailing = true;
      }
      this.clearLurk();
      this.openSupa();
      this.tryFailover();
      return;
    }
    if (!this.failoverTimer) {
      this.failoverTimer = setTimeout(() => {
        this.failoverTimer = null;
        this.checkFailover();
      }, Math.max(left, 2_000) + 10);
    }
  }

  /**
   * The relay is failing from here: move to Supabase only when it is joined
   * and the partner is on it (they follow us there within ~8s, see
   * LURK_AFTER_MS). A Supabase that is down, blocked or over its quota never
   * gets that far, so the session stays put, retrying the relay, instead of
   * moving onto a backup that can't carry it.
   */
  private tryFailover(): void {
    if (!this.relayFailing || this.active !== "relay" || this.closed) return;
    if (this.supa?.status === "joined" && this.others(this.supaPeers).length) this.switchToSupa();
  }

  private clearFailover(): void {
    if (this.failoverTimer) clearTimeout(this.failoverTimer);
    this.failoverTimer = null;
    this.relayDownSince = 0;
    this.relayFailing = false;
  }

  private onRelayDead(): void {
    note("relay written off for this session");
    this.relayDead = true;
    const dying = this.relay;
    // Detach first (see closeRelay), then close — a failover leaves it open.
    this.relay = null;
    this.relayPeers = [];
    dying?.close();
    if (this.active === "relay" || this.held.length) this.switchToSupa();
    else if (this.active === null) {
      this.openSupa();
      this.emitPresence();
      this.syncStatus();
    }
  }

  private onSupaRejected(response: unknown): void {
    this.supaRefused = true;
    this.supa = null;
    this.supaPeers = [];
    this.supaPresenceKnown = false;
    this.dropHeld();
    // On the backup and the backup said no (e.g. over its quota): back to the
    // relay, which is still connected or retrying. The partner sees us there
    // and follows (checkReturn on their side).
    if (this.active === "supabase" && this.relay && !this.relayDead) {
      note("Supabase refused us; back to the relay");
      return this.switchToRelay();
    }
    // Only the end of partner flowing if the relay can't carry it either.
    if (this.active === "supabase" || this.relayDead || !this.relay) this.giveUp(response);
  }

  private giveUp(response: unknown): void {
    if (this.closed) return;
    this.closed = true;
    count("refused");
    this.clearGrace();
    this.clearLurk();
    this.clearFailover();
    this.clearReturn();
    this.closeRelay();
    this.handlers.onRejected?.(response);
    this.setStatus("refused");
  }

  // ---- status -------------------------------------------------------------

  private onSubStatus(which: "relay" | "supabase"): void {
    if (which === "relay" && this.relay) {
      const s = this.relay.status;
      note(`relay ${s}`);
      // Track how long OUR relay connection has been down, mid-session.
      if (this.active === "relay") {
        if (s === "joined") this.clearFailover();
        else if (!this.relayDownSince) {
          count("relay_drop");
          this.relayDownSince = Date.now();
          this.checkFailover();
        }
      }
    }
    if (which === "supabase" && this.supa) {
      // A new connection gets a new presence list; until it arrives, empty
      // proves nothing.
      if (this.supa.status !== "joined") this.supaPresenceKnown = false;
      else this.tryFailover();
    }
    if (which === "relay" && this.active === "supabase") this.checkReturn();
    if (this.switching) {
      if (which === this.active) this.trySwitchDone();
      return;
    }
    if (this.active === null || this.active === which) this.syncStatus();
  }

  private syncStatus(): void {
    if (this.closed || this.switching) return;
    const sub = this.active === "relay" ? this.relay : this.active === "supabase" ? this.supa : null;
    if (sub) {
      if (sub.status !== "refused" && sub.status !== "idle") this.setStatus(sub.status);
      return;
    }
    // Not settled yet: up as soon as either is.
    const any = this.relay?.status === "joined" || this.supa?.status === "joined";
    this.setStatus(any ? "joined" : "connecting");
  }

  private setStatus(s: RealtimeStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.handlers.onStatus?.(s);
  }

  // ---- the Channel interface ----------------------------------------------

  broadcast(event: string, payload: unknown, queueIfDown = true): boolean {
    if (this.closed) return false;
    if (this.active === "relay") return this.relay?.broadcast(event, payload, queueIfDown) ?? false;
    // On Supabase with nobody there to hear it: report it NOT sent rather than
    // spend a message on it. The sync layer then keeps the edit pending and
    // sends it in the first diff after the partner is back (or we are back on
    // the relay) — instead of it "arriving" into an empty room and being lost.
    if (this.active === "supabase") {
      return this.supaHasListener() ? (this.supa?.broadcast(event, payload, queueIfDown) ?? false) : false;
    }
    // Not settled: the relay always, Supabase only if someone could be there.
    // Waiting for a partner who never came used to put a whole round on both.
    const a = this.relay?.broadcast(event, payload, queueIfDown) ?? false;
    const b = this.supaHasListener() ? (this.supa?.broadcast(event, payload, queueIfDown) ?? false) : false;
    return a || b;
  }

  get pending(): number {
    if (this.active === "relay") return this.relay?.pending ?? 0;
    if (this.active === "supabase") return this.supa?.pending ?? 0;
    return Math.max(this.relay?.pending ?? 0, this.supa?.pending ?? 0);
  }

  get overflowed(): boolean {
    if (this.active === "relay") return this.relay?.overflowed ?? false;
    if (this.active === "supabase") return this.supa?.overflowed ?? false;
    return (this.relay?.overflowed ?? false) || (this.supa?.overflowed ?? false);
  }

  ensureFresh(): void {
    this.relay?.ensureFresh();
    this.supa?.ensureFresh();
    this.checkGrace();
    this.checkLurk();
    this.checkFailover();
    this.checkReturn();
  }

  close(): void {
    this.closed = true;
    this.clearReturn();
    this.clearGrace();
    this.clearLurk();
    this.clearFailover();
    this.closeRelay();
    this.closeSupa();
    this.setStatus("closed");
  }
}

export function openChannel(
  name: string,
  presenceKey: string,
  presenceMeta: Record<string, unknown>,
  handlers: Handlers,
  getToken?: () => Promise<string>,
): Channel {
  const ch = new DualChannel(name, presenceKey, presenceMeta, handlers, getToken ?? (async () => ""));
  ch.start();
  return ch;
}

/** Room codes get read aloud across a table, so the alphabet drops the
 *  characters that get misheard or mistyped under time pressure: O/0, I/1/L,
 *  S/5. 27 symbols over 6 places is ~387 million codes, and a code only exists
 *  for the length of one round. */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRTUVWXYZ23467";

export function makeRoomCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

/** Normalize what someone typed: case, spaces, and the dash people add. */
export function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
