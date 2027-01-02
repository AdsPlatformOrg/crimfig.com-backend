import { openAdTypes, type AdCreativeType } from '@crimfig/shared';

type SlotCreativeTypes = { source: 'default' | 'configured' | 'invalid'; types: AdCreativeType[] };

/** What a slot may show: the owner's saved choice, limited to open types. No saved choice means pictures only (PLAN-0230). */
export function resolveSlotCreativeTypes(stored: string | null | undefined): SlotCreativeTypes {
  if (stored == null) return { source: 'default', types: ['image'] };
  try {
    const parsed: unknown = JSON.parse(stored);
    if (Array.isArray(parsed) && parsed.every(type => type === 'text' || type === 'image' || type === 'video')) {
      const open = openAdTypes();
      return { source: 'configured', types: parsed.filter(type => open.includes(type)) };
    }
  } catch {
    // Invalid stored configuration must not expand eligibility.
  }
  return { source: 'invalid', types: [] };
}
