import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { VerificationResult } from '../../src/engine/modelChecker';
import type { GovernanceModel } from '../../src/types/governance';
import { call, errorText, hostContext, ResolverError } from '../lib/api';
import { applyFailure } from '../lib/applyFailure';
import { scanSavedNotice } from '../lib/verdict';
import type { ApplyResponse, BootstrapState, DeletedData, PurgeResult, RepairResponse, ScanReport, SourceResult, ValidatorMode, WorkingMeta } from '../lib/contract';
import { Banner, Working } from '../shared/components';
import { Animator } from './Animator';
import { CertificateTab } from './CertificateTab';
import { ProofStrip, SimulationBanner, SourceBar } from './Header';
import { RepairTab, type ApplyOutcome, type RepairView } from './RepairTab';

interface Workbench {
  model: GovernanceModel;
  verification: VerificationResult;
  origin: WorkingMeta;
  scan: ScanReport | null;
}

type Busy = 'load' | 'scan' | 'repair' | 'simulate' | 'live' | null;
const TABS = [
  { id: 'animator', label: 'Exploit and deadlock animator' },
  { id: 'repair', label: 'Minimum repair' },
  { id: 'certificate', label: 'Certificate and controls' },
] as const;
type TabId = (typeof TABS)[number]['id'];

export function App() {
  const [boot, setBoot] = useState<BootstrapState | null>(null);
  const [bench, setBench] = useState<Workbench | null>(null);
  const [tab, setTab] = useState<TabId>('animator');
  const [busy, setBusy] = useState<Busy>('load');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [repair, setRepair] = useState<RepairView | null>(null);
  const [repairError, setRepairError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ApplyOutcome | null>(null);
  const [projectHint, setProjectHint] = useState<string | null>(null);
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);

  const bootstrap = useCallback(async () => {
    setBusy('load');
    setError(null);
    try {
      const state = await call<BootstrapState>('getBootstrapState');
      setBoot(state);
      setBench({ model: state.model, verification: state.verification, origin: state.origin, scan: state.scan });
      setNotice(state.notice ?? null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    void bootstrap();
    void hostContext().then((c) => setProjectHint(c.projectKey));
  }, [bootstrap]);

  const refreshEnforcement = async () => {
    try {
      const { enforcement, caller } = await call<BootstrapState>('getBootstrapState');
      setBoot((b) => b && { ...b, enforcement, caller });
    } catch {
      // The scan itself succeeded; enforcement state is reloaded with the page.
    }
  };

  const select = async (payload: Record<string, unknown>) => {
    const live = payload.source === 'live';
    setBusy(live ? 'scan' : 'load');
    setError(null);
    setNotice(null);
    try {
      const r = await call<SourceResult>('selectModelSource', payload);
      setBench({ model: r.model, verification: r.verification, origin: r.origin, scan: r.scan ?? null });
      setRepair(null);
      setRepairError(null);
      setOutcome(null);
      if (r.enforcement) {
        setNotice(r.enforcement.savedProjects.length ? scanSavedNotice(r.enforcement.savedProjects) : (r.enforcement.reason ?? null));
        await refreshEnforcement();
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const reset = () => {
    if (!bench) return;
    const { origin, model } = bench;
    void select(
      origin.source === 'live'
        ? // Scan the same projects and pages again, so that before and after stay comparable.
          { source: 'live', projectKeys: model.projects.map((p) => p.projectKey), confluencePageIds: model.confluenceLinks.map((l) => l.pageId).filter((id) => /^\d+$/.test(id)) }
        : { source: origin.source },
    );
  };

  const runRepair = async () => {
    if (!bench) return;
    setBusy('repair');
    setRepairError(null);
    setRepair(null);
    setOutcome(null);
    try {
      const r = await call<RepairResponse>('runMilpRepair');
      setRepair({ base: bench.model, repair: r.repair, preview: r.preview });
    } catch (e) {
      setRepairError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const apply = async (applyLive: boolean) => {
    if (!bench) return;
    setBusy(applyLive ? 'live' : 'simulate');
    setRepairError(null);
    setOutcome(null);
    try {
      const r = await call<ApplyResponse>('applyMilpRepair', { applyLive });
      setBench({ ...bench, model: r.model, verification: r.verification, origin: { source: bench.origin.source, simulated: r.simulated, appliedLive: r.appliedLive }, scan: r.scan ?? bench.scan });
      setOutcome({ kind: r.appliedLive ? 'live' : 'simulated', message: r.note ?? null, live: r.live ?? null, preview: r.preview });
      if (applyLive) await refreshEnforcement();
    } catch (e) {
      const response = e instanceof ResolverError ? e.response : null;
      const message = applyFailure(applyLive, response, errorText(e));
      setOutcome({ kind: 'refused', message, live: null, preview: response?.preview ?? null });
      if (!repair) setRepairError(message);
    } finally {
      setBusy(null);
    }
  };

  /** Shows what the backend answered with, without asking for the state again, which would store it. */
  const dataDeleted = (r: DeletedData) => {
    setBench({ model: r.model, verification: r.verification, origin: r.origin, scan: null });
    setRepair(null);
    setRepairError(null);
    setOutcome(null);
    setError(null);
    setNotice(null);
    setBoot((b) => b && { ...b, enforcement: [] });
  };
  const purged = ({ projectKey, mode, hasEnforcedModel }: PurgeResult) =>
    setBoot((b) => b && { ...b, enforcement: b.enforcement.map((e) => (e.projectKey === projectKey ? { projectKey, mode, hasEnforcedModel } : e)) });

  const openTab = (id: TabId) => {
    setTab(id);
    // Entering the repair tab with violations runs the solver once.
    if (id === 'repair' && bench && bench.verification.violations.length > 0 && !repair && !repairError && busy === null) void runRepair();
  };
  const onTabKey = (e: KeyboardEvent) => {
    const at = TABS.findIndex((t) => t.id === tab);
    const to = { ArrowRight: (at + 1) % TABS.length, ArrowLeft: (at + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    openTab(TABS[to].id);
    tabs.current[to]?.focus();
  };

  if (!bench || !boot) {
    return (
      <main className="page">
        {error ? (
          <Banner tone="violated" actions={<button type="button" className="button" onClick={() => void bootstrap()}>Try again</button>}>
            {error}
          </Banner>
        ) : (
          <Working>Loading your model and proving it.</Working>
        )}
      </main>
    );
  }

  const { model, verification, origin, scan } = bench;
  const count = verification.violations.length;
  return (
    <main className="page">
      <SourceBar key={model.modelId} source={origin.source} busy={busy} projectHint={origin.source === 'live' ? model.projects.map((p) => p.projectKey).join(', ') : projectHint} pageHint={origin.source === 'live' ? model.confluenceLinks.map((l) => l.pageId).join(', ') : ''} onBlueprint={(id) => void select({ source: id })} onScan={(projectKeys, confluencePageIds) => void select({ source: 'live', projectKeys, confluencePageIds })} />
      {error && <Banner tone="violated">{error}</Banner>}
      {boot.caller.warning && <Banner tone="withheld">Your Jira permissions could not be read, so administrator actions are off. {boot.caller.warning}</Banner>}
      {notice && <Banner tone="neutral">{notice}</Banner>}
      <SimulationBanner origin={origin} busy={busy} onReset={reset} />
      <ProofStrip model={model} verification={verification} />
      <div className="tabs" role="tablist" aria-label="Workbench" onKeyDown={onTabKey}>
        {TABS.map((t, i) => (
          <button
            key={t.id}
            ref={(el) => {
              tabs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`tab-${t.id}`}
            aria-controls={`panel-${t.id}`}
            aria-selected={tab === t.id}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => openTab(t.id)}
          >
            {t.label}
            {t.id === 'animator' && count > 0 && <span className="count">{count}</span>}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className={busy === 'load' || busy === 'scan' ? 'panel is-stale' : 'panel'}>
        {tab === 'animator' && <Animator model={model} verification={verification} onShowCertificate={() => openTab('certificate')} onLoadBlueprint={(id) => void select({ source: id })} />}
        {tab === 'repair' && (
          <RepairTab
            model={model}
            violations={count}
            origin={origin}
            isAdmin={boot.caller.isJiraAdmin}
            view={repair}
            outcome={outcome}
            busy={busy === 'repair' || busy === 'simulate' || busy === 'live' ? busy : null}
            error={repairError}
            digest={verification.certificate?.digest ?? null}
            onRun={() => void runRepair()}
            onApply={(live) => void apply(live)}
            onReset={reset}
            onShowCertificate={() => openTab('certificate')}
          />
        )}
        {tab === 'certificate' && (
          <CertificateTab
            model={model}
            verification={verification}
            origin={origin}
            isAdmin={boot.caller.isJiraAdmin}
            enforcement={boot.enforcement}
            scan={scan}
            onDataDeleted={dataDeleted}
            onPurged={purged}
            onModeChanged={(projectKey: string, mode: ValidatorMode) => setBoot((b) => b && { ...b, enforcement: b.enforcement.map((e) => (e.projectKey === projectKey ? { ...e, mode } : e)) })}
          />
        )}
      </div>
    </main>
  );
}
