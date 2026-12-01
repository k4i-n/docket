import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Phone = { hash: string; name: string; paired_at: string };

export function phonesPath(dbFile: string): string {
  return join(dirname(dbFile), "phones.json");
}

export function loadPhones(path: string): Phone[] {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Phone[]) : [];
}

export function savePhones(path: string, phones: Phone[]): void {
  writeFileSync(path, `${JSON.stringify(phones, null, 2)}\n`, { mode: 0o600 });
}

function digest(key: string): Buffer {
  return createHash("sha256").update(key).digest();
}

export function newPhone(name: string, at: string): { key: string; phone: Phone } {
  const key = randomBytes(32).toString("hex");
  return { key, phone: { hash: digest(key).toString("hex"), name, paired_at: at } };
}

export function isPaired(phones: Phone[], key: string): boolean {
  if (key === "") return false;
  const given = digest(key);
  return phones.some((p) => {
    const known = Buffer.from(p.hash, "hex");
    return known.length === given.length && timingSafeEqual(known, given);
  });
}

const DEVICES: [RegExp, string][] = [
  [/iPhone/, "iPhone"],
  [/iPad/, "iPad"],
  [/Android/, "Android"],
  [/Macintosh/, "Mac"],
  [/Windows/, "Windows"],
];
const BROWSERS: [RegExp, string][] = [
  [/EdgA?\/|EdgiOS/, "Edge"],
  [/Firefox|FxiOS/, "Firefox"],
  [/CriOS|Chrome\//, "Chrome"],
  [/Safari\//, "Safari"],
];

function first(table: [RegExp, string][], text: string): string | undefined {
  return table.find(([pattern]) => pattern.test(text))?.[1];
}

export function phoneName(userAgent: string): string {
  const device = first(DEVICES, userAgent) ?? "Browser";
  const browser = first(BROWSERS, userAgent);
  return browser === undefined ? device : `${device} · ${browser}`;
}
