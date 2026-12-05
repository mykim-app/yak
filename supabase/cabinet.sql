-- 우리집 약장: 가족과 함께 쓰기용 테이블과 규칙
-- 쓰는 법: Supabase 대시보드 → SQL Editor → New query → 이 파일 내용을 전부 붙여 넣고 Run.
-- 여러 번 실행해도 됩니다(이미 있으면 건너뛰거나 새로 덮어씀). 다른 사이트의 테이블은 건드리지 않습니다(이름이 모두 yak_로 시작).

-- 1) 테이블
create table if not exists public.yak_homes (
  id uuid primary key default gen_random_uuid(),
  name text not null default '우리집',
  invite_code text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists public.yak_members (
  home_id uuid not null references public.yak_homes(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text,
  joined_at timestamptz not null default now(),
  primary key (home_id, user_id)
);
-- 한 사람은 약장 하나에만 속한다
create unique index if not exists yak_members_one_home on public.yak_members(user_id);

create table if not exists public.yak_items (
  id uuid primary key default gen_random_uuid(),
  home_id uuid not null references public.yak_homes(id) on delete cascade,
  barcode text,
  kind text not null default 'etc',          -- drug 의약품 / qd 의약외품 / hf 건강기능식품 / rx 조제약 / etc 직접 입력
  seq text,                                   -- 식약처 품목번호
  name text not null check (char_length(name) <= 200),
  company text,
  qty numeric check (qty is null or qty >= 0),
  unit text,
  expiry date,                                -- 사용기한
  opened date,                                -- 개봉일
  open_days int check (open_days is null or open_days between 0 and 3650), -- 개봉 후 사용 기간(일)
  place text,
  owner text,
  lot text,
  memo text check (memo is null or char_length(memo) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);
create index if not exists yak_items_home on public.yak_items(home_id);

-- 바코드 ↔ 제품 연결을 약장마다 기억(식약처 자료에 없는 바코드를 한 번 연결하면 다음부터 바로 찾음)
create table if not exists public.yak_codes (
  home_id uuid not null references public.yak_homes(id) on delete cascade,
  barcode text not null,
  kind text, seq text, name text, company text,
  primary key (home_id, barcode)
);

-- 2) 내 약장 번호 (규칙 안에서 쓰는 함수)
create or replace function public.yak_home_of_me() returns uuid
language sql stable security definer set search_path = public as $$
  select home_id from public.yak_members where user_id = auth.uid() limit 1
$$;

-- 3) 행 단위 보안: 같은 약장 사람만 보고 고칠 수 있다
alter table public.yak_homes   enable row level security;
alter table public.yak_members enable row level security;
alter table public.yak_items   enable row level security;
alter table public.yak_codes   enable row level security;

drop policy if exists yak_homes_read on public.yak_homes;
create policy yak_homes_read on public.yak_homes for select to authenticated using (id = public.yak_home_of_me());

drop policy if exists yak_members_read on public.yak_members;
create policy yak_members_read on public.yak_members for select to authenticated using (home_id = public.yak_home_of_me());

drop policy if exists yak_items_all on public.yak_items;
create policy yak_items_all on public.yak_items for all to authenticated
  using (home_id = public.yak_home_of_me()) with check (home_id = public.yak_home_of_me());

drop policy if exists yak_codes_all on public.yak_codes;
create policy yak_codes_all on public.yak_codes for all to authenticated
  using (home_id = public.yak_home_of_me()) with check (home_id = public.yak_home_of_me());

-- 수정 시각 자동 기록
create or replace function public.yak_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); new.updated_by := auth.uid(); return new; end $$;
drop trigger if exists yak_items_touch on public.yak_items;
create trigger yak_items_touch before update on public.yak_items for each row execute function public.yak_touch();

-- 4) 화면에서 부르는 함수
-- 초대 코드: 헷갈리는 글자(0, O, 1, I)를 뺀 8자리
create or replace function public.yak_make_code() returns text
language plpgsql volatile set search_path = public as $$
declare c text;
begin
  loop
    select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '') into c
      from generate_series(1, 8);
    exit when not exists (select 1 from public.yak_homes where invite_code = c);
  end loop;
  return c;
end $$;

create or replace function public.yak_home_json(h uuid) returns json
language sql stable security definer set search_path = public as $$
  select json_build_object('id', x.id, 'name', x.name, 'invite_code', x.invite_code,
    'members', coalesce((select json_agg(m.email order by m.joined_at) from public.yak_members m where m.home_id = x.id), '[]'::json))
  from public.yak_homes x where x.id = h
$$;

-- 내 약장 (없으면 새로 만듦)
create or replace function public.yak_my_home() returns json
language plpgsql security definer set search_path = public as $$
declare h uuid;
begin
  if auth.uid() is null then raise exception '로그인이 필요합니다'; end if;
  select home_id into h from public.yak_members where user_id = auth.uid();
  if h is null then
    insert into public.yak_homes(invite_code) values (public.yak_make_code()) returning id into h;
    insert into public.yak_members(home_id, user_id, email) values (h, auth.uid(), auth.jwt() ->> 'email');
  end if;
  return public.yak_home_json(h);
end $$;

-- 초대 코드로 다른 약장에 합류. 혼자 쓰던 약장이면 그 안의 약을 함께 옮긴다.
create or replace function public.yak_join(code text) returns json
language plpgsql security definer set search_path = public as $$
declare target uuid; old uuid; cnt int;
begin
  if auth.uid() is null then raise exception '로그인이 필요합니다'; end if;
  select id into target from public.yak_homes where invite_code = upper(trim(code));
  if target is null then raise exception '초대 코드가 맞지 않습니다'; end if;
  select home_id into old from public.yak_members where user_id = auth.uid();
  if old = target then return public.yak_home_json(target); end if;
  if old is not null then
    select count(*) into cnt from public.yak_members where home_id = old;
    if cnt = 1 then
      update public.yak_items set home_id = target where home_id = old;
      insert into public.yak_codes(home_id, barcode, kind, seq, name, company)
        select target, barcode, kind, seq, name, company from public.yak_codes where home_id = old
        on conflict do nothing;
      delete from public.yak_homes where id = old;
    else
      delete from public.yak_members where home_id = old and user_id = auth.uid();
    end if;
  end if;
  insert into public.yak_members(home_id, user_id, email) values (target, auth.uid(), auth.jwt() ->> 'email');
  return public.yak_home_json(target);
end $$;

create or replace function public.yak_rename(new_name text) returns json
language plpgsql security definer set search_path = public as $$
declare h uuid := public.yak_home_of_me();
begin
  if h is null then raise exception '약장이 없습니다'; end if;
  update public.yak_homes set name = left(coalesce(nullif(trim(new_name), ''), '우리집'), 30) where id = h;
  return public.yak_home_json(h);
end $$;

create or replace function public.yak_new_invite() returns json
language plpgsql security definer set search_path = public as $$
declare h uuid := public.yak_home_of_me();
begin
  if h is null then raise exception '약장이 없습니다'; end if;
  update public.yak_homes set invite_code = public.yak_make_code() where id = h;
  return public.yak_home_json(h);
end $$;

-- 로그인하지 않은 사용자는 함수를 부를 수 없게
revoke all on function public.yak_home_of_me(), public.yak_make_code(), public.yak_home_json(uuid),
  public.yak_my_home(), public.yak_join(text), public.yak_rename(text), public.yak_new_invite() from public, anon;
grant execute on function public.yak_home_of_me(), public.yak_my_home(), public.yak_join(text),
  public.yak_rename(text), public.yak_new_invite() to authenticated;
grant select, insert, update, delete on public.yak_items, public.yak_codes to authenticated;
grant select on public.yak_homes, public.yak_members to authenticated;
