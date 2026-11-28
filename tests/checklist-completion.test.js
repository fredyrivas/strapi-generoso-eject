'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const base = path.join(__dirname, '../src/api/checklist-task');
let now = '2026-12-09T18:00:00Z';
class ClockDate extends Date { constructor(...args) { super(...(args.length ? args : [now])); } }
function load(file, dependencies = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, exports: module.exports, Date: ClockDate, require(name) { if (name in dependencies) return dependencies[name]; throw new Error(name); } });
  return module.exports;
}
const schedule = load(path.join(base, 'utils/schedule.js'));
const factory = load(path.join(base, 'services/completion.js'), { '../utils/schedule': schedule });
function harness(extra = {}) {
  const row = { id: 1, document_id: 'one', task_type: 'weekdays', task_category: 'Limpieza y operativas', scheduled_for: '2026-11-30', schedule_anchor: '2026-11-30', frecuency: 'weekly', weekdays: 1, task_status: 'vencida', last_done: '2026-11-23', current_shift: 'servicio', previous_shift: 'producción', ...extra };
  const writes = []; let queue = Promise.resolve(); let failWrite = false;
  const strapi = { db: {
    metadata: { get: () => ({ tableName: 'checklist_tasks' }) },
    connection: table => {
      assert.equal(table, 'checklist_tasks');
      return { transacting() { return this; }, where() { return this; }, forUpdate() { return this; }, first: async () => structuredClone(row), update: async data => { if (failWrite) throw new Error('write failed'); writes.push(data); Object.assign(row, data); } };
    },
    transaction: async callback => { const previous = queue; let release; queue = new Promise(resolve => { release = resolve; }); await previous; const before = structuredClone(row); try { return await callback({ trx: {} }); } catch (error) { Object.assign(row, before); throw error; } finally { release(); } },
  } };
  const service = factory({ strapi });
  return { row, writes, complete: (action = 'complete', scheduledFor = '2026-11-30') => service.complete('one', { action, scheduledFor }), fail: () => { failWrite = true; } };
}

test('late completion skips passed dates while preserving the fixed Monday cadence', async () => {
  now = '2026-12-09T18:00:00Z';
  const h = harness(); const result = await h.complete();
  assert.equal(result.scheduledFor, '2026-12-14');
  assert.equal(h.row.schedule_anchor, '2026-11-30');
  assert.equal(h.row.last_done, '2026-12-09');
  assert.equal(result.status, 'proxima');
});

test('on-time and early completions cover their scheduled Monday and advance to the following Monday', async () => {
  for (const date of ['2026-11-28', '2026-11-29', '2026-11-30']) {
    now = `${date}T18:00:00Z`;
    assert.equal((await harness().complete()).scheduledFor, '2026-12-07');
  }
  now = '2026-11-27T18:00:00Z';
  await assert.rejects(harness().complete(), error => error.status === 409);
});

test('two simultaneous completions cannot advance the same occurrence twice', async () => {
  now = '2026-12-09T18:00:00Z'; const h = harness();
  const results = await Promise.allSettled([h.complete(), h.complete()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  assert.equal(h.writes.length, 1);
  assert.equal(h.row.scheduled_for, '2026-12-14');
});

for (const first of ['complete-service', 'complete-production']) test(`shopping lists advance only after both turns, starting with ${first}`, async () => {
  now = '2026-12-09T18:00:00Z'; const h = harness({ task_category: 'Listas de compras' });
  const partial = await h.complete(first);
  assert.equal(partial.scheduledFor, '2026-11-30');
  assert.equal(h.row.last_done, '2026-11-23');
  await assert.rejects(h.complete(first), error => error.status === 409);
  const second = first === 'complete-service' ? 'complete-production' : 'complete-service';
  assert.equal((await h.complete(second)).scheduledFor, '2026-12-14');
  assert.equal(h.row.task_status, 'proxima');
  assert.equal(h.row.current_shift, 'servicio');
});

test('simultaneous service and production confirmations preserve both turns', async () => {
  now = '2026-12-09T18:00:00Z'; const h = harness({ task_category: 'Listas de compras' });
  const results = await Promise.all([h.complete('complete-service'), h.complete('complete-production')]);
  assert.equal(results.at(-1).status, 'proxima');
  assert.equal(h.row.scheduled_for, '2026-12-14');
});

test('partial confirmations remain attached to the overdue occurrence across another Monday', async () => {
  now = '2026-11-30T18:00:00Z'; const h = harness({ task_category: 'Listas de compras' });
  await h.complete('complete-service');
  now = '2026-12-09T18:00:00Z';
  assert.equal((await h.complete('complete-production')).scheduledFor, '2026-12-14');
});

test('biweekly and fifth-weekday monthly cadence remains anchored across completion cycles', async () => {
  now = '2026-12-09T18:00:00Z';
  assert.equal((await harness({ frecuency: 'biweekly' }).complete()).scheduledFor, '2026-12-14');
  const h = harness({ frecuency: 'monthly', scheduled_for: '2026-08-31', schedule_anchor: '2026-08-31' });
  for (const [today, scheduled, expected] of [['2026-08-31', '2026-08-31', '2026-09-28'], ['2026-09-28', '2026-09-28', '2026-10-26'], ['2026-10-26', '2026-10-26', '2026-11-30']]) {
    now = `${today}T18:00:00Z`;
    assert.equal((await h.complete('complete', scheduled)).scheduledFor, expected);
    assert.equal(h.row.schedule_anchor, '2026-08-31');
  }
});

test('Mexico calendar dates govern completion and the next occurrence', async () => {
  now = '2026-12-08T05:59:00Z';
  const h = harness({ scheduled_for: '2026-12-07' });
  await h.complete('complete', '2026-12-07');
  assert.equal(h.row.last_done, '2026-12-07');
  assert.equal(h.row.scheduled_for, '2026-12-14');
});

test('invalid actions, partial-turn bypasses and failed writes cannot change the schedule', async () => {
  now = '2026-12-09T18:00:00Z';
  await assert.rejects(harness().complete('review'), error => error.status === 400);
  await assert.rejects(harness().complete('complete-service'), error => error.status === 400);
  await assert.rejects(harness({ task_category: 'Listas de compras' }).complete(), error => error.status === 400);
  const h = harness(); const before = structuredClone(h.row); h.fail();
  await assert.rejects(h.complete(), /write failed/);
  assert.deepEqual(h.row, before);
});

test('transition advances old completed tasks, retains already scheduled reviewed tasks and preserves partial turns/history', async () => {
  now = '2026-12-09T18:00:00Z';
  const rows = ['terminada', 'revisada', 'servicio terminada', 'vencida'].map((task_status, i) => ({ id: i + 1, task_status, scheduled_for: '2026-11-30', frecuency: 'weekly', weekdays: 1, last_done: '2026-11-23' }));
  const migration = load(path.join(__dirname, '../database/migrations/202611270001-checklist-fixed-schedule.js'), { '../../src/api/checklist-task/utils/schedule': schedule });
  const knex = () => ({ select: async () => structuredClone(rows), where({ id }) { this.id = id; return this; }, async update(data) { Object.assign(rows.find(r => r.id === this.id), data); } });
  knex.schema = { hasTable: async () => true, hasColumn: async () => false, alterTable: async (_table, callback) => callback({ date() {} }) };
  await migration.up(knex);
  assert.equal(rows[0].scheduled_for, '2026-12-14');
  assert.equal(rows[0].task_status, 'proxima');
  assert.equal(rows[1].scheduled_for, '2026-11-30');
  assert.equal(rows[1].task_status, 'vencida');
  assert.equal(rows[2].task_status, 'servicio terminada');
  assert.equal(rows[3].scheduled_for, '2026-11-30');
  assert.ok(rows.every(row => row.last_done === '2026-11-23' && row.schedule_anchor === '2026-11-30'));
  const before = structuredClone(rows); await migration.up(knex); assert.deepEqual(rows, before);
});

test('the existing update controller delegates completion and returns conflicts without using the catalog update', async () => {
  const completion = { action: 'complete', scheduledFor: '2026-11-30' };
  const controllerFactory = load(path.join(base, 'controllers/checklist-task.js'), {
    '@strapi/strapi': { factories: { createCoreController: (_uid, factory) => factory } },
    '../utils/schedule': schedule,
  });
  const expected = { status: 'proxima', scheduledFor: '2026-12-14' };
  const controller = controllerFactory({ strapi: { service(uid) { assert.equal(uid, 'api::checklist-task.completion'); return { complete: async (id, input) => { assert.equal(id, 'one'); assert.equal(input, completion); return expected; } }; } } });
  const ctx = { params: { id: 'one' }, request: { body: { completion } } };
  await controller.update(ctx); assert.equal(ctx.body.data, expected);
  const conflicting = controllerFactory({ strapi: { service: () => ({ complete: async () => { throw Object.assign(new Error('stale'), { status: 409 }); } }) } });
  await conflicting.update(ctx); assert.equal(ctx.status, 409);
});

test('explicit rescheduling resets the anchor while editing only a name preserves the monthly anchor', async () => {
  now = '2026-12-09T18:00:00Z';
  const controllerFactory = load(path.join(base, 'controllers/checklist-task.js'), {
    '@strapi/strapi': { factories: { createCoreController: (_uid, factory) => factory } },
    '../utils/schedule': schedule,
  });
  const controller = controllerFactory({ strapi: { documents: () => ({ findOne: async () => ({ scheduledFor: '2026-09-28', scheduleAnchor: '2026-08-31', frecuency: 'monthly', weekdays: 1 }) }) } });
  Object.setPrototypeOf(controller, { update: async ctx => ctx.request.body.data });
  const unchanged = { params: { id: 'one' }, request: { body: { data: { name: 'Nuevo nombre', scheduledFor: '2026-09-28', frecuency: 'monthly', weekdays: 1 } } } };
  assert.equal((await controller.update(unchanged)).scheduleAnchor, undefined);
  const moved = { params: { id: 'one' }, request: { body: { data: { scheduledFor: '2026-12-14' } } } };
  const result = await controller.update(moved);
  assert.equal(result.scheduleAnchor, '2026-12-14');
  assert.equal(result.taskStatus, 'proxima');
});
