'use strict';

const { validDate, todayInMexico, nextDate, addDays } = require('../utils/schedule');
const UID = 'api::checklist-task.checklist-task';
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

module.exports = ({ strapi }) => ({
  async complete(documentId, input) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(documentId ?? '') || !input ||
        !['complete', 'complete-service', 'complete-production'].includes(input.action) || !validDate(input.scheduledFor)) {
      fail(400, 'Datos de terminación inválidos. Recarga el checklist.');
    }
    return strapi.db.transaction(async ({ trx }) => {
      const table = strapi.db.metadata.get(UID).tableName;
      const task = await strapi.db.connection(table).transacting(trx).where({ document_id: documentId }).forUpdate().first();
      if (!task) fail(404, 'No se encontró la tarea.');
      const scheduledFor = typeof task.scheduled_for === 'string' ? task.scheduled_for.slice(0, 10) : task.scheduled_for?.toISOString().slice(0, 10);
      const anchor = task.schedule_anchor ? (typeof task.schedule_anchor === 'string' ? task.schedule_anchor.slice(0, 10) : task.schedule_anchor.toISOString().slice(0, 10)) : scheduledFor;
      if (scheduledFor !== input.scheduledFor) fail(409, 'La tarea ya cambió de fecha. Recarga el checklist.');
      if (!validDate(anchor) || !['weekly', 'biweekly', 'monthly'].includes(task.frecuency) || !Number.isInteger(task.weekdays) || task.weekdays < 1 || task.weekdays > 7) fail(409, 'Revisa la programación de esta tarea.');
      const today = todayInMexico();
      if (scheduledFor > addDays(today, 2)) fail(409, 'Solo puedes adelantar una tarea hasta dos días.');
      const shopping = task.task_category === 'Listas de compras';
      if (shopping === (input.action === 'complete')) fail(400, shopping ? 'Confirma Servicio y Producción por separado.' : 'Esta tarea requiere una sola confirmación.');
      let data;
      if (shopping) {
        const status = input.action === 'complete-service' ? 'servicio terminada' : 'producción terminada';
        if (task.task_status === status) fail(409, 'Este turno ya fue marcado como terminado.');
        const other = status === 'servicio terminada' ? 'producción terminada' : 'servicio terminada';
        if (task.task_status !== other) data = { task_status: status };
      }
      if (!data) data = {
        scheduled_for: nextDate(anchor, task.frecuency, task.weekdays, scheduledFor > today ? scheduledFor : today),
        schedule_anchor: anchor, task_status: 'proxima', last_done: today,
      };
      await strapi.db.connection(table).transacting(trx).where({ id: task.id }).update({ ...data, updated_at: new Date() });
      return { status: data.task_status, scheduledFor: data.scheduled_for ?? scheduledFor, scheduleAnchor: anchor, lastDone: data.last_done ?? task.last_done ?? null };
    });
  },
});
