# Architecture

Margin is a single-page app (React and Vite) that keeps its data in the browser and syncs it with
Supabase. A few Vercel functions add the MCP server for AI apps.

## Offline first

- Pages live in IndexedDB ([`src/store/pages.ts`](../src/store/pages.ts)). A change to a page's
  title, icon, place, favorite or trash lands there first and marks the page as pending; a
  debounced sync pushes pending pages to `notes.pages`.
- Those changes from other devices come in on start, when the app is shown again, when it's back
  online, and live through Supabase Realtime. They're applied only to pages without pending
  changes, so what you just did is never overwritten. Otherwise the last write wins, per page.
- A page's body is a Yjs document, kept on the device too
  ([`src/lib/docs/`](../src/lib/docs/)). Edits from several devices and people merge: live over the
  page's Realtime channel, and on reconnect after being offline. `notes.pages.content` keeps a
  readable copy for search, sharing, version history and the MCP server.
- Images stay on the device until their page syncs, then go to the private `notes-media` bucket,
  referenced in the page as `notes-media:<path>`.
- Without an account, nothing leaves the browser. Signing in moves those pages into the account.
- **Sync all pages** (Settings, per device, on by default): turned off, only pages shared with
  others sync, plus the pages they sit inside; everything else stays on the device.

## Data and access

The whole database is in [`supabase/schema.sql`](../supabase/schema.sql).

- Row level security keeps each person's pages to themselves. Everything shared goes through
  security definer functions that check the caller's access first, run with an empty
  `search_path`, and can be called only by the roles that need them.
- The browser holds only the publishable key. The service role is used only inside edge functions.

## Sharing

- Invites (`notes.page_members`) are by email and cover the page and every page inside it.
  Roles: Full access (edit, and manage sharing), Can edit, Can view.
- "Anyone with the link" (`notes.shares`) opens a page and the pages inside it to everyone with
  its address, to view or to edit. Editing always needs an account.
- Everyone who can edit a page types in it at once and sees the others' cursors, through the
  page's document and its private Realtime channel (`page:<id>`); visitors through a link watch it
  change.
- Invitees see images through storage policies; link visitors through the `share-file` edge
  function.

## Templates

A template is a top-level page with `is_template` set ([`src/lib/templates.ts`](../src/lib/templates.ts)).
It syncs like any page but stays out of the page tree, favorites, links and Move, and can't be
shared. **Save as template** keeps a copy of a page as one. A blank page offers your latest
templates and a few built-in ones, which live in the app, not in anyone's account. Using one copies
its icon, title and content into the page, through the page's editor, with `{{today}}` and
`{{title}}` filled in. **Export all pages** puts templates in a `Templates/` folder. Agents don't
come across them: the connector leaves them out of lists, search and `[[links]]`.

## Version history

A trigger on `notes.pages` (`record_version`) writes every change into the page's open version,
one per editing session, crediting everyone who edited during it. Sessions that end up looking
like the version before are dropped, and past 30 days only the last version of each day is kept.
The app shows what changed between versions ([`src/lib/versionDiff.ts`](../src/lib/versionDiff.ts)).

## Search engines and link previews

Margin is a single-page app, but its public pages (the landing page, `/agents` and `/privacy`) are
also rendered into the HTML at build time ([`src/prerender.tsx`](../src/prerender.tsx), run by
[`vite.config.ts`](../vite.config.ts)), each with its own title, description, canonical address and
link preview. Search engines, AI crawlers and link previews read them without running JavaScript,
and a first visit shows them at once. An inline script in `index.html` hides the built copy wherever
the app will show something else (signed in, without an account, the installed app, any other
address), and the app removes it once it has drawn its own.

The build also writes `robots.txt` and `sitemap.xml` for `VITE_SITE_URL`.
[`vercel.json`](../vercel.json) sends page and share addresses, sign-in and Settings with
`X-Robots-Tag: noindex`, so pages opened to anyone with the link stay out of search results.

## MCP server

[`api/mcp.ts`](../api/mcp.ts) is a stateless MCP server (Streamable HTTP). AI apps sign in with
OAuth through Supabase Auth's OAuth 2.1 server, and Margin shows the consent screen
([`src/pages/OAuthConsent.tsx`](../src/pages/OAuthConsent.tsx)). The access token is an ordinary
Supabase user token, so each request runs as that person, under row level security.

- Tools ([`api/_lib/tools.ts`](../api/_lib/tools.ts)): search, recent pages, list pages, read,
  create, append, update and the daily note. Content goes both ways as Markdown, converted with
  BlockNote's server utilities ([`api/_lib/markdown.ts`](../api/_lib/markdown.ts)).
- Limits per account (`agent_take`): 30 changes a minute and 500 a day, 120 reads a minute and
  3,000 a day.
- Changes go through the page's document, so people typing in it at the same moment keep their
  edits, and show in version history, marked with the app's name. Agents can't delete pages or
  change sharing.
