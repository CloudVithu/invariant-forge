import { applyMove } from '../../src/engine/guardEval';
import type { Violation } from '../../src/engine/modelChecker';
import type { GovernanceModel } from '../../src/types/governance';

export interface PathStep {
  kind: 'transition' | 'field' | 'page';
  /** Status ids; '' before creation and for page views. */
  fromId: string;
  toId: string;
  transitionId: string | null;
  pageId?: string;
}

/** Where each witness step happens on the drawing. Uses recorded moves, since status names may repeat. */
export function replayPath(violation: Violation, model: GovernanceModel): PathStep[] {
  const { replay } = violation;
  if (!replay) {
    const { pageId } = violation.subject;
    return pageId && violation.witness.length ? [{ kind: 'page', fromId: '', toId: '', transitionId: null, pageId }] : [];
  }
  let state = replay.start;
  return replay.moves.map((move): PathStep => {
    const next = applyMove(model, state, move);
    const step = {
      kind: move.kind === 'transition' ? ('transition' as const) : ('field' as const),
      fromId: state.statusId,
      toId: next.statusId,
      transitionId: move.kind === 'transition' ? move.transitionId : null,
    };
    state = next;
    return step;
  });
}

/** Key of the drawn edge a step travels along. */
export function edgeKeyOf(step: PathStep, model: GovernanceModel): string | null {
  const t = model.transitions.find((x) => x.id === step.transitionId);
  if (!t) return null;
  return t.type === 'directed' ? `${t.id}|${step.fromId}` : `${t.id}|`;
}
