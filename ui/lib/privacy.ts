import type { ValidatorMode } from './contract';

/** What deleting a project's enforced model does to transitions that carry the validator. */
export function purgeConsequence(projectKey: string, mode: ValidatorMode, resetMode: boolean): string {
  return mode === 'audit-open' && !resetMode
    ? `${projectKey} stays in audit-open, so transitions carrying the validator will pass unchecked until an administrator scans it again.`
    : `Every transition carrying the validator in ${projectKey} will be blocked until an administrator scans it again.`;
}
