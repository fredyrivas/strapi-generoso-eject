'use strict';
const { baseSalariesWeek, usesBalancedDistribution, usesFixedAttendance } = require('../../team-employee/utils/payment-calculation/base-salaries');
const { attendanceKind } = require('../../team-employee/utils/attendance-kind');
const { readDistributionWeeks } = require('../../team-employee/utils/payment-distribution');
const ATTENDANCE = 'api::team-checkin.team-checkin';
const EMPLOYEE = 'api::team-employee.team-employee';

function fixedAttendanceDays(days, week, records, manualFixedDays = [], auxiliaryIds = new Set()) {
  const people = new Map(week.days.map(({ date }) => [date, new Set()]));
  for (const { date, kind, employee } of records) {
    const present = people.get(date);
    if (!present || employee?.teamRole !== 'employee' || auxiliaryIds.has(employee.documentId) || attendanceKind(kind) !== 'normal') continue;
    present.add(employee.documentId);
  }
  return days.map(day => {
    if (manualFixedDays?.includes(day.dayIndex)) return day;
    const { date } = week.days[day.dayIndex];
    return { ...day, input: { ...day.input, fixedMembers: date <= week.today ? people.get(date).size : null } };
  });
}

async function withFixedAttendance(strapi, snapshot, now, manualFixedDays) {
  if (!usesFixedAttendance(snapshot.weekStart)) return snapshot;
  const week = baseSalariesWeek(snapshot.weekStart, now);
  const records = [];
  if (week.start <= week.today) {
    const limit = 250;
    for (let start = 0; ; start += limit) {
      const rows = await strapi.documents(ATTENDANCE).findMany({
        filters: { date: { $gte: week.start, $lt: week.endExclusive, $lte: week.today }, employee: { teamRole: 'employee' } },
        fields: ['date', 'kind'],
        populate: { employee: { fields: ['documentId'] } },
        sort: ['id:asc'], start, limit,
      });
      const ids = [...new Set(rows.flatMap(row => row.employee ? [row.employee.documentId] : []))];
      const employees = ids.length ? await strapi.documents(EMPLOYEE).findMany({
        filters: { documentId: { $in: ids } },
        fields: ['documentId', 'teamRole'], limit: ids.length,
      }) : [];
      const byId = new Map(employees.map(employee => [employee.documentId, employee]));
      records.push(...rows.map(row => ({ ...row, employee: byId.get(row.employee?.documentId) })));
      if (rows.length < limit) break;
    }
  }
  const assignments = usesBalancedDistribution(snapshot.weekStart) ? await readDistributionWeeks(strapi, snapshot.weekStart) : [];
  const auxiliaryIds = new Set(assignments.filter(row => row.adjustments?.auxiliaryShare === true).map(row => row.weekKey.slice(0, -(snapshot.weekStart.length + 1))));
  return { ...snapshot, days: fixedAttendanceDays(snapshot.days, week, records, manualFixedDays, auxiliaryIds) };
}

module.exports = { fixedAttendanceDays, withFixedAttendance };
