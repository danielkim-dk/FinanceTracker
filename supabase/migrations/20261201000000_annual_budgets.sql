begin;

create table public.budgets (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  budget_year integer not null check (budget_year between 1900 and 2100),
  label text not null check (char_length(label) between 1 and 60 and label = btrim(label)),
  limit_cents bigint not null check (limit_cents between 1 and 99999999999),
  constraint budgets_owner_id_unique unique (user_id, id)
);

create unique index budgets_owner_year_label_unique
  on public.budgets (user_id, budget_year, lower(label));

create table public.budget_categories (
  user_id uuid not null default auth.uid(),
  budget_id uuid not null,
  category_id uuid not null,
  primary key (user_id, budget_id, category_id),
  constraint budget_categories_budget_owner_fkey
    foreign key (user_id, budget_id) references public.budgets (user_id, id) on delete cascade,
  constraint budget_categories_category_owner_fkey
    foreign key (user_id, category_id) references public.categories (user_id, id) on delete cascade
);

create index budget_categories_category_owner
  on public.budget_categories (user_id, category_id);

alter table public.budgets enable row level security;
alter table public.budget_categories enable row level security;

revoke all on public.budgets, public.budget_categories from public, anon, authenticated;
grant select, insert, delete on public.budgets to authenticated;
grant update (label, limit_cents) on public.budgets to authenticated;
grant select, insert, delete on public.budget_categories to authenticated;

create policy budgets_read on public.budgets for select to authenticated
  using ((select auth.uid()) = user_id);
create policy budgets_create on public.budgets for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy budgets_update on public.budgets for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy budgets_delete on public.budgets for delete to authenticated
  using ((select auth.uid()) = user_id);

create policy budget_categories_read on public.budget_categories for select to authenticated
  using ((select auth.uid()) = user_id);
create policy budget_categories_create on public.budget_categories for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy budget_categories_delete on public.budget_categories for delete to authenticated
  using ((select auth.uid()) = user_id);

create function app_private.validate_budget_category() returns trigger
  language plpgsql security invoker set search_path = '' as $$
declare
  category_kind text;
  removed boolean;
begin
  select c.kind, c.archived into category_kind, removed
  from public.categories c
  where c.user_id = new.user_id and c.id = new.category_id
  for share;

  if not found or category_kind <> 'expense' or removed then
    raise exception 'Choose an active expense category from your account.'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function app_private.validate_budget_category() from public, anon, authenticated;

create trigger validate_budget_category before insert on public.budget_categories
  for each row execute function app_private.validate_budget_category();

create function public.save_annual_budget(
  p_user_id uuid,
  p_action text,
  p_id uuid,
  p_year integer,
  p_label text,
  p_limit_cents bigint,
  p_category_ids uuid[]
) returns void
  language plpgsql security invoker set search_path = '' as $$
declare
  saved_label text;
  saved_limit bigint;
  requested_ids uuid[];
  inserted boolean := false;
begin
  if p_user_id is null or p_user_id is distinct from (select auth.uid()) then
    raise exception 'Your session changed. Sign in again before saving.'
      using errcode = '42501';
  end if;
  if p_action is null or p_action not in ('create', 'edit')
     or p_id is null or p_year is null or p_year not between 1900 and 2100
     or p_label is null or char_length(p_label) not between 1 and 60 or p_label <> btrim(p_label)
     or p_limit_cents is null or p_limit_cents not between 1 and 99999999999
     or p_category_ids is null or coalesce(array_ndims(p_category_ids), 1) <> 1
     or exists (select 1 from unnest(p_category_ids) as requested(id) where id is null) then
    raise exception 'Check the budget details.' using errcode = '22023';
  end if;

  requested_ids := array(
    select distinct id from unnest(p_category_ids) as requested(id) order by id
  );
  if cardinality(requested_ids) <> cardinality(p_category_ids) then
    raise exception 'Choose each expense category once.' using errcode = '22023';
  end if;

  if p_action = 'create' then
    insert into public.budgets (id, user_id, budget_year, label, limit_cents)
      values (p_id, p_user_id, p_year, p_label, p_limit_cents)
      on conflict do nothing;
    inserted := found;
  end if;

  select b.label, b.limit_cents into saved_label, saved_limit
  from public.budgets b
  where b.user_id = p_user_id and b.id = p_id and b.budget_year = p_year
  for update;

  if not found then
    if p_action = 'create' then
      if exists (
        select 1 from public.budgets b
        where b.user_id = p_user_id
          and b.budget_year = p_year
          and lower(b.label) = lower(p_label)
      ) then
        raise exception 'A budget with that name already exists for this year.'
          using errcode = '23505', constraint = 'budgets_owner_year_label_unique';
      end if;
      raise exception 'This budget ID already exists with different details. Refresh your budgets.'
        using errcode = '23505';
    end if;
    raise exception 'This budget is unavailable. Refresh your budgets.'
      using errcode = 'P0002';
  end if;

  if p_action = 'create' and not inserted then
    if saved_label = p_label and saved_limit = p_limit_cents
       and requested_ids = array(
         select bc.category_id from public.budget_categories bc
         where bc.user_id = p_user_id and bc.budget_id = p_id order by bc.category_id
       ) then
      return;
    end if;
    raise exception 'This budget ID already exists with different details. Refresh your budgets.'
      using errcode = '23505';
  end if;

  if p_action = 'edit' and (saved_label <> p_label or saved_limit <> p_limit_cents) then
    update public.budgets set label = p_label, limit_cents = p_limit_cents
    where user_id = p_user_id and id = p_id;
  end if;

  delete from public.budget_categories bc
  where bc.user_id = p_user_id and bc.budget_id = p_id
    and not (bc.category_id = any(requested_ids));

  insert into public.budget_categories (user_id, budget_id, category_id)
    select p_user_id, p_id, requested.id
    from unnest(requested_ids) as requested(id)
    where not exists (
      select 1 from public.budget_categories bc
      where bc.user_id = p_user_id and bc.budget_id = p_id
        and bc.category_id = requested.id
    )
    order by requested.id;
end;
$$;

revoke all on function public.save_annual_budget(uuid, text, uuid, integer, text, bigint, uuid[])
  from public, anon, authenticated;
grant execute on function public.save_annual_budget(uuid, text, uuid, integer, text, bigint, uuid[])
  to authenticated;

create function public.list_annual_budgets(p_user_id uuid, p_year integer)
  returns table (
    id uuid, label text, budget_year integer, limit_cents bigint,
    category_ids uuid[], net_spent_cents text, has_entries boolean
  )
  language plpgsql stable security invoker set search_path = '' as $$
begin
  if p_user_id is null or p_user_id is distinct from (select auth.uid()) then
    raise exception 'Your session changed. Sign in again before loading budgets.'
      using errcode = '42501';
  end if;
  if p_year is null or p_year not between 1900 and 2100 then
    raise exception 'Choose a year between 1900 and 2100.' using errcode = '22023';
  end if;

  return query
  with selected_budgets as (
    select b.id, b.label, b.budget_year, b.limit_cents
    from public.budgets b
    where b.user_id = p_user_id and b.budget_year = p_year
  ), links as (
    select bc.budget_id, bc.category_id
    from public.budget_categories bc
    join selected_budgets b on b.id = bc.budget_id
    where bc.user_id = p_user_id
  ), spend_by_category as (
    select e.category_id, sum(e.amount_cents) as signed_cents
    from public.entries e
    join public.categories c
      on c.user_id = e.user_id and c.id = e.category_id and c.kind = 'expense'
    where e.user_id = p_user_id
      and e.occurred_on >= make_date(p_year, 1, 1)
      and e.occurred_on < make_date(p_year + 1, 1, 1)
      and exists (select 1 from links l where l.category_id = e.category_id)
    group by e.category_id
  ), budget_spend as (
    select l.budget_id, array_agg(l.category_id order by l.category_id) as category_ids,
      coalesce(sum(s.signed_cents), 0)::text as signed_cents,
      count(s.category_id) > 0 as has_entries
    from links l
    left join spend_by_category s on s.category_id = l.category_id
    group by l.budget_id
  )
  select b.id, b.label, b.budget_year, b.limit_cents,
    coalesce(s.category_ids, '{}'::uuid[]),
    coalesce(s.signed_cents, '0'), coalesce(s.has_entries, false)
  from selected_budgets b
  left join budget_spend s on s.budget_id = b.id;
end;
$$;

revoke all on function public.list_annual_budgets(uuid, integer) from public, anon, authenticated;
grant execute on function public.list_annual_budgets(uuid, integer) to authenticated;

commit;
