-- Co-editing: a page's body becomes a Yjs document that several people, or one person's devices,
-- edit at once. notes.pages.content stays as its readable copy.
--
-- Run once in the SQL editor of an existing project. supabase/schema.sql has all of it for new ones.

set check_function_bodies = off;

-- Tables ------------------------------------------------------------------------------------------

-- A page's document, once it has one: the merge of its updates. last_seq is the newest update,
-- mirror_seq the newest one notes.pages.content reflects. seed_hash says which first update the
-- document grew from, so two devices that made the same one from the same content can tell.
create table notes.page_docs (
  page_id uuid primary key references notes.pages (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  seed_hash text not null,
  last_seq bigint not null default 0,
  mirror_seq bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index page_docs_owner_updated on notes.page_docs (owner_id, updated_at);

-- A document's updates, numbered per page. Compaction replaces the oldest with one snapshot.
create table notes.page_doc_updates (
  page_id uuid not null references notes.page_docs (page_id) on delete cascade,
  seq bigint not null,
  data bytea not null,
  user_id uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (page_id, seq)
);

alter table notes.page_docs enable row level security;
alter table notes.page_doc_updates enable row level security;

-- Everyone whose edits a version carries.
alter table notes.page_versions add column editors uuid[] not null default '{}';

-- Version history: a version now credits everyone who edited during its session -----------------

create or replace function notes.record_version()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v notes.page_versions%rowtype;
  v_editor uuid := coalesce(auth.uid(), new.owner_id);
  -- A write of a document's readable copy carries the edits of everyone in its updates.
  v_doc boolean := coalesce(current_setting('notes.doc_write', true), '') = 'on';
  v_editors uuid[] := array[coalesce(auth.uid(), new.owner_id)];
  v_sig text;
begin
  if tg_op = 'UPDATE' and new.content is not distinct from old.content and new.title is not distinct from old.title
     and new.icon is not distinct from old.icon then
    return null;
  end if;
  if tg_op = 'INSERT' and new.content = '[]'::jsonb and new.title = '' then
    return null; -- a blank new page; its first edit starts the history
  end if;
  if v_doc and coalesce(current_setting('notes.doc_editors', true), '') <> '' then
    v_editors := string_to_array(current_setting('notes.doc_editors', true), ',')::uuid[];
  end if;
  v_sig := notes.content_signature(new.title, new.icon, new.content);

  select * into v from notes.page_versions where page_id = new.id order by saved_at desc, id desc limit 1;
  if found and not v.sealed
     and (v_doc or v.edited_by is not distinct from v_editor or v_editor = any(v.editors))
     and v.saved_at > now() - interval '10 minutes' and v.started_at > now() - interval '30 minutes' then
    if v_sig = (select x.signature from notes.page_versions x where x.page_id = new.id and x.id <> v.id
                order by x.saved_at desc, x.id desc limit 1) then
      -- This session is back to how the version before it looked, so it changed nothing.
      delete from notes.page_versions where id = v.id;
    else
      update notes.page_versions
        set title = new.title, icon = new.icon, content = new.content, signature = v_sig, saved_at = now(),
            editors = array(select distinct e from unnest(v.editors || v_editors) as e where e is not null)
        where id = v.id;
    end if;
  elsif found and v.signature = v_sig then
    null; -- nothing you can see changed since the last version
  else
    insert into notes.page_versions (page_id, owner_id, title, icon, content, edited_by, signature, editors)
    values (new.id, new.owner_id, new.title, new.icon, new.content,
            case when v_editor = any(v_editors) then v_editor else v_editors[1] end, v_sig, v_editors);
    -- Past 30 days, keep only the last version of each day.
    delete from notes.page_versions pv
    where pv.page_id = new.id and pv.saved_at < now() - interval '30 days'
      and pv.id not in (
        select distinct on (date_trunc('day', x.saved_at)) x.id from notes.page_versions x
        where x.page_id = new.id and x.saved_at < now() - interval '30 days'
        order by date_trunc('day', x.saved_at), x.saved_at desc, x.id desc
      );
  end if;
  return null;
end $$;

-- page_history_v2, plus everyone who edited each version (other than you) and whether you did.
create or replace function notes.page_history_v3(p_page_id uuid)
returns table (id bigint, title text, saved_at timestamptz, editor text, editors text[], mine boolean, via text)
language sql stable security definer set search_path = '' as $$
  select v.id, v.title, v.saved_at, notes.user_name(v.edited_by),
    coalesce((
      select array_agg(x.name order by x.name) from (
        select distinct notes.user_name(e) as name from unnest(v.editors) as e where e is distinct from auth.uid()
      ) x where x.name is not null
    ), '{}'),
    v.edited_by = auth.uid() or auth.uid() = any(v.editors),
    v.edited_via
  from notes.page_versions v
  where v.page_id = p_page_id and (notes.owns_page(p_page_id) or notes.member_can_edit(p_page_id))
  order by v.saved_at desc, v.id desc
  limit 300;
$$;

-- Documents ---------------------------------------------------------------------------------------

-- What the caller can do with a page's document: 'edit', 'view', or nothing (null).
create or replace function notes.doc_access(p_page_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select case
    when p_page_id is null then null
    when notes.owns_page(p_page_id) then 'edit'
    else (select case when g.can_edit and auth.uid() is not null then 'edit' else 'view' end
          from notes.page_grant(p_page_id) g)
  end;
$$;

-- A page's channel is "page:<id>": the page it's for, or null for any other name.
create or replace function notes.topic_page(p_topic text)
returns uuid language sql immutable set search_path = '' as $$
  select case when p_topic ~ '^page:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then substr(p_topic, 6)::uuid end;
$$;

-- Tell the page's channel an update is stored, with the update when it's small enough to
-- broadcast. A database without Realtime still saves.
create or replace function notes.doc_announce(p_page_id uuid, p_seq bigint, p_data bytea)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send(
    jsonb_build_object('seq', p_seq, 'data',
      case when octet_length(p_data) <= 60000 then translate(encode(p_data, 'base64'), E'\n', '') end),
    'stored', 'page:' || p_page_id::text, true);
exception when others then
  null;
end $$;

-- Write a document's readable copy, as of update p_to. The version it lands in credits everyone
-- whose updates came after p_from.
create or replace function notes.doc_write_mirror(p_page_id uuid, p_from bigint, p_to bigint, p_content jsonb, p_search_text text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if jsonb_typeof(p_content) <> 'array' or octet_length(p_content::text) > 2000000 then
    raise exception 'invalid content';
  end if;
  perform set_config('notes.doc_write', 'on', true);
  perform set_config('notes.doc_editors', coalesce((
    select string_agg(distinct u.user_id::text, ',') from notes.page_doc_updates u
    where u.page_id = p_page_id and u.seq > p_from and u.seq <= p_to and u.user_id is not null), ''), true);
  update notes.pages set content = p_content, search_text = left(coalesce(p_search_text, ''), 20000)
  where id = p_page_id;
  update notes.page_docs set mirror_seq = p_to where page_id = p_page_id;
  perform set_config('notes.doc_write', 'off', true);
  perform set_config('notes.doc_editors', '', true);
end $$;

-- Give a page its document: the first update, made from the page's content p_base. Only once:
-- when the page has one already, its seed_hash says whether it grew from the same first update.
-- When the page's content is no longer p_base (an older app saved it meanwhile), nothing is
-- created and the caller gets the content to merge first. Without p_base the document is made
-- anyway, and the readable copy waits for its next update.
create or replace function notes.doc_seed(p_page_id uuid, p_data text, p_seed_hash text, p_base jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_data bytea;
  v_doc notes.page_docs%rowtype;
  v_content jsonb;
  v_n integer;
begin
  if auth.uid() is null or notes.doc_access(p_page_id) is distinct from 'edit' then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  v_data := decode(p_data, 'base64');
  if octet_length(v_data) > 4000000 or length(coalesce(p_seed_hash, '')) not between 8 and 128 then
    raise exception 'invalid document';
  end if;
  -- Holding the page row keeps its content as checked until the document exists.
  select p.content into v_content from notes.pages p where p.id = p_page_id for update;
  if not found then return jsonb_build_object('missing', true); end if;
  select * into v_doc from notes.page_docs where page_id = p_page_id;
  if found then
    return jsonb_build_object('created', false, 'seq', v_doc.last_seq, 'seed_hash', v_doc.seed_hash);
  end if;
  if p_base is not null and v_content is distinct from p_base then
    return jsonb_build_object('created', false, 'stale', true, 'content', v_content);
  end if;
  insert into notes.page_docs (page_id, owner_id, seed_hash, last_seq, mirror_seq)
  select p.id, p.owner_id, p_seed_hash, 1, case when p_base is null then 0 else 1 end
  from notes.pages p where p.id = p_page_id
  on conflict (page_id) do nothing;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    select * into v_doc from notes.page_docs where page_id = p_page_id;
    return jsonb_build_object('created', false, 'seq', v_doc.last_seq, 'seed_hash', v_doc.seed_hash);
  end if;
  insert into notes.page_doc_updates (page_id, seq, data, user_id) values (p_page_id, 1, v_data, auth.uid());
  perform notes.doc_announce(p_page_id, 1, v_data);
  return jsonb_build_object('created', true, 'seq', 1, 'seed_hash', p_seed_hash);
end $$;

-- A page's document from update p_after on, and what the caller can do with it. Null without
-- access; no updates and no seed_hash when the page has no document yet.
create or replace function notes.doc_pull(p_page_id uuid, p_after bigint default 0)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when a.access is null then null else jsonb_build_object(
    'access', a.access,
    'seed_hash', d.seed_hash,
    'last_seq', coalesce(d.last_seq, 0),
    'mirror_seq', coalesce(d.mirror_seq, 0),
    'count', (select count(*) from notes.page_doc_updates u where u.page_id = p_page_id),
    'updates', coalesce((
      select jsonb_agg(jsonb_build_object('seq', u.seq, 'data', translate(encode(u.data, 'base64'), E'\n', '')) order by u.seq)
      from notes.page_doc_updates u where u.page_id = p_page_id and u.seq > coalesce(p_after, 0)
    ), '[]'::jsonb))
  end
  from (select notes.doc_access(p_page_id) as access) a
  left join notes.page_docs d on d.page_id = p_page_id;
$$;

-- doc_pull for up to 100 pages at once.
create or replace function notes.doc_pull_many(p_pages uuid[], p_after bigint[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('page_id', t.page_id) || notes.doc_pull(t.page_id, t.after_seq)), '[]'::jsonb)
  from unnest(p_pages[1:100], p_after[1:100]) as t(page_id, after_seq)
  where notes.doc_access(t.page_id) is not null;
$$;

-- The caller's own pages whose documents changed after p_since, for devices that keep a copy.
create or replace function notes.doc_changes(p_since timestamptz)
returns table (page_id uuid, last_seq bigint, updated_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select d.page_id, d.last_seq, d.updated_at from notes.page_docs d
  where d.owner_id = auth.uid() and (p_since is null or d.updated_at > p_since)
  order by d.updated_at, d.page_id;
$$;

-- Store an update. With p_content (the document as blocks) from a sender that had every update
-- up to p_after, also write the readable copy, if nobody stored an update in between.
create or replace function notes.doc_push(p_page_id uuid, p_data text, p_after bigint, p_content jsonb default null, p_search_text text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_data bytea;
  v_doc notes.page_docs%rowtype;
  v_seq bigint;
  v_mirrored boolean := false;
begin
  if auth.uid() is null or notes.doc_access(p_page_id) is distinct from 'edit' then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  v_data := decode(p_data, 'base64');
  if octet_length(v_data) > 4000000 then raise exception 'invalid document'; end if;
  select * into v_doc from notes.page_docs where page_id = p_page_id for update;
  if not found then return jsonb_build_object('missing', true); end if;
  v_seq := v_doc.last_seq + 1;
  insert into notes.page_doc_updates (page_id, seq, data, user_id) values (p_page_id, v_seq, v_data, auth.uid());
  update notes.page_docs set last_seq = v_seq, updated_at = now() where page_id = p_page_id;
  perform notes.doc_announce(p_page_id, v_seq, v_data);
  if p_content is not null and p_after = v_doc.last_seq then
    perform notes.doc_write_mirror(p_page_id, v_doc.mirror_seq, v_seq, p_content, p_search_text);
    v_mirrored := true;
  end if;
  return jsonb_build_object('seq', v_seq, 'prev', v_doc.last_seq, 'mirrored', v_mirrored);
end $$;

-- Write the readable copy as of update p_seq, if that's still the newest and the copy is older.
create or replace function notes.doc_mirror(p_page_id uuid, p_seq bigint, p_content jsonb, p_search_text text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_doc notes.page_docs%rowtype;
begin
  if auth.uid() is null or notes.doc_access(p_page_id) is distinct from 'edit' then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_doc from notes.page_docs where page_id = p_page_id for update;
  if not found then return jsonb_build_object('ok', false, 'missing', true); end if;
  if p_seq <> v_doc.last_seq or p_seq <= v_doc.mirror_seq then
    return jsonb_build_object('ok', false, 'last_seq', v_doc.last_seq, 'mirror_seq', v_doc.mirror_seq);
  end if;
  perform notes.doc_write_mirror(p_page_id, v_doc.mirror_seq, p_seq, p_content, p_search_text);
  return jsonb_build_object('ok', true);
end $$;

-- Replace the updates up to p_upto (no newer than the readable copy, so version history can still
-- tell who wrote what) with one snapshot, if they're still the p_count updates the caller merged.
create or replace function notes.doc_compact(p_page_id uuid, p_upto bigint, p_count integer, p_data text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_doc notes.page_docs%rowtype;
  v_data bytea;
begin
  if auth.uid() is null or notes.doc_access(p_page_id) is distinct from 'edit' then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  v_data := decode(p_data, 'base64');
  if octet_length(v_data) > 4000000 then raise exception 'invalid document'; end if;
  select * into v_doc from notes.page_docs where page_id = p_page_id for update;
  if not found or p_upto > v_doc.mirror_seq or p_count < 2
     or (select count(*) from notes.page_doc_updates u where u.page_id = p_page_id and u.seq <= p_upto) <> p_count then
    return false;
  end if;
  delete from notes.page_doc_updates where page_id = p_page_id and seq <= p_upto;
  insert into notes.page_doc_updates (page_id, seq, data, user_id) values (p_page_id, p_upto, v_data, null);
  return true;
end $$;

-- Restoring a version: close the page's open version, put back the old title and icon, and hand
-- the old content to the caller, who applies it to the document so everyone on the page sees it.
create or replace function notes.doc_restore(p_id bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v notes.page_versions%rowtype;
begin
  select * into v from notes.page_versions where id = p_id;
  if not found or auth.uid() is null or not (notes.owns_page(v.page_id) or notes.member_can_edit(v.page_id)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update notes.page_versions set sealed = true where page_id = v.page_id and not sealed;
  update notes.pages set title = v.title, icon = v.icon where id = v.page_id;
  return jsonb_build_object('title', v.title, 'icon', v.icon, 'content', v.content);
end $$;

-- Once a page has a document, its content changes only through it. An older version of the app
-- still open somewhere gets this error until it reloads, instead of overwriting what others wrote.
create or replace function notes.guard_doc_content()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.content is distinct from old.content
     and coalesce(current_setting('notes.doc_write', true), '') <> 'on'
     and exists (select 1 from notes.page_docs d where d.page_id = new.id) then
    raise exception 'This page is edited together now. Reload Margin to keep editing it.' using errcode = 'MDOC1';
  end if;
  return new;
end $$;

create trigger pages_guard_doc_content before update of content on notes.pages
  for each row execute function notes.guard_doc_content();

-- Grants ------------------------------------------------------------------------------------------

revoke all on notes.page_docs, notes.page_doc_updates from anon, authenticated;
grant select, insert, update, delete, truncate, references, trigger
  on notes.page_docs, notes.page_doc_updates to service_role;

revoke all on function notes.doc_announce(p_page_id uuid, p_seq bigint, p_data bytea) from public, anon, authenticated, service_role;
revoke all on function notes.doc_write_mirror(p_page_id uuid, p_from bigint, p_to bigint, p_content jsonb, p_search_text text) from public, anon, authenticated, service_role;
revoke all on function notes.guard_doc_content() from public, anon, authenticated, service_role;
revoke all on function notes.doc_access(p_page_id uuid) from public;
revoke all on function notes.topic_page(p_topic text) from public;
revoke all on function notes.doc_pull(p_page_id uuid, p_after bigint) from public;
revoke all on function notes.doc_pull_many(p_pages uuid[], p_after bigint[]) from public;
revoke all on function notes.doc_changes(p_since timestamptz) from public;
revoke all on function notes.doc_seed(p_page_id uuid, p_data text, p_seed_hash text, p_base jsonb) from public;
revoke all on function notes.doc_push(p_page_id uuid, p_data text, p_after bigint, p_content jsonb, p_search_text text) from public;
revoke all on function notes.doc_mirror(p_page_id uuid, p_seq bigint, p_content jsonb, p_search_text text) from public;
revoke all on function notes.doc_compact(p_page_id uuid, p_upto bigint, p_count integer, p_data text) from public;
revoke all on function notes.doc_restore(p_id bigint) from public;
revoke all on function notes.page_history_v3(p_page_id uuid) from public;

-- Link visitors without an account can watch a page live; the channel checks access with these.
grant execute on function notes.doc_access(p_page_id uuid) to anon, authenticated;
grant execute on function notes.topic_page(p_topic text) to anon, authenticated;
grant execute on function notes.doc_pull(p_page_id uuid, p_after bigint) to anon, authenticated;
grant execute on function notes.doc_pull_many(p_pages uuid[], p_after bigint[]) to authenticated;
grant execute on function notes.doc_changes(p_since timestamptz) to authenticated;
grant execute on function notes.doc_seed(p_page_id uuid, p_data text, p_seed_hash text, p_base jsonb) to authenticated;
grant execute on function notes.doc_push(p_page_id uuid, p_data text, p_after bigint, p_content jsonb, p_search_text text) to authenticated;
grant execute on function notes.doc_mirror(p_page_id uuid, p_seq bigint, p_content jsonb, p_search_text text) to authenticated;
grant execute on function notes.doc_compact(p_page_id uuid, p_upto bigint, p_count integer, p_data text) to authenticated;
grant execute on function notes.doc_restore(p_id bigint) to authenticated;
grant execute on function notes.page_history_v3(p_page_id uuid) to authenticated;

-- Realtime ----------------------------------------------------------------------------------------
-- A page's private channel, "page:<id>", carries its document's changes and where people's
-- cursors are. Anyone who can open the page can listen; only people who can edit it can send.

create policy notes_page_channel_read on realtime.messages for select to anon, authenticated
  using (realtime.messages.extension = 'broadcast'
         and notes.doc_access(notes.topic_page((select realtime.topic()))) is not null);
create policy notes_page_channel_write on realtime.messages for insert to authenticated
  with check (realtime.messages.extension = 'broadcast'
              and notes.doc_access(notes.topic_page((select realtime.topic()))) = 'edit');
