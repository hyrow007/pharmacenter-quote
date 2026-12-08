// Directory's own strings, EN and ES. `satisfies` on `es` makes a missing key a
// type error -- the parity check, same as Opportunities and KPIs.

import type { Lang } from "@/lib/i18n/dict";

const en = {
  eyebrow: "PharmaCenter · Directory",
  title: "Who's who",
  lede: "Everyone at PharmaCenter — what they do, how to reach them, and who they report to.",
  tabPeople: "People",
  tabChart: "Org chart",
  search: "Search name, title, department, extension…",
  noMatch: "Nobody matches “{q}”.",
  ext: "Ext. {n}",
  sharedLine: "shared line",
  text: "Text",
  tollFree: "Toll-free",
  board: "Board of Directors",
  reportsTo: "Reports to {name}",
  agentsTitle: "AI agents",
  agentsLede: "The company's AI agents. Email or text them like anyone else.",
  sharedTitle: "Shared lines and mailboxes",
  peopleCount: "{n} people",
  noContact: "No desk line or email",
  // Admin
  adminNote: "You can edit the directory because you are an admin. Changes show to everyone immediately.",
  add: "Add someone",
  edit: "Edit",
  save: "Save",
  saving: "Saving…",
  cancel: "Cancel",
  archive: "Mark as left",
  archiveConfirm: "Click again to confirm",
  fName: "Name",
  fTitle: "Title",
  fDept: "Department",
  fExt: "Extension",
  fEmail: "Work email",
  fPhone: "Text line",
  fTollFree: "Toll-free",
  fManager: "Reports to",
  fManagerNone: "— Board (top of the chart) —",
  fBoard: "On the Board of Directors",
  fKind: "Type",
  kindPerson: "Person",
  kindAgent: "AI agent",
  kindShared: "Shared line / mailbox",
  fOrder: "Sort order",
  errNotAdmin: "Only HR and admins can edit the directory.",
  errName: "A name is required.",
  errCycle: "That would make someone report to themselves.",
  errSave: "Could not save: {err}",
};

type DKey = keyof typeof en;

const es = {
  eyebrow: "PharmaCenter · Directorio",
  title: "Quién es quién",
  lede: "Todo el equipo de PharmaCenter — qué hace cada quien, cómo contactarlo y a quién reporta.",
  tabPeople: "Personas",
  tabChart: "Organigrama",
  search: "Buscar nombre, cargo, departamento, extensión…",
  noMatch: "Nadie coincide con “{q}”.",
  ext: "Ext. {n}",
  sharedLine: "línea compartida",
  text: "Texto",
  tollFree: "Línea gratuita",
  board: "Junta Directiva",
  reportsTo: "Reporta a {name}",
  agentsTitle: "Agentes de IA",
  agentsLede: "Los agentes de IA de la empresa. Escríbeles por correo o texto como a cualquier persona.",
  sharedTitle: "Líneas y buzones compartidos",
  peopleCount: "{n} personas",
  noContact: "Sin extensión ni correo",
  adminNote: "Puede editar el directorio porque es administrador. Los cambios se ven para todos de inmediato.",
  add: "Agregar a alguien",
  edit: "Editar",
  save: "Guardar",
  saving: "Guardando…",
  cancel: "Cancelar",
  archive: "Marcar como retirado",
  archiveConfirm: "Haga clic de nuevo para confirmar",
  fName: "Nombre",
  fTitle: "Cargo",
  fDept: "Departamento",
  fExt: "Extensión",
  fEmail: "Correo de trabajo",
  fPhone: "Línea de texto",
  fTollFree: "Línea gratuita",
  fManager: "Reporta a",
  fManagerNone: "— Junta (parte superior del organigrama) —",
  fBoard: "Miembro de la Junta Directiva",
  fKind: "Tipo",
  kindPerson: "Persona",
  kindAgent: "Agente de IA",
  kindShared: "Línea / buzón compartido",
  fOrder: "Orden",
  errNotAdmin: "Solo RR. HH. y los administradores pueden editar el directorio.",
  errName: "El nombre es obligatorio.",
  errCycle: "Eso haría que alguien se reporte a sí mismo.",
  errSave: "No se pudo guardar: {err}",
} satisfies Record<DKey, string>;

export type DT = (key: DKey, vars?: Record<string, string | number>) => string;

export function makeDT(lang: Lang): DT {
  const dict: Record<DKey, string> = lang === "es" ? es : en;
  return (key, vars) => {
    let out = dict[key] ?? en[key] ?? key;
    if (vars) for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
    return out;
  };
}

// Departments are data, but a fixed, short list -- so they are translated for
// display here rather than stored twice. Anything not listed shows as stored.
const DEPT_ES: Record<string, string> = {
  Executive: "Dirección",
  "Human Resources": "Recursos Humanos",
  Administration: "Administración",
  Quality: "Calidad",
  Operations: "Operaciones",
  Purchasing: "Compras",
  Warehouse: "Almacén",
  Sales: "Ventas",
  "AI Agents": "Agentes de IA",
};

export function deptLabel(dept: string | null, lang: Lang): string {
  if (!dept) return "—";
  return lang === "es" ? (DEPT_ES[dept] ?? dept) : dept;
}

// The order departments are listed in: top of the chart first, then the
// plant, then the people who sell and ship what it makes.
export const DEPT_ORDER = [
  "Executive",
  "Human Resources",
  "Administration",
  "Quality",
  "Operations",
  "Purchasing",
  "Warehouse",
  "Sales",
];
