-- Minimal Supabase roles and JWT helper for disposable integration tests only.
create role anon;
create role authenticated;
create role authenticator login;
grant authenticated, anon to authenticator;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$
  select (current_setting('request.jwt.claims', true)::jsonb ->> 'sub')::uuid;
$$;
grant usage on schema auth to authenticated;
