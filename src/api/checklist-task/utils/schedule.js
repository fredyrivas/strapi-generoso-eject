'use strict';

const dateKey = date => date.toISOString().slice(0, 10);
const parse = value => new Date(`${value}T12:00:00Z`);
const weekdayOf = date => date.getUTCDay() || 7;
const addDays = (value, days) => { const date = parse(value); date.setUTCDate(date.getUTCDate() + days); return dateKey(date); };
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(parse(value).getTime()) && dateKey(parse(value)) === value;
const todayInMexico = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const stateFor = (date, today) => date < today ? 'vencida' : date === today ? 'hoy' : 'proxima';

function nextDate(anchor, frequency, weekday, after) {
  const minimum = parse(addDays(after, 1));
  const reference = parse(anchor);
  reference.setUTCDate(reference.getUTCDate() + (weekday - weekdayOf(reference) + 7) % 7);
  if (frequency === 'monthly') {
    const occurrence = Math.floor((reference.getUTCDate() - 1) / 7) + 1;
    const inMonth = (year, month) => {
      const first = new Date(Date.UTC(year, month, 1, 12));
      const candidate = new Date(first);
      candidate.setUTCDate(1 + (weekday - weekdayOf(first) + 7) % 7 + (occurrence - 1) * 7);
      if (candidate.getUTCMonth() === first.getUTCMonth()) return candidate;
      const last = new Date(Date.UTC(year, month + 1, 0, 12));
      last.setUTCDate(last.getUTCDate() - (weekdayOf(last) - weekday + 7) % 7);
      return last;
    };
    let candidate = inMonth(minimum.getUTCFullYear(), minimum.getUTCMonth());
    if (candidate < minimum) candidate = inMonth(minimum.getUTCFullYear(), minimum.getUTCMonth() + 1);
    return dateKey(candidate);
  }
  const candidate = new Date(minimum);
  candidate.setUTCDate(candidate.getUTCDate() + (weekday - weekdayOf(candidate) + 7) % 7);
  if (frequency === 'biweekly') {
    const weeks = Math.round((candidate.getTime() - reference.getTime()) / 604800000);
    if (weeks % 2 !== 0) candidate.setUTCDate(candidate.getUTCDate() + 7);
  }
  return dateKey(candidate);
}

module.exports = { validDate, todayInMexico, stateFor, nextDate, addDays };
