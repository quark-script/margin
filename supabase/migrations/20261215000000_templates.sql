-- Templates: a page can be a template that new pages start from. Templates sit at the top level and
-- are kept apart from the page tree in the app.
--
-- Run once in the SQL editor of an existing project, before deploying this version of the app.
-- supabase/schema.sql has all of it for new ones.

alter table notes.pages add column if not exists is_template boolean not null default false;
