/**
 * @ist/sesh-prompt - Variable substitution
 */

/** Get nested value from object using dot notation */
function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  const keys = path.split('.');
  let current: unknown = obj;

  for (const key of keys) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }

  return current;
}

/**
 * Replace placeholders in content with variable values
 * Supports {{variable}} and {{nested.path}} syntax
 */
export function substituteVariables(
  content: string,
  variables: Record<string, unknown>
): string {
  return content.replace(/\{\{([^}]+)\}\}/g, (match, key) => {
    const trimmedKey = key.trim();
    const value = getNestedValue(variables, trimmedKey);
    return value !== undefined ? String(value) : match;
  });
}
