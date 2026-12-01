/** Undefined means absent. Null means the selected key was present but invalid. */
export function explicitAdCode(query: URLSearchParams): string | null | undefined {
  const key = query.has('ad') ? 'ad' : 'from';
  const values = query.getAll(key);
  if (values.length === 0) return undefined;
  const [first] = values;
  return values.length === 1 && /^[Ss][0-9]{2}$/.test(first) ? first.toUpperCase() : null;
}
