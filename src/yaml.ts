const PLAIN = /^[A-Za-z0-9_./~(][^\n]*$/;
const RESERVED = /^(true|false|null|yes|no|on|off|~|[-+]?(\d[\d_]*(\.\d*)?|\.\d+)([eE][-+]?\d+)?|0x[0-9a-fA-F]+)$/i;

function scalar(text: string): string {
  const plain =
    PLAIN.test(text) &&
    text.trim() === text &&
    !RESERVED.test(text) &&
    !text.includes(": ") &&
    !text.includes(" #") &&
    !text.endsWith(":");
  return plain ? text : JSON.stringify(text);
}

function block(text: string, pad: string): string {
  const chomp = text.endsWith("\n") ? "" : "-";
  const body = text.replace(/\n$/, "").split("\n");
  return `|${chomp}\n${body.map((l) => (l === "" ? "" : `${pad}${l}`)).join("\n")}`;
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

function inline(value: unknown, pad: string): string | null {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") return value.includes("\n") ? block(value, pad) : scalar(value);
  if (Array.isArray(value) && value.length === 0) return "[]";
  if (typeof value === "object" && value !== null && entries(value).length === 0) return "{}";
  return null;
}

function entries(value: object): [string, unknown][] {
  return Object.entries(value).filter(([, v]) => !isEmpty(v));
}

function node(value: unknown, pad: string): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const one = inline(item, `${pad}  `);
      if (one !== null) return [`${pad}- ${one}`];
      const [first = "", ...rest] = node(item, `${pad}  `);
      return [`${pad}- ${first.slice(pad.length + 2)}`, ...rest];
    });
  }
  return entries(value as object).flatMap(([key, v]) => {
    const one = inline(v, `${pad}  `);
    if (one !== null) return [`${pad}${scalar(key)}: ${one}`];
    return [`${pad}${scalar(key)}:`, ...node(v, Array.isArray(v) ? pad : `${pad}  `)];
  });
}

export function yaml(value: unknown): string {
  const one = inline(value, "  ");
  if (one !== null) return one;
  if (isEmpty(value)) return "null";
  return node(value, "").join("\n");
}
