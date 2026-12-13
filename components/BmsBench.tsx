import { useRef, useState } from 'react'
import { Button } from './Button'
import { BmsLink, BmsState, isWebSerialSupported } from '../lib/bmsSerial'

/**
 * Banc batterie — outil atelier pour BMS DynaPack VanMoof S3/X3.
 * Lecture de l'état, vidage du journal (reset des cycles), lecture/écriture
 * de l'ESN et effacement du flag Power Failure, via adaptateur série USB.
 */
export default function BmsBench() {
    const linkRef = useRef<BmsLink | null>(null)
    const [connected, setConnected] = useState(false)
    const [busy, setBusy] = useState(false)
    const [state, setState] = useState<BmsState | null>(null)
    const [log, setLog] = useState<string[]>([])
    const [esnInput, setEsnInput] = useState('')
    const [dateInput, setDateInput] = useState('')
    const [pfSafe, setPfSafe] = useState(false)

    const supported = isWebSerialSupported()
    const say = (msg: string) =>
        setLog(l => [`${new Date().toLocaleTimeString('fr-FR')}  ${msg}`, ...l].slice(0, 60))

    const run = async (label: string, fn: (link: BmsLink) => Promise<void>) => {
        const link = linkRef.current
        if (!link) return
        setBusy(true)
        try {
            await fn(link)
        } catch (e: any) {
            say(`❌ ${label} : ${e?.message ?? e}`)
        } finally {
            setBusy(false)
        }
    }

    const connect = async () => {
        setBusy(true)
        try {
            const link = new BmsLink()
            await link.connect()
            linkRef.current = link
            setConnected(true)
            say('Port série ouvert (9600 bauds). Retire puis remets le pont TEST pour réveiller le BMS.')
        } catch (e: any) {
            say(`❌ Connexion : ${e?.message ?? e}`)
        } finally {
            setBusy(false)
        }
    }

    const disconnect = async () => {
        await linkRef.current?.disconnect()
        linkRef.current = null
        setConnected(false)
        setState(null)
        say('Déconnecté.')
    }

    const readState = () =>
        run('Lecture', async link => {
            say('Lecture… (BMS réveillé ?)')
            const s = await link.readState()
            setState(s)
            say(`✅ Lu : ESN ${s.esn || '—'}, ${s.cycles} cycles, ${s.voltageMv} mV`)
        })

    const saveBackup = () => {
        if (!state) return
        const blob = new Blob(
            [JSON.stringify({ date: new Date().toISOString(), esn: state.esn, registers: state.raw }, null, 2)],
            { type: 'application/json' },
        )
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = `bms-${state.esn || 'sans-esn'}-${Date.now()}.json`
        a.click()
        URL.revokeObjectURL(a.href)
        say('Sauvegarde des registres téléchargée.')
    }

    const clearLog = () => {
        if (!window.confirm('Vider le journal du BMS ? Le compteur de cycles repart de 0. Sauvegarde faite ?')) return
        run('Log Clear', async link => {
            say('Envoi de « Log Clear »… (la batterie met ~3 s)')
            const reply = await link.clearLog()
            say(`Réponse : ${reply || '(aucune, normal en Shipping Mode)'}`)
            const s = await link.readState()
            setState(s)
            say(s.cycles === 0 ? '✅ Cycles : 0' : `Cycles affichés : ${s.cycles}`)
        })
    }

    const writeEsn = () => {
        const esn = esnInput.trim().toUpperCase()
        if (!/^[A-Z0-9]{14}$/.test(esn)) {
            say('❌ L’ESN doit faire exactement 14 caractères (lettres/chiffres).')
            return
        }
        if (dateInput && !/^\d{8}$/.test(dateInput)) {
            say('❌ Date au format AAAAMMJJ (ex. 20220415), ou laisse vide pour garder l’actuelle.')
            return
        }
        if (!window.confirm(`Écrire l’ESN ${esn} ?\nSauvegarde de l’état faite ?`)) return
        run('Écriture ESN', async link => {
            say(`Écriture de l’ESN ${esn}…`)
            const read = await link.writeEsn(esn, dateInput || undefined)
            say(read === esn ? `✅ ESN relu : ${read}` : `⚠️ ESN relu : ${read} (attendu ${esn})`)
            setState(await link.readState())
        })
    }

    const clearPf = () => {
        if (!pfSafe) return
        if (!window.confirm('Effacer le flag Power Failure ? Seulement si les cellules sont saines.')) return
        run('PF=0', async link => {
            say('Envoi de « PF=0 »…')
            const reply = await link.clearPowerFailure()
            say(`Réponse : ${reply || '(aucune)'}`)
            say('Si le flag persiste : vide le journal puis réessaie (parfois plusieurs essais).')
        })
    }

    if (!supported) {
        return (
            <div className='root'>
                <h2>🔌 Banc batterie</h2>
                <p className='muted'>Cette page a besoin de Web Serial : utilise Chrome ou Edge sur ordinateur.</p>
                <Styles />
            </div>
        )
    }

    return (
        <div className='root'>
            <h2>🔌 Banc batterie</h2>
            <p className='muted'>
                Branche l’adaptateur série (9600 bauds), fais le pont TEST (ou DET + TEST), puis lis ou envoie
                dans la seconde qui suit : le BMS se rendort vite.
            </p>

            <div className='actions'>
                {!connected ? (
                    <Button onClick={connect} disabled={busy}>Connecter l’adaptateur</Button>
                ) : (
                    <>
                        <Button onClick={readState} disabled={busy}>{busy ? '⏳…' : '🔄 Lire l’état'}</Button>
                        <Button onClick={disconnect} secondary disabled={busy}>Déconnecter</Button>
                    </>
                )}
            </div>

            {state && (
                <>
                    <section className='card'>
                        <h3>📊 État</h3>
                        <Row k='ESN' v={state.esn || '—'} mono accent />
                        <Row k='Date de fabrication' v={state.manufactureDate} />
                        <Row k='Cycles' v={String(state.cycles)} accent />
                        <Row k='Tension' v={`${(state.voltageMv / 1000).toFixed(3)} V`} />
                        <Row k='Charge (SOC)' v={`${state.socPercent} %`} />
                        <Row k='Courant' v={`${state.currentMa} mA`} />
                        <Row k='Température' v={`${state.temperatureC.toFixed(1)} °C`} />
                        <Row k='Capacité nominale / pleine / restante' v={`${state.nominalMah} / ${state.fullChargeMah} / ${state.remainingMah} mAh`} />
                        <Row k='Firmware (matériel / logiciel)' v={`${state.hardwareVersion} / ${state.softwareVersion}`} mono />
                        <Row k='Protection' v={`0x${state.faultWord.toString(16).toUpperCase().padStart(4, '0')} — ${state.faultLabel}`} />
                        <Row k='Alertes' v={state.warnings.length ? state.warnings.join(', ') : 'aucune'} />
                    </section>

                    <section className='card'>
                        <h3>🔋 Cellules</h3>
                        <div className='cells'>
                            {state.cellsMv.map((mv, i) => (
                                <div key={i} className='cell'>
                                    <span className='n'>#{i + 1}</span>
                                    <span className='v'>{(mv / 1000).toFixed(3)} V</span>
                                </div>
                            ))}
                        </div>
                        <Row k='Max / Min / Écart' v={`${state.maxCellMv} / ${state.minCellMv} / ${state.maxCellMv - state.minCellMv} mV`} />
                        <div className='actions'><Button onClick={saveBackup} secondary>💾 Sauvegarder les registres</Button></div>
                    </section>
                </>
            )}

            {connected && (
                <>
                    <section className='card'>
                        <h3>🧹 Remise à zéro des cycles</h3>
                        <p className='muted'>Vide le journal du BMS (« Log Clear »). À faire après un changement de cellules.</p>
                        <div className='actions'><Button onClick={clearLog} disabled={busy}>Vider le journal</Button></div>
                    </section>

                    <section className='card'>
                        <h3>🏷️ ESN</h3>
                        <p className='muted'>14 caractères. Si la date reste vide, la date de fabrication actuelle est conservée.</p>
                        <input
                            placeholder='D3A0220CH001M2'
                            value={esnInput}
                            maxLength={14}
                            onChange={e => setEsnInput(e.target.value.toUpperCase())}
                        />
                        <input
                            placeholder='Date AAAAMMJJ (optionnel)'
                            value={dateInput}
                            maxLength={8}
                            onChange={e => setDateInput(e.target.value.replace(/\D/g, ''))}
                        />
                        <div className='actions'><Button onClick={writeEsn} disabled={busy}>Écrire l’ESN</Button></div>
                    </section>

                    <section className='card danger'>
                        <h3>⚠️ Power Failure</h3>
                        <p className='muted'>Efface le flag d’erreur « PF ». Ne le fais jamais sans avoir vérifié que les cellules sont saines.</p>
                        <label>
                            <input type='checkbox' checked={pfSafe} onChange={e => setPfSafe(e.target.checked)} />
                            {' '}J’ai vérifié les cellules (aucune ne dérive, aucune n’est gonflée)
                        </label>
                        <div className='actions'><Button onClick={clearPf} disabled={busy || !pfSafe} secondary>Effacer le flag PF</Button></div>
                    </section>
                </>
            )}

            <section className='card'>
                <h3>📜 Journal</h3>
                <pre>{log.length ? log.join('\n') : '—'}</pre>
            </section>

            <Styles />
        </div>
    )
}

function Row({ k, v, mono, accent }: { k: string; v: string; mono?: boolean; accent?: boolean }) {
    return (
        <div className='row'>
            <span className='k'>{k}</span>
            <span className={`v${mono ? ' mono' : ''}${accent ? ' accent' : ''}`}>{v}</span>
            <style jsx>{`
                .row { display: flex; justify-content: space-between; gap: 12px; padding: 6px 0; border-bottom: 1px solid var(--divider-color); }
                .row:last-child { border-bottom: none; }
                .k { color: var(--text-muted); flex-shrink: 0; }
                .v { text-align: right; font-weight: 500; color: var(--text-color); word-break: break-word; }
                .v.mono { font-family: Menlo, Consolas, monospace; font-size: 0.9em; }
                .v.accent { color: var(--accent-color); font-weight: 600; }
            `}</style>
        </div>
    )
}

function Styles() {
    return (
        <style jsx global>{`
            .root { width: 100%; max-width: 800px; margin: 20px auto; padding: 0 1rem; }
            .root h2 { text-align: center; margin-bottom: 8px; }
            .root .muted { color: var(--text-muted); font-size: 0.9rem; line-height: 1.5; }
            .root .actions { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; margin: 14px 0; }
            .root .card { margin: 18px 0; padding: 16px 20px; border-radius: var(--radius-section); background: var(--section-bg-color); }
            .root .card.danger { border: 1px solid var(--error-text-color); }
            .root .card h3 { margin: 0 0 10px 0; }
            .root input[type='text'], .root input:not([type]) {
                width: 100%; box-sizing: border-box; margin: 6px 0; padding: 10px 12px;
                border-radius: var(--radius-button); border: 1px solid var(--divider-color);
                background: var(--section-bg-elevated); color: var(--text-color);
                font-family: Menlo, Consolas, monospace;
            }
            .root .cells { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-bottom: 10px; }
            .root .cell { display: flex; flex-direction: column; align-items: center; padding: 8px 4px; border-radius: 8px; background: var(--section-bg-elevated); }
            .root .cell .n { color: var(--text-muted); font-size: 0.75rem; }
            .root .cell .v { font-weight: 600; font-size: 0.9rem; }
            .root pre { margin: 0; white-space: pre-wrap; font-size: 0.8rem; max-height: 240px; overflow: auto; color: var(--text-color); }
            @media (max-width: 520px) { .root .cells { grid-template-columns: repeat(2, 1fr); } }
        `}</style>
    )
}
