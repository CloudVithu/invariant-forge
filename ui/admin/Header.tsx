import { useState, type FormEvent } from 'react';
import type { VerificationResult } from '../../src/engine/modelChecker';
import type { GovernanceModel } from '../../src/types/governance';
import type { WorkingMeta } from '../lib/contract';
import { parseList, plural, shortDigest, peopleSummary } from '../lib/format';
import { masterVerdict, soundnessLabel } from '../lib/verdict';
import { Banner, Choice, Icon, Pill, Working } from '../shared/components';

const SOURCES = [
  { value: 'sox', label: 'SOX 404', detail: 'Example: financial changes' },
  { value: 'hipaa', label: 'HIPAA', detail: 'Example: patient data' },
  { value: 'fda', label: 'FDA 21 CFR Part 11', detail: 'Example: batch records' },
  { value: 'clean', label: 'Clean', detail: 'Example without planted mistakes' },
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
        legend="What to check"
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
            Reads only, with your own permissions. Separate entries with commas. Projects must share one workflow, permission scheme and security level to be checked together. When a Jira administrator runs a scan that can read what it needs, it is saved for the approval gate.
          </p>
          {busy === 'scan' && <Working>Reading your settings and checking them. This can take up to 25 seconds.</Working>}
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
          Undo the test changes
        </button>
      }
    >
      {origin.appliedLive ? (
        <>
          <strong>Partly applied: the workflow changes are live in Jira.</strong> The manual steps shown here are not in Jira yet.
        </>
      ) : (
        <strong>You are looking at a test copy. Jira has not changed.</strong>
      )}
    </Banner>
  );
}

export function ProofStrip({ model, verification }: { model: GovernanceModel; verification: VerificationResult }) {
  const verdict = masterVerdict(model, verification);
  const people = peopleSummary(model.users);
  return (
    <section className={`proof proof-${verdict.tone}`} aria-label="Result of this check">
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
              <Pill tone={verdict.soundness === 'exact' ? 'proven' : 'withheld'}>{soundnessLabel(verdict.soundness ?? '')}</Pill>
            </p>
          )}
        </div>
      </div>
      <dl className="telemetry">
        <div>
          <dt>Who was checked</dt>
          <dd>
            <strong>{people.count.toLocaleString()}</strong> {people.noun}
            {people.aside ? `, ${people.aside}` : ''}. Checked as <strong>{verification.quotientClassCount}</strong> {verification.quotientClassCount === 1 ? 'group' : 'groups'} with the same relevant access.
            <span className="tech">Technical name: bisimulation quotient</span>
          </dd>
        </div>
        <div>
          <dt>Situations checked</dt>
          <dd>
            <strong>{verification.exploredProductStates.toLocaleString()}</strong> in <strong>{verification.runtimeMs.toFixed(1)}</strong> ms
            <span className="tech">Technical name: product automaton states</span>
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
