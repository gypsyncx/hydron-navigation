-- Hydron Navigation: üyelik, gruplar ve konum paylaşımı
-- Supabase > SQL Editor'e yapıştırıp "Run" ile bir kez çalıştırın.

-- Profiller: her kullanıcı için ad ve tekne bilgisi
create table if not exists public.profiles (
  id uuid primary key references auth.users on delete cascade,
  full_name text not null default '',
  boat_name text not null default '',
  boat_type text not null default '',
  sharing boolean not null default false,       -- konumumu gruplarımla paylaş
  created_at timestamptz not null default now()
);

-- Gruplar: üyeler davet koduyla katılır
create table if not exists public.groups (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  invite_code text not null unique default upper(substr(md5(random()::text), 1, 6)),
  owner uuid not null references auth.users on delete cascade default auth.uid(),
  created_at timestamptz not null default now()
);

create table if not exists public.group_members (
  group_id uuid references public.groups on delete cascade,
  user_id uuid references auth.users on delete cascade default auth.uid(),
  joined_at timestamptz not null default now(),
  primary key (group_id, user_id)
);

-- Son konum (kullanıcı başına tek satır)
create table if not exists public.positions (
  user_id uuid primary key references auth.users on delete cascade default auth.uid(),
  lng double precision not null,
  lat double precision not null,
  sog real,
  cog real,
  updated_at timestamptz not null default now()
);

-- Yardımcı: iki kullanıcı ortak bir grupta mı?
create or replace function public.shares_group(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from group_members m1 join group_members m2 on m1.group_id = m2.group_id
    where m1.user_id = a and m2.user_id = b
  );
$$;

-- Koda göre gruba katılma (kod bilinmeden grup listelenemez)
create or replace function public.join_group(code text) returns uuid
language plpgsql security definer set search_path = public as $$
declare gid uuid;
begin
  select id into gid from groups where invite_code = upper(trim(code));
  if gid is null then raise exception 'invalid_code'; end if;
  insert into group_members(group_id, user_id) values (gid, auth.uid()) on conflict do nothing;
  return gid;
end; $$;

-- Grup kurulunca kurucuyu üye yap
create or replace function public.add_owner_member() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into group_members(group_id, user_id) values (new.id, new.owner) on conflict do nothing;
  return new;
end; $$;
drop trigger if exists groups_owner_member on public.groups;
create trigger groups_owner_member after insert on public.groups for each row execute function public.add_owner_member();

-- Yeni kullanıcıya boş profil
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles(id, full_name, boat_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', ''), coalesce(new.raw_user_meta_data->>'boat_name', ''))
  on conflict do nothing;
  return new;
end; $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- Satır düzeyi güvenlik
alter table public.profiles enable row level security;
alter table public.groups enable row level security;
alter table public.group_members enable row level security;
alter table public.positions enable row level security;

drop policy if exists "profil: kendim ve grup arkadaşlarım" on public.profiles;
create policy "profil: kendim ve grup arkadaşlarım" on public.profiles for select to authenticated
  using (id = auth.uid() or public.shares_group(auth.uid(), id));
drop policy if exists "profil: kendimi düzenlerim" on public.profiles;
create policy "profil: kendimi düzenlerim" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists "grup: üyesi olduklarım" on public.groups;
create policy "grup: üyesi olduklarım" on public.groups for select to authenticated
  using (owner = auth.uid() or exists (select 1 from group_members m where m.group_id = id and m.user_id = auth.uid()));
drop policy if exists "grup: kurabilirim" on public.groups;
create policy "grup: kurabilirim" on public.groups for insert to authenticated with check (owner = auth.uid());
drop policy if exists "grup: kurucu siler" on public.groups;
create policy "grup: kurucu siler" on public.groups for delete to authenticated using (owner = auth.uid());

drop policy if exists "üyelik: gruplarımın üyeleri" on public.group_members;
create policy "üyelik: gruplarımın üyeleri" on public.group_members for select to authenticated
  using (user_id = auth.uid() or public.shares_group(auth.uid(), user_id));
drop policy if exists "üyelik: ayrılabilirim" on public.group_members;
create policy "üyelik: ayrılabilirim" on public.group_members for delete to authenticated using (user_id = auth.uid());

-- Konum: yalnızca paylaşımı açık olan grup arkadaşlarının konumu görülür
drop policy if exists "konum: görme" on public.positions;
create policy "konum: görme" on public.positions for select to authenticated
  using (user_id = auth.uid() or (public.shares_group(auth.uid(), user_id)
    and exists (select 1 from profiles p where p.id = user_id and p.sharing)));
drop policy if exists "konum: kendim yazarım" on public.positions;
create policy "konum: kendim yazarım" on public.positions for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "konum: kendim güncellerim" on public.positions;
create policy "konum: kendim güncellerim" on public.positions for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "konum: kendim silerim" on public.positions;
create policy "konum: kendim silerim" on public.positions for delete to authenticated using (user_id = auth.uid());

-- Canlı güncellemeler
do $$ begin
  alter publication supabase_realtime add table public.positions;
exception when duplicate_object then null; end $$;

-- Yetkiler: giriş yapmış kullanıcılar tablolara erişir (satırları yukarıdaki kurallar süzer)
grant usage on schema public to authenticated;
grant select, update on public.profiles to authenticated;
grant select, insert, delete on public.groups to authenticated;
grant select, delete on public.group_members to authenticated;
grant select, insert, update, delete on public.positions to authenticated;
revoke execute on function public.join_group(text) from public, anon;
grant execute on function public.join_group(text) to authenticated;
revoke execute on function public.shares_group(uuid, uuid) from public, anon;
grant execute on function public.shares_group(uuid, uuid) to authenticated;
