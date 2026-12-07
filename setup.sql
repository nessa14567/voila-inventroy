-- Voilà Inventory — one-time Supabase setup (free plan).
-- Paste this whole file into Supabase → SQL Editor → New query → Run.
-- Safe to run more than once.

-- 1) One shared inventory record for the whole team, with a version number
--    so two people saving at the same moment can never overwrite each other.
create table if not exists public.inventory_state (
  id          int primary key default 1 check (id = 1),
  version     bigint not null default 0,
  data        jsonb  not null default '{}'::jsonb,
  updated_at  timestamptz not null default now(),
  updated_by  text
);
insert into public.inventory_state (id) values (1) on conflict (id) do nothing;

alter table public.inventory_state enable row level security;

drop policy if exists "team can read inventory" on public.inventory_state;
create policy "team can read inventory" on public.inventory_state
  for select to authenticated using (true);
-- No insert/update/delete policies: changes only go through save_inventory() below.

-- 2) Save = "compare and swap". Succeeds only if nobody else saved since you loaded.
--    Returns the new version, or NULL if someone else saved first (the app then reloads and retries).
create or replace function public.save_inventory(expected_version bigint, new_data jsonb)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare new_version bigint;
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  if jsonb_typeof(new_data) <> 'object' or jsonb_typeof(new_data->'items') <> 'array' then
    raise exception 'Invalid inventory data';
  end if;
  update public.inventory_state
     set data = new_data,
         version = version + 1,
         updated_at = now(),
         updated_by = coalesce(auth.jwt() ->> 'email', auth.uid()::text)
   where id = 1 and version = expected_version
  returning version into new_version;
  return new_version;
end;
$$;

revoke all on function public.save_inventory(bigint, jsonb) from public, anon;
grant execute on function public.save_inventory(bigint, jsonb) to authenticated;

-- 3) Live updates: other team members' screens refresh when anyone saves.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'inventory_state'
  ) then
    alter publication supabase_realtime add table public.inventory_state;
  end if;
end $$;

-- 4) Photo storage: public-read bucket (photos open by link), only signed-in team can upload/delete.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('item-images', 'item-images', true, 2097152, array['image/webp', 'image/jpeg', 'image/png'])
on conflict (id) do update
  set public = true, file_size_limit = 2097152, allowed_mime_types = array['image/webp', 'image/jpeg', 'image/png'];

drop policy if exists "team can upload item images" on storage.objects;
create policy "team can upload item images" on storage.objects
  for insert to authenticated with check (bucket_id = 'item-images');

drop policy if exists "team can delete item images" on storage.objects;
create policy "team can delete item images" on storage.objects
  for delete to authenticated using (bucket_id = 'item-images');

drop policy if exists "team can read item images" on storage.objects;
create policy "team can read item images" on storage.objects
  for select to authenticated using (bucket_id = 'item-images');
