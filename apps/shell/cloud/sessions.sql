-- Run in the Supabase SQL editor for a new project or to upgrade an existing one.
begin;
create table if not exists public.mars_sessions (
  owner uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  revision integer not null default 1 check (revision > 0),
  payload jsonb check (octet_length(payload::text) <= 8388608)
);
-- Keep only a generation and revision after removal. Never reset either on resume.
alter table public.mars_sessions
  alter column payload drop not null,
  add column if not exists generation integer not null default 0 check (generation >= 0);
alter table public.mars_sessions enable row level security;
revoke all on public.mars_sessions from public, anon, authenticated;
grant select on public.mars_sessions to authenticated;
drop policy if exists own_sessions on public.mars_sessions;
create policy own_sessions on public.mars_sessions for select to authenticated
  using (owner = (select auth.uid()));

-- Only these RPCs can write. Legacy clients can sync until the first removal.
drop function if exists public.mars_save(integer, jsonb);
create or replace function public.mars_save(expected integer, snapshot jsonb,
  expected_generation integer default 0)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or snapshot is null then return false; end if;
  if expected = 0 and expected_generation = 0 then
    insert into public.mars_sessions(owner, payload) values(auth.uid(), snapshot)
      on conflict do nothing;
  else
    update public.mars_sessions set payload = snapshot, revision = revision + 1
      where owner = auth.uid() and revision = expected and generation = expected_generation;
  end if;
  return found;
end;
$$;
revoke all on function public.mars_save from public, anon;
grant execute on function public.mars_save to authenticated;

-- A device may still be preparing its first upload, even if there is no row yet.
create or replace function public.mars_delete_history(expected_generation integer)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then return false; end if;
  if expected_generation = 0 then
    insert into public.mars_sessions(owner, generation, payload) values(auth.uid(), 1, null)
      on conflict do nothing;
    if found then return true; end if;
  end if;
  update public.mars_sessions set payload = null, revision = revision + 1, generation = generation + 1
    where owner = auth.uid() and generation = expected_generation;
  return found;
end;
$$;
revoke all on function public.mars_delete_history from public, anon;
grant execute on function public.mars_delete_history to authenticated;
notify pgrst, 'reload schema';
commit;
