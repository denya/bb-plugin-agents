// Some providers finish a successful-looking turn with a billing warning.
export function creditLimit(category: unknown, ...fields: unknown[]): boolean {
  if (
    typeof category === "string" &&
    /^(?:insufficient[-_](?:credits|quota|balance)|credits[-_]exhausted|credit[-_]balance[-_]too[-_]low)$/i.test(
      category,
    )
  )
    return true;
  return fields.some(
    (field) =>
      typeof field === "string" &&
      /^(?:⚠️?\s*)?Your AI credits balance is too low to continue\.$/u.test(field.trim()),
  );
}
