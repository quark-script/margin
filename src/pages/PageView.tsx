import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { FileText, LayoutTemplate, Plus, RotateCcw, Smile, Star, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { BlockNoteEditor } from "@blocknote/core";
import { ancestorsOf, childrenOf, isTrashed, useIsLocal, usePages } from "../store/pages";
import { useAuth } from "../store/auth";
import { useUi } from "../store/ui";
import { useTheme } from "../lib/theme";
import { displayTitle } from "../lib/text";
import { backlinksTo } from "../lib/links";
import { EmojiPicker, randomEmoji } from "../components/EmojiPicker";
import { IconButton, Popover } from "../components/Menu";
import { PageMenu } from "../components/PageTree";
import { TopBar } from "../components/TopBar";
import { EditorBoundary } from "../components/EditorBoundary";
import { ShareMenu } from "../components/ShareMenu";
import { invitesCovering, shareCovering, useShares } from "../store/shares";
import { supabase } from "../lib/supabase";
import { SharedPage } from "./SharedView";
import { usePresence } from "../lib/usePresence";
import { collabUser, useLiveDoc, useLivePeople, withLivePeople } from "../lib/useLiveDoc";
import type { Block } from "../lib/types";
import { Facepile } from "../components/Facepile";
import { TemplateStart } from "../components/TemplateStart";

const Editor = lazy(() => import("../components/Editor").then((m) => ({ default: m.Editor })));

export function PageView() {
  const { pageId = "" } = useParams();
  const page = usePages((s) => s.pages[pageId]);
  const loaded = usePages((s) => s.loaded);
  const status = usePages((s) => s.status);
  const syncOn = usePages((s) => s.syncOn);
  const trashed = usePages((s) => isTrashed(s.pages, pageId));
  const local = useIsLocal();
  const ancestors = usePages(useShallow((s) => ancestorsOf(s.pages, pageId)));
  const isDark = useTheme((s) => s.isDark);
  const expandMany = useUi((s) => s.expandMany);
  const editorRef = useRef<BlockNoteEditor | null>(null);
  // The editor once it's ready, and for which page: "Start from a template" puts content into it.
  const [ready, setReady] = useState<{ key: string; editor: BlockNoteEditor } | null>(null);
  const hasKids = usePages((s) => childrenOf(s.pages, pageId).length > 0);
  // Enter in the title before the lazy editor has loaded: focus the body once it's ready.
  const focusBodyWhenReady = useRef(false);
  // The page not on this device that's open here (see below).
  const [otherOpen, setOtherOpen] = useState<string | null>(null);

  const focusBody = (ed: BlockNoteEditor) => {
    const first = ed.document[0];
    if (first) ed.setTextCursorPosition(first, "start");
    ed.focus();
  };

  useEffect(() => {
    if (ancestors.length) expandMany(ancestors.map((a) => a.id));
  }, [ancestors, expandMany]);

  useEffect(() => {
    document.title = page ? `${page.icon ? page.icon + " " : ""}${displayTitle(page.title)}` : "Margin";
    if (page) {
      try {
        localStorage.setItem("lastPage", page.id);
      } catch {
        /* ignore */
      }
    }
  }, [page?.title, page?.icon, page?.id, page]);

  // Signed in, the body is the page's document: edited together with your other devices, and
  // with whoever the page is shared with. Without an account, it's the page's content.
  const session = useAuth((s) => s.session);
  const live = useLiveDoc(!local && page ? pageId : null, { kind: "own", content: page?.content ?? [], canEdit: true });
  const user = useMemo(() => collabUser(session), [session]);
  const collab = useMemo(
    () => (live.view ? { fragment: live.view.fragment, awareness: live.view.awareness, user } : undefined),
    [live.view, user],
  );
  const livePeople = useLivePeople(live.view?.awareness ?? null, session?.user.id ?? null);

  // Shared by invite or by link: who else is here, and who opened it before.
  const pages = usePages((s) => s.pages);
  const members = useShares((s) => s.members);
  const links = useShares((s) => s.shares);
  const shared = Boolean(invitesCovering(pages, members, pageId) || shareCovering(pages, links, pageId));
  const presence = usePresence(pageId, !local && !trashed && Boolean(page) && shared);
  const people = useMemo(() => withLivePeople(presence.people, livePeople), [presence.people, livePeople]);

  const onChange = useCallback(
    (blocks: Block[]) =>
      local ? usePages.getState().setContent(pageId, blocks) : usePages.getState().setLocalContent(pageId, blocks),
    [pageId, local],
  );

  if (!loaded) return <PageSkeleton />;

  // Not on this device: one of ours that it doesn't sync, or someone else's shared with us (an
  // invite, or anyone with the link). Once open, it stays open while this device syncs (every 30
  // seconds while edits wait, and on coming back to the tab): closing it would throw whoever is
  // typing in it back to the top, without their cursor.
  if (!page) {
    if (status === "syncing" && otherOpen !== pageId) return <PageSkeleton />;
    if (otherOpen !== pageId) setOtherOpen(pageId);
    if (!syncOn && !local) return <NotSyncedHere pageId={pageId} />;
    return <SharedPage pageId={pageId} />;
  }

  const editable = !trashed && (local || Boolean(live.view?.canEdit));
  const editorKey = `${page.id}:${live.view?.version ?? 0}`;

  return (
    <div className="flex h-full flex-col">
      <TopBar
        crumbs={[...ancestors, page].map((p) => ({ id: p.id, icon: p.icon, title: displayTitle(p.title) }))}
        right={
          <>
            <Facepile people={people} ownerView={presence.ownerView} seesViews={presence.seesViews} />
            {!trashed && !local && !page.is_template && <ShareMenu pageId={page.id} />}
            {!trashed && !page.is_template && (
              <IconButton
                label={page.is_favorite ? "Remove from favorites" : "Add to favorites"}
                onClick={() => usePages.getState().updatePage(page.id, { is_favorite: !page.is_favorite })}
              >
                <Star
                  size={16}
                  className={page.is_favorite ? "fill-[#E6B422] text-[#E6B422]" : ""}
                  strokeWidth={1.75}
                />
              </IconButton>
            )}
            <PageMenu id={page.id} align="end" />
          </>
        }
      />

      {trashed && <TrashedBanner pageId={page.id} archivedSelf={page.is_archived} />}
      {!trashed && page.is_template && <TemplateBanner />}

      <div className="min-h-0 flex-1 overflow-y-auto" id="page-scroll">
        <article className="mx-auto w-full max-w-[760px] px-5 pb-[40vh] pt-10 sm:px-14 sm:pt-16">
          <PageHeader
            key={page.id}
            pageId={page.id}
            readOnly={trashed}
            onEnter={() => {
              if (editorRef.current) return focusBody(editorRef.current);
              focusBodyWhenReady.current = true;
              (document.activeElement as HTMLElement | null)?.blur();
            }}
          />
          <div className="mt-2 sm:-mx-[54px]">
            {live.failed && (
              <p className="mb-2 text-[13px] text-danger sm:px-[54px]">
                This page couldn't open for editing. Reload Margin to try again.
              </p>
            )}
            {!local && !live.view && !live.failed ? (
              <div className="h-7 sm:px-[54px]" />
            ) : (
              <EditorBoundary key={`${page.id}:${live.view?.version ?? 0}`} fallbackText={page.search_text}>
                <Suspense fallback={<div className="h-7 sm:px-[54px]" />}>
                  <Editor
                    key={`${page.id}:${live.view?.version ?? 0}`}
                    pageId={page.id}
                    initialContent={page.content}
                    collab={collab}
                    isDark={isDark}
                    editable={editable}
                    onChange={onChange}
                    onReady={(ed) => {
                      editorRef.current = ed;
                      setReady({ key: editorKey, editor: ed });
                      if (focusBodyWhenReady.current) {
                        focusBodyWhenReady.current = false;
                        focusBody(ed);
                      }
                    }}
                  />
                </Suspense>
              </EditorBoundary>
            )}
          </div>
          {editable && !page.is_template && !hasKids && ready?.key === editorKey && isBlank(page.content) && (
            <TemplateStart pageId={page.id} editor={ready.editor} />
          )}
          {!trashed && !page.is_template && <SubPages pageId={page.id} />}
          {!page.is_template && <Backlinks pageId={page.id} />}
        </article>
      </div>
    </div>
  );
}

function TemplateBanner() {
  return (
    <div role="note" className="flex items-start gap-2 border-b border-line bg-side px-5 py-2 text-[13px] text-muted sm:px-14">
      <LayoutTemplate size={15} className="mt-0.5 shrink-0" />
      <span>
        This is a template. Blank pages can start from it, with {"{{today}}"} and {"{{title}}"} filled in with the date and
        the new page's title.
      </span>
    </div>
  );
}

function PageHeader({ pageId, readOnly, onEnter }: { pageId: string; readOnly: boolean; onEnter: () => void }) {
  const page = usePages((s) => s.pages[pageId]);
  const updatePage = usePages((s) => s.updatePage);
  const ta = useRef<HTMLTextAreaElement>(null);
  const iconBtn = useRef<HTMLButtonElement>(null);
  const addIconBtn = useRef<HTMLButtonElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [value, setValue] = useState(page?.title ?? "");
  const closePicker = useCallback(() => setPickerOpen(false), []);

  // Pick up title changes from other devices while this field isn't focused.
  useEffect(() => {
    if (page && document.activeElement !== ta.current) setValue(page.title);
  }, [page?.title, page]);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = el.scrollHeight + "px";
  }, [value]);

  // New, empty pages open with the cursor in the title.
  useEffect(() => {
    if (page && !page.title && isBlank(page.content) && !readOnly) ta.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!page) return null;

  const pick = (e: string | null) => {
    updatePage(pageId, { icon: e });
    setPickerOpen(false);
  };

  return (
    <header className="group/header">
      {page.icon ? (
        <button
          ref={iconBtn}
          onClick={() => !readOnly && setPickerOpen(true)}
          className="-ml-1 mb-2 flex h-[72px] w-[72px] items-center justify-center rounded-lg text-[56px] leading-none hover:bg-hover"
          aria-label="Change icon"
        >
          {page.icon}
        </button>
      ) : (
        !readOnly && (
          <div className="mb-1 flex h-7 items-center opacity-0 transition-opacity group-hover/header:opacity-100 focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100">
            <button
              ref={addIconBtn}
              onClick={() => updatePage(pageId, { icon: randomEmoji() })}
              onContextMenu={(e) => {
                e.preventDefault();
                setPickerOpen(true);
              }}
              className="-ml-1.5 flex h-7 items-center gap-1.5 rounded-md px-1.5 text-[13px] text-muted hover:bg-hover"
            >
              <Smile size={15} /> Add icon
            </button>
          </div>
        )
      )}
      <Popover anchor={iconBtn.current ?? addIconBtn.current} open={pickerOpen} onClose={closePicker} width={316}>
        <EmojiPicker onPick={pick} onRemove={page.icon ? () => pick(null) : undefined} />
      </Popover>

      <textarea
        ref={ta}
        rows={1}
        value={value}
        readOnly={readOnly}
        placeholder="Untitled"
        aria-label="Page title"
        onChange={(e) => {
          const v = e.target.value.replace(/\n/g, " ");
          setValue(v);
          updatePage(pageId, { title: v });
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || (e.key === "ArrowDown" && ta.current?.selectionStart === value.length)) {
            e.preventDefault();
            onEnter();
          }
        }}
        className="page-title block w-full resize-none overflow-hidden bg-transparent text-ink outline-none placeholder:text-faint/70"
      />
    </header>
  );
}

/** Nothing written yet: no blocks, or one empty paragraph (how an empty document reads). */
function isBlank(content: Block[]) {
  return content.every((b) => (b.type ?? "paragraph") === "paragraph" && !b.children?.length && !(Array.isArray(b.content) && b.content.length));
}

function SubPages({ pageId }: { pageId: string }) {
  const kids = usePages(useShallow((s) => childrenOf(s.pages, pageId)));
  const navigate = useNavigate();
  const expandMany = useUi((s) => s.expandMany);
  const add = () => {
    const id = usePages.getState().createPage(pageId);
    expandMany([pageId]);
    navigate(`/p/${id}`);
  };
  return (
    <section className="mt-10 border-t border-line pt-4">
      {kids.length > 0 && (
        <ul className="mb-1">
          {kids.map((k) => (
            <li key={k.id}>
              <Link
                to={`/p/${k.id}`}
                className="-mx-2 flex h-9 items-center gap-2 rounded-md px-2 text-[15px] hover:bg-hover"
              >
                <span className="flex w-5 justify-center text-[16px] leading-none">
                  {k.icon || <FileText size={17} className="text-faint" strokeWidth={1.75} />}
                </span>
                <span className="truncate underline decoration-line underline-offset-4">{displayTitle(k.title)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <button
        onClick={add}
        className="-mx-2 flex h-9 items-center gap-2 rounded-md px-2 text-[14px] text-muted hover:bg-hover hover:text-ink"
      >
        <Plus size={16} /> Add a page inside
      </button>
    </section>
  );
}

function Backlinks({ pageId }: { pageId: string }) {
  const links = usePages(useShallow((s) => backlinksTo(s.pages, pageId).filter((p) => !isTrashed(s.pages, p.id))));
  if (!links.length) return null;
  return (
    <section className="mt-8">
      <h2 className="mb-1 text-[13px] font-medium text-muted">Linked from</h2>
      <ul>
        {links.map((p) => (
          <li key={p.id}>
            <Link to={`/p/${p.id}`} className="-mx-2 flex h-9 items-center gap-2 rounded-md px-2 text-[15px] hover:bg-hover">
              <span className="flex w-5 justify-center text-[16px] leading-none">
                {p.icon || <FileText size={17} className="text-faint" strokeWidth={1.75} />}
              </span>
              <span className="truncate">{displayTitle(p.title)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function TrashedBanner({ pageId, archivedSelf }: { pageId: string; archivedSelf: boolean }) {
  const navigate = useNavigate();
  const { restorePage, deleteForever } = usePages.getState();
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 bg-danger px-4 py-2 text-[14px] text-white">
      <span>{archivedSelf ? "This page is in trash." : "A page above this one is in trash."}</span>
      {archivedSelf && (
        <span className="flex gap-2">
          <button
            onClick={() => restorePage(pageId)}
            className="flex items-center gap-1.5 rounded-md border border-white/50 px-2 py-0.5 hover:bg-white/15"
          >
            <RotateCcw size={13} /> Restore page
          </button>
          <button
            onClick={() => {
              deleteForever(pageId);
              navigate("/");
            }}
            className="flex items-center gap-1.5 rounded-md border border-white/50 px-2 py-0.5 hover:bg-white/15"
          >
            <Trash2 size={13} /> Delete forever
          </button>
        </span>
      )}
    </div>
  );
}

/**
 * With "Sync all pages" off, one of your own pages can be in your account without being on this
 * device: an AI app wrote it, or another device synced it. Say so, instead of "no access".
 */
function NotSyncedHere({ pageId }: { pageId: string }) {
  const [own, setOwn] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    setOwn(null);
    void supabase
      .from("pages")
      .select("id")
      .eq("id", pageId)
      .maybeSingle()
      .then(({ data }) => alive && setOwn(Boolean(data)));
    return () => {
      alive = false;
    };
  }, [pageId]);

  if (own === null) return <PageSkeleton />;
  if (!own) return <SharedPage pageId={pageId} />;
  return (
    <div className="flex h-full flex-col">
      <TopBar crumbs={null} />
      <main className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <p className="max-w-[420px] text-[15px] text-ink">This page is in your account, but not on this device</p>
        <p className="max-w-[420px] text-[14px] text-muted">
          Sync all pages is off here, so only pages you share show up. Turn it on to have all your pages here, including the
          ones your AI apps write.
        </p>
        <button
          onClick={() => usePages.getState().setSyncOn(true)}
          className="mt-2 h-9 rounded-md bg-ink px-3.5 text-[14px] font-medium text-paper hover:opacity-90"
        >
          Sync all pages
        </button>
      </main>
    </div>
  );
}

function PageSkeleton() {
  return (
    <div className="mx-auto w-full max-w-[760px] px-5 pt-24 sm:px-14">
      <div className="h-9 w-2/3 animate-pulse rounded-md bg-hover" />
      <div className="mt-6 space-y-3">
        <div className="h-4 w-full animate-pulse rounded bg-hover" />
        <div className="h-4 w-5/6 animate-pulse rounded bg-hover" />
        <div className="h-4 w-4/6 animate-pulse rounded bg-hover" />
      </div>
    </div>
  );
}
