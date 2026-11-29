import { useState, type FormEvent } from 'react';
import type { VerificationResult } from '../../src/engine/modelChecker';
import type { GovernanceModel } from '../../src/types/governance';
import type { WorkingMeta } from '../lib/contract';
import { parseList, plural, shortDigest, peopleSummary } from '../lib/format';
import { masterVerdict } from '../lib/verdict';
import { Banner, Choice, Icon, Pill, Working } from '../shared/components';

const SOURCES = [
  { value: 'sox', label: 'SOX 404', detail: 'Financial Change Control' },
  { value: 'hipaa', label: 'HIPAA', detail: 'PHI Disclosure' },
  { value: 'fda', label: 'FDA 21 CFR Part 11', detail: 'Batch Records' },
  { value: 'clean', label: 'Clean', detail: 'Compliant Reference' },
  { value: 'live', label: 'Live site', detail: 'Scan Jira + Confluence' },
];

export function SourceBar({
  source,
  busy,
  projectHint,
  pageHint,
  onBlueprint,
  onScan,
}: {
  source: string;
  busy: string | null;
  projectHint: string | null;
  pageHint: string;
  onBlueprint: (id: string) => void;
  onScan: (projectKeys: string[] | undefined, pageIds: string[] | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<string | null>(null);
  const [pages, setPages] = useState<string | null>(null);
  const showForm = open || source === 'live';
  const keys = projects ?? projectHint ?? '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onScan(parseList(keys, 'upper'), parseList(pages ?? pageHint));
  };
  return (
    <>
      <Choice
        legend="Governance model to check"
        name="source"
        value={open ? 'live' : source}
        options={SOURCES}
        disabled={busy !== null}
        onChange={(value) => {
          setOpen(value === 'live');
          if (value !== 'live') onBlueprint(value);
        }}
      />
      {showForm && (
        <form className="card scan" onSubmit={submit}>
          <div className="field">
            <label htmlFor="scan-projects">Project keys (optional)</label>
            <input id="scan-projects" value={keys} onChange={(e) => setProjects(e.target.value)} placeholder="FINX, GLED" autoComplete="off" spellCheck={false} aria-describedby="scan-help" />
          </div>
          <div className="field">
            <label htmlFor="scan-pages">Confluence page IDs (optional)</label>
            <input id="scan-pages" value={pages ?? pageHint} onChange={(e) => setPages(e.target.value)} placeholder="123456, 234567" inputMode="numeric" autoComplete="off" spellCheck={false} aria-describedby="scan-help" />
          </div>
          <button type="submit" className="button button-primary" disabled={busy !== null}>
            Scan live Jira + Confluence
          </button>
          <p id="scan-help" className="hint">
            Reads only, with your own permissions. Separate entries with commas. Projects must share one workflow, permission scheme and security level to be proved together. A complete scan by a Jira administrator becomes the model the validator enforces.
          </p>
          {busy === 'scan' && <Working>Reading the live configuration and proving it. This can take up to 25 seconds.</Working>}
        </form>
      )}
    </>
  );
}

export function SimulationBanner({ origin, busy, onReset }: { origin: WorkingMeta; busy: string | null; onReset: () => void }) {
  if (!origin.simulated) return null;
  return (
    <Banner
      tone="withheld"
      actions={
        <button type="button" className="button" onClick={onReset} disabled={busy !== null}>
          Reset to unpatched baseline
        </button>
      }
    >
      {origin.appliedLive ? (
        <>
          <strong>Partly simulated: the workflow changes are live in Jira.</strong> The manual steps shown here are not in Jira yet.
        </>
      ) : (
        <strong>Simulated Repair Preview: Live Jira Unchanged</strong>
      )}
    </Banner>
  );
}

export function ProofStrip({ model, verification }: { model: GovernanceModel; verification: VerificationResult }) {
  const verdict = masterVerdict(model, verification);
  const people = peopleSummary(model.users);
  return (
    <section className={`proof proof-${verdict.tone}`} aria-label="Proof summary">
      <div className="verdict" role="status">
        <Icon name={verdict.tone === 'proven' ? 'shield' : verdict.tone === 'violated' ? 'cross' : 'alert'} size={26} />
        <div>
          <p className="verdict-headline">{verdict.headline}</p>
          <p className="verdict-detail">{verdict.detail}</p>
          {verdict.digest && (
            <p className="verdict-line">
              <code className="hash" title={verdict.digest}>
                {shortDigest(verdict.digest)}
              </code>
              <Pill tone={verdict.soundness === 'exact' ? 'proven' : 'withheld'}>{verdict.soundness}</Pill>
            </p>
          )}
        </div>
      </div>
      <dl className="telemetry">
        <div>
          <dt>Bisimulation quotient</dt>
          <dd>
            <strong>{people.count.toLocaleString()}</strong> {people.noun}{people.aside ? `, with ${people.aside},` : ''} grouped into <strong>{verification.quotientClassCount}</strong> canonical {verification.quotientClassCount === 1 ? 'archetype' : 'archetypes'}
          </dd>
        </div>
        <div>
          <dt>Product automaton</dt>
          <dd>
            <strong>{verification.exploredProductStates.toLocaleString()}</strong> states explored in <strong>{verification.runtimeMs.toFixed(1)}</strong> ms
          </dd>
        </div>
        <div>
          <dt>{plural(model.projects.length, 'project')} in scope</dt>
          <dd className="chips">
            {model.projects.slice(0, 8).map((p) => (
              <span key={p.projectKey} className="chip" title={p.projectName}>
                {p.projectKey}
              </span>
            ))}
            {model.projects.length > 8 && <span className="chip">+{model.projects.length - 8}</span>}
          </dd>
        </div>
      </dl>
    </section>
  );
}
