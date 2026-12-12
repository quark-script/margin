import { BlockNoteSchema, createInlineContentSpec, defaultInlineContentSpecs } from "@blocknote/core";
import type { Block } from "./types.js";

// Shared by the app and the MCP server (api/): relative imports carry .js, as Node needs them.

/** A link to another page, stored by id. The editor draws it (src/components/PageLink.tsx). */
export const pageLinkConfig = {
  type: "pageLink" as const,
  propSchema: { pageId: { default: "" } },
  content: "none" as const,
};

/**
 * A page's blocks and inline content, without how the editor draws them: to convert a page
 * between its document and its blocks, in the app or on the server. The same names and
 * attributes as the editor's schema (src/lib/editorSchema.ts), so both build the same document.
 */
export const blockSchema = BlockNoteSchema.create({
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    // Never drawn: nothing here is shown on screen.
    pageLink: createInlineContentSpec(pageLinkConfig, { render: () => ({ dom: document.createElement("span") }) }),
  },
});

/**
 * Content written by a newer version of the app can contain block or inline types this
 * version doesn't know, and the editor refuses to open such a document. Show unknown blocks
 * as paragraphs and unknown inline content as text instead.
 */
export function toKnownContent(blocks: Block[]): Block[] {
  const blockTypes = new Set(Object.keys(blockSchema.blockSchema));
  const inlineTypes = new Set([...Object.keys(blockSchema.inlineContentSchema), "text", "link"]);
  const inline = (c: unknown): unknown => {
    if (!Array.isArray(c)) return c;
    return c.map((n) => {
      const node = n as { type?: string; text?: string; content?: unknown };
      if (!node || typeof node !== "object" || inlineTypes.has(node.type ?? "")) return n;
      return { type: "text", text: typeof node.text === "string" ? node.text : "", styles: {} };
    });
  };
  return blocks.map((b) => {
    const known = blockTypes.has(b.type ?? "paragraph");
    const content = Array.isArray(b.content) ? inline(b.content) : known ? b.content : undefined;
    return {
      ...b,
      ...(known ? {} : { type: "paragraph", props: {} }),
      content,
      children: b.children ? toKnownContent(b.children) : b.children,
    } as Block;
  });
}
