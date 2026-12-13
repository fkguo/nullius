export interface TableHeader {
  name: string;
  units?: string;
  colspan: number;
}

interface Qualifier {
  value: string | number;
  units?: string;
  colspan: number;
}

export type Qualifiers = Record<string, Qualifier[]>;

export type QualifierMapping =
  | { status: 'absent' }
  | { status: 'unresolved'; reason: string; source: { table_id: number; format: 'yaml' } }
  | { status: 'mapped'; columns: Array<{
      group: number;
      header: TableHeader;
      qualifiers: Record<string, Qualifier>;
    }> };

type Row = { x: unknown[]; y: Array<{ group?: number }> };

// Do not expand untrusted widths beyond the number of cells in the table.
function expand<T extends { colspan: number }>(cells: T[], width: number): T[] | undefined {
  const result: T[] = [];
  for (const cell of cells) {
    if (!Number.isInteger(cell?.colspan) || cell.colspan < 1 || cell.colspan > width - result.length) return;
    for (let i = 0; i < cell.colspan; i++) result.push(cell);
  }
  return result.length === width ? result : undefined;
}

/** HEPData's qualifier spans count dependent columns only, keyed by y.group. */
export function mapQualifiers(tableId: number, headers: TableHeader[], rows: Row[], qualifiers?: Qualifiers): QualifierMapping {
  const unresolved = (reason: string): QualifierMapping =>
    ({ status: 'unresolved', reason, source: { table_id: tableId, format: 'yaml' } });
  if (qualifiers === undefined) return { status: 'absent' };
  if (!qualifiers || typeof qualifiers !== 'object' || Array.isArray(qualifiers)) return unresolved('Invalid qualifiers');
  if (!Object.keys(qualifiers).length) return { status: 'absent' };

  const nx = rows[0]?.x?.length;
  const ny = rows[0]?.y?.length;
  if (!ny || !Array.isArray(rows) || !Array.isArray(headers)) return unresolved('Missing table dimensions');
  for (const row of rows) {
    if (!Array.isArray(row?.x) || !Array.isArray(row.y) || row.x.length !== nx || row.y.length !== ny) {
      return unresolved('Inconsistent row widths');
    }
    const groups = new Set(row.y.map(cell => cell?.group));
    for (let i = 0; i < ny; i++) {
      if (!groups.has(i)) return unresolved('Missing, duplicated or invalid group numbers');
    }
  }
  const labels = expand(headers, nx + ny);
  if (!labels || (nx && labels[nx - 1] === labels[nx])) return unresolved('Header spans disagree with x and y widths');

  const columns = labels.slice(nx).map((header, group) => ({
    group, header, qualifiers: Object.create(null) as Record<string, Qualifier>,
  }));
  for (const [name, cells] of Object.entries(qualifiers)) {
    const expanded = Array.isArray(cells) && expand(cells, ny);
    if (!expanded || expanded.some((cell, group) =>
      (typeof cell.value === 'string' ? !cell.value.trim() : !Number.isFinite(cell.value)) ||
      ('group' in cell && cell.group !== group))) {
      return unresolved('Missing qualifier value or incompatible span for ' + name);
    }
    for (const column of columns) column.qualifiers[name] = expanded[column.group];
  }
  return { status: 'mapped', columns };
}
