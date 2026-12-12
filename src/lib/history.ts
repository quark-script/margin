import { supabase } from "./supabase";
import type { Block } from "./types";
import { usePages } from "../store/pages";

/**
 * via: the AI app that made the version, if one did. editors: everyone else who wrote in it
 * (servers from before pages were edited together don't say).
 */
export type VersionRow = {
  id: number;
  title: string;
  saved_at: string;
  editor: string | null;
  editors?: string[];
  mine: boolean;
  via?: string | null;
};
export type Version = { title: string; icon: string | null; content: Block[] };

/** A page's versions, newest first (the owner, and people invited with edit access). */
export async function fetchHistory(pageId: string): Promise<VersionRow[]> {
  for (const fn of ["page_history_v3", "page_history_v2"]) {
    const res = await supabase.rpc(fn, { p_page_id: pageId });
    if (!res.error) return (res.data ?? []) as VersionRow[];
  }
  const { data, error } = await supabase.rpc("page_history", { p_page_id: pageId });
  if (error) throw error;
  return (data ?? []) as VersionRow[];
}

export async function fetchVersion(id: number): Promise<Version> {
  const { data, error } = await supabase.rpc("page_version", { p_id: id });
  if (error) throw error;
  if (!data) throw new Error("This version isn't available.");
  return data as Version;
}

/** Close the page's open version and put back the old title and icon; the old version comes back. */
async function restoreOnServer(versionId: number): Promise<Version> {
  const { data, error } = await supabase.rpc("doc_restore", { p_id: versionId });
  if (error) throw error;
  return data as Version;
}

/**
 * Restore a version. The page as it is now is saved first and closed as its own version, so the
 * restore can be undone: it shows up as a new version on top. The old content goes into the page's
 * document as an edit, so everyone on the page sees it at once.
 */
export async function restoreVersion(pageId: string, versionId: number) {
  await usePages.getState().sync();
  if (usePages.getState().dirty[pageId]) throw new Error("Your latest changes are still saving. Try again in a moment.");
  const docs = await import("./docs/engine");
  await docs.saveNow(pageId);
  const v = await restoreOnServer(versionId);
  usePages.getState().updatePage(pageId, { title: v.title, icon: v.icon });
  await docs.applyContent(pageId, v.content ?? []);
}

/** The same on a page you were invited to edit. */
export async function restoreInvitedVersion(pageId: string, versionId: number) {
  const docs = await import("./docs/engine");
  await docs.saveNow(pageId, "shared");
  const v = await restoreOnServer(versionId);
  await docs.applyContent(pageId, v.content ?? [], { kind: "shared" });
}
