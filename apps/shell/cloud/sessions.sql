-- Run once in the Supabase SQL editor.
begin;
create table public.mars_sessions (
  owner uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  revision integer not null default 1 check (revision > 0),
  payload jsonb not null check (octet_length(payload::text) <= 8388608)
);
alter table public.mars_sessions enable row level security;
revoke all on public.mars_sessions from public, anon, authenticated;
grant select, insert(payload), update(payload, revision) on public.mars_sessions to authenticated;
create policy own_sessions on public.mars_sessions to authenticated
  using (owner = (select auth.uid())) with check (owner = (select auth.uid()));

-- The unique owner and conditional update serialize competing devices.
create function public.mars_save(expected integer, snapshot jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if expected = 0 then
    insert into public.mars_sessions(payload) values(snapshot) on conflict do nothing;
  else
    update public.mars_sessions set payload = snapshot, revision = revision + 1
      where owner = auth.uid() and revision = expected;
  end if;
  return found;
end;
$$;
revoke all on function public.mars_save from public, anon;
grant execute on function public.mars_save to authenticated;
commit;
