'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const factory = require('../src/api/team-employee/services/team-attendance');
const { createHash } = require('node:crypto');
const binding = (id, documentId) => createHash('sha256').update('team-account:' + id + ':' + documentId).digest('hex');
const { SITE, LOCK, localClock, punctualAt, openAt, locationInput, validateLocation, challengeFor, validChallenge } = require('../src/api/team-employee/utils/attendance');
const configure = require('../src/team-attendance-config');
const router = require('../src/api/team-employee/routes/attendance');
const schema = require('../src/api/team-checkin/content-types/team-checkin/schema.json');
const E = 'api::team-employee.team-employee';
const secret = 'unit-test-signing-key-only';
function harness(options = {}) {
  const account = { id: 7, confirmed: true, blocked: false, provider: 'local' };
  const entry = { documentId: 'employee-1', fullName: 'Persona de prueba', status: 'active', teamRole: 'employee', account };
  const state = { records: [] }, h = { now: new Date('2026-10-28T14:00:00Z') }; let queue = Promise.resolve();
  const strapi = {
    config: { get: () => secret },
    documents: uid => uid === E ? {
      findFirst: async ({ filters }) => entry.account.id === filters.account.id ? structuredClone(entry) : null,
      findOne: async ({ documentId }) => entry.documentId === documentId ? structuredClone(entry) : null,
    } : {
      findFirst: async ({ filters }) => state.records.find(row => row.dayKey === filters.dayKey),
      findMany: async ({ filters }) => state.records.filter(row => row.employee === filters.employee.documentId && row.date >= filters.date.$gte && row.date < filters.date.$lt),
      update: async ({ documentId, data }) => { const row = state.records.find(entry => entry.documentId === documentId); Object.assign(row, data); return { ...row }; },
      create: async ({ data }) => { assert.deepEqual(Object.keys(data).sort(), ['date', 'dayKey', 'employee', 'kind', 'punctual', 'timestamp']); const row = { ...data, documentId: 'arrival-' + state.records.length }; state.records.push(row); if (options.failCreate) throw new Error('controlled-create-failure'); return row; },
    },
    db: {
      metadata: { get: uid => ({ tableName: uid === E ? 'employees' : 'accounts' }) }, query: () => ({ findOne: async () => structuredClone(account) }),
      connection: table => ({ transacting() { return this; }, select() { return this; }, where(input) { this.id = table === 'employees' ? input.document_id : input.id; return this; }, forUpdate() { return this; }, async first() { return (table === 'employees' ? this.id === entry.documentId : this.id === account.id) ? { id: 1 } : null; } }),
      transaction: async operation => { const previous = queue; let release; queue = new Promise(resolve => { release = resolve; }); await previous; const before = structuredClone(state); if (options.replaceBeforeLock) entry.account.id = 8; if (options.operativeBeforeLock) entry.teamRole = 'operative'; try { return await operation({ trx: { raw: async (sql, args) => { assert.match(sql, /pg_advisory_xact_lock/); assert.deepEqual(args, [LOCK]); } } }); } catch (error) { Object.assign(state, before); throw error; } finally { release(); } },
    },
  };
  h.service = factory({ strapi, clock: () => new Date(h.now) });
  h.input = () => ({ latitude: SITE.latitude, longitude: SITE.longitude, accuracy: 5, challenge: challengeFor(secret, binding(account.id, entry.documentId), h.now) });
  return Object.assign(h, { entry, account, state });
}

test('server time uses Mexico City, punctuality is strictly before 08:05:59 and closes exactly at 12:00', () => {
  for (const [iso, punctual, open] of [['2026-10-28T14:05:58.999Z', true, true], ['2026-10-28T14:05:59Z', false, true], ['2026-10-28T14:05:59.999Z', false, true], ['2026-10-28T14:06:00Z', false, true], ['2026-10-28T15:00:00Z', false, true], ['2026-10-28T17:59:59.999Z', false, true], ['2026-10-28T18:00:00Z', false, false]]) { assert.equal(punctualAt(new Date(iso)), punctual); assert.equal(openAt(new Date(iso)), open); }
  assert.equal(localClock(new Date('2026-11-02T05:59:59Z')).date, '2026-11-01'); assert.equal(localClock(new Date('2026-11-02T06:00:00Z')).date, '2026-11-02');
});
test('location requires finite valid coordinates, accuracy within 70m and distance within the restaurant boundary', () => {
  const good = { latitude: SITE.latitude, longitude: SITE.longitude, accuracy: 5, challenge: 'test' }; assert.doesNotThrow(() => validateLocation(locationInput(good)));
  for (const change of [{ latitude: NaN }, { longitude: Infinity }, { latitude: 91 }, { longitude: -181 }, { accuracy: 0 }, { accuracy: '5' }, { skipLocation: true }, { kind: 'sick' }, { timestamp: 'chosen' }, { punctual: true }, { employee: 8 }]) assert.throws(() => locationInput({ ...good, ...change }));
  for (const change of [{ accuracy: 71 }, { latitude: SITE.latitude + .001 }]) assert.throws(() => validateLocation({ ...good, ...change }));
});
test('short-lived challenge binds the authenticated account, local day and purpose without exposing identity', () => {
  const now = new Date('2026-10-28T14:00:00Z'), hash = 'b'.repeat(64), token = challengeFor(secret, hash, now);
  assert.equal(validChallenge(secret, hash, token, now), true); assert.equal(validChallenge(secret, 'c'.repeat(64), token, now), false); assert.equal(validChallenge(secret, hash, token, new Date(now.getTime() + 121000)), false); assert.equal(validChallenge('other', hash, token, now), false); assert.ok(!token.includes(hash));
  const midnight = new Date('2026-11-02T05:59:30Z'); assert.equal(validChallenge(secret, hash, challengeFor(secret, hash, midnight), new Date('2026-11-02T06:00:00Z')), false);
});
test('record uses account identity and server date, stores no coordinates, and updates the current weekly view', async () => {
  const h = harness(); const before = await h.service.welcomeForAccount(h.account.id); assert.equal(before.checkinAvailable, true);
  const result = await h.service.record(h.account.id, h.input()); assert.equal(result.status, 'recorded'); assert.deepEqual(result.checkin, { date: '2026-10-28', timestamp: h.now.toISOString(), kind: 'normal', punctual: true }); assert.equal(h.state.records[0].employee, 'employee-1');
  const after = await h.service.welcomeForAccount(h.account.id); assert.equal(after.checkinState, 'registered'); assert.equal(after.challenge, null); assert.equal(after.week.days[2].status, 'on_time'); assert.equal(after.week.days[2].timestamp, h.now.toISOString());
});
test('operative accounts cannot load attendance, check in or report illness', async () => {
  const h = harness();
  await h.service.record(h.account.id, h.input());
  const before = structuredClone(h.state.records);
  h.entry.teamRole = 'operative';
  for (const operation of [
    () => h.service.welcomeForAccount(h.account.id),
    () => h.service.record(h.account.id, h.input()),
    () => h.service.reportSick(h.account.id, {}),
  ]) await assert.rejects(operation(), { name: 'ForbiddenError' });
  assert.deepEqual(h.state.records, before);
  for (const teamRole of ['employee', 'production', 'admin']) {
    h.entry.teamRole = teamRole;
    assert.equal((await h.service.welcomeForAccount(h.account.id)).status, 'ready');
  }
});

test('a role changed to operative during a pending request cannot record attendance', async () => {
  for (const method of ['record', 'reportSick']) {
    const h = harness({ operativeBeforeLock: true });
    const welcome = await h.service.welcomeForAccount(h.account.id);
    assert.equal(welcome.checkinAvailable, true);
    await assert.rejects(h.service[method](h.account.id, method === 'record' ? h.input() : {}), { name: 'ForbiddenError' });
    assert.equal(h.state.records.length, 0);
  }
});

test('administrative attendance excludes operative accounts from the list and its total', async () => {
  const entries = [{ documentId: 'service', fullName: 'Servicio', status: 'active', teamRole: 'employee' }, { documentId: 'operative', fullName: 'Operativo', status: 'active', teamRole: 'operative' }];
  const matching = query => entries.filter(entry => entry.teamRole !== query?.filters?.teamRole?.$ne);
  const strapi = {
    documents: uid => uid === E ? { findMany: async query => matching(query), count: async query => matching(query).length } : { findMany: async () => [] },
  };
  const result = await factory({ strapi }).adminWeek();
  assert.deepEqual(result.employees.map(entry => entry.documentId), ['service']);
  assert.equal(result.pagination.total, 1);
  assert.equal('legacy' in result, false);
});

test('administrative attendance can show any week by its Monday, reading only that week', async () => {
  const entries = [{ documentId: 'service', fullName: 'Servicio', status: 'active', teamRole: 'employee' }];
  const queries = [];
  const records = [{ date: '2026-10-27', timestamp: '2026-10-27T14:00:00Z', kind: 'normal', employee: { documentId: 'service' } }];
  const strapi = { documents: uid => uid === E ? { findMany: async () => entries, count: async () => 1 } : { findMany: async query => { queries.push(query.filters.date); return records.filter(row => row.date >= query.filters.date.$gte && row.date < query.filters.date.$lt); } } };
  const service = factory({ strapi, clock: () => new Date('2026-11-03T18:00:00Z') });
  const past = await service.adminWeek('1', '2026-10-26');
  assert.equal(past.week.start, '2026-10-26'); assert.equal(past.week.today, '2026-11-03');
  assert.deepEqual(queries[0], { $gte: '2026-10-26', $lt: '2026-11-02' });
  assert.deepEqual(past.employees[0].days.map(day => day.status), ['no_record', 'on_time', 'no_record', 'no_record', 'no_record', 'no_record', 'no_record']);
  const current = await service.adminWeek('1');
  assert.equal(current.week.start, '2026-11-02'); assert.deepEqual(current.employees[0].days.slice(1, 3).map(day => day.status), ['no_record', 'upcoming']);
  const future = await service.adminWeek('1', '2026-11-09');
  assert.ok(future.employees[0].days.every(day => day.status === 'upcoming'));
  for (const week of ['2026-10-27', '2026-02-30', '']) await assert.rejects(service.adminWeek('1', week), { name: 'ValidationError' });
});

test('duplicate requests are idempotent and two concurrent requests store exactly one arrival', async () => {
  const h = harness(); const results = await Promise.all([h.service.record(h.account.id, h.input()), h.service.record(h.account.id, h.input())]); assert.deepEqual(results.map(row => row.status).sort(), ['already_registered', 'recorded']); assert.equal(h.state.records.length, 1);
  h.now = new Date('2026-10-28T19:00:00Z'); assert.equal((await h.service.record(h.account.id, { ...h.input(), latitude: 0 })).status, 'already_registered'); assert.equal(h.state.records.length, 1);
});
test('late but permitted arrivals are classified in server; at closure no new record is written', async () => {
  for (const iso of ['2026-10-28T14:06:00Z', '2026-10-28T15:00:00Z', '2026-10-28T17:59:59.999Z']) {
    const h = harness(); h.now = new Date(iso); assert.equal((await h.service.welcomeForAccount(h.account.id)).checkinAvailable, true); assert.equal((await h.service.record(h.account.id, h.input())).checkin.punctual, false); assert.equal(h.state.records.length, 1);
  }
  const closed = harness(); closed.now = new Date('2026-10-28T18:00:00Z'); await assert.rejects(closed.service.record(closed.account.id, closed.input()), /12:00 p\. m\./); assert.equal(closed.state.records.length, 0); const welcome = await closed.service.welcomeForAccount(closed.account.id); assert.equal(welcome.checkinState, 'closed'); assert.equal(welcome.checkinAvailable, false); assert.equal(welcome.challenge, null);
});
test('invalid, expired, swapped or inactive access never creates an arrival', async () => {
  for (const change of [{ status: 'invited' }, { status: 'inactive' }]) { const h = harness(); Object.assign(h.entry, change); await assert.rejects(h.service.record(h.account.id, h.input())); assert.equal(h.state.records.length, 0); }
  for (const change of [{ blocked: true }, { confirmed: false }, { provider: 'google' }]) { const h = harness(); Object.assign(h.account, change); await assert.rejects(h.service.record(h.account.id, h.input())); }
  const h = harness(); await assert.rejects(h.service.record(999, h.input())); const input = h.input(); h.now = new Date(h.now.getTime() + 121000); await assert.rejects(h.service.record(h.account.id, input));
  const swapped = harness(); await assert.rejects(swapped.service.record(swapped.account.id, { ...swapped.input(), challenge: challengeFor(secret, 'c'.repeat(64), swapped.now) }));
  const changed = harness({ replaceBeforeLock: true }); await assert.rejects(changed.service.record(changed.account.id, changed.input()));
});
test('GPS failures and persistence failures leave no partial records', async () => {
  const h = harness(); for (const change of [{ latitude: 0 }, { accuracy: 100 }]) await assert.rejects(h.service.record(h.account.id, { ...h.input(), ...change })); assert.equal(h.state.records.length, 0);
  const failed = harness({ failCreate: true }); await assert.rejects(failed.service.record(failed.account.id, failed.input()), /controlled-create-failure/); assert.equal(failed.state.records.length, 0);
});
test('weekly reads exclude past/future weeks and other employees and never infer absences', async () => {
  const h = harness(); h.state.records.push({ employee: 'employee-1', date: '2026-10-20', timestamp: h.now.toISOString(), punctual: true }, { employee: 'other', date: '2026-10-28', timestamp: h.now.toISOString(), punctual: false }, { employee: 'employee-1', date: '2026-11-02', timestamp: h.now.toISOString(), punctual: true });
  const result = await h.service.welcomeForAccount(h.account.id); assert.equal(result.week.days[2].status, 'no_record'); assert.equal(result.week.days[3].status, 'upcoming'); assert.ok(result.week.days.every(day => day.timestamp === null));
});
test('bootstrap preserves attendance history and never schedules automatic deletion', async () => {
  const strapi = { service: () => { assert.fail('Bootstrap must not access the purge service'); }, cron: { add: () => { assert.fail('Bootstrap must not schedule attendance deletion'); } } };
  await configure(strapi);
});
test('attendance model has no publication versions or generic routes and enforces one key per employee/day', () => {
  assert.equal(schema.options.draftAndPublish, false); assert.equal(schema.attributes.dayKey.unique, true); assert.equal(schema.attributes.employee.private, true); assert.equal(schema.attributes.employee.required, true);
  assert.deepEqual(require('../src/api/team-checkin/routes/team-checkin').routes, []);
});
test('all employee attendance endpoints require a member session and admin endpoints keep their separate policy', () => {
  const routes = router({ strapi: {} }).routes;
  assert.deepEqual(routes.map(route => route.path), ['/team/welcome', '/team/checkin', '/team/sick', '/team-admin/checkins', '/team-admin/employees/:documentId/checkins/:date']);
  for (const [index, route] of routes.entries()) {
    assert.equal(typeof route.handler, 'function');
    assert.deepEqual(route.config.auth, { strategies: ['users-permissions'], scope: [] });
    assert.deepEqual(route.config.policies, [index < 3 ? 'api::team-employee.team-member' : 'api::team-employee.team-admin']);
  }
  for (const route of routes.slice(1, 3)) assert.equal(route.config.middlewares[0].config.max, 10);
});
test('check-in rejects a personal code, missing account, swapped account and chosen identity', async () => {
  const h = harness();
  for (const id of [undefined, null, 'a'.repeat(43), 0, 999]) {
    await assert.rejects(h.service.record(id, h.input()));
    await assert.rejects(h.service.welcomeForAccount(id));
  }
  await assert.rejects(h.service.record(h.account.id, { ...h.input(), accountId: 1 }));
  assert.equal(h.state.records.length, 0);
});

test('illness uses only the authenticated employee and server day, without GPS, challenge or time restrictions', async () => {
  for (const iso of ['2026-10-28T06:00:00Z', '2026-10-28T18:00:00Z', '2026-10-29T05:59:59.999Z', '2026-11-02T06:00:00Z']) {
    const h = harness(); h.now = new Date(iso);
    const result = await h.service.reportSick(h.account.id, {});
    assert.equal(result.status, 'recorded');
    assert.deepEqual(result.checkin, { date: localClock(h.now).date, timestamp: h.now.toISOString(), kind: 'sick', punctual: false });
    assert.equal(h.state.records[0].employee, 'employee-1');
    assert.equal(h.state.records[0].dayKey, 'employee-1:' + localClock(h.now).date);
    assert.equal(h.state.records[0].kind, 'sick');
    const welcome = await h.service.welcomeForAccount(h.account.id);
    assert.equal(welcome.checkinState, 'registered'); assert.equal(welcome.checkinAvailable, false); assert.equal(welcome.challenge, null);
    assert.equal(welcome.week.days.find(day => day.date === welcome.week.today).status, 'sick');
  }
});

test('illness rejects invalid, inactive, revoked or swapped accounts and all client overrides', async () => {
  const h = harness();
  for (const id of [undefined, null, 0, '7', 999]) await assert.rejects(h.service.reportSick(id, {}));
  for (const input of [null, undefined, [], { employee: 'other' }, { date: '2026-10-27' }, { timestamp: 'chosen' }, { punctual: true }, { kind: 'normal' }, { latitude: 0 }, { challenge: 'chosen' }, { reason: 'private medical detail' }]) await assert.rejects(h.service.reportSick(h.account.id, input));
  assert.equal(h.state.records.length, 0);
  for (const status of ['invited', 'inactive']) {
    const invalid = harness(); invalid.entry.status = status;
    await assert.rejects(invalid.service.reportSick(invalid.account.id, {})); assert.equal(invalid.state.records.length, 0);
  }
  for (const change of [{ blocked: true }, { confirmed: false }, { provider: 'google' }]) {
    const invalid = harness(); Object.assign(invalid.account, change);
    await assert.rejects(invalid.service.reportSick(invalid.account.id, {})); assert.equal(invalid.state.records.length, 0);
  }
  const changed = harness({ replaceBeforeLock: true }); await assert.rejects(changed.service.reportSick(changed.account.id, {}));
  assert.equal(changed.state.records.length, 0);
});

test('concurrent illness and normal arrivals share one daily key and preserve whichever was saved first', async () => {
  for (const illnessFirst of [true, false]) {
    const h = harness();
    const first = () => illnessFirst ? h.service.reportSick(h.account.id, {}) : h.service.record(h.account.id, h.input());
    const second = () => illnessFirst ? h.service.record(h.account.id, h.input()) : h.service.reportSick(h.account.id, {});
    const results = await Promise.all([first(), second()]);
    assert.deepEqual(results.map(result => result.status), ['recorded', 'already_registered']);
    assert.equal(h.state.records.length, 1);
    assert.equal(results[0].checkin.kind, illnessFirst ? 'sick' : 'normal');
    assert.deepEqual(results[0].checkin, results[1].checkin);
  }
  const h = harness();
  const results = await Promise.all([h.service.reportSick(h.account.id, {}), h.service.reportSick(h.account.id, {})]);
  assert.deepEqual(results.map(result => result.status), ['recorded', 'already_registered']);
  assert.equal(h.state.records.length, 1);
});

test('illness failures roll back and illness on a new local day creates only that day', async () => {
  const failed = harness({ failCreate: true });
  await assert.rejects(failed.service.reportSick(failed.account.id, {}), /controlled-create-failure/); assert.equal(failed.state.records.length, 0);
  const h = harness(); h.now = new Date('2026-11-02T05:59:59Z');
  await h.service.reportSick(h.account.id, {});
  h.now = new Date('2026-11-02T06:00:00Z'); await h.service.reportSick(h.account.id, {});
  assert.deepEqual(h.state.records.map(row => row.date), ['2026-11-01', '2026-11-02']);
  const welcome = await h.service.welcomeForAccount(h.account.id);
  assert.equal(welcome.week.days[0].status, 'sick');
  assert.equal(welcome.week.days.filter(day => day.status === 'sick').length, 1);
});

test('legacy punctual booleans are preserved in storage and recalculated for the corrected boundary in responses', async () => {
  const h = harness();
  h.state.records.push({ employee: 'employee-1', dayKey: 'employee-1:2026-10-28', date: '2026-10-28', timestamp: '2026-10-28T14:05:59Z', punctual: true });
  const welcome = await h.service.welcomeForAccount(h.account.id);
  assert.equal(welcome.week.days[2].status, 'late');
  const result = await h.service.record(h.account.id, h.input());
  assert.equal(result.checkin.punctual, false); assert.equal(result.checkin.kind, 'normal');
  assert.equal(h.state.records[0].punctual, true); assert.equal(h.state.records[0].kind, undefined);
});

test('illness controller forwards the session identity and applies private response headers', async () => {
  const controller = require('../src/api/team-employee/controllers/team-attendance');
  const previous = global.strapi, headers = {};
  global.strapi = { service: name => {
    assert.equal(name, 'api::team-employee.team-attendance');
    return { reportSick: async (id, body) => { assert.equal(id, 7); assert.deepEqual(body, {}); return { status: 'recorded' }; } };
  } };
  try {
    const ctx = { state: { user: { id: 7 } }, request: { body: {} }, set: (key, value) => { headers[key] = value; } };
    await controller.reportSick(ctx);
    assert.deepEqual(ctx.body, { status: 'recorded' });
    assert.equal(headers['Cache-Control'], 'no-store'); assert.equal(headers['Referrer-Policy'], 'no-referrer');
  } finally { global.strapi = previous; }
});
test('administrators record punctual, late or illness arrivals for past days and replace the day record', async () => {
  const h = harness();
  const first = await h.service.adminRecord('employee-1', '2026-10-26', { status: 'late' });
  assert.equal(first.status, 'recorded');
  assert.deepEqual(first.checkin, { date: '2026-10-26', timestamp: '2026-10-26T15:00:00.000Z', kind: 'normal', punctual: false });
  assert.equal(h.state.records[0].dayKey, 'employee-1:2026-10-26');
  const changed = await h.service.adminRecord('employee-1', '2026-10-26', { status: 'sick' });
  assert.equal(changed.status, 'updated');
  assert.deepEqual(changed.checkin, { date: '2026-10-26', timestamp: '2026-10-26T14:00:00.000Z', kind: 'sick', punctual: false });
  assert.equal(h.state.records.length, 1);
  const today = await h.service.adminRecord('employee-1', '2026-10-28', { status: 'on_time' });
  assert.deepEqual(today.checkin, { date: '2026-10-28', timestamp: '2026-10-28T14:00:00.000Z', kind: 'normal', punctual: true });
  const week = await h.service.welcomeForAccount(h.account.id);
  assert.deepEqual(week.week.days.slice(0, 3).map(day => day.status), ['sick', 'no_record', 'on_time']);
});
test('administrative arrivals reject future days, invalid input, missing people and operative accounts', async () => {
  const h = harness();
  for (const [documentId, date, input] of [['employee-1', '2026-10-29', { status: 'on_time' }], ['employee-1', '2026-02-30', { status: 'on_time' }], ['employee-1', '28/10/2026', { status: 'on_time' }],
    ['employee-1', '2026-10-27', { status: 'normal' }], ['employee-1', '2026-10-27', { status: 'sick', timestamp: 'chosen' }], ['employee-1', '2026-10-27', null], ['bad id', '2026-10-27', { status: 'sick' }]]) await assert.rejects(h.service.adminRecord(documentId, date, input));
  await assert.rejects(h.service.adminRecord('employee-2', '2026-10-27', { status: 'sick' }), /no existe/);
  h.entry.teamRole = 'operative';
  await assert.rejects(h.service.adminRecord('employee-1', '2026-10-27', { status: 'sick' }), /Operativo/);
  assert.equal(h.state.records.length, 0);
});
test('administrative arrivals are rejected on the configured rest day', async () => {
  const h = harness();
  h.entry.paymentAccount = { restDay: 0 };
  await assert.rejects(h.service.adminRecord('employee-1', '2026-10-26', { status: 'on_time' }), /descanso/);
  assert.equal(h.state.records.length, 0);
  assert.equal((await h.service.adminRecord('employee-1', '2026-10-27', { status: 'on_time' })).status, 'recorded');
});

test('Producción is punctual strictly before 16:05:59 and can check in until 20:00', async () => {
  for (const [iso, punctual, open] of [['2026-10-28T14:00:00Z', true, true], ['2026-10-28T22:05:58.999Z', true, true], ['2026-10-28T22:05:59Z', false, true], ['2026-10-29T01:59:59.999Z', false, true], ['2026-10-29T02:00:00Z', false, false]]) { assert.equal(punctualAt(new Date(iso), true), punctual); assert.equal(openAt(new Date(iso), true), open); }
  const h = harness(); h.entry.teamRole = 'production'; h.now = new Date('2026-10-28T22:00:00Z');
  assert.equal((await h.service.welcomeForAccount(h.account.id)).checkinAvailable, true);
  const recorded = await h.service.record(h.account.id, h.input()); assert.equal(recorded.checkin.punctual, true); assert.equal(h.state.records[0].punctual, true);
  assert.equal((await h.service.welcomeForAccount(h.account.id)).week.days[2].status, 'on_time');
  const closed = harness(); closed.entry.teamRole = 'production'; closed.now = new Date('2026-10-29T02:00:00Z');
  await assert.rejects(closed.service.record(closed.account.id, closed.input()), /8:00 p\. m\./); assert.equal(closed.state.records.length, 0);
});
test('administrative arrivals for Producción use 16:00 puntual and 17:00 con retraso', async () => {
  const h = harness(); h.entry.teamRole = 'production';
  assert.deepEqual((await h.service.adminRecord('employee-1', '2026-10-26', { status: 'on_time' })).checkin, { date: '2026-10-26', timestamp: '2026-10-26T22:00:00.000Z', kind: 'normal', punctual: true });
  assert.deepEqual((await h.service.adminRecord('employee-1', '2026-10-26', { status: 'late' })).checkin, { date: '2026-10-26', timestamp: '2026-10-26T23:00:00.000Z', kind: 'normal', punctual: false });
});

test('an administrative absence replaces any arrival, persists without a check-in and cannot be overwritten by self-service', async () => {
  for (const previous of ['on_time', 'late', 'sick', null]) {
    const h = harness();
    if (previous) await h.service.adminRecord('employee-1', '2026-10-28', { status: previous });
    const input = h.input();
    const result = await h.service.adminRecord('employee-1', '2026-10-28', { status: 'absent' });
    assert.equal(result.checkin.kind, 'absent'); assert.equal(result.checkin.punctual, false);
    assert.equal(h.state.records.length, 1);
    const welcome = await h.service.welcomeForAccount(h.account.id);
    assert.equal(welcome.checkinAvailable, false); assert.equal(welcome.challenge, null);
    assert.equal(welcome.week.days[2].status, 'absent'); assert.equal(welcome.week.days[2].timestamp, null);
    for (const operation of [() => h.service.record(h.account.id, input), () => h.service.reportSick(h.account.id, {})]) {
      const response = await operation(); assert.equal(response.status, 'already_registered'); assert.equal(response.checkin.kind, 'absent');
    }
    assert.equal(h.state.records.length, 1); assert.equal(h.state.records[0].kind, 'absent');
    assert.equal((await h.service.adminRecord('employee-1', '2026-10-28', { status: 'on_time' })).checkin.kind, 'normal');
  }
});

test('GPS uncertainty must fit inside the geofence and a remote or imprecise position never creates an arrival', async () => {
  const latitudeAt = meters => SITE.latitude + meters / 6371000 * 180 / Math.PI;
  for (const [distance, accuracy, accepted] of [[0, 5, true], [60, 5, true], [60, 20, false], [71, 1, false], [1000, 5, false], [0, 71, false]]) {
    const h = harness();
    const record = h.service.record(h.account.id, { ...h.input(), latitude: latitudeAt(distance), accuracy });
    if (accepted) { assert.equal((await record).status, 'recorded'); assert.equal(h.state.records.length, 1); }
    else { await assert.rejects(record, { name: 'ValidationError' }); assert.equal(h.state.records.length, 0); }
  }
});
