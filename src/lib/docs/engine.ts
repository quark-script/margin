import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { del as idbDel, get as idbGet, set as idbSet, setMany } from "idb-keyval";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "../supabase";
import { report } from "../report";
import { blocksToText } from "../text";
import type { Block } from "../types";
import { LOCAL_ID, LOCAL_PREFIX, localFile, rememberUpload } from "../local";
import { STORAGE_LIMIT_BYTES, storageUsed, uploadToStorage } from "../media";
import { docSyncDone, docSyncs, liveDocs, setDocHooks, usePages } from "../../store/pages";
import { useAuth } from "../../store/auth";
import { useUi } from "../../store/ui";
import { hash128 } from "./hash";
import { deleteDocsOf, docIndexKey, docKey, readDocIndex, type DocIndex } from "./keys";

/**
 * Pages edited together. A page's body is a Yjs document: this device
 * keeps a copy of it in IndexedDB, the server keeps its updates (notes.page_doc_updates), and an
 * open page shares edits and cursors live on its Realtime channel, "page:<id>".
 *
 * - Edits land in the copy first. What goes up is everything the server isn't known to have
 *   (`Y.encodeStateAsUpdate(doc, serverStateVector)`), so there is no queue and nothing is lost
 *   when a send fails: the next one carries it.
 * - A page gets its document from its content, as a first update every device makes the same
 *   way (convert.ts makeSeed), so devices that start one at the same time end up with one.
 * - A document only meets others (the channel, the server's updates) once it's known to have
 *   grown from the same first update as the server's. Otherwise merging would double the page.
 * - With each update goes the document as blocks, the page's readable copy
 *   (notes.pages.content), which search, sharing, history and AI apps read. The server writes it
 *   only if the sender had every update before its own.
 */

export type DocKind = "own" | "shared";

type DocRecord = {
  v: 1;
  kind: DocKind;
  /** The document, as one update. */
  state: Uint8Array;
  /** What the server is known to have, as a state vector. Never more than it has. */
  server: Uint8Array;
  /** Every server update up to this one is merged. */
  seq: number;
  /** The server's document is this one: it grew from the same first update. */
  onServer: boolean;
  /** Edits the server hasn't got. */
  dirty: boolean;
  /** Which first update the document grew from. */
  seedHash: string;
  /** Until the server has it: the first update, and the content it was made from. */
  seed?: Uint8Array;
  base?: Block[];
};

type Pulled = {
  access: "edit" | "view";
  seed_hash: string | null;
  last_seq: number;
  mirror_seq: number;
  count: number;
  updates: { seq: number; data: string }[];
};

// Where a change came from. Anything else is an edit made on this device.
const FROM_SERVER = Symbol("server"); // stored on the server
const FROM_PEER = Symbol("peer"); // from someone on the page, maybe not stored yet
const FROM_DEVICE = Symbol("device"); // this device's copy, or a first update
const EDIT = Symbol("edit"); // made here by the app: a restore, a merge, uploaded images
const madeHere = (origin: unknown) => origin !== FROM_SERVER && origin !== FROM_PEER && origin !== FROM_DEVICE;

/** The body's name in the document (convert.ts uses the same). */
const FRAGMENT = "prosemirror";
const PUSH_IDLE_MS = 800; // send this long after the last edit...
const PUSH_MAX_MS = 4000; // ...or this long after the first one not yet sent
const MIRROR_EVERY_MS = 4000; // the readable copy goes with a send at least this often while typing
const FLUSH_MS = 200; // edits and cursors go out on the channel in batches this often
const MAX_BROADCAST = 100_000; // bytes; bigger changes reach others through the database
const POLL_MS = 20_000; // catch up from the database while the channel works...
const POLL_UNJOINED_MS = 4000; // ...and more often while it doesn't
const GRACE_MS = 10_000; // someone's edit not stored by then: store it for them
const COMPACT_AT = 200; // updates on the server before they're merged into one

type SV = Map<number, number>;
const svOf = (doc: Y.Doc): SV => Y.decodeStateVector(Y.encodeStateVector(doc));
/**
 * What an update holds, by client: the clock after its last change. Not
 * Y.encodeStateVectorFromUpdate, which leaves out a client whose changes don't start at clock 0,
 * as in every update after a page's first.
 */
const svOfUpdate = (update: Uint8Array): SV => Y.parseUpdateMeta(update).to;
const svMax = (a: SV, b: SV): SV => {
  const out = new Map(a);
  b.forEach((clock, client) => out.set(client, Math.max(clock, out.get(client) ?? 0)));
  return out;
};
/** Does `a` have changes `b` lacks? (Deletions don't show in state vectors.) */
const svAhead = (a: SV, b: SV) => [...a].some(([client, clock]) => clock > (b.get(client) ?? 0));

function toB64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(s: string) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let convertModule: Promise<typeof import("./convert")> | null = null;
const convert = () => (convertModule ??= import("./convert"));

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw error;
  return data as T;
}

/** The signed-in account this device keeps documents for; null without one (a link visitor). */
function currentUid(): string | null {
  const uid = useAuth.getState().session?.user.id ?? null;
  const store = usePages.getState().userId;
  return uid && store === uid && uid !== LOCAL_ID ? uid : null;
}

// The index of documents kept on this device (keys.ts). This module is its only writer.
let index: (DocIndex & { uid: string }) | null = null;

async function loadIndex(uid: string) {
  if (index?.uid === uid) return index;
  const saved = await readDocIndex(uid);
  if (index?.uid !== uid) index = { uid, ...saved };
  return index;
}

function publish() {
  if (index && usePages.getState().userId === index.uid) usePages.setState({ docs: { ...index.entries } });
}

async function readRecord(uid: string, pageId: string): Promise<DocRecord | null> {
  const rec = await idbGet<DocRecord>(docKey(uid, pageId)).catch(() => undefined);
  return rec && rec.v === 1 ? rec : null;
}

async function saveRecord(uid: string, pageId: string, rec: DocRecord) {
  if (usePages.getState().userId !== uid) return; // signed out meanwhile
  const idx = await loadIndex(uid);
  if (usePages.getState().userId !== uid) return;
  idx.entries[pageId] = {
    seq: rec.seq,
    ...(rec.dirty ? { dirty: true as const } : {}),
    ...(rec.kind === "shared" ? { kind: "shared" as const } : {}),
  };
  publish();
  await setMany([
    [docKey(uid, pageId), rec],
    [docIndexKey(uid), { entries: idx.entries, lastSync: idx.lastSync }],
  ]);
}

async function dropRecord(uid: string, pageId: string) {
  const idx = await loadIndex(uid);
  if (!idx.entries[pageId]) return;
  delete idx.entries[pageId];
  publish();
  await idbDel(docKey(uid, pageId));
  await idbSet(docIndexKey(uid), { entries: idx.entries, lastSync: idx.lastSync });
}

let toldImagesStayed = false;

/**
 * Images added while a page couldn't sync are kept on this device (local-media:...). Before its
 * document goes up they're uploaded, and the document points at the uploads.
 */
async function uploadImages(live: LiveDoc) {
  if (!live.uid) return;
  const found: Y.XmlElement[] = [];
  const walk = (node: Y.XmlFragment | Y.XmlElement) => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      const url = child.getAttribute("url");
      if (typeof url === "string" && url.startsWith(LOCAL_PREFIX)) found.push(child);
      walk(child);
    }
  };
  walk(live.doc.getXmlFragment(FRAGMENT));
  if (!found.length) return;
  const uploaded = new Map<string, string>();
  for (const url of new Set(found.map((el) => el.getAttribute("url") as string))) {
    const file = await localFile(url);
    if (!file) continue;
    if (file.remote) {
      uploaded.set(url, file.remote);
      continue;
    }
    try {
      const remote = await uploadToStorage(live.uid, file.blob, file.name);
      await rememberUpload(url, remote);
      uploaded.set(url, remote);
    } catch (e) {
      // No answer or a server hiccup: tried again with the next send. Refused (storage full, a
      // type the storage doesn't take): the image stays on this device and the page still syncs.
      const status = (e as { status?: number }).status;
      if (status === undefined || status >= 500 || status === 408 || status === 429) throw e;
      if (!toldImagesStayed) {
        toldImagesStayed = true;
        const full = await storageUsed().then((used) => used >= STORAGE_LIMIT_BYTES, () => false);
        useUi
          .getState()
          .notify(
            full
              ? "Your storage is full (100 MB), so some images show only on this device. Settings > Storage can free up space."
              : "Some images couldn't upload, so they show only on this device.",
          );
      }
    }
  }
  if (!uploaded.size || live.destroyed) return;
  live.doc.transact(() => {
    for (const el of found) {
      const to = uploaded.get(el.getAttribute("url") as string);
      const item = (el as unknown as { _item?: { deleted: boolean } | null })._item;
      if (to && item && !item.deleted) el.setAttribute("url", to);
    }
  }, EDIT);
}

/** For pagehide: a normal request is cancelled with the page; keepalive lets it finish. */
function pushOnExit(pageId: string, update: Uint8Array, after: number) {
  const token = useAuth.getState().session?.access_token;
  const body = JSON.stringify({ p_page_id: pageId, p_data: toB64(update), p_after: after });
  if (!token || body.length > 60_000) return;
  void fetch(`${import.meta.env.VITE_SUPABASE_URL}/rest/v1/rpc/doc_push`, {
    method: "POST",
    keepalive: true,
    headers: {
      apikey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Profile": "notes",
    },
    body,
  }).catch(() => {});
}

const lives = new Map<string, LiveDoc>();
// A channel being left: joining it again waits, or the client would hand back the old one.
const leaving = new Map<string, Promise<unknown>>();

type Timer = "push" | "persist" | "flush" | "poll" | "grace" | "pull";

/** One page's document while something uses it: an open editor, a sync, or a restore. */
class LiveDoc {
  doc!: Y.Doc;
  awareness!: Awareness;
  rec!: DocRecord;
  serverSV: SV = new Map();
  /** Bumped when the document is replaced (see adopt), so editors bind to the new one. */
  version = 0;
  refs = 0;
  shown = 0;
  noAccess = false;
  destroyed = false;
  readonly ready: Promise<void>;
  private listeners = new Set<() => void>();
  private chain: Promise<unknown> = Promise.resolve();
  private edits = 0;
  private lastEditAt = 0;
  private firstUnsentAt = 0;
  private lastMirrorAt = 0;
  private mirrorDue = false;
  /** The next send writes the readable copy whatever the timing (a restore, before a restore). */
  private forceMirror = false;
  private compactDue = false;
  private compacted = false;
  private failures = 0;
  private blockedUntil = 0;
  private channel: RealtimeChannel | null = null;
  private subscribed = false;
  private joining = false;
  private outbox: Uint8Array[] = [];
  private awarenessDue = false;
  private timers: Record<Timer, ReturnType<typeof setTimeout> | null> = {
    push: null,
    persist: null,
    flush: null,
    poll: null,
    grace: null,
    pull: null,
  };

  constructor(
    readonly pageId: string,
    /** Whose device copy this is; null when it isn't kept (signed out). */
    readonly uid: string | null,
    public kind: DocKind,
    public canEdit: boolean,
    content: Block[],
  ) {
    this.ready = this.load(content);
  }

  private async load(content: Block[]) {
    let rec = this.uid ? await readRecord(this.uid, this.pageId) : null;
    if (rec && !rec.onServer && !rec.dirty) rec = null;
    if (!rec) {
      const { makeSeed } = await convert();
      const seed = makeSeed(content);
      rec = {
        v: 1,
        kind: this.kind,
        state: seed.update,
        server: Y.encodeStateVector(new Map()),
        seq: 0,
        onServer: false,
        dirty: false,
        seedHash: seed.hash,
        seed: seed.update,
        base: content,
      };
    }
    this.install(rec);
  }

  private install(rec: DocRecord) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, rec.state, FROM_DEVICE);
    const old = this.doc ? { doc: this.doc, awareness: this.awareness } : null;
    if (old) {
      old.doc.off("update", this.onUpdate);
      old.awareness.off("update", this.onAwareness);
      // The editor bound to it unmounts on the next render.
      setTimeout(() => {
        old.awareness.destroy();
        old.doc.destroy();
      }, 2000);
    }
    this.doc = doc;
    this.rec = { ...rec, kind: this.kind };
    this.serverSV = Y.decodeStateVector(rec.server);
    doc.on("update", this.onUpdate);
    this.awareness = new Awareness(doc);
    this.awareness.on("update", this.onAwareness);
    this.version++;
    this.notify();
  }

  view() {
    return {
      doc: this.doc,
      fragment: this.doc.getXmlFragment(FRAGMENT),
      awareness: this.awareness,
      version: this.version,
      canEdit: this.canEdit,
      noAccess: this.noAccess,
    };
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private notify() {
    this.listeners.forEach((fn) => fn());
  }

  /** Your own pages sync like their rows ("Sync all pages", or shared); pages shared with you always. */
  private syncs() {
    return this.kind === "shared" || docSyncs(this.pageId);
  }

  /** One server step at a time: a send, a fetch, a first update. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private onUpdate = (update: Uint8Array, origin: unknown) => {
    if (this.destroyed) return;
    if (madeHere(origin) && this.canEdit) {
      this.edits++;
      this.lastEditAt = Date.now();
      if (!this.firstUnsentAt) this.firstUnsentAt = this.lastEditAt;
      const first = !this.rec.dirty;
      this.rec.dirty = true;
      this.persist(first);
      if (this.subscribed && this.rec.onServer) {
        this.outbox.push(update);
        this.flushSoon();
      }
      this.schedulePush();
    } else {
      this.persist();
      if (origin === FROM_PEER) this.scheduleGrace();
    }
  };

  private onAwareness = (_: unknown, origin: unknown) => {
    if (origin !== "local") return;
    this.awarenessDue = true;
    this.flushSoon();
  };

  // Keeping the copy -----------------------------------------------------------------------

  persist(soon = false) {
    if (!this.uid || this.destroyed) return;
    if (this.timers.persist) clearTimeout(this.timers.persist);
    this.timers.persist = setTimeout(() => void this.writeNow(), soon ? 0 : 400);
  }

  async writeNow() {
    if (this.timers.persist) clearTimeout(this.timers.persist);
    this.timers.persist = null;
    // A copy of the page's content that nobody changed isn't worth keeping.
    if (!this.uid || this.destroyed || (!this.rec.onServer && !this.rec.dirty)) return;
    this.rec.state = Y.encodeStateAsUpdate(this.doc);
    this.rec.server = Y.encodeStateVector(this.serverSV);
    await saveRecord(this.uid, this.pageId, this.rec).catch((e) => console.error("[docs] save", e));
  }

  // Sending ---------------------------------------------------------------------------------

  schedulePush(ms?: number) {
    if (this.destroyed || !this.canEdit || !this.uid) return;
    if (this.timers.push) clearTimeout(this.timers.push);
    const wait = ms ?? Math.max(0, Math.min(PUSH_IDLE_MS, this.firstUnsentAt + PUSH_MAX_MS - Date.now()));
    this.timers.push = setTimeout(() => {
      this.timers.push = null;
      void this.push();
    }, wait);
  }

  push(): Promise<void> {
    return this.serial(() => this.pushNow());
  }

  private async pushNow(): Promise<void> {
    if (!this.uid || !this.canEdit || this.destroyed || !navigator.onLine || Date.now() < this.blockedUntil) return;
    if (!this.syncs()) return;
    if (!this.rec.onServer && !this.rec.dirty) return;
    try {
      if (!this.rec.onServer && !(await this.seedServer())) return;
      if (!this.rec.dirty && !svAhead(svOf(this.doc), this.serverSV)) return;
      if (this.kind === "own") await uploadImages(this);
      const mirror =
        this.forceMirror ||
        Date.now() - this.lastEditAt >= PUSH_IDLE_MS - 200 ||
        Date.now() - this.lastMirrorAt >= MIRROR_EVERY_MS;
      const c = mirror ? await convert() : null;
      if (this.destroyed) return;
      // Nothing awaits from here to the request: the update and the content are one moment.
      const edits = this.edits;
      const sent = svOf(this.doc);
      const update = Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(this.serverSV));
      const content = c ? c.docToBlocks(this.doc) : null;
      const r = await rpc<{ seq?: number; prev?: number; mirrored?: boolean; missing?: boolean }>("doc_push", {
        p_page_id: this.pageId,
        p_data: toB64(update),
        p_after: this.rec.seq,
        p_content: content,
        p_search_text: content ? blocksToText(content) : null,
      });
      if (r.missing) return this.lostOnServer();
      this.failures = 0;
      this.serverSV = svMax(this.serverSV, sent);
      // Its number follows the last one merged here: nothing was missed in between.
      if (r.prev === this.rec.seq && typeof r.seq === "number") this.rec.seq = r.seq;
      else this.schedulePull(0);
      if (this.edits === edits) {
        this.rec.dirty = false;
        this.firstUnsentAt = 0;
      }
      if (content) {
        this.lastMirrorAt = Date.now();
        this.forceMirror = false;
        this.mirrorDue = !r.mirrored;
        if (this.mirrorDue) this.schedulePull(300); // the pull writes the readable copy
      } else if (!this.rec.dirty) {
        // Sent while typing (by a sync, or the longest wait), and nothing came after: no send with
        // the readable copy follows, so once typing pauses, a pull writes it.
        this.mirrorDue = true;
        if (!this.timers.pull) this.schedulePull(Math.max(300, this.lastEditAt + PUSH_IDLE_MS - Date.now()));
      }
      void this.writeNow();
      if (this.rec.dirty) this.schedulePush();
      else docSyncDone(this.pageId);
    } catch (e) {
      this.failed(e);
    }
  }

  private failed(e: unknown) {
    if ((e as { code?: string })?.code === "42501") {
      // Not allowed: the page isn't on the server (any more), or edit access was taken away.
      this.blockedUntil = Date.now() + 30_000;
      if (this.kind === "shared") this.lostEdit();
      return;
    }
    report("[docs]", e);
    this.failures++;
    if (this.rec.dirty && !this.destroyed) this.schedulePush(Math.min(60_000, 1000 * 2 ** this.failures));
  }

  /** The server has no document for this page any more: this one becomes its first update. */
  private lostOnServer() {
    this.outbox = [];
    const seed = Y.encodeStateAsUpdate(this.doc);
    this.rec = { ...this.rec, onServer: false, seq: 0, seed, seedHash: hash128(seed)[0], base: undefined, dirty: true };
    this.serverSV = new Map();
    void this.writeNow();
    this.schedulePush(1000);
  }

  /**
   * Give the page its document on the server, made from the content this copy started from.
   * True once the server's document is this one.
   */
  private async seedServer(): Promise<boolean> {
    let base: Block[] | null = this.rec.base ?? null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await rpc<{
        created?: boolean;
        stale?: boolean;
        content?: Block[];
        seed_hash?: string;
        missing?: boolean;
      }>("doc_seed", {
        p_page_id: this.pageId,
        p_data: toB64(this.rec.seed!),
        p_seed_hash: this.rec.seedHash,
        // After three tries, made anyway: an older app keeps saving over it.
        p_base: attempt < 3 ? base : null,
      });
      if (r.missing) return false;
      if (r.stale) {
        // An older version of the app saved the page after this copy was made: merge that in.
        const { changeSince } = await convert();
        Y.applyUpdate(this.doc, changeSince(this.rec.seed!, r.content ?? []), EDIT);
        base = r.content ?? [];
        continue;
      }
      if (r.created) {
        this.rec.onServer = true;
        this.rec.seq = 1;
        this.serverSV = svMax(this.serverSV, svOfUpdate(this.rec.seed!));
        delete this.rec.seed;
        delete this.rec.base;
        void this.writeNow();
        this.onTheServer();
        return true;
      }
      // Someone gave it one first.
      const all = await rpc<Pulled | null>("doc_pull", { p_page_id: this.pageId, p_after: 0 });
      if (!all?.seed_hash) return false;
      await this.adopt(all);
      return this.rec.onServer;
    }
    return false;
  }

  /**
   * Take the server's document (`r`, all of its updates). Grown from the same first update, it
   * merges; otherwise it replaces this copy, and what was edited here goes in as an edit (unless
   * `keepEdits` is false: the caller puts them in itself).
   */
  private async adopt(r: Pulled, keepEdits = true) {
    this.setAccess(r.access);
    if (r.seed_hash === this.rec.seedHash) {
      this.applyServer(r.updates);
      this.rec.onServer = true;
      delete this.rec.seed;
      delete this.rec.base;
    } else {
      const c = this.rec.dirty && keepEdits ? await convert() : null;
      const server = new Y.Doc();
      server.transact(() => r.updates.forEach((u) => Y.applyUpdate(server, fromB64(u.data))), FROM_SERVER);
      const merged =
        c && this.rec.seed ? c.merge3(c.seedToBlocks(this.rec.seed), c.docToBlocks(this.doc), c.docToBlocks(server)) : null;
      const rec: DocRecord = {
        v: 1,
        kind: this.kind,
        state: Y.encodeStateAsUpdate(server),
        server: Y.encodeStateVector(server),
        seq: r.updates.length ? r.updates[r.updates.length - 1].seq : 0,
        onServer: true,
        dirty: false,
        seedHash: r.seed_hash!,
      };
      server.destroy();
      this.install(rec);
      if (merged && c) {
        c.applyBlocks(this.doc, merged, EDIT);
        if (this.kind === "own") usePages.getState().setLocalContent(this.pageId, c.docToBlocks(this.doc));
      }
    }
    if (r.mirror_seq < r.last_seq) this.mirrorDue = true;
    void this.writeNow();
    this.onTheServer();
    if (this.rec.dirty) this.schedulePush(0);
  }

  // Receiving -------------------------------------------------------------------------------

  /** Updates from the server, in order; those already merged are skipped. */
  private applyServer(updates: { seq: number; data: string }[]) {
    const fresh = updates.filter((u) => u.seq > this.rec.seq).sort((a, b) => a.seq - b.seq);
    if (!fresh.length) return;
    const bytes = fresh.map((u) => fromB64(u.data));
    this.doc.transact(() => bytes.forEach((b) => Y.applyUpdate(this.doc, b)), FROM_SERVER);
    for (const b of bytes) this.serverSV = svMax(this.serverSV, svOfUpdate(b));
    this.rec.seq = fresh[fresh.length - 1].seq;
    this.persist();
  }

  schedulePull(ms: number) {
    if (this.destroyed) return;
    if (this.timers.pull) clearTimeout(this.timers.pull);
    this.timers.pull = setTimeout(() => {
      this.timers.pull = null;
      void this.pull().catch((e) => report("[docs] pull", e));
    }, ms);
  }

  pull(): Promise<void> {
    return this.serial(() => this.pullNow());
  }

  private async pullNow() {
    if (this.destroyed || !navigator.onLine || !this.syncs()) return;
    if (!this.rec.onServer) return this.reconcileNow();
    const r = await rpc<Pulled | null>("doc_pull", { p_page_id: this.pageId, p_after: this.rec.seq });
    if (!r) return this.lostAccess();
    this.setAccess(r.access);
    if (!r.seed_hash) return; // its page is being deleted
    this.applyServer(r.updates);
    if (r.mirror_seq < r.last_seq) this.mirrorDue = true;
    if (r.count >= COMPACT_AT) this.compactDue = true;
    if (this.mirrorDue) await this.repairMirror(r);
    if (this.compactDue && this.shown) await this.compact();
  }

  /** Before this copy is known to be the server's: is there a document there yet? */
  private async reconcileNow() {
    if (this.rec.onServer || this.destroyed || !navigator.onLine || !this.syncs()) return;
    const r = await rpc<Pulled | null>("doc_pull", { p_page_id: this.pageId, p_after: 0 });
    // Shared: no access. Own: the page isn't on the server yet.
    if (!r) return this.kind === "shared" ? this.lostAccess() : undefined;
    this.setAccess(r.access);
    if (!r.seed_hash) return; // not yet: the first edit gives it one
    await this.adopt(r);
  }

  /** Whoever sent the last update may not have written the readable copy (or left first). */
  private async repairMirror(r: Pulled) {
    if (r.mirror_seq >= r.last_seq) return void (this.mirrorDue = false);
    if (!this.canEdit || !this.uid || this.rec.dirty) return; // the next send writes it
    const c = await convert();
    // Exactly the server's updates, so the copy matches its number.
    if (this.destroyed || this.rec.seq !== r.last_seq || this.rec.dirty || svAhead(svOf(this.doc), this.serverSV)) return;
    const content = c.docToBlocks(this.doc);
    const m = await rpc<{ ok: boolean }>("doc_mirror", {
      p_page_id: this.pageId,
      p_seq: this.rec.seq,
      p_content: content,
      p_search_text: blocksToText(content),
    });
    if (m.ok) this.mirrorDue = false;
  }

  /**
   * Replace the server's oldest updates with one snapshot, once there are many. Only up to the
   * readable copy (version history credits people from the updates after it), and only if the
   * snapshot gives exactly the same document.
   */
  private async compact() {
    this.compactDue = false;
    if (this.compacted || !this.canEdit || !this.uid) return;
    this.compacted = true;
    const r = await rpc<Pulled | null>("doc_pull", { p_page_id: this.pageId, p_after: 0 });
    if (!r?.seed_hash || r.count < COMPACT_AT) return;
    const upto = r.mirror_seq;
    const head = r.updates.filter((u) => u.seq <= upto).map((u) => fromB64(u.data));
    const tail = r.updates.filter((u) => u.seq > upto).map((u) => fromB64(u.data));
    if (head.length < 2) return;
    const build = (parts: Uint8Array[]) => {
      const d = new Y.Doc();
      d.transact(() => parts.forEach((p) => Y.applyUpdate(d, p)));
      return d;
    };
    const all = build([...head, ...tail]);
    const first = build(head);
    const complete = (d: Y.Doc) => !d.store.pendingStructs && !d.store.pendingDs;
    const snapshot = Y.encodeStateAsUpdate(first);
    const rebuilt = build([snapshot, ...tail]);
    const same =
      complete(all) &&
      complete(first) &&
      complete(rebuilt) &&
      toB64(Y.encodeStateVector(all)) === toB64(Y.encodeStateVector(rebuilt)) &&
      all.getXmlFragment(FRAGMENT).toString() === rebuilt.getXmlFragment(FRAGMENT).toString();
    [all, first, rebuilt].forEach((d) => d.destroy());
    if (!same) return;
    await rpc("doc_compact", { p_page_id: this.pageId, p_upto: upto, p_count: head.length, p_data: toB64(snapshot) });
  }

  setAccess(access: "edit" | "view") {
    const can = access === "edit" && Boolean(this.uid);
    this.noAccess = false;
    if (can === this.canEdit) return;
    this.canEdit = can;
    this.notify();
  }

  private lostAccess() {
    if (this.noAccess && !this.canEdit) return;
    this.noAccess = true;
    this.canEdit = false;
    this.notify();
  }

  /** Edit access was taken away. Edits this device hasn't sent can't be saved any more. */
  private lostEdit() {
    if (this.rec.dirty && this.kind === "shared") {
      useUi.getState().notify("You can't edit this page any more, so your latest changes to it couldn't be saved.");
      this.rec.dirty = false;
      void this.writeNow();
    }
    this.setAccess("view");
  }

  /**
   * The page changed on the server (its row, with this content). With a document there, this one
   * catches up. Without one, the row is the page: a copy nobody edited here starts again from it.
   */
  rowChanged(content: Block[]) {
    if (!this.rec || this.destroyed) return;
    if (this.rec.onServer) {
      if (!this.subscribed) this.schedulePull(300);
      return;
    }
    void this.serial(async () => {
      await this.reconcileNow();
      if (this.destroyed || this.rec.onServer || this.rec.dirty) return;
      if (JSON.stringify(content) === JSON.stringify(this.rec.base ?? null)) return;
      const { makeSeed } = await convert();
      if (this.destroyed || this.rec.onServer || this.rec.dirty) return;
      const seed = makeSeed(content);
      this.install({
        ...this.rec,
        state: seed.update,
        server: Y.encodeStateVector(new Map()),
        seq: 0,
        seedHash: seed.hash,
        seed: seed.update,
        base: content,
      });
      if (this.kind === "own") usePages.getState().setLocalContent(this.pageId, content);
    }).catch((e) => report("[docs] row", e));
  }

  /**
   * Put this content in the document as an edit (a restore, an import): blocks that didn't change
   * stay as they are, so what others are typing elsewhere stays.
   * `strict`: only into the server's document (fetched first if need be).
   * `merge`: the content was edited on top of an older copy of the page, by an older version of
   * the app that saved it whole. Block by block, what changed on either side since the server's
   * document began is kept; a block both changed keeps this content's.
   * True once sent.
   */
  apply(blocks: Block[], opts: { strict?: boolean; merge?: boolean } = {}) {
    return this.serial(async () => {
      let first: Uint8Array | null = null;
      if (opts.merge) {
        const all = await rpc<Pulled | null>("doc_pull", { p_page_id: this.pageId, p_after: 0 });
        if (!all?.seed_hash || !all.updates.length) throw new Error("This page's document isn't on the server.");
        first = fromB64(all.updates[0].data);
        // What this copy has that the content doesn't is in the content already (it's the page as
        // this device has it), so the server's document is taken as it is.
        if (!this.rec.onServer) await this.adopt(all, false);
        else {
          this.setAccess(all.access);
          this.applyServer(all.updates);
        }
        if (!this.rec.onServer) throw new Error("This page's document isn't on the server.");
      } else if (opts.strict) {
        await this.reconcileNow();
        if (!this.rec.onServer) throw new Error("This page's document isn't on the server.");
      } else {
        await this.reconcileNow().catch((e) => report("[docs] apply", e));
      }
      const c = await convert();
      if (this.destroyed) return false;
      const target = first ? c.merge3(c.seedToBlocks(first), c.canonical(blocks), c.docToBlocks(this.doc)) : blocks;
      c.applyBlocks(this.doc, target, EDIT);
      if (this.kind === "own") usePages.getState().setLocalContent(this.pageId, c.docToBlocks(this.doc));
      this.forceMirror = true;
      await this.pushNow();
      return this.rec.onServer && !this.rec.dirty;
    });
  }

  /**
   * Before a restore: what this device has of the page, and its readable copy, on the server, so
   * the version that's closed is the page as it is now.
   */
  saveNow() {
    return this.serial(async () => {
      if (!this.rec.onServer && !this.rec.dirty) return; // nothing here the server lacks
      if (this.rec.dirty || !this.rec.onServer) {
        this.forceMirror = true;
        await this.pushNow();
      }
      if (this.rec.onServer) await this.pullNow(); // others' updates, and the copy if it's behind
      if (this.rec.dirty || (this.rec.onServer && this.mirrorDue)) {
        throw new Error("Your latest changes are still saving. Try again in a moment.");
      }
    });
  }

  /** Syncing became possible (back online, "Sync all pages" turned on, the page shared). */
  wake() {
    if (this.destroyed || !this.shown || !this.rec || !this.syncs()) return;
    this.joinIfShown();
    if (!this.rec.onServer) void this.serial(() => this.reconcileNow()).catch((e) => report("[docs] open", e));
    if (!this.timers.poll) this.startPolling();
  }

  // The page's channel ------------------------------------------------------------------------

  show() {
    this.shown++;
    if (this.shown > 1) return;
    liveDocs.add(this.pageId);
    void this.ready.then(() => this.wake(), () => {});
  }

  hide() {
    this.shown = Math.max(0, this.shown - 1);
    if (this.shown > 0) return;
    liveDocs.delete(this.pageId);
    this.leave();
    if (this.timers.poll) clearTimeout(this.timers.poll);
    this.timers.poll = null;
  }

  /**
   * Join the page's channel while the page is shown. Before this copy is known to be the server's
   * document, it only listens for an update being stored (the page getting its document), and
   * edits and cursors wait.
   */
  joinIfShown() {
    if (!this.shown || this.destroyed || this.channel || this.joining || !this.syncs()) return;
    this.joining = true;
    const topic = `page:${this.pageId}`;
    void (leaving.get(topic) ?? Promise.resolve()).then(() => {
      this.joining = false;
      if (!this.shown || this.destroyed || this.channel || !this.syncs()) return;
      const ch = supabase.channel(topic, { config: { private: true, broadcast: { self: false } } });
      ch.on("broadcast", { event: "u" }, (m) => this.onPeer(m.payload))
        .on("broadcast", { event: "hello" }, (m) => this.onHello(m.payload))
        .on("broadcast", { event: "stored" }, (m) => this.onStored(m.payload ?? m))
        .subscribe((status) => {
          if (this.channel !== ch) return;
          const was = this.subscribed;
          this.subscribed = status === "SUBSCRIBED";
          if (this.subscribed && !was) {
            // Catch up on what was stored, then ask the others for what wasn't yet.
            this.schedulePull(0);
            this.sayHello();
          }
          if (this.subscribed !== was) this.startPolling();
        });
      this.channel = ch;
    });
  }

  /** This copy is the server's document now: on the page's channel, it says hello. */
  private onTheServer() {
    if (this.channel && this.subscribed) this.sayHello();
    else this.joinIfShown();
  }

  private leave() {
    const ch = this.channel;
    const was = this.subscribed;
    this.channel = null;
    this.subscribed = false;
    this.outbox = [];
    if (!ch) return;
    if (was && this.canEdit) {
      // Gone at once for the others, instead of when their copy of this cursor times out.
      removeAwarenessStates(this.awareness, [this.doc.clientID], "gone");
      void ch.send({
        type: "broadcast",
        event: "u",
        payload: { aw: toB64(encodeAwarenessUpdate(this.awareness, [this.doc.clientID])) },
      });
    }
    const topic = `page:${this.pageId}`;
    const done: Promise<unknown> = supabase
      .removeChannel(ch)
      .catch(() => {})
      .finally(() => {
        if (leaving.get(topic) === done) leaving.delete(topic);
      });
    leaving.set(topic, done);
  }

  private sayHello() {
    // People who can only read can't send on the channel; others' cursors reach them anyway.
    if (!this.canEdit || !this.channel || !this.rec.onServer) return;
    void this.channel.send({ type: "broadcast", event: "hello", payload: { sv: toB64(Y.encodeStateVector(this.doc)) } });
    this.awarenessDue = true;
    this.flushSoon();
  }

  private onHello(p: { sv?: string } | undefined) {
    if (!this.canEdit || !this.rec.onServer) return;
    this.awarenessDue = true;
    try {
      if (p?.sv) {
        // What they lack that isn't stored yet: the server gives them the rest.
        const target = svMax(Y.decodeStateVector(fromB64(p.sv)), this.serverSV);
        if (svAhead(svOf(this.doc), target)) this.outbox.push(Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(target)));
      }
    } catch (e) {
      report("[docs] hello", e);
    }
    this.flushSoon();
  }

  private onPeer(p: { y?: string; aw?: string } | undefined) {
    // Until this copy is known to be the server's document, others' edits could double the page.
    if (!this.rec.onServer) return;
    try {
      if (p?.y) Y.applyUpdate(this.doc, fromB64(p.y), FROM_PEER);
      if (p?.aw) applyAwarenessUpdate(this.awareness, fromB64(p.aw), "remote");
    } catch (e) {
      report("[docs] peer", e);
    }
  }

  /** The database says an update is stored (with it, when small enough). */
  private onStored(p: { seq?: number; data?: string | null } | undefined) {
    // The page got its document (or this copy is still finding out): fetch it now.
    if (!this.rec.onServer) return this.schedulePull(0);
    const seq = Number(p?.seq);
    if (!Number.isFinite(seq) || seq <= this.rec.seq) return;
    if (seq === this.rec.seq + 1 && p?.data) {
      try {
        return this.applyServer([{ seq, data: p.data }]);
      } catch (e) {
        report("[docs] stored", e);
      }
    }
    this.schedulePull(150);
  }

  private flushSoon() {
    if (this.timers.flush) return;
    this.timers.flush = setTimeout(() => this.flush(), FLUSH_MS);
  }

  private flush() {
    this.timers.flush = null;
    const ch = this.channel;
    if (!ch || !this.subscribed || !this.canEdit || !this.syncs() || !this.rec.onServer) {
      this.outbox = [];
      this.awarenessDue = false;
      return;
    }
    const payload: { y?: string; aw?: string } = {};
    if (this.outbox.length) {
      const merged = this.outbox.length === 1 ? this.outbox[0] : Y.mergeUpdates(this.outbox);
      this.outbox = [];
      if (merged.length <= MAX_BROADCAST) payload.y = toB64(merged);
    }
    if (this.awarenessDue) {
      this.awarenessDue = false;
      if (this.awareness.getLocalState() !== null) payload.aw = toB64(encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
    }
    if (payload.y || payload.aw) void ch.send({ type: "broadcast", event: "u", payload });
  }

  private scheduleGrace() {
    if (this.timers.grace || !this.canEdit || !this.uid) return;
    this.timers.grace = setTimeout(() => {
      this.timers.grace = null;
      if (!this.destroyed && svAhead(svOf(this.doc), this.serverSV)) void this.push();
    }, GRACE_MS + Math.random() * 5000);
  }

  private startPolling() {
    if (this.timers.poll) clearTimeout(this.timers.poll);
    this.timers.poll = null;
    if (!this.shown || this.destroyed || !this.syncs()) return;
    this.timers.poll = setTimeout(() => {
      this.timers.poll = null;
      if (!this.shown || this.destroyed) return;
      const due = navigator.onLine && document.visibilityState === "visible";
      void (due ? this.pull() : Promise.resolve())
        .catch((e) => report("[docs] poll", e))
        .finally(() => this.startPolling());
    }, this.subscribed || !this.rec?.onServer ? POLL_MS : POLL_UNJOINED_MS);
  }

  // Coming and going ----------------------------------------------------------------------------

  /** The page is going away (pagehide): keep the copy, and send what's unsent if it fits. */
  leaving() {
    void this.writeNow();
    if (!this.rec.dirty || !this.rec.onServer || !this.canEdit || !navigator.onLine) return;
    if (this.kind === "own" && !docSyncs(this.pageId)) return;
    pushOnExit(this.pageId, Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(this.serverSV)), this.rec.seq);
  }

  release() {
    this.refs--;
    if (this.refs > 0) return;
    void this.ready
      .then(() =>
        this.serial(async () => {
          if (this.refs > 0) return;
          this.forceMirror = true; // the last send: no typing follows, so the readable copy goes with it
          await this.pushNow();
          // A send that wasn't on top of the server's latest leaves the fetch, and the readable
          // copy, to a pull that won't come once this closes: do it now.
          if (this.mirrorDue || this.timers.pull) await this.pullNow().catch((e) => report("[docs] pull", e));
          await this.writeNow();
        }),
      )
      .catch(() => {})
      .finally(() => {
        if (this.refs <= 0) this.destroy();
      });
  }

  destroy() {
    if (this.destroyed) return;
    this.leave();
    this.destroyed = true;
    for (const t of Object.values(this.timers)) if (t) clearTimeout(t);
    if (this.doc) {
      this.doc.off("update", this.onUpdate);
      this.awareness.destroy();
      this.doc.destroy();
    }
    if (lives.get(this.pageId) === this) lives.delete(this.pageId);
    if (!this.shown) liveDocs.delete(this.pageId);
  }

}

function acquire(pageId: string, kind: DocKind, canEdit: boolean, content: Block[]) {
  const uid = currentUid();
  let live = lives.get(pageId);
  if (live && (live.destroyed || live.uid !== uid)) {
    live.destroy();
    live = undefined;
  }
  if (!live) {
    live = new LiveDoc(pageId, uid, kind, canEdit && Boolean(uid), content);
    lives.set(pageId, live);
  } else if (canEdit && uid && !live.canEdit && !live.noAccess) {
    live.setAccess("edit");
  }
  live.refs++;
  return live;
}

// The API ---------------------------------------------------------------------------------------

export type DocView = ReturnType<LiveDoc["view"]>;
export type DocHandle = {
  ready: Promise<void>;
  view: () => DocView;
  subscribe: (fn: () => void) => () => void;
  setCanEdit: (on: boolean) => void;
  /** The page changed on the server: its row now has this content. */
  rowChanged: (content: Block[]) => void;
  close: () => void;
};

/**
 * Open a page's document in an editor. `content` is the page as this device has it, for a page
 * that has no document here yet. Close the handle when the editor goes.
 */
export function openDoc(pageId: string, opts: { kind: DocKind; content: Block[]; canEdit: boolean }): DocHandle {
  const live = acquire(pageId, opts.kind, opts.canEdit, opts.content);
  live.show();
  let closed = false;
  return {
    ready: live.ready,
    view: () => live.view(),
    subscribe: (fn) => live.subscribe(fn),
    setCanEdit: (on) => live.setAccess(on ? "edit" : "view"),
    rowChanged: (content) => void live.ready.then(() => live.rowChanged(content), () => {}),
    close: () => {
      if (closed) return;
      closed = true;
      live.hide();
      live.release();
    },
  };
}

/**
 * Put content in a page's document, as an edit everyone on the page sees (a restore, an import).
 * `content`: the page as this device has it, for a page shared with you. True once it's sent.
 */
export async function applyContent(
  pageId: string,
  blocks: Block[],
  opts: { kind?: DocKind; content?: Block[]; strict?: boolean; merge?: boolean } = {},
): Promise<boolean> {
  const kind = opts.kind ?? "own";
  const live = acquire(pageId, kind, true, opts.content ?? usePages.getState().pages[pageId]?.content ?? []);
  try {
    await live.ready;
    return await live.apply(blocks, opts);
  } finally {
    live.release();
  }
}

/** Before restoring a version of a page: its edits on this device, and its readable copy, saved. */
export async function saveNow(pageId: string, kind: DocKind = "own", content?: Block[]) {
  if (!currentUid()) return;
  const live = acquire(pageId, kind, true, content ?? usePages.getState().pages[pageId]?.content ?? []);
  try {
    await live.ready;
    await live.saveNow();
  } finally {
    live.release();
  }
}

/**
 * For a page that goes up with its content (made on this device): the content its document's
 * first update was made from, which must be what the server has when the document goes up.
 */
export async function seedContent(pageId: string): Promise<Block[] | null> {
  const live = lives.get(pageId);
  if (live && !live.destroyed) {
    await live.ready.catch(() => {});
    return live.rec && !live.rec.onServer ? (live.rec.base ?? null) : null;
  }
  const uid = currentUid();
  const rec = uid ? await readRecord(uid, pageId) : null;
  return rec && !rec.onServer ? (rec.base ?? null) : null;
}

/** Send the documents of these pages now, whatever "Sync all pages" says (to share one). */
export async function pushDocs(ids: string[]) {
  const uid = currentUid();
  if (!uid) return;
  const idx = await loadIndex(uid);
  for (const id of ids) {
    if (!idx.entries[id]?.dirty) continue;
    const live = acquire(id, "own", true, usePages.getState().pages[id]?.content ?? []);
    try {
      await live.ready;
      await live.push();
    } finally {
      live.release();
    }
  }
}

let syncing: Promise<void> | null = null;

/**
 * Background sync of the documents this device keeps: send the ones edited here, then fetch the
 * changes to your pages' documents made elsewhere, so an edit made offline later merges.
 */
export function syncDocs(): Promise<void> {
  return (syncing ??= runSync().finally(() => (syncing = null)));
}

async function runSync() {
  const uid = currentUid();
  if (!uid || !navigator.onLine) return;
  const idx = await loadIndex(uid);
  const pages = () => usePages.getState().pages;
  // Open pages that couldn't sync before (offline, "Sync all pages" was off) catch up.
  for (const live of lives.values()) if (live.uid === uid) live.wake();

  for (const [id, entry] of Object.entries({ ...idx.entries })) {
    if (currentUid() !== uid) return;
    const shared = entry.kind === "shared";
    if (!shared && !pages()[id] && !lives.has(id)) {
      await dropRecord(uid, id); // the page was deleted
      continue;
    }
    if (!entry.dirty || (!shared && !docSyncs(id))) continue;
    const live = acquire(id, shared ? "shared" : "own", true, pages()[id]?.content ?? []);
    try {
      await live.ready;
      await live.push();
    } catch (e) {
      report("[docs] send", e);
    } finally {
      live.release();
    }
  }

  // What changed elsewhere, a page of the list at a time (the API caps a response).
  const since = idx.lastSync ? new Date(new Date(idx.lastSync).getTime() - 10_000).toISOString() : null;
  let newest = idx.lastSync;
  const want: { id: string; after: number }[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .rpc("doc_changes", { p_since: since })
      .range(from, from + 999);
    if (error) throw error;
    const rows = (data ?? []) as { page_id: string; last_seq: number; updated_at: string }[];
    for (const c of rows) {
      if (!newest || c.updated_at > newest) newest = c.updated_at;
      if (!pages()[c.page_id] || !docSyncs(c.page_id)) continue;
      const live = lives.get(c.page_id);
      if (live) {
        if (live.rec && c.last_seq > live.rec.seq) live.schedulePull(0);
        continue;
      }
      const entry = idx.entries[c.page_id];
      if (entry && (entry.seq >= c.last_seq || entry.dirty)) continue;
      want.push({ id: c.page_id, after: entry?.seq ?? 0 });
    }
    if (rows.length < 1000) break;
  }
  for (let i = 0; i < want.length; i += 20) {
    const batch = want.slice(i, i + 20);
    const results = await rpc<(Pulled & { page_id: string })[]>("doc_pull_many", {
      p_pages: batch.map((b) => b.id),
      p_after: batch.map((b) => b.after),
    });
    for (const r of results ?? []) await mergePulled(uid, r).catch((e) => report("[docs] merge", e));
  }
  if (currentUid() === uid && newest !== idx.lastSync) {
    idx.lastSync = newest;
    await idbSet(docIndexKey(uid), { entries: idx.entries, lastSync: idx.lastSync });
  }
}

/** Fetched updates into a copy nobody has open, without loading it. */
async function mergePulled(uid: string, r: Pulled & { page_id: string }) {
  if (!r.seed_hash || lives.has(r.page_id)) return;
  const rec = await readRecord(uid, r.page_id);
  // A copy not yet known to be the server's sorts itself out when it's next sent.
  if (lives.has(r.page_id) || (rec && !rec.onServer)) return;
  const fresh = r.updates.filter((u) => u.seq > (rec?.seq ?? 0)).sort((a, b) => a.seq - b.seq);
  if (!fresh.length) return;
  const bytes = fresh.map((u) => fromB64(u.data));
  let server: SV = rec ? Y.decodeStateVector(rec.server) : new Map();
  for (const b of bytes) server = svMax(server, svOfUpdate(b));
  const next: DocRecord = {
    ...(rec ?? { v: 1 as const, kind: "own" as const, onServer: true, dirty: false, seedHash: r.seed_hash }),
    state: Y.mergeUpdates(rec ? [rec.state, ...bytes] : bytes),
    server: Y.encodeStateVector(server),
    seq: fresh[fresh.length - 1].seq,
  };
  if (lives.has(r.page_id)) return;
  await saveRecord(uid, r.page_id, next);
}

/** Signed out: close every document and forget this account's copies. */
async function reset(uid: string) {
  for (const live of [...lives.values()]) if (live.uid === uid) live.destroy();
  if (index?.uid === uid) index = null;
  await deleteDocsOf(uid);
}

setDocHooks({
  // A page opened a moment ago may still be loading: it takes the change once it has.
  rowChanged: (id, content) => {
    const live = lives.get(id);
    if (live) void live.ready.then(() => live.rowChanged(content), () => {});
  },
  reset,
});

if (typeof window !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    for (const live of lives.values()) {
      if (document.visibilityState === "visible") {
        if (live.shown) live.schedulePull(0);
      } else {
        void live.writeNow();
        if (live.rec?.dirty) live.schedulePush(0);
      }
    }
  });
  window.addEventListener("pagehide", () => lives.forEach((live) => live.rec && live.leaving()));
}
