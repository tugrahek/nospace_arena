const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 10000;
/** JSON.parse validates grammar; this bounded lexical walk rejects decoded duplicate keys. */
export function strictJson(bytes: Buffer): unknown {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed: unknown = JSON.parse(text);
  let at = 0; let nodes = 0;
  const whitespace = () => { while (at < text.length && /[ \t\r\n]/u.test(text[at]!)) at++; };
  const string = (): string => {
    const start = at++;
    while (at < text.length) {
      if (text[at] === "\\") { at += 2; continue; }
      if (text[at++] === '\"') return JSON.parse(text.slice(start, at)) as string;
    }
    throw new Error("invalid-json");
  };
  const value = (depth: number): void => {
    if (depth > MAX_JSON_DEPTH || ++nodes > MAX_JSON_NODES) throw new Error("invalid-json");
    whitespace(); const token = text[at];
    if (token === "{") {
      at++; whitespace(); const keys = new Set<string>();
      if (text[at] !== "}") while (true) {
        whitespace(); const key = string();
        if (keys.has(key)) throw new Error("invalid-json"); keys.add(key);
        whitespace(); at++; value(depth + 1); whitespace();
        if (text[at] !== ",") break; at++;
      }
      at++; return;
    }
    if (token === "[") {
      at++; whitespace();
      if (text[at] !== "]") while (true) { value(depth + 1); whitespace(); if (text[at] !== ",") break; at++; }
      at++; return;
    }
    if (token === '\"') { string(); return; }
    if (token === "t" || token === "n") { at += 4; return; }
    if (token === "f") { at += 5; return; }
    const start = at;
    while (at < text.length && /[-+0-9.eE]/u.test(text[at]!)) at++;
    if (at === start || !Number.isFinite(Number(text.slice(start, at)))) throw new Error("invalid-json");
  };
  value(0); whitespace(); if (at !== text.length) throw new Error("invalid-json");
  return parsed;
}
