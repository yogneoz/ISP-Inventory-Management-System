/** Shared lookups for the employee reporting-manager hierarchy. */
export interface ReportingMember {
  id: string;
  employeeCode: string;
  name: string;
  reportingManagerId: string | null;
}

export function managerOf<T extends ReportingMember>(
  employee: T | null | undefined,
  byId: Map<string, T>
): T | null {
  if (!employee?.reportingManagerId) return null;
  return byId.get(employee.reportingManagerId) ?? null;
}

export function directReportsOf<T extends ReportingMember>(
  employeeId: string,
  employees: T[]
): T[] {
  return employees
    .filter((employee) => employee.reportingManagerId === employeeId)
    .sort((a, b) => a.name.localeCompare(b.name) || a.employeeCode.localeCompare(b.employeeCode));
}

/** The selected employee followed by each manager up to the top of the chain. */
export function reportingChain<T extends ReportingMember>(
  employeeId: string,
  byId: Map<string, T>
): T[] {
  const chain: T[] = [];
  const seen = new Set<string>();
  let current = byId.get(employeeId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current);
    current = current.reportingManagerId ? byId.get(current.reportingManagerId) : undefined;
  }
  return chain;
}
