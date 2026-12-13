// Pure builders for UI RPC payloads: BB's RPC layer rejects own properties
// whose value is `undefined` as non-JSON values, so optional fields must be
// omitted rather than set to `undefined`.

export interface SectionSaveRow {
  id?: string;
  name: string;
  collapsed: boolean;
}

export function sectionsSaveInput(next: ReadonlyArray<SectionSaveRow>) {
  return {
    sections: next.map(({ id, name, collapsed }) =>
      id === undefined ? { name, collapsed } : { id, name, collapsed },
    ),
  };
}

export interface BindingSaveRow {
  projectId?: string;
  path?: string;
  note: string;
  write?: boolean;
}

export function setBindingWrite<T extends BindingSaveRow>(
  binding: T,
  write: boolean,
): Omit<T, "write"> & { write?: true } {
  const { write: _write, ...rest } = binding;
  return write ? { ...rest, write: true } : rest;
}
