-- Task cost and category changes tell budget and task screens to refetch.
-- The payload is only the table name and the wedding id. Costs stay on
-- public.task_costs, not on public.tasks, so a friend select cannot carry them.
-- The rollup view stays security_invoker so the friend's RLS still applies.
-- Safe to run again. Does not alter or grant on realtime.messages.

alter table public.task_costs add column if not exists actual_cost numeric;
alter table public.task_costs add column if not exists budget_category_id uuid;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'task_costs_budget_category_id_fkey'
      and conrelid = 'public.task_costs'::regclass
  ) then
    alter table public.task_costs
      add constraint task_costs_budget_category_id_fkey
      foreign key (budget_category_id) references public.budget_items (id) on delete cascade;
  end if;
end $$;

create or replace view public.task_cost_rollups
with (security_invoker = true) as
select
  tc.wedding_id,
  tc.budget_category_id,
  sum(tc.actual_cost) filter (
    where not public.task_cost_counts_when_done() or t.status = 'Completed'
  ) as actual_cost
from public.task_costs tc
join public.tasks t on t.id = tc.task_id
where tc.actual_cost is not null
group by tc.wedding_id, tc.budget_category_id;

grant select on public.task_cost_rollups to authenticated;

create or replace function public.send_wedding_list_ping(
  target uuid,
  ping_table text,
  event_name text,
  topic_suffix text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  ping jsonb;
begin
  if target is null or ping_table is null or event_name is null or topic_suffix is null then
    return;
  end if;
  if ping_table not in ('budget_items', 'part_payments', 'wedding_feed', 'task_costs') then
    return;
  end if;
  if topic_suffix not in ('budget', 'feed') then
    return;
  end if;
  ping := jsonb_build_object('table', ping_table, 'wedding_id', target);
  ping := jsonb_build_object('table', ping ->> 'table', 'wedding_id', ping ->> 'wedding_id');
  begin
    perform realtime.send(
      ping,
      event_name,
      'wedding:' || target::text || ':' || topic_suffix,
      true
    );
  exception
    when others then
      raise warning 'list ping skipped: %', sqlerrm;
  end;
end;
$$;

revoke all on function public.send_wedding_list_ping(uuid, text, text, text) from public;
grant execute on function public.send_wedding_list_ping(uuid, text, text, text) to authenticated;

create or replace function public.ping_task_cost_lists()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  target uuid;
  ping jsonb;
begin
  if tg_op = 'DELETE' then
    target := old.wedding_id;
  else
    target := new.wedding_id;
  end if;
  perform public.send_wedding_list_ping(target, 'task_costs', 'budget_ping', 'budget');
  if target is null then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;
  ping := jsonb_build_object('table', 'tasks', 'wedding_id', target);
  ping := jsonb_build_object('table', ping ->> 'table', 'wedding_id', ping ->> 'wedding_id');
  begin
    perform realtime.send(
      ping,
      'task_ping',
      'wedding:' || target::text || ':tasks',
      true
    );
  exception
    when others then
      raise warning 'task list ping skipped: %', sqlerrm;
  end;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.ping_task_cost_lists() from public;
grant execute on function public.ping_task_cost_lists() to authenticated;

drop trigger if exists task_costs_ping_lists on public.task_costs;
create trigger task_costs_ping_lists
  after insert or update or delete on public.task_costs
  for each row execute function public.ping_task_cost_lists();
