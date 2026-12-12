import { delMany, get as idbGet, keys as idbKeys } from "idb-keyval";

/**
 * Where this device keeps the documents of pages (see engine.ts), without loading Yjs: the page
 * store needs to know which pages have one, and which hold edits the server hasn't got.
 */

/** A page's document on this device: the last server update merged, and edits not yet sent. */
export type DocEntry = { seq: number; dirty?: true; kind?: "shared" };
export type DocIndex = { entries: Record<string, DocEntry>; lastSync: string | null };

export const docKey = (uid: string, pageId: string) => `doc:${uid}:${pageId}`;
export const docIndexKey = (uid: string) => `docs:${uid}`;

export async function readDocIndex(uid: string): Promise<DocIndex> {
  const saved = await idbGet<DocIndex>(docIndexKey(uid)).catch(() => undefined);
  return { entries: saved?.entries ?? {}, lastSync: saved?.lastSync ?? null };
}

export const hasDirtyDocs = (index: DocIndex) => Object.values(index.entries).some((e) => e.dirty);

/** Remove every document this device keeps for an account. */
export async function deleteDocsOf(uid: string) {
  const prefix = `doc:${uid}:`;
  const all = (await idbKeys()).map(String).filter((k) => k.startsWith(prefix));
  await delMany([...all, docIndexKey(uid)]);
}
