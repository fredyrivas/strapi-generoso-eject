'use strict';

const { baseSalariesWeek, calculateBaseSalariesRows, distributionCents } = require('./payment-calculation/base-salaries');
const { attendanceKind } = require('./attendance-kind');
const { paymentAccount } = require('./payment-account');
const E = 'api::team-employee.team-employee', A = 'api::team-checkin.team-checkin', P = 'api::team-payment-week.team-payment-week';

// Round the assigned pool once. Remaining cents go to the largest fractional
// shares, so individually rounded payments add up to the assigned pool.
function distributeCents(shares, concept) {
  const rows = [...shares].flatMap(([id, share]) => {
    const amount = share[concept];
    if (amount === null) return [];
    const exact = Number((amount * 100).toFixed(7));
    return [{ id, amount, exact, cents: Math.floor(exact) }];
  });
  const target = distributionCents(rows.reduce((total, row) => total + row.amount, 0));
  const remainder = target - rows.reduce((total, row) => total + row.cents, 0);
  rows.sort((a, b) => (b.exact - b.cents) - (a.exact - a.cents) || a.id.localeCompare(b.id));
  rows.forEach((row, index) => { shares.get(row.id)[concept] = (row.cents + Number(index < remainder)) / 100; });
}

function paymentDistribution(weekStart, baseDays, employees, weeks, records) {
  const range = baseSalariesWeek(weekStart);
  const base = calculateBaseSalariesRows(baseDays, weekStart);
  const byId = new Map(weeks.map(week => [week.weekKey, week]));
  const working = new Map(employees.map(employee => {
    const week = byId.get(employee.documentId + ':' + weekStart);
    const config = paymentAccount(week?.configuration ? { revision: 0, ...week.configuration } : employee.paymentAccount);
    const group = week?.adjustments?.auxiliaryShare === true ? 'auxiliary' : employee.teamRole === 'production' ? null : config.payGroup;
    const eligibleGroup = config.monthlySalary !== null && config.restDay !== null ? group : null;
    return [employee.documentId, { restDay: config.restDay, group: eligibleGroup }];
  }));
  const shares = new Map(employees.map(({ documentId }) => [documentId, { tips: 0, shiftBonus: 0 }]));

  for (const day of base.days) {
    const { date } = range.days[day.dayIndex];
    const attendees = new Set(records.filter(row => row.date === date && attendanceKind(row.kind) === 'normal').map(row => row.employee?.documentId));
    for (const group of ['fixed', 'auxiliary']) {
      const declared = group === 'fixed' ? day.input.fixedMembers : day.input.auxiliaryMembers;
      // A group declared as zero has no share for the day.
      if (declared === 0) continue;
      const recipients = [...attendees].filter(id => working.get(id)?.group === group && working.get(id).restDay !== day.dayIndex);
      const valid = declared !== null && recipients.length <= declared;
      const amounts = { tips: day.values.individualTips, shiftBonus: group === 'fixed' ? day.values.fixedBonus : day.values.auxiliaryBonus };
      for (const id of recipients) {
        const share = shares.get(id);
        for (const concept of ['tips', 'shiftBonus']) {
          share[concept] = valid && share[concept] !== null && amounts[concept] !== null ? share[concept] + amounts[concept] : null;
        }
      }
    }
  }
  for (const concept of ['tips', 'shiftBonus']) distributeCents(shares, concept);
  return shares;
}

async function allDocuments(strapi, uid, query) {
  const rows = [], limit = 250;
  for (let start = 0; ; start += limit) {
    const batch = await strapi.documents(uid).findMany({ ...query, sort: ['id:asc'], start, limit });
    rows.push(...batch);
    if (batch.length < limit) return rows;
  }
}

async function readPaymentDistribution(strapi, weekStart, baseDays) {
  const { start, endExclusive } = baseSalariesWeek(weekStart);
  const employees = await allDocuments(strapi, E, {
    filters: { status: { $in: ['active', 'invited'] }, teamRole: { $ne: 'operative' } },
    fields: ['documentId', 'teamRole', 'paymentAccount'],
  });
  const weeks = await readDistributionWeeks(strapi, weekStart);
  const attendance = await allDocuments(strapi, A, {
    filters: { date: { $gte: start, $lt: endExclusive } },
    fields: ['date', 'kind'], populate: { employee: { fields: ['documentId'] } },
  });
  return paymentDistribution(weekStart, baseDays, employees, weeks, attendance);
}

function readDistributionWeeks(strapi, weekStart) {
  return allDocuments(strapi, P, { filters: { weekStart }, fields: ['weekKey', 'configuration', 'adjustments'] });
}

module.exports = { paymentDistribution, readPaymentDistribution, readDistributionWeeks };
