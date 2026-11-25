import type { GovernanceModel } from '../types/governance';
import { cleanBlueprint } from './clean';
import { fdaBlueprint } from './fda';
import { hipaaBlueprint } from './hipaa';
import { soxBlueprint } from './sox';

export type BlueprintId = 'sox' | 'hipaa' | 'fda' | 'clean';

const builders: Record<BlueprintId, () => GovernanceModel> = { sox: soxBlueprint, hipaa: hipaaBlueprint, fda: fdaBlueprint, clean: cleanBlueprint };

export const BLUEPRINT_IDS = Object.keys(builders) as BlueprintId[];

/** A fresh synthetic example model. All but 'clean' carry realistic, deliberate misconfigurations. */
export function loadBlueprint(id: BlueprintId): GovernanceModel {
  return builders[id]();
}

/** Accepts the id or a framework name such as "SOX 404"; null when unrecognised. */
export function parseBlueprintId(input: string | undefined): BlueprintId | null {
  const text = (input ?? '').trim().toLowerCase();
  return BLUEPRINT_IDS.find((id) => text === id || text.startsWith(`${id} `) || text.startsWith(`${id}_`)) ?? null;
}
