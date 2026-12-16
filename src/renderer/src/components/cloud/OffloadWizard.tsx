import { useEffect, useState } from 'react'
import { CheckCircle2, CloudUpload, Film, History, Loader2, ShieldCheck, X } from 'lucide-react'
import { setState, settingsMemory, toast } from '../../store'
import { cloud, CloudUiError, onCloudEvent } from '../../cloud/client'
import { formatBytes, formatDayLong } from '../../util'
import type { OffloadPlan, OffloadPreset, OffloadResult } from '../../../../shared/cloudContract'

type Step = 'choose' | 'review' | 'confirm' | 'running' | 'done'
const PHRASE = 'FREE UP SPACE'
const TARGETS_GB = [5, 10, 25, 50]
const GB = 2 ** 30

const PRESETS: { id: OffloadPreset; title: string; icon: React.ReactNode; blurb: string }[] = [
  { id: 'largest-videos', title: 'Largest videos first', icon: <Film size={18} />, blurb: 'Frees the most space with the fewest items.' },
  { id: 'older-than-year', title: 'Everything older than a year', icon: <History size={18} />, blurb: 'Recent photos stay on this computer.' },
  { id: 'all-verified', title: 'Everything verified in the cloud', icon: <ShieldCheck size={18} />, blurb: 'Keeps only what is not backed up yet.' }
]

const close = (): void => {
  const mem = settingsMemory()
  setState({ sheet: mem ? { kind: 'settings', page: mem.page } : null })
}

export function OffloadWizard({ assetIds }: { assetIds?: number[] }) {
  const selection = !!assetIds?.length
  const [step, setStep] = useState<Step>(selection ? 'review' : 'choose')
  const [preset, setPreset] = useState<OffloadPreset>(selection ? 'all-verified' : 'largest-videos')
  const [target, setTarget] = useState(10)
  const [plans, setPlans] = useState<Partial<Record<OffloadPreset, OffloadPlan>>>({})
  const [typed, setTyped] = useState('')
  const [progress, setProgress] = useState({ done: 0, total: 0, freedBytes: 0 })
  const [result, setResult] = useState<OffloadResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = (p: OffloadPreset, t = target) =>
    cloud.getOffloadCandidates(p, p === 'largest-videos' ? t * GB : undefined, assetIds)
      .then((plan) => setPlans((s) => ({ ...s, [p]: plan })))
      .catch((e: CloudUiError) => setError(e.message))

  useEffect(() => {
    if (selection) load('all-verified')
    else PRESETS.forEach((p) => load(p.id))
  }, [])
  useEffect(() => onCloudEvent((ev) => ev.type === 'offload-progress' && setProgress(ev)), [])

  const plan = plans[preset]

  const run = async () => {
    if (!plan) return
    setStep('running')
    setProgress({ done: 0, total: plan.candidates.length, freedBytes: 0 })
    try {
      const ids = plan.candidates.map((c) => c.id)
      // The review token lasts five minutes; a slow reader gets a fresh one for exactly the same items.
      const fresh = plan.expiresAt - Date.now() < 30_000 ? await cloud.getOffloadCandidates('all-verified', undefined, ids) : plan
      const keep = new Set(fresh.candidates.map((c) => c.id))
      setResult(await cloud.freeUpLocalSpace(ids.filter((id) => keep.has(id)), fresh.confirmToken))
      setStep('done')
    } catch (e) {
      setError((e as CloudUiError).message)
      setStep('review')
    }
  }

  return (
    <div className="sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && step !== 'running' && close()}>
      <div className="sheet settings-sheet offload-wizard" style={{ width: 620 }}>
        <div className="sheet-head">
          <div>
            <h2><CloudUpload size={18} style={{ verticalAlign: -3, marginRight: 8 }} />Free Up Space</h2>
            <p className="lead">Removes originals from this computer only when an identical copy is confirmed in Google Drive. They stay in your library and open from the cloud.</p>
          </div>
          {step !== 'running' && <button type="button" className="sheet-close" title="Close" onClick={close}><X size={15} /></button>}
        </div>
        <div className="settings-scroll">
          {error && <div className="cloud-error">{error}</div>}

          {step === 'choose' && (
            <>
              <div className="group-box">
                {PRESETS.map((p) => {
                  const pl = plans[p.id]
                  return (
                    <button key={p.id} className={`row offload-preset${preset === p.id ? ' on' : ''}`} onClick={() => setPreset(p.id)}>
                      {p.icon}
                      <div className="rl">
                        {p.title}
                        <small>{p.blurb} {pl ? `${pl.candidates.length.toLocaleString()} items · ${formatBytes(pl.totalBytes)}` : <Loader2 size={11} className="spin" />}</small>
                      </div>
                    </button>
                  )
                })}
              </div>
              {preset === 'largest-videos' && (
                <div className="offload-targets">
                  Free about
                  {TARGETS_GB.map((g) => (
                    <button key={g} className={`chip${target === g ? ' on' : ''}`} onClick={() => { setTarget(g); load('largest-videos', g) }}>{g} GB</button>
                  ))}
                </div>
              )}
              <div className="actions">
                <button className="btn" onClick={close}>Cancel</button>
                <button className="btn primary" disabled={!plan || !plan.candidates.length} onClick={() => setStep('review')}>Review {plan ? plan.candidates.length.toLocaleString() : ''} Items…</button>
              </div>
            </>
          )}

          {step === 'review' && (
            <>
              {!plan && <div className="row"><Loader2 size={14} className="spin" /> Finding items…</div>}
              {plan && (
                <>
                  <p className="offload-summary">
                    <b>{plan.candidates.length.toLocaleString()}</b> items, <b>{formatBytes(plan.totalBytes)}</b> to free.
                    {selection && plan.candidates.length < (assetIds?.length ?? 0) && ` ${(assetIds!.length - plan.candidates.length).toLocaleString()} selected items are not eligible (not backed up with a checksum, kept offline, conflicted or already in the cloud only).`}
                  </p>
                  <div className="group-box offload-list">
                    {plan.candidates.slice(0, 300).map((c) => (
                      <div className="row" key={c.id}>
                        <div className="rl">{c.name}<small>{c.takenAt ? formatDayLong(c.takenAt) : ''}</small></div>
                        <span className="offload-size">{formatBytes(c.bytes)}</span>
                      </div>
                    ))}
                    {plan.candidates.length > 300 && <div className="row"><div className="rl"><small>and {(plan.candidates.length - 300).toLocaleString()} more</small></div></div>}
                  </div>
                  <p className="offload-note">Right before removing each item, Photos checks that its Drive copy exists, has the same size and the same checksum, and that a thumbnail is saved. Live Photo movies and edits are checked too. Anything that fails is kept and listed.</p>
                </>
              )}
              <div className="actions">
                {!selection && <button className="btn" onClick={() => setStep('choose')}>Back</button>}
                <button className="btn primary" disabled={!plan?.candidates.length} onClick={() => { setTyped(''); setError(null); setStep('confirm') }}>Continue…</button>
              </div>
            </>
          )}

          {step === 'confirm' && plan && (
            <>
              <p className="offload-summary">
                {formatBytes(plan.totalBytes)} of originals will be removed from this computer. Type <b>{PHRASE}</b> to confirm.
              </p>
              <input className="text-input offload-confirm" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={PHRASE}
                onKeyDown={(e) => e.key === 'Enter' && typed.trim().toUpperCase() === PHRASE && run()} />
              <div className="actions">
                <button className="btn" onClick={() => setStep('review')}>Back</button>
                <button className="btn primary danger" disabled={typed.trim().toUpperCase() !== PHRASE} onClick={run}>Free Up {formatBytes(plan.totalBytes)}</button>
              </div>
            </>
          )}

          {step === 'running' && (
            <div className="offload-running">
              <Loader2 size={18} className="spin" />
              <div>
                Verifying and freeing… {progress.done.toLocaleString()} of {progress.total.toLocaleString()}
                <small>{formatBytes(progress.freedBytes)} freed so far</small>
                <div className="cloud-meter"><div style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }} /></div>
              </div>
            </div>
          )}

          {step === 'done' && result && (
            <>
              <p className="offload-summary"><CheckCircle2 size={16} style={{ verticalAlign: -3, color: 'var(--green)' }} /> Freed <b>{formatBytes(result.freedBytes)}</b> from {result.offloaded.toLocaleString()} items.</p>
              {result.skipped.length > 0 && (
                <>
                  <div className="group-title">Kept on this computer ({result.skipped.length.toLocaleString()})</div>
                  <div className="group-box offload-list">
                    {result.skipped.slice(0, 300).map((s) => (
                      <div className="row" key={s.id}><div className="rl">{s.name}<small className="cloud-warn">{s.reason}</small></div></div>
                    ))}
                  </div>
                </>
              )}
              <div className="actions">
                <button className="btn primary" onClick={() => { close(); if (result.offloaded) toast(`Freed ${formatBytes(result.freedBytes)}`) }}>Done</button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
