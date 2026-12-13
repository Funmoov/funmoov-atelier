/**
 * funmoov atelier — Banc batterie (BMS DynaPack VanMoof S3/X3)
 *
 * Parle au BMS directement via un adaptateur série USB (Web Serial API,
 * Chrome / Edge sur ordinateur), 9600 bauds 8N1. Deux protocoles sur la même
 * liaison, sans changer de réglage :
 *   - Modbus RTU (esclave 170 / 0xAA) pour lire l'état et écrire l'ESN
 *   - commandes texte (« Log Clear », « PF=0 ») envoyées sans fin de ligne
 *
 * Références : https://github.com/Knight1/vanmoof-bms (internal/modbus, internal/serial)
 * Le BMS doit être réveillé : pont TEST (ou DET + TEST selon le montage) puis
 * lecture / commande dans la seconde qui suit, il se rendort tout seul.
 */

export const BMS_BAUD = 9600
export const BMS_SLAVE_ID = 170 // 0xAA

// ----------------------------------------------------------------------------
// Modbus RTU : CRC et trames (fonctions pures, testables sans matériel)
// ----------------------------------------------------------------------------

export function crc16(bytes: ArrayLike<number>): number {
    let crc = 0xffff
    for (let i = 0; i < bytes.length; i++) {
        crc ^= bytes[i]
        for (let b = 0; b < 8; b++) {
            crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1
        }
    }
    return crc & 0xffff
}

function withCrc(body: number[]): Uint8Array {
    const crc = crc16(body)
    return Uint8Array.from([...body, crc & 0xff, crc >> 8])
}

/** Fonction 0x03 : lire `qty` registres à partir de `start`. */
export function buildReadFrame(start: number, qty: number): Uint8Array {
    return withCrc([BMS_SLAVE_ID, 0x03, start >> 8, start & 0xff, qty >> 8, qty & 0xff])
}

/** Fonction 0x10 : écrire plusieurs registres (16 bits, big-endian). */
export function buildWriteMultipleFrame(start: number, regs: number[]): Uint8Array {
    const body = [BMS_SLAVE_ID, 0x10, start >> 8, start & 0xff, regs.length >> 8, regs.length & 0xff, regs.length * 2]
    for (const r of regs) body.push((r >> 8) & 0xff, r & 0xff)
    return withCrc(body)
}

/**
 * Cherche dans un flux de texte + Modbus une réponse valide (le BMS affiche du
 * texte en même temps). Renvoie les octets de données ou null.
 */
export function findModbusResponse(
    buf: ArrayLike<number>,
    func: number,
    dataLen: number,
): { data: number[]; error?: number } | null {
    for (let i = 0; i + 4 < buf.length; i++) {
        if (buf[i] !== BMS_SLAVE_ID) continue

        // réponse d'erreur : id, func|0x80, code, crc(2)
        if (buf[i + 1] === (func | 0x80) && i + 5 <= buf.length) {
            const frame = Array.from({ length: 3 }, (_, k) => buf[i + k])
            const crc = crc16(frame)
            if (buf[i + 3] === (crc & 0xff) && buf[i + 4] === crc >> 8) {
                return { data: [], error: buf[i + 2] }
            }
        }

        if (buf[i + 1] !== func) continue
        const total = func === 0x03 ? 5 + dataLen : 8
        if (i + total > buf.length) continue
        const frame = Array.from({ length: total - 2 }, (_, k) => buf[i + k])
        const crc = crc16(frame)
        if (buf[i + total - 2] !== (crc & 0xff) || buf[i + total - 1] !== crc >> 8) continue
        if (func === 0x03 && buf[i + 2] !== dataLen) continue
        return { data: func === 0x03 ? frame.slice(3) : frame.slice(2) }
    }
    return null
}

// ----------------------------------------------------------------------------
// Décodage des registres
// ----------------------------------------------------------------------------

const REG = {
    fault: 0x02,
    temp: 0x03,
    voltage: 0x04,
    soc: 0x05,
    current: 0x06,
    hw: 0x0a,
    sw: 0x0b,
    esn: 0x0c, // 7 registres = 14 caractères ASCII
    date: 0x13, // 2 registres : [0, année, mois, jour]
    nominal: 0x15,
    fullCharge: 0x16,
    remaining: 0x17,
    absSoc: 0x18,
    cycles: 0x19,
    cell1: 0x1b, // 10 cellules
    temp1: 0x25,
    temp2: 0x26,
    mosTemp: 0x27,
    warnings: 0x28,
    maxCell: 0x29,
    minCell: 0x2a,
    balance: 0x2b,
    bootloader: 0x2c,
}

export const REGISTER_COUNT = 45 // 0x00 à 0x2C

const RUN_STATE: Record<number, string> = {
    0x0000: 'Fonctionnement normal, aucune protection active',
    0x0080: 'OVP1 : surtension cellule 1',
    0x0040: 'OVP2 : surtension cellule 2',
    0x0020: 'UVP1 : sous-tension cellule 1',
    0x0010: 'UVP2 : sous-tension cellule 2',
    0x0001: 'Protection forcée / en attente',
    0xffff: 'MOS défaillant : surintensité, fusible secondaire grillé',
    0x00c0: 'MOS défaillant : protection dure, fusible intact',
    0x0030: 'Protection récupérable',
}

const WARNINGS: Record<number, string> = {
    1: 'Surchauffe MOSFET',
    4: 'Charge faible (≤ 5 %)',
    5: 'Sous-tension cellule',
    7: 'Surtension cellule',
    9: 'Surintensité décharge',
    11: 'Surintensité charge',
    12: 'Température de charge trop basse',
    13: 'Température de charge trop haute',
    14: 'Température de décharge trop basse',
    15: 'Température de décharge trop haute',
}

export interface BmsState {
    raw: number[]
    faultWord: number
    faultLabel: string
    temperatureC: number
    voltageMv: number
    socPercent: number
    currentMa: number
    esn: string
    manufactureDate: string
    nominalMah: number
    fullChargeMah: number
    remainingMah: number
    cycles: number
    cellsMv: number[]
    maxCellMv: number
    minCellMv: number
    warnings: string[]
    hardwareVersion: string
    softwareVersion: string
}

const hex4 = (v: number) => v.toString(16).toUpperCase().padStart(4, '0')
const celsius = (v: number) => ((v > 0x7fff ? v - 0x10000 : v) - 2731) / 10

export function esnFromRegisters(regs: number[]): string {
    const bytes: number[] = []
    for (let i = REG.esn; i < REG.esn + 7; i++) bytes.push((regs[i] >> 8) & 0xff, regs[i] & 0xff)
    return bytes.filter(b => b >= 32 && b < 127).map(b => String.fromCharCode(b)).join('')
}

export function decodeState(regs: number[]): BmsState {
    const warnWord = regs[REG.warnings]
    const warnings: string[] = []
    for (let bit = 0; bit < 16; bit++) {
        if (warnWord & (1 << bit)) warnings.push(WARNINGS[bit] ?? `bit ${bit} (réservé)`)
    }
    const dateBytes = [regs[REG.date] >> 8, regs[REG.date] & 0xff, regs[REG.date + 1] >> 8, regs[REG.date + 1] & 0xff]
    const fault = regs[REG.fault]
    return {
        raw: regs,
        faultWord: fault,
        faultLabel: RUN_STATE[fault] ?? 'État non reconnu',
        temperatureC: celsius(regs[REG.temp]),
        voltageMv: regs[REG.voltage],
        socPercent: regs[REG.soc],
        currentMa: (regs[REG.current] > 0x7fff ? regs[REG.current] - 0x10000 : regs[REG.current]) * 10,
        esn: esnFromRegisters(regs),
        manufactureDate: dateBytes[1] ? `${dateBytes[3]}/${dateBytes[2]}/20${String(dateBytes[1]).padStart(2, '0')}` : '—',
        nominalMah: regs[REG.nominal],
        fullChargeMah: regs[REG.fullCharge],
        remainingMah: regs[REG.remaining],
        cycles: regs[REG.cycles],
        cellsMv: regs.slice(REG.cell1, REG.cell1 + 10),
        maxCellMv: regs[REG.maxCell],
        minCellMv: regs[REG.minCell],
        warnings,
        hardwareVersion: hex4(regs[REG.hw]),
        softwareVersion: hex4(regs[REG.sw]),
    }
}

/** 14 caractères ASCII + date [0, année, mois, jour] → 9 registres. */
export function buildEsnRegisters(esn: string, dateBytes: [number, number, number, number]): number[] {
    if (!/^[\x20-\x7e]{14}$/.test(esn)) throw new Error('L’ESN doit faire exactement 14 caractères ASCII')
    const data = [...esn].map(c => c.charCodeAt(0))
    data.push(...dateBytes)
    const regs: number[] = []
    for (let i = 0; i < 9; i++) regs.push((data[i * 2] << 8) | data[i * 2 + 1])
    return regs
}

export function dateBytesFromRegisters(regs: number[]): [number, number, number, number] {
    return [regs[REG.date] >> 8, regs[REG.date] & 0xff, regs[REG.date + 1] >> 8, regs[REG.date + 1] & 0xff]
}

export function dateBytesFromYmd(ymd: string): [number, number, number, number] {
    if (!/^\d{8}$/.test(ymd)) throw new Error('Date au format AAAAMMJJ (ex. 20220315)')
    return [0, Number(ymd.slice(2, 4)), Number(ymd.slice(4, 6)), Number(ymd.slice(6, 8))]
}

// ----------------------------------------------------------------------------
// Liaison série (Web Serial)
// ----------------------------------------------------------------------------

export function isWebSerialSupported(): boolean {
    return typeof navigator !== 'undefined' && 'serial' in navigator
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export class BmsLink {
    private port: any = null
    private reader: any = null
    private writer: any = null
    private buf: number[] = []
    private running = false

    get connected() {
        return this.port !== null
    }

    async connect(): Promise<void> {
        if (!isWebSerialSupported()) throw new Error('Web Serial non disponible : utilise Chrome ou Edge sur ordinateur')
        this.port = await (navigator as any).serial.requestPort()
        await this.port.open({ baudRate: BMS_BAUD, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' })
        this.writer = this.port.writable.getWriter()
        this.reader = this.port.readable.getReader()
        this.running = true
        this.pump()
    }

    async disconnect(): Promise<void> {
        this.running = false
        try { await this.reader?.cancel() } catch { /* ignore */ }
        try { this.reader?.releaseLock() } catch { /* ignore */ }
        try { this.writer?.releaseLock() } catch { /* ignore */ }
        try { await this.port?.close() } catch { /* ignore */ }
        this.port = this.reader = this.writer = null
    }

    private async pump() {
        while (this.running && this.reader) {
            try {
                const { value, done } = await this.reader.read()
                if (done) break
                if (value) for (const b of value as Uint8Array) this.buf.push(b)
                if (this.buf.length > 8192) this.buf.splice(0, this.buf.length - 8192)
            } catch {
                break
            }
        }
    }

    private flush() {
        this.buf = []
    }

    private async write(bytes: Uint8Array) {
        if (!this.writer) throw new Error('Non connecté')
        await this.writer.write(bytes)
    }

    private text(): string {
        return String.fromCharCode(...this.buf.filter(b => b === 10 || b === 13 || (b >= 32 && b < 127)))
    }

    /** Attend le message de démarrage « I am VanMoof … » (le BMS vient d'être réveillé). */
    async waitBanner(timeoutMs = 15000): Promise<string | null> {
        const end = Date.now() + timeoutMs
        while (Date.now() < end) {
            const t = this.text()
            const m = t.match(/I am [^\r\n]*/)
            if (m) return m[0]
            await sleep(50)
        }
        return null
    }

    /** Envoie une commande texte (sans fin de ligne, comme l’outil de référence) et renvoie la réponse. */
    async sendText(command: string, listenMs = 2500): Promise<string> {
        this.flush()
        await this.write(new TextEncoder().encode(command))
        await sleep(listenMs)
        return this.text().trim()
    }

    private async request(frame: Uint8Array, func: number, dataLen: number, timeoutMs = 3000) {
        this.flush()
        await this.write(frame)
        const end = Date.now() + timeoutMs
        while (Date.now() < end) {
            const res = findModbusResponse(this.buf, func, dataLen)
            if (res) {
                if (res.error !== undefined) throw new Error(`Erreur Modbus ${res.error}`)
                return res.data
            }
            await sleep(20)
        }
        throw new Error('Pas de réponse du BMS (est-il réveillé ? refais le pont TEST)')
    }

    async readRegisters(start = 0, qty = REGISTER_COUNT): Promise<number[]> {
        const data = await this.request(buildReadFrame(start, qty), 0x03, qty * 2)
        const regs: number[] = []
        for (let i = 0; i < qty; i++) regs.push((data[i * 2] << 8) | data[i * 2 + 1])
        return regs
    }

    async writeRegisters(start: number, regs: number[]): Promise<void> {
        await this.request(buildWriteMultipleFrame(start, regs), 0x10, 0)
    }

    /** Lecture avec nouvelles tentatives (le BMS se rendort vite). */
    async readState(attempts = 5): Promise<BmsState> {
        let lastErr: unknown
        for (let i = 0; i < attempts; i++) {
            try {
                return decodeState(await this.readRegisters())
            } catch (e) {
                lastErr = e
                await sleep(500)
            }
        }
        throw lastErr
    }

    /** Vide le journal (commande texte « Log Clear », réponse « OK », ~3 s de traitement). */
    async clearLog(): Promise<string> {
        const reply = await this.sendText('Log Clear', 2500)
        await sleep(3000)
        return reply
    }

    /** Efface les Power Failure (« PF=0 »). À ne faire que si les cellules sont saines. */
    async clearPowerFailure(): Promise<string> {
        return this.sendText('PF=0', 2500)
    }

    /**
     * Écrit l'ESN (14 caractères) dans les registres 0x0C à 0x14, en gardant la
     * date de fabrication déjà présente sauf si une date est fournie.
     * Relit ensuite et renvoie l'ESN lu.
     */
    async writeEsn(esn: string, ymd?: string): Promise<string> {
        const before = await this.readRegisters()
        const date = ymd ? dateBytesFromYmd(ymd) : dateBytesFromRegisters(before)
        const regs = buildEsnRegisters(esn, date)
        await this.writeRegisters(REG.esn, regs)
        await sleep(500)
        const after = await this.readRegisters()
        return esnFromRegisters(after)
    }
}
