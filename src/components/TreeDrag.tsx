import type { PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { FileText } from "lucide-react";
import { ancestorsOf, childrenOf, isTrashed, usePages } from "../store/pages";
import { useUi } from "../store/ui";
import { displayTitle } from "../lib/text";

/**
 * Dragging pages in the sidebar's page tree: drop one between two pages to put it there, onto a
 * page to put it inside, or below the last page for the end of the top level. A mouse picks a page
 * up once it moves a few pixels; a finger once it has pressed and held, so a swipe still scrolls.
 */

/** Where the page would land: next to the page `id`, inside it, or above its first page. */
export type Drop = { id: string; zone: "before" | "after" | "inside" | "first" } | { id: null; zone: "end" };

export const useTreeDrag = create<{
  dragging: string | null;
  drop: Drop | null;
  /** The pointer, for the preview. */
  at: { x: number; y: number; touch: boolean };
}>(() => ({ dragging: null, drop: null, at: { x: 0, y: 0, touch: false } }));

const HOLD_MS = 350; // a finger presses this long to pick a page up
const SLOP = 6; // px a mouse moves before it drags; a finger that moves more before the hold scrolls
const EDGE = 48; // px from the top or bottom of the sidebar that scroll it
const OPEN_MS = 600; // resting on a closed page opens it

export function startTreeDrag(e: ReactPointerEvent<HTMLElement>, id: string) {
  if (e.button !== 0 || useTreeDrag.getState().dragging || (e.target as Element).closest("button")) return;
  const pointer = e.pointerId;
  const touch = e.pointerType !== "mouse";
  const scroller = scrollParent(e.currentTarget);
  const from = { x: e.clientX, y: e.clientY };
  let at = from;
  let active = false;
  let frame = 0;
  let opening = { id: "", timer: 0 };
  const hold = touch ? window.setTimeout(pickUp, HOLD_MS) : 0;

  function pickUp() {
    active = true;
    if (touch) navigator.vibrate?.(10);
    document.documentElement.classList.add("tree-dragging");
    useTreeDrag.setState({ dragging: id });
    track();
    frame = requestAnimationFrame(scroll);
  }

  function track() {
    const drop = dropAt(id, at.x, at.y);
    useTreeDrag.setState({ drop, at: { ...at, touch } });
    // Resting on a closed page with pages inside opens it, to drop further in.
    const closed = drop?.zone === "inside" && hasPagesInside(drop.id) && !isOpen(drop.id) ? drop.id : "";
    if (closed === opening.id) return;
    clearTimeout(opening.timer);
    opening = { id: closed, timer: closed ? window.setTimeout(() => open(closed), OPEN_MS) : 0 };
  }

  function open(page: string) {
    useUi.getState().setExpanded(page, true);
    track();
  }

  // Near the top or bottom of the sidebar, it scrolls: faster the closer the pointer is to the edge.
  function scroll() {
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      const by = at.y < r.top + EDGE ? at.y - (r.top + EDGE) : at.y > r.bottom - EDGE ? at.y - (r.bottom - EDGE) : 0;
      if (by) {
        scroller.scrollTop += by / 4;
        track();
      }
    }
    frame = requestAnimationFrame(scroll);
  }

  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== pointer) return;
    at = { x: ev.clientX, y: ev.clientY };
    if (active) return track();
    const moved = Math.hypot(at.x - from.x, at.y - from.y) > SLOP;
    if (moved && touch) end(); // a swipe: the sidebar scrolls
    else if (moved) pickUp();
  };

  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== pointer) return;
    const { drop } = useTreeDrag.getState();
    if (active) {
      swallowClick();
      if (drop) place(id, drop);
    }
    end();
  };

  const cancel = (ev: PointerEvent) => ev.pointerId === pointer && end();
  const escape = (ev: KeyboardEvent) => ev.key === "Escape" && end();
  // Once a finger has picked a page up, moving it drags rather than scrolls.
  const holdStill = (ev: TouchEvent) => active && ev.preventDefault();

  function end() {
    clearTimeout(hold);
    clearTimeout(opening.timer);
    cancelAnimationFrame(frame);
    document.documentElement.classList.remove("tree-dragging");
    useTreeDrag.setState({ dragging: null, drop: null });
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", escape);
    window.removeEventListener("blur", end);
    window.removeEventListener("touchmove", holdStill);
  }

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", escape);
  window.addEventListener("blur", end);
  window.addEventListener("touchmove", holdStill, { passive: false });
}

/** Where a page dragged to this point would land, or nowhere: not onto itself or a page inside it. */
function dropAt(dragging: string, x: number, y: number): Drop | null {
  const el = document.elementFromPoint(x, y);
  if (el?.closest("[data-tree-end]")) return { id: null, zone: "end" };
  const row = el?.closest<HTMLElement>("[data-tree-id]");
  const id = row?.dataset.treeId;
  if (!row || !id) return null;
  const { pages } = usePages.getState();
  if (id === dragging || ancestorsOf(pages, id).some((p) => p.id === dragging)) return null;
  const r = row.getBoundingClientRect();
  const f = (y - r.top) / r.height;
  if (f < 0.25) return { id, zone: "before" };
  if (f <= 0.75) return { id, zone: "inside" };
  // Just below an open page is above the first page inside it.
  return { id, zone: isOpen(id) && hasPagesInside(id) ? "first" : "after" };
}

const hasPagesInside = (id: string) => childrenOf(usePages.getState().pages, id).length > 0;
const isOpen = (id: string) => Boolean(useUi.getState().expanded[id]);

function place(id: string, drop: Drop) {
  const { pages, movePage } = usePages.getState();
  if (drop.id === null) return movePage(id, null);
  const over = pages[drop.id];
  if (!over || isTrashed(pages, over.id)) return; // gone while it was dragged, from another device
  if (drop.zone === "inside" || drop.zone === "first") {
    movePage(id, over.id, drop.zone === "first" ? 0 : undefined);
    useUi.getState().expandMany([over.id]);
    return;
  }
  const siblings = childrenOf(pages, over.parent_id).filter((p) => p.id !== id);
  movePage(id, over.parent_id, siblings.indexOf(over) + (drop.zone === "after" ? 1 : 0));
}

/** The click that ends a drag isn't a click on the page under the pointer. */
function swallowClick() {
  const stop = (ev: Event) => {
    ev.stopPropagation();
    ev.preventDefault();
  };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }));
}

function scrollParent(el: HTMLElement) {
  for (let n = el.parentElement; n; n = n.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(n).overflowY)) return n;
  }
  return null;
}

/** The line that shows where a dragged page goes, along the top or bottom of a row. */
export function DropLine({ edge, indent }: { edge: "top" | "bottom"; indent: number }) {
  return (
    <div
      className={`pointer-events-none absolute right-1 h-0.5 rounded-full bg-accent ${edge === "top" ? "-top-px" : "-bottom-px"}`}
      style={{ left: indent }}
    />
  );
}

/** Below the last page while dragging: dropped there, a page goes to the end of the top level. */
export function TreeDropEnd({ indent }: { indent: number }) {
  const dragging = useTreeDrag((s) => s.dragging !== null);
  const here = useTreeDrag((s) => s.drop?.zone === "end");
  if (!dragging) return null;
  return <div data-tree-end className="relative h-8">{here && <DropLine edge="top" indent={indent} />}</div>;
}

/** The page being dragged, following the pointer: beside a mouse, above a finger. */
export function TreeDragPreview() {
  const dragging = useTreeDrag((s) => s.dragging);
  const at = useTreeDrag((s) => s.at);
  const page = usePages((s) => (dragging ? s.pages[dragging] : undefined));
  if (!page) return null;
  return createPortal(
    <div
      className="pointer-events-none fixed z-[60] flex h-[30px] max-w-[240px] items-center gap-1.5 rounded-md bg-pop px-2 text-[14px] text-ink shadow-pop"
      style={{ left: at.touch ? at.x - 24 : at.x + 14, top: at.touch ? at.y - 56 : at.y + 6 }}
    >
      <span className="flex w-5 shrink-0 justify-center text-[15px] leading-none">
        {page.icon || <FileText size={16} className="text-faint" strokeWidth={1.75} />}
      </span>
      <span className="truncate">{displayTitle(page.title)}</span>
    </div>,
    document.body,
  );
}
