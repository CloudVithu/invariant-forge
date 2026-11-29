import { useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';
import type { VerificationResult, Violation } from '../../src/engine/modelChecker';
import type { GovernanceModel } from '../../src/types/governance';
import { gatePatterns, whyMissed, type ExitGates } from '../lib/explain';
import { plural } from '../lib/format';
import { allClear, progressUnproven, testedCount } from '../lib/verdict';
import { followsOneActor, parseStateSummary, registerTimeline, type RegisterKey } from '../lib/stateSummary';
import { Banner, Icon, Pill } from '../shared/components';
import { Canvas, Legend } from './Canvas';

export const STEP_INTERVAL_MS = 1300;

const REGISTER_LABEL: Record<RegisterKey, string> = {
  status: 'Status',
  assignee: 'Assignee',
  approver: 'Approver field',
  resolution: 'Resolution',
  confidential: 'Confidential',
  submitted: 'Submitted',
  approved: 'Approved',
};

/** Where the register names people, these cells say who. */
const BY_LABEL: Partial<Record<RegisterKey, string>> = { submitted: 'Submitted by', approved: 'Approved by' };

function LockTable({ gates }: { gates: ExitGates }) {
  const mark = (open: boolean) => (
    <td className={open ? 'gate-open' : 'gate-closed'}>
      <Icon name={open ? 'check' : 'cross'} size={14} />
      {open ? 'Opens' : 'Blocked'}
    </td>
  );
  return (
    <div className="table-scroll" tabIndex={0} role="group" aria-label="Who can open each lock, scrollable">
      <table className="locks">
        <caption>
          Who can open each lock on leaving {gates.statusName} through {gates.exits.map((e) => e.name).join(' or ')}
        </caption>
        <thead>
          <tr>
            <th scope="col">Users</th>
            <th scope="col">Status override{gates.override ? `: ${gates.override.join(', ')}` : ' (none)'}</th>
            <th scope="col">Transition guard</th>
            <th scope="col">Permission scheme</th>
            <th scope="col">Can exit</th>
          </tr>
        </thead>
        <tbody>
          {gatePatterns(gates).map((p) => (
            <tr key={p.names.join()}>
              <th scope="row">
                {p.names.slice(0, 2).join(', ')}
                {p.names.length > 2 && ` and ${p.names.length - 2} more`}
              </th>
              {mark(p.override)}
              {mark(p.guard)}
              {mark(p.permission)}
              <td className={p.all ? 'gate-open' : 'gate-closed'}>{p.all ? 'Yes' : 'No'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Player({ violation, model, step, setStep, playing, setPlaying }: { violation: Violation; model: GovernanceModel; step: number; setStep: (n: number) => void; playing: boolean; setPlaying: (on: boolean) => void }) {
  const registers = useMemo(() => registerTimeline(violation, model), [violation, model]);
  const steps = violation.witness;
  const current = steps[step];
  const oneActor = followsOneActor(violation);
  const candidate = oneActor ? model.users.find((u) => u.accountId === violation.replay?.candidate)?.displayName : undefined;
  const why = useMemo(() => whyMissed(violation, model), [violation, model]);
  const summary = current ? parseStateSummary(current.stateSummary) : null;
  const last = steps.length - 1;

  const go = (n: number) => {
    setPlaying(false);
    setStep(Math.min(last, Math.max(0, n)));
  };
  const onKey = (e: KeyboardEvent) => {
    const target = { ArrowRight: step + 1, ArrowLeft: step - 1, Home: 0, End: last }[e.key];
    if (target === undefined) return;
    e.preventDefault();
    go(target);
  };
  const toggle = () => {
    if (!playing && step === last) setStep(0);
    setPlaying(!playing);
  };

  return (
    <>
      <div className="transport" role="group" aria-label="Trace playback. Arrow keys move between steps." onKeyDown={onKey}>
        <button type="button" className="button button-primary" onClick={toggle} disabled={steps.length < 2}>
          <Icon name={playing ? 'pause' : 'play'} />
          {playing ? 'Pause' : 'Play'}
        </button>
        <button type="button" className="button" onClick={() => go(step - 1)} disabled={step === 0}>
          <Icon name="prev" />
          Prev step
        </button>
        <button type="button" className="button" onClick={() => go(step + 1)} disabled={step >= last}>
          <Icon name="next" />
          Next step
        </button>
        <ol className="timeline">
          {steps.map((s, i) => (
            <li key={s.stepIndex} className={i < step ? 'is-past' : i === step ? 'is-now' : ''}>
              <button type="button" onClick={() => go(i)} aria-current={i === step ? 'step' : undefined} aria-label={`Step ${s.stepIndex}: ${s.actorDisplay}, ${s.actionLabel}`} title={`${s.actorDisplay}: ${s.actionLabel}`}>
                {s.stepIndex}
              </button>
            </li>
          ))}
        </ol>
      </div>

      {current ? (
        <div className="step-detail">
          <section className="step-card" aria-live="polite" aria-atomic="true">
            <p className="step-count">
              Step {current.stepIndex} of {steps.length}
            </p>
            <h3>
              {current.actorDisplay}
              {current.archetypeId && <span className="chip">{current.archetypeId}</span>}
            </h3>
            <p className="step-action">{current.actionLabel}</p>
            {current.fromStatus !== '' && (
              <p className="step-move">{current.fromStatus === current.toStatus ? `Stays in ${current.toStatus}` : `From ${current.fromStatus} to ${current.toStatus}`}</p>
            )}
            <p className="step-clause">
              <span>Allowed by</span> {current.enablingClause}
            </p>
          </section>
          <section className="register" aria-label="Symbolic state after this step">
            <h3>State after this step</h3>
            {registers[step] ? (
              <>
                <dl>
                  {registers[step].map((c) => (
                    <div key={c.key} className={c.changed ? 'cell is-changed' : 'cell'}>
                      <dt>{oneActor ? REGISTER_LABEL[c.key] : (BY_LABEL[c.key] ?? REGISTER_LABEL[c.key])}</dt>
                      <dd>
                        {c.value === 'true' ? 'yes' : c.value === 'false' ? 'no' : c.value}
                        {c.changed && <span className="changed">changed</span>}
                      </dd>
                    </div>
                  ))}
                </dl>
                {candidate && <p className="hint">{'"self", submitted and approved follow '}{candidate}.</p>}
              </>
            ) : summary?.kind === 'page' ? (
              <dl>
                <div className="cell">
                  <dt>Viewer groups</dt>
                  <dd>{summary.allowedGroups.join(', ') || 'none'}</dd>
                </div>
                <div className={summary.anonymousAccess ? 'cell is-changed' : 'cell'}>
                  <dt>Anonymous access</dt>
                  <dd>{summary.anonymousAccess ? 'on' : 'off'}</dd>
                </div>
              </dl>
            ) : (
              <p className="mono">{current.stateSummary}</p>
            )}
          </section>
        </div>
      ) : (
        <p className="hint">{violation.description} This finding holds before any step is taken, so there is no trace to play.</p>
      )}

      <section className="why">
        <p className="why-title">Why syntactic linters and static permission matrices missed this</p>
        <h3>{why.headline}</h3>
        <p>{why.body}</p>
        {why.gates && why.gates.empty && <LockTable gates={why.gates} />}
      </section>
    </>
  );
}

export function Animator({ model, verification, onShowCertificate, onLoadBlueprint }: { model: GovernanceModel; verification: VerificationResult; onShowCertificate: () => void; onLoadBlueprint: (id: string) => void }) {
  const { violations } = verification;
  const [key, setKey] = useState<string | null>(null);
  const selected = violations.find((v) => v.key === key) ?? violations[0] ?? null;
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const shown = Math.min(step, Math.max(0, (selected?.witness.length ?? 1) - 1));
  const heading = useId();

  useEffect(() => {
    setStep(0);
    setPlaying(false);
    setKey(null);
  }, [model]);

  useEffect(() => {
    if (!playing || !selected) return;
    if (shown >= selected.witness.length - 1) {
      setPlaying(false);
      return;
    }
    const timer = setTimeout(() => setStep(shown + 1), STEP_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [playing, shown, selected]);

  const choose = (v: Violation) => {
    setKey(v.key);
    setStep(0);
    setPlaying(false);
  };

  return (
    <div className="split">
      <aside className="findings card" aria-labelledby={heading}>
        <h2 id={heading}>{violations.length ? plural(violations.length, 'counterexample') : 'Counterexamples'}</h2>
        {violations.length > 0 ? (
          <ul>
            {violations.map((v) => (
              <li key={v.key}>
                <button type="button" className={v === selected ? 'finding is-chosen' : 'finding'} aria-pressed={v === selected} onClick={() => choose(v)}>
                  <span className="finding-top">
                    <span className="invariant">{v.invariant}</span>
                    <span className="finding-steps">{plural(v.witness.length, 'step')}</span>
                  </span>
                  <span className="finding-title">{v.title}</span>
                  {v.subject.archetypeId && (
                    <span className="finding-who">
                      {model.users.find((u) => u.accountId === v.replay?.candidate)?.displayName} <span className="chip">{v.subject.archetypeId}</span>
                    </span>
                  )}
                  <span className="finding-meta">
                    {v.projectKeys.map((p) => (
                      <span key={p} className="chip">
                        {p}
                      </span>
                    ))}
                    {v.conditional && <Pill tone="withheld">Conditional</Pill>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : verification.certificate && !progressUnproven(verification) ? (
          <div className={testedCount(verification) < verification.certificate.checkedInvariants.length ? 'all-proven all-partial' : 'all-proven'}>
            <Icon name={testedCount(verification) < verification.certificate.checkedInvariants.length ? 'alert' : 'shield'} size={28} />
            <p className="all-proven-title">{allClear(verification).title}</p>
            <p>{allClear(verification).detail}</p>
            <button type="button" className="button button-primary" onClick={onShowCertificate}>
              Inspect the certificate
            </button>
            <p className="hint">To see a counterexample, load a blueprint with planted defects.</p>
            <div className="button-row">
              {(['sox', 'hipaa', 'fda'] as const).map((id) => (
                <button key={id} type="button" className="button" onClick={() => onLoadBlueprint(id)}>
                  Load {id.toUpperCase()}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <Banner tone="withheld">
            {verification.certificate
              ? 'No violation was found, but it is not proven that work can always move on. See the diagnostics on the certificate tab.'
              : 'No violation was found, but this model is not certified. See the diagnostics on the certificate tab.'}
          </Banner>
        )}
      </aside>
      <div className="stage">
        <section className="card canvas-card" aria-label="Workflow state machine">
          <h2>{selected ? selected.title : model.title}</h2>
          {selected && <p className="canvas-sub">{selected.description}</p>}
          <Legend />
          <Canvas model={model} violations={violations} reachableStatusIds={verification.reachableStatusIds} selected={selected} step={shown} />
          {selected && <Player violation={selected} model={model} step={shown} setStep={setStep} playing={playing} setPlaying={setPlaying} />}
        </section>
      </div>
    </div>
  );
}
