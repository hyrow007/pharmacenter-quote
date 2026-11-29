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
  excludedNote: "Items in the Nope and Closed groups, or classified Nope, are left out of every list above.",
  outcomesNote: "Nothing on the board records Won or Lost yet — the Closed group has never been used — so this app cannot show conversion. From today it records every change of group, classification, owner and follow-up date, so that history exists once outcomes are marked.",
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
  excludedNote: "Los elementos de los grupos Nope y Closed, o clasificados como Nope, no aparecen en ninguna lista de arriba.",
  outcomesNote: "Todavía nada en el tablero registra Ganado o Perdido — el grupo Closed nunca se ha usado — así que esta app no puede mostrar conversión. Desde hoy registra cada cambio de grupo, clasificación, responsable y fecha de seguimiento, para que ese historial exista cuando se marquen los resultados.",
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
