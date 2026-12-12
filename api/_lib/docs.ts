import * as Y from "yjs";
import { alignBlocks, applyBlocks, docToBlocks } from "../../src/lib/docs/convert.js";
import { blocksToText } from "../../src/lib/text.js";
import type { Block } from "../../src/lib/types.js";
import type { DocUpdate, Store } from "./store.js";

// Pages are edited together: once a page has a document, its body changes
// only through it, so the people typing in it keep what they type. The app's own converter
// (src/lib/docs/convert.ts) builds and reads documents here too, so both make the same ones.

/** The server refused a content change: the page has a document now. */
export const MDOC1 = "MDOC1";

const searchText = (blocks: Block[]) => blocksToText(blocks).slice(0, 20000);
const fromB64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const toB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

function build(updates: DocUpdate[]) {
  const doc = new Y.Doc();
  doc.transact(() => {
    for (const u of [...updates].sort((a, b) => a.seq - b.seq)) Y.applyUpdate(doc, fromB64(u.data));
  });
  return doc;
}

/** A page's body from its document's updates. */
export function bodyOf(updates: DocUpdate[]): Block[] {
  const doc = build(updates);
  try {
    return docToBlocks(doc);
  } finally {
    doc.destroy();
  }
}

/** Someone stored an update between ours and the one we started from: catch up and write the readable copy. */
async function catchUp(store: Store, id: string, doc: Y.Doc, after: number) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const more = await store.docPull(id, after);
    if (!more?.seed_hash) return;
    doc.transact(() => {
      for (const u of more.updates) Y.applyUpdate(doc, fromB64(u.data));
    });
    after = more.last_seq;
    if (more.mirror_seq >= more.last_seq) return;
    const content = docToBlocks(doc);
    if ((await store.docMirror(id, more.last_seq, content, searchText(content))).ok) return;
  }
  // Still changing: whoever stores next writes it.
}

/**
 * Change a page's body. With a document, as an update to it: only what changed goes in, so
 * whoever is typing elsewhere in the page keeps their edit, and the readable copy follows.
 * Without one, in the page's row. False when the page isn't there any more.
 */
export async function changeBody(store: Store, id: string, change: (current: Block[]) => Block[]): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const pulled = await store.docPull(id, 0);
    if (!pulled) return false;
    if (!pulled.seed_hash) {
      const page = await store.page(id);
      if (!page) return false;
      const blocks = change(page.content ?? []);
      try {
        await store.updatePage(id, { content: blocks, search_text: searchText(blocks) });
        return true;
      } catch (e) {
        if ((e as { code?: string }).code === MDOC1) continue; // it just got one: go through it
        throw e;
      }
    }
    const doc = build(pulled.updates);
    try {
      const current = docToBlocks(doc);
      let changed = false;
      doc.on("update", () => (changed = true));
      const before = Y.encodeStateVector(doc);
      applyBlocks(doc, alignBlocks(current, change(current)), null);
      if (!changed) return true;
      const content = docToBlocks(doc);
      const update = toB64(Y.encodeStateAsUpdate(doc, before));
      const r = await store.docPush(id, update, pulled.last_seq, content, searchText(content));
      if (r.missing) continue; // its document went away meanwhile
      if (!r.mirrored) await catchUp(store, id, doc, pulled.last_seq);
      return true;
    } finally {
      doc.destroy();
    }
  }
  throw new Error("The page kept changing while it was being saved.");
}
