import { currentSelection, findSelector, isGeminiValue, matchValue, normalizeLabel, parseConfigOptions } from "./options";

/** Extract the supported model IDs from an existing ACP selector snapshot. */
export function catalogIds(options: unknown): string[] {
  const state = parseConfigOptions(options);
  const selector = state && findSelector(state, "model");
  if (!selector?.ok || !currentSelection(selector.selector)) return [];
  const choices = selector.selector.values.filter(isGeminiValue);
  const ids = new Set<string>();
  for (const item of choices) {
    if (selector.selector.values.filter(option => option.value === item.value).length !== 1) continue;
    for (const id of [item.value, normalizeLabel(item.name)]) {
      if (!/^(?:gemini|claude)[-.][a-z0-9][a-z0-9.-]{0,126}$/i.test(id)) continue;
      const match = matchValue(choices, [id]);
      if (match.ok && match.value === item) {
        ids.add(id);
        break;
      }
    }
  }
  return [...ids];
}
