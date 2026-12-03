-- Run in Supabase SQL Editor. Personal-only catalog: every row belongs to auth.uid().
create extension if not exists pgcrypto;

create table if not exists public.rides (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  youtube_video_id text not null,
  youtube_url text not null,
  title text not null default 'Untitled ride',
  channel_name text not null default '',
  thumbnail_url text,
  route_source text not null default 'manual',
  route_source_url text,
  gpx_storage_path text not null,
  gpx_sha256 text not null,
  distance_m bigint not null default 0 check (distance_m >= 0),
  elevation_gain_m bigint not null default 0 check (elevation_gain_m >= 0),
  has_elevation boolean not null default false,
  has_timestamps boolean not null default false,
  point_count integer not null default 0 check (point_count >= 2),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, youtube_video_id)
);

create index if not exists rides_user_created_idx on public.rides (user_id, created_at desc);

create or replace function public.set_rides_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end;
$$;
drop trigger if exists rides_updated_at on public.rides;
create trigger rides_updated_at before update on public.rides
for each row execute function public.set_rides_updated_at();
alter table public.rides enable row level security;

drop policy if exists "Users can read their own rides" on public.rides;
create policy "Users can read their own rides" on public.rides for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists "Users can insert their own rides" on public.rides;
create policy "Users can insert their own rides" on public.rides for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists "Users can update their own rides" on public.rides;
create policy "Users can update their own rides" on public.rides for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "Users can delete their own rides" on public.rides;
create policy "Users can delete their own rides" on public.rides for delete to authenticated using ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.rides to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('gpx-routes', 'gpx-routes', false, 12582912, array['application/gpx+xml','application/xml','text/xml','application/octet-stream'])
on conflict (id) do update set public = false, file_size_limit = 12582912, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Users can read their own GPX files" on storage.objects;
create policy "Users can read their own GPX files" on storage.objects for select to authenticated
using (bucket_id = 'gpx-routes' and (storage.foldername(name))[1] = (select auth.uid())::text);
drop policy if exists "Users can upload their own GPX files" on storage.objects;
create policy "Users can upload their own GPX files" on storage.objects for insert to authenticated
with check (bucket_id = 'gpx-routes' and (storage.foldername(name))[1] = (select auth.uid())::text);
drop policy if exists "Users can delete their own GPX files" on storage.objects;
create policy "Users can delete their own GPX files" on storage.objects for delete to authenticated
using (bucket_id = 'gpx-routes' and (storage.foldername(name))[1] = (select auth.uid())::text);
