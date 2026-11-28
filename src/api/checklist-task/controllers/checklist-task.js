'use strict';

const { createCoreController } = require('@strapi/strapi').factories;
const { todayInMexico, stateFor } = require('../utils/schedule');

module.exports = createCoreController('api::checklist-task.checklist-task', ({ strapi }) => ({
  async update(ctx) {
    // Reutiliza el permiso update del catálogo, sin crear un acceso adicional.
    if (ctx.request.body?.completion !== undefined) {
      try {
        ctx.body = { data: await strapi.service('api::checklist-task.completion').complete(ctx.params.id, ctx.request.body.completion) };
        return;
      } catch (error) {
        if (![400, 404, 409].includes(error.status)) throw error;
        ctx.status = error.status;
        ctx.body = { error: { message: error.message } };
        return;
      }
    }
    const data = ctx.request.body?.data;
    if (data?.scheduledFor) {
      const task = await strapi.documents('api::checklist-task.checklist-task').findOne({ documentId: ctx.params.id });
      if (task && (data.scheduledFor !== task.scheduledFor || data.frecuency !== undefined && data.frecuency !== task.frecuency || data.weekdays !== undefined && data.weekdays !== task.weekdays)) {
        data.scheduleAnchor = data.scheduledFor;
        data.taskStatus = stateFor(data.scheduledFor, todayInMexico());
      }
    }
    return super.update(ctx);
  },
}));
