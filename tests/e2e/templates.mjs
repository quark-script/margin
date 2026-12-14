// Templates: blank pages start from a built-in template or one of yours, any page can be saved as
// a template, and {{today}} and {{title}} fill in when one is used.
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { strFromU8, unzipSync } from "fflate";
import { createBackend, EMAIL, PASSWORD } from "./mock.mjs";
const BASE = "http://localhost:4173";
const SHOTS = new URL("../output", import.meta.url).pathname;
const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const results = [], errs = [];
let page;
const step = async (n, fn) => { try { await fn(); results.push(["✓", n]); } catch (e) { await page?.screenshot({ path: `${SHOTS}/FAIL-templates-${n.replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}.png` }).catch(() => {}); results.push(["✗", n, String(e.message).split("\n")[0]]); } };
const assert = (c, m) => { if (!c) throw new Error(m); };
async function until(fn, msg, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await new Promise((r) => setTimeout(r, 100)); } throw new Error("timed out: " + msg); }

const be = createBackend();
const ctx = await b.newContext({ viewport: { width: 1280, height: 860 } }); await be.install(ctx);
page = await ctx.newPage();
page.on("pageerror", (e) => errs.push(e.message));
page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errs.push(m.text().slice(0, 160)));
const sidebar = () => page.getByRole("navigation", { name: "Pages" });
const pagesSection = () => sidebar().locator("section").filter({ has: page.getByText("Pages", { exact: true }) });
const templatesSection = () => sidebar().getByRole("region", { name: "Templates" });
const start = () => page.getByRole("region", { name: "Start from a template" });
const editor = () => page.locator(".bn-editor[contenteditable=true]").first();
const topMenu = () => page.getByRole("navigation", { name: "Breadcrumb" }).locator("xpath=..").getByRole("button", { name: "More actions" });
const pageId = () => new URL(page.url()).pathname.split("/").pop();
const today = () => page.evaluate(() => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long", year: "numeric" }).format(new Date()));
async function newPage() {
  const from = page.url();
  await sidebar().getByRole("button", { name: "New page" }).first().click();
  await until(async () => page.url() !== from && (await page.getByLabel("Page title").inputValue()) === "", "the new page is open");
  return pageId();
}

await step("sign in", async () => {
  await page.goto(BASE + "/login", { waitUntil: "networkidle" });
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await sidebar().waitFor();
});

await step("a blank page offers the built-in templates; there's no Templates section yet", async () => {
  await newPage();
  for (const name of ["Meeting notes", "Project brief", "Weekly plan", "Daily journal"]) await start().getByRole("button", { name }).waitFor();
  const left = async (l) => (await l.boundingBox()).x;
  assert(Math.abs((await left(start().getByText("Start from a template"))) - (await left(page.getByLabel("Page title")))) < 1, "the choices don't line up with the title");
  assert((await templatesSection().count()) === 0, "empty Templates section shown");
  await page.screenshot({ path: `${SHOTS}/templates-01-start.png` });
});

await step("Meeting notes fills the page: title, icon, content, today's date; the choices go away", async () => {
  const id = pageId();
  const date = await today();
  await start().getByRole("button", { name: "Meeting notes" }).click();
  await editor().getByText(`Date: ${date}`).waitFor();
  await editor().getByRole("heading", { name: "Action items" }).waitFor();
  assert((await page.getByLabel("Page title").inputValue()) === "Meeting notes", "title");
  await start().waitFor({ state: "detached" });
  await until(() => be.db.get(id)?.title === "Meeting notes" && be.db.get(id)?.icon === "🗒️", "title and icon synced");
  await until(() => JSON.stringify(be.db.get(id)?.content ?? []).includes(`Date: ${date}`) || be.db.get(id)?.search_text?.includes(`Date: ${date}`), "content synced");
  assert(!JSON.stringify(be.db.get(id)).includes("{{"), "a placeholder reached the page");
});

await step("a title typed first stays; the template's title only fills an untitled page", async () => {
  await newPage();
  await page.getByLabel("Page title").fill("Launch plan");
  await start().getByRole("button", { name: "Weekly plan" }).click();
  await editor().getByRole("heading", { name: "Top 3" }).waitFor();
  assert((await page.getByLabel("Page title").inputValue()) === "Launch plan", "title replaced");
});

await step("a page with content doesn't offer templates", async () => {
  await newPage();
  await page.getByLabel("Page title").fill("Standup");
  await start().waitFor();
  await page.getByLabel("Page title").press("Enter");
  await until(() => page.evaluate(() => !!document.activeElement?.closest(".bn-editor")), "cursor in body");
  await page.keyboard.type("Notes for {{title}} on {{today}}");
  await start().waitFor({ state: "detached" });
});

let template;
await step("Save as template keeps a copy under Templates; the page stays where it was", async () => {
  const original = pageId();
  await until(() => be.db.get(original)?.title === "Standup", "page synced");
  await topMenu().click();
  await page.getByRole("menuitem", { name: "Save as template" }).click();
  await page.getByRole("status").getByText("Saved as a template").waitFor();
  await templatesSection().getByRole("link", { name: "Standup" }).waitFor();
  assert((await pagesSection().getByRole("link", { name: "Standup", exact: true }).count()) === 1, "page tree changed");
  template = await until(() => [...be.db.values()].find((p) => p.is_template && p.title === "Standup"), "template synced");
  assert(template.id !== original && template.parent_id === null, "template is a copy at the top level");
  assert(be.db.get(original).is_template !== true, "the page itself became a template");
  await until(() => JSON.stringify(be.db.get(template.id)?.content ?? "").includes("{{title}}") || be.db.get(template.id)?.search_text?.includes("{{title}}"), "template keeps its placeholders");
});

await step("a template opens as a page to change, marked as one, with no sharing or sub-pages", async () => {
  await templatesSection().getByRole("link", { name: "Standup" }).click();
  await page.getByRole("note").getByText("This is a template.").waitFor();
  assert((await page.getByRole("button", { name: "Share", exact: true }).count()) === 0, "Share shown");
  assert((await page.locator("main").getByRole("button", { name: "Add a page inside" }).count()) === 0, "sub-pages offered");
  await topMenu().click();
  assert((await page.getByRole("menuitem", { name: "Save as template" }).count()) === 0, "Save as template on a template");
  assert((await page.getByRole("menuitem", { name: "Move to", exact: true }).count()) === 0, "Move offered for a template");
  await page.keyboard.press("Escape");
  await page.screenshot({ path: `${SHOTS}/templates-02-template.png` });
});

await step("your template is offered first and fills in the new page's title and the date", async () => {
  await newPage();
  await page.getByLabel("Page title").fill("Monday sync");
  const first = start().getByRole("button").first();
  assert((await first.innerText()).includes("Standup"), "your template isn't first");
  await start().getByRole("button", { name: "All templates" }).click();
  await page.getByRole("menuitem", { name: "Daily journal" }).waitFor();
  await page.keyboard.press("Escape");
  const date = await today();
  await first.click();
  await editor().getByText(`Notes for Monday sync on ${date}`).waitFor();
  assert((await page.getByLabel("Page title").inputValue()) === "Monday sync", "title replaced");
});

await step("Home lists the page once, not its template as well", async () => {
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await sidebar().waitFor();
  assert((await page.locator("main").getByText("Standup", { exact: true }).count()) === 1, "the page and its template on Home");
});

await step("Export all pages keeps templates, in a folder of their own", async () => {
  await page.goto(BASE + "/settings", { waitUntil: "networkidle" });
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export all pages" }).click()]);
  const zip = unzipSync(readFileSync(await dl.path()));
  assert(zip["Standup.md"] && zip["Templates/Standup.md"], "files: " + Object.keys(zip).join(", "));
  assert(strFromU8(zip["Templates/Standup.md"]).includes("Notes for {{title}} on {{today}}"), "the template as it is: " + strFromU8(zip["Templates/Standup.md"]));
});

await step("without an account: a blank page starts from Daily journal, titled with today's date", async () => {
  const c2 = await b.newContext({ viewport: { width: 1280, height: 860 } });
  await createBackend().install(c2);
  const p2 = await c2.newPage();
  p2.on("pageerror", (e) => errs.push(e.message));
  await p2.goto(BASE + "/", { waitUntil: "networkidle" });
  await p2.getByRole("button", { name: "Start writing" }).first().click();
  const nav = p2.getByRole("navigation", { name: "Pages" });
  await nav.waitFor();
  await nav.getByRole("button", { name: "New page" }).first().click();
  await p2.getByRole("region", { name: "Start from a template" }).getByRole("button", { name: "Daily journal" }).click();
  const date = await p2.evaluate(() => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long", year: "numeric" }).format(new Date()));
  await until(async () => (await p2.getByLabel("Page title").inputValue()) === date, "title is today's date");
  await p2.locator(".bn-editor").getByRole("heading", { name: "Grateful for" }).waitFor();
  await p2.waitForTimeout(800);
  await p2.reload({ waitUntil: "networkidle" });
  await nav.getByRole("link", { name: date }).click();
  await p2.locator(".bn-editor").getByRole("heading", { name: "Grateful for" }).waitFor();
  await c2.close();
});

await b.close();
for (const r of results) console.log(r.join(" "));
console.log(errs.length ? errs : "no errors");
process.exitCode = results.some((r) => r[0] === "✗") || errs.length ? 1 : 0;
