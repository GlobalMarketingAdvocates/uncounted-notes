-- Uncounted — initial schema (Supabase / Postgres)
-- Apply via Supabase SQL editor (paste whole file) or `supabase db push`.
-- Safe to re-run only on a fresh project: CREATE TABLE statements will error
-- if the tables already exist. Policies/triggers use drop-if-exists guards.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- profiles
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  display_name text,
  plan text not null default 'free'
    check (plan in ('free', 'founding', 'migration')),
  stripe_customer_id text,
  stripe_subscription_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------- collections
-- kind 'notebook' = Evernote-style notebook; 'collection' = Mem-style
-- collection. parent_id groups notebooks into stacks (Evernote) or nests
-- collections. A note's primary home is notes.collection_id; membership in
-- additional collections lives in note_collections.
create table if not exists public.collections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 200),
  kind text not null default 'collection'
    check (kind in ('notebook', 'collection')),
  parent_id uuid references public.collections (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists collections_user_idx on public.collections (user_id);
create index if not exists collections_parent_idx on public.collections (parent_id);

-- ------------------------------------------------------------------- notes
create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null default '',
  body_md text not null default '',
  collection_id uuid references public.collections (id) on delete set null,
  tags text[] not null default '{}',
  source text not null default 'manual'
    check (source in ('mem', 'evernote', 'manual')),
  source_id text,
  pinned boolean not null default false,
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  -- Full-text search over title + body + tags, maintained by trigger
  -- (array_to_string is not immutable, so a generated column fails).
  fts tsvector
);
create index if not exists notes_user_updated_idx
  on public.notes (user_id, updated_at desc);
create index if not exists notes_collection_idx on public.notes (collection_id);
create index if not exists notes_tags_idx on public.notes using gin (tags);
create index if not exists notes_fts_idx on public.notes using gin (fts);
-- Import dedupe: re-importing the same Mem/Evernote export must not
-- duplicate notes. Client upserts on (user_id, source, source_id).
create unique index if not exists notes_source_dedupe_idx
  on public.notes (user_id, source, source_id)
  where source_id is not null;

-- ------------------------------------------------------- note_collections
create table if not exists public.note_collections (
  note_id uuid not null references public.notes (id) on delete cascade,
  collection_id uuid not null
    references public.collections (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (note_id, collection_id)
);
create index if not exists note_collections_collection_idx
  on public.note_collections (collection_id);
create index if not exists note_collections_user_idx
  on public.note_collections (user_id);

-- ------------------------------------------------------------- attachments
-- File bytes live in the private 'attachments' storage bucket under
-- <user_id>/<attachment_id>/<filename>; this row is the metadata.
create table if not exists public.attachments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  note_id uuid references public.notes (id) on delete set null,
  filename text not null,
  mime text,
  size bigint check (size is null or size >= 0),
  storage_path text not null,
  created_at timestamptz not null default now()
);
create index if not exists attachments_user_idx on public.attachments (user_id);
create index if not exists attachments_note_idx on public.attachments (note_id);

-- ---------------------------------------------------------------- triggers
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

drop trigger if exists collections_set_updated_at on public.collections;
create trigger collections_set_updated_at
  before update on public.collections
  for each row execute function public.set_updated_at();

-- NOTE: notes.updated_at is the sync conflict clock (last-write-wins).
-- The client sets it explicitly on upsert so an offline edit keeps its
-- original edit time; therefore no auto-update trigger on notes.

-- Auto-create a profile row when a user signs up.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, display_name)
  values (
    new.id,
    new.email,
    nullif(new.raw_user_meta_data ->> 'display_name', '')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();


create or replace function public.notes_fts_update()
returns trigger
language plpgsql
as $$
begin
  new.fts = to_tsvector(
    'english',
    coalesce(new.title, '') || ' ' ||
    coalesce(new.body_md, '') || ' ' ||
    array_to_string(new.tags, ' ')
  );
  return new;
end;
$$;

drop trigger if exists notes_fts_trigger on public.notes;
create trigger notes_fts_trigger
  before insert or update of title, body_md, tags on public.notes
  for each row execute function public.notes_fts_update();

-- --------------------------------------------------------------------- RLS
alter table public.profiles enable row level security;
alter table public.collections enable row level security;
alter table public.notes enable row level security;
alter table public.note_collections enable row level security;
alter table public.attachments enable row level security;

-- profiles: own row only. Insert is a fallback (trigger normally creates
-- it) and may only claim the free plan. Plan/Stripe columns are writable
-- only by the service role (webhook) — see column grants below.
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select to authenticated using (id = auth.uid());
drop policy if exists "profiles_insert_own_free" on public.profiles;
create policy "profiles_insert_own_free" on public.profiles
  for insert to authenticated
  with check (id = auth.uid() and plan = 'free');
drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- collections / notes / note_collections / attachments: own rows only.
drop policy if exists "collections_all_own" on public.collections;
create policy "collections_all_own" on public.collections
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "notes_all_own" on public.notes;
create policy "notes_all_own" on public.notes
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "note_collections_all_own" on public.note_collections;
create policy "note_collections_all_own" on public.note_collections
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "attachments_all_own" on public.attachments;
create policy "attachments_all_own" on public.attachments
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ------------------------------------------------------------------ grants
-- Data API access for signed-in users (RLS still applies row-by-row).
-- Nothing for anon: guest/local mode never touches the backend.
revoke all on public.profiles, public.collections, public.notes,
  public.note_collections, public.attachments from anon;
grant select, insert, update, delete on public.collections, public.notes,
  public.note_collections, public.attachments to authenticated;
grant select, insert on public.profiles to authenticated;
-- Users may edit only their display name; plan/Stripe fields are
-- service-role only (prevents self-upgrading via the API).
revoke update on public.profiles from authenticated;
grant update (display_name) on public.profiles to authenticated;

-- ----------------------------------------------------------------- storage
-- Private bucket; objects live under <user_id>/... and policies pin each
-- user to their own folder.
insert into storage.buckets (id, name, public)
values ('attachments', 'attachments', false)
on conflict (id) do nothing;

drop policy if exists "attachments_select_own_folder" on storage.objects;
create policy "attachments_select_own_folder" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'attachments'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "attachments_insert_own_folder" on storage.objects;
create policy "attachments_insert_own_folder" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'attachments'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "attachments_update_own_folder" on storage.objects;
create policy "attachments_update_own_folder" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'attachments'
    and (storage.foldername(name))[1] = auth.uid()::text
  )
  with check (
    bucket_id = 'attachments'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "attachments_delete_own_folder" on storage.objects;
create policy "attachments_delete_own_folder" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'attachments'
    and (storage.foldername(name))[1] = auth.uid()::text
  );
