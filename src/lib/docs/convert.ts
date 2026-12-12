import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { _blocksToProsemirrorNode, yXmlFragmentToBlocks } from "@blocknote/core/yjs";
import { updateYFragment } from "y-prosemirror";
import { blockSchema, toKnownContent } from "../blockSchema.js";
import { blocksToText } from "../text.js";
import type { Block } from "../types.js";
import { hash128 } from "./hash.js";

/**
 * Between a page's document (Yjs) and its content (the editor's blocks), in the app and on the
 * MCP server (api/; relative imports carry .js, as Node needs them). Loaded on demand in the
 * app: it brings BlockNote along.
 */

/** Where the body lives in a page's document. */
export const FRAGMENT = "prosemirror";

let headless: BlockNoteEditor<any, any, any> | null = null;
// Never mounted, so it only converts.
const editor = () => (headless ??= BlockNoteEditor.create({ schema: blockSchema }) as unknown as BlockNoteEditor<any, any, any>);

type PmNode = ReturnType<typeof _blocksToProsemirrorNode>;

/** Blocks this version can't build (from a newer version, or damaged) become paragraphs of their text. */
function toPm(blocks: Block[]): PmNode {
  const ed = editor();
  try {
    return _blocksToProsemirrorNode(ed, blocks as never);
  } catch {
    const safe = blocks.map((b) => {
      try {
        _blocksToProsemirrorNode(ed, [b] as never);
        return b;
      } catch {
        return { id: b.id, type: "paragraph", content: blocksToText([b]).replace(/\s+/g, " ") } as Block;
      }
    });
    return _blocksToProsemirrorNode(ed, safe as never);
  }
}

/** Make the document's body equal to this node, changing as little as it can. */
function write(doc: Y.Doc, node: PmNode, origin: unknown) {
  const fragment = doc.getXmlFragment(FRAGMENT);
  doc.transact(() => updateYFragment(doc, fragment, node, { mapping: new Map(), isOMark: new Map() }), origin);
}

export function docToBlocks(doc: Y.Doc): Block[] {
  return yXmlFragmentToBlocks(editor(), doc.getXmlFragment(FRAGMENT)) as unknown as Block[];
}

/**
 * Put these blocks in the document as a change of its own: unchanged blocks stay as they are, so
 * whoever is typing elsewhere in the page keeps their edits.
 */
export function applyBlocks(doc: Y.Doc, blocks: Block[], origin: unknown) {
  const known = toKnownContent(Array.isArray(blocks) ? blocks : []);
  write(doc, toPm(known.length ? known : [{ type: "paragraph" }]), origin);
}

/**
 * The content a page's first update is made from, the same on every device: blocks this
 * version knows, every block with an id (made from its place when missing or repeated), and an
 * empty page as one empty paragraph.
 */
export function seedBlocks(raw: Block[]): Block[] {
  const seen = new Set<string>();
  const fix = (bs: Block[], path: string): Block[] =>
    bs.map((b, i) => {
      let id = typeof b.id === "string" && b.id ? b.id : `seed-${path}${i}`;
      while (seen.has(id)) id += "-";
      seen.add(id);
      return { ...b, id, ...(Array.isArray(b.children) ? { children: fix(b.children, `${path}${i}-`) } : {}) };
    });
  const blocks = fix(toKnownContent(Array.isArray(raw) ? raw : []), "");
  return blocks.length ? blocks : [{ id: "initialBlockId", type: "paragraph" }];
}

/**
 * A page's first update, made from its content. Devices that make it from the same content make
 * the same bytes, so their documents merge as one: its client id comes from a hash of the
 * content, and so does `hash`, which tells first updates apart.
 */
export function makeSeed(raw: Block[]): { update: Uint8Array; hash: string } {
  const node = toPm(seedBlocks(raw));
  const build = (clientID: number) => {
    const doc = new Y.Doc();
    doc.clientID = clientID;
    write(doc, node, null);
    const update = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return update;
  };
  const [hash, client] = hash128(build(1));
  return { update: build(client || 1), hash };
}

/** Content in the form docToBlocks gives (every prop, ids as a first update gives them), to compare with. */
export function canonical(raw: Block[]): Block[] {
  const doc = new Y.Doc();
  write(doc, toPm(seedBlocks(raw)), null);
  const blocks = docToBlocks(doc);
  doc.destroy();
  return blocks;
}

/** The blocks a first update holds, in the form docToBlocks gives, to compare with. */
export function seedToBlocks(seed: Uint8Array): Block[] {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, seed);
  const blocks = docToBlocks(doc);
  doc.destroy();
  return blocks;
}

const same = (a: Block | undefined, b: Block | undefined) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Two copies of a page that grew apart from `base` without a shared document (edited offline on
 * a device that never had it): block by block, a change on either side is kept; a block both
 * changed keeps this device's (`local`), and the other stays in version history. Blocks are in
 * `remote`'s order, with blocks added here after the block they followed here.
 */
export function merge3(base: Block[], local: Block[], remote: Block[]): Block[] {
  const index = (bs: Block[]) => new Map(bs.filter((b) => b.id).map((b) => [b.id as string, b]));
  const B = index(base);
  const L = index(local);
  const R = index(remote);
  const out: Block[] = [];
  const placed = new Set<string>();
  for (const r of remote) {
    const id = r.id;
    if (!id) {
      out.push(r);
      continue;
    }
    const b = B.get(id);
    const l = L.get(id);
    if (!l) {
      if (b && same(b, r)) continue; // deleted here, untouched there
      out.push(r);
    } else {
      out.push(!b || !same(l, b) ? l : r);
    }
    placed.add(id);
  }
  local.forEach((l, i) => {
    const id = l.id;
    if (!id || placed.has(id)) return;
    const b = B.get(id);
    if (b && !R.has(id) && same(b, l)) return; // deleted there, untouched here
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.findIndex((x) => x.id && x.id === local[j].id);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    out.splice(at, 0, l);
    placed.add(id);
  });
  return out;
}

/**
 * A page's content written over its document as of a first update (`seed`): the change from
 * that content to this one, to merge into a document that grew from the same first update.
 */
export function changeSince(seed: Uint8Array, blocks: Block[]): Uint8Array {
  const fork = new Y.Doc();
  Y.applyUpdate(fork, seed);
  const before = Y.encodeStateVector(fork);
  // Blocks without ids get the ones the first update gave them, so only real changes are made.
  applyBlocks(fork, seedBlocks(blocks), null);
  const update = Y.encodeStateAsUpdate(fork, before);
  fork.destroy();
  return update;
}

/**
 * Blocks made afresh (parsed from Markdown, so every id is new) lined up with the page's own
 * blocks: one that didn't change becomes the page's own, and a changed one in the same place
 * with the same type keeps the page's id. Written into the document, only what changed changes,
 * so someone typing elsewhere in the page keeps their edit.
 */
export function alignBlocks(current: Block[], next: Block[]): Block[] {
  const sig = (b: Block): string => JSON.stringify({ ...b, id: undefined, children: (b.children ?? []).map(sig) });
  const cs = current.map(sig);
  const ns = next.map(sig);
  const n = cs.length;
  const m = ns.length;
  if (!n || !m || n * m > 2_500_000) return next; // nothing to line up, or too big to try
  // The longest run of unchanged blocks, in order.
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = cs[i] === ns[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const out: Block[] = [];
  let gapCurrent: Block[] = [];
  let gapNext: Block[] = [];
  // Between unchanged blocks: changed ones take the ids of the page's blocks there, in order.
  const closeGap = () => {
    gapNext.forEach((b, k) => {
      const was = gapCurrent[k];
      if (was?.id && was.type === b.type) out.push({ ...b, id: was.id, children: alignBlocks(was.children ?? [], b.children ?? []) });
      else out.push(b);
    });
    gapCurrent = [];
    gapNext = [];
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (cs[i] === ns[j]) {
      closeGap();
      out.push(current[i++]);
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) gapCurrent.push(current[i++]);
    else gapNext.push(next[j++]);
  }
  while (i < n) gapCurrent.push(current[i++]);
  while (j < m) gapNext.push(next[j++]);
  closeGap();
  return out;
}
