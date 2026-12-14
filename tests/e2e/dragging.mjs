// Dragging pages in the sidebar: between two pages to put one there, onto a page to put it inside,
// below the last page for the end of the top level. A mouse drags once it moves; a finger after
// pressing and holding, so a quick swipe still scrolls the sidebar.
import { chromium, devices } from "playwright";
import { createBackend, EMAIL, PASSWORD, UID } from "./mock.mjs";
const BASE = "http://localhost:4173";
const SHOTS = new URL("../output", import.meta.url).pathname;
const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const results = [], errs = [];
let page;
const step = async (n, fn) => { try { await fn(); results.push(["✓", n]); } catch (e) { await page?.screenshot({ path: `${SHOTS}/FAIL-dragging-${n.replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}.png` }).catch(() => {}); results.push(["✗", n, String(e.message).split("\n")[0]]); } };
const assert = (c, m) => { if (!c) throw new Error(m); };
async function until(fn, msg, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await new Promise((r) => setTimeout(r, 100)); } throw new Error("timed out: " + msg); }

const P = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, A1, B, C] = [P(1), P(2), P(3), P(4)];
function seed(be, rows) {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  for (const [id, title, parent_id, position] of rows) {
    be.db.set(id, { id, owner_id: UID, parent_id, title, icon: null, content: [], search_text: "", position, is_favorite: false, is_archived: false, is_template: false, archived_at: null, created_at: at, updated_at: at });
  }
}
async function signIn(p) {
  await p.goto(BASE + "/login", { waitUntil: "networkidle" });
  await p.getByLabel("Email").fill(EMAIL);
  await p.getByLabel("Password").fill(PASSWORD);
  await p.getByRole("button", { name: "Sign in" }).click();
  await p.waitForURL((u) => !u.pathname.startsWith("/login"));
}

const be = createBackend();
seed(be, [[A, "Alpha", null, 0], [A1, "Alpha one", A, 0], [B, "Bravo", null, 1], [C, "Charlie", null, 2]]);
const ctx = await b.newContext({ viewport: { width: 1280, height: 860 } }); await be.install(ctx);
page = await ctx.newPage();
page.on("pageerror", (e) => errs.push(e.message));
page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errs.push(m.text().slice(0, 160)));

const row = (id) => page.locator(`[data-tree-id="${id}"]:visible`); // the sidebar, or on a phone its drawer
// The visible tree, as "Title" for top-level pages and "  Title" one level in.
const tree = () => page.locator("[data-tree-id]:visible").evaluateAll((rows) => rows.map((r) => " ".repeat((parseInt(r.style.paddingLeft) - 4) / 7) + r.innerText.trim()).join(" | "));
let db = be.db; // the saved pages, of the backend in use
const parentOf = (id) => db.get(id)?.parent_id ?? null;
const order = (parent) => [...db.values()].filter((p) => p.parent_id === parent && !p.is_archived).sort((x, y) => x.position - y.position).map((p) => p.title).join(",");
/** Where in a row: "before" its top quarter, "inside" its middle, "after" its bottom quarter. */
async function point(target, where = "inside") {
  const r = await (typeof target === "string" ? row(target) : target).boundingBox();
  return { x: r.x + 60, y: r.y + r.height * { before: 0.1, inside: 0.5, after: 0.9 }[where] };
}
async function drag(id, to, { release = true } = {}) {
  const from = await point(id);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 4, from.y + 12, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  if (release) await page.mouse.up();
}

await step("sign in: the seeded pages are in the sidebar", async () => {
  await signIn(page);
  await row(C).waitFor();
  assert((await tree()) === "Alpha | Bravo | Charlie", await tree());
});

await step("dragged above a page, a page goes there", async () => {
  await drag(C, await point(A, "before"), { release: false });
  await page.screenshot({ path: `${SHOTS}/dragging-00-above.png` });
  await page.mouse.up();
  await until(async () => (await tree()) === "Charlie | Alpha | Bravo", "the sidebar shows the new order: " + (await tree()));
  await until(() => order(null) === "Charlie,Alpha,Bravo", "the new order synced: " + order(null));
});

await step("dragged onto a page, it goes inside it, last, and that page opens to show it", async () => {
  const from = page.url();
  await drag(B, await point(A), { release: false });
  assert(await row(A).evaluate((r) => getComputedStyle(r).backgroundColor !== "rgba(0, 0, 0, 0)"), "the page it would go into isn't marked");
  await page.screenshot({ path: `${SHOTS}/dragging-01-onto.png` });
  await page.mouse.up();
  await until(async () => (await tree()) === "Charlie | Alpha |   Alpha one |   Bravo", "the sidebar: " + (await tree()));
  await until(() => parentOf(B) === A && order(A) === "Alpha one,Bravo", "synced inside Alpha: " + order(A));
  assert(page.url() === from, "the drag also opened a page");
});

await step("just below an open page is above the first page inside it", async () => {
  await drag(C, await point(A, "after"));
  await until(async () => (await tree()) === "Alpha |   Charlie |   Alpha one |   Bravo", "the sidebar: " + (await tree()));
  await until(() => parentOf(C) === A && order(A) === "Charlie,Alpha one,Bravo", "synced: " + order(A));
});

await step("below the last page is the end of the top level", async () => {
  const last = await row(B).boundingBox();
  await drag(C, { x: last.x + 60, y: last.y + last.height + 14 }, { release: false });
  await page.locator("[data-tree-end]:visible").waitFor();
  await page.mouse.up();
  await until(async () => (await tree()) === "Alpha |   Alpha one |   Bravo | Charlie", "the sidebar: " + (await tree()));
  await until(() => parentOf(C) === null && order(null) === "Alpha,Charlie", "synced: " + order(null));
});

await step("a page can't go inside itself or a page inside it", async () => {
  await drag(A, await point(A1));
  await drag(A, await point(B, "after"));
  await page.waitForTimeout(400);
  assert((await tree()) === "Alpha |   Alpha one |   Bravo | Charlie", await tree());
  assert(parentOf(A) === null && parentOf(A1) === A, "moved into its own page");
});

await step("Escape puts it back; a short click still opens the page", async () => {
  await drag(C, await point(A), { release: false });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.waitForTimeout(300);
  assert(parentOf(C) === null && (await tree()).endsWith("| Charlie"), "moved after Escape: " + (await tree()));
  await row(C).getByRole("link").click();
  await until(() => page.url().endsWith(`/p/${C}`), "the page opened");
});

await step("a page dropped where it was stays and isn't saved again", async () => {
  const before = db.get(C).updated_at;
  await drag(C, await point(C, "after"));
  await page.waitForTimeout(600);
  assert(db.get(C).updated_at === before, "saved without a change");
});

await step("resting on a closed page opens it, to drop further in", async () => {
  await row(A).getByRole("button", { name: "Collapse" }).click();
  await until(async () => (await row(A1).count()) === 0, "Alpha closed");
  await drag(C, await point(A), { release: false });
  await row(A1).waitFor({ timeout: 2000 });
  const to = await point(A1, "after");
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  await until(async () => (await tree()) === "Alpha |   Alpha one |   Charlie |   Bravo", "the sidebar: " + (await tree()));
  await until(() => order(A) === "Alpha one,Charlie,Bravo", "synced: " + order(A));
});

// ---- Touch: press and hold to pick a page up, a swipe scrolls ----
const phoneBe = createBackend();
const many = Array.from({ length: 40 }, (_, i) => [P(100 + i), `Note ${i + 1}`, null, i]);
seed(phoneBe, [[A, "Alpha", null, -2], [B, "Bravo", null, -1], ...many]);
const phone = await b.newContext({ ...devices["Pixel 7"] }); await phoneBe.install(phone);
db = phoneBe.db;
page = await phone.newPage();
page.on("pageerror", (e) => errs.push(e.message));
const cdp = await phone.newCDPSession(page);
const touch = (type, at) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: at ? [{ x: Math.round(at.x), y: Math.round(at.y) }] : [] });
async function fingerDrag(from, to, holdMs) {
  await touch("touchStart", from);
  await page.waitForTimeout(holdMs);
  for (let i = 1; i <= 12; i++) await touch("touchMove", { x: from.x + ((to.x - from.x) * i) / 12, y: from.y + ((to.y - from.y) * i) / 12 });
  await touch("touchEnd");
}

await step("phone: press and hold a page, then drag it onto another", async () => {
  await signIn(page);
  await page.getByRole("button", { name: "Open sidebar" }).first().click();
  await row(B).waitFor();
  await fingerDrag(await point(B), await point(A), 500);
  await until(() => parentOf(B) === A, "Bravo went inside Alpha: " + parentOf(B));
  await until(async () => (await tree()).startsWith("Alpha |   Bravo | Note 1"), "the sidebar: " + (await tree()).slice(0, 60));
  await page.screenshot({ path: `${SHOTS}/dragging-02-phone.png` });
});

await step("phone: a quick swipe over the pages scrolls the sidebar and moves nothing", async () => {
  const list = row(P(110));
  const scroller = page.locator("nav[aria-label=Pages] .overflow-y-auto:visible");
  const top = await scroller.evaluate((el) => el.scrollTop);
  const from = await point(list);
  await fingerDrag(from, { x: from.x, y: from.y - 240 }, 0);
  await until(async () => (await scroller.evaluate((el) => el.scrollTop)) > top + 50, "the sidebar didn't scroll");
  assert(parentOf(P(110)) === null && order(null).startsWith("Alpha,Note 1,Note 2"), "a page moved: " + order(null).slice(0, 60));
});

await b.close();
for (const r of results) console.log(r.join(" "));
console.log(errs.length ? errs : "no errors");
process.exit(results.every((r) => r[0] === "✓") && !errs.length ? 0 : 1);
