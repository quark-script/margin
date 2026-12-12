import { useRef, useState } from "react";
import type { Face } from "../lib/useLiveDoc";
import { goToPerson } from "../lib/cursors";
import { timeAgo } from "../lib/text";
import { Popover } from "./Menu";

const SHOWN = 3;

const nameOf = (p: Face) => p.name ?? p.email ?? "Someone";
/** Instead of an email address, for someone who came through "Anyone with the link". */
const LINK = "Through the link";
function status(p: Face) {
  if (p.editing) return "Editing now";
  if (p.here) return "Here now";
  if (!p.last_seen_at) return "";
  return `Viewed ${timeAgo(p.last_seen_at)}${p.visits && p.visits > 1 ? `, ${p.visits} visits` : ""}`;
}

function Avatar({ person }: { person: Face }) {
  const [failed, setFailed] = useState(false);
  return person.avatar && !failed ? (
    <img
      src={person.avatar}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="h-full w-full rounded-full object-cover"
    />
  ) : (
    <span className="flex h-full w-full items-center justify-center rounded-full bg-press text-[11px] font-semibold text-ink">
      {nameOf(person).trim().charAt(0).toUpperCase()}
    </span>
  );
}

/**
 * Who is on a page: people here now in full, and for its owner and people with full access, who
 * opened it before, faded. Hover a face for who it is. Someone typing has a ring in their cursor's
 * color: click them to go to where they are in the page. Click anyone else, or the count, for the list.
 */
export function Facepile({ people, ownerView, seesViews }: { people: Face[]; ownerView: boolean; seesViews: boolean }) {
  const pile = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  if (!people.length) return null;

  const here = people.filter((p) => p.here);
  const before = people.filter((p) => !p.here);
  const shown = people.slice(0, SHOWN);
  const more = people.length - shown.length;
  const label = here.length
    ? `${here.length === 1 ? nameOf(here[0]) : `${here.length} people`} on this page now`
    : "People who viewed this page";

  /** To where they're typing; the list if they aren't, or their cursor isn't in the page's text. */
  const pick = (p: Face) => {
    if (p.editing && goToPerson(p.id)) setOpen(false);
    else setOpen((v) => !v);
  };

  const row = (p: Face) => (
    <>
      <span className={`h-7 w-7 shrink-0 ${p.here ? "" : "opacity-60"}`}>
        <Avatar person={p} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] text-ink">
          {nameOf(p)}
          {p.owner && <span className="text-muted"> (owner)</span>}
        </span>
        <span className="block truncate text-[12px] text-muted">
          {[p.email ?? (p.via_link ? LINK : null), status(p)].filter(Boolean).join(" · ")}
        </span>
      </span>
    </>
  );

  const list = (title: string, group: Face[]) => (
    <section className="py-1">
      <h3 className="px-3 pb-1 pt-1.5 text-[12px] font-medium text-muted">{title}</h3>
      <ul>
        {group.map((p) => (
          <li key={p.id}>
            {p.editing ? (
              <button
                onClick={() => goToPerson(p.id) && setOpen(false)}
                className="flex w-full items-center gap-2.5 rounded-md px-3 py-1.5 text-left hover:bg-hover"
              >
                {row(p)}
                <span className="sr-only">: go to where they're typing</span>
              </button>
            ) : (
              <div className="flex items-center gap-2.5 px-3 py-1.5">{row(p)}</div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );

  return (
    <>
      <div ref={pile} role="group" aria-label={label} className="flex h-8 shrink-0 items-center gap-1 px-1">
        <span className="flex -space-x-1.5">
          {shown.map((p) => (
            <button
              key={p.id}
              aria-label={
                p.editing
                  ? `Go to where ${nameOf(p)} is typing`
                  : [nameOf(p), status(p), p.via_link && LINK.toLowerCase()].filter(Boolean).join(", ")
              }
              aria-haspopup={p.editing ? undefined : "menu"}
              aria-expanded={p.editing ? undefined : open}
              onClick={() => pick(p)}
              // Round when focused too: the focus outline's own rule (index.css) would square it.
              style={{ borderRadius: 9999, ...(p.editing && p.color ? { boxShadow: `0 0 0 2px ${p.color}` } : {}) }}
              className="group relative h-6 w-6 bg-paper ring-2 ring-paper hover:z-10"
            >
              <span className={`block h-full w-full ${p.here ? "" : "opacity-40 grayscale"}`}>
                <Avatar person={p} />
              </span>
              <span
                role="presentation"
                className="pointer-events-none absolute right-0 top-full z-50 mt-2 hidden w-max max-w-[240px] rounded-lg bg-pop px-3 py-2 text-left shadow-pop group-hover:block group-focus-visible:block"
              >
                <span className="block truncate text-[13px] font-medium text-ink">{nameOf(p)}</span>
                {(p.email || p.via_link) && <span className="block truncate text-[12px] text-muted">{p.email ?? LINK}</span>}
                <span className="block text-[12px] text-muted">{status(p)}</span>
              </span>
            </button>
          ))}
        </span>
        {more > 0 && (
          <button
            aria-label={`${more} more`}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="h-6 rounded-md px-1 text-[12px] text-muted hover:bg-hover hover:text-ink"
          >
            +{more}
          </button>
        )}
      </div>
      <Popover anchor={pile.current} open={open} onClose={() => setOpen(false)} align="end" width={280}>
        <div className="py-1">
          {here.length > 0 && list("Here now", here)}
          {before.length > 0 && list("Viewed this page", before)}
          {seesViews && (before.length > 0 || here.some((p) => p.via_link)) && (
            <p className="px-3 pb-2 pt-1 text-[12px] text-faint">
              Only {ownerView ? "you" : "the owner"} and people with full access see who viewed this page.
            </p>
          )}
        </div>
      </Popover>
    </>
  );
}
