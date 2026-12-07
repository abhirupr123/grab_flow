const EXACT = /^\{\{([A-Za-z0-9_]+)\}\}$/u;
const TOKEN = /\{\{([A-Za-z0-9_]+)\}\}/gu;

export function renderTemplate(template: unknown, vars: Record<string, unknown>): unknown {
  if (typeof template === "string") {
    const exact = EXACT.exec(template);
    if (exact) {
      const key = exact[1];
      if (!key || !(key in vars)) {
        throw new Error(`Unknown template variable {{${key ?? ""}}}`);
      }
      return vars[key];
    }
    return template.replace(TOKEN, (_match, key: string) => {
      if (!(key in vars)) throw new Error(`Unknown template variable {{${key}}}`);
      const value = vars[key];
      if (value === null || value === undefined) return "";
      return String(value);
    });
  }
  if (Array.isArray(template)) {
    return template.map((item) => renderTemplate(item, vars));
  }
  if (template && typeof template === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(template)) {
      out[key] = renderTemplate(value, vars);
    }
    return out;
  }
  return template;
}
