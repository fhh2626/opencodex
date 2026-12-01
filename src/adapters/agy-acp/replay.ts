/** Local budget for prompt text, independent of the ACP JSON frame and encoded image limits. */
export const MAX_ACP_PROMPT_BYTES = 200_000;
export class AcpPromptTooLarge extends Error {
  constructor() { super("The current instructions or required tool exchange exceed the ACP text budget. Shorten the input and try again."); }
}
export interface ReplayBlock {
  text: string;
  required?: boolean;
  group?: number;
  toolResult?: boolean;
  anchor?: boolean;
}

/** Cut a large terminal tool result only, keeping its id and tail (often the exit status).
 * TextDecoder replacement would corrupt a code point split across a budget boundary. */
function toolExcerpt(text: string, budget: number, images?: RegExp): string | undefined {
  const marker = "\n[... tool output omitted ...]\n";
  const placeholders = images ? [...text.matchAll(images)].map(m => m[0]) : [];
  const mediaBytes = placeholders.reduce((n, token) => n + Buffer.byteLength(token), 0);
  const half = Math.floor((budget - Buffer.byteLength(marker) - mediaBytes) / 2);
  if (half < 1) return;
  const buf = Buffer.from(text);
  let left = half, right = buf.length - half;
  while ((buf[left]! & 0xc0) === 0x80) left--;
  while ((buf[right]! & 0xc0) === 0x80) right++;
  const middle: string[] = [];
  let from = 0;
  for (const token of placeholders) {
    const start = buf.indexOf(token, from);
    from = start + Buffer.byteLength(token);
    if (from <= left || start >= right) continue;
    left = Math.min(left, start);
    right = Math.max(right, from);
    middle.push(token);
  }
  if (left < Buffer.byteLength(text.split("\n", 3).slice(0, 2).join("\n"))) return;
  return buf.toString("utf8", 0, left) + marker + middle.join("") + buf.toString("utf8", right);
}

export function renderReplay(blocks: ReplayBlock[], budget: number, images?: RegExp): string {
  if (!blocks.length) blocks = [{ text: "(empty)", required: true }];
  const bytes = blocks.map(b => Buffer.byteLength(b.text));
  if (bytes.reduce((sum, n) => sum + n, 0) + 2 * (blocks.length - 1) <= budget) return blocks.map(b => b.text).join("\n\n");
  const header = (count: number) => `[History shortened: ${count} message blocks omitted.]\n`;
  let remaining = budget - Buffer.byteLength(header(blocks.length)) + 2;
  const kept = new Map<number, string>();
  const groups = new Map<number, number[]>();
  for (const [i, b] of blocks.entries()) {
    const id = b.group ?? -(i + 1);
    const group = groups.get(id) ?? [];
    group.push(i); groups.set(id, group);
  }
  const required = new Set<number>();
  for (const g of groups.values()) if (g.some(i => blocks[i]!.required)) for (const i of g) required.add(i);
  const tail = blocks.length - 1;
  for (const i of required) {
    if (i === tail && blocks[i]!.toolResult) continue;
    kept.set(i, blocks[i]!.text); remaining -= bytes[i]! + 2;
  }
  if (remaining < 0) throw new AcpPromptTooLarge();
  if (required.has(tail) && blocks[tail]!.toolResult) {
    let text = blocks[tail]!.text;
    if (bytes[tail]! + 2 > remaining) {
      // Never separate an image marker from its attachment or corrupt a marker by slicing it.
      const excerpt = toolExcerpt(text, Math.floor((remaining - 2) * 0.8), images) ?? toolExcerpt(text, remaining - 2, images);
      if (!excerpt) throw new AcpPromptTooLarge();
      text = excerpt;
    }
    kept.set(tail, text); remaining -= Buffer.byteLength(text) + 2;
  }
  const candidates = [...groups.values()].reverse().filter(g => !required.has(g[0]!));
  for (const anchor of [true, false]) for (const group of candidates) {
    if (group.some(i => blocks[i]!.anchor) !== anchor) continue;
    const cost = group.reduce((sum, i) => sum + bytes[i]! + 2, 0);
    if (cost > remaining) continue;
    remaining -= cost;
    for (const i of group) kept.set(i, blocks[i]!.text);
  }
  return header(blocks.length - kept.size) + blocks.flatMap((_, i) => kept.has(i) ? [kept.get(i)!] : []).join("\n\n");
}
