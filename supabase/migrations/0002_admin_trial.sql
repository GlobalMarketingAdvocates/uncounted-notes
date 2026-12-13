-- Uncounted — super admin + 14-day trial (round 2, Dec 13 2026)
-- Apply AFTER 0001_init.sql via Supabase SQL editor or `supabase db push`.
-- Idempotent: safe to re-run.
--
-- Security model:
--   * Regular users can never self-upgrade or self-admin. Column grants
--     technically allow UPDATE on the privileged columns (Postgres grants
--     are not row-aware), but a BEFORE trigger rejects any change to
--     plan / plan_status / trial_ends_at / is_admin / Stripe ids unless
--     the actor is already an admin (or the service role / SQL editor,
--     where auth.uid() is null).
--   * Admins read all profiles + per-user counts via admin_user_stats()
--     (counts only — admin UI never reads other users' note content).
--   * Notes/collections/attachments RLS is unchanged: own rows only,
--     even for admins.

-- ---------------------------------------------------------------- columns
alter table public.profiles
  add column if not exists is_admin boolean not null default false;
alter table public.profiles
  add column if not exists trial_ends_at timestamptz;
alter table public.profiles
  add column if not exists plan_status text not null default 'trialing';

-- Plan names: free/trial/personal/pro going forward; founding/migration
-- stay valid so any pre-round-2 rows (or a future founding offer) work.
alter table public.profiles drop constraint if exists profiles_plan_check;
alter table public.profiles
  add constraint profiles_plan_check
  check (plan in ('free', 'trial', 'personal', 'pro', 'founding', 'migration'));

alter table public.profiles drop constraint if exists profiles_plan_status_check;
alter table public.profiles
  add constraint profiles_plan_status_check
  check (plan_status in ('trialing', 'active', 'past_due', 'canceled', 'expired', 'free'));

-- Backfill: existing accounts get a trial window from their signup date.
update public.profiles
   set trial_ends_at = created_at + interval '14 days'
 where trial_ends_at is null;

update public.profiles
   set plan_status = case
         when plan in ('personal', 'pro', 'founding', 'migration') then 'active'
         when trial_ends_at > now() then 'trialing'
         else 'expired'
       end
 where plan_status is null or plan_status = 'trialing';

-- ------------------------------------------------------------ admin check
-- Security definer so RLS policies can call it without recursion.
create or replace function public.is_admin_user()
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1 from public.profiles
     where id = auth.uid() and is_admin
  );
$$;

revoke all on function public.is_admin_user() from public, anon;
grant execute on function public.is_admin_user() to authenticated;

-- ------------------------------------------------------- privileged guard
create or replace function public.profiles_guard_privileged()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Service role / SQL editor / migrations: no end-user JWT, always allowed.
  if auth.uid() is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if not public.is_admin_user() then
      -- Fallback profile insert (normally the signup trigger creates it):
      -- never admin, never a paid plan, trial capped at 14 days.
      new.is_admin := false;
      if new.plan not in ('free', 'trial') then
        raise exception 'plan is not client-writable';
      end if;
      if new.trial_ends_at is null or new.trial_ends_at > now() + interval '14 days' then
        new.trial_ends_at := now() + interval '14 days';
      end if;
      new.plan_status := 'trialing';
      new.stripe_customer_id := null;
      new.stripe_subscription_id := null;
    end if;
    return new;
  end if;

  -- UPDATE: non-admins may not touch privileged fields at all.
  if not public.is_admin_user() then
    if new.is_admin is distinct from old.is_admin
       or new.plan is distinct from old.plan
       or new.plan_status is distinct from old.plan_status
       or new.trial_ends_at is distinct from old.trial_ends_at
       or new.stripe_customer_id is distinct from old.stripe_customer_id
       or new.stripe_subscription_id is distinct from old.stripe_subscription_id
       or new.email is distinct from old.email then
      raise exception 'plan, trial, and admin fields are not client-writable';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_guard_privileged_trigger on public.profiles;
create trigger profiles_guard_privileged_trigger
  before insert or update on public.profiles
  for each row execute function public.profiles_guard_privileged();

-- ------------------------------------------------------------- signup trial
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles
    (id, email, display_name, plan, plan_status, trial_ends_at, is_admin)
  values (
    new.id,
    new.email,
    nullif(new.raw_user_meta_data ->> 'display_name', ''),
    'trial',
    'trialing',
    now() + interval '14 days',
    false
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- --------------------------------------------------------------------- RLS
-- Own row, or any row for admins.
drop policy if exists "profiles_select_own" on public.profiles;
drop policy if exists "profiles_select_own_or_admin" on public.profiles;
create policy "profiles_select_own_or_admin" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_admin_user());

drop policy if exists "profiles_insert_own_free" on public.profiles;
create policy "profiles_insert_own_free" on public.profiles
  for insert to authenticated
  with check (id = auth.uid() and plan in ('free', 'trial') and is_admin = false);

drop policy if exists "profiles_update_own" on public.profiles;
drop policy if exists "profiles_update_own_or_admin" on public.profiles;
create policy "profiles_update_own_or_admin" on public.profiles
  for update to authenticated
  using (id = auth.uid() or public.is_admin_user())
  with check (id = auth.uid() or public.is_admin_user());

-- ------------------------------------------------------------------ grants
-- Column grants are not row-aware: these let the admin UI write plan /
-- trial / is_admin, while the guard trigger above rejects the same
-- writes from non-admin actors. display_name stays user-editable.
revoke update on public.profiles from authenticated;
grant update (display_name, plan, plan_status, trial_ends_at, is_admin)
  on public.profiles to authenticated;

-- ------------------------------------------------------------ admin stats
-- Counts only. Raises for non-admins; never returns note content.
create or replace function public.admin_user_stats()
returns table (
  id uuid,
  email text,
  display_name text,
  plan text,
  plan_status text,
  is_admin boolean,
  trial_ends_at timestamptz,
  created_at timestamptz,
  note_count bigint,
  collection_count bigint
)
language plpgsql
security definer
set search_path = public
stable
as $$
begin
  if not public.is_admin_user() then
    raise exception 'admin only';
  end if;
  return query
    select p.id, p.email, p.display_name, p.plan, p.plan_status,
           p.is_admin, p.trial_ends_at, p.created_at,
           (select count(*) from public.notes n
             where n.user_id = p.id and n.deleted_at is null),
           (select count(*) from public.collections c
             where c.user_id = p.id)
      from public.profiles p
     order by p.created_at desc;
end;
$$;

revoke all on function public.admin_user_stats() from public, anon;
grant execute on function public.admin_user_stats() to authenticated;

-- ------------------------------------------------------------------ notes
-- Trial expiry is enforced in the client (read-only + export) for now.
-- Follow-up before live charging: RLS write policies on notes /
-- collections / attachments that also require an active trial or paid
-- plan (admins exempt), so a tampered client cannot write past expiry.
