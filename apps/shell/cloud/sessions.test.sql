-- Disposable stack only. Cover writes the current desktop will never send.
begin;
insert into auth.users (id) values ('10000000-0000-4000-8000-000000000001');
set local role authenticated;
set local request.jwt.claims = '{"sub":"10000000-0000-4000-8000-000000000001"}';
do $$
begin
  assert not has_column_privilege('public.mars_sessions', 'payload', 'INSERT');
  assert not has_column_privilege('public.mars_sessions', 'payload', 'UPDATE');
  assert not has_table_privilege('public.mars_sessions', 'DELETE');
  assert not has_function_privilege('anon', 'public.mars_delete_history(integer)', 'EXECUTE');

  -- Removal before a first save must also fence a delayed insert.
  assert public.mars_delete_history(0);
  assert not public.mars_save(0, '{"chat":"late"}');
  assert not public.mars_save(1, '{"chat":"legacy"}');
  assert public.mars_save(1, '{"chat":"resumed"}', 1);
  assert not public.mars_delete_history(0);
  assert not public.mars_save(2, '{"chat":"legacy"}');
  assert (select payload->>'chat' = 'resumed' from public.mars_sessions);

  assert public.mars_delete_history(1);
  assert (select payload is null and generation = 2 and revision = 3 from public.mars_sessions);
  assert not public.mars_save(3, '{"chat":"stale"}', 1);
end;
$$;
rollback;
