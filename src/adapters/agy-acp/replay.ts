/** Leave room for CLI wrapping below the observed ~192,000-byte generation-record prefix. */
export const MAX_ACP_PROMPT_BYTES = 180_000;
export const ACP_TRUNCATION_NOTICE =
  "[truncated] Earlier conversation history was omitted or shortened to fit the replay budget. Continue from the latest turn below.\n";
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

export interface AcpPromptStats {
  ingressBytes: number; promptBytes: number; budgetBytes: number; blocksTotal: number; blocksKept: number;
  blocksDropped: number; blocksClipped: number; latestUserPreserved: boolean;
  latestUserClipped: boolean; images: number;
}

export function renderReplay(blocks: ReplayBlock[], budget: number, images?: RegExp, latestUser = -1,
  onClipped?: (stats: AcpPromptStats) => void): string {
  if (!blocks.length) blocks = [{ text: "(empty)", required: true }];
  const bytes = blocks.map(b => Buffer.byteLength(b.text));
  const ingressBytes = bytes.reduce((sum, n) => sum + n, 0) + 2 * (blocks.length - 1);
  if (ingressBytes <= budget) return blocks.map(b => b.text).join("\n\n");
  const header = (count: number) => `${ACP_TRUNCATION_NOTICE}[History shortened: ${count} message blocks omitted.]\n`;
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
  // Only the final exchange may be excerpted. Reserve the full instructions and
  // short results first, then share the remaining space across larger siblings.
  let exchange = blocks.length;
  while (exchange > 0 && blocks[exchange - 1]!.toolResult) exchange--;
  const results: number[] = [];
  for (const i of required) {
    if (i >= exchange) { results.push(i); continue; }
    kept.set(i, blocks[i]!.text); remaining -= bytes[i]! + 2;
  }
  if (remaining < 0) throw new AcpPromptTooLarge();
  let blocksClipped = 0;
  results.sort((a, b) => bytes[a]! - bytes[b]!);
  for (const [index, i] of results.entries()) {
    let text = blocks[i]!.text;
    const share = Math.floor(remaining / (results.length - index)) - 2;
    if (bytes[i]! > share) {
      // Never separate an image marker from its attachment or corrupt a marker by slicing it.
      const excerpt = toolExcerpt(text, Math.floor(share * 0.8), images) ?? toolExcerpt(text, share, images);
      if (!excerpt) throw new AcpPromptTooLarge();
      text = excerpt;
      blocksClipped++;
    }
    kept.set(i, text); remaining -= Buffer.byteLength(text) + 2;
  }
  const candidates = [...groups.values()].reverse().filter(g => !required.has(g[0]!));
  for (const anchor of [true, false]) for (const group of candidates) {
    if (group.some(i => blocks[i]!.anchor) !== anchor) continue;
    const cost = group.reduce((sum, i) => sum + bytes[i]! + 2, 0);
    if (cost > remaining) continue;
    remaining -= cost;
    for (const i of group) kept.set(i, blocks[i]!.text);
  }
  const result = header(blocks.length - kept.size) + blocks.flatMap((_, i) => kept.has(i) ? [kept.get(i)!] : []).join("\n\n");
  onClipped?.({
    ingressBytes, promptBytes: Buffer.byteLength(result), budgetBytes: budget, blocksTotal: blocks.length,
    blocksKept: kept.size, blocksDropped: blocks.length - kept.size,
    blocksClipped,
    latestUserPreserved: kept.has(latestUser), latestUserClipped: false,
    images: images ? Array.from(result.matchAll(images)).length : 0,
  });
  return result;
}
