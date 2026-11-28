'use strict';

/*
 * Carga tareas independientes de Daily Checklist desde el CSV acordado.
 * Es idempotente: crea por nombre y actualiza si la tarea ya existe.
 *
 * Columnas (en este orden): name, taskCategory, frecuency, weekdays,
 * scheduledFor, lastDone, previousShift, currentShift, status.
 * - Programación fija por día de semana: frecuency (weekly, biweekly, monthly)
 *   y weekdays (1 = lunes … 7 = domingo) son obligatorios y deben coincidir
 *   con el día de scheduledFor. scheduledFor también fija scheduleAnchor.
 * - Fechas en formato AAAA-MM-DD o «lunes, 3 de noviembre de 2026».
 * - status es opcional; vacío se calcula con la fecha de Ciudad de México.
 *
 * Uso:
 *   node scripts/import-checklist-tasks.js --dry-run "/ruta/tareas.csv"
 *   railway run node scripts/import-checklist-tasks.js "/ruta/tareas.csv"
 */

const fs = require('node:fs/promises');
const path = require('node:path');

const TASK_UID = 'api::checklist-task.checklist-task';
const REQUIRED_HEADERS = [
  'name', 'taskCategory', 'frecuency', 'weekdays',
  'scheduledFor', 'lastDone', 'previousShift', 'currentShift', 'status',
];
const MONTHS = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6,
  julio: 7, agosto: 8, septiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};
const SHIFTS = new Set(['servicio', 'producción', 'servicio y producción']);
const STATUSES = new Set(['vencida', 'hoy', 'proxima', 'servicio terminada', 'producción terminada']);
const CATEGORIES = new Set(['Limpieza y operativas', 'Listas de compras']);
const FREQUENCIES = new Set(['weekly', 'biweekly', 'monthly']);

function parseCsv(input) {
  const rows = [];
  let row = [];
  let value = '';
  let quoted = false;

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    const next = input[index + 1];
    if (character === '"' && quoted && next === '"') {
      value += '"';
      index += 1;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === ',' && !quoted) {
      row.push(value);
      value = '';
    } else if ((character === '\r' || character === '\n') && !quoted) {
      if (character === '\r' && next === '\n') index += 1;
      row.push(value);
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      value = '';
    } else {
      value += character;
    }
  }
  if (value || row.length) {
    row.push(value);
    rows.push(row);
  }
  return rows;
}

function parseDate(value, label) {
  const iso = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]), value, label);
  const normalized = value.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const match = normalized.match(/(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo),\s*(\d{1,2}) de ([a-z]+) de (\d{4})/);
  if (!match) throw new Error(`${label} no tiene una fecha válida: ${value}`);
  const [, rawDay, monthName, year] = match;
  const month = MONTHS[monthName];
  if (!month) throw new Error(`${label} contiene un mes inválido: ${monthName}`);
  return validDate(Number(year), month, Number(rawDay), value, label);
}

function validDate(year, month, day, value, label) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`${label} contiene una fecha inválida: ${value}`);
  }
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function weekdayOf(date) {
  return new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
}

function mexicoCityToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function dateStatus(date, today) {
  return date < today ? 'vencida' : date === today ? 'hoy' : 'proxima';
}

function normalizedShift(value, label) {
  const shift = value.trim().toLowerCase();
  if (!SHIFTS.has(shift)) throw new Error(`${label} inválido: ${value}`);
  return shift;
}

function requiredInteger(value, label, min, max) {
  const normalized = value.trim();
  const result = Number(normalized);
  if (!Number.isInteger(result) || result < min || result > max) throw new Error(`${label} inválido: ${value}`);
  return result;
}

function optionalEnum(value, label, allowed) {
  const normalized = value.trim();
  if (!normalized) return undefined;
  return requiredEnum(normalized, label, allowed);
}

function requiredEnum(value, label, allowed) {
  const normalized = value.trim();
  if (!allowed.has(normalized)) throw new Error(`${label} inválido: ${value}`);
  return normalized;
}

function readTasks(csv, today = mexicoCityToday()) {
  const [headers, ...rows] = parseCsv(csv.replace(/^\uFEFF/, ''));
  if (JSON.stringify(headers) !== JSON.stringify(REQUIRED_HEADERS)) {
    throw new Error(`El CSV debe tener estas columnas, en este orden: ${REQUIRED_HEADERS.join(', ')}.`);
  }

  const seenNames = new Set();
  return rows.map((row, index) => {
    const line = index + 2;
    if (row.length !== REQUIRED_HEADERS.length) throw new Error(`Línea ${line}: se esperaban ${REQUIRED_HEADERS.length} columnas.`);
    const [name, taskCategory, frecuency, weekdays, scheduledFor, lastDone, previousShift, currentShift, status] = row;
    const normalizedName = name.trim();
    if (!normalizedName) throw new Error(`Línea ${line}: name es requerido.`);
    if (seenNames.has(normalizedName)) throw new Error(`Línea ${line}: name duplicado: ${normalizedName}.`);
    seenNames.add(normalizedName);

    const date = parseDate(scheduledFor, `Línea ${line} scheduledFor`);
    const weekday = requiredInteger(weekdays, `Línea ${line} weekdays`, 1, 7);
    if (weekdayOf(date) !== weekday) throw new Error(`Línea ${line}: scheduledFor ${date} no cae en el día ${weekday} indicado en weekdays.`);
    const data = {
      name: normalizedName,
      taskCategory: requiredEnum(taskCategory, `Línea ${line} taskCategory`, CATEGORIES),
      taskType: 'weekdays',
      frecuency: requiredEnum(frecuency, `Línea ${line} frecuency`, FREQUENCIES),
      weekdays: weekday,
      scheduledFor: date,
      scheduleAnchor: date,
      taskStatus: optionalEnum(status, `Línea ${line} status`, STATUSES) ?? dateStatus(date, today),
      lastDone: lastDone.trim() ? parseDate(lastDone, `Línea ${line} lastDone`) : undefined,
      previousShift: previousShift.trim() ? normalizedShift(previousShift, `Línea ${line} previousShift`) : undefined,
      currentShift: currentShift.trim() ? normalizedShift(currentShift, `Línea ${line} currentShift`) : undefined,
    };
    return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
  });
}

async function main() {
  const [firstArgument, secondArgument] = process.argv.slice(2);
  const dryRun = firstArgument === '--dry-run';
  const csvPath = path.resolve(dryRun ? secondArgument : firstArgument || '');
  if (!csvPath || csvPath === path.resolve('')) throw new Error('Indica la ruta del CSV.');

  const tasks = readTasks(await fs.readFile(csvPath, 'utf8'));
  if (dryRun) {
    console.info(JSON.stringify({ valid: true, tasks: tasks.length, preview: tasks.slice(0, 3) }, null, 2));
    return;
  }

  const { createStrapi } = require('@strapi/strapi');
  const strapi = await createStrapi().load();
  try {
    let created = 0;
    let updated = 0;
    for (const task of tasks) {
      const existing = await strapi.db.query(TASK_UID).findOne({ where: { name: task.name } });
      if (existing) {
        await strapi.documents(TASK_UID).update({ documentId: existing.documentId, data: task });
        updated += 1;
      } else {
        await strapi.documents(TASK_UID).create({ data: task });
        created += 1;
      }
    }
    console.info(`Importación terminada: ${created} creadas, ${updated} actualizadas, ${tasks.length} total.`);
  } finally {
    await strapi.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
