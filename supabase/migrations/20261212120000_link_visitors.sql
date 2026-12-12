-- People signed in who open a page through "Anyone with the link" show on it, by name and photo
-- (never email), to its owner and people with full access only. People with full access also see
-- who opened a page before, as its owner does.
--
-- Run once in the SQL editor of an existing project. supabase/schema.sql has all of it for new ones.

set check_function_bodies = off;

-- Is the page open to anyone with the link (its own, or one on a page above it), outside the trash?
create or replace function notes.link_covers(p_page_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  with recursive up as (
    select p.id, p.parent_id, p.is_archived, 0 as depth from notes.pages p where p.id = p_page_id
    union all
    select p.id, p.parent_id, p.is_archived, up.depth + 1
    from notes.pages p join up on p.id = up.parent_id
    where up.depth < 200
  )
  select exists (select 1 from up join notes.shares s on s.page_id = up.id)
    and not exists (select 1 from up where up.is_archived);
$$;

-- Check in on a page you have open (p_here false: you're leaving it) and see who else is here.
-- Its owner and people with full access also see who opened it before, when, and how many times,
-- and the people signed in who came through the link, who themselves see nobody.
create or replace function notes.page_presence(p_page_id uuid, p_here boolean default true)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_owner uuid;
  v_invited boolean;
  v_link boolean;
  v_all boolean;
begin
  if v_uid is null then return null; end if;
  select p.owner_id into v_owner from notes.pages p where p.id = p_page_id;
  if v_owner is null then return null; end if;
  v_invited := notes.invited_or_owner(p_page_id, v_uid);
  v_link := notes.link_covers(p_page_id);
  if not (v_invited or v_link) then return null; end if;
  if not notes.hides_views(v_uid) then
    insert into notes.page_views as v (page_id, user_id, here_until)
    values (p_page_id, v_uid, case when p_here then now() + interval '25 seconds' else now() end)
    on conflict (page_id, user_id) do update set
      visits = v.visits + case when v.last_seen_at < now() - interval '30 minutes' then 1 else 0 end,
      last_seen_at = now(),
      here_until = excluded.here_until;
  end if;
  if not v_invited then
    return jsonb_build_object('owner_view', false, 'sees_views', false, 'people', '[]'::jsonb);
  end if;
  v_all := v_uid = v_owner or notes.can_manage_sharing(p_page_id);
  return jsonb_build_object(
    'owner_view', v_uid = v_owner,
    'sees_views', v_all,
    'people', coalesce((
      select jsonb_agg(x.person order by x.here desc, x.last_seen_at desc)
      from (
        select v.here_until > now() as here, v.last_seen_at, jsonb_build_object(
          'id', v.user_id,
          'name', notes.user_name(v.user_id),
          'avatar', nullif(u.raw_user_meta_data ->> 'avatar_url', ''),
          'email', case when (v_all and a.invited) or v.user_id = v_owner then u.email end,
          'owner', v.user_id = v_owner,
          'here', v.here_until > now(),
          'editing', exists (
            select 1 from notes.page_locks l
            where l.page_id = p_page_id and l.user_id = v.user_id and l.expires_at > now()),
          'via_link', not a.invited,
          'last_seen_at', case when v_all then v.last_seen_at end,
          'visits', case when v_all then v.visits end
        ) as person
        from notes.page_views v
        join auth.users u on u.id = v.user_id
        cross join lateral (select notes.invited_or_owner(p_page_id, v.user_id) as invited) a
        where v.page_id = p_page_id and v.user_id <> v_uid
          and (v.here_until > now() or v_all)
          and not notes.hides_views(v.user_id)
          and (a.invited or (v_all and v_link))
        order by v.here_until > now() desc, v.last_seen_at desc
        limit 50
      ) x
    ), '[]'::jsonb)
  );
end $$;

revoke all on function notes.link_covers(p_page_id uuid) from public, anon, authenticated, service_role;
