import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, beforeAll } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))

const bride = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
const groom = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2'
const family = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3'
const friend = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa4'
const planner = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa5'
const familyGroom = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa6'
const db = process.env.PGDATABASE ?? 'shaadi_roles'

function run(database: string, args: string[], sql?: string): string {
  if (process.env.PGHOST) {
    return execFileSync('psql', ['-h', process.env.PGHOST, '-U', process.env.PGUSER ?? 'postgres', '-d', database, ...args], {
      encoding: 'utf8',
      input: sql,
      env: { ...process.env, PGPASSWORD: process.env.PGPASSWORD ?? 'postgres' },
    })
  }
  return execFileSync('sudo', ['-u', 'postgres', 'psql', '-d', database, ...args], {
    encoding: 'utf8',
    input: sql,
  })
}

function psql(sql: string, database = db): string {
  return run(database, ['-v', 'ON_ERROR_STOP=1', '-t', '-A'], sql)
}

function file(path: string) {
  run(db, ['-v', 'ON_ERROR_STOP=1', '-f', path])
}

function asUser(userId: string, sql: string): string {
  return psql(`
    select set_config('request.jwt.claim.sub', '${userId}', false);
    select set_config('request.jwt.claim.email', 'member@example.com', false);
    select set_config('request.jwt.claim.display_name', 'Member', false);
    set role authenticated;
    ${sql}
  `).trim().split('\n').filter(Boolean).at(-1) ?? ''
}

function errorOf(userId: string, sql: string): string {
  try {
    asUser(userId, sql)
    return ''
  } catch (caught) {
    return errorText(caught)
  }
}

function dbError(sql: string): string {
  try {
    psql(sql)
    return ''
  } catch (caught) {
    return errorText(caught)
  }
}

function errorText(caught: unknown): string {
  const error = caught as { stderr?: string | Buffer; message?: string }
  return `${error.stderr?.toString() ?? ''}\n${error.message ?? ''}`
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(sql: string, ready: (value: string) => boolean, timeoutMs = 8000): Promise<string> {
  const started = Date.now()
  let last = ''
  while (Date.now() - started < timeoutMs) {
    last = psql(sql).trim()
    if (ready(last)) return last
    await sleep(40)
  }
  throw new Error(`timed out waiting for ${sql}; last=${last}`)
}

class PsqlSession {
  private child: ChildProcessWithoutNullStreams
  private out = ''
  private err = ''
  private closed: number | null = null
  private waiters: Array<() => void> = []

  constructor() {
    const env = { ...process.env, PGPASSWORD: process.env.PGPASSWORD ?? 'postgres' }
    this.child = process.env.PGHOST
      ? spawn('psql', ['-h', process.env.PGHOST, '-U', process.env.PGUSER ?? 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '--no-psqlrc', '-A', '-t', '-q'], { env })
      : spawn('sudo', ['-u', 'postgres', 'psql', '-d', db, '-v', 'ON_ERROR_STOP=1', '--no-psqlrc', '-A', '-t', '-q'], { env })
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.out += chunk.toString()
      this.wake()
    })
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.err += chunk.toString()
      this.wake()
    })
    this.child.on('close', (code) => {
      this.closed = code ?? 1
      this.wake()
    })
    this.child.stdin.write('\\set VERBOSITY verbose\n')
  }

  private wake() {
    for (const waiter of [...this.waiters]) waiter()
  }

  private waitFor(ready: () => boolean, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`psql timed out\nstdout:\n${this.out}\nstderr:\n${this.err}`))
      }, timeoutMs)
      const onWake = () => {
        if (!ready()) return
        cleanup()
        resolve()
      }
      const cleanup = () => {
        clearTimeout(timer)
        this.waiters = this.waiters.filter((item) => item !== onWake)
      }
      this.waiters.push(onWake)
      onWake()
    })
  }

  query(sql: string, timeoutMs = 15000): Promise<string> {
    const marker = `MARK_${Math.random().toString(16).slice(2)}`
    const start = this.out.length
    const errStart = this.err.length
    this.child.stdin.write(`${sql}\n\\echo ${marker}\n`)
    return this.waitFor(() => this.out.slice(start).includes(marker) || this.closed !== null, timeoutMs).then(() => {
      if (!this.out.slice(start).includes(marker)) {
        throw new Error(`psql exited ${this.closed}\n${this.err.slice(errStart)}\n${this.out.slice(start)}`)
      }
      return this.out.slice(start).replace(marker, '').trim()
    })
  }

  async close() {
    if (this.closed !== null) return
    this.child.stdin.end()
    const killer = setTimeout(() => this.child.kill('SIGKILL'), 1000)
    await this.waitFor(() => this.closed !== null, 3000).catch(() => this.child.kill('SIGKILL'))
    clearTimeout(killer)
  }
}

async function holdSecondWriter(options: { signalKey: number; gateKey: number; winnerSql: string; loserSql: string }): Promise<string> {
  const gate = new PsqlSession()
  const winner = new PsqlSession()
  const loser = new PsqlSession()
  try {
    await gate.query(`select pg_advisory_lock(42002, ${options.gateKey});`)
    const winnerDone = winner.query(`
      begin;
      ${options.winnerSql}
      select pg_advisory_lock(42002, ${options.signalKey});
      select pg_advisory_lock(42002, ${options.gateKey});
      commit;
      select pg_advisory_unlock(42002, ${options.signalKey});
    `, 20000)
    await waitUntil(
      `select count(*) from pg_locks where locktype = 'advisory' and classid = 42002 and objid = ${options.signalKey} and granted;`,
      (value) => value === '1',
    )
    const loserDone = loser.query(options.loserSql, 20000).then(
      (stdout) => ({ failed: false, detail: stdout }),
      (error: Error) => ({ failed: true, detail: error.message }),
    )
    await waitUntil(
      `select count(*) from pg_locks where locktype = 'transactionid' and not granted;`,
      (value) => value !== '0' && value !== '',
    )
    await gate.query(`select pg_advisory_unlock(42002, ${options.gateKey});`)
    await winnerDone
    const lost = await loserDone
    if (!lost.failed) throw new Error(`second writer succeeded: ${lost.detail}`)
    return lost.detail
  } finally {
    await Promise.all([gate.close(), winner.close(), loser.close()])
  }
}

beforeAll(() => {
  if (!process.env.PGHOST) {
    run('postgres', ['-v', 'ON_ERROR_STOP=1', '-c', 'drop database if exists shaadi_roles'])
    run('postgres', ['-v', 'ON_ERROR_STOP=1', '-c', 'create database shaadi_roles'])
  } else {
    psql('drop schema if exists storage cascade; drop schema if exists public cascade; drop schema if exists auth cascade; create schema public;')
  }
  file(`${root}supabase/tests/auth-stub.sql`)
  file(`${root}supabase/migrations/20261024180000_init.sql`)
  file(`${root}supabase/migrations/20261026120000_v1.sql`)
  file(`${root}supabase/migrations/20261026150000_roles.sql`)
  file(`${root}supabase/migrations/20261026150000_roles.sql`)
  file(`${root}supabase/migrations/20261026180000_permissions.sql`)
  file(`${root}supabase/migrations/20261026180000_permissions.sql`)
  file(`${root}supabase/migrations/20261026190000_feedback_screenshot.sql`)
  file(`${root}supabase/migrations/20261026190000_feedback_screenshot.sql`)
  file(`${root}supabase/migrations/20261026200000_checklist_templates.sql`)
  file(`${root}supabase/migrations/20261026200000_checklist_templates.sql`)
  file(`${root}supabase/migrations/20261026210000_checklist_realtime.sql`)
  file(`${root}supabase/migrations/20261026210000_checklist_realtime.sql`)
  file(`${root}supabase/migrations/20261026220000_ritual_names.sql`)
  file(`${root}supabase/migrations/20261026220000_ritual_names.sql`)
  file(`${root}supabase/migrations/20261026230000_budget_payment_actual.sql`)
  file(`${root}supabase/migrations/20261026230000_budget_payment_actual.sql`)
  file(`${root}supabase/migrations/20261026240000_survey_responses.sql`)
  file(`${root}supabase/migrations/20261026240000_survey_responses.sql`)
  file(`${root}supabase/migrations/20261026250000_members_assignment.sql`)
  file(`${root}supabase/migrations/20261026250000_members_assignment.sql`)
  file(`${root}supabase/migrations/20261026260000_price_answer_leave.sql`)
  file(`${root}supabase/migrations/20261026260000_price_answer_leave.sql`)
  file(`${root}supabase/migrations/20261026270000_member_realtime.sql`)
  file(`${root}supabase/migrations/20261026270000_member_realtime.sql`)
  file(`${root}supabase/migrations/20261027130000_task_cost_rollup.sql`)
  file(`${root}supabase/migrations/20261027130000_task_cost_rollup.sql`)
  file(`${root}supabase/migrations/20261027140000_mutual_guests.sql`)
  file(`${root}supabase/migrations/20261027140000_mutual_guests.sql`)
  file(`${root}supabase/migrations/20261027150000_function_phases.sql`)
  file(`${root}supabase/migrations/20261027150000_function_phases.sql`)
  file(`${root}supabase/migrations/20261027160000_task_event_phase.sql`)
  file(`${root}supabase/migrations/20261027160000_task_event_phase.sql`)
  file(`${root}supabase/migrations/20261027170000_mutual_side.sql`)
  file(`${root}supabase/migrations/20261027170000_mutual_side.sql`)
  file(`${root}supabase/migrations/20261027180000_nullable_function_phase.sql`)
  file(`${root}supabase/migrations/20261027180000_nullable_function_phase.sql`)
  file(`${root}supabase/migrations/20261027190000_guest_functions.sql`)
  file(`${root}supabase/migrations/20261027190000_guest_functions.sql`)
  file(`${root}supabase/migrations/20261027200000_mutual_visibility.sql`)
  file(`${root}supabase/migrations/20261027200000_mutual_visibility.sql`)
  file(`${root}supabase/migrations/20261028120000_wedding_delete_linked_costs.sql`)
  file(`${root}supabase/migrations/20261028120000_wedding_delete_linked_costs.sql`)
  file(`${root}supabase/migrations/20261028130000_whole_rupee_writes.sql`)
  file(`${root}supabase/migrations/20261028130000_whole_rupee_writes.sql`)
  file(`${root}supabase/migrations/20261028140000_mutual_side_lock.sql`)
  file(`${root}supabase/migrations/20261028140000_mutual_side_lock.sql`)
  file(`${root}supabase/migrations/20261028150000_actual_gap_backfill.sql`)
  file(`${root}supabase/migrations/20261028150000_actual_gap_backfill.sql`)
  file(`${root}supabase/migrations/20261028160000_guest_realtime.sql`)
  file(`${root}supabase/migrations/20261028160000_guest_realtime.sql`)
  file(`${root}supabase/migrations/20261028170000_guest_ping_category_name.sql`)
  file(`${root}supabase/migrations/20261028170000_guest_ping_category_name.sql`)
  file(`${root}supabase/migrations/20261102120000_guest_ping_payload.sql`)
  file(`${root}supabase/migrations/20261102120000_guest_ping_payload.sql`)
  file(`${root}supabase/migrations/20261102130000_feed_author_writes.sql`)
  file(`${root}supabase/migrations/20261102130000_feed_author_writes.sql`)
  file(`${root}supabase/migrations/20261102140000_task_ping.sql`)
  file(`${root}supabase/migrations/20261102140000_task_ping.sql`)
  file(`${root}supabase/migrations/20261102150000_budget_feed_ping.sql`)
  file(`${root}supabase/migrations/20261102150000_budget_feed_ping.sql`)
  file(`${root}supabase/migrations/20261207120000_task_cost_budget_ping.sql`)
  file(`${root}supabase/migrations/20261207120000_task_cost_budget_ping.sql`)
  psql(`
    insert into auth.users (id, email) values
      ('${bride}', 'bride@example.com'),
      ('${groom}', 'groom@example.com'),
      ('${family}', 'family@example.com'),
      ('${friend}', 'friend@example.com'),
      ('${planner}', 'planner@example.com');
    select set_config('request.jwt.claim.sub', '${bride}', false);
    set role authenticated;
    select public.create_wedding('Role Fixture', '2027-04-24', 'bride', 'Asha', 'Mumbai');
    reset role;
    insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
    select id, '${groom}', 'groom', 'groom', 'Rahul' from public.weddings where couple_names = 'Role Fixture';
    insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
    select id, '${family}', 'family', 'bride', 'Parent' from public.weddings where couple_names = 'Role Fixture';
    insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
    select id, '${friend}', 'friend', 'bride', 'Friend' from public.weddings where couple_names = 'Role Fixture';
    insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
    select id, '${planner}', 'planner', null, 'Planner' from public.weddings where couple_names = 'Role Fixture';
    insert into public.tasks (wedding_id, title, category, priority, status, side)
    select id, 'Bride task', 'Decor', 'High', 'Pending', 'bride' from public.weddings where couple_names = 'Role Fixture';
    insert into public.tasks (wedding_id, title, category, priority, status, side)
    select id, 'Groom task', 'Other', 'Low', 'Pending', 'groom' from public.weddings where couple_names = 'Role Fixture';
    insert into public.tasks (wedding_id, title, category, priority, status, side, assigned_to)
    select id, 'Friend task', 'Invitations', 'Low', 'Pending', 'bride', '${friend}' from public.weddings where couple_names = 'Role Fixture';
    insert into public.budget_items (wedding_id, category, currency, estimated, actual, notes, paid_by_side)
    select id, 'Hall', 'INR', 1000, 0, 'hall', 'both' from public.weddings where couple_names = 'Role Fixture';
    insert into public.budget_splits (budget_item_id, name, pct, side)
    select id, 'Bride family', 60, 'bride' from public.budget_items where notes = 'hall';
    insert into public.budget_splits (budget_item_id, name, pct, side)
    select id, 'Groom family', 40, 'groom' from public.budget_items where notes = 'hall';
    insert into public.guests (wedding_id, name, side)
    select id, 'Bride Guest', 'bride' from public.weddings where couple_names = 'Role Fixture';
    insert into public.guests (wedding_id, name, side)
    select id, 'Groom Guest', 'groom' from public.weddings where couple_names = 'Role Fixture';
    insert into public.timeline_events (wedding_id, name, event_date, status)
    select id, 'Haldi', '2027-04-23', 'Upcoming' from public.weddings where couple_names = 'Role Fixture';
    insert into public.wedding_feed (wedding_id, author_id, body)
    select id, '${bride}', 'Welcome' from public.weddings where couple_names = 'Role Fixture';
  `)
}, 120000)

describe('approved role permissions', () => {
  it('planner has no side and works for both sides', () => {
    expect(psql(`select side is null from public.wedding_members where user_id = '${planner}'`).trim()).toBe('t')
    expect(asUser(planner, `update public.tasks set description = 'both sides' where title in ('Bride task', 'Groom task'); select count(*) from public.tasks where description = 'both sides';`)).toBe('2')
  })

  it('parent/family can edit and assign tasks for their own side only', () => {
    expect(asUser(family, `update public.tasks set assigned_to = '${friend}' where title = 'Bride task'; select assigned_to::text from public.tasks where title = 'Bride task';`)).toBe(friend)
    expect(errorOf(family, `update public.tasks set assigned_to = '${groom}' where title = 'Bride task';`)).toMatch(/own side/)
    expect(psql(`select assigned_to::text from public.tasks where title = 'Bride task';`).trim()).toBe(friend)
    expect(asUser(family, `update public.tasks set title = 'Nope' where title = 'Groom task'; select count(*) from public.tasks where title = 'Nope';`)).toBe('0')
  })

  it('TBS-08 refetches a friend off a task that was reassigned, without sending the row', () => {
    psql(`
      insert into public.tasks (wedding_id, title, category, priority, status, side, assigned_to)
      select id, 'TBS-08 Task', 'Other', 'Low', 'Pending', 'bride', '${friend}'
      from public.weddings where couple_names = 'Role Fixture';
    `)
    const topic = psql(`select 'wedding:' || id::text || ':tasks' from public.weddings where couple_names = 'Role Fixture';`).trim()
    const weddingId = psql(`select id::text from public.weddings where couple_names = 'Role Fixture';`).trim()
    const payload = psql(`
      select (payload - 'table' - 'wedding_id')::text
        || '|' || (payload->>'table')
        || '|' || (payload->>'wedding_id')
      from realtime.messages
      where event = 'task_ping'
      order by id desc
      limit 1;
    `).trim()
    expect(payload).toBe(`{}|tasks|${weddingId}`)
    expect(psql(`select payload::text from realtime.messages where event = 'task_ping' order by id desc limit 1;`).trim()).not.toContain('TBS-08')
    expect(asUser(friend, `
      select set_config('realtime.topic', '${topic}', false);
      select (payload - 'table' - 'wedding_id')::text
      from realtime.messages
      where event = 'task_ping'
      order by id desc
      limit 1;
    `)).toBe('{}')
    expect(asUser(friend, `select count(*) from public.tasks where title = 'TBS-08 Task';`)).toBe('1')
    psql(`update public.tasks set assigned_to = '${bride}' where title = 'TBS-08 Task';`)
    expect(asUser(friend, `select count(*) from public.tasks where title = 'TBS-08 Task';`)).toBe('0')
    expect(psql(`select payload::text from realtime.messages where event = 'task_ping' order by id desc limit 1;`).trim()).not.toContain('TBS-08')
    const definition = psql(`select pg_get_functiondef('public.ping_task_list()'::regprocedure);`)
    expect(definition).not.toMatch(/\b(title|assigned_to)\b/)
    psql(`delete from public.tasks where title = 'TBS-08 Task';`)
  })

  it('B54 lets a parent read a shared task and blocks the edit', () => {
    psql(`
      insert into public.tasks (wedding_id, title, category, priority, status, side)
      select id, 'Shared Task', 'Other', 'Low', 'Pending', null
      from public.weddings where couple_names = 'Role Fixture';
    `)
    expect(asUser(family, `select count(*) from public.tasks where title = 'Shared Task';`)).toBe('1')
    expect(asUser(family, `update public.tasks set title = 'Changed shared' where title = 'Shared Task'; select count(*) from public.tasks where title = 'Changed shared';`)).toBe('0')
    expect(asUser(bride, `select title from public.tasks where title = 'Shared Task';`)).toBe('Shared Task')
    psql(`delete from public.tasks where title = 'Shared Task';`)
  })

  it('pings budget and feed changes without row fields, including a deleted post', () => {
    const outsider = 'b57b57b5-b57b-b57b-b57b-b57b57b57b57'
    const pingFile = `${root}supabase/migrations/20261102150000_budget_feed_ping.sql`
    file(pingFile)
    expect(psql(`select count(*) from pg_trigger where tgname = 'budget_items_ping_list' and not tgisinternal;`).trim()).toBe('1')
    expect(psql(`select count(*) from pg_trigger where tgname = 'part_payments_ping_list' and not tgisinternal;`).trim()).toBe('1')
    expect(psql(`select count(*) from pg_trigger where tgname = 'wedding_feed_ping_list' and not tgisinternal;`).trim()).toBe('1')
    for (const name of ['ping_budget_item_list()', 'ping_payment_list()', 'ping_feed_list()', 'send_wedding_list_ping(uuid, text, text, text)']) {
      const definition = psql(`select pg_get_functiondef('public.${name}'::regprocedure);`)
      expect(definition).not.toMatch(/\b(amount|paid_by|notes|body|title)\b/)
      expect(definition).not.toMatch(/to_jsonb\s*\(\s*(new|old)\s*\)/)
    }
    psql(`
      insert into public.budget_items (wedding_id, category, currency, estimated, actual, notes, paid_by_side)
      select id, 'B57 Catering', 'INR', 1001, 1001, 'b57-item', 'both'
      from public.weddings where couple_names = 'Role Fixture';
      insert into public.part_payments (budget_item_id, amount, paid_by, paid_by_side, notes)
      select id, 701, 'Bride', 'bride', 'b57-pay'
      from public.budget_items where notes = 'b57-item';
    `)
    const weddingId = psql(`select id::text from public.weddings where couple_names = 'Role Fixture';`).trim()
    const budgetTopic = `wedding:${weddingId}:budget`
    const paymentPing = psql(`
      select (payload - 'table' - 'wedding_id')::text
        || '|' || (select string_agg(item.key, ',' order by item.key) from jsonb_each(payload) as item(key, value))
        || '|' || (payload->>'table')
        || '|' || (payload->>'wedding_id')
      from realtime.messages
      where event = 'budget_ping'
      order by id desc
      limit 1;
    `).trim()
    expect(paymentPing).toBe(`{}|table,wedding_id|part_payments|${weddingId}`)
    expect(psql(`select payload::text from realtime.messages where event = 'budget_ping' order by id desc limit 1;`).trim()).not.toContain('b57-pay')
    expect(asUser(family, `
      select set_config('realtime.topic', '${budgetTopic}', false);
      select (payload - 'table' - 'wedding_id')::text
      from realtime.messages
      where event = 'budget_ping'
      order by id desc
      limit 1;
    `)).toBe('{}')
    expect(asUser(outsider, `
      select set_config('realtime.topic', '${budgetTopic}', false);
      select count(*) from realtime.messages;
    `)).toBe('0')
    psql(`update public.budget_items set estimated = 1002 where notes = 'b57-item';`)
    expect(psql(`select payload->>'table' from realtime.messages where event = 'budget_ping' order by id desc limit 1;`).trim()).toBe('budget_items')
    psql(`
      insert into public.wedding_feed (wedding_id, author_id, body)
      select id, '${bride}', 'B58 secret post'
      from public.weddings where couple_names = 'Role Fixture';
      delete from public.wedding_feed where body = 'B58 secret post';
    `)
    const feedTopic = `wedding:${weddingId}:feed`
    const feedPing = psql(`
      select (payload - 'table' - 'wedding_id')::text
        || '|' || (payload->>'table')
        || '|' || (payload->>'wedding_id')
      from realtime.messages
      where event = 'feed_ping'
      order by id desc
      limit 1;
    `).trim()
    expect(feedPing).toBe(`{}|wedding_feed|${weddingId}`)
    expect(psql(`select payload::text from realtime.messages where event = 'feed_ping' order by id desc limit 1;`).trim()).not.toContain('B58 secret')
    expect(asUser(friend, `
      select set_config('realtime.topic', '${feedTopic}', false);
      select payload->>'table'
      from realtime.messages
      where event = 'feed_ping'
      order by id desc
      limit 1;
    `)).toBe('wedding_feed')
    psql(`
      delete from public.part_payments where notes = 'b57-pay';
      delete from public.budget_items where notes = 'b57-item';
    `)
  })

  it('friend can view and complete only tasks assigned to them', () => {
    expect(asUser(friend, `select count(*) from public.tasks where title = 'Friend task';`)).toBe('1')
    expect(asUser(friend, `select count(*) from public.tasks where title = 'Groom task';`)).toBe('0')
    expect(asUser(friend, `update public.tasks set status = 'Completed' where title = 'Friend task'; select status from public.tasks where title = 'Friend task';`)).toBe('Completed')
    expect(errorOf(friend, `update public.tasks set title = 'Taken' where title = 'Friend task';`)).toMatch(/complete tasks assigned|row-level security/i)
  })

  it('planner can edit all tasks and assign to anyone', () => {
    expect(asUser(planner, `update public.tasks set assigned_to = '${family}' where title = 'Groom task'; select assigned_to::text from public.tasks where title = 'Groom task';`)).toBe(family)
  })

  it('parent/family can view the whole budget and log payments for their own side', () => {
    expect(asUser(family, `select count(*) from public.budget_items;`)).toBe('8')
    expect(asUser(family, `insert into public.part_payments (budget_item_id, amount, paid_by_side) select id, 25, 'bride' from public.budget_items where notes = 'hall'; select count(*) from public.part_payments where paid_by_side = 'bride';`)).toBe('1')
    expect(psql(`select actual from public.budget_items where notes = 'hall';`).trim()).toBe('0.00')
    expect(asUser(family, `update public.budget_items set actual = 999 where notes = 'hall'; select actual from public.budget_items where notes = 'hall';`)).toBe('0.00')
    expect(errorOf(family, `insert into public.part_payments (budget_item_id, amount, paid_by_side) select id, 25, 'groom' from public.budget_items where notes = 'hall';`)).toMatch(/row-level security/i)
    expect(asUser(family, `update public.budget_items set notes = 'changed' where notes = 'hall'; select count(*) from public.budget_items where notes = 'hall';`)).toBe('1')
  })

  it('friend has no budget access', () => {
    expect(asUser(friend, `select count(*) from public.budget_items;`)).toBe('0')
    expect(asUser(friend, `select count(*) from public.part_payments;`)).toBe('0')
    expect(errorOf(friend, `insert into public.budget_items (wedding_id, category, estimated) select id, 'Off Books', 10 from public.weddings;`)).toMatch(/row-level security/i)
  })

  it('hides task costs from a friend and pings budget and tasks without the amount', () => {
    file(`${root}supabase/migrations/20261207120000_task_cost_budget_ping.sql`)
    const options = psql(`select reloptions::text from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = 'task_cost_rollups';`).trim()
    expect(options).toContain('security_invoker=true')
    psql(`
      insert into public.tasks (wedding_id, title, category, priority, status, side)
      select id, 'UI3 cost task', 'Venue', 'Low', 'Completed', 'bride'
      from public.weddings where couple_names = 'Role Fixture';
      insert into public.task_costs (task_id, wedding_id, actual_cost, budget_category_id)
      select t.id, t.wedding_id, 424242, b.id
      from public.tasks t
      join public.budget_items b on b.wedding_id = t.wedding_id and b.notes = 'hall'
      where t.title = 'UI3 cost task';
    `)
    expect(asUser(friend, `select count(*) from public.task_costs;`)).toBe('0')
    expect(asUser(friend, `select count(*) from public.task_cost_rollups;`)).toBe('0')
    expect(asUser(bride, `select case when actual_cost = 424242 then 'yes' else 'no' end from public.task_cost_rollups where budget_category_id = (select id from public.budget_items where notes = 'hall');`)).toBe('yes')
    expect(asUser(planner, `select case when actual_cost = 424242 then 'yes' else 'no' end from public.task_costs where task_id = (select id from public.tasks where title = 'UI3 cost task');`)).toBe('yes')
    expect(errorOf(planner, `update public.task_costs set actual_cost = 1 where task_id = (select id from public.tasks where title = 'UI3 cost task');`)).toMatch(/planners cannot edit task costs/)
    expect(errorOf(friend, `insert into public.task_costs (task_id, wedding_id, actual_cost) select id, wedding_id, 9 from public.tasks where title = 'Friend task';`)).toMatch(/friends cannot edit task costs/)
    const weddingId = psql(`select id::text from public.weddings where couple_names = 'Role Fixture';`).trim()
    const budgetPing = psql(`
      select (payload - 'table' - 'wedding_id')::text
        || '|' || (select string_agg(item.key, ',' order by item.key) from jsonb_each(payload) as item(key, value))
        || '|' || (payload->>'table')
        || '|' || (payload->>'wedding_id')
      from realtime.messages
      where event = 'budget_ping'
      order by id desc
      limit 1;
    `).trim()
    expect(budgetPing).toBe(`{}|table,wedding_id|task_costs|${weddingId}`)
    const budgetPayload = psql(`select payload::text from realtime.messages where event = 'budget_ping' order by id desc limit 1;`).trim()
    expect(budgetPayload).not.toContain('424242')
    expect(budgetPayload).not.toContain('UI3 cost task')
    const taskPing = psql(`
      select (payload - 'table' - 'wedding_id')::text
        || '|' || (payload->>'table')
        || '|' || (payload->>'wedding_id')
      from realtime.messages
      where event = 'task_ping'
      order by id desc
      limit 1;
    `).trim()
    expect(taskPing).toBe(`{}|tasks|${weddingId}`)
    expect(psql(`select payload::text from realtime.messages where event = 'task_ping' order by id desc limit 1;`).trim()).not.toContain('424242')
    const definition = psql(`select pg_get_functiondef('public.ping_task_cost_lists()'::regprocedure);`)
    expect(definition).not.toMatch(/\b(actual_cost|budget_category_id|amount|title)\b/)
    psql(`delete from public.tasks where title = 'UI3 cost task';`)
  })

  it('planner can view the whole budget, not edit', () => {
    expect(asUser(planner, `select count(*) from public.budget_items;`)).toBe('8')
    expect(asUser(planner, `update public.budget_items set notes = 'planner edit' where notes = 'hall'; select count(*) from public.budget_items where notes = 'hall';`)).toBe('1')
    expect(errorOf(planner, `insert into public.part_payments (budget_item_id, amount, paid_by_side) select id, 5, 'bride' from public.budget_items;`)).toMatch(/row-level security/i)
  })

  it("parent/family can edit their own side's guests", () => {
    expect(asUser(family, `update public.guests set phone = '111' where name = 'Bride Guest'; select phone from public.guests where name = 'Bride Guest';`)).toBe('111')
    expect(asUser(family, `select count(*) from public.guests where name = 'Groom Guest';`)).toBe('0')
    expect(asUser(family, `update public.guests set phone = '222' where name = 'Groom Guest'; select count(*) from public.guests where phone = '222';`)).toBe('0')
  })

  it("friend can view their own side's guest list", () => {
    expect(asUser(friend, `select name from public.guests where name = 'Bride Guest';`)).toBe('Bride Guest')
    expect(asUser(friend, `select count(*) from public.guests where name = 'Groom Guest';`)).toBe('0')
    expect(asUser(friend, `update public.guests set phone = '333' where name = 'Bride Guest'; select count(*) from public.guests where phone = '333';`)).toBe('0')
  })

  it('family on both sides can insert and update mutual guests, and only the couple or planner can delete them', () => {
    expect(psql(`select count(*) from pg_policies where tablename = 'guests' and policyname = 'guests_write_by_permission';`).trim()).toBe('0')
    expect(psql(`select count(*) from pg_policies where tablename = 'guests' and policyname in ('guests_write_family', 'guests_update_family', 'guests_delete_by_permission');`).trim()).toBe('3')
    psql(`
      insert into auth.users (id, email) values ('${familyGroom}', 'family-groom@example.com');
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
      select id, '${familyGroom}', 'family', 'groom', 'Groom Parent' from public.weddings where couple_names = 'Role Fixture';
    `)
    expect(asUser(family, `insert into public.guests (wedding_id, name, side) select id, 'Mutual From Bride', 'both' from public.weddings where couple_names = 'Role Fixture'; select side from public.guests where name = 'Mutual From Bride';`)).toBe('both')
    expect(asUser(familyGroom, `update public.guests set phone = '444' where name = 'Mutual From Bride'; select phone from public.guests where name = 'Mutual From Bride';`)).toBe('444')
    expect(asUser(familyGroom, `insert into public.guests (wedding_id, name, side) select id, 'Mutual From Groom', 'both' from public.weddings where couple_names = 'Role Fixture'; select side from public.guests where name = 'Mutual From Groom';`)).toBe('both')
    expect(asUser(family, `update public.guests set meal = 'Jain' where name = 'Mutual From Groom'; select meal from public.guests where name = 'Mutual From Groom';`)).toBe('Jain')
    expect(errorOf(family, `insert into public.guests (wedding_id, name, side) select id, 'Sneaky Groom', 'groom' from public.weddings where couple_names = 'Role Fixture';`)).toMatch(/row-level security/i)
    expect(errorOf(familyGroom, `insert into public.guests (wedding_id, name, side) select id, 'Sneaky Bride', 'bride' from public.weddings where couple_names = 'Role Fixture';`)).toMatch(/row-level security/i)
    expect(errorOf(family, `update public.guests set side = 'groom' where name = 'Mutual From Bride';`)).toMatch(/only the couple or planner|row-level security/i)
    expect(psql(`select side from public.guests where name = 'Mutual From Bride';`).trim()).toBe('both')
    expect(asUser(family, `select count(*) from public.guests where name = 'Groom Guest';`)).toBe('0')
    expect(asUser(familyGroom, `select count(*) from public.guests where name = 'Bride Guest';`)).toBe('0')
    expect(asUser(family, `delete from public.guests where name = 'Mutual From Bride'; select count(*) from public.guests where name = 'Mutual From Bride';`)).toBe('1')
    expect(asUser(familyGroom, `delete from public.guests where name = 'Mutual From Groom'; select count(*) from public.guests where name = 'Mutual From Groom';`)).toBe('1')
    expect(asUser(family, `insert into public.guests (wedding_id, name, side) select id, 'Bride Only', 'bride' from public.weddings where couple_names = 'Role Fixture'; delete from public.guests where name = 'Bride Only'; select count(*) from public.guests where name = 'Bride Only';`)).toBe('0')
    expect(asUser(friend, `select name from public.guests where name = 'Mutual From Bride';`)).toBe('Mutual From Bride')
    expect(asUser(friend, `select count(*) from public.guests where name = 'Groom Guest';`)).toBe('0')
    expect(errorOf(friend, `insert into public.guests (wedding_id, name, side) select id, 'Friend Mutual', 'both' from public.weddings where couple_names = 'Role Fixture';`)).toMatch(/row-level security/i)
    expect(asUser(friend, `update public.guests set phone = '555' where name = 'Mutual From Bride'; select count(*) from public.guests where phone = '555';`)).toBe('0')
    expect(asUser(friend, `delete from public.guests where name = 'Mutual From Bride'; select count(*) from public.guests where name = 'Mutual From Bride';`)).toBe('1')
    expect(asUser(bride, `delete from public.guests where name = 'Mutual From Bride'; select count(*) from public.guests where name = 'Mutual From Bride';`)).toBe('0')
    expect(asUser(planner, `delete from public.guests where name = 'Mutual From Groom'; select count(*) from public.guests where name = 'Mutual From Groom';`)).toBe('0')
  })

  it('keeps Mutual when family updates a guest, and lets the couple or planner change that side', () => {
    expect(asUser(family, `insert into public.guests (wedding_id, name, side) select id, 'Locked Mutual', 'both' from public.weddings where couple_names = 'Role Fixture'; select side from public.guests where name = 'Locked Mutual';`)).toBe('both')
    expect(asUser(family, `update public.guests set phone = '777' where name = 'Locked Mutual'; select side || ':' || phone from public.guests where name = 'Locked Mutual';`)).toBe('both:777')
    expect(errorOf(family, `update public.guests set side = 'bride' where name = 'Locked Mutual';`)).toMatch(/only the couple or planner/i)
    expect(errorOf(familyGroom, `update public.guests set side = 'groom' where name = 'Locked Mutual';`)).toMatch(/only the couple or planner/i)
    expect(psql(`select side from public.guests where name = 'Locked Mutual';`).trim()).toBe('both')
    expect(asUser(family, `insert into public.guests (wedding_id, name, side) select id, 'Family Own Side', 'bride' from public.weddings where couple_names = 'Role Fixture'; update public.guests set side = 'both' where name = 'Family Own Side'; select side from public.guests where name = 'Family Own Side';`)).toBe('both')
    expect(asUser(bride, `update public.guests set side = 'groom' where name = 'Locked Mutual'; select side from public.guests where name = 'Locked Mutual';`)).toBe('groom')
    expect(asUser(planner, `update public.guests set side = 'both' where name = 'Locked Mutual'; select side from public.guests where name = 'Locked Mutual';`)).toBe('both')
  })

  it('planner can edit all guests and the timeline', () => {
    expect(asUser(planner, `update public.guests set meal = 'Vegan' where name in ('Bride Guest', 'Groom Guest'); select count(*) from public.guests where meal = 'Vegan';`)).toBe('2')
    expect(asUser(planner, `insert into public.timeline_events (wedding_id, name, event_date) select id, 'Planner note', '2027-04-22' from public.weddings; select count(*) from public.timeline_events where name = 'Planner note';`)).toBe('1')
    expect(errorOf(family, `insert into public.timeline_events (wedding_id, name, event_date) select id, 'Family note', '2027-04-22' from public.weddings;`)).toMatch(/row-level security/i)
    expect(asUser(friend, `select count(*) from public.timeline_events where name = 'Haldi';`)).toBe('1')
  })

  it('parent/family can post to the feed', () => {
    expect(asUser(family, `insert into public.wedding_feed (wedding_id, author_id, body) select id, '${family}', 'From the parents' from public.weddings; select count(*) from public.wedding_feed where body = 'From the parents';`)).toBe('1')
    expect(errorOf(friend, `insert into public.wedding_feed (wedding_id, author_id, body) select id, '${friend}', 'Friend post' from public.weddings;`)).toMatch(/row-level security/i)
    expect(asUser(friend, `select count(*) from public.wedding_feed where body = 'Welcome';`)).toBe('1')
  })

  it('planner can post to the feed', () => {
    expect(asUser(planner, `insert into public.wedding_feed (wedding_id, author_id, body) select id, '${planner}', 'From the planner' from public.weddings; select count(*) from public.wedding_feed where body = 'From the planner';`)).toBe('1')
  })

  it('lets only the author edit or delete a post, and hides the feed from a non-member', () => {
    const outsider = 'e9e9e9e9-e9e9-e9e9-e9e9-e9e9e9e9e9e9'
    psql(`insert into auth.users (id, email) values ('${outsider}', 'outsider-feed@example.com') on conflict (id) do nothing;`)
    expect(dbError(`insert into public.wedding_feed (wedding_id, author_id, body) select id, '${family}', '   ' from public.weddings where couple_names = 'Role Fixture';`)).toMatch(/wedding_feed_body_not_blank|check/i)
    const postId = asUser(family, `insert into public.wedding_feed (wedding_id, author_id, body) select id, '${family}', 'Author note' from public.weddings where couple_names = 'Role Fixture'; select id from public.wedding_feed where body = 'Author note';`)
    expect(postId).toMatch(/^[0-9a-f-]{36}$/)
    expect(asUser(friend, `update public.wedding_feed set body = 'Stolen' where id = '${postId}'; select body from public.wedding_feed where id = '${postId}';`)).toBe('Author note')
    expect(asUser(bride, `update public.wedding_feed set body = 'Stolen' where id = '${postId}'; select body from public.wedding_feed where id = '${postId}';`)).toBe('Author note')
    expect(asUser(family, `update public.wedding_feed set body = 'Author note edited' where id = '${postId}'; select body from public.wedding_feed where id = '${postId}';`)).toBe('Author note edited')
    expect(errorOf(family, `update public.wedding_feed set body = '   ' where id = '${postId}';`)).toMatch(/check|row-level security/i)
    expect(asUser(outsider, `select count(*) from public.wedding_feed;`)).toBe('0')
    expect(asUser(family, `delete from public.wedding_feed where id = '${postId}'; select count(*) from public.wedding_feed where id = '${postId}';`)).toBe('0')
    expect(asUser(planner, `insert into public.wedding_feed (wedding_id, author_id, body) select id, '${planner}', 'Planner keeps this' from public.weddings where couple_names = 'Role Fixture'; select count(*) from public.wedding_feed where body = 'Planner keeps this';`)).toBe('1')
    expect(asUser(friend, `delete from public.wedding_feed where body = 'Planner keeps this'; select count(*) from public.wedding_feed where body = 'Planner keeps this';`)).toBe('1')
  })

  it('parent/family can invite family and friends to their own side', () => {
    expect(asUser(family, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'friend', 'bride');`)).toMatch(/^\d{6}$/)
    expect(errorOf(family, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'friend', 'groom');`)).toMatch(/own side/)
    expect(errorOf(family, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'planner', '');`)).toMatch(/family and friends only/)
  })

  it('friends and planners cannot invite anyone', () => {
    expect(errorOf(friend, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'friend', 'bride');`)).toMatch(/cannot invite/)
    expect(errorOf(planner, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'friend', 'bride');`)).toMatch(/cannot invite/)
  })

  it("parent dashboard shows own side's tasks, guests, budget share and the feed", () => {
    const dashboard = asUser(family, `select (
      (public.parent_dashboard(w.id) -> 'tasks')::text like '%Bride task%'
      and (public.parent_dashboard(w.id) -> 'tasks')::text not like '%Groom task%'
      and (public.parent_dashboard(w.id) -> 'guests')::text like '%Bride Guest%'
      and (public.parent_dashboard(w.id) -> 'guests')::text not like '%Groom Guest%'
      and (public.parent_dashboard(w.id) ->> 'budget_share')::numeric = 600
      and (public.parent_dashboard(w.id) -> 'feed')::text like '%Welcome%'
    )::text from public.weddings w where w.couple_names = 'Role Fixture';`)
    expect(dashboard).toBe('true')
    expect(errorOf(friend, `select public.parent_dashboard((select id from public.weddings where couple_names = 'Role Fixture'));`)).toMatch(/parent dashboard/)
  })

  it("only the bride or groom can change a member's side after joining", () => {
    expect(errorOf(family, `update public.wedding_members set side = 'groom' where user_id = '${family}';`)).toMatch(/only the bride or groom/)
    expect(asUser(bride, `update public.wedding_members set side = 'groom' where user_id = '${family}'; select side from public.wedding_members where user_id = '${family}';`)).toBe('groom')
    expect(asUser(bride, `update public.wedding_members set side = 'bride' where user_id = '${family}'; select side from public.wedding_members where user_id = '${family}';`)).toBe('bride')
  })

  it('if the bride or groom deletes their account, the slot frees and the wedding stays', () => {
    const kept = psql(`
      insert into auth.users (id, email) values
        ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1', 'bride2@example.com'),
        ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2', 'groom2@example.com');
      select set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1', false);
      set role authenticated;
      select public.create_wedding('Slot Wedding', '2027-05-01', 'bride', 'Bride Two', 'Pune');
      reset role;
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
      select id, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2', 'groom', 'groom', 'Groom Two'
      from public.weddings where couple_names = 'Slot Wedding';
    `)
    expect(kept).toBeDefined()
    expect(errorOf('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2', `select public.create_invite((select id from public.weddings where couple_names = 'Slot Wedding'), 'bride', 'bride');`)).toMatch(/already has a bride/)
    psql(`select public.release_account('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1');`)
    expect(psql(`select count(*) from public.weddings where couple_names = 'Slot Wedding';`).trim()).toBe('1')
    expect(psql(`select count(*) from public.wedding_members where role = 'bride' and wedding_id = (select id from public.weddings where couple_names = 'Slot Wedding');`).trim()).toBe('0')
    expect(asUser('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2', `select public.create_invite((select id from public.weddings where couple_names = 'Slot Wedding'), 'bride', 'bride');`)).toMatch(/^\d{6}$/)
  })

  it('deletes the wedding when the last partner leaves even if a task is linked to a category', () => {
    psql(`
      insert into auth.users (id, email) values
        ('b49b49b4-9b49-4b49-8b49-b49b49b49b49', 'bride-linked@example.com'),
        ('b49b49b4-9b49-4b49-8b49-b49b49b49b4a', 'groom-linked@example.com');
      select set_config('request.jwt.claim.sub', 'b49b49b4-9b49-4b49-8b49-b49b49b49b49', false);
      set role authenticated;
      select public.create_wedding('Linked Delete', '2027-07-01', 'bride', 'Bride Linked', 'Jaipur');
      reset role;
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
      select id, 'b49b49b4-9b49-4b49-8b49-b49b49b49b4a', 'groom', 'groom', 'Groom Linked'
      from public.weddings where couple_names = 'Linked Delete';
      insert into public.tasks (wedding_id, title, category, priority, status)
      select id, 'Linked task', 'Venue', 'Low', 'Pending' from public.weddings where couple_names = 'Linked Delete';
      insert into public.budget_items (wedding_id, category, currency, estimated, actual, paid_by_side)
      select id, 'Linked Venue', 'INR', 100000, 0, 'bride' from public.weddings where couple_names = 'Linked Delete';
      insert into public.task_costs (task_id, wedding_id, actual_cost, budget_category_id)
      select t.id, t.wedding_id, 40000, b.id
      from public.tasks t
      join public.budget_items b on b.wedding_id = t.wedding_id and b.category = 'Linked Venue'
      where t.title = 'Linked task';
    `)
    expect(dbError(`
      delete from public.budget_items
      where category = 'Linked Venue'
        and wedding_id = (select id from public.weddings where couple_names = 'Linked Delete');
    `)).toMatch(/Move linked/)
    expect(psql(`select count(*) from public.task_costs where task_id = (select id from public.tasks where title = 'Linked task');`).trim()).toBe('1')
    psql(`select public.release_account('b49b49b4-9b49-4b49-8b49-b49b49b49b49');`)
    expect(psql(`select count(*) from public.weddings where couple_names = 'Linked Delete';`).trim()).toBe('1')
    psql(`select public.release_account('b49b49b4-9b49-4b49-8b49-b49b49b49b4a');`)
    expect(psql(`select count(*) from public.weddings where couple_names = 'Linked Delete';`).trim()).toBe('0')
    expect(psql(`select count(*) from public.tasks where title = 'Linked task';`).trim()).toBe('0')
    expect(psql(`select count(*) from public.task_costs tc join public.tasks t on t.id = tc.task_id where t.title = 'Linked task';`).trim()).toBe('0')
  })

  it('keeps older paise and rejects a new task cost or payment that is not a whole rupee within ₹10 crore', () => {
    psql(`
      alter table public.task_costs disable trigger task_costs_whole_rupees;
      alter table public.part_payments disable trigger part_payments_whole_rupees;
    `)
    try {
      psql(`
        insert into public.tasks (wedding_id, title, category, priority, status)
        select id, 'Paise task', 'Other', 'Low', 'Pending' from public.weddings where couple_names = 'Role Fixture';
        insert into public.budget_items (wedding_id, category, currency, estimated, actual, paid_by_side)
        select id, 'Paise Probe', 'INR', 100, 0, 'both' from public.weddings where couple_names = 'Role Fixture';
        insert into public.task_costs (task_id, wedding_id, actual_cost, budget_category_id)
        select t.id, t.wedding_id, 10.50, b.id
        from public.tasks t
        join public.budget_items b on b.wedding_id = t.wedding_id and b.category = 'Paise Probe'
        where t.title = 'Paise task';
        insert into public.part_payments (budget_item_id, amount, paid_by, paid_by_side, notes)
        select id, 10.50, 'Earlier', 'bride', 'kept' from public.budget_items where category = 'Paise Probe';
      `)
    } finally {
      psql(`
        alter table public.task_costs enable trigger task_costs_whole_rupees;
        alter table public.part_payments enable trigger part_payments_whole_rupees;
      `)
    }
    psql(`update public.task_costs set updated_at = now() where task_id = (select id from public.tasks where title = 'Paise task');`)
    expect(psql(`select case when actual_cost = 10.50 then 'yes' else 'no' end from public.task_costs where task_id = (select id from public.tasks where title = 'Paise task');`).trim()).toBe('yes')
    psql(`update public.part_payments set notes = 'still kept' where amount = 10.50 and notes = 'kept';`)
    expect(psql(`select case when amount = 10.50 then 'yes' else 'no' end from public.part_payments where notes = 'still kept';`).trim()).toBe('yes')
    expect(dbError(`
      insert into public.tasks (wedding_id, title, category, priority, status)
      select id, 'Fraction task', 'Other', 'Low', 'Pending' from public.weddings where couple_names = 'Role Fixture';
      insert into public.task_costs (task_id, wedding_id, actual_cost)
      select id, wedding_id, 10.5 from public.tasks where title = 'Fraction task';
    `)).toMatch(/whole rupees/)
    expect(dbError(`
      insert into public.tasks (wedding_id, title, category, priority, status)
      select id, 'Huge task', 'Other', 'Low', 'Pending' from public.weddings where couple_names = 'Role Fixture';
      insert into public.task_costs (task_id, wedding_id, actual_cost)
      select id, wedding_id, 100000001 from public.tasks where title = 'Huge task';
    `)).toMatch(/whole rupees/)
    expect(dbError(`
      insert into public.part_payments (budget_item_id, amount, paid_by, paid_by_side)
      select id, 0, 'Nobody', 'bride' from public.budget_items where category = 'Paise Probe';
    `)).toMatch(/whole rupees/)
    expect(dbError(`
      insert into public.part_payments (budget_item_id, amount, paid_by, paid_by_side)
      select id, 10.5, 'Nobody', 'bride' from public.budget_items where category = 'Paise Probe';
    `)).toMatch(/whole rupees/)
    psql(`
      insert into public.tasks (wedding_id, title, category, priority, status)
      select id, 'Zero cost', 'Other', 'Low', 'Pending' from public.weddings where couple_names = 'Role Fixture';
      insert into public.task_costs (task_id, wedding_id, actual_cost)
      select id, wedding_id, 0 from public.tasks where title = 'Zero cost';
      insert into public.tasks (wedding_id, title, category, priority, status)
      select id, 'Cap cost', 'Other', 'Low', 'Pending' from public.weddings where couple_names = 'Role Fixture';
      insert into public.task_costs (task_id, wedding_id, actual_cost)
      select id, wedding_id, 100000000 from public.tasks where title = 'Cap cost';
      insert into public.part_payments (budget_item_id, amount, paid_by, paid_by_side)
      select id, 100000000, 'Cap', 'groom' from public.budget_items where category = 'Paise Probe';
    `)
    expect(psql(`select case when actual_cost = 0 then 'yes' else 'no' end from public.task_costs where task_id = (select id from public.tasks where title = 'Zero cost');`).trim()).toBe('yes')
    expect(psql(`select case when actual_cost = 100000000 then 'yes' else 'no' end from public.task_costs where task_id = (select id from public.tasks where title = 'Cap cost');`).trim()).toBe('yes')
  })

  it('if both bride and groom delete, the wedding and all its data are deleted', () => {
    psql(`
      insert into auth.users (id, email) values
        ('cccccccc-cccc-cccc-cccc-ccccccccccc1', 'bride3@example.com'),
        ('cccccccc-cccc-cccc-cccc-ccccccccccc2', 'groom3@example.com');
      select set_config('request.jwt.claim.sub', 'cccccccc-cccc-cccc-cccc-ccccccccccc1', false);
      set role authenticated;
      select public.create_wedding('Both Delete', '2027-06-01', 'bride', 'Bride Three', 'Delhi');
      reset role;
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
      select id, 'cccccccc-cccc-cccc-cccc-ccccccccccc2', 'groom', 'groom', 'Groom Three'
      from public.weddings where couple_names = 'Both Delete';
      insert into public.tasks (wedding_id, title, category, priority, status)
      select id, 'Goes away', 'Other', 'Low', 'Pending' from public.weddings where couple_names = 'Both Delete';
    `)
    psql(`select public.release_account('cccccccc-cccc-cccc-cccc-ccccccccccc1');`)
    expect(psql(`select count(*) from public.weddings where couple_names = 'Both Delete';`).trim()).toBe('1')
    psql(`select public.release_account('cccccccc-cccc-cccc-cccc-ccccccccccc2');`)
    expect(psql(`select count(*) from public.weddings where couple_names = 'Both Delete';`).trim()).toBe('0')
    expect(psql(`select count(*) from public.tasks where title = 'Goes away';`).trim()).toBe('0')
  })

  it('deleting a family, friend, or planner unassigns their tasks', () => {
    psql(`
      insert into auth.users (id, email) values ('dddddddd-dddd-dddd-dddd-ddddddddddd1', 'helper@example.com');
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
      select id, 'dddddddd-dddd-dddd-dddd-ddddddddddd1', 'family', 'groom', 'Helper'
      from public.weddings where couple_names = 'Role Fixture';
      insert into public.tasks (wedding_id, title, category, priority, status, side, assigned_to)
      select id, 'Helper task', 'Other', 'Low', 'Pending', 'groom', 'dddddddd-dddd-dddd-dddd-ddddddddddd1'
      from public.weddings where couple_names = 'Role Fixture';
    `)
    psql(`select public.release_account('dddddddd-dddd-dddd-dddd-ddddddddddd1');`)
    expect(psql(`select assigned_to is null from public.tasks where title = 'Helper task';`).trim()).toBe('t')
    expect(psql(`select count(*) from public.wedding_members where user_id = 'dddddddd-dddd-dddd-dddd-ddddddddddd1';`).trim()).toBe('0')
    expect(psql(`select count(*) from public.weddings where couple_names = 'Role Fixture';`).trim()).toBe('1')
  })

  it('keeps one bride and one groom with a partial unique index', () => {
    const brideIndex = psql(`select indexdef from pg_indexes where indexname = 'wedding_one_bride';`)
    const groomIndex = psql(`select indexdef from pg_indexes where indexname = 'wedding_one_groom';`)
    expect(brideIndex).toMatch(/UNIQUE/i)
    expect(brideIndex).toMatch(/where \(+\(?role = 'bride'/i)
    expect(groomIndex).toMatch(/UNIQUE/i)
    expect(groomIndex).toMatch(/where \(+\(?role = 'groom'/i)
    expect(() => psql(`
      insert into auth.users (id, email) values ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee9', 'second-bride@example.com');
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
      select id, 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee9', 'bride', 'bride', 'Second'
      from public.weddings where couple_names = 'Role Fixture';
    `)).toThrow(/duplicate key|wedding_one_bride/i)
    expect(() => psql(`
      insert into auth.users (id, email) values ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeea1', 'second-groom@example.com');
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
      select id, 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeea1', 'groom', 'groom', 'Second Groom'
      from public.weddings where couple_names = 'Role Fixture';
    `)).toThrow(/duplicate key|wedding_one_groom/i)
    expect(psql(`select count(*) from public.wedding_members where wedding_id = (select id from public.weddings where couple_names = 'Role Fixture') and role = 'bride';`).trim()).toBe('1')
    expect(psql(`select count(*) from public.wedding_members where wedding_id = (select id from public.weddings where couple_names = 'Role Fixture') and role = 'groom';`).trim()).toBe('1')
  })

  it('reads permissions from role_permissions through has_permission', () => {
    const wedding = `(select id from public.weddings where couple_names = 'Role Fixture')`
    expect(asUser(friend, `select public.has_permission(${wedding}, 'budget.view')::text;`)).toBe('false')
    expect(asUser(planner, `select public.has_permission(${wedding}, 'budget.view')::text;`)).toBe('true')
    expect(asUser(planner, `select public.has_permission(${wedding}, 'budget.edit')::text;`)).toBe('false')
    expect(asUser(family, `select public.permission_scope(${wedding}, 'budget.pay');`)).toBe('own_side')
    expect(asUser(family, `select public.permission_scope(${wedding}, 'tasks.edit');`)).toBe('own_side')
    expect(asUser(friend, `select public.permission_scope(${wedding}, 'tasks.edit');`)).toBe('assigned')
    expect(asUser(planner, `select public.permission_scope(${wedding}, 'members.change_side');`)).toBe('none')
    expect(asUser(bride, `select count(*) from public.budget_items where notes = 'hall';`)).toBe('1')
    psql(`update public.role_permissions set scope = 'all' where role = 'friend' and action = 'budget.view';`)
    try {
      expect(asUser(friend, `select public.has_permission(${wedding}, 'budget.view')::text;`)).toBe('true')
      expect(asUser(friend, `select count(*) from public.budget_items where notes = 'hall';`)).toBe('1')
    } finally {
      psql(`update public.role_permissions set scope = 'none' where role = 'friend' and action = 'budget.view';`)
    }
    expect(asUser(friend, `select count(*) from public.budget_items where notes = 'hall';`)).toBe('0')
  })

  it('lets every member read an event phase and only the couple or planner change it', () => {
    const wedding = `(select id from public.weddings where couple_names = 'Role Fixture')`
    expect(asUser(friend, `select phase from public.wedding_functions where name = 'Wedding' and wedding_id = ${wedding};`)).toBe('wedding_day')
    expect(asUser(friend, `update public.wedding_functions set phase = 'post_wedding' where name = 'Wedding' and wedding_id = ${wedding}; select phase from public.wedding_functions where name = 'Wedding' and wedding_id = ${wedding};`)).toBe('wedding_day')
    expect(asUser(family, `update public.wedding_functions set phase = 'post_wedding' where name = 'Wedding' and wedding_id = ${wedding}; select phase from public.wedding_functions where name = 'Wedding' and wedding_id = ${wedding};`)).toBe('wedding_day')
    expect(asUser(planner, `update public.wedding_functions set phase = 'post_wedding' where name = 'Wedding' and wedding_id = ${wedding}; select phase from public.wedding_functions where name = 'Wedding' and wedding_id = ${wedding};`)).toBe('post_wedding')
    expect(asUser(bride, `update public.wedding_functions set phase = 'wedding_day' where name = 'Wedding' and wedding_id = ${wedding}; select phase from public.wedding_functions where name = 'Wedding' and wedding_id = ${wedding};`)).toBe('wedding_day')
    expect(errorOf(friend, `update public.tasks set function_id = (select id from public.wedding_functions where name = 'Wedding' and wedding_id = ${wedding}) where title = 'Friend task';`)).toMatch(/complete tasks assigned/i)
    expect(psql(`select function_id is null from public.tasks where title = 'Friend task';`).trim()).toBe('t')
  })

  it('lets a phase be empty and links guests to functions with the same visibility as the guest', () => {
    const wedding = `(select id from public.weddings where couple_names = 'Role Fixture')`
    expect(psql(`select is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'wedding_functions' and column_name = 'phase';`).trim()).toBe('YES')
    expect(psql(`select public.default_function_phase('Sangeet');`).trim()).toBe('pre_wedding')
    expect(psql(`select public.default_function_phase('Vidaai');`).trim()).toBe('wedding_day')
    expect(psql(`select public.default_function_phase('Reception');`).trim()).toBe('post_wedding')
    expect(psql(`select public.default_function_phase('Tilak');`).trim()).toBe('pre_wedding')
    expect(psql(`select pg_get_expr(polqual, polrelid) from pg_policy where polname = 'guests_delete_by_permission';`)).not.toMatch(/both/)
    expect(psql(`select pg_get_expr(polqual, polrelid) from pg_policy where polname = 'guests_select_by_permission';`)).toMatch(/both/)
    expect(asUser(bride, `
      update public.wedding_functions set phase = null where name = 'Haldi' and wedding_id = ${wedding};
      select coalesce(phase, 'none') from public.wedding_functions where name = 'Haldi' and wedding_id = ${wedding};
    `)).toBe('none')
    expect(errorOf(bride, `update public.wedding_functions set phase = 'nope' where name = 'Haldi' and wedding_id = ${wedding};`)).toMatch(/check|phase/i)
    expect(asUser(bride, `
      update public.wedding_functions set phase = 'pre_wedding' where name = 'Haldi' and wedding_id = ${wedding};
      select phase from public.wedding_functions where name = 'Haldi' and wedding_id = ${wedding};
    `)).toBe('pre_wedding')
    expect(asUser(bride, `
      insert into public.guests (wedding_id, name, rsvp_status, side)
      select id, 'Maybe Guest', 'Maybe', 'bride' from public.weddings where couple_names = 'Role Fixture';
      select rsvp_status from public.guests where name = 'Maybe Guest';
    `)).toBe('Maybe')
    expect(asUser(bride, `
      insert into public.guest_functions (guest_id, function_id, wedding_id)
      select g.id, f.id, g.wedding_id
      from public.guests g
      join public.wedding_functions f on f.wedding_id = g.wedding_id and f.name = 'Mehendi'
      where g.name = 'Bride Guest';
      select count(*) from public.guest_functions gf
      join public.guests g on g.id = gf.guest_id
      where g.name = 'Bride Guest';
    `)).toBe('1')
    expect(asUser(family, `select count(*) from public.guest_functions gf join public.guests g on g.id = gf.guest_id where g.name = 'Bride Guest';`)).toBe('1')
    expect(asUser(friend, `select count(*) from public.guest_functions gf join public.guests g on g.id = gf.guest_id where g.name = 'Bride Guest';`)).toBe('1')
    expect(asUser(familyGroom, `select count(*) from public.guest_functions gf join public.guests g on g.id = gf.guest_id where g.name = 'Bride Guest';`)).toBe('0')
    const groomGuest = psql(`select id from public.guests where name = 'Groom Guest';`).trim()
    const mehendi = psql(`select f.id from public.wedding_functions f join public.weddings w on w.id = f.wedding_id where w.couple_names = 'Role Fixture' and f.name = 'Mehendi';`).trim()
    const weddingId = psql(`select id from public.weddings where couple_names = 'Role Fixture';`).trim()
    expect(errorOf(family, `insert into public.guest_functions (guest_id, function_id, wedding_id) values ('${groomGuest}', '${mehendi}', '${weddingId}');`)).toMatch(/row-level security/i)
    expect(errorOf(friend, `
      insert into public.guest_functions (guest_id, function_id, wedding_id)
      select g.id, f.id, g.wedding_id
      from public.guests g
      join public.wedding_functions f on f.wedding_id = g.wedding_id and f.name = 'Mehendi'
      where g.name = 'Bride Guest';
    `)).toMatch(/row-level security/i)
    expect(asUser(friend, `delete from public.guest_functions where guest_id in (select id from public.guests where name = 'Bride Guest'); select count(*) from public.guest_functions gf join public.guests g on g.id = gf.guest_id where g.name = 'Bride Guest';`)).toBe('1')
    expect(asUser(family, `delete from public.guest_functions where guest_id in (select id from public.guests where name = 'Bride Guest'); select count(*) from public.guest_functions gf join public.guests g on g.id = gf.guest_id where g.name = 'Bride Guest';`)).toBe('0')
    expect(asUser(bride, `delete from public.guests where name = 'Maybe Guest'; select count(*) from public.guests where name = 'Maybe Guest';`)).toBe('0')
  })

  it('copies the hindu checklist and lets only the couple or planner edit that wedding', () => {
    const wedding = `(select id from public.weddings where couple_names = 'Role Fixture')`
    expect(psql(`select count(*) from public.checklist_templates where community = 'hindu' and version = 1;`).trim()).toBe('1')
    expect(psql(`select count(*) from public.checklist_template_functions f join public.checklist_templates t on t.id = f.template_id where t.community = 'hindu' and t.version = 1;`).trim()).toBe('8')
    expect(psql(`select count(*) from public.checklist_template_rituals r join public.checklist_template_functions f on f.id = r.function_id join public.checklist_templates t on t.id = f.template_id where t.community = 'hindu' and t.version = 1;`).trim()).toBe('53')
    expect(Number(psql(`select count(*) from public.checklist_template_rituals r join public.checklist_template_functions f on f.id = r.function_id join public.checklist_templates t on t.id = f.template_id where t.community = 'hindu' and t.version = 1 and r.position > 0;`).trim())).toBeGreaterThanOrEqual(45)
    expect(psql(`select relreplident from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = 'tasks';`).trim()).toBe('f')
    expect(psql(`select relreplident from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = 'wedding_functions';`).trim()).toBe('f')
    expect(psql(`select string_agg(tablename, ',' order by tablename) from pg_publication_tables where pubname = 'supabase_realtime' and tablename in ('tasks', 'wedding_functions');`).trim()).toBe('tasks,wedding_functions')
    expect(psql(`select relreplident from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = 'wedding_members';`).trim()).toBe('f')
    expect(psql(`select count(*) from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'wedding_members';`).trim()).toBe('1')
    expect(asUser(friend, `select count(*) from public.wedding_members where user_id = '${friend}';`)).toBe('1')
    expect(psql(`select community from public.weddings where couple_names = 'Role Fixture';`).trim()).toBe('hindu')
    expect(psql(`select string_agg(name, ',' order by position) from public.wedding_functions where wedding_id = ${wedding};`).trim()).toBe('Roka,Sagai,Haldi,Mehendi,Sangeet,Wedding,Vidaai,Reception')
    expect(psql(`select count(*) from public.tasks where wedding_id = ${wedding} and template_title is not null;`).trim()).toBe('53')
    expect(psql(`select conname from pg_constraint where conname = 'tasks_ceremony_check';`).trim()).toBe('')

    expect(asUser(bride, `
      insert into public.tasks (wedding_id, title, category, priority, status, ceremony)
      select id, 'Custom rite', 'Other', 'Low', 'Pending', 'Mehendi night' from public.weddings where couple_names = 'Role Fixture';
      select ceremony from public.tasks where title = 'Custom rite';
    `)).toBe('Mehendi night')
    expect(asUser(planner, `update public.wedding_functions set name = 'Roka evening' where name = 'Roka' and wedding_id = ${wedding}; select ceremony from public.tasks where template_title = 'Roka Ceremony';`)).toBe('Roka evening')
    expect(asUser(planner, `update public.tasks set title = 'Our roka' where template_title = 'Roka Ceremony'; select title from public.tasks where template_title = 'Roka Ceremony';`)).toBe('Our roka')
    expect(psql(`select indexdef from pg_indexes where indexname = 'tasks_function_title_ci';`)).toMatch(/lower\(btrim\(title\)\)/)
    expect(errorOf(planner, `
      insert into public.tasks (wedding_id, function_id, title, category, priority, status, ceremony)
      select w.id, f.id, 'our ROKA', 'Other', 'Low', 'Pending', f.name
      from public.weddings w
      join public.wedding_functions f on f.wedding_id = w.id and f.name = 'Roka evening'
      where w.couple_names = 'Role Fixture';
    `)).toMatch(/tasks_function_title_ci/)
    expect(asUser(planner, `
      insert into public.tasks (wedding_id, function_id, title, category, priority, status, ceremony)
      select w.id, f.id, 'our roka', 'Other', 'Low', 'Pending', f.name
      from public.weddings w
      join public.wedding_functions f on f.wedding_id = w.id and f.name = 'Sagai'
      where w.couple_names = 'Role Fixture';
      select title from public.tasks where title = 'our roka' and ceremony = 'Sagai';
    `)).toBe('our roka')
    let templateClash = ''
    try {
      psql(`
        insert into public.checklist_template_rituals (function_id, title, description, category, priority, position)
        select function_id, 'roka ceremony', description, category, priority, 99
        from public.checklist_template_rituals
        where title = 'Roka Ceremony';
      `)
    } catch (caught) {
      const error = caught as { stderr?: Buffer; message?: string }
      templateClash = `${error.stderr?.toString() ?? ''}\n${error.message ?? ''}`
    }
    expect(templateClash).toMatch(/checklist_template_rituals_function_title_ci/)
    expect(asUser(planner, `
      update public.wedding_functions set position = 1
      where wedding_id = ${wedding} and name in ('Sagai', 'Haldi');
      select count(*) from public.wedding_functions where wedding_id = ${wedding} and position = 1;
    `)).toBe('3')

    expect(asUser(family, `update public.wedding_functions set name = 'Family function' where name = 'Haldi' and wedding_id = ${wedding}; select count(*) from public.wedding_functions where name = 'Family function';`)).toBe('0')
    expect(errorOf(family, `insert into public.wedding_functions (wedding_id, name, position) select id, 'Family function', 40 from public.weddings where couple_names = 'Role Fixture';`)).toMatch(/row-level security/i)
    expect(asUser(family, `delete from public.wedding_functions where name = 'Haldi' and wedding_id = ${wedding}; select count(*) from public.wedding_functions where name = 'Haldi' and wedding_id = ${wedding};`)).toBe('1')

    psql(`insert into auth.users (id, email) values ('cccccccc-cccc-cccc-cccc-ccccccccccc1', 'outsider@example.com') on conflict (id) do nothing;`)
    expect(asUser('cccccccc-cccc-cccc-cccc-ccccccccccc1', `select public.create_wedding('Outsider Wedding', '2027-07-01', 'groom', 'Outsider', 'Jaipur');`)).toMatch(/[0-9a-f-]{36}/)
    expect(asUser('cccccccc-cccc-cccc-cccc-ccccccccccc1', `update public.wedding_functions set name = 'Stolen' where wedding_id = ${wedding}; select count(*) from public.wedding_functions where name = 'Stolen';`)).toBe('0')

    expect(errorOf(friend, `update public.tasks set position = 99 where title = 'Friend task';`)).toMatch(/complete tasks assigned/i)
    expect(errorOf(friend, `update public.tasks set function_id = (select id from public.wedding_functions where wedding_id = ${wedding} limit 1) where title = 'Friend task';`)).toMatch(/complete tasks assigned/i)

    expect(errorOf(bride, `insert into public.checklist_templates (community, version) values ('sikh', 1);`)).toMatch(/permission denied|row-level security/i)
    expect(errorOf(bride, `insert into public.checklist_template_functions (template_id, name, position) select id, 'Extra', 9 from public.checklist_templates where community = 'hindu';`)).toMatch(/permission denied|row-level security/i)
    expect(psql(`select count(*) from public.checklist_templates where community = 'sikh';`).trim()).toBe('0')

    expect(asUser(planner, `
      with fn as (
        insert into public.wedding_functions (wedding_id, name, position)
        select id, 'Tilak', 20 from public.weddings where couple_names = 'Role Fixture'
        returning id
      )
      insert into public.tasks (wedding_id, function_id, title, category, priority, status, ceremony)
      select w.id, fn.id, 'Tilak rite', 'Other', 'Low', 'Pending', 'Tilak'
      from fn, public.weddings w
      where w.couple_names = 'Role Fixture';
      delete from public.wedding_functions where name = 'Tilak' and wedding_id = ${wedding};
      select count(*) from public.tasks where title = 'Tilak rite';
    `)).toBe('0')

    psql(`
      insert into public.weddings (couple_names, wedding_date, city) values ('Legacy Tasks', '2027-08-01', 'Pune');
      insert into public.tasks (wedding_id, title, category, priority, status, ceremony, sort_order)
      select id, 'Old party', 'Other', 'Low', 'Pending', 'Party', 1 from public.weddings where couple_names = 'Legacy Tasks';
      insert into public.tasks (wedding_id, title, category, priority, status, ceremony, sort_order)
      select id, 'Old haldi', 'Other', 'Low', 'Pending', 'Haldi', 2 from public.weddings where couple_names = 'Legacy Tasks';
      insert into public.weddings (couple_names, wedding_date, city) values ('Legacy Empty', '2027-09-01', 'Delhi');
    `)
    psql(`select public.backfill_checklists();`)
    expect(psql(`select string_agg(name, ',' order by position) from public.wedding_functions where wedding_id = (select id from public.weddings where couple_names = 'Legacy Tasks');`).trim()).toBe('Party,Haldi')
    expect(psql(`select count(*) from public.tasks where wedding_id = (select id from public.weddings where couple_names = 'Legacy Tasks') and function_id is not null;`).trim()).toBe('2')
    expect(psql(`select count(*) from public.tasks where wedding_id = (select id from public.weddings where couple_names = 'Legacy Empty');`).trim()).toBe('53')
    psql(`select public.backfill_checklists();`)
    expect(psql(`select count(*) from public.tasks where wedding_id = (select id from public.weddings where couple_names = 'Legacy Tasks');`).trim()).toBe('2')
    expect(psql(`select count(*) from public.tasks where wedding_id = (select id from public.weddings where couple_names = 'Legacy Empty');`).trim()).toBe('53')
    expect(psql(`select count(*) from public.wedding_functions where wedding_id = (select id from public.weddings where couple_names = 'Legacy Empty');`).trim()).toBe('8')
  })

  it('lets the person joining pick a role and a side', () => {
    const code = asUser(bride, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'open', '');`)
    expect(code).toMatch(/^\d{6}$/)
    psql(`insert into auth.users (id, email) values ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1', 'joiner@example.com') on conflict (id) do nothing;`)
    expect(errorOf('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1', `select public.accept_invite('${code}', 'friend', '');`)).toMatch(/pick a side/)
    expect(asUser('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1', `select public.accept_invite('${code}', 'friend', 'groom');`)).toMatch(/[0-9a-f-]{36}/)
    expect(psql(`select role || ' ' || side from public.wedding_members where user_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1';`).trim()).toBe('friend groom')

    const familyCode = asUser(family, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'open', 'bride');`)
    expect(familyCode).toMatch(/^\d{6}$/)
    psql(`insert into auth.users (id, email) values ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee2', 'joiner2@example.com') on conflict (id) do nothing;`)
    expect(errorOf('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee2', `select public.accept_invite('${familyCode}', 'planner', '');`)).toMatch(/family and friends only/)
    expect(errorOf('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee2', `select public.accept_invite('${familyCode}', 'family', 'groom');`)).toMatch(/own side/)
    expect(asUser('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee2', `select public.accept_invite('${familyCode}', 'family', 'bride');`)).toMatch(/[0-9a-f-]{36}/)

    const brideCode = asUser(groom, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'open', '');`)
    psql(`insert into auth.users (id, email) values ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee3', 'joiner3@example.com') on conflict (id) do nothing;`)
    expect(errorOf('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee3', `select public.accept_invite('${brideCode}', 'bride', 'bride');`)).toMatch(/already has a bride/)
  })

  it('rejects a second bride when two people join at the same time', async () => {
    await expectOneSlotUnderRace({
      couple: 'Race Join Bride',
      creator: 'b1111111-1111-1111-1111-111111111111',
      creatorRole: 'groom',
      takenRole: 'bride',
      joinerA: 'b2222222-2222-2222-2222-222222222222',
      joinerB: 'b3333333-3333-3333-3333-333333333333',
      signalKey: 11,
      gateKey: 19,
      mode: 'join',
    })
  }, 20000)

  it('rejects a second groom when two people join at the same time', async () => {
    await expectOneSlotUnderRace({
      couple: 'Race Join Groom',
      creator: 'b4444444-4444-4444-4444-444444444444',
      creatorRole: 'bride',
      takenRole: 'groom',
      joinerA: 'b5555555-5555-5555-5555-555555555555',
      joinerB: 'b6666666-6666-6666-6666-666666666666',
      signalKey: 12,
      gateKey: 29,
      mode: 'join',
    })
  }, 20000)

  it('rejects a second bride when two direct inserts run together', async () => {
    await expectOneSlotUnderRace({
      couple: 'Race Direct Bride',
      creator: 'b7777777-7777-7777-7777-777777777777',
      creatorRole: 'groom',
      takenRole: 'bride',
      joinerA: 'b8888888-8888-8888-8888-888888888888',
      joinerB: 'b9999999-9999-9999-9999-999999999999',
      signalKey: 13,
      gateKey: 39,
      mode: 'insert',
    })
  }, 20000)

  it('rejects a second groom when two direct inserts run together', async () => {
    await expectOneSlotUnderRace({
      couple: 'Race Direct Groom',
      creator: 'baaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
      creatorRole: 'bride',
      takenRole: 'groom',
      joinerA: 'baaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2',
      joinerB: 'baaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3',
      signalKey: 14,
      gateKey: 49,
      mode: 'insert',
    })
  }, 20000)

  it('lets only the sender read their feedback screenshot', () => {
    const path = `${bride}/note.png`
    expect(psql(`select (storage.foldername('${path}'))[1];`).trim()).toBe(bride)
    expect(asUser(bride, `
      insert into storage.objects (bucket_id, name) values ('feedback-screenshots', '${path}');
      select count(*) from storage.objects where bucket_id = 'feedback-screenshots' and name = '${path}';
    `)).toBe('1')
    expect(asUser(groom, `select count(*) from storage.objects where bucket_id = 'feedback-screenshots';`)).toBe('0')
    expect(errorOf(groom, `insert into storage.objects (bucket_id, name) values ('feedback-screenshots', '${bride}/other.png'); select 1;`)).toMatch(/row-level security|policy/i)
    expect(asUser(groom, `
      insert into storage.objects (bucket_id, name) values ('feedback-screenshots', '${groom}/own.png');
      select count(*) from storage.objects where name = '${groom}/own.png';
    `)).toBe('1')
    expect(asUser(bride, `
      insert into public.feedback (user_id, message, screenshot_path) values ('${bride}', 'A note', '${path}');
      select screenshot_path from public.feedback;
    `)).toBe(path)
    expect(asUser(groom, `select count(*) from public.feedback;`)).toBe('0')
    asUser(groom, `delete from storage.objects where name = '${path}'; select 1;`)
    expect(psql(`select count(*) from storage.objects where name = '${path}';`).trim()).toBe('1')
    expect(asUser(bride, `
      delete from storage.objects where name = '${path}';
      select count(*) from storage.objects where name = '${path}';
    `)).toBe('0')
  })

  it('lets a person insert and read only their own survey answers', () => {
    expect(asUser(bride, `
      insert into public.survey_responses (user_id, kind, prompt, nps_score, comment)
      values ('${bride}', 'nps', 'day_14', 9, 'Clear so far');
      select nps_score from public.survey_responses where prompt = 'day_14';
    `)).toBe('9')
    expect(asUser(bride, `
      insert into public.survey_responses (user_id, kind, prompt, dismissed)
      values ('${bride}', 'nps', 'day_30', true);
      select dismissed from public.survey_responses where prompt = 'day_30';
    `)).toBe('t')
    expect(asUser(bride, `
      insert into public.survey_responses (user_id, kind, prompt, willingness, price_choice)
      values ('${bride}', 'price', 'price', '4999', null);
      select coalesce(price_choice, 'pending') from public.survey_responses where prompt = 'price';
    `)).toBe('pending')
    expect(asUser(groom, `select count(*) from public.survey_responses;`)).toBe('0')
    expect(errorOf(groom, `
      insert into public.survey_responses (user_id, kind, prompt, nps_score)
      values ('${bride}', 'nps', 'day_14', 1);
      select 1;
    `)).toMatch(/row-level security|policy/i)
    expect(errorOf(bride, `
      update public.survey_responses set nps_score = 1 where prompt = 'day_14';
      select 1;
    `)).toMatch(/permission denied/i)
    expect(errorOf(bride, `
      delete from public.survey_responses where prompt = 'price';
      select 1;
    `)).toMatch(/permission denied/i)
    expect(asUser(bride, `select nps_score from public.survey_responses where prompt = 'day_14';`)).toBe('9')
    expect(asUser(bride, `select count(*) from public.survey_responses where prompt = 'price';`)).toBe('1')
    expect(errorOf(bride, `
      insert into public.survey_responses (user_id, kind, prompt, nps_score)
      values ('${bride}', 'nps', 'day_14', 11);
      select 1;
    `)).toMatch(/survey_responses_nps_score_range|check/i)
    expect(asUser(family, `
      insert into public.survey_responses (user_id, kind, prompt, willingness)
      values ('${family}', 'price', 'price', '2000');
      select willingness from public.survey_responses where user_id = '${family}';
    `)).toBe('2000')
    expect(errorOf(friend, `
      insert into public.survey_responses (user_id, kind, prompt, willingness)
      values ('${friend}', 'price', 'price', 'about 2000');
      select 1;
    `)).toMatch(/digits only|0 to 1000000/i)
    expect(errorOf(friend, `
      insert into public.survey_responses (user_id, kind, prompt, willingness)
      values ('${friend}', 'price', 'price', '1000001');
      select 1;
    `)).toMatch(/digits only|0 to 1000000/i)
    expect(errorOf(planner, `
      insert into public.survey_responses (user_id, kind, prompt, willingness, price_choice)
      values ('${planner}', 'price', 'price', '1000', 'maybe');
      select 1;
    `)).toMatch(/survey_responses_price_choice_values|check/i)
    expect(asUser(planner, `
      insert into public.survey_responses (user_id, kind, prompt, willingness)
      values ('${planner}', 'price', 'price', '0');
      select willingness from public.survey_responses where user_id = '${planner}';
    `)).toBe('0')
    expect(errorOf(bride, `
      update public.survey_responses set willingness = '1' where prompt = 'price';
      select 1;
    `)).toMatch(/permission denied/i)
    expect(errorOf(bride, `
      update public.survey_responses set price_choice = 'maybe' where prompt = 'price';
      select 1;
    `)).toMatch(/survey_responses_price_choice_values|check|locked/i)
    expect(asUser(bride, `
      update public.survey_responses set price_choice = 'yes' where prompt = 'price';
      select price_choice from public.survey_responses where prompt = 'price';
    `)).toBe('yes')
    expect(asUser(bride, `
      update public.survey_responses set price_choice = 'no' where prompt = 'price';
      select price_choice from public.survey_responses where prompt = 'price';
    `)).toBe('yes')
    expect(dbError(`update public.survey_responses set willingness = '1' where user_id = '${bride}' and prompt = 'price';`)).toMatch(/this survey answer is locked/i)
    expect(errorOf(bride, `
      insert into public.survey_responses (user_id, kind, prompt, nps_score)
      values ('${bride}', 'nps', 'day_14', 8);
      select 1;
    `)).toMatch(/survey_responses_user_prompt|duplicate key|unique/i)
  })

  it('rejects a function name that matches after trimming and ignoring case', () => {
    const wedding = `(select id from public.weddings where couple_names = 'Role Fixture')`
    expect(errorOf(bride, `update public.wedding_functions set name = '  mehendi ' where name = 'Haldi' and wedding_id = ${wedding};`)).toMatch(/wedding_functions_name_ci|duplicate key|unique/i)
    expect(psql(`select name from public.wedding_functions where name = 'Haldi' and wedding_id = ${wedding};`).trim()).toBe('Haldi')
    expect(asUser(bride, `update public.wedding_functions set name = ' Haldi ' where name = 'Haldi' and wedding_id = ${wedding}; select btrim(name) from public.wedding_functions where wedding_id = ${wedding} and lower(btrim(name)) = 'haldi';`)).toBe('Haldi')
  })

  it('stores a profile or sign-up name and never an email prefix', () => {
    const named = 'f1f1f1f1-f1f1-f1f1-f1f1-f1f1f1f1f1f1'
    const prefixed = 'f2f2f2f2-f2f2-f2f2-f2f2-f2f2f2f2f2f2'
    psql(`
      insert into auth.users (id, email) values
        ('${named}', 'named@example.com'),
        ('${prefixed}', 'prefixuser@example.com');
      update public.profiles set display_name = 'Real Kavita' where id = '${named}';
      update public.profiles set display_name = 'prefixuser' where id = '${prefixed}';
    `)
    const namedCode = asUser(bride, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'friend', 'bride');`)
    const prefixedCode = asUser(bride, `select public.create_invite((select id from public.weddings where couple_names = 'Role Fixture'), 'friend', 'bride');`)
    expect(psql(`
      select set_config('request.jwt.claim.sub', '${named}', false);
      select set_config('request.jwt.claim.email', 'named@example.com', false);
      select set_config('request.jwt.claim.display_name', 'Ignored Claim', false);
      select set_config('request.jwt.claim.meta_display_name', 'Metadata Name', false);
      set role authenticated;
      select public.accept_invite('${namedCode}', 'friend', 'bride');
      select display_name from public.wedding_members where user_id = '${named}';
    `).trim().split('\n').filter(Boolean).at(-1)).toBe('Real Kavita')
    expect(psql(`
      select set_config('request.jwt.claim.sub', '${prefixed}', false);
      select set_config('request.jwt.claim.email', 'prefixuser@example.com', false);
      select set_config('request.jwt.claim.display_name', 'prefixuser', false);
      select set_config('request.jwt.claim.meta_display_name', 'Kavita Rao', false);
      set role authenticated;
      select public.accept_invite('${prefixedCode}', 'friend', 'bride');
      select display_name from public.wedding_members where user_id = '${prefixed}';
    `).trim().split('\n').filter(Boolean).at(-1)).toBe('Kavita Rao')
    expect(psql(`select count(*) from information_schema.columns where table_schema = 'public' and table_name in ('profiles', 'wedding_members') and column_name = 'email';`).trim()).toBe('0')
    expect(asUser(family, `select display_name from public.profiles where id = '${prefixed}';`)).toBe('Kavita Rao')
  })

  it('backfills a later actual gap, including paise and a row that already has a migrated note', () => {
    const brideId = 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4'
    const gapFile = `${root}supabase/migrations/20261028150000_actual_gap_backfill.sql`
    psql(`
      insert into auth.users (id, email) values ('${brideId}', 'gap@example.com');
      select set_config('request.jwt.claim.sub', '${brideId}', false);
      set role authenticated;
      select public.create_wedding('Gap Backfill', '2027-08-01', 'bride', 'Gap Bride', 'Pune');
      reset role;
      update public.budget_items set actual = 100000
      where category = 'Photography' and wedding_id = (select id from public.weddings where couple_names = 'Gap Backfill');
      update public.budget_items set actual = 10.50
      where category = 'Make Up Artists' and wedding_id = (select id from public.weddings where couple_names = 'Gap Backfill');
      update public.budget_items set actual = 100
      where category = 'Decor' and wedding_id = (select id from public.weddings where couple_names = 'Gap Backfill');
      insert into public.part_payments (budget_item_id, amount, paid_by, paid_by_side, notes)
      select id, 40, 'Earlier spend (migrated)', null, 'Earlier spend (migrated)'
      from public.budget_items
      where category = 'Decor' and wedding_id = (select id from public.weddings where couple_names = 'Gap Backfill');
      update public.budget_items set actual = 500
      where category = 'Attire' and wedding_id = (select id from public.weddings where couple_names = 'Gap Backfill');
      insert into public.part_payments (budget_item_id, amount, paid_by, paid_by_side, notes)
      select id, 500, 'Already', 'bride', 'covered'
      from public.budget_items
      where category = 'Attire' and wedding_id = (select id from public.weddings where couple_names = 'Gap Backfill');
      update public.budget_items set actual = 80, currency = 'USD'
      where category = 'Invitations' and wedding_id = (select id from public.weddings where couple_names = 'Gap Backfill');
    `)
    file(gapFile)
    const wedding = `(select id from public.weddings where couple_names = 'Gap Backfill')`
    const pay = (category: string) => psql(`
      select coalesce(string_agg(amount::text, ',' order by amount), '')
      from public.part_payments p
      join public.budget_items b on b.id = p.budget_item_id
      where b.wedding_id = ${wedding} and b.category = '${category}' and p.notes = 'Earlier spend (migrated)';
    `).trim()
    expect(pay('Photography')).toBe('100000.00')
    expect(pay('Make Up Artists')).toBe('10.50')
    expect(pay('Decor')).toBe('40.00,60.00')
    expect(pay('Attire')).toBe('')
    expect(pay('Invitations')).toBe('80.00')
    expect(psql(`select count(*) from public.part_payments p join public.budget_items b on b.id = p.budget_item_id where b.wedding_id = ${wedding} and b.category = 'Attire';`).trim()).toBe('1')
    file(gapFile)
    expect(pay('Photography')).toBe('100000.00')
    expect(pay('Decor')).toBe('40.00,60.00')
    psql(`
      update public.budget_items set actual = 150000
      where category = 'Photography' and wedding_id = ${wedding};
      update public.budget_items set actual = 25.75
      where category = 'Make Up Artists' and wedding_id = ${wedding};
    `)
    file(gapFile)
    expect(pay('Photography')).toBe('50000.00,100000.00')
    expect(pay('Make Up Artists')).toBe('10.50,15.25')
    file(gapFile)
    expect(pay('Photography')).toBe('50000.00,100000.00')
    expect(pay('Make Up Artists')).toBe('10.50,15.25')
    expect(psql(`select tgenabled from pg_trigger where tgname = 'part_payments_whole_rupees' and tgrelid = 'public.part_payments'::regclass;`).trim()).toBe('O')
    expect(dbError(`
      insert into public.part_payments (budget_item_id, amount, paid_by, paid_by_side)
      select id, 10.5, 'Fraction', 'bride' from public.budget_items
      where category = 'Photography' and wedding_id = ${wedding};
    `)).toMatch(/whole rupees/)
    psql(`delete from public.weddings where couple_names = 'Gap Backfill';`)
  })

  it('publishes guests and guest function links with a full replica identity', () => {
    const guestFile = `${root}supabase/migrations/20261028160000_guest_realtime.sql`
    file(guestFile)
    const identity = psql(`
      select c.relname || ':' || c.relreplident::text
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('guests', 'guest_functions')
      order by c.relname;
    `).trim().split('\n')
    expect(identity).toEqual(['guest_functions:f', 'guests:f'])
    const published = psql(`
      select tablename
      from pg_publication_tables
      where pubname = 'supabase_realtime' and tablename in ('guests', 'guest_functions')
      order by tablename;
    `).trim().split('\n')
    expect(published).toEqual(['guest_functions', 'guests'])
    file(guestFile)
    expect(psql(`
      select count(*) from pg_publication_tables
      where pubname = 'supabase_realtime' and tablename in ('guests', 'guest_functions');
    `).trim()).toBe('2')
  })

  it('pings wedding members without guest fields, and rejects a repeated category name', () => {
    const pingFile = `${root}supabase/migrations/20261028170000_guest_ping_category_name.sql`
    const otherSide = 'e7e7e7e7-e7e7-e7e7-e7e7-e7e7e7e7e7e7'
    const outsider = 'e8e8e8e8-e8e8-e8e8-e8e8-e8e8e8e8e8e8'
    const wedding = `(select id from public.weddings where couple_names = 'Role Fixture')`
    file(pingFile)
    expect(psql(`select count(*) from pg_trigger where tgname = 'guests_ping_list' and not tgisinternal;`).trim()).toBe('1')
    expect(psql(`select count(*) from pg_trigger where tgname = 'guest_functions_ping_list' and not tgisinternal;`).trim()).toBe('1')
    expect(psql(`select count(*) from pg_trigger where tgname = 'budget_items_unique_name' and not tgisinternal;`).trim()).toBe('1')
    const definition = psql(`select pg_get_functiondef('public.ping_guest_list()'::regprocedure);`)
    for (const column of ['name', 'side', 'email', 'phone', 'rsvp_status', 'meal', 'plus_ones', 'guest_id', 'id']) {
      expect(definition).not.toMatch(new RegExp(`\\b${column}\\b`))
    }
    expect(definition).not.toMatch(/to_jsonb/)
    psql(`
      insert into auth.users (id, email) values
        ('${otherSide}', 'other-side@example.com'),
        ('${outsider}', 'outsider@example.com')
      on conflict (id) do nothing;
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
      select id, '${otherSide}', 'family', 'groom', 'Other Side'
      from public.weddings where couple_names = 'Role Fixture'
        and not exists (
          select 1 from public.wedding_members
          where user_id = '${otherSide}' and wedding_id = public.weddings.id
        );
      insert into public.guests (wedding_id, name, side, email, phone)
      select id, 'Secret Guest', 'bride', 'secret@example.com', 'phone-999-secret' from public.weddings where couple_names = 'Role Fixture';
    `)
    const topic = psql(`select 'wedding:' || id::text || ':guests' from public.weddings where couple_names = 'Role Fixture';`).trim()
    const readPing = (userId: string) => asUser(userId, `
      select set_config('realtime.topic', '${topic}', false);
      select (payload - 'table' - 'wedding_id')::text || '|' || payload::text
      from realtime.messages
      where event = 'guest_ping'
      order by id desc
      limit 1;
    `)
    const latest = psql(`
      select (payload - 'table' - 'wedding_id')::text
        || '|' || (select string_agg(item.key, ',' order by item.key) from jsonb_each(payload) as item(key, value))
        || '|' || (payload->>'table')
        || '|' || (payload->>'wedding_id')
      from realtime.messages
      where event = 'guest_ping'
      order by id desc
      limit 1;
    `).trim()
    const weddingId = psql(`select id::text from public.weddings where couple_names = 'Role Fixture';`).trim()
    expect(latest).toBe(`{}|table,wedding_id|guests|${weddingId}`)
    expect(psql(`select payload::text from realtime.messages where event = 'guest_ping' order by id desc limit 1;`).trim()).not.toContain('Secret Guest')
    expect(asUser(otherSide, `select count(*) from public.guests where name = 'Secret Guest';`)).toBe('0')
    for (const member of [friend, family, otherSide]) {
      const row = readPing(member)
      expect(row.startsWith('{}|')).toBe(true)
      expect(row).not.toContain('Secret Guest')
      expect(row).not.toContain('secret@example.com')
      expect(row).not.toContain('phone-999-secret')
    }
    expect(asUser(outsider, `
      select set_config('realtime.topic', '${topic}', false);
      select count(*) from realtime.messages;
    `)).toBe('0')
    psql(`update public.guests set side = 'groom' where name = 'Secret Guest' and wedding_id = ${wedding};`)
    expect(psql(`select payload->>'table' from realtime.messages where event = 'guest_ping' order by id desc limit 1;`).trim()).toBe('guests')
    expect(psql(`select payload::text from realtime.messages where event = 'guest_ping' order by id desc limit 1;`).trim()).not.toContain('Secret Guest')
    expect(asUser(family, `select count(*) from public.guests where name = 'Secret Guest';`)).toBe('0')
    const mehendi = psql(`select f.id from public.wedding_functions f join public.weddings w on w.id = f.wedding_id where w.couple_names = 'Role Fixture' and f.name = 'Mehendi';`).trim()
    psql(`
      insert into public.guest_functions (guest_id, function_id, wedding_id)
      select g.id, '${mehendi}', g.wedding_id
      from public.guests g
      where g.name = 'Secret Guest';
    `)
    expect(psql(`select payload->>'table' from realtime.messages where event = 'guest_ping' order by id desc limit 1;`).trim()).toBe('guest_functions')
    expect(readPing(friend)).not.toContain('Secret Guest')
    psql(`delete from public.guests where name = 'Secret Guest';`)

    const venueId = psql(`select id from public.budget_items where category = 'Venue' and wedding_id = ${wedding} limit 1;`).trim()
    expect(dbError(`
      insert into public.budget_items (wedding_id, category, estimated)
      select id, 'Venue', 10 from public.weddings where couple_names = 'Role Fixture';
    `)).toMatch(/already exists/i)
    expect(dbError(`
      insert into public.budget_items (wedding_id, category, estimated)
      select id, ' venue ', 10 from public.weddings where couple_names = 'Role Fixture';
    `)).toMatch(/already exists/i)
    expect(dbError(`
      insert into public.budget_items (wedding_id, category, estimated)
      select id, 'VENUE', 10 from public.weddings where couple_names = 'Role Fixture';
    `)).toMatch(/already exists/i)
    psql(`update public.budget_items set estimated = 4242 where id = '${venueId}';`)
    expect(psql(`select estimated from public.budget_items where id = '${venueId}';`).trim()).toBe('4242.00')
    psql(`alter table public.budget_items disable trigger budget_items_unique_name;`)
    psql(`
      insert into public.budget_items (wedding_id, category, estimated)
      select id, 'Dup Cat', 1 from public.weddings where couple_names = 'Role Fixture';
      insert into public.budget_items (wedding_id, category, estimated)
      select id, 'Dup Cat', 2 from public.weddings where couple_names = 'Role Fixture';
    `)
    psql(`alter table public.budget_items enable trigger budget_items_unique_name;`)
    psql(`update public.budget_items set estimated = 9 where category = 'Dup Cat' and wedding_id = ${wedding};`)
    expect(psql(`select count(*) from public.budget_items where category = 'Dup Cat' and estimated = 9 and wedding_id = ${wedding};`).trim()).toBe('2')
    psql(`update public.budget_items set category = 'Dup Cat', notes = 'kept' where category = 'Dup Cat' and wedding_id = ${wedding};`)
    expect(dbError(`
      insert into public.budget_items (wedding_id, category, estimated)
      select id, ' dup cat ', 3 from public.weddings where couple_names = 'Role Fixture';
    `)).toMatch(/A category with this name already exists\./)
    psql(`delete from public.budget_items where category = 'Dup Cat' and wedding_id = ${wedding};`)
    psql(`update public.budget_items set estimated = 0 where id = '${venueId}';`)
    file(pingFile)
    expect(psql(`select count(*) from pg_trigger where tgname = 'guests_ping_list' and not tgisinternal;`).trim()).toBe('1')
  })
})

describe('leave wedding and remove member', () => {
  const leaveBride = 'c1c1c1c1-c1c1-c1c1-c1c1-c1c1c1c1c1c1'
  const leaveGroom = 'c2c2c2c2-c2c2-c2c2-c2c2-c2c2c2c2c2c2'
  const leaveFamily = 'c3c3c3c3-c3c3-c3c3-c3c3-c3c3c3c3c3c3'
  const leaveFriend = 'c4c4c4c4-c4c4-c4c4-c4c4-c4c4c4c4c4c4'
  const soloBride = 'c5c5c5c5-c5c5-c5c5-c5c5-c5c5c5c5c5c5'
  const wedding = 'd1d1d1d1-d1d1-d1d1-d1d1-d1d1d1d1d1d1'
  const solo = 'd2d2d2d2-d2d2-d2d2-d2d2-d2d2d2d2d2d2'

  it('lets anyone except the last bride or groom leave, and lets only the couple remove someone', () => {
    psql(`
      insert into auth.users (id, email) values
        ('${leaveBride}', 'leave-bride@example.com'),
        ('${leaveGroom}', 'leave-groom@example.com'),
        ('${leaveFamily}', 'leave-family@example.com'),
        ('${leaveFriend}', 'leave-friend@example.com'),
        ('${soloBride}', 'solo-bride@example.com');
      insert into public.weddings (id, couple_names, wedding_date, created_by) values
        ('${wedding}', 'Leave Fixture', '2027-05-01', '${leaveBride}'),
        ('${solo}', 'Solo Fixture', '2027-05-02', '${soloBride}');
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name) values
        ('${wedding}', '${leaveBride}', 'bride', 'bride', 'Asha'),
        ('${wedding}', '${leaveGroom}', 'groom', 'groom', 'Rahul'),
        ('${wedding}', '${leaveFamily}', 'family', 'bride', 'Parent'),
        ('${wedding}', '${leaveFriend}', 'friend', 'groom', 'Friend'),
        ('${solo}', '${soloBride}', 'bride', 'bride', 'Only');
      insert into public.tasks (wedding_id, title, category, priority, status, side, assigned_to) values
        ('${wedding}', 'Family helper', 'Other', 'Low', 'Pending', 'bride', '${leaveFamily}'),
        ('${wedding}', 'Bride helper', 'Other', 'Low', 'Pending', 'bride', '${leaveBride}'),
        ('${wedding}', 'Friend errand', 'Other', 'Low', 'Pending', null, '${leaveFriend}');
    `)
    expect(errorOf(leaveFriend, `update public.tasks set assigned_to = null where title = 'Friend errand';`)).toMatch(/complete tasks assigned|own side|row-level security/i)
    expect(errorOf(leaveFriend, `select public.release_member_tasks('${wedding}', '${leaveFriend}', 'groom');`)).toMatch(/permission denied/i)
    expect(errorOf(soloBride, `select public.leave_wedding('${solo}');`)).toMatch(/last bride or groom/)
    expect(psql(`select count(*) from public.wedding_members where wedding_id = '${solo}';`).trim()).toBe('1')
    expect(psql(`select count(*) from public.weddings where id = '${solo}';`).trim()).toBe('1')

    expect(errorOf(leaveFamily, `select public.remove_wedding_member((select id from public.wedding_members where user_id = '${leaveFriend}'));`)).toMatch(/bride or groom/)
    expect(errorOf(leaveBride, `select public.remove_wedding_member((select id from public.wedding_members where user_id = '${leaveBride}' and wedding_id = '${wedding}'));`)).toMatch(/leave wedding/)

    expect(asUser(leaveBride, `select public.remove_wedding_member((select id from public.wedding_members where user_id = '${leaveFamily}' and wedding_id = '${wedding}')); select 'removed';`)).toBe('removed')
    expect(psql(`select count(*) from public.wedding_members where user_id = '${leaveFamily}';`).trim()).toBe('0')
    expect(psql(`select assigned_to is null from public.tasks where title = 'Family helper';`).trim()).toBe('t')
    expect(psql(`select side from public.tasks where title = 'Family helper';`).trim()).toBe('bride')

    expect(asUser(leaveBride, `select public.leave_wedding('${wedding}'); select 'left';`)).toBe('left')
    expect(psql(`select count(*) from public.wedding_members where user_id = '${leaveBride}' and wedding_id = '${wedding}';`).trim()).toBe('0')
    expect(psql(`select count(*) from public.weddings where id = '${wedding}';`).trim()).toBe('1')
    expect(psql(`select count(*) from public.wedding_members where user_id = '${leaveGroom}' and wedding_id = '${wedding}';`).trim()).toBe('1')
    expect(psql(`select assigned_to is null from public.tasks where title = 'Bride helper';`).trim()).toBe('t')

    expect(asUser(leaveFriend, `select public.leave_wedding('${wedding}'); select 'left';`)).toBe('left')
    expect(psql(`select count(*) from public.wedding_members where user_id = '${leaveFriend}';`).trim()).toBe('0')
    expect(psql(`select (assigned_to is null)::text || '|' || coalesce(side, 'none') from public.tasks where title = 'Friend errand';`).trim()).toBe('true|groom')
    expect(asUser(leaveGroom, `select side from public.tasks where title = 'Friend errand';`)).toBe('groom')
  })
})

async function expectOneSlotUnderRace(input: {
  couple: string
  creator: string
  creatorRole: 'bride' | 'groom'
  takenRole: 'bride' | 'groom'
  joinerA: string
  joinerB: string
  signalKey: number
  gateKey: number
  mode: 'join' | 'insert'
}) {
  psql(`
    insert into auth.users (id, email) values
      ('${input.creator}', '${input.signalKey}-creator@example.com'),
      ('${input.joinerA}', '${input.signalKey}-a@example.com'),
      ('${input.joinerB}', '${input.signalKey}-b@example.com');
  `)
  asUser(input.creator, `select public.create_wedding('${input.couple}', '2027-04-24', '${input.creatorRole}', 'Creator', 'Mumbai');`)
  const claim = (userId: string) => `
    select set_config('request.jwt.claim.sub', '${userId}', false);
    select set_config('request.jwt.claim.email', '${userId.slice(0, 8)}@example.com', false);
    select set_config('request.jwt.claim.display_name', 'Joiner', false);
    set role authenticated;
  `
  let winnerSql: string
  let loserSql: string
  if (input.mode === 'join') {
    const codeA = asUser(input.creator, `select public.create_invite((select id from public.weddings where couple_names = '${input.couple}'), 'open', '');`)
    const codeB = asUser(input.creator, `select public.create_invite((select id from public.weddings where couple_names = '${input.couple}'), 'open', '');`)
    expect(codeA).toMatch(/^\d{6}$/)
    expect(codeB).toMatch(/^\d{6}$/)
    expect(codeA).not.toBe(codeB)
    winnerSql = `${claim(input.joinerA)} select public.accept_invite('${codeA}', '${input.takenRole}', '${input.takenRole}');`
    loserSql = `${claim(input.joinerB)} select public.accept_invite('${codeB}', '${input.takenRole}', '${input.takenRole}');`
  } else {
    const insert = (userId: string) => `
      insert into public.wedding_members (wedding_id, user_id, role, side, display_name)
      select id, '${userId}', '${input.takenRole}', '${input.takenRole}', 'Direct'
      from public.weddings where couple_names = '${input.couple}';
    `
    winnerSql = insert(input.joinerA)
    loserSql = insert(input.joinerB)
  }
  const detail = await holdSecondWriter({
    signalKey: input.signalKey,
    gateKey: input.gateKey,
    winnerSql,
    loserSql,
  })
  expect(detail).toMatch(/23505/)
  if (input.mode === 'join') {
    expect(detail).toMatch(input.takenRole === 'bride' ? /already has a bride/ : /already has a groom/)
  } else {
    expect(detail).toMatch(input.takenRole === 'bride' ? /wedding_one_bride/ : /wedding_one_groom/)
  }
  const count = psql(`select count(*) from public.wedding_members where wedding_id = (select id from public.weddings where couple_names = '${input.couple}') and role = '${input.takenRole}';`).trim()
  expect(count).toBe('1')
}
