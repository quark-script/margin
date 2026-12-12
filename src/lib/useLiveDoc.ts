import { useCallback, useEffect, useRef, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import type { Awareness } from "y-protocols/awareness";
import type { CollaborationUser } from "@blocknote/core/yjs";
import type { DocHandle, DocKind, DocView } from "./docs/engine";
import type { Viewer } from "./share";
import type { Block } from "./types";
import { hash128 } from "./docs/hash";

/**
 * A page's document for an editor (src/lib/docs): opened while the page is shown, closed when it
 * goes. `content` is the page as this device has it, for a page that has no document here yet.
 * `failed`: it couldn't be opened, and the editor shows the content instead.
 */
export function useLiveDoc(pageId: string | null, opts: { kind: DocKind; content: Block[]; canEdit: boolean }) {
  const [state, setState] = useState<{ pageId: string | null; view: DocView | null; failed: boolean }>({
    pageId: null,
    view: null,
    failed: false,
  });
  const handle = useRef<DocHandle | null>(null);
  const content = useRef(opts.content);
  content.current = opts.content;
  const canEdit = useRef(opts.canEdit);
  canEdit.current = opts.canEdit;

  useEffect(() => {
    if (!pageId) return;
    let closed = false;
    let open: DocHandle | null = null;
    let unsubscribe = () => {};
    import("./docs/engine")
      .then((engine) => {
        if (closed) return;
        open = engine.openDoc(pageId, { kind: opts.kind, content: content.current, canEdit: canEdit.current });
        handle.current = open;
        return open.ready.then(() => {
          if (closed || !open) return;
          const show = () => !closed && open && setState({ pageId, view: open.view(), failed: false });
          unsubscribe = open.subscribe(show);
          show();
        });
      })
      .catch((e) => {
        console.error("[docs] open", e);
        if (!closed) setState({ pageId, view: null, failed: true });
      });
    return () => {
      closed = true;
      unsubscribe();
      open?.close();
      if (handle.current === open) handle.current = null;
    };
  }, [pageId, opts.kind]);

  const ready = state.pageId === pageId && state.view !== null;
  useEffect(() => {
    if (ready) handle.current?.setCanEdit(opts.canEdit);
  }, [opts.canEdit, ready]);

  /** The page changed on the server: its row now has this content. */
  const rowChanged = useCallback((blocks: Block[]) => handle.current?.rowChanged(blocks), []);

  const mine = state.pageId === pageId;
  return { view: mine ? state.view : null, failed: mine && state.failed, rowChanged };
}

const COLORS = ["#E5484D", "#F76B15", "#D6A100", "#46A758", "#12A594", "#0090FF", "#3E63DD", "#8E4EC6", "#D6409F", "#AD7F58"];

/** A profile photo's address, if it's one to show: https, and not absurdly long. Others' come from what their app sends. */
export const photoUrl = (v: unknown): string | null =>
  typeof v === "string" && v.length <= 2048 && /^https:\/\//i.test(v) ? v : null;

/**
 * Who you are to others on a page: your name on your cursor, in a color that's yours on every page,
 * and your photo for your face at the top. The name is the one version history and the people on a
 * page show (notes.user_name).
 */
export function collabUser(session: Session | null): CollaborationUser {
  const id = session?.user.id;
  const meta = session?.user.user_metadata as { full_name?: string; name?: string; avatar_url?: string } | undefined;
  const name = meta?.full_name?.trim() || meta?.name?.trim() || session?.user.email?.split("@")[0] || "Someone";
  const color = id ? COLORS[hash128(new TextEncoder().encode(id))[1] % COLORS.length] : "#8B8B8B";
  const avatar = photoUrl(meta?.avatar_url);
  return id ? { id, name, color, ...(avatar ? { avatar } : {}) } : { name: "Visitor", color };
}

/** Someone else on the page right now, from where their cursor is shared. */
export type LivePerson = { id: string; name: string; color: string; avatar: string | null; editing: boolean };

/** A face at the top of a page: someone the server or the page's channel says is on it. Color: their cursor's, while they're here. */
export type Face = Viewer & { color?: string };

/** The people on the page with you (your other devices aren't counted). Editing: their cursor is in it. */
export function useLivePeople(awareness: Awareness | null, selfId: string | null): LivePerson[] {
  const [people, setPeople] = useState<LivePerson[]>([]);
  useEffect(() => {
    if (!awareness) return setPeople([]);
    const read = () => {
      const byId = new Map<string, LivePerson>();
      awareness.getStates().forEach((state, client) => {
        if (client === awareness.clientID) return;
        const user = state.user as { id?: unknown; name?: unknown; color?: unknown; avatar?: unknown } | undefined;
        if (typeof user?.id !== "string" || user.id === selfId) return;
        const editing = state.cursor != null || Boolean(byId.get(user.id)?.editing);
        byId.set(user.id, {
          id: user.id,
          name: typeof user.name === "string" ? user.name : "Someone",
          color: typeof user.color === "string" && /^#[0-9a-f]{6}$/i.test(user.color) ? user.color : "#8B8B8B",
          avatar: photoUrl(user.avatar),
          editing,
        });
      });
      setPeople((before) => {
        const next = [...byId.values()];
        return JSON.stringify(before) === JSON.stringify(next) ? before : next;
      });
    };
    read();
    awareness.on("change", read);
    return () => awareness.off("change", read);
  }, [awareness, selfId]);
  return people;
}

/**
 * Faces for the top bar: who the server says is on the page (or opened it before), with who is
 * in it right now and typing, which the page's channel says sooner, and for everyone else there
 * (people editing through the link), their name and photo from the channel.
 */
export function withLivePeople(people: Viewer[], live: LivePerson[]): Face[] {
  const byId = new Map(live.map((p) => [p.id, p]));
  const out: Face[] = people.map((p) => {
    const l = byId.get(p.id);
    return l ? { ...p, avatar: p.avatar ?? l.avatar, here: true, editing: l.editing, color: l.color } : { ...p, editing: false };
  });
  for (const l of live) {
    if (people.some((p) => p.id === l.id)) continue;
    out.push({ id: l.id, name: l.name, avatar: l.avatar, email: null, owner: false, here: true, editing: l.editing, last_seen_at: null, visits: null, color: l.color });
  }
  return out.sort((a, b) => Number(b.here) - Number(a.here));
}
