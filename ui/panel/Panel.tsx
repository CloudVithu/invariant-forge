import { useCallback, useEffect, useRef, useState } from 'react';
import { events } from '@forge/bridge';
import { call, errorText, hostContext } from '../lib/api';
import type { PanelState } from '../lib/contract';
import { shortDigest, when } from '../lib/format';
import { pagePill, panelProof, sodBadge, soundnessLabel } from '../lib/verdict';
import { Banner, Icon, Pill, Working } from '../shared/components';

export function Panel() {
  const [state, setState] = useState<PanelState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latest.current;
    setBusy(true);
    try {
      const { issueKey } = await hostContext();
      const next = await call<PanelState>('getIssueCompliancePanel', issueKey ? { issueKey } : {});
      if (request !== latest.current) return;
      setState(next);
      setError(null);
    } catch (e) {
      if (request !== latest.current) return;
      setError(errorText(e));
    } finally {
      if (request === latest.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
    // Re-check when Jira says the issue changed, for example after a transition.
    const subscription = events.on('JIRA_ISSUE_CHANGED', () => void load()).catch(() => null);
    return () => void subscription.then((s) => s?.unsubscribe());
  }, [load]);

  if (!state) {
    return (
      <main className="panel-page">
        {error ? (
          <Banner tone="violated" actions={<button type="button" className="button button-small" onClick={() => void load()}>Try again</button>}>
            {error}
          </Banner>
        ) : (
          <Working>Checking this work item.</Working>
        )}
      </main>
    );
  }

  const { certificate, sod, security, confluence } = state;
  const proof = panelProof(certificate);
  const badge = sodBadge(sod);
  return (
    <main className="panel-page" aria-busy={busy}>
      {error && <Banner tone="violated">Could not refresh: {error} The details below may be out of date.</Banner>}
      <div className="panel-grid">
        <section aria-labelledby="proof-h">
          <h2 id="proof-h">Last check of {state.projectKey}</h2>
          <p className="row">
            <Pill tone={proof.tone} icon>
              {proof.label}
            </Pill>
            <Pill tone={certificate.mode === 'audit-open' ? 'withheld' : 'neutral'}>{certificate.mode}</Pill>
          </p>
          {certificate.digest && (
            <p className="row">
              <code className="hash" title={certificate.digest}>
                Record code {shortDigest(certificate.digest)}
              </code>
              {certificate.soundness === 'modulo-opaque-rules' && <Pill tone="withheld">{soundnessLabel(certificate.soundness)}</Pill>}
            </p>
          )}
          {certificate.invariants.length > 0 && <p className="row">{certificate.invariants.map((i) => <span key={i} className="invariant">{i}</span>)}</p>}
          <p className="hint">
            {certificate.status === 'NO_LIVE_MODEL'
              ? 'A Jira administrator can scan this project: in Jira settings, open Marketplace apps, then Invariant workflow checker under Apps.'
              : certificate.scannedAt
                ? `Scanned ${when(certificate.scannedAt)}`
                : 'Scan time not recorded'}
          </p>
        </section>

        <section aria-labelledby="sod-h">
          <h2 id="sod-h">Can you approve this?</h2>
          <p className="row">
            <Pill tone={badge.tone} icon>
              {badge.label}
            </Pill>
          </p>
          <p>{sod.reason}</p>
          {sod.priorSubmitters.length > 0 && (
            <>
              <h3>Submitted by</h3>
              <ul className="trail">
                {sod.priorSubmitters.map((p) => (
                  <li key={`${p.accountId}${p.at}`}>
                    <strong>{p.displayName}</strong> {p.transitionName} <time dateTime={p.at}>{when(p.at)}</time>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        <section aria-labelledby="exposure-h">
          <h2 id="exposure-h">Security and linked pages</h2>
          <p className="row">
            <Pill tone="neutral">
              <Icon name="lock" size={14} />
              {security.secured ? (security.levelName ?? 'Security level set') : 'No security level'}
            </Pill>
          </p>
          {confluence.pages.length === 0 ? (
            <p className="hint">No Confluence pages are linked to this work item.</p>
          ) : (
            <ul className="pages">
              {confluence.pages.map((p) => {
                const pill = pagePill(p.state);
                return (
                  <li key={p.pageId}>
                    <span className="page-title">
                      <Icon name="page" size={14} />
                      {p.title}
                    </span>
                    <Pill tone={pill.tone} icon>
                      {pill.label}
                    </Pill>
                    {p.exposedGroups.length > 0 && <span className="hint">Open to {p.exposedGroups.join(', ')}</span>}
                    {p.reason && <span className="hint">{p.reason}</span>}
                  </li>
                );
              })}
            </ul>
          )}
          {confluence.warnings.map((w) => (
            <p key={w} className="hint">
              {w}
            </p>
          ))}
        </section>
      </div>
      <button type="button" className="button button-small" onClick={() => void load()} disabled={busy}>
        {busy ? 'Checking' : 'Check again'}
      </button>
    </main>
  );
}
