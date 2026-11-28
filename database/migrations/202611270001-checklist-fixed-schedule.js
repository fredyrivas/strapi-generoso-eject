'use strict';

const { nextDate, stateFor, todayInMexico } = require('../../src/api/checklist-task/utils/schedule');

exports.up = async knex => {
  const table = 'checklist_tasks';
  if (!await knex.schema.hasTable(table)) return;
  if (!await knex.schema.hasColumn(table, 'schedule_anchor')) await knex.schema.alterTable(table, columns => columns.date('schedule_anchor'));
  const today = todayInMexico();
  const rows = await knex(table).select('*');
  for (const row of rows) {
    const date = value => typeof value === 'string' ? value.slice(0, 10) : value?.toISOString().slice(0, 10);
    const original = date(row.scheduled_for);
    const anchor = date(row.schedule_anchor) || original;
    if (!original || !anchor || !['weekly', 'biweekly', 'monthly'].includes(row.frecuency) || !Number.isInteger(row.weekdays) || row.weekdays < 1 || row.weekdays > 7) throw new Error(`Revisa la programación de la tarea ${row.id} antes de migrar Checklist.`);
    // Una revisada ya contiene su siguiente fecha. Una terminada aún no avanzó.
    const scheduled = row.task_status === 'terminada' ? nextDate(anchor, row.frecuency, row.weekdays, original > today ? original : today) : original;
    const partial = ['servicio terminada', 'producción terminada'].includes(row.task_status);
    await knex(table).where({ id: row.id }).update({ schedule_anchor: anchor, scheduled_for: scheduled, task_status: partial ? row.task_status : stateFor(scheduled, today) });
  }
};

// No se reconstruyen estados antiguos ni se descartan fechas o historial.
exports.down = async () => {};
