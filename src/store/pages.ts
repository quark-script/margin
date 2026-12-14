import { create } from "zustand";
import { get as idbGet, set as idbSet, setMany, delMany, keys as idbKeys } from "idb-keyval";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "../lib/supabase";
import { PAGE_COLUMNS, type Block, type Page } from "../lib/types";
import { blocksToText } from "../lib/text";
import { report } from "../lib/report";
import { deleteLocalFilesExcept, LOCAL_ID, LOCAL_PREFIX, localFile, rememberUpload } from "../lib/local";
import { STORAGE_LIMIT_BYTES, storageUsed, uploadToStorage } from "../lib/media";
import { deleteDocsOf, hasDirtyDocs, readDocIndex, type DocEntry } from "../lib/docs/keys";
import { invitesCovering, shareCovering, useShares } from "./shares";
import { useUi } from "./ui";

/**
 * Offline-first page store.
 *
 * - Every change lands in memory + IndexedDB immediately, so the UI never waits on the network.
 * - Changed page ids go into `dirty`; a debounced flush upserts them to Supabase.
 * - Remote changes (pull on start/focus + realtime) are applied only to pages with no pending
 *   local edits, so you never lose what you just typed. Last write wins per field of the row.
 * - A page's body is a document that merges edits from everyone and every device
 *   (src/lib/docs). Rows carry it only for a page made on this device, until
 *   the server has it; after that it changes through its document, and `content` here is the
 *   document's readable copy.
 * - With "Sync all pages" off, only pages shared with others go up and come down; the rest stay
 *   dirty on this device until it's turned on. A page that isn't on the server yet goes up too
 *   when a shared page is put inside it (the server needs it), without being shared.
 */

/** "local": no account, pages stay on this device. "paused": signed in, "Sync all pages" off. */
export type SyncStatus = "idle" | "syncing" | "offline" | "error" | "local" | "paused";

type State = {
  userId: string | null;
  loaded: boolean;
  pages: Record<string, Page>;
  dirty: Record<string, true>;
  deletions: Record<string, true>;
  /**
   * Pages whose rows go up with their content: made on this device ("new") and not on the server
   * yet, or edited in a version of Margin from before documents ("legacy").
   */
  withContent: Record<string, "new" | "legacy">;
  /** Pages with a document on this device, and whether it holds edits the server hasn't got. */
  docs: Record<string, DocEntry>;
  status: SyncStatus;
  lastError: string | null;
  /**
   * "Sync all pages" on this device. Off: only pages shared with others sync (so they always see
   * the latest); everything else stays on this device until it's turned on.
   */
  syncOn: boolean;

  init: (userId: string) => Promise<void>;
  setSyncOn: (on: boolean) => void;
  /** After signing in from Margin without an account: move this device's pages into the account. */
  adoptLocal: (uid: string) => Promise<{ pages: number }>;
  /** Put these pages on the server now, whatever "Sync all pages" says (to share one). */
  uploadNow: (ids: string[]) => Promise<boolean>;
  reset: () => Promise<void>;
  sync: () => Promise<void>;

  createPage: (parentId: string | null, patch?: Partial<Page>) => string;
  updatePage: (id: string, patch: Partial<Page>) => void;
  /** Replace a page's content (an import, a restore). On a page with a document, as an edit to it. */
  setContent: (id: string, content: Block[]) => void;
  /** The page's document changed: its readable copy here follows. Nothing to send for it. */
  setLocalContent: (id: string, content: Block[]) => void;
  archivePage: (id: string) => void;
  restorePage: (id: string) => void;
  deleteForever: (id: string) => void;
  emptyTrash: () => void;
  /** Put a page inside another, or at the top level: at `index` among the pages there, or last. */
  movePage: (id: string, newParentId: string | null, index?: number) => void;
};

const keys = (uid: string) => ({
  pages: `notes:${uid}:pages`,
  dirty: `notes:${uid}:dirty`,
  deletions: `notes:${uid}:deletions`,
  lastSync: `notes:${uid}:lastSync`,
  withContent: `notes:${uid}:withContent`,
  // Set once this device has moved its copy of the account to documents (see initFor).
  docsReady: `notes:${uid}:docsReady`,
});

// "Sync all pages", per account on this device: on, unless it was switched off here.
const syncKey = (uid: string) => `margin:sync:${uid}`;
function syncPreference(uid: string) {
  try {
    const saved = localStorage.getItem(syncKey(uid));
    if (saved === "all" || saved === "shared") return saved === "all";
    // Switched off in an earlier version: carry that over.
    if (localStorage.getItem(`margin:sync-off:${uid}`) === "1") {
      localStorage.setItem(syncKey(uid), "shared");
      localStorage.removeItem(`margin:sync-off:${uid}`);
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

/** Can someone else open this page: a link, or an invite, on it or a page above it. */
export function sharedWithOthers(pages: Record<string, Page>, id: string) {
  const { shares, members } = useShares.getState();
  return Boolean(shareCovering(pages, shares, id) || invitesCovering(pages, members, id));
}

// Pages to upload once whatever "Sync all pages" says (see uploadNow).
const forced = new Set<string>();
// The same for their documents, until those are sent.
const forcedDocs = new Set<string>();

/** Pages whose documents are open in an editor (src/lib/docs keeps it). */
export const liveDocs = new Set<string>();

/**
 * Does this page's document sync from this device? Like its row ("Sync all pages", or shared),
 * and only once the server has the row's content: a document starts from it.
 */
export function docSyncs(id: string) {
  const s = usePages.getState();
  if (!s.userId || s.userId === LOCAL_ID || !s.pages[id] || s.withContent[id]) return false;
  return s.syncOn || forced.has(id) || forcedDocs.has(id) || sharedWithOthers(s.pages, id);
}

/** A page's document reached the server. */
export const docSyncDone = (id: string) => forcedDocs.delete(id);

type DocHooks = { rowChanged: (id: string, content: Block[]) => void; reset: (uid: string) => Promise<void> };
let docHooks: DocHooks | null = null;
/** The document engine, once loaded, hears about rows and sign-outs. */
export const setDocHooks = (hooks: DocHooks) => void (docHooks = hooks);

type Engine = typeof import("../lib/docs/engine");
let engine: Engine | null = null;
// Loaded on first use: it brings Yjs along.
const docEngine = (): Promise<Engine> => import("../lib/docs/engine").then((m) => (engine = m));

/** Addresses of the images kept on this device that these blocks show. */
function deviceImages(blocks: Block[], out = new Set<string>()) {
  for (const b of blocks) {
    const url = b.props?.url;
    if (typeof url === "string" && url.startsWith(LOCAL_PREFIX)) out.add(url);
    if (b.children) deviceImages(b.children, out);
  }
  return out;
}

let toldImagesStayed = false;

/** Images kept on this device go up when their page syncs; the server copy points at the upload. */
async function withUploadedImages(blocks: Block[], uid: string): Promise<Block[]> {
  const urls = deviceImages(blocks);
  if (!urls.size) return blocks;
  const uploaded = new Map<string, string>();
  for (const url of urls) {
    const file = await localFile(url);
    if (!file) continue;
    if (file.remote) {
      uploaded.set(url, file.remote);
      continue;
    }
    try {
      const remote = await uploadToStorage(uid, file.blob, file.name);
      await rememberUpload(url, remote);
      uploaded.set(url, remote);
    } catch (e) {
      // No answer, or a server hiccup: this sync fails and it's tried again. Refused (storage full,
      // a type the storage doesn't take): the image stays on this device, shown only here, so the
      // page itself still syncs. It's tried again the next time the page changes.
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
  const rewrite = (bs: Block[]): Block[] =>
    bs.map((b) => {
      const url = b.props?.url;
      const to = typeof url === "string" ? uploaded.get(url) : undefined;
      return { ...b, ...(to ? { props: { ...b.props, url: to } } : {}), ...(b.children ? { children: rewrite(b.children) } : {}) };
    });
  return rewrite(blocks);
}

// Local edit counter per page: a flush only clears `dirty` if nothing changed while it was in flight.
const versions = new Map<string, number>();
const bumpVersion = (id: string) => versions.set(id, (versions.get(id) ?? 0) + 1);

let channel: RealtimeChannel | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
// The latest write of this device's copy to IndexedDB.
let saving: Promise<void> = Promise.resolve();
let syncing: Promise<void> | null = null;
let syncAgain = false;
// A full pull was asked for (start, "Sync all pages" turned on) and hasn't run yet.
let fullDue = false;
let cleanupListeners: (() => void) | null = null;
// getSession() and onAuthStateChange(INITIAL_SESSION) both call init() on startup; share one run.
let initRun: { userId: string; promise: Promise<void> } | null = null;

const nowIso = () => new Date().toISOString();
/** The server refused a content change: the page has a document (see supabase/migrations). */
const MDOC1 = "MDOC1";

export const usePages = create<State>((set, get) => {
  const writeLocal = () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
    const { userId, pages, dirty, deletions, withContent } = get();
    if (!userId) return;
    const k = keys(userId);
    // One transaction, so the pages and what's waiting to sync always match.
    saving = setMany([
      [k.pages, pages],
      [k.dirty, dirty],
      [k.deletions, deletions],
      [k.withContent, withContent],
    ]);
  };

  // Pages waiting to sync win over the server's copy on the next start, so before anything goes up,
  // this device saves it. Otherwise, closed before the next save, it would keep an older copy than
  // the one it sent, and send that back. `read` runs once nothing is left to save, in the same step,
  // so what it reads is what's saved.
  const saveFirst = async <T>(read: () => T): Promise<T> => {
    for (;;) {
      if (persistTimer) writeLocal();
      await saving.catch(() => {});
      if (!persistTimer) return read();
    }
  };

  const persist = () => {
    if (!get().userId) return;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(writeLocal, 250);
  };

  const scheduleFlush = (ms = 900) => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void get().sync();
    }, ms);
  };

  // With "Sync all pages" off, sharing a page makes it sync: send its waiting edits right away,
  // so whoever opens it sees them.
  useShares.subscribe((now, before) => {
    const changed = now.shares !== before.shares || now.members !== before.members;
    if (changed && !get().syncOn && hasPending()) scheduleFlush(300);
  });

  const markDirty = (ids: string[]) => {
    if (get().userId === LOCAL_ID) return; // nothing to send without an account
    const dirty = { ...get().dirty };
    ids.forEach((id) => {
      dirty[id] = true;
      bumpVersion(id);
    });
    set({ dirty });
  };

  const descendantsOf = (pages: Record<string, Page>, id: string): string[] => {
    const out: string[] = [];
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const p of Object.values(pages)) {
        if (p.parent_id === cur) {
          out.push(p.id);
          stack.push(p.id);
        }
      }
    }
    return out;
  };

  const applyRemote = (row: Page) => {
    const { pages, dirty, deletions, docs } = get();
    if (dirty[row.id] || deletions[row.id]) return;
    const local = pages[row.id];
    if (local && local.updated_at >= row.updated_at) return;
    // An open document, or one with edits not sent yet, is ahead of the server's readable copy.
    const live = liveDocs.has(row.id);
    const keep = local && (live || docs[row.id]?.dirty);
    set({ pages: { ...pages, [row.id]: keep ? { ...row, content: local.content, search_text: local.search_text } : row } });
    if (live && JSON.stringify(local?.content) !== JSON.stringify(row.content)) docHooks?.rowChanged(row.id, row.content);
  };

  const removeLocal = (ids: string[]) => {
    const pages = { ...get().pages };
    const dirty = { ...get().dirty };
    const withContent = { ...get().withContent };
    ids.forEach((id) => {
      delete pages[id];
      delete dirty[id];
      delete withContent[id];
    });
    set({ pages, dirty, withContent });
  };

  // A page from the server that someone else can open (it may not be on this device yet).
  const sharedRow = (row: Page) => {
    const { shares, members } = useShares.getState();
    return Boolean(shares[row.id] || members[row.id]?.length || (row.parent_id && sharedWithOthers(get().pages, row.parent_id)));
  };

  // Off: only pages others can open come in. A parent can arrive after its children, so go round
  // until nothing more applies.
  const applyRows = (rows: Page[]) => {
    if (get().syncOn) return rows.forEach(applyRemote);
    let rest = rows;
    for (let more = true; more && rest.length; ) {
      more = false;
      const next: Page[] = [];
      for (const row of rest) {
        if (sharedRow(row)) {
          applyRemote(row);
          more = true;
        } else next.push(row);
      }
      rest = next;
    }
  };

  const pull = async (userId: string, full: boolean) => {
    const k = keys(userId);
    const lastSync = full ? null : ((await idbGet<string>(k.lastSync)) ?? null);
    let newest = lastSync;
    const pageSize = 500;
    for (let from = 0; ; from += pageSize) {
      let q = supabase.from("pages").select(PAGE_COLUMNS).order("updated_at", { ascending: true });
      if (lastSync) {
        // small overlap guards against clock skew between server writes
        q = q.gt("updated_at", new Date(new Date(lastSync).getTime() - 10_000).toISOString());
      }
      const { data, error } = await q.range(from, from + pageSize - 1);
      if (error) throw error;
      const rows = (data ?? []) as Page[];
      applyRows(rows);
      for (const r of rows) if (!newest || r.updated_at > newest) newest = r.updated_at;
      if (rows.length < pageSize) break;
    }

    if (full) {
      // Detect pages deleted on another device. Keyset-paged: the API caps a response at 1000 rows,
      // and a truncated list would make every page past the cap look deleted.
      const remoteIds = new Set<string>();
      for (let after: string | null = null; ; ) {
        let q = supabase.from("pages").select("id").order("id").limit(pageSize);
        if (after) q = q.gt("id", after);
        const { data, error } = await q;
        if (error) throw error;
        const ids = ((data ?? []) as { id: string }[]).map((r) => r.id);
        ids.forEach((id) => remoteIds.add(id));
        if (ids.length < pageSize) break;
        after = ids[ids.length - 1];
      }
      const { pages, dirty } = get();
      const gone = Object.keys(pages).filter(
        (id) => !remoteIds.has(id) && !dirty[id] && (get().syncOn || sharedWithOthers(pages, id)),
      );
      if (gone.length) removeLocal(gone);
    }
    if (newest) await idbSet(k.lastSync, newest);
  };

  const pushDeletions = async () => {
    const ids = Object.keys(get().deletions);
    if (!ids.length) return;
    await saveFirst(() => {}); // deletions stay listed until they're sent, so they're saved
    const { error } = await supabase.from("pages").delete().in("id", ids);
    if (error) throw error;
    const deletions = { ...get().deletions };
    ids.forEach((id) => delete deletions[id]);
    set({ deletions });
  };

  // The content a page's row goes up with: what its document here was made from, if it has one
  // (the document follows with what changed since), otherwise the page as this device has it.
  const rowContent = async (p: Page) => {
    const docs = engine ?? (get().docs[p.id] || liveDocs.has(p.id) ? await docEngine() : null);
    return (docs && (await docs.seedContent(p.id))) ?? p.content ?? [];
  };

  const pushDirty = async () => {
    const { pages, dirty } = get();
    const existing = Object.keys(dirty).filter((id) => pages[id]);
    // Drop dirty markers for pages that no longer exist locally.
    if (existing.length !== Object.keys(dirty).length) {
      const d: Record<string, true> = {};
      existing.forEach((id) => (d[id] = true));
      set({ dirty: d });
    }
    // With "Sync all pages" off, the rest wait here.
    const ids = existing.filter((id) => get().syncOn || forced.has(id) || sharedWithOthers(pages, id));
    if (!ids.length) return;
    const pushing = new Set(ids);

    // Parents must exist on the server before their children (RLS + FK),
    // so upload in levels: pages whose parent isn't also pending go first.
    const level = new Map<string, number>();
    const levelOf = (id: string, seen = new Set<string>()): number => {
      if (level.has(id)) return level.get(id)!;
      const parent = pages[id]?.parent_id;
      let l = 0;
      if (parent && pushing.has(parent) && !seen.has(parent)) {
        seen.add(id);
        l = levelOf(parent, seen) + 1;
      }
      level.set(id, l);
      return l;
    };
    ids.forEach((id) => levelOf(id));
    const maxLevel = Math.max(...level.values());

    type Row = Omit<Page, "updated_at" | "archived_at" | "content" | "search_text"> & { content?: Block[]; search_text?: string };
    type Saved = Pick<Page, "id" | "updated_at" | "archived_at">;
    const upsert = (r: Row[]) => supabase.from("pages").upsert(r, { onConflict: "id" }).select("id,updated_at,archived_at");
    // Parent deleted elsewhere (FK) or not ours (RLS).
    const orphanError = (e: { code?: string } | null) => e?.code === "23503" || e?.code === "42501";

    for (let l = 0; l <= maxLevel; l++) {
      const batchIds = ids.filter((id) => level.get(id) === l);
      if (!batchIds.length) continue;
      const { batch, snapshotVersions, carry } = await saveFirst(() => ({
        batch: batchIds.map((id) => get().pages[id]).filter((p): p is Page => !!p), // deleted meanwhile
        snapshotVersions: new Map(batchIds.map((id) => [id, versions.get(id) ?? 0])),
        carry: new Map(batchIds.filter((id) => get().withContent[id]).map((id) => [id, get().withContent[id]])),
      }));
      if (!batch.length) continue;

      // A row the server doesn't have would come back without its content (deleted on another
      // device meanwhile, and edited here): it goes up with it, as it did before documents.
      const unsure = batch.filter((p) => !carry.has(p.id) && p.content?.length).map((p) => p.id);
      for (let i = 0; i < unsure.length; i += 100) {
        const some = unsure.slice(i, i + 100);
        const { data, error } = await supabase.from("pages").select("id").in("id", some);
        if (error) throw error;
        const there = new Set(((data ?? []) as { id: string }[]).map((r) => r.id));
        some.forEach((id) => !there.has(id) && carry.set(id, "new"));
      }

      const rows: Row[] = await Promise.all(
        batch.map(async (p) => {
          const row: Row = {
            id: p.id,
            owner_id: p.owner_id,
            parent_id: p.parent_id,
            title: p.title,
            icon: p.icon,
            position: p.position,
            is_favorite: p.is_favorite,
            is_archived: p.is_archived,
            is_template: p.is_template ?? false,
            created_at: p.created_at,
          };
          if (!carry.has(p.id)) return row;
          const content = await withUploadedImages(await rowContent(p), p.owner_id);
          return { ...row, content, search_text: blocksToText(content) };
        }),
      );

      // Rows with content and rows without go separately: one call gives all its rows the same
      // columns, and a missing one would be written as empty.
      const data: Saved[] = [];
      const intoDocs: string[] = [];
      let orphaned = false;
      for (const group of [rows.filter((r) => r.content), rows.filter((r) => !r.content)]) {
        if (!group.length) continue;
        const first = await upsert(group);
        if (!first.error) {
          data.push(...((first.data ?? []) as Saved[]));
          continue;
        }
        if (!orphanError(first.error) && first.error.code !== MDOC1) throw first.error;
        // One bad row fails the whole batch, so retry row by row and re-home only the rows that
        // fail at the root; they go up next sync. With "Sync all pages" off, the parent may just
        // not be on the server yet: it goes up first.
        for (const row of group) {
          let res = await upsert([row]);
          if (res.error?.code === MDOC1 && row.content) {
            // The page has a document on the server already: the row goes without its content,
            // and the content goes into the document as an edit.
            const { content: _c, search_text: _s, ...bare } = row;
            res = await upsert([bare]);
            if (!res.error) intoDocs.push(row.id);
          }
          const p = get().pages[row.id];
          if (orphanError(res.error) && p?.parent_id) {
            if (!get().syncOn && get().pages[p.parent_id] && get().dirty[p.parent_id]) forced.add(p.parent_id);
            else set({ pages: { ...get().pages, [row.id]: { ...p, parent_id: null } } });
            orphaned = true;
          } else if (res.error) {
            throw res.error;
          } else {
            data.push(...((res.data ?? []) as Saved[]));
          }
        }
      }
      if (orphaned) syncAgain = true;

      // Content an older version of Margin saved here goes into the page's document. Until it's
      // there, the page stays waiting with it.
      for (const id of intoDocs) {
        const kind = carry.get(id);
        const p = get().pages[id];
        if (!p) continue;
        // A page made here whose document is on this device: the document merges by itself.
        if (kind === "new" && get().docs[id]) continue;
        const { [id]: _was, ...rest } = get().withContent;
        set({ withContent: rest });
        try {
          const saved = await (await docEngine()).applyContent(id, p.content ?? [], { strict: true, merge: true });
          if (!saved) throw new Error("Couldn't save this page's changes yet.");
        } catch (e) {
          if (get().pages[id]) set({ withContent: { ...get().withContent, [id]: kind ?? "legacy" } });
          throw e;
        }
      }

      const nextPages = { ...get().pages };
      const nextDirty = { ...get().dirty };
      const nextWith = { ...get().withContent };
      for (const r of data) {
        if (!nextPages[r.id]) continue;
        if ((versions.get(r.id) ?? 0) === snapshotVersions.get(r.id)) {
          delete nextDirty[r.id];
          delete nextWith[r.id];
          forced.delete(r.id);
          nextPages[r.id] = { ...nextPages[r.id], updated_at: r.updated_at, archived_at: r.archived_at };
        }
      }
      set({ pages: nextPages, dirty: nextDirty, withContent: nextWith });
      // Children of a re-homed page would fail the same way; let the next sync take them.
      if (orphaned) return;
    }
  };

  const subscribe = (userId: string) => {
    channel?.unsubscribe();
    const table = { schema: "notes", table: "pages" } as const;
    const ownRows = { ...table, filter: `owner_id=eq.${userId}` };
    const onUpsert = ({ new: row }: { new: object }) => {
      if (!get().syncOn && !sharedRow(row as Page)) return;
      applyRemote(row as Page);
      persist();
    };
    channel = supabase
      .channel(`pages:${userId}`)
      .on("postgres_changes", { ...ownRows, event: "INSERT" }, onUpsert)
      .on("postgres_changes", { ...ownRows, event: "UPDATE" }, onUpsert)
      // Realtime can't filter DELETE events, and with RLS `old` carries only the id.
      // Ids we don't have locally are ignored.
      .on("postgres_changes", { ...table, event: "DELETE" }, ({ old }) => {
        const id = (old as { id?: string }).id;
        if (id && !get().dirty[id] && get().pages[id] && (get().syncOn || sharedWithOthers(get().pages, id))) {
          removeLocal([id, ...descendantsOf(get().pages, id)]);
          persist();
        }
      })
      .subscribe();
  };

  return {
    userId: null,
    loaded: false,
    pages: {},
    dirty: {},
    deletions: {},
    withContent: {},
    docs: {},
    status: "idle",
    lastError: null,
    syncOn: true,

    init(userId) {
      if (get().userId === userId && get().loaded) return Promise.resolve();
      if (initRun?.userId === userId) return initRun.promise;
      const promise = initFor(userId).finally(() => {
        if (initRun?.promise === promise) initRun = null;
      });
      initRun = { userId, promise };
      return promise;
    },

    async reset() {
      const uid = get().userId;
      initRun = null;
      cleanupListeners?.();
      cleanupListeners = null;
      await channel?.unsubscribe();
      channel = null;
      if (flushTimer) clearTimeout(flushTimer);
      if (persistTimer) clearTimeout(persistTimer);
      if (uid) {
        const k = keys(uid);
        await delMany([k.pages, k.dirty, k.deletions, k.lastSync, k.withContent, k.docsReady]);
      }
      versions.clear();
      forced.clear();
      forcedDocs.clear();
      fullDue = false;
      set({ userId: null, loaded: false, pages: {}, dirty: {}, deletions: {}, withContent: {}, docs: {}, status: "idle" });
      // The pages' documents, once nothing saves them for this account any more.
      if (uid && uid !== LOCAL_ID) await (docHooks ? docHooks.reset(uid) : deleteDocsOf(uid));
    },

    sync: () => doSync(false),

    setSyncOn(on) {
      const uid = get().userId;
      if (!uid || uid === LOCAL_ID) return;
      try {
        localStorage.setItem(syncKey(uid), on ? "all" : "shared");
      } catch {
        /* storage blocked: the choice lasts until the app closes */
      }
      set({ syncOn: on });
      // On: everything goes up and everything comes down. Off: shared pages carry on syncing.
      if (on) void doSync(true);
      else if (get().status === "idle") set({ status: "paused" });
    },

    async adoptLocal(uid) {
      const k = keys(LOCAL_ID);
      const local = Object.values((await idbGet<Record<string, Page>>(k.pages)) ?? {});
      if (get().userId !== uid) return { pages: 0 };
      // After the account's own pages at the top level, in their own order. They sync like any
      // other page; their images go up when they do.
      const top = Math.max(-1, ...Object.values(get().pages).filter((p) => !p.parent_id).map((p) => p.position)) + 1;
      const adopted: Record<string, Page> = {};
      for (const p of local) adopted[p.id] = { ...p, owner_id: uid, position: p.parent_id ? p.position : top + p.position };
      if (local.length) {
        const fresh = Object.fromEntries(Object.keys(adopted).map((id) => [id, "new" as const]));
        set({ pages: { ...get().pages, ...adopted }, withContent: { ...get().withContent, ...fresh } });
        markDirty(Object.keys(adopted));
        persist();
        scheduleFlush(0);
      }
      await delMany([k.pages, k.dirty, k.deletions, k.lastSync, k.withContent, k.docsReady]);
      return { pages: local.length };
    },

    async uploadNow(ids) {
      ids.forEach((id) => {
        forced.add(id);
        forcedDocs.add(id);
      });
      markDirty(ids);
      persist();
      const end = Date.now() + 20_000;
      while (ids.some((id) => get().dirty[id]) && Date.now() < end) {
        await doSync(false);
        if (ids.some((id) => get().dirty[id])) await new Promise((r) => setTimeout(r, 300));
      }
      if (ids.some((id) => get().dirty[id])) return false;
      // Then what their documents have that the server hasn't.
      if (ids.some((id) => get().docs[id]?.dirty)) await (await docEngine()).pushDocs(ids).catch(() => {});
      ids.forEach((id) => !get().docs[id]?.dirty && forcedDocs.delete(id));
      return !ids.some((id) => get().docs[id]?.dirty);
    },

    createPage(parentId, patch = {}) {
      const { pages, userId } = get();
      if (!userId) throw new Error("Not signed in");
      const siblings = Object.values(pages).filter((p) => p.parent_id === parentId);
      const position = siblings.length ? Math.max(...siblings.map((p) => p.position)) + 1 : 0;
      const now = nowIso();
      const page: Page = {
        id: crypto.randomUUID(),
        owner_id: userId,
        parent_id: parentId,
        title: "",
        icon: null,
        content: [],
        search_text: "",
        position,
        is_favorite: false,
        is_archived: false,
        is_template: false,
        archived_at: null,
        created_at: now,
        updated_at: now,
        ...patch,
      };
      // Its row carries its content until the server has the page.
      const withContent = userId === LOCAL_ID ? get().withContent : { ...get().withContent, [page.id]: "new" as const };
      set({ pages: { ...pages, [page.id]: page }, withContent });
      markDirty([page.id]);
      persist();
      scheduleFlush(300);
      return page.id;
    },

    updatePage(id, patch) {
      const p = get().pages[id];
      if (!p) return;
      set({ pages: { ...get().pages, [id]: { ...p, ...patch, updated_at: nowIso() } } });
      markDirty([id]);
      persist();
      scheduleFlush();
    },

    setContent(id, content) {
      const { pages, userId, withContent, docs } = get();
      const p = pages[id];
      if (!p) return;
      // Without an account, or a page only this device has and with no document yet: the row
      // carries the content.
      if (userId === LOCAL_ID || (withContent[id] && !docs[id] && !liveDocs.has(id))) {
        set({ pages: { ...pages, [id]: { ...p, content, search_text: blocksToText(content), updated_at: nowIso() } } });
        markDirty([id]);
        persist();
        scheduleFlush();
        return;
      }
      // Otherwise it's an edit to the page's document, which everyone on the page sees.
      get().setLocalContent(id, content);
      void docEngine()
        .then((e) => e.applyContent(id, content))
        .catch((e) => {
          console.error("[docs] apply", e);
          useUi.getState().notify("Couldn't save the new content of this page. Try again.");
        });
    },

    setLocalContent(id, content) {
      const p = get().pages[id];
      if (!p || p.content === content) return;
      set({ pages: { ...get().pages, [id]: { ...p, content, search_text: blocksToText(content) } } });
      persist();
    },

    archivePage(id) {
      get().updatePage(id, { is_archived: true, is_favorite: false, archived_at: nowIso() });
    },

    restorePage(id) {
      const { pages } = get();
      const p = pages[id];
      if (!p) return;
      // If the old parent is gone or still in trash, restore to the top level.
      const parent = p.parent_id ? pages[p.parent_id] : null;
      const parentOk = parent && !isTrashed(pages, parent.id);
      get().updatePage(id, { is_archived: false, archived_at: null, parent_id: parentOk ? p.parent_id : null });
    },

    deleteForever(id) {
      const { pages } = get();
      const ids = [id, ...descendantsOf(pages, id)];
      removeLocal(ids);
      // The server cascades to children; we only need to delete the root.
      if (get().userId !== LOCAL_ID) set({ deletions: { ...get().deletions, [id]: true } });
      persist();
      scheduleFlush(200);
    },

    emptyTrash() {
      const { pages } = get();
      Object.values(pages)
        .filter((p) => p.is_archived)
        .forEach((p) => get().pages[p.id] && get().deleteForever(p.id));
    },

    movePage(id, newParentId, index) {
      const { pages } = get();
      const page = pages[id];
      if (!page || newParentId === id) return;
      if (newParentId && descendantsOf(pages, id).includes(newParentId)) return; // no cycles
      const siblings = childrenOf(pages, newParentId).filter((p) => p.id !== id);
      const at = Math.min(index ?? siblings.length, siblings.length);
      if (page.parent_id === newParentId && childrenOf(pages, newParentId).indexOf(page) === at) return; // already there
      const prev = siblings[at - 1]?.position;
      const next = siblings[at]?.position;
      let position = prev === undefined ? (next === undefined ? 0 : next - 1) : next === undefined ? prev + 1 : (prev + next) / 2;
      if (prev !== undefined && next !== undefined && !(prev < position && position < next)) {
        // No room between its neighbours (they share a position): number the pages there again.
        const order = [...siblings.slice(0, at), page, ...siblings.slice(at)];
        order.forEach((p, i) => {
          if (p.id !== id && p.position !== i) get().updatePage(p.id, { position: i });
        });
        position = at;
      }
      // Moved out of a shared page with "Sync all pages" off: the server must hear it, or it stays
      // shared there.
      if (!get().syncOn && sharedWithOthers(pages, id)) forced.add(id);
      get().updatePage(id, { parent_id: newParentId, position });
    },
  };

  async function initFor(userId: string): Promise<void> {
    if (persistTimer) writeLocal(); // the last edits of whoever was here before
    cleanupListeners?.();
    void channel?.unsubscribe();
    channel = null;
    const k = keys(userId);
    const local = userId === LOCAL_ID;
    const [pages, dirty, deletions, savedWithContent, docsReady, docIndex] = await Promise.all([
      idbGet<Record<string, Page>>(k.pages),
      idbGet<Record<string, true>>(k.dirty),
      idbGet<Record<string, true>>(k.deletions),
      idbGet<Record<string, "new" | "legacy">>(k.withContent),
      idbGet<boolean>(k.docsReady),
      local ? null : readDocIndex(userId),
    ]);
    let withContent = savedWithContent ?? {};
    if (!local && !docsReady) {
      // The first start since pages have documents: edits an older version saved here and didn't
      // send yet go up with their content once (and into the page's document, if it has one).
      withContent = { ...withContent };
      for (const id of Object.keys(dirty ?? {})) if (pages?.[id] && !withContent[id]) withContent[id] = "legacy";
      await setMany([
        [k.withContent, withContent],
        [k.docsReady, true],
      ]);
    }
    const syncOn = !local && syncPreference(userId);
    set({
      userId,
      loaded: true,
      pages: pages ?? {},
      dirty: dirty ?? {},
      deletions: deletions ?? {},
      withContent,
      docs: docIndex?.entries ?? {},
      syncOn,
      status: local ? "local" : !navigator.onLine ? "offline" : syncOn ? "idle" : "paused",
    });

    if (!local) subscribe(userId);

    const onOnline = () => void get().sync();
    const onOffline = () => get().status !== "local" && set({ status: "offline" });
    // Mobile browsers may kill a hidden page without further events, so don't sit on
    // debounced writes once we're hidden.
    const onVisible = () => {
      if (document.visibilityState === "visible") return void get().sync();
      if (persistTimer) writeLocal();
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
        void get().sync();
      }
    };
    const onPageHide = () => persistTimer && writeLocal();
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pagehide", onPageHide);
    const interval = setInterval(() => {
      if (hasPending()) void get().sync();
    }, 30_000);
    cleanupListeners = () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pagehide", onPageHide);
      clearInterval(interval);
    };

    // First sync of a session does a full pull so deletions from other devices show up.
    await doSync(true);
  }

  async function doSync(full: boolean): Promise<void> {
    if (full) fullDue = true;
    const uid = get().userId;
    if (!uid) return;
    if (uid === LOCAL_ID) return void set({ status: "local" });
    if (!navigator.onLine) {
      set({ status: "offline" });
      return;
    }
    if (syncing) {
      syncAgain = true;
      return syncing;
    }
    set({ status: "syncing" });
    syncing = (async () => {
      const wantFull = fullDue;
      fullDue = false;
      try {
        // What counts as shared decides what syncs while "Sync all pages" is off.
        if (!get().syncOn) {
          await useShares.getState().ensureLoaded();
          if (!useShares.getState().loaded) throw new Error("Couldn't check which pages are shared");
        }
        await pushDeletions();
        await pushDirty();
        await pull(uid, wantFull);
        // Then the pages' documents: what was written here goes up, what was written elsewhere
        // comes down, so an edit made offline later merges.
        await (await docEngine()).syncDocs();
        set({ status: get().syncOn ? "idle" : "paused", lastError: null });
      } catch (e) {
        if (wantFull) fullDue = true;
        const msg = e instanceof Error ? e.message : (e as { message?: string })?.message ?? String(e);
        report("[sync]", e); // a warning when the request got no answer (offline, the page reloading)
        set({ status: navigator.onLine ? "error" : "offline", lastError: msg });
      } finally {
        persist();
        syncing = null;
        if (syncAgain) {
          syncAgain = false;
          scheduleFlush(500);
        }
      }
    })();
    return syncing;
  }
});

/** Margin without an account: no sharing, version history or sync. */
export const useIsLocal = () => usePages((s) => s.userId === LOCAL_ID);

/** A page is in the trash if it or any ancestor is archived. */
export function isTrashed(pages: Record<string, Page>, id: string): boolean {
  let cur: Page | undefined = pages[id];
  let guard = 0;
  while (cur && guard++ < 100) {
    if (cur.is_archived) return true;
    cur = cur.parent_id ? pages[cur.parent_id] : undefined;
  }
  return false;
}

/** The pages inside a page, or at the top level, in order. Templates aren't part of the tree. */
export function childrenOf(pages: Record<string, Page>, parentId: string | null) {
  return Object.values(pages)
    .filter((p) => p.parent_id === parentId && !p.is_archived && !p.is_template)
    .sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at));
}

export function ancestorsOf(pages: Record<string, Page>, id: string): Page[] {
  const out: Page[] = [];
  let cur = pages[id]?.parent_id ? pages[pages[id].parent_id!] : undefined;
  let guard = 0;
  while (cur && guard++ < 100) {
    out.unshift(cur);
    cur = cur.parent_id ? pages[cur.parent_id] : undefined;
  }
  return out;
}

/** Pages with changes this device hasn't sent: rows, deletions, and edits to their documents. */
export function pendingCount(s: Pick<State, "dirty" | "deletions" | "docs">) {
  const ids = new Set([...Object.keys(s.dirty), ...Object.keys(s.deletions)]);
  for (const [id, entry] of Object.entries(s.docs)) if (entry.dirty) ids.add(id);
  return ids.size;
}

export const hasPending = () => pendingCount(usePages.getState()) > 0;

/** Images that pages here show from this device only: their page hasn't synced, or they couldn't upload. */
export async function imagesOnlyHere() {
  const urls = new Set<string>();
  Object.values(usePages.getState().pages).forEach((p) => deviceImages(p.content ?? [], urls));
  let n = 0;
  for (const url of urls) {
    const file = await localFile(url);
    if (file && !file.remote) n++;
  }
  return n;
}

/**
 * After signing out, deleting the account, or deleting Margin's pages without an account: remove
 * the images kept on this device that no page left here shows (a copy kept for unsynced edits
 * keeps its images).
 */
export async function pruneDeviceImages() {
  const inUse = new Set<string>();
  Object.values(usePages.getState().pages).forEach((p) => deviceImages(p.content ?? [], inUse));
  for (const key of await idbKeys()) {
    if (!/^notes:[^:]+:pages$/.test(String(key))) continue;
    const pages = await idbGet<Record<string, Page>>(String(key));
    Object.values(pages ?? {}).forEach((p) => deviceImages(p.content ?? [], inUse));
  }
  await deleteLocalFilesExcept(inUse);
}

/**
 * Signed out without asking (account deleted on another device, password changed), or starting
 * signed out: remove this device's copies of accounts that aren't signed in. A copy holding edits
 * that never reached the server stays, so they're saved when that account signs in again.
 */
export async function dropSignedOutCopies() {
  const s = usePages.getState();
  if (s.userId && s.userId !== LOCAL_ID && !hasPending()) await s.reset();
  const keep = usePages.getState().userId;
  for (const key of await idbKeys()) {
    const uid = /^notes:([^:]+):pages$/.exec(String(key))?.[1];
    // Pages kept without an account belong to no account: they stay.
    if (!uid || uid === keep || uid === LOCAL_ID) continue;
    const k = keys(uid);
    const [dirty, deletions, docs] = await Promise.all([
      idbGet<Record<string, true>>(k.dirty),
      idbGet<Record<string, true>>(k.deletions),
      readDocIndex(uid),
    ]);
    if (Object.keys(dirty ?? {}).length || Object.keys(deletions ?? {}).length || hasDirtyDocs(docs)) continue;
    await delMany([k.pages, k.dirty, k.deletions, k.lastSync, k.withContent, k.docsReady]);
    await deleteDocsOf(uid);
  }
}
