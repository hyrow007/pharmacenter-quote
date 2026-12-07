// Opportunities' own strings, EN and ES. `satisfies` on `es` makes a missing
// key a type error -- the parity check, same as KPIs.

import type { Lang } from "@/lib/i18n/dict";

const en = {
  eyebrow: "PharmaCenter · Opportunities",
  title: "Follow-ups",
  lede: "Read live from the Oportunites board on Monday. Act on the board — every row opens its item there.",
  readNow: "Monday read {when} · {n} items",
  liveFailed: "Monday could not be read just now ({err}). Showing the last saved copy, from {when}.",
  liveFailedNoCopy: "Monday could not be read just now ({err}), and there is no saved copy yet.",
  recordFailed: "The board was read, but history is not being recorded ({err}). Stage changes from today on will be missing until this is fixed.",
  statOverdue: "Overdue",
  statDueWeek: "Due in the next 7 days",
  statUnclassified: "Never classified",
  statNoOwner: "No owner",
  overdueTitle: "Overdue follow-ups",
  overdueNone: "Nothing is overdue.",
  dueTitle: "Due in the next 7 days",
  dueNone: "Nothing is due this week.",
  nOverdue: "{n} overdue",
  nDue: "{n} due",
  nProjects: "{n} projects",
  brief: "Brief ↗",
  bdTitle: "Business Development Projects",
  bdNone: "No open business development projects.",
  bdNoGroup: "Add a group named \u201cBusiness Development Projects\u201d to the Oportunites board and its items appear here.",
  noFollowUp: "No follow-up date",
  noOwner: "No owner",
  colOpportunity: "Opportunity",
  colClass: "Class",
  colDue: "Due",
  colLastTouch: "Last touch",
  daysLate: "{n}d late",
  today: "today",
  inDays: "in {n}d",
  openInMonday: "Open in Monday",
  latestUpdate: "Latest update — {who}, {when}",
  noUpdates: "No updates on this item.",
  updatesCount: "{n} updates on the board",
  quoteNotFound: "{q} is in the item name but no such quote exists",
  triageTitle: "Triage",
  unclassifiedTitle: "Never classified ({n})",
  noOwnerTitle: "No owner ({n})",
  triageNone: "None.",
  excludedNote: "Items in the Nope and Closed groups, classified Nope, or with an Outcome set are left out of every list above.",
  outcomesNote: "The board now has an Outcome column. This app records every change of group, classification, owner, follow-up date and outcome from its first read on, so conversion and time-to-close can be measured once enough opportunities have ended.",
};

type OKey = keyof typeof en;

const es = {
  eyebrow: "PharmaCenter · Oportunidades",
  title: "Seguimientos",
  lede: "Leído en vivo del tablero Oportunites en Monday. Las acciones se hacen en el tablero — cada fila abre su elemento allí.",
  readNow: "Monday leído {when} · {n} elementos",
  liveFailed: "No se pudo leer Monday en este momento ({err}). Se muestra la última copia guardada, de {when}.",
  liveFailedNoCopy: "No se pudo leer Monday en este momento ({err}) y todavía no hay una copia guardada.",
  recordFailed: "Se leyó el tablero, pero el historial no se está registrando ({err}). Los cambios de etapa desde hoy faltarán hasta que se corrija.",
  statOverdue: "Vencidos",
  statDueWeek: "Vencen en los próximos 7 días",
  statUnclassified: "Sin clasificar",
  statNoOwner: "Sin responsable",
  overdueTitle: "Seguimientos vencidos",
  overdueNone: "No hay nada vencido.",
  dueTitle: "Vencen en los próximos 7 días",
  dueNone: "No vence nada esta semana.",
  nOverdue: "{n} vencidos",
  nDue: "{n} por vencer",
  nProjects: "{n} proyectos",
  brief: "Resumen ↗",
  bdTitle: "Proyectos de Desarrollo de Negocios",
  bdNone: "No hay proyectos de desarrollo de negocios abiertos.",
  bdNoGroup: "Agregue un grupo llamado \u201cBusiness Development Projects\u201d al tablero Oportunites y sus elementos aparecerán aquí.",
  noFollowUp: "Sin fecha de seguimiento",
  noOwner: "Sin responsable",
  colOpportunity: "Oportunidad",
  colClass: "Clase",
  colDue: "Vence",
  colLastTouch: "Último contacto",
  daysLate: "{n} d de retraso",
  today: "hoy",
  inDays: "en {n} d",
  openInMonday: "Abrir en Monday",
  latestUpdate: "Última actualización — {who}, {when}",
  noUpdates: "Este elemento no tiene actualizaciones.",
  updatesCount: "{n} actualizaciones en el tablero",
  quoteNotFound: "{q} aparece en el nombre pero esa cotización no existe",
  triageTitle: "Por clasificar",
  unclassifiedTitle: "Sin clasificar ({n})",
  noOwnerTitle: "Sin responsable ({n})",
  triageNone: "Ninguno.",
  excludedNote: "Los elementos de los grupos Nope y Closed, clasificados como Nope o con un Resultado registrado no aparecen en ninguna lista de arriba.",
  outcomesNote: "El tablero ahora tiene una columna de Resultado. Esta app registra cada cambio de grupo, clasificación, responsable, fecha de seguimiento y resultado desde su primera lectura, para medir conversión y tiempo de cierre cuando suficientes oportunidades hayan terminado.",
} satisfies Record<OKey, string>;

export type OT = (key: OKey, vars?: Record<string, string | number>) => string;

export function makeOT(lang: Lang): OT {
  const dict: Record<OKey, string> = lang === "es" ? es : en;
  return (key, vars) => {
    let out = dict[key] ?? en[key] ?? key;
    if (vars) for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
    return out;
  };
}
