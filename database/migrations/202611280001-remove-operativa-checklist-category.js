'use strict';

/* Retira la categoría «Operativa»: cualquier tarea restante pasa a «Limpieza y operativas». */
exports.up = async (knex) => {
  const tableName = 'checklist_tasks';
  if (!await knex.schema.hasTable(tableName) || !await knex.schema.hasColumn(tableName, 'task_category')) return;

  await knex(tableName).where('task_category', 'Operativa').update({ task_category: 'Limpieza y operativas' });
};

/* No es reversible: no se puede distinguir qué tareas eran «Operativa». */
exports.down = async () => {};
