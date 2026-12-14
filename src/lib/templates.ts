import type { BlockNoteEditor, PartialBlock } from "@blocknote/core";
import type { Block, Page } from "./types";
import { blocksToText } from "./text";
import { isTrashed, usePages } from "../store/pages";

/**
 * Templates: pages that new pages start from. A template is a top-level page with `is_template`
 * set, kept out of the page tree. Using one copies its icon, title and content into a blank page,
 * filling in two placeholders:
 *
 *   {{today}}  today's date, written out ("14 December 2026" in the reader's own date order)
 *   {{title}}  the new page's title
 *
 * Margin also comes with a few built-in templates (STARTERS), which live here and not in anyone's
 * account.
 */

/** What a page can start from: one of your templates, or a built-in one. */
export type TemplateSource = { key: string; name: string; title: string; icon: string | null; content: Block[] };

const TOKEN = /\{\{\s*(today|title)\s*\}\}/gi;

export function todayText(d = new Date()) {
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long", year: "numeric" }).format(d);
}

type Values = { today: string; title: string };

export function fillText(text: string, values: Values) {
  return text.replace(TOKEN, (_, name: string) => (name.toLowerCase() === "today" ? values.today : values.title));
}

/**
 * A copy of these blocks for a new page: placeholders filled in, and without block ids, so the
 * editor gives the copy ids of its own.
 */
export function copyBlocks(blocks: Block[], values?: Values): Block[] {
  const inline = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(inline);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) out[k] = inline(v);
    if (values && out.type === "text" && typeof out.text === "string") out.text = fillText(out.text, values);
    return out;
  };
  return blocks.map(({ id: _id, content, children, ...rest }) => ({
    ...(inline(rest) as Block),
    ...(content !== undefined ? { content: inline(content) } : {}),
    ...(children ? { children: copyBlocks(children, values) } : {}),
  }));
}

/** Your templates, most recently edited first. */
export function templatesOf(pages: Record<string, Page>): Page[] {
  return Object.values(pages)
    .filter((p) => p.is_template && !isTrashed(pages, p.id))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export const fromPage = (p: Page): TemplateSource => ({
  key: p.id,
  name: p.title,
  title: p.title,
  icon: p.icon,
  content: p.content ?? [],
});

/** Keep a copy of this page as a template. The page itself stays as it is. Returns the template's id. */
export function saveAsTemplate(pageId: string): string | null {
  const s = usePages.getState();
  const p = s.pages[pageId];
  if (!p) return null;
  const content = copyBlocks(p.content ?? []);
  return s.createPage(null, { title: p.title, icon: p.icon, content, search_text: blocksToText(content), is_template: true });
}

/**
 * Start a blank page from a template: its icon and title (where the page has none yet) and its
 * content. With the page's editor, the content goes in as an edit to it, so on a page others have
 * open it reaches them like typing does.
 */
export function applyTemplate(pageId: string, t: TemplateSource, editor?: BlockNoteEditor<any, any, any> | null) {
  const s = usePages.getState();
  const page = s.pages[pageId];
  if (!page) return;
  const today = todayText();
  const title = page.title.trim() ? page.title : fillText(t.title, { today, title: "" }).trim();
  const patch: Partial<Page> = {};
  if (title !== page.title) patch.title = title;
  if (!page.icon && t.icon) patch.icon = t.icon;
  if (Object.keys(patch).length) s.updatePage(pageId, patch);

  const blocks = copyBlocks(t.content, { today, title });
  if (!blocks.length) return;
  if (editor) {
    editor.replaceBlocks(editor.document, blocks as unknown as PartialBlock<any, any, any>[]);
  } else {
    s.setContent(pageId, blocks);
  }
}

// Built-in templates -------------------------------------------------------------------------------

const text = (t: string) => (t ? [{ type: "text", text: t, styles: {} }] : []);
const p = (t = ""): Block => ({ type: "paragraph", props: {}, content: text(t), children: [] });
const h = (t: string): Block => ({ type: "heading", props: { level: 2 }, content: text(t), children: [] });
const bullet = (t = ""): Block => ({ type: "bulletListItem", props: {}, content: text(t), children: [] });
const numbered = (t = ""): Block => ({ type: "numberedListItem", props: {}, content: text(t), children: [] });
const todo = (t = ""): Block => ({ type: "checkListItem", props: { checked: false }, content: text(t), children: [] });

export const STARTERS: TemplateSource[] = [
  {
    key: "starter:meeting",
    name: "Meeting notes",
    title: "Meeting notes",
    icon: "🗒️",
    content: [p("Date: {{today}}"), p("Attendees: "), h("Agenda"), bullet(), h("Notes"), bullet(), h("Action items"), todo()],
  },
  {
    key: "starter:project",
    name: "Project brief",
    title: "Project brief",
    icon: "🎯",
    content: [
      p("Started {{today}}"),
      h("Goal"),
      p(),
      h("Background"),
      p(),
      h("In scope"),
      bullet(),
      h("Not in scope"),
      bullet(),
      h("Milestones"),
      todo(),
      h("Open questions"),
      bullet(),
    ],
  },
  {
    key: "starter:week",
    name: "Weekly plan",
    title: "Week of {{today}}",
    icon: "🗓️",
    content: [h("Top 3"), numbered(), numbered(), numbered(), h("This week"), todo(), h("Carry over"), bullet(), h("Notes"), p()],
  },
  {
    key: "starter:journal",
    name: "Daily journal",
    title: "{{today}}",
    icon: "📔",
    content: [h("Today"), bullet(), h("Notes"), p(), h("Grateful for"), bullet(), h("Tomorrow"), todo()],
  },
];
