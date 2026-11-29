import { useMemo, useState } from 'react';
import type { StrategyMetrics } from '../../src/engine/cegarRepair';
import type { GovernanceModel } from '../../src/types/governance';
import { pathMatrix, type PathState, type Strategy } from '../lib/blastRadius';
import type { LiveOutcome, PatchOperation, PatchResult, RepairResult, WorkingMeta } from '../lib/contract';
import { plural, shortDigest } from '../lib/format';
import { Banner, Choice, Icon, Json, Pill, Working } from '../shared/components';

export interface RepairView {
  /** The model the repair was computed for, which stays the "before" once it is applied. */
  base: GovernanceModel;
  repair: RepairResult;
  preview: PatchResult | null;
}

export interface ApplyOutcome {
  kind: 'simulated' | 'live' | 'refused';
  message: string | null;
  live: LiveOutcome | null;
  preview: PatchResult | null;
}

const STATUS_TEXT: Record<RepairResult['status'], string> = {
  ALREADY_COMPLIANT: 'No problems were found here. There is nothing to fix.',
  REPAIRED: '',
  INFEASIBLE: 'No combination of the available changes removes every problem.',
  ITERATION_LIMIT: 'The solver reached its round limit before it found a fix that passes the check.',
  INCONCLUSIVE: 'The solver could not work out a fix.',
};

function StrategyCard({ title, note, m, max, best, unavailable, children }: { title: string; note: string; m: StrategyMetrics; max: number; best?: boolean; unavailable?: string; children?: React.ReactNode }) {
  if (unavailable) {
    return (
      <li className="strategy card">
        <h3>{title}</h3>
        <p className="hint">{unavailable}</p>
      </li>
    );
  }
  const verdict = m.repairs ? (
    <Pill tone="proven" icon>
      Removes every problem
    </Pill>
  ) : (
    <Pill tone="violated" icon>
      {m.residualViolations === null ? 'Cannot be applied' : m.residualViolations > 0 ? `Still fails: ${plural(m.residualViolations, 'problem')} left` : 'Leaves a project stuck'}
    </Pill>
  );
  return (
    <li className={best ? 'strategy card is-best' : 'strategy card'}>
      <h3>{title}</h3>
      <p className="hint">{note}</p>
      <p className="cost">
        <strong>{m.cost}</strong> repair cost
      </p>
      <meter className={m.repairs ? 'bar bar-ok' : 'bar bar-bad'} min={0} max={Math.max(1, max)} value={m.cost} aria-label={`Cost ${m.cost} of ${max}`} />
      {verdict}
      <dl className="facts">
        <div>
          <dt>Needed work blocked</dt>
          <dd>{m.residualViolations === null ? 'not applicable' : m.brokenPaths}</dd>
        </div>
        <div>
          <dt>Problems left</dt>
          <dd>{m.residualViolations ?? 'not applicable'}</dd>
        </div>
        <div>
          <dt>Changes</dt>
          <dd>{m.knobIds.length}</dd>
        </div>
      </dl>
      {children}
    </li>
  );
}

const CHANNEL: Record<PatchOperation['channel'], string> = {
  workflow: 'Workflow',
  'permission-scheme': 'Permission scheme',
  'security-scheme': 'Security scheme',
  confluence: 'Confluence',
  group: 'Group',
};

function Operation({ op, cost }: { op: PatchOperation; cost: number }) {
  return (
    <li className="operation">
      <div className="operation-head">
        <p className="operation-label">{op.label}</p>
        <span className="operation-cost">Cost {cost}</span>
      </div>
      <div className="operation-meta">
        <Pill tone={op.automatable ? 'active' : 'withheld'}>
          {CHANNEL[op.channel]}: {op.automatable ? 'The app can apply this' : 'An admin does this by hand'}
        </Pill>
        {op.status === 'applied' && (
          <Pill tone="proven" icon>
            Applied
          </Pill>
        )}
        {op.status === 'failed' && (
          <Pill tone="violated" icon>
            Failed
          </Pill>
        )}
        <code>
          {op.method} {op.path}
        </code>
      </div>
      <p className="hint">{op.note}</p>
      {op.body !== undefined && <Json value={op.body} label={op.channel === 'workflow' ? 'Show the workflow change' : 'Show the request'} />}
    </li>
  );
}

const CELL: Record<PathState, { text: string; icon: 'check' | 'cross' | null }> = {
  preserved: { text: 'Still works', icon: 'check' },
  broken: { text: 'Blocked', icon: 'cross' },
  absent: { text: 'Not needed', icon: null },
  unavailable: { text: 'Never possible', icon: null },
  unknown: { text: 'Not computed', icon: null },
};
const STRATEGY_NAME: Record<Strategy, string> = { naive: 'Remove permissions', greedy: 'Quick pick', optimal: 'Lowest-cost fix' };

function Matrix({ base, repair }: { base: GovernanceModel; repair: RepairResult }) {
  const [strategy, setStrategy] = useState<Strategy>('optimal');
  const matrix = useMemo(() => pathMatrix(base, repair), [base, repair]);
  const option = (s: Strategy) => {
    const sum = matrix.summary[s];
    return { value: s, label: STRATEGY_NAME[s], detail: sum ? `${sum.broken} blocked, ${sum.preserved} still work` : 'Not available' };
  };
  return (
    <section className="card" aria-labelledby="matrix-title">
      <h2 id="matrix-title">Work each group can still do</h2>
      <p className="hint">Needed work in every project on this workflow, after the fix you pick here.</p>
      <Choice legend="Fix shown in the table" name="matrix-strategy" value={strategy} onChange={setStrategy} options={[option('optimal'), option('greedy'), option('naive')]} />
      <div className="table-scroll" tabIndex={0} role="group" aria-label="Work kept in each project, scrollable">
        <table className="matrix">
          <thead>
            <tr>
              <th scope="col">Group</th>
              <th scope="col">Needed work</th>
              <th scope="col" className="num">
                Weight
              </th>
              {matrix.projects.map((p) => (
                <th key={p} scope="col">
                  {p}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matrix.rows.map((r) => (
              <tr key={r.key}>
                <th scope="row">{r.group}</th>
                <td>{r.label}</td>
                <td className="num">{r.weight}</td>
                {r.cells.map((c) => {
                  const cell = CELL[c[strategy]];
                  return (
                    <td key={c.projectKey} className={`path path-${c[strategy]}`}>
                      <span>
                        {cell.icon && <Icon name={cell.icon} size={14} />}
                        {cell.text}
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function RepairTab({
  model,
  violations,
  origin,
  isAdmin,
  view,
  outcome,
  busy,
  error,
  digest,
  onRun,
  onApply,
  onReset,
  onShowCertificate,
}: {
  model: GovernanceModel;
  violations: number;
  origin: WorkingMeta;
  isAdmin: boolean;
  view: RepairView | null;
  outcome: ApplyOutcome | null;
  busy: 'repair' | 'simulate' | 'live' | null;
  error: string | null;
  digest: string | null;
  onRun: () => void;
  onApply: (live: boolean) => void;
  onReset: () => void;
  onShowCertificate: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const live = model.framework === 'CUSTOM_LIVE';
  const repair = view?.repair;
  const preview = outcome?.preview ?? view?.preview ?? null;
  const done = outcome?.kind === 'simulated' || outcome?.kind === 'live';

  const liveReason = !live ? 'Available after a live scan. An example fix can only be tested on a copy.' : !isAdmin ? 'Needs the Administer Jira permission.' : null;
  const workflowOps = preview?.operations.filter((o) => o.channel === 'workflow').length ?? 0;
  const liveControls = (
    <>
      <button type="button" className="button" disabled={liveReason !== null || busy !== null} aria-describedby="live-reason" onClick={() => setConfirming(true)}>
        Apply the workflow changes to Jira and scan again
      </button>
      <p id="live-reason" className="hint">
        {liveReason ?? 'Writes only the workflow changes, after checking that Jira still matches the scan. Other steps stay manual.'}
      </p>
      {confirming && liveReason === null && (
        <div className="confirm" role="group" aria-label="Confirm the live change">
          <p>
            <strong>This changes the live workflow{workflowOps ? ` (${plural(workflowOps, 'change')})` : ''} in {model.projects.map((p) => p.projectKey).join(', ')}.</strong> It takes effect for everyone and cannot be undone from this screen.
          </p>
          <div className="button-row">
            <button
              type="button"
              className="button button-danger"
              onClick={() => {
                setConfirming(false);
                onApply(true);
              }}
            >
              Change the live workflow
            </button>
            <button type="button" className="button" onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </>
  );

  return (
    <div className="stack">
      {error && <Banner tone="violated" actions={<button type="button" className="button" onClick={onRun}>Try again</button>}>{error}</Banner>}

      {!view && !busy && violations === 0 && (
        <section className="card empty">
          <h2>{origin.simulated ? 'The tested fix is loaded' : 'Nothing to fix'}</h2>
          <p>{origin.simulated ? 'Undo the test changes to see the suggested fix and its comparison again.' : 'No problems were found here. To see a fix, load an example with planted mistakes or scan a live site.'}</p>
          {origin.simulated && (
            <div className="button-row">
              <button type="button" className="button button-primary" onClick={onReset}>
                Undo the test changes
              </button>
            </div>
          )}
          {origin.simulated && live && liveControls}
        </section>
      )}

      {!view && violations > 0 && !busy && (
        <section className="card empty">
          <h2>{plural(violations, 'problem')} to fix</h2>
          <p>The app finds the lowest-cost set among the setting changes it offers, then checks the result again.</p>
          <div className="button-row">
            <button type="button" className="button button-primary" onClick={onRun}>
              Find the lowest-cost fix
            </button>
          </div>
        </section>
      )}

      {busy === 'repair' && <Working>Finding a fix and checking it again. This can take up to 10 seconds.</Working>}

      {repair && repair.status !== 'REPAIRED' && (
        <section className="card empty">
          <h2>{repair.status === 'ALREADY_COMPLIANT' ? 'Nothing to fix' : 'No checked fix'}</h2>
          <p>
            {STATUS_TEXT[repair.status]} {repair.reason}
          </p>
          {repair.blocking.length > 0 && (
            <ul className="plain">
              {repair.blocking.map((b) => (
                <li key={b}>
                  <code>{b}</code>
                </li>
              ))}
            </ul>
          )}
          <div className="button-row">
            <button type="button" className="button" onClick={onRun} disabled={busy !== null}>
              Run again
            </button>
          </div>
        </section>
      )}

      {repair?.status === 'REPAIRED' && view && (
        <>
          {outcome?.kind === 'simulated' && (
            <Banner
              tone="proven"
              actions={
                <button type="button" className="button" onClick={onShowCertificate}>
                  Open Certificate and controls
                </button>
              }
            >
              <strong>Checked again on the copy: no problems found.</strong> {digest && <code className="hash">Record code {shortDigest(digest)}</code>} {outcome.message}
            </Banner>
          )}
          {outcome?.kind === 'refused' && <Banner tone="violated">{outcome.message}</Banner>}
          {outcome?.kind === 'live' && outcome.live && (
            <section className="card" aria-labelledby="live-title">
              <h2 id="live-title">What Jira holds now</h2>
              <ul className="plain">
                <li>
                  {outcome.live.verification
                    ? outcome.live.verification.violations.length === 0
                      ? outcome.live.verification.certificate
                        ? 'The new scan found no problems in the live settings.'
                        : 'The new scan found no problems, but the result is not certified.'
                      : `The new scan still finds ${plural(outcome.live.verification.violations.length, 'problem')} in the live settings.`
                    : 'The change was accepted, but the settings could not be read back.'}
                </li>
                <li>{outcome.live.enforcementUpdated ? 'The approval gate now uses the new scan.' : 'The approval gate keeps using the earlier saved check.'}</li>
                {outcome.live.note && <li>{outcome.live.note}</li>}
              </ul>
              {outcome.live.manualSteps.length > 0 && (
                <>
                  <h3>Still to do by hand</h3>
                  <ul className="operations">
                    {outcome.live.manualSteps.map((o) => (
                      <Operation key={o.knobId} op={o} cost={repair.selectedKnobs.find((k) => k.id === o.knobId)?.cost ?? 0} />
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}

          <section aria-labelledby="strategies-title">
            <h2 id="strategies-title" className="section-title">
              Three ways to fix {plural(repair.initialViolations, 'problem')}
            </h2>
            <p className="hint">Repair cost is a score: a weight for each change, plus a weight for any needed work it would block. Lower is better.</p>
            <ul className="strategies">
              {(() => {
                const c = repair.comparison;
                const max = Math.max(c.optimal.cost, c.baselinesSkipped ? 0 : c.naive.cost, c.baselinesSkipped ? 0 : c.greedy.cost);
                const skipped = c.baselinesSkipped ? 'Not computed: the time went to finding the lowest-cost fix.' : undefined;
                return (
                  <>
                    <StrategyCard title="Just remove permissions" note="Remove the permissions that each problem uses." m={c.naive} max={max} unavailable={skipped}>
                      {!c.naive.repairs && c.naive.cost > 0 && <p className="strategy-note">Removing permissions cannot free stuck work or change what a transition does automatically.</p>}
                    </StrategyCard>
                    <StrategyCard title="Quick pick" note="Takes the best-value change each time, with no guarantee of the lowest cost." m={c.greedy} max={max} unavailable={skipped} />
                    <StrategyCard title="Lowest-cost fix" note="The lowest cost among all the changes the app offers, then checked again." m={c.optimal} max={max} best>
                      <p className="strategy-note">
                        {!c.baselinesSkipped && c.naive.cost > c.optimal.cost && (
                          <>
                            <strong>{c.savingsVsNaivePercent}% lower cost</strong> than just removing permissions{c.naive.repairs ? '.' : `, which does not fix everything.`}{' '}
                          </>
                        )}
                        {!c.baselinesSkipped && c.savingsVsGreedy === 0 && 'The quick pick costs the same here, without the guarantee.'}
                      </p>
                    </StrategyCard>
                  </>
                );
              })()}
            </ul>
            <details className="card rounds">
              <summary>Technical details: exact 0-1 MILP with CEGAR, compared with Chvatal greedy</summary>
              <p className="hint">
                {plural(repair.iterations.length, 'CEGAR round')}, {plural(repair.milp.nodesExplored, 'B&B node')} in {repair.milp.runtimeMs.toFixed(1)} ms.
              </p>
              <div className="table-scroll" tabIndex={0} role="group" aria-label="Solver rounds, scrollable">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Round</th>
                      <th scope="col" className="num">Cuts</th>
                      <th scope="col" className="num">Cost</th>
                      <th scope="col" className="num">Changes</th>
                      <th scope="col" className="num">B&amp;B nodes</th>
                      <th scope="col" className="num">Problems left</th>
                    </tr>
                  </thead>
                  <tbody>
                    {repair.iterations.map((i) => (
                      <tr key={i.iteration}>
                        <th scope="row">{i.iteration}</th>
                        <td className="num">{i.cuts}</td>
                        <td className="num">{i.cost}</td>
                        <td className="num">{i.selectedKnobIds.length}</td>
                        <td className="num">{i.nodesExplored}</td>
                        <td className="num">{i.remaining.length}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </section>

          <section className="card actions" aria-label="Apply the fix">
            <button type="button" className="button button-primary" disabled={busy !== null || done} onClick={() => onApply(false)}>
              Test the fix on a copy
            </button>
            <p className="hint">Changes your working copy only. Jira and the saved check stay as they are.</p>
            {liveControls}
            {busy === 'simulate' && <Working>Testing the fix on a copy and checking it again.</Working>}
            {busy === 'live' && <Working>Checking Jira, applying the workflow changes and scanning again. This can take up to 25 seconds.</Working>}
          </section>

          <section className="card" aria-labelledby="ops-title">
            <h2 id="ops-title">Changes in this fix</h2>
            <ul className="operations">
              {preview?.operations.map((op) => (
                <Operation key={op.knobId} op={op} cost={repair.selectedKnobs.find((k) => k.id === op.knobId)?.cost ?? 0} />
              ))}
            </ul>
            {preview && workflowOps > 0 && (
              <div className="json-row">
                <Json value={preview.workflowDiff} label="Workflow changes (JSON)" />
                <Json value={preview.updateRequestBody} label="POST /rest/api/3/workflows/update body" />
              </div>
            )}
          </section>

          <Matrix base={view.base} repair={repair} />
        </>
      )}
    </div>
  );
}
