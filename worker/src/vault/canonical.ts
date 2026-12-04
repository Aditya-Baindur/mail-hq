/** Same key order as the Chrome extension's signed-message canonical form. */
export function canonical(value: unknown): string {
  return Array.isArray(value)
    ? `[${value.map((item) => canonical(item)).join(',')}]`
    : value && typeof value === 'object'
      ? `{${Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
          .join(',')}}`
      : (JSON.stringify(value) ?? 'null');
}
