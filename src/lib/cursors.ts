import type { CollaborationUser } from "@blocknote/core/yjs";

/** Black or white text on a color, whichever reads better (as BlockNote picks it). */
function textOn(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b <= 0.179 ? "white" : "black";
}

/**
 * Someone else's cursor in a page, drawn as BlockNote draws it, and marked with whose it is so their
 * face at the top of the page can find it (goToPerson). The user is what their app sends.
 */
export function renderCursor(user: CollaborationUser): HTMLElement {
  const color = typeof user.color === "string" && /^#[0-9a-f]{6}$/i.test(user.color) ? user.color : "#8B8B8B";
  const style = `background-color: ${color}; color: ${textOn(color)}`;
  const base = document.createElement("span");
  base.className = "bn-collaboration-cursor__base";
  if (typeof user.id === "string") base.dataset.person = user.id;
  const caret = document.createElement("span");
  caret.className = "bn-collaboration-cursor__caret";
  caret.setAttribute("style", style);
  const label = document.createElement("span");
  label.className = "bn-collaboration-cursor__label";
  label.setAttribute("style", style);
  label.textContent = String(user.name ?? "Someone");
  caret.append(label);
  base.append("⁠", caret, "⁠"); // word joiners: the caret sits between letters without splitting a word
  return base;
}

let unmark: (() => void) | undefined;

/**
 * Scroll to where someone is typing in the page on screen, and show their name there for a moment.
 * False if their cursor isn't drawn: they're not in the page's text, or it's hidden (a closed toggle).
 */
export function goToPerson(id: string): boolean {
  const cursors = [...document.querySelectorAll<HTMLElement>(".bn-collaboration-cursor__base")].filter(
    (c) => c.dataset.person === id && c.getClientRects().length > 0,
  );
  // In the page on two devices: the cursor that moved last, which shows its name.
  const cursor = cursors.find((c) => c.hasAttribute("data-active")) ?? cursors[0];
  if (!cursor) return false;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  cursor.scrollIntoView({ block: "center", inline: "nearest", behavior: still ? "auto" : "smooth" });
  unmark?.();
  cursor.setAttribute("data-found", "");
  const timer = setTimeout(() => cursor.removeAttribute("data-found"), 3000);
  unmark = () => {
    clearTimeout(timer);
    cursor.removeAttribute("data-found");
  };
  return true;
}
