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
  ALREADY_COMPLIANT: 'This model already satisfies every invariant. There is nothing to repair.',
  REPAIRED: '',
  INFEASIBLE: 'No combination of the available changes removes every violation.',
  ITERATION_LIMIT: 'The solver reached its round limit before a verified repair was found.',
  INCONCLUSIVE: 'The solver could not establish a repair.',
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
      Repairs the model
    </Pill>
  ) : (
    <Pill tone="violated" icon>
      {m.residualViolations === null ? 'Cannot be applied' : m.residualViolations > 0 ? `Still fails: ${plural(m.residualViolations, 'violation')} left` : 'Strands a project'}
    </Pill>
  );
  return (
    <li className={best ? 'strategy card is-best' : 'strategy card'}>
      <h3>{title}</h3>
      <p className="hint">{note}</p>
      <p className="cost">
        <strong>{m.cost}</strong> blast-radius cost
      </p>
      <meter className={m.repairs ? 'bar bar-ok' : 'bar bar-bad'} min={0} max={Math.max(1, max)} value={m.cost} aria-label={`Cost ${m.cost} of ${max}`} />
      {verdict}
      <dl className="facts">
        <div>
          <dt>Required paths broken</dt>
          <dd>{m.residualViolations === null ? 'not applicable' : m.brokenPaths}</dd>
        </div>
        <div>
          <dt>Violations left</dt>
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
          {CHANNEL[op.channel]}: {op.automatable ? 'Automatable' : 'Manual admin step'}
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
  preserved: { text: 'Preserved', icon: 'check' },
  broken: { text: 'Broken', icon: 'cross' },
  absent: { text: 'Not required', icon: null },
  unavailable: { text: 'Never available', icon: null },
  unknown: { text: 'Not computed', icon: null },
};
const STRATEGY_NAME: Record<Strategy, string> = { naive: 'Naive revocation', greedy: 'Chvátal greedy', optimal: 'Invariant' };

function Matrix({ base, repair }: { base: GovernanceModel; repair: RepairResult }) {
  const [strategy, setStrategy] = useState<Strategy>('optimal');
  const matrix = useMemo(() => pathMatrix(base, repair), [base, repair]);
  const option = (s: Strategy) => {
    const sum = matrix.summary[s];
    return { value: s, label: STRATEGY_NAME[s], detail: sum ? `${sum.broken} broken, ${sum.preserved} preserved` : 'Not available' };
  };
  return (
    <section className="card" aria-labelledby="matrix-title">
      <h2 id="matrix-title">Multi-project required-path preservation</h2>
      <p className="hint">Work that each group must still be able to do in every project on this workflow, after the chosen strategy.</p>
      <Choice legend="Strategy shown in the matrix" name="matrix-strategy" value={strategy} onChange={setStrategy} options={[option('optimal'), option('greedy'), option('naive')]} />
      <div className="table-scroll" tabIndex={0} role="group" aria-label="Path preservation by project, scrollable">
        <table className="matrix">
          <thead>
            <tr>
              <th scope="col">Group</th>
              <th scope="col">Required path</th>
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

  const liveReason = !live ? 'Available after a live scan. Blueprint patches are simulations only.' : !isAdmin ? 'Needs the Administer Jira permission.' : null;
  const workflowOps = preview?.operations.filter((o) => o.channel === 'workflow').length ?? 0;
  const liveControls = (
    <>
      <button type="button" className="button" disabled={liveReason !== null || busy !== null} aria-describedby="live-reason" onClick={() => setConfirming(true)}>
        Apply workflow patch live to Jira and rescan
      </button>
      <p id="live-reason" className="hint">
        {liveReason ?? 'Writes only the workflow changes, after checking that Jira still matches the scan. Other steps stay manual.'}
      </p>
      {confirming && liveReason === null && (
        <div className="confirm" role="group" aria-label="Confirm the live change">
          <p>
            <strong>This changes the live workflow{workflowOps ? ` (${plural(workflowOps, 'change')})` : ''} in {model.projects.map((p) => p.projectKey).join(', ')}.</strong> It takes effect for everyone and is not undone by a reset here.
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
          <h2>{origin.simulated ? 'The simulated repair is loaded' : 'Nothing to repair'}</h2>
          <p>{origin.simulated ? 'Reset to the unpatched baseline to see the solver and its comparison again.' : 'This model has no violations. Load a blueprint with planted defects, or scan a live site, to see a repair.'}</p>
          {origin.simulated && (
            <div className="button-row">
              <button type="button" className="button button-primary" onClick={onReset}>
                Reset to unpatched baseline
              </button>
            </div>
          )}
          {origin.simulated && live && liveControls}
        </section>
      )}

      {!view && violations > 0 && !busy && (
        <section className="card empty">
          <h2>{plural(violations, 'violation')} to repair</h2>
          <p>The solver picks the cheapest set of configuration changes, then re-verifies the result.</p>
          <div className="button-row">
            <button type="button" className="button button-primary" onClick={onRun}>
              Synthesize optimal 0-1 MILP repair
            </button>
          </div>
        </section>
      )}

      {busy === 'repair' && <Working>Solving and re-verifying the repair. This can take up to 10 seconds.</Working>}

      {repair && repair.status !== 'REPAIRED' && (
        <section className="card empty">
          <h2>{repair.status === 'ALREADY_COMPLIANT' ? 'Nothing to repair' : 'No verified repair'}</h2>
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
                  Inspect the certificate
                </button>
              }
            >
              <strong>Re-verified in the digital twin: 0 violations.</strong> {digest && <code className="hash">SHA-256 {shortDigest(digest)}</code>} {outcome.message}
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
                        ? 'The rescan verified the live configuration with no violations.'
                        : 'The rescan found no violations, but the configuration is not certified.'
                      : `The rescan still finds ${plural(outcome.live.verification.violations.length, 'violation')} in the live configuration.`
                    : 'The update was accepted, but the configuration could not be read back.'}
                </li>
                <li>{outcome.live.enforcementUpdated ? 'The validator now enforces the rescanned configuration.' : 'The validator keeps enforcing the previous configuration.'}</li>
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
              Three ways to fix {plural(repair.initialViolations, 'violation')}
            </h2>
            <ul className="strategies">
              {(() => {
                const c = repair.comparison;
                const max = Math.max(c.optimal.cost, c.baselinesSkipped ? 0 : c.naive.cost, c.baselinesSkipped ? 0 : c.greedy.cost);
                const skipped = c.baselinesSkipped ? 'Not computed: the time budget went to the exact solver.' : undefined;
                return (
                  <>
                    <StrategyCard title="Naive scheme revocation" note="Revoke the permissions that each finding uses." m={c.naive} max={max} unavailable={skipped}>
                      {!c.naive.repairs && c.naive.cost > 0 && <p className="strategy-note">Revoking permissions cannot open a deadlock or change a post function.</p>}
                    </StrategyCard>
                    <StrategyCard title="Chvátal cost-ratio greedy" note="Pick the best cost ratio each time, with no guarantee." m={c.greedy} max={max} unavailable={skipped} />
                    <StrategyCard title="Invariant exact 0-1 MILP + CEGAR" note="Cheapest set over every available change, then re-proved." m={c.optimal} max={max} best>
                      <p className="strategy-note">
                        {!c.baselinesSkipped && c.naive.cost > c.optimal.cost && (
                          <>
                            <strong>{c.savingsVsNaivePercent}% lower cost</strong> than naive revocation.{' '}
                          </>
                        )}
                        {!c.baselinesSkipped && c.savingsVsGreedy === 0 && 'Greedy matches it here, without the guarantee. '}
                        {plural(repair.iterations.length, 'CEGAR round')}, {plural(repair.milp.nodesExplored, 'B&B node')} in {repair.milp.runtimeMs.toFixed(1)} ms.
                      </p>
                    </StrategyCard>
                  </>
                );
              })()}
            </ul>
            <details className="card rounds">
              <summary>How the rounds converged</summary>
              <div className="table-scroll" tabIndex={0} role="group" aria-label="Solver rounds, scrollable">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Round</th>
                      <th scope="col" className="num">Cuts</th>
                      <th scope="col" className="num">Cost</th>
                      <th scope="col" className="num">Changes</th>
                      <th scope="col" className="num">B&amp;B nodes</th>
                      <th scope="col" className="num">Violations left</th>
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

          <section className="card actions" aria-label="Apply the repair">
            <button type="button" className="button button-primary" disabled={busy !== null || done} onClick={() => onApply(false)}>
              Simulate patch and re-verify in digital twin
            </button>
            <p className="hint">Changes your working copy only. Jira and the enforced model stay as they are.</p>
            {liveControls}
            {busy === 'simulate' && <Working>Applying to the digital twin and re-verifying.</Working>}
            {busy === 'live' && <Working>Checking Jira, applying the workflow changes and rescanning. This can take up to 25 seconds.</Working>}
          </section>

          <section className="card" aria-labelledby="ops-title">
            <h2 id="ops-title">Selected atomic patch operations</h2>
            <ul className="operations">
              {preview?.operations.map((op) => (
                <Operation key={op.knobId} op={op} cost={repair.selectedKnobs.find((k) => k.id === op.knobId)?.cost ?? 0} />
              ))}
            </ul>
            {preview && workflowOps > 0 && (
              <div className="json-row">
                <Json value={preview.workflowDiff} label="Combined workflow diff" />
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
