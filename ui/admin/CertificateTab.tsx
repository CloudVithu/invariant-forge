import { useState } from 'react';
import type { VerificationResult } from '../../src/engine/modelChecker';
import type { GovernanceModel } from '../../src/types/governance';
import { call, errorText } from '../lib/api';
import { certificateDocument, certificateScope, EGRESS_STATEMENT, evidenceFor, evidenceNotShown, INVARIANTS, MAPPING_NOTE } from '../lib/certificate';
import type { DeletedData, ProjectEnforcement, PurgeResult, ScanReport, SeedResult, ValidatorMode, WorkingMeta } from '../lib/contract';
import { purgeConsequence } from '../lib/privacy';
import { checkResult, masterVerdict, soundnessLabel, warningLabel } from '../lib/verdict';
import { Banner, Choice, CopyButton, Icon, Json, Pill, Working } from '../shared/components';

const SCOPE = {
  blueprint: 'This record is for the built-in example, not a live site.',
  'live-scan': 'This record is for the settings read by your last live scan.',
  'simulated-repair': 'This record is for a fix tested on a copy. Jira does not have these settings.',
};

function Certificate({ model, verification, origin }: { model: GovernanceModel; verification: VerificationResult; origin: WorkingMeta }) {
  const verdict = masterVerdict(model, verification);
  const { certificate } = verification;
  const document = certificateDocument(model, verification, origin, new Date().toISOString());
  const evidence = evidenceFor(model, verification);
  const notShown = evidenceNotShown(model, verification);
  return (
    <section className={`card certificate certificate-${verdict.tone}`} aria-labelledby="certificate-title">
      <div className="certificate-head">
        <div>
          <h2 id="certificate-title">Record of this check</h2>
          <p>{model.title}</p>
        </div>
        {document && <CopyButton text={JSON.stringify(document, null, 2)} label="Copy the record (JSON)" className="button button-primary" />}
      </div>
      {certificate ? (
        <>
          <p className="digest" title="SHA-256 over the canonical model, the checked invariants, the class count and the explored state count">
            <span>Record code (SHA-256)</span>
            <code>{certificate.digest}</code>
          </p>
          <p className="certificate-line">
            <Pill tone={certificate.soundness === 'exact' ? 'proven' : 'withheld'} icon>
              {soundnessLabel(certificate.soundness)}
            </Pill>
            {certificate.soundness === 'exact'
              ? `Every rule and setting that was read could be decided.${model.framework === 'CUSTOM_LIVE' ? ' What was guessed while reading the site is listed below.' : ''}`
              : 'Part of this result is conditional. The notes below say what it does not cover.'}
          </p>
          <p>{SCOPE[certificateScope(origin)]}</p>
        </>
      ) : (
        <Banner tone={verdict.tone}>
          {verification.violations.length > 0 ? (
            <>
              <strong>No record code.</strong> One is made only when a complete check finds no problems.
            </>
          ) : (
            <>
              <strong>Not certified.</strong> {verdict.detail}
            </>
          )}
        </Banner>
      )}
      <div className="table-scroll" tabIndex={0} role="group" aria-label="Checks, scrollable">
        <table className="checks">
          <thead>
            <tr>
              <th scope="col">Check</th>
              <th scope="col">What it means</th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            {INVARIANTS.map((i) => {
              const outcome = checkResult(i.id, verification);
              return (
                <tr key={i.id}>
                  <th scope="row">
                    {i.name}
                    <span className="invariant">{i.id}</span>
                  </th>
                  <td>
                    <p>{i.plain}</p>
                    <details>
                      <summary>Formula (CTL)</summary>
                      {i.formulas.map((f) => (
                        <code key={f} className="formula">
                          {f}
                        </code>
                      ))}
                    </details>
                  </td>
                  <td>
                    <Pill tone={outcome.tone} icon>
                      {outcome.label}
                    </Pill>
                    {outcome.reason && <p className="hint">{outcome.reason}</p>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <h3>Related controls</h3>
      <p className="hint">{MAPPING_NOTE}</p>
      <ul className="frameworks">
        {evidence.map((f) => (
          <li key={f.framework}>
            <strong>{f.framework}</strong>
            <span>{f.control}</span>
            <span className="finding-meta">
              {f.invariants.map((i) => (
                <span key={i} className="invariant">
                  {i}
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
      {evidence.length === 0 && <p>No control is listed: each one includes a check that did not pass, was not tested or could not be established.</p>}
      {notShown.length > 0 && (
        <>
          <h4>Not shown</h4>
          <p className="hint">Each of these includes a check that did not pass, was not tested or could not be established.</p>
          <ul className="frameworks">
            {notShown.map((f) => (
              <li key={f.framework}>
                <strong>{f.framework}</strong>
                <span>{f.control}</span>
                <span className="hint">{f.because}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="hint">{EGRESS_STATEMENT}</p>
    </section>
  );
}

function Enforcement({ enforcement, isAdmin, onChanged }: { enforcement: ProjectEnforcement[]; isAdmin: boolean; onChanged: (projectKey: string, mode: ValidatorMode) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const change = async (projectKey: string, mode: ValidatorMode) => {
    setBusy(projectKey);
    setError(null);
    try {
      await call<{ ok: true }>('setValidatorMode', { projectKey, mode });
      onChanged(projectKey, mode);
    } catch (e) {
      setError(`${projectKey}: ${errorText(e)}`);
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="card" aria-labelledby="mode-title">
      <h2 id="mode-title">Approval gate mode</h2>
      <p className="hint">Applies wherever the Invariant approval gate is on a transition. Enforce-closed blocks what cannot be checked; audit-open lets it through and logs it.</p>
      {error && <Banner tone="violated">{error}</Banner>}
      <ul className="modes">
        {enforcement.map((e) => (
          <li key={e.projectKey}>
            <div>
              <strong>{e.projectKey}</strong>
              <span className="hint">{e.hasEnforcedModel ? 'A check is saved for the gate' : 'No saved check: in enforce-closed mode the gate blocks every transition it is on'}</span>
            </div>
            <Choice
              legend={`Gate mode for ${e.projectKey}`}
              name={`mode-${e.projectKey}`}
              value={e.mode}
              disabled={!isAdmin || busy !== null}
              onChange={(mode) => change(e.projectKey, mode)}
              options={[
                { value: 'enforce-closed', label: 'Enforce-closed' },
                { value: 'audit-open', label: 'Audit-open' },
              ]}
            />
          </li>
        ))}
      </ul>
      {!isAdmin && <p className="hint">Changing the mode needs the Administer Jira permission.</p>}
      {busy && <Working>Saving the mode for {busy}.</Working>}
    </section>
  );
}

function Provision({ blueprintId }: { blueprintId: string }) {
  const [state, setState] = useState<{ busy: boolean; error: string | null; result: SeedResult | null }>({ busy: false, error: null, result: null });
  const run = async () => {
    setState({ busy: true, error: null, result: null });
    try {
      setState({ busy: false, error: null, result: await call<SeedResult>('seedDemoWorkflow', { blueprintId }) });
    } catch (e) {
      setState({ busy: false, error: errorText(e), result: null });
    }
  };
  const { busy, error, result } = state;
  return (
    <section className="card" aria-labelledby="seed-title">
      <h2 id="seed-title">Create this example as a workflow in Jira</h2>
      <p>
        Builds the request for this example's workflow. If you are a Jira administrator and every group and field it needs exists, Jira also creates it as a new workflow that no project uses. Otherwise nothing is created.
      </p>
      <div className="button-row">
        <button type="button" className="button button-primary" onClick={run} disabled={busy}>
          Build the example workflow
        </button>
        <code>POST /rest/api/3/workflows/create</code>
      </div>
      {busy && <Working>Looking up groups, fields and resolutions on this site.</Working>}
      {error && <Banner tone="violated">{error}</Banner>}
      {result && (
        <div className="stack">
          <Banner tone={result.appliedLive ? 'proven' : 'withheld'}>
            {result.appliedLive ? (
              <>
                <strong>Workflow created in Jira.</strong> <code>{result.workflowId ?? 'no id returned'}</code>
              </>
            ) : (
              <>
                <strong>Not created: showing the request only.</strong> {result.missingPrerequisites ? 'These are missing on the site:' : result.reason}
              </>
            )}
            {result.missingPrerequisites && (
              <ul>
                {result.missingPrerequisites.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            )}
          </Banner>
          <Json value={result.requestPayload} label="Request for Jira (technical)" />
        </div>
      )}
    </section>
  );
}

type Pending = { kind: 'mine' } | { kind: 'purge'; project: ProjectEnforcement } | null;

function DataPrivacy({ purgeable, onDeleted, onPurged }: { purgeable: ProjectEnforcement[] | null; onDeleted: (r: DeletedData) => void; onPurged: (r: PurgeResult) => void }) {
  const [pending, setPending] = useState<Pending>(null);
  const [resetMode, setResetMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ask = (next: Pending) => {
    setPending(next);
    setResetMode(false);
    setDone(null);
    setError(null);
  };
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    try {
      setDone(await work());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      setPending(null);
    }
  };
  const deleteMine = () =>
    run(async () => {
      onDeleted(await call<DeletedData>('deleteMyStoredData'));
      return 'Your stored working data was deleted. The SOX example on screen is not saved; loading or running anything stores a new working copy.';
    });
  const purge = (projectKey: string) =>
    run(async () => {
      const result = await call<PurgeResult>('purgeProjectEnforcedModel', { projectKey, includeValidatorMode: resetMode });
      onPurged(result);
      return `Purged the enforced model for ${result.projectKey}. Its gate mode is ${result.mode}.`;
    });
  const stored = purgeable?.filter((p) => p.hasEnforcedModel) ?? [];

  return (
    <section className="card privacy" aria-labelledby="privacy-title">
      <h2 id="privacy-title">Data and privacy</h2>
      <p>
        The app stores your working copy and, after a live scan, the account IDs, names, groups and roles it read. Once a week it reports stored account IDs to Atlassian, then erases closed
        accounts and out-of-date names.
      </p>
      <div className="button-row">
        <button type="button" className="button" disabled={busy} onClick={() => ask({ kind: 'mine' })}>
          Delete my stored working data
        </button>
      </div>
      {pending?.kind === 'mine' && (
        <div className="confirm" role="group" aria-label="Confirm deleting your data">
          <p>
            <strong>This deletes your working model, last scan and its notes.</strong> Jira, enforced models and other people's copies are not changed, even where they name you.
          </p>
          <div className="button-row">
            <button type="button" className="button button-danger" disabled={busy} onClick={() => void deleteMine()}>
              Delete my data
            </button>
            <button type="button" className="button" onClick={() => ask(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {purgeable && (
        <>
          <h3>Enforced models</h3>
          <p className="hint">An enforced model is the saved check that the approval gate uses.</p>
          {stored.length === 0 && <p className="hint">No project in this scan has an enforced model.</p>}
          <ul className="modes">
            {stored.map((p) => (
              <li key={p.projectKey}>
                <strong>{p.projectKey}</strong>
                <button type="button" className="button button-small" disabled={busy} onClick={() => ask({ kind: 'purge', project: p })} aria-label={`Purge enforced model for ${p.projectKey}`}>
                  Purge enforced model
                </button>
              </li>
            ))}
          </ul>
          {pending?.kind === 'purge' && (
            <div className="confirm" role="group" aria-label={`Confirm purging ${pending.project.projectKey}`}>
              <p>
                <strong>{purgeConsequence(pending.project.projectKey, pending.project.mode, resetMode)}</strong> Other projects from the same scan keep their own copy, which can name the same people.
              </p>
              {pending.project.mode === 'audit-open' && (
                <label className="check">
                  <input type="checkbox" checked={resetMode} onChange={(e) => setResetMode(e.target.checked)} />
                  Also reset the gate mode to enforce-closed
                </label>
              )}
              <div className="button-row">
                <button type="button" className="button button-danger" disabled={busy} onClick={() => void purge(pending.project.projectKey)}>
                  Purge {pending.project.projectKey}
                </button>
                <button type="button" className="button" onClick={() => ask(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </>
      )}
      {busy && <Working>Deleting.</Working>}
      {done && <Banner tone="neutral">{done}</Banner>}
      {error && <Banner tone="violated">{error}</Banner>}
    </section>
  );
}

const PROMPTS: Array<{ where: string; prompts: string[] }> = [
  {
    where: 'Rovo Chat, with @Invariant workflow checker',
    prompts: [
      '@Invariant workflow checker Load the SOX example, then check segregation of duties.',
      '@Invariant workflow checker Show the stuck work in the HIPAA example step by step.',
      '@Invariant workflow checker Suggest the lowest-cost fix for the FDA example and compare it with just removing permissions.',
      '@Invariant workflow checker Check the clean example and give me its record code.',
    ],
  },
  {
    where: 'Claude Code or Cursor, with the Invariant checker MCP server',
    prompts: [
      'Use the Invariant checker MCP server to run verify-governance-model on "sox" and list every problem with its check ID.',
      'Use the Invariant checker MCP server to call trace-escalation-witness with model "sox" and invariant "INV-ESC-02", and explain each enabling clause.',
      'Use the Invariant checker MCP server to run synthesize-milp-patch on "hipaa" and report the lowest cost and every selected change.',
    ],
  },
];

export function CertificateTab({
  model,
  verification,
  origin,
  isAdmin,
  enforcement,
  scan,
  onModeChanged,
  onDataDeleted,
  onPurged,
}: {
  model: GovernanceModel;
  verification: VerificationResult;
  origin: WorkingMeta;
  isAdmin: boolean;
  enforcement: ProjectEnforcement[];
  scan: ScanReport | null;
  onModeChanged: (projectKey: string, mode: ValidatorMode) => void;
  onDataDeleted: (result: DeletedData) => void;
  onPurged: (result: PurgeResult) => void;
}) {
  const live = model.framework === 'CUSTOM_LIVE';
  const gaps = model.inputGaps ?? [];
  // Input gaps are repeated as warnings by the checker; show each once.
  const warnings = verification.warnings.filter((w) => w.code !== 'INPUT_GAP');
  // Gaps and excluded projects are listed on their own, so their copies among the notes are dropped.
  const excluded = scan?.excludedProjects ?? [];
  const notes = (scan?.warnings ?? []).filter((w) => !gaps.some((g) => g.message === w) && !excluded.some((p) => w.startsWith(`Project ${p.projectKey} is not in this model`)));
  return (
    <div className="stack">
      <Certificate model={model} verification={verification} origin={origin} />

      <section className="card" aria-labelledby="diagnostics-title">
        <h2 id="diagnostics-title">Notes about this check</h2>
        {live && !scan && (
          <p className="hint">This scan's notes were not stored. Contractor status, clearance and the kind of each transition are inferred from names, so scan again to review them.</p>
        )}
        {gaps.length + warnings.length + notes.length + (scan?.excludedProjects.length ?? 0) === 0 ? (
          <p className="none">
            <Icon name="check" /> {live ? 'No saved notes.' : 'No notes. Everything in these settings was read and decided.'}
          </p>
        ) : (
          <ul className="diagnostics">
            {gaps.map((g) => (
              <li key={`${g.code}${g.message}`}>
                <Pill tone={g.blocksProof ? 'violated' : 'withheld'}>{g.blocksProof ? 'Stops certification' : 'Limits the result'}</Pill>
                <span>{g.message}</span>
              </li>
            ))}
            {warnings.map((w) => (
              <li key={`${w.code}${w.message}`}>
                <Pill tone={w.code === 'RUNTIME_GATE' || w.code === 'APPS_NOT_REPORTED' ? 'neutral' : 'withheld'}>{warningLabel(w.code)}</Pill>
                <span>{w.message}</span>
              </li>
            ))}
            {scan?.excludedProjects.map((p) => (
              <li key={p.projectKey}>
                <Pill tone="withheld">Excluded: {p.projectKey}</Pill>
                <span>{p.reason}</span>
              </li>
            ))}
            {notes.map((w) => (
              <li key={w}>
                <Pill>Note</Pill>
                <span>{w}</span>
              </li>
            ))}
          </ul>
        )}
        {live && (
          <details className="json">
            <summary>What each transition was taken to be, from its name (please review)</summary>
            <table>
              <thead>
                <tr>
                  <th scope="col">Transition</th>
                  <th scope="col">Treated as</th>
                </tr>
              </thead>
              <tbody>
                {(scan?.classifications ?? model.transitions.map((t) => ({ transitionId: t.id, name: t.name, transitionClass: t.transitionClass }))).map((c) => (
                  <tr key={c.transitionId}>
                    <th scope="row">{c.name}</th>
                    <td>{c.transitionClass}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
      </section>

      {live ? <Enforcement enforcement={enforcement} isAdmin={isAdmin} onChanged={onModeChanged} /> : <Provision key={origin.source} blueprintId={origin.source} />}

      <DataPrivacy purgeable={live && isAdmin ? enforcement : null} onDeleted={onDataDeleted} onPurged={onPurged} />

      <section className="card" aria-labelledby="prompts-title">
        <h2 id="prompts-title">Try it from Rovo or an MCP client</h2>
        {PROMPTS.map((p) => (
          <div key={p.where} className="prompt-group">
            <h3>{p.where}</h3>
            <ul className="prompts">
              {p.prompts.map((text) => (
                <li key={text}>
                  <p>{text}</p>
                  <CopyButton text={text} label="Copy prompt" className="button button-small" />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>
      {live && <Json value={model} label="Scanned settings (JSON, technical)" />}
    </div>
  );
}
