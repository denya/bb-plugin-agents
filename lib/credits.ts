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

export function authFailure(category: unknown, error: unknown) {
  return (
    (typeof category === "string" &&
      /^(?:auth|authentication|authentication[-_]failed|unauthenticated|invalid[-_]api[-_]key|login[-_]required|token[-_]expired)$/i.test(
        category,
      )) ||
    (typeof error === "string" &&
      /^(?:failed to authenticate:|authentication failed:|your (?:login|session) has expired\b|please (?:log|sign) in again\b)/i.test(
        error.trim(),
      ))
  );
}
