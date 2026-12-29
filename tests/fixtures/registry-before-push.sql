-- Схема реестра до Web Push, e1d2d0d.
create table if not exists public.accounts (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  admin boolean not null default false,
  enabled boolean not null default true,
  password_hash text,
  invite_hash text,
  invite_expires_at timestamptz,
  database_name text not null unique,
  role_name text not null unique,
  db_password text not null,
  time_zone text not null,
  quota_mb integer check (quota_mb > 0),
  empty_bytes bigint not null default 0 check (empty_bytes >= 0),
  shared_key boolean not null default false,
  monthly_limit numeric check (monthly_limit >= 0),
  key_cipher text,
  key_suffix text,
  status text not null default 'creating' check (status in ('creating', 'ready', 'deleting', 'failed')),
  created_at timestamptz not null default now()
);
create unique index if not exists account_name_unique on public.accounts(lower(name));
create unique index if not exists account_admin_unique on public.accounts(admin) where admin;
create table if not exists public.sessions (
  token_hash text primary key,
  account_id uuid not null references public.accounts(id) on delete cascade,
  expires_at timestamptz not null
);
create index if not exists account_sessions on public.sessions(account_id);
create table if not exists public.login_attempts (
  bucket text primary key,
  attempts integer not null default 0,
  window_start timestamptz not null default now()
);
create table if not exists public.spend (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  started_at timestamptz not null default now(),
  cost numeric,
  shared boolean not null default false
);
create index if not exists account_spend on public.spend(account_id, started_at);
