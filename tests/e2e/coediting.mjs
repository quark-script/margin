// Co-editing: two people, or one person's two devices, typing in one page at
// once, through each page's document, its channel and the server's updates.
import { chromium } from "playwright";
import { createBackend, EMAIL, PASSWORD, UID, GUEST_EMAIL, GUEST_PASSWORD, GUEST_UID, GOOGLE_UID, SUPA } from "./mock.mjs";

const BASE = "http://localhost:4173";
const SHOTS = new URL("../output", import.meta.url).pathname;
const results = [], errors = [];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const be = createBackend();
be.versionGapMs = 60_000;

const now = () => new Date().toISOString();
const para = (id, text) => ({ id, type: "paragraph", props: {}, content: [{ type: "text", text, styles: {} }], children: [] });
const seed = (id, title, content, extra = {}) =>
  be.db.set(id, { id, owner_id: UID, parent_id: null, title, icon: null, content, search_text: content.map((b) => b.content[0].text).join("\n"), position: 0, is_favorite: false, is_archived: false, archived_at: null, created_at: now(), updated_at: now(), ...extra });
const PLAN = "dddddddd-0000-4000-8000-000000000001"; // shared with rahul, who can edit
const IDEAS = "dddddddd-0000-4000-8000-000000000002"; // the owner's own, on two devices
const LOG = "dddddddd-0000-4000-8000-000000000003"; // anyone with the link can view
const READING = "dddddddd-0000-4000-8000-000000000004"; // saved by an older version of the app
const NOTES = "dddddddd-0000-4000-8000-000000000005"; // anyone with the link can edit; long enough to scroll
seed(PLAN, "Trip plan", [para("p1", "Flights booked."), para("p2", "Hotel near the beach."), para("p3", "Pack sunscreen.")]);
seed(IDEAS, "Ideas", [para("i1", "First idea."), para("i2", "Second idea.")], { position: 1 });
seed(LOG, "Build log", [para("l1", "Day one.")], { position: 2 });
seed(READING, "Reading list", [para("r1", "Dune."), para("r2", "Piranesi.")], { position: 3 });
seed(NOTES, "Meeting notes", Array.from({ length: 80 }, (_, i) => para(`n${i}`, `Point ${i + 1}.`)), { position: 4 });
be.members.push({ page_id: PLAN, owner_id: UID, email: GUEST_EMAIL, can_edit: true, can_share: false, created_at: now() });
be.shares.set(LOG, { page_id: LOG, token: "tok-log", can_edit: false, views: 0, last_viewed_at: null });
be.shares.set(NOTES, { page_id: NOTES, token: "tok-notes", can_edit: true, views: 0, last_viewed_at: null });

const opts = { viewport: { width: 1280, height: 860 } };
const ownerCtx = await browser.newContext(opts), guestCtx = await browser.newContext(opts), phoneCtx = await browser.newContext({ viewport: { width: 1100, height: 860 } });
for (const c of [ownerCtx, guestCtx, phoneCtx]) await be.install(c);
const owner = await ownerCtx.newPage(), guest = await guestCtx.newPage(), phone = await phoneCtx.newPage();
const watch = (who, pg) => {
  pg.on("pageerror", (e) => errors.push(`[${who}] ${e.message}`));
  pg.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(`[${who}] ${m.text().slice(0, 200)}`));
};
watch("owner", owner); watch("guest", guest); watch("phone", phone);
const assert = (c, m) => { if (!c) throw new Error(m); };
/** Wait for fn to return something truthy. `msg` may be a function, to describe what was there at the end. */
async function until(fn, msg, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await new Promise((r) => setTimeout(r, 150)); }
  throw new Error("timed out: " + (typeof msg === "function" ? await msg() : msg) + (last instanceof Error ? ` (${last.message})` : ""));
}
async function step(name, fn) {
  const t = Date.now();
  try { await fn(); results.push(["✓", name, Date.now() - t]); }
  catch (e) {
    const slug = name.replace(/[^a-z0-9]+/gi, "-").slice(0, 30);
    for (const [who, pg] of [["owner", owner], ["guest", guest], ["phone", phone]]) await pg.screenshot({ path: `${SHOTS}/FAIL-coediting-${who}-${slug}.png` }).catch(() => {});
    results.push(["✗", name, Date.now() - t, String(e?.message ?? e).split("\n")[0]]);
  }
}
const sidebar = (pg) => pg.getByRole("navigation", { name: "Pages" });
const editorOf = (pg) => pg.locator("main .bn-editor, article .bn-editor").first();
const editable = async (pg) => (await editorOf(pg).getAttribute("contenteditable")) === "true";
/** The page's paragraphs as the editor shows them, without others' cursors, empty ones left out. */
const shown = (pg) => pg.evaluate(() => {
  const ed = document.querySelector("main .bn-editor, article .bn-editor");
  if (!ed) return [];
  const copy = ed.cloneNode(true);
  copy.querySelectorAll(".bn-collaboration-cursor__base").forEach((n) => n.remove());
  return [...copy.querySelectorAll(".bn-inline-content")].map((n) => n.textContent.replace(/⁠/g, "")).filter(Boolean);
});
/** The page's readable copy on the server (notes.pages.content), the same way. */
const stored = (id) => (be.db.get(id)?.content ?? []).map((b) => (b.content ?? []).map((c) => c.text ?? "").join("")).filter(Boolean);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function everywhere(id, want, pgs, msg, ms = 20000) {
  await until(async () => {
    for (const pg of pgs) if (!same(await shown(pg), want)) return false;
    return same(stored(id), want);
  }, async () => `${msg}: want ${JSON.stringify(want)}; server ${JSON.stringify(stored(id))}; screens ${(await Promise.all(pgs.map((pg) => shown(pg).catch(() => null)))).map((s) => JSON.stringify(s)).join("; ")}`, ms);
}
async function typeIn(pg, i, text, at = "End") {
  await editorOf(pg).locator(".bn-inline-content").nth(i).click();
  // A click on the other person's caret puts the browser's selection inside it, where keys do nothing,
  // until the editor moves it into the text on the next selectionchange. A person's first key comes
  // long after that; the test's comes within milliseconds, so it waits for it.
  await pg.waitForFunction(() => {
    const n = getSelection()?.anchorNode;
    const el = n?.nodeType === 3 ? n.parentElement : n;
    return !!el?.closest(".bn-inline-content") && !el.closest('[contenteditable="false"]');
  });
  await pg.keyboard.press(at);
  await pg.keyboard.type(text, { delay: 12 });
}
async function signIn(pg, email, password) {
  await pg.goto(BASE + "/login", { waitUntil: "networkidle" });
  await pg.getByLabel("Email").fill(email); await pg.getByLabel("Password").fill(password);
  await pg.getByRole("button", { name: "Sign in" }).click();
  await sidebar(pg).waitFor();
}
async function open(pg, id, text) {
  await pg.goto(`${BASE}/p/${id}`, { waitUntil: "networkidle" });
  await editorOf(pg).getByText(text).first().waitFor();
}

await signIn(owner, EMAIL, PASSWORD);
await signIn(guest, GUEST_EMAIL, GUEST_PASSWORD);
await signIn(phone, EMAIL, PASSWORD);

await step("two people type in one page at the same time: nothing is lost, on either screen or the server", async () => {
  await open(owner, PLAN, "Hotel near the beach.");
  await open(guest, PLAN, "Hotel near the beach.");
  await until(async () => (await editable(owner)) && (await editable(guest)), "both can edit");
  await Promise.all([typeIn(owner, 0, " Window seats."), typeIn(guest, 2, " And hats.")]);
  await everywhere(PLAN, ["Flights booked. Window seats.", "Hotel near the beach.", "Pack sunscreen. And hats."], [owner, guest], "both edits everywhere");
  assert(be.docs.has(PLAN), "the page should have a document");
  const who = new Set(be.docUpdates.get(PLAN).map((u) => u.user_id));
  assert(who.has(UID) && who.has(GUEST_UID), "updates from: " + [...who].join(", "));
});

await step("each sees the other's cursor with their name, and who's editing", async () => {
  // A click puts each cursor somewhere, which the other sees.
  await editorOf(owner).locator(".bn-inline-content").nth(1).click();
  await editorOf(guest).locator(".bn-inline-content").nth(2).click();
  await until(async () => (await editorOf(owner).locator(".bn-collaboration-cursor__label", { hasText: "rahul" }).count()) === 1, "owner sees rahul's cursor");
  await until(async () => (await editorOf(guest).locator(".bn-collaboration-cursor__label", { hasText: "me" }).count()) === 1, "rahul sees the owner's cursor");
  const pile = owner.getByRole("group", { name: /on this page now/ });
  await until(async () => (await pile.getAttribute("aria-label")) === "rahul on this page now", "owner's faces show rahul");
  // Typing: their face takes you to them, ringed in their cursor's color.
  const face = pile.getByRole("button", { name: "Go to where rahul is typing" });
  await face.waitFor();
  assert(/rgb/.test(await face.evaluate((el) => el.style.boxShadow)), "no ring in rahul's color");
  await owner.screenshot({ path: `${SHOTS}/200-coediting-owner.png` });
  await guest.screenshot({ path: `${SHOTS}/201-coediting-guest.png` });
});

await step("typing into the same line at the same moment keeps both", async () => {
  await Promise.all([typeIn(owner, 1, "Sea view: ", "Home"), typeIn(guest, 1, " Two nights.")]);
  await everywhere(PLAN, ["Flights booked. Window seats.", "Sea view: Hotel near the beach. Two nights.", "Pack sunscreen. And hats."], [owner, guest], "same line");
  const live = be.broadcasts.filter((b) => b.topic === `realtime:page:${PLAN}` && b.event === "u" && b.payload?.y);
  assert(new Set(live.map((b) => b.uid)).size === 2, "edits should go out on the page's channel from both: " + live.length);
});

await step("the version credits both people", async () => {
  await owner.getByRole("navigation", { name: "Breadcrumb" }).locator("xpath=..").getByRole("button", { name: "More actions" }).click();
  await owner.getByRole("menuitem", { name: "Version history" }).click();
  const dialog = owner.getByRole("dialog", { name: "Version history" });
  const newest = dialog.getByRole("complementary", { name: "Versions" }).getByRole("button").first();
  await until(async () => (await newest.innerText()).includes("You and rahul"), "byline");
  const v = be.versions.filter((x) => x.page_id === PLAN).at(-1);
  assert(v.editors.includes(UID) && v.editors.includes(GUEST_UID), "editors: " + JSON.stringify(v.editors));
  await owner.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
});

await step("offline edits merge when back online", async () => {
  await be.setOffline(guestCtx, true);
  await typeIn(guest, 2, " Offline note.");
  await typeIn(owner, 0, " Online note.");
  await until(() => stored(PLAN)[0].endsWith("Online note."), "online edit saved");
  await owner.waitForTimeout(1200);
  assert(!stored(PLAN).join(" ").includes("Offline note."), "an offline edit reached the server");
  assert(!(await shown(owner)).join(" ").includes("Offline note."), "an offline edit reached the owner");
  await be.setOffline(guestCtx, false);
  await everywhere(PLAN, ["Flights booked. Window seats. Online note.", "Sea view: Hotel near the beach. Two nights.", "Pack sunscreen. And hats. Offline note."], [owner, guest], "merged after reconnect", 30000);
});

await step("your other device: both type at once, and your own cursor isn't a face", async () => {
  await open(owner, IDEAS, "First idea.");
  await open(phone, IDEAS, "First idea.");
  await Promise.all([typeIn(owner, 0, " From the laptop."), typeIn(phone, 1, " From the phone.")]);
  await everywhere(IDEAS, ["First idea. From the laptop.", "Second idea. From the phone."], [owner, phone], "two devices");
  assert((await owner.getByRole("group", { name: /on this page now/ }).count()) === 0, "your other device shows as someone else");
});

await step("a page edited offline on one device, and meanwhile on another, merges on reconnect", async () => {
  await be.setOffline(phoneCtx, true);
  await typeIn(phone, 0, " Offline on the phone.");
  await phone.waitForTimeout(500);
  await sidebar(phone).getByText("Trip plan").first().click(); // the page closes, its edit kept on the device
  await phone.getByLabel("Page title").waitFor();
  await typeIn(owner, 1, " Meanwhile on the laptop.");
  await until(() => stored(IDEAS)[1].endsWith("Meanwhile on the laptop."), "laptop edit saved");
  await be.setOffline(phoneCtx, false);
  const want = ["First idea. From the laptop. Offline on the phone.", "Second idea. From the phone. Meanwhile on the laptop."];
  await everywhere(IDEAS, want, [owner], "the phone's edit arrives", 30000);
  await sidebar(phone).getByText("Ideas").first().click();
  await everywhere(IDEAS, want, [owner, phone], "the phone has both");
});

let anon;
await step("someone with the link and no account watches it change live; their edits are refused", async () => {
  anon = await (async () => { const c = await browser.newContext(opts); await be.install(c); const pg = await c.newPage(); watch("anon", pg); return pg; })();
  await open(anon, LOG, "Day one.");
  assert(!(await editable(anon)), "a visitor can't edit");
  await open(owner, LOG, "Day one.");
  await typeIn(owner, 0, " Shipped.");
  await until(async () => same(await shown(anon), ["Day one. Shipped."]), "the visitor sees the first edit", 20000);
  // With the page's document open, the next edits arrive as they're typed.
  await until(() => be.sockets.size && [...be.sockets].some((s) => s.context === anon.context() && s.channels.has(`realtime:page:${LOG}`)), "the visitor is on the page's channel");
  await typeIn(owner, 0, " Deployed.");
  const t = Date.now();
  await until(async () => same(await shown(anon), ["Day one. Shipped. Deployed."]), "the visitor sees it live", 5000);
  assert(Date.now() - t < 5000, "slow");
  const refused = await anon.evaluate(async ({ supa, id }) => {
    const call = (fn, body) => fetch(`${supa}/rest/v1/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json", apikey: "sb_publishable_test", "content-profile": "notes" }, body: JSON.stringify(body) }).then((r) => r.status);
    return [await call("doc_push", { p_page_id: id, p_data: "AAA=", p_after: 0 }), await call("doc_seed", { p_page_id: id, p_data: "AAA=", p_seed_hash: "0123456789abcdef" })];
  }, { supa: SUPA, id: LOG });
  assert(refused.every((s) => s === 403), "visitor's writes: " + refused);
  assert(!be.refusedBroadcasts.length, "the app sent on a channel it can't send on: " + JSON.stringify(be.refusedBroadcasts.slice(0, 2)));
  await anon.context().close();
});

await step("restoring a version: everyone on the page sees it at once", async () => {
  await open(owner, PLAN, "Window seats.");
  await open(guest, PLAN, "Window seats.");
  be.versions.filter((v) => v.page_id === PLAN).forEach((v) => (v.sealed = true));
  await typeIn(owner, 1, " Remove me.");
  await until(() => stored(PLAN)[1].endsWith("Remove me."), "saved");
  await until(async () => (await shown(guest))[1]?.endsWith("Remove me."), "rahul sees it");
  await owner.getByRole("navigation", { name: "Breadcrumb" }).locator("xpath=..").getByRole("button", { name: "More actions" }).click();
  await owner.getByRole("menuitem", { name: "Version history" }).click();
  const dialog = owner.getByRole("dialog", { name: "Version history" });
  const items = dialog.getByRole("complementary", { name: "Versions" }).getByRole("button");
  await until(async () => (await items.count()) >= 2, "versions listed");
  await items.nth(1).click();
  await dialog.getByRole("button", { name: "Restore this version" }).click();
  await owner.getByRole("status").filter({ hasText: "Version restored" }).waitFor();
  await everywhere(PLAN, ["Flights booked. Window seats. Online note.", "Sea view: Hotel near the beach. Two nights.", "Pack sunscreen. And hats. Offline note."], [owner, guest], "restored everywhere");
});

await step("edit access taken away: their editor turns read-only", async () => {
  be.members[0].can_edit = false;
  await until(async () => !(await editable(guest)), "rahul's editor is read-only", 15000);
  await guest.getByText("View only", { exact: true }).waitFor();
  be.members[0].can_edit = true;
  await until(() => editable(guest), "editable again", 15000);
});

await step("someone editing through the link shows with their photo, and their face takes you to where they're typing", async () => {
  const ctx = await browser.newContext(opts);
  await be.install(ctx);
  const gina = await ctx.newPage();
  watch("gina", gina);
  await gina.goto(BASE + "/login", { waitUntil: "networkidle" });
  await gina.getByRole("button", { name: "Continue with Google" }).click();
  await sidebar(gina).waitFor();
  await open(gina, NOTES, "Point 70.");
  await until(() => editable(gina), "gina can edit");
  await typeIn(gina, 69, " Owner to check.");
  await open(owner, NOTES, "Point 1.");
  // She's not invited: her name and photo come over the page's channel.
  const face = owner.getByRole("group", { name: "Gina Google on this page now" }).getByRole("button", { name: "Go to where Gina Google is typing" });
  await face.waitFor();
  assert((await face.locator("img").getAttribute("src")) === "https://lh3.example.com/gina.png", "her photo");
  const cursor = editorOf(owner).locator(`.bn-collaboration-cursor__base[data-person="${GOOGLE_UID}"]`);
  await cursor.waitFor({ state: "attached" });
  const inView = () => cursor.evaluate((el) => {
    const r = el.getBoundingClientRect(), s = document.getElementById("page-scroll").getBoundingClientRect();
    return r.top >= s.top && r.bottom <= s.bottom;
  });
  assert(!(await inView()), "her cursor was already in view");
  // Her name shows by itself for a moment after she types; the click has to show it again.
  await until(async () => (await cursor.getAttribute("data-active")) === null, "her name hides once she stops", 8000);
  await face.click();
  await until(async () => (await cursor.getAttribute("data-found")) !== null, "her name shows on her cursor");
  await until(inView, "scrolled to where she's typing");
  assert((await cursor.locator(".bn-collaboration-cursor__label").boundingBox()).width > 30, "her name isn't shown");
  await owner.screenshot({ path: `${SHOTS}/202-coediting-go-to-person.png` });
  await ctx.close();
});

await step("on someone else's page, your own pages syncing leaves you where you were typing", async () => {
  await open(guest, NOTES, "Point 60.");
  await until(() => editable(guest), "rahul can edit");
  await typeIn(guest, 59, " Rahul here.");
  const scrolled = () => guest.evaluate(() => document.querySelector("article").parentElement.scrollTop);
  const before = await scrolled();
  assert(before > 1000, "not scrolled down to where he's typing: " + before);
  await guest.evaluate(() => {
    window.__closed = false;
    const check = () => (document.querySelector("article .bn-editor") ? requestAnimationFrame(check) : (window.__closed = true));
    check();
  });
  let pulls = 0;
  const count = (r) => r.url().startsWith(`${SUPA}/rest/v1/pages?`) && pulls++;
  guest.on("request", count);
  // Coming back to the tab syncs this device's own pages, as every 30 seconds does while edits wait.
  await guest.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await until(() => pulls > 0, "a sync ran");
  await new Promise((r) => setTimeout(r, 1500));
  guest.off("request", count);
  assert(!(await guest.evaluate(() => window.__closed)), "the page closed while his device synced");
  const after = await scrolled();
  assert(Math.abs(after - before) < 50, `scrolled from ${before} to ${after}`);
  await guest.keyboard.type(" Still here.", { delay: 12 });
  await until(() => stored(NOTES)[59] === "Point 60. Rahul here. Still here.", () => `his typing went on where it was: ${JSON.stringify(stored(NOTES)[59])}`);
});

await step("content saved by an older version of the app merges into the page's document", async () => {
  // The laptop edits the page through its document...
  await open(owner, READING, "Dune.");
  await typeIn(owner, 0, " (finished)");
  await until(() => be.docs.has(READING) && same(stored(READING), ["Dune. (finished)", "Piranesi."]), "laptop edit saved");
  // ...while a third device, still on the older version, added a book offline: its copy of the page
  // is the old content plus the new line, waiting to be sent whole.
  const oldCtx = await browser.newContext(opts);
  await be.install(oldCtx);
  const old = await oldCtx.newPage();
  watch("old", old);
  await signIn(old, EMAIL, PASSWORD);
  // The app keeps its copy of the account in IndexedDB (idb-keyval's store) a moment after loading.
  const kept = (pg, uid, id) => pg.evaluate(async ({ uid, id }) => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open("keyval-store"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const pages = await new Promise((res) => { const r = db.transaction("keyval").objectStore("keyval").get(`notes:${uid}:pages`); r.onsuccess = () => res(r.result); r.onerror = () => res(null); });
    db.close();
    return Boolean(pages?.[id]);
  }, { uid, id });
  await until(() => kept(old, UID, READING), "the device keeps its copy of the account");
  await old.goto(`${BASE}/favicon.svg`); // same origin, without the app running
  await old.evaluate(async ({ uid, id, content }) => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open("keyval-store"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const store = () => db.transaction("keyval", "readwrite").objectStore("keyval");
    const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const pages = await req(store().get(`notes:${uid}:pages`));
    pages[id] = { ...pages[id], content };
    await req(store().put(pages, `notes:${uid}:pages`));
    await req(store().put({ [id]: true }, `notes:${uid}:dirty`));
    // The older version kept no documents, and didn't know about them.
    const all = (await req(store().getAllKeys())).map(String);
    const gone = [`notes:${uid}:docsReady`, `notes:${uid}:withContent`, `docs:${uid}`, ...all.filter((k) => k.startsWith(`doc:${uid}:`))];
    for (const k of gone) await req(store().delete(k));
    db.close();
  }, { uid: UID, id: READING, content: [para("r1", "Dune."), para("r2", "Piranesi."), para("r3", "Circe.")] });
  await old.goto(`${BASE}/`, { waitUntil: "networkidle" });
  const want = ["Dune. (finished)", "Piranesi.", "Circe."];
  await everywhere(READING, want, [owner], "merged with the laptop's edit");
  await sidebar(old).getByText("Saved", { exact: true }).waitFor();
  await old.context().close();
});

await browser.close();
const w = Math.max(...results.map((r) => r[1].length));
for (const [s, n, ms, err] of results) console.log(`${s} ${n.padEnd(w)} ${String(ms).padStart(6)}ms${err ? "\n    → " + err : ""}`);
console.log(`\n${results.filter((r) => r[0] === "✓").length}/${results.length} passed`);
console.log(errors.length ? "Browser errors:\n" + [...new Set(errors)].join("\n") : "no browser errors");
process.exitCode = results.some((r) => r[0] === "✗") || errors.length ? 1 : 0;
