// The directory's one table, public.directory_entries
// (pharmacenter-db 20261205170000_directory.sql).
//
// DIRECTORY_COLS is the column list every read uses. Never `select("*")`:
// payroll_key is left out on purpose -- it is a person's name as payroll
// spells it, and nothing on screen needs it.

export type EntryKind = "person" | "agent" | "shared";

export type DirectoryEntry = {
  id: string;
  kind: EntryKind;
  display_name: string;
  title: string | null;
  department: string | null;
  extension: string | null;
  email: string | null;
  phone: string | null;
  toll_free: string | null;
  manager_id: string | null;
  on_board: boolean;
  sort_order: number;
};

export const DIRECTORY_COLS =
  "id, kind, display_name, title, department, extension, email, phone, toll_free, manager_id, on_board, sort_order";

// Extensions under 100 are department lines (QC 4, Warehouse 5, Clean Room 6,
// Conference 10); 100 and up are personal desks.
export function isSharedExtension(ext: string | null): boolean {
  if (!ext) return false;
  const n = Number(ext);
  return Number.isFinite(n) && n < 100;
}

export function byOrder(a: DirectoryEntry, b: DirectoryEntry): number {
  return a.sort_order - b.sort_order || a.display_name.localeCompare(b.display_name);
}
