import { canManageServer } from '../shared/domain.js';
import { createHash, randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assert, baseRecord, object, onlyKeys, text, parseRule, parseSettings, CAPABILITIES, ADMIN_ONLY, DEFAULT_SETTINGS, type Authority, type RecordBase, type ReferenceImage, type Rule, type Group, type RoleGrant, type Settings } from '../shared/domain.js';
import { parseContent, CONTENT_VERSION } from '../shared/content.js';
import { getJevModel, jevModelSupportsPrimitive } from '../shared/jev-models.js';
import { MULTIMODAL_LIMITS, type RuleExemplar } from '../shared/multimodal.js';
import { PACK_FORMAT, PACK_FORMAT_V2, PACK_LIMITS, V2_POLICY_SETTING_KEYS, detectComponentV2Features, detectPackV2Features, detectPolicyV2Features, isPackFormat, type Pack, type PackComponent, type PackFormat, type PackKind, type PackSelection, type ImportOptions, type PackPreview } from '../shared/packs.js';
import { normalize, NORMALIZATION_HASH_VERSION, type NormalizedImage } from './images.js';
import { canonicalJson } from '../shared/canonical.js';
import type { Store } from './store.js';
import type { Services } from './services.js';
// A purpose-separated MAC shared by replicas, without persisting uploaded files.
export const canonical = canonicalJson;
export const packHash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');
export const packDigest = (p: Pack) => packHash({ ...p, evidence: [] });
const normalizeCapabilities = (caps: readonly string[]) => [...new Set(caps)].sort();
interface CanonicalJpegHuffTable {
    minCode: Int32Array;
    maxCode: Int32Array;
    valPtr: Int32Array;
    symbols: Uint8Array;
}
interface ParsedCanonicalJpeg {
    app0: Buffer | null;
    dqts: Map<number, Buffer>;
    dhts: Map<number, CanonicalJpegHuffTable>;
    sof0: Buffer;
    sos: Buffer;
    scanStart: number;
}
function parseCanonicalJpegHeaders(buf: Buffer, buildTables: boolean): ParsedCanonicalJpeg | null {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8)
        return null;
    if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9)
        return null;
    let i = 2;
    const dqts = new Map<number, Buffer>();
    const dhts = new Map<number, CanonicalJpegHuffTable>();
    let app0: Buffer | null = null;
    let sof0: Buffer | null = null;
    let sos: Buffer | null = null;
    let scanStart = -1;
    while (i < buf.length) {
        if (buf[i] !== 0xff || i + 1 >= buf.length)
            return null;
        const m = buf[i + 1]!;
        // Forbid 0xFF marker stuffing / padding between header segments.
        if (m === 0xff || m === 0x00)
            return null;
        i += 2;
        if (i + 2 > buf.length)
            return null;
        const len = buf.readUInt16BE(i);
        if (len < 2 || i + len > buf.length)
            return null;
        const seg = buf.subarray(i + 2, i + len);
        i += len;
        if (m === 0xe0) {
            if (app0 !== null)
                return null;
            app0 = seg;
        }
        else if (m === 0xdb) {
            let p = 0;
            while (p < seg.length) {
                const pqTq = seg[p++]!;
                const pq = pqTq >> 4, tq = pqTq & 0x0f;
                if (pq !== 0 || tq > 3 || p + 64 > seg.length || dqts.has(tq))
                    return null;
                dqts.set(tq, seg.subarray(p, p + 64));
                p += 64;
            }
            if (p !== seg.length)
                return null;
        }
        else if (m === 0xc0) {
            if (sof0 !== null || seg.length !== 15)
                return null;
            const precision = seg[0]!, height = seg.readUInt16BE(1), width = seg.readUInt16BE(3), comps = seg[5]!;
            if (precision !== 8 || width !== 768 || height !== 768 || comps !== 3)
                return null;
            sof0 = seg;
        }
        else if (m === 0xc4) {
            let p = 0;
            while (p < seg.length) {
                if (p + 17 > seg.length)
                    return null;
                const tcTh = seg[p++]!;
                const tc = tcTh >> 4, th = tcTh & 0x0f;
                if ((tc !== 0 && tc !== 1) || (th !== 0 && th !== 1))
                    return null;
                const key = (tc << 4) | th;
                if (dhts.has(key))
                    return null;
                const counts = seg.subarray(p, p + 16);
                p += 16;
                let total = 0;
                for (let b = 0; b < 16; b++)
                    total += counts[b]!;
                if (total === 0 || total > (tc === 0 ? 12 : 162) || p + total > seg.length)
                    return null;
                const symbols = seg.subarray(p, p + total);
                p += total;
                if (buildTables) {
                    const minCode = new Int32Array(17);
                    const maxCode = new Int32Array(17).fill(-1);
                    const valPtr = new Int32Array(17);
                    const seen = new Set<number>();
                    let code = 0, symIdx = 0;
                    for (let bits = 1; bits <= 16; bits++) {
                        const cnt = counts[bits - 1]!;
                        if (cnt > 0) {
                            minCode[bits] = code;
                            valPtr[bits] = symIdx;
                            for (let c = 0; c < cnt; c++) {
                                const sym = symbols[symIdx++]!;
                                if (seen.has(sym))
                                    return null;
                                if (tc === 0) {
                                    if (sym > 11)
                                        return null;
                                }
                                else {
                                    const size = sym & 0x0f;
                                    if (sym !== 0x00 && sym !== 0xf0 && (size < 1 || size > 10))
                                        return null;
                                }
                                seen.add(sym);
                                if (code >= (1 << bits) - 1)
                                    return null;
                                code++;
                            }
                            maxCode[bits] = code - 1;
                        }
                        code <<= 1;
                    }
                    dhts.set(key, { minCode, maxCode, valPtr, symbols });
                }
                else {
                    dhts.set(key, { minCode: new Int32Array(0), maxCode: new Int32Array(0), valPtr: new Int32Array(0), symbols });
                }
            }
            if (p !== seg.length)
                return null;
        }
        else if (m === 0xda) {
            if (sof0 === null || seg.length !== 10)
                return null;
            if (seg[0] !== 3 || seg[7] !== 0 || seg[8] !== 63 || seg[9] !== 0)
                return null;
            sos = seg;
            scanStart = i;
            break;
        }
        else {
            // Reject COM (0xFE), APP1..15 (EXIF/ICC/IPTC/XMP), SOF2 progressive (0xC2), DRI, etc.
            return null;
        }
    }
    if (!sof0 || !sos || scanStart < 0 || dqts.size < 1 || dhts.size < 2)
        return null;
    return { app0, dqts, dhts, sof0, sos, scanStart };
}
function canonicalJpegMatches(candidate: ParsedCanonicalJpeg, reference: ParsedCanonicalJpeg): boolean {
    if ((candidate.app0 === null) !== (reference.app0 === null))
        return false;
    if (candidate.app0 && reference.app0 && !candidate.app0.equals(reference.app0))
        return false;
    if (!candidate.sof0.equals(reference.sof0) || !candidate.sos.equals(reference.sos))
        return false;
    if (candidate.dqts.size !== reference.dqts.size || candidate.dhts.size !== reference.dhts.size)
        return false;
    for (const [tq, refTable] of reference.dqts) {
        const candTable = candidate.dqts.get(tq);
        if (!candTable || !candTable.equals(refTable))
            return false;
    }
    return true;
}
function verifyCanonicalJpegScan(buf: Buffer, parsed: ParsedCanonicalJpeg): boolean {
    const compInfo = new Map<number, { h: number; v: number }>();
    let maxH = 0, maxV = 0;
    for (let c = 0; c < 3; c++) {
        const cid = parsed.sof0[6 + c * 3]!, hv = parsed.sof0[7 + c * 3]!;
        const h = hv >> 4, v = hv & 0x0f;
        if (h < 1 || h > 4 || v < 1 || v > 4)
            return false;
        if (h > maxH)
            maxH = h;
        if (v > maxV)
            maxV = v;
        compInfo.set(cid, { h, v });
    }
    const blockTables: [CanonicalJpegHuffTable, CanonicalJpegHuffTable][] = [];
    for (let c = 0; c < 3; c++) {
        const cs = parsed.sos[1 + c * 2]!, tdTa = parsed.sos[2 + c * 2]!;
        const info = compInfo.get(cs);
        const dcT = parsed.dhts.get(tdTa >> 4);
        const acT = parsed.dhts.get(0x10 | (tdTa & 0x0f));
        if (!info || !dcT || !acT)
            return false;
        for (let n = 0; n < info.h * info.v; n++)
            blockTables.push([dcT, acT]);
    }
    const mcus = Math.ceil(768 / (8 * maxH)) * Math.ceil(768 / (8 * maxV));
    let pos = parsed.scanStart, bitBuf = 0, bitCount = 0;
    const fillByte = () => {
        if (pos >= buf.length)
            return false;
        const b = buf[pos++]!;
        if (b === 0xff) {
            if (pos >= buf.length || buf[pos] !== 0x00)
                return false;
            pos++;
        }
        bitBuf = (bitBuf << 8) | b;
        bitCount += 8;
        return true;
    };
    const skipBits = (n: number) => {
        while (bitCount < n)
            if (!fillByte())
                return false;
        bitCount -= n;
        bitBuf &= (1 << bitCount) - 1;
        return true;
    };
    const decodeHuff = (t: CanonicalJpegHuffTable) => {
        let code = 0;
        for (let bits = 1; bits <= 16; bits++) {
            if (bitCount === 0 && !fillByte())
                return -1;
            bitCount--;
            code = (code << 1) | ((bitBuf >> bitCount) & 1);
            bitBuf &= (1 << bitCount) - 1;
            if (code >= t.minCode[bits]! && code <= t.maxCode[bits]!)
                return t.symbols[t.valPtr[bits]! + (code - t.minCode[bits]!)]!;
        }
        return -1;
    };
    for (let mcu = 0; mcu < mcus; mcu++) {
        for (let b = 0; b < blockTables.length; b++) {
            const [dcT, acT] = blockTables[b]!;
            const s = decodeHuff(dcT);
            if (s < 0 || s > 11)
                return false;
            if (s > 0 && !skipBits(s))
                return false;
            for (let k = 1; k < 64;) {
                const rs = decodeHuff(acT);
                if (rs < 0)
                    return false;
                if (rs === 0x00)
                    break;
                const run = rs >> 4, size = rs & 0x0f;
                if (size === 0) {
                    if (run !== 15)
                        return false;
                    k += 16;
                    if (k > 64)
                        return false;
                }
                else {
                    if (size > 10)
                        return false;
                    k += run + 1;
                    if (k > 64)
                        return false;
                    if (!skipBits(size))
                        return false;
                }
            }
        }
    }
    if (bitCount > 0 && bitBuf !== (1 << bitCount) - 1)
        return false;
    // Entropy scan must end immediately at EOI (FF D9) with zero trailing bytes.
    return pos + 2 === buf.length && buf[pos] === 0xff && buf[pos + 1] === 0xd9;
}
const portable = (id: string) => 'c-' + packHash(id).slice(0, 32);
const validId = (s: unknown): s is string => typeof s === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(s);
const validPackId = (s: unknown): s is string => typeof s === 'string' && s.length <= 80 && /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/.test(s);
const validDependency = (s: unknown, allowImagePrefix: boolean): s is string => validId(s) || (allowImagePrefix && typeof s === 'string' && s.startsWith('image:') && validId(s.slice(6)));
const dependencyTarget = (dep: string): string => dep.startsWith('image:') ? dep.slice(6) : dep;
const CHOICE_REVIEW_PREFIX = 'choice_review:';
const kinds: PackKind[] = ['groups', 'images', 'definitions', 'rules'];
function validateModelSettings(settings: Settings) {
    if (settings.boxLocalizationEnabled === true)
        assert(jevModelSupportsPrimitive(settings.model, 'box'), 'box_localization_unsupported_by_model');
    if (settings.longContextEnabled === true) {
        const spec = getJevModel(settings.model);
        assert(spec !== null && spec.supportsLongContext && (spec.longContextTokens ?? 0) > spec.perRequestContext, 'jev_long_context_unsupported');
    }
}
function policyReferencedBindings(policy: NonNullable<Pack['policy']>): Set<string> {
    const refs = new Set<string>();
    const s = policy.settings;
    for (const k of ['channels', 'excludedChannels', 'exemptRoles'] as const)
        for (const id of s[k] ?? [])
            refs.add(id);
    if (s.logChannel)
        refs.add(s.logChannel);
    for (const g of policy.grants)
        refs.add(g.role);
    return refs;
}
function choiceReviewBindingIds(pack: Pack): Set<string> {
    const refs = new Set<string>();
    for (const c of pack.components) {
        if (c.kind !== 'rules' || c.value.type !== 'choice' || !Array.isArray(c.value.choice?.categories))
            continue;
        for (const cat of c.value.choice.categories)
            if (typeof cat?.reviewChannelId === 'string')
                refs.add(cat.reviewChannelId);
    }
    return refs;
}
function lookupMapping(mappings: Record<string, string> | undefined, key: string): string | undefined {
    return mappings && Object.hasOwn(mappings, key) ? mappings[key] : undefined;
}
function resolveChoiceReviewMapping(binding: { id: string; purpose: string }, mappings?: Record<string, string>): string | undefined {
    const byId = lookupMapping(mappings, binding.id);
    const byPurpose = lookupMapping(mappings, binding.purpose);
    if (byId !== undefined && byPurpose !== undefined)
        assert(byId === byPurpose, 'invalid_mapping');
    return byId ?? byPurpose;
}
function unmappedChoiceReviewCount(pack: Pack, mappings?: Record<string, string>): number {
    const bindingsById = new Map((pack.policy?.bindings ?? []).map(b => [b.id, b]));
    let count = 0;
    for (const c of pack.components) {
        if (c.kind !== 'rules' || c.value.type !== 'choice' || !Array.isArray(c.value.choice?.categories))
            continue;
        for (const cat of c.value.choice.categories) {
            if (typeof cat?.reviewChannelId !== 'string')
                continue;
            const b = bindingsById.get(cat.reviewChannelId);
            const mapped = b ? resolveChoiceReviewMapping(b, mappings) : lookupMapping(mappings, cat.reviewChannelId);
            if (!mapped)
                count++;
        }
    }
    return count;
}
function buildAppliedSettings(packPolicy: NonNullable<Pack['policy']>, destination: Settings, mappings: Record<string, string>): Settings {
    const s: any = { ...packPolicy.settings };
    for (const k of ['channels', 'excludedChannels', 'exemptRoles'] as const)
        s[k] = (s[k] as string[]).map((id: string) => lookupMapping(mappings, id));
    s.logChannel = s.logChannel ? lookupMapping(mappings, s.logChannel) : null;
    s.enforcement = false;
    s.highImpactEnabled = false;
    s.textStartersInstalled = destination.textStartersInstalled;
    s.onboardingStarters = destination.onboardingStarters;
    const next = parseSettings(s, destination);
    validateModelSettings(next);
    return next;
}
type Saved = RecordBase & {
    name: string;
    content?: unknown;
    packOrigin?: {
        pack: string;
        component: string;
        digest: string;
        baseline: string;
    };
};
type Receipt = RecordBase & {
    pack: string;
    versions: string[];
    components: Record<string, string>;
    baselines?: Record<string, string>;
    evidence?: Pack['evidence'];
    importedDigest?: string;
    policyBaseline?: string;
    sourceChanged?: boolean;
    provenance?: Pack['provenance'];
};
function policyValue(record: any) { const { id, guildId, revision, createdAt, updatedAt, packOrigin, ...value } = record; return value; }
function ruleValue(record: Rule) { const { approval, ...value } = policyValue(record); return value; }
async function snapshot(tx: Store, guild: string) {
    const records: Record<string, RecordBase[]> = {};
    for(const kind of [...kinds,'grants' as const,'packs' as const]) records[kind]=(await tx.all(kind,guild)).sort((a,b)=>a.id.localeCompare(b.id));
    return { settings: await tx.getSettings(guild), records };
}
export async function exportPack(services: Services, guild: string, selection: PackSelection, actor = 'system'): Promise<Pack> {
    assert(selection.complete === undefined || typeof selection.complete === 'boolean', 'invalid_selection');
    assert(selection.format === undefined || isPackFormat(selection.format), 'unsupported_pack_version');
    return services.store.withGuild(guild, async (tx) => {
        const snap = await snapshot(tx, guild), rows = snap.records;
        const byId = new Map<string, {
            kind: PackKind;
            row: any;
        }>();
        for (const kind of kinds)
            for (const row of rows[kind]!)
                byId.set(row.id, { kind, row });
        const selected = new Set<string>();
        const expandedGroups = new Set<string>();
        const add = (kind: PackKind, id: string, includeMembers = true) => {
            const entry = byId.get(id);
            assert(entry && entry.kind === kind, 'pack_component_not_found');
            if (selected.has(id)) {
                if(kind==='groups' && includeMembers && !expandedGroups.has(id)) {
                    expandedGroups.add(id);
                    for(const image of rows.images as ReferenceImage[]) if(image.groupId===id) add('images',image.id);
                }
                return;
            }
            selected.add(id);
            const r = entry.row;
            if (r.groupId)
                add('groups', r.groupId,kind==='rules' && r.type==='group');
            if (r.referenceId)
                add('images', r.referenceId);
            if (kind === 'rules' && Array.isArray(r.exemplars))
                for (const ex of r.exemplars as RuleExemplar[])
                    add('images', ex.imageId);
            if(kind==='groups' && includeMembers) expandedGroups.add(id);
            if (kind === 'groups' && includeMembers || kind === 'rules' && r.type === 'group')
                for (const image of rows.images as ReferenceImage[])
                    if (image.groupId === (kind === 'groups' ? id : r.groupId))
                        add('images', image.id);
            if (kind === 'rules' && r.type === 'any_match')
                for (const image of rows.images!)
                    add('images', image.id);
        };
        if (selection.complete)
            for (const [id, e] of byId)
                add(e.kind, id);
        else {
            assert(Array.isArray(selection.components) && selection.components.length > 0 && selection.components.length <= PACK_LIMITS.components, 'select_pack_components');
            for (const s of selection.components)
                add(s.kind, s.id);
        }
        const settings = structuredClone(snap.settings.value), bindings: NonNullable<Pack['policy']>['bindings'] = [], grants: NonNullable<Pack['policy']>['grants'] = [];
        const binding = (id: string, kind: 'channel' | 'role', purpose: string) => { const key = kind + '-' + portable(id); if (!bindings.some(b => b.id === key))
            bindings.push({ id: key, kind, purpose }); return key; };
        const policy: Partial<Settings> = settings;
        // Seed markers describe local history, not portable policy.
        delete policy.textStartersInstalled;
        delete policy.onboardingStarters;
        for (const field of ['channels', 'excludedChannels', 'exemptRoles'] as const)
            policy[field] = settings[field].map(id => binding(id, field === 'exemptRoles' ? 'role' : 'channel', field));
        policy.logChannel = settings.logChannel ? binding(settings.logChannel, 'channel', 'logChannel') : null;
        if (selection.complete)
            for (const grant of rows.grants as RoleGrant[])
                grants.push({ role: binding(grant.roleId, 'role', 'delegated permissions'), capabilities: normalizeCapabilities(grant.capabilities) });
        const assets: Pack['assets'] = [], components: PackComponent[] = [];
        for (const id of selected) {
            const { kind, row } = byId.get(id)!, deps: string[] = [];
            const portableId = portable(id);
            let value: Record<string, any>;
            if (kind === 'images') {
                const bytes = await services.objects.get(guild, row.objectKey), sha256 = createHash('sha256').update(bytes).digest('hex');
                assert(sha256 === row.sha256 && bytes.length === row.bytes, 'source_asset_integrity_failure');
                const asset = 'asset-' + sha256;
                if (!assets.some(a => a.id === asset))
                    assets.push({ id: asset, sha256, base64: bytes.toString('base64'), ...(row.hashVersion === NORMALIZATION_HASH_VERSION ? { normalized: row.hashVersion } : {}) });
                value = { enabled: row.enabled, groupId: row.groupId ? portable(row.groupId) : null, asset };
            }
            else if (kind === 'rules') {
                value = structuredClone(ruleValue(row));
                delete value.name;
                if (value.groupId)
                    value.groupId = portable(value.groupId);
                if (value.referenceId)
                    value.referenceId = portable(value.referenceId);
                if (value.type === 'choice' && value.choice && Array.isArray(value.choice.categories)) {
                    for (const cat of value.choice.categories) {
                        if (cat.reviewChannelId) {
                            const purpose = `${CHOICE_REVIEW_PREFIX}${portableId}:${cat.key}`;
                            const key = 'channel-' + portable(`${CHOICE_REVIEW_PREFIX}${id}:${cat.key}`);
                            if (!bindings.some(b => b.id === key))
                                bindings.push({ id: key, kind: 'channel', purpose });
                            cat.reviewChannelId = key;
                        }
                    }
                }
                if (Array.isArray(value.exemplars) && value.exemplars.length > 0) {
                    value.exemplars = (value.exemplars as RuleExemplar[]).map(ex => {
                        const portableImageId = portable(ex.imageId);
                        deps.push(`image:${portableImageId}`);
                        return {
                            imageId: portableImageId,
                            label: ex.label,
                            ...(ex.note !== undefined ? { note: ex.note } : {}),
                        };
                    });
                }
                else {
                    delete value.exemplars;
                }
            }
            else
                value = kind === 'definitions' ? { content: parseContent(row.content) } : {};
            if (value.groupId)
                deps.push(value.groupId);
            if (value.referenceId)
                deps.push(value.referenceId);
            if (kind === 'rules' && ['group', 'any_match'].includes(row.type))
                for (const image of rows.images as ReferenceImage[])
                    if (selected.has(image.id) && (row.type === 'any_match' || image.groupId === row.groupId))
                        deps.push(portable(image.id));
            components.push({ id: portableId, kind, name: row.name, dependencies: [...new Set(deps)].sort(), value });
        }
        const componentV2Features = detectComponentV2Features(components);
        const policyV2Features = detectPolicyV2Features(policy);
        let format: PackFormat;
        if (selection.format !== undefined) {
            if (selection.format === PACK_FORMAT)
                assert(componentV2Features.length === 0, 'pack_v2_format_required');
            format = selection.format;
        }
        else {
            format = componentV2Features.length > 0 || policyV2Features.length > 0 ? PACK_FORMAT_V2 : PACK_FORMAT;
        }
        if (format === PACK_FORMAT) {
            for (const key of V2_POLICY_SETTING_KEYS)
                delete policy[key];
        }
        const origins = (rows.packs as Receipt[]).filter(r => Object.values(r.components).some(id => selected.has(id)));
        const source = ['Administrator export; origin declarations are untrusted', ...origins.map(r => r.pack + ': ' + (r.provenance?.source ?? 'retained import receipt')), ...[...selected].some(id => byId.get(id)?.row.createdBy === 'system-starter-references') ? ['Includes project-owner-reviewed starter scam references; source data/scams/manifest.json; review date 2026-10-17'] : []].join('; ').slice(0, 2000);
        const p: Pack = { format, id: text(selection.name ?? 'policy-' + packHash([...selected].sort()).slice(0, 24), 80), version: text(selection.version ?? '1.0.0', 40), description: selection.complete ? 'Complete portable moderation policy' : 'Selected moderation components with required dependencies', compatibility: { app: '0.1.0', schema: '004', prompt: CONTENT_VERSION, model: settings.model, normalization: NORMALIZATION_HASH_VERSION }, provenance: { source: 'Administrator export; review rights before sharing', redistribution: 'Not established by export' }, components, assets, policy: { settings: policy, bindings, grants }, evidence: [] };
        assert(validPackId(p.id), 'invalid_pack_identity');
        p.provenance.source = source;
        // Retain source evidence with its original binding. Never re-sign or
        // silently rebind an imported claim to a newly exported configuration.
        p.evidence = origins.flatMap(r => r.evidence ?? []).slice(0, 50);
        assert(assets.reduce((n, a) => n + Buffer.from(a.base64, 'base64').length, 0) <= PACK_LIMITS.expanded, 'pack_expanded_limit');
        assert(Buffer.byteLength(JSON.stringify(p)) <= PACK_LIMITS.bytes, 'pack_byte_limit');
        await services.audit(guild, actor, 'pack.exported', p.id, { digest: packDigest(p), count: components.length, format: p.format }, tx);
        return p;
    });
}
export async function validatePack(input: unknown): Promise<{
    pack: Pack;
    images: Map<string, NormalizedImage>;
}> {
    object(input);
    const queue: {
        v: any;
        depth: number;
    }[] = [{ v: input, depth: 0 }];
    let nodes = 0;
    while (queue.length) {
        const { v, depth } = queue.pop()!;
        assert(++nodes <= 100000 && depth <= 32, 'pack_structure_limit');
        if (v && typeof v === 'object')
            for (const item of Object.values(v))
                queue.push({ v: item, depth: depth + 1 });
    }
    assert(Buffer.byteLength(JSON.stringify(input)) <= PACK_LIMITS.bytes, 'pack_byte_limit');
    const p = object(input);
    onlyKeys(p, ['format', 'id', 'version', 'description', 'compatibility', 'provenance', 'components', 'assets', 'policy', 'evidence']);
    assert(isPackFormat(p.format), 'unsupported_pack_version');
    const isV2 = p.format === PACK_FORMAT_V2;
    assert(validPackId(p.id), 'invalid_pack_identity');
    text(p.version, 40);
    text(p.description, 2000);
    const compat = object(p.compatibility);
    onlyKeys(compat, ['app', 'schema', 'prompt', 'model', 'normalization']);
    assert(compat.app === '0.1.0' && compat.schema === '004' && compat.prompt === CONTENT_VERSION, 'incompatible_pack');
    text(compat.normalization, 200);
    const compatSettings = parseSettings({ model: compat.model });
    const provenance = object(p.provenance);
    onlyKeys(provenance, ['source', 'redistribution']);
    text(provenance.source, 2000);
    text(provenance.redistribution, 2000);
    assert(Array.isArray(p.assets) && p.assets.length <= PACK_LIMITS.assets && Array.isArray(p.components) && p.components.length <= PACK_LIMITS.components, 'pack_count_limit');
    const images = new Map<string, NormalizedImage>();
    let expanded = 0;
    for (const entry of p.assets) {
        const a = object(entry);
        onlyKeys(a, ['id', 'sha256', 'base64', 'normalized']);
        assert(validId(a.id) && !images.has(a.id), 'invalid_asset_id');
        assert(typeof a.base64 === 'string' && a.base64.length <= 11184812 && a.base64.length % 4 === 0, 'invalid_asset_encoding');
        const bytes = Buffer.from(a.base64, 'base64');
        assert(bytes.toString('base64') === a.base64, 'invalid_asset_encoding');
        expanded += bytes.length;
        assert(expanded <= PACK_LIMITS.expanded, 'pack_expanded_limit');
        assert(createHash('sha256').update(bytes).digest('hex') === a.sha256, 'asset_checksum_mismatch');
        let image: NormalizedImage;
        if (a.normalized === NORMALIZATION_HASH_VERSION) {
            const candidate = parseCanonicalJpegHeaders(bytes, true);
            assert(candidate, 'invalid_normalized_asset');
            const normalized = await normalize(bytes);
            const reference = parseCanonicalJpegHeaders(normalized.bytes, false);
            assert(reference && canonicalJpegMatches(candidate, reference) && verifyCanonicalJpegScan(bytes, candidate), 'invalid_normalized_asset');
            image = { bytes, sha256: a.sha256 as string, width: 768, height: 768, hashVersion: NORMALIZATION_HASH_VERSION };
        }
        else {
            assert(a.normalized === undefined || typeof a.normalized === 'string' && a.normalized.length <= 200, 'invalid_normalization_version');
            image = await normalize(bytes);
        }
        images.set(a.id, image);
    }
    const components = p.components as PackComponent[], ids = new Map<string, PackComponent>();
    for (const entry of components) {
        const c = object(entry);
        onlyKeys(c, ['id', 'kind', 'name', 'dependencies', 'value']);
        assert(validId(c.id) && !ids.has(c.id) && kinds.includes(c.kind as PackKind), 'invalid_component');
        text(c.name);
        assert(Array.isArray(c.dependencies) && c.dependencies.length <= 600, 'invalid_dependencies');
        object(c.value);
        if (!isV2) {
            if (c.dependencies.some(d => typeof d === 'string' && d.startsWith('image:')))
                assert(false, 'pack_v2_format_required');
            if (c.kind === 'rules') {
                const v = c.value as Record<string, unknown>;
                const usesV2Component =
                    v.type === 'score'
                    || v.type === 'choice'
                    || v.score !== undefined
                    || v.choice !== undefined
                    || v.localize === true
                    || (v.confidenceGate !== undefined && v.confidenceGate !== null)
                    || (Array.isArray(v.exemplars) && v.exemplars.length > 0);
                assert(!usesV2Component, 'pack_v2_format_required');
            }
        }
        assert(c.dependencies.every(d => validDependency(d, isV2)), 'invalid_dependencies');
        ids.set(c.id, entry);
    }
    const policyBindings = new Map<string, { kind: 'channel' | 'role'; purpose: string }>();
    if (p.policy !== null) {
        const policy = object(p.policy);
        onlyKeys(policy, ['settings', 'bindings', 'grants']);
        assert(Array.isArray(policy.bindings) && policy.bindings.length <= 1000 && Array.isArray(policy.grants) && policy.grants.length <= 250, 'invalid_policy_bindings');
        for (const raw of policy.bindings) {
            const b = object(raw);
            onlyKeys(b, ['id', 'kind', 'purpose']);
            assert(validId(b.id) && !policyBindings.has(b.id) && ['channel', 'role'].includes(b.kind as string), 'invalid_binding');
            const purpose = text(b.purpose, 200);
            if (purpose.startsWith(CHOICE_REVIEW_PREFIX)) {
                assert(isV2, 'pack_v2_format_required');
                assert(b.kind === 'channel', 'invalid_binding');
            }
            policyBindings.set(b.id, { kind: b.kind as 'channel' | 'role', purpose });
        }
        const s = object(policy.settings), mapped = { ...s };
        assert(!('textStartersInstalled' in s) && !('onboardingStarters' in s), 'starter_marker_not_portable');
        for (const k of ['channels', 'excludedChannels', 'exemptRoles']) {
            assert(Array.isArray(s[k]) && s[k].length <= 250 && s[k].every((id: any) => policyBindings.get(id)?.kind === (k === 'exemptRoles' ? 'role' : 'channel')), 'invalid_policy_binding');
            mapped[k] = [];
        }
        assert(s.logChannel === null || policyBindings.get(s.logChannel as string)?.kind === 'channel', 'invalid_policy_binding');
        mapped.logChannel = null;
        if (!isV2)
            assert(detectPolicyV2Features(mapped as Partial<Settings>).length === 0, 'pack_v2_format_required');
        const parsedPolicySettings = parseSettings(mapped, { ...DEFAULT_SETTINGS, model: compatSettings.model });
        validateModelSettings(parsedPolicySettings);
        const grantRoles = new Set<string>();
        for (const raw of policy.grants) {
            const g = object(raw);
            onlyKeys(g, ['role', 'capabilities']);
            assert(policyBindings.get(g.role as string)?.kind === 'role' && Array.isArray(g.capabilities) && g.capabilities.length <= CAPABILITIES.length && g.capabilities.every(c => CAPABILITIES.includes(c) && !ADMIN_ONLY.includes(c)), 'invalid_grant');
            assert(!grantRoles.has(g.role as string), 'duplicate_role_grant');
            grantRoles.add(g.role as string);
        }
    }
    const fake = '11111111-1111-4111-8111-111111111111';
    for (const c of components) {
        assert(c.dependencies.every(d => ids.has(dependencyTarget(d))), 'dangling_dependency');
        for (const d of c.dependencies)
            if (d.startsWith('image:'))
                assert(ids.get(dependencyTarget(d))?.kind === 'images', 'dangling_dependency');
        const v = c.value;
        const dependency = (id: any, kind: PackKind) => { assert(id === null || validId(id) && ids.get(id)?.kind === kind && c.dependencies.includes(id), 'missing_required_dependency'); };
        if (c.kind === 'groups')
            onlyKeys(v, []);
        if (c.kind === 'definitions') {
            onlyKeys(v, ['content']);
            parseContent(v.content);
        }
        if (c.kind === 'images') {
            onlyKeys(v, ['asset', 'enabled', 'groupId']);
            assert(images.has(v.asset) && typeof v.enabled === 'boolean', 'invalid_image_component');
            dependency(v.groupId, 'groups');
        }
        const exemplarImageIds: string[] = [];
        if (c.kind === 'rules') {
            dependency(v.groupId, 'groups');
            dependency(v.referenceId, 'images');
            let choiceForParse: unknown = undefined;
            if (v.choice !== undefined) {
                if (v.choice && typeof v.choice === 'object' && !Array.isArray(v.choice) && Array.isArray(v.choice.categories)) {
                    const clonedChoice = structuredClone(v.choice);
                    for (const rawCat of clonedChoice.categories) {
                        if (rawCat && typeof rawCat === 'object' && !Array.isArray(rawCat) && rawCat.reviewChannelId !== undefined && rawCat.reviewChannelId !== null) {
                            assert(typeof rawCat.reviewChannelId === 'string' && policyBindings.get(rawCat.reviewChannelId)?.kind === 'channel', 'invalid_policy_binding');
                            rawCat.reviewChannelId = null;
                        }
                    }
                    choiceForParse = clonedChoice;
                }
                else {
                    choiceForParse = v.choice;
                }
            }
            let exemplarsForParse: unknown = undefined;
            if (v.exemplars !== undefined) {
                assert(Array.isArray(v.exemplars), 'invalid_rule_exemplars');
                assert(v.exemplars.length <= MULTIMODAL_LIMITS.maxExemplars, 'rule_exemplars_limit');
                const fakeByPortable = new Map<string, string>();
                const mappedExemplars: Record<string, unknown>[] = [];
                for (const rawEx of v.exemplars) {
                    const ex = object(rawEx);
                    onlyKeys(ex, ['imageId', 'label', 'note']);
                    assert(validId(ex.imageId) && ids.get(ex.imageId)?.kind === 'images', 'missing_required_dependency');
                    assert(c.dependencies.includes(`image:${ex.imageId}`) || c.dependencies.includes(ex.imageId), 'missing_required_dependency');
                    exemplarImageIds.push(ex.imageId);
                    let fakeId = fakeByPortable.get(ex.imageId);
                    if (!fakeId) {
                        fakeId = `11111111-1111-4111-8111-${String(fakeByPortable.size + 1).padStart(12, '0')}`;
                        fakeByPortable.set(ex.imageId, fakeId);
                    }
                    mappedExemplars.push({ ...ex, imageId: fakeId });
                }
                exemplarsForParse = mappedExemplars;
            }
            parseRule({
                ...v,
                name: c.name,
                groupId: v.groupId ? fake : null,
                referenceId: v.referenceId ? fake : null,
                ...(choiceForParse !== undefined ? { choice: choiceForParse } : {}),
                ...(exemplarsForParse !== undefined ? { exemplars: exemplarsForParse } : {}),
            });
            if (v.type === 'group' || v.type === 'any_match')
                for (const image of components.filter(i => i.kind === 'images' && (v.type === 'any_match' || i.value.groupId === v.groupId)))
                    assert(c.dependencies.includes(image.id), 'missing_required_dependency');
        }
        const nonExemplarExpected = new Set<string>(
            c.kind === 'images'
                ? [v.groupId].filter(Boolean)
                : c.kind === 'rules'
                    ? [v.referenceId, v.groupId, ...components.filter(i => i.kind === 'images' && (v.type === 'any_match' || v.type === 'group' && i.value.groupId === v.groupId)).map(i => i.id)].filter(Boolean)
                    : [],
        );
        const exemplarExpected = new Set<string>(exemplarImageIds);
        assert(
            c.dependencies.length === new Set(c.dependencies).size
            && c.dependencies.every(d => d.startsWith('image:')
                ? exemplarExpected.has(dependencyTarget(d))
                : nonExemplarExpected.has(d) || (exemplarExpected.has(d) && !c.dependencies.includes(`image:${d}`))),
            'unexpected_dependency',
        );
    }
    assert(Array.isArray(p.evidence) && p.evidence.length <= 50, 'invalid_evidence');
    for (const raw of p.evidence) {
        const e = object(raw);
        onlyKeys(e, ['kind', 'digest', 'source', 'details']);
        assert(['template', 'human_review', 'software', 'model_evaluation', 'live'].includes(e.kind as string), 'invalid_evidence_kind');
        assert(typeof e.digest === 'string' && /^[a-f0-9]{64}$/.test(e.digest), 'invalid_evidence_digest');
        text(e.source, 2000);
        assert(Buffer.byteLength(JSON.stringify(object(e.details))) <= 20000, 'evidence_limit');
    }
    return { pack: p as unknown as Pack, images };
}
function mac(services: Services, value: unknown) { return services.vault.packPreviewMac(canonical(value)); }
function verifyToken(services: Services, token: string, value: (expires: number) => unknown): boolean {
    if (typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [rawExpires, sig] = parts as [string, string];
    if (!/^\d+$/.test(rawExpires)) return false;
    const expires = Number(rawExpires);
    const now = Date.now();
    if (!Number.isSafeInteger(expires) || String(expires) !== rawExpires || expires <= now || expires > now + 10 * 60000) return false;
    return services.vault.verifyPackPreviewMac(canonical(value(expires)), sig);
}
export class Packs {
    constructor(readonly services: Services) { }
    async authority(guild: string, actor: string, verifiedAuthority?: Authority) {
        const a = verifiedAuthority && verifiedAuthority.guildId === guild && verifiedAuthority.userId === actor
            ? verifiedAuthority
            : await this.services.authority(guild, actor);
        assert(canManageServer(a), 'server_management_required', 403);
    }
    async history(guild: string, actor: string, verifiedAuthority?: Authority) {
        await this.authority(guild, actor, verifiedAuthority);
        return this.services.store.withGuild(guild, async (tx) => {
            const snap = await snapshot(tx, guild);
            return (snap.records.packs as Receipt[]).map(r => ({ id: r.pack, versions: r.versions, digest: r.importedDigest, evidence: r.evidence ?? [], status: r.sourceChanged || Object.entries(r.baselines ?? {}).some(([id, digest]) => { const row = kinds.flatMap(k => snap.records[k]!).find(x => x.id === id); return !row || packHash(policyValue(row)) !== digest; }) || r.policyBaseline && packHash(snap.settings.value) !== r.policyBaseline ? 'stale: destination differs from source or import baseline' : 'historical; untrusted; no destination approval' }));
        });
    }
    async mapping(guild: string, actor: string, pack: Pack, options: ImportOptions) {
        if (!pack.policy)
            return;
        const policyRefs = policyReferencedBindings(pack.policy);
        const choiceRefs = choiceReviewBindingIds(pack);
        const hasMappedChoiceReview = pack.policy.bindings.some(b => {
            const isChoice = choiceRefs.has(b.id) || b.purpose.startsWith(CHOICE_REVIEW_PREFIX);
            return isChoice && resolveChoiceReviewMapping(b, options.mappings) !== undefined;
        });
        if (!options.policy && !hasMappedChoiceReview)
            return;
        const meta = await this.services.discord.metadata(guild);
        for (const b of pack.policy.bindings) {
            const isChoice = choiceRefs.has(b.id) || b.purpose.startsWith(CHOICE_REVIEW_PREFIX);
            const isPolicyRequired = options.policy === true && (policyRefs.has(b.id) || !b.purpose.startsWith(CHOICE_REVIEW_PREFIX));
            const id = isChoice ? resolveChoiceReviewMapping(b, options.mappings) : lookupMapping(options.mappings, b.id);
            if (!isPolicyRequired && id === undefined)
                continue;
            assert(id && (b.kind === 'channel'
                ? meta.channels.some(row => row.id === id && (row.type === 0 || row.type === 5))
                : meta.roles.some(row => row.id === id)), 'destination_mapping_required');
            if (b.kind === 'channel') {
                await this.services.discord.assertCanReadMessage(guild, actor, id);
                await this.services.discord.assertCanReadMessage(guild, this.services.discord.botId, id);
                if (isChoice)
                    await this.services.discord.assertCanNotify?.(guild, id);
            }
        }
        if (options.policy) {
            const mappedGrantRoles = new Set<string>();
            for (const g of pack.policy.grants) {
                const targetRole = lookupMapping(options.mappings, g.role);
                assert(targetRole && !mappedGrantRoles.has(targetRole), 'duplicate_role_grant_mapping');
                mappedGrantRoles.add(targetRole);
            }
            if (pack.policy.settings.logChannel)
                await this.services.discord.assertCanNotify?.(guild, lookupMapping(options.mappings, pack.policy.settings.logChannel)!);
        }
    }
    private async plan(tx: Store, guild: string, pack: Pack, options: ImportOptions) {
        const snap = await snapshot(tx, guild), receipts = snap.records.packs as Receipt[];
        const receipt = receipts.find(r => r.pack === pack.id);
        const legacySeed = !receipts.some(r => r.pack === 'reviewed-scam-references') && ['reviewed-scam-references', 'combined-scam-setup'].includes(pack.id) && (await tx.all<any>('audit', guild)).some(r => r.event === 'starter_references.created');
        const result = pack.components.map(c => {
            const origin = (snap.records[c.kind] as Saved[]).find(r => r.packOrigin?.pack === pack.id && r.packOrigin.component === c.id);
            const prior = receipt && Object.hasOwn(receipt.components,c.id) ? receipt.components[c.id] : undefined;
            const seed = receipts.find(r => r.pack === 'reviewed-scam-references');
            const seedId = seed && Object.hasOwn(seed.components,c.id) ? seed.components[c.id] : undefined;
            let existing = origin ?? (snap.records[c.kind] as Saved[]).find(r => r.id === prior || r.id === seedId);
            if (!existing && legacySeed && c.kind === 'groups' && c.id === 'scam-references')
                existing = (snap.records.groups as Saved[]).find(r => r.name === 'Starter scams (user-reviewed)');
            // Adopt existing first-login assets by normalized digest, preserving edits/group assignment.
            if (!existing && c.kind === 'images')
                existing = (snap.records.images as unknown as ReferenceImage[]).find(r => r.sha256 === c.value.normalizedDigest) as unknown as Saved;
            const onboardingDeleted = pack.id === 'combined-scam-setup' && c.id === 'reference-rule' && snap.settings.value.onboardingStarters?.includes('image_scams');
            const deleted = !existing && (prior || seedId || legacySeed && c.kind === 'images' || onboardingDeleted);
            const baseline = origin?.packOrigin?.baseline ?? (existing && receipt?.baselines?.[existing.id]);
            const edited = existing && baseline && packHash(policyValue(existing)) !== baseline;
            const original = structuredClone(c);
            delete original.value.normalizedDigest;
            const status = deleted ? 'previously deleted' : edited ? 'locally edited' : existing ? (origin?.packOrigin?.digest === packHash(original) ? 'already imported' : 'conflict / upgrade') : 'addition';
            const explicit = options.choices && Object.hasOwn(options.choices,c.id) ? options.choices[c.id] : undefined;
            const choice = deleted && !options.restoreDeleted ? 'keep' : existing ? explicit ?? 'keep' : 'add';
            return { c, existing, status, choice };
        });
        // A missing dependency is a visible keep/skip, never an implicit restoration.
        for(const r of result) if(r.choice !== 'keep' && r.c.kind === 'rules' && r.c.value.type === 'group') {
            const group=result.find(d=>d.c.id===r.c.value.groupId)!;
            if(result.some(d=>r.c.dependencies.includes(d.c.id) && d.c.kind==='images' && d.c.value.groupId===r.c.value.groupId && d.existing && d.choice==='keep' && (d.existing as unknown as ReferenceImage).groupId !== group.existing?.id)) {
                r.choice='keep';r.status='blocked: kept reference belongs to another destination group; choose replacement explicitly';
            }
        }
        for (let pass = 0; pass < result.length; pass++) {
            let changed = false;
            for (const r of result)
                if (r.choice !== 'keep' && r.c.dependencies.some(id => { const d = result.find(d => d.c.id === dependencyTarget(id))!; return !d.existing && d.choice === 'keep'; })) {
                    r.choice = 'keep';
                    r.status = 'blocked by a previously deleted dependency';
                    changed = true;
                }
            if (!changed)
                break;
        }
        return { snap, receipt, result };
    }
    async preview(guild: string, actor: string, input: unknown, options: ImportOptions = {}, verifiedAuthority?: Authority): Promise<PackPreview> {
        await this.authority(guild, actor, verifiedAuthority);
        const { pack, images } = await validatePack(input);
        this.options(options);
        await this.mapping(guild, actor, pack, options);
        const prepared = structuredClone(pack);
        for (const c of prepared.components)
            if (c.kind === 'images')
                c.value.normalizedDigest = images.get(c.value.asset)!.sha256;
        const v2Features = detectPackV2Features(pack);
        const unmappedChoiceReviews = unmappedChoiceReviewCount(pack, options.mappings);
        return this.services.store.withGuild(guild, async (tx) => {
            const plan = await this.plan(tx, guild, prepared, options), digest = packDigest(pack), expires = Date.now() + 10 * 60000;
            if (options.policy && pack.policy)
                buildAppliedSettings(pack.policy, plan.snap.settings.value, options.mappings ?? {});
            const destModel = plan.snap.settings.value.model;
            const destModelSpec = getJevModel(destModel);
            const v2Warnings: string[] = [];
            if (unmappedChoiceReviews > 0)
                v2Warnings.push('Unmapped choice category review channels will be cleared to none on import.');
            if ((v2Features.includes('box') || pack.policy?.settings.boxLocalizationEnabled === true) && !jevModelSupportsPrimitive(destModel, 'box'))
                v2Warnings.push('Destination model does not support box localization; upgrade to jev-1.14.0 or jev-1.16.0 before enabling box localization.');
            if (pack.policy?.settings.longContextEnabled === true && !(destModelSpec?.supportsLongContext))
                v2Warnings.push('Destination model does not support 262K long-context mode; upgrade to jev-1.16.0 before enabling longContextEnabled.');
            if (v2Features.length > 0 && !options.policy)
                v2Warnings.push('Packs v2 opt-in capability settings remain off until enabled in Settings or explicitly applied with Policy.');
            const token = expires + '.' + mac(this.services, { guild, actor, digest: packHash(pack), options, snapshot: packHash(plan.snap), expires });
            return { token, digest, pack: { id: pack.id, version: pack.version, description: pack.description, format: pack.format, v2Features }, components: plan.result.map(r => ({ id: r.c.id, kind: r.c.kind, name: r.c.name, status: r.status, choice: r.choice, dependencies: r.c.dependencies })), bindings: pack.policy?.bindings ?? [], warnings: ['Imported rules require destination approval; automatic enforcement is off.', 'Evidence is an untrusted historical declaration, never destination approval.', 'Keep preserves existing records and local edits. Replacement invalidates approval.', ...(pack.policy ? ['Policy settings and delegated permissions apply only when explicitly selected and mapped. Imported global enforcement and high-impact actions stay off.'] : []), ...(pack.compatibility.normalization !== NORMALIZATION_HASH_VERSION ? ['Normalization version differs; assets will be normalized locally.'] : []), ...v2Warnings], evidence: pack.evidence.map(e => ({ kind: e.kind, status: e.digest === digest ? 'digest bound; untrusted declaration' : 'stale; configuration changed', source: e.source })), intendedRules: pack.components.filter(c => c.kind === 'rules').map(c => ({ name: c.name, policy: { ...c.value, name: c.name } as any })), intendedSettings: pack.policy?.settings ?? null, policyChanges: Object.entries(pack.policy?.settings ?? {}).filter(([k, v]) => canonical(v) !== canonical(plan.snap.settings.value[k as keyof Settings])).map(([setting, intended]) => ({ setting, destination: plan.snap.settings.value[setting as keyof Settings], intended })), grants: (pack.policy?.grants ?? []).map(g => { const role = lookupMapping(options.mappings, g.role) ?? g.role, existing = (plan.snap.records.grants as RoleGrant[]).find(r => r.roleId === role), capabilities = normalizeCapabilities(g.capabilities); return { role, capabilities, status: existing ? (canonical(normalizeCapabilities(existing.capabilities)) === canonical(capabilities) ? 'keep existing' : 'conflict: reconcile in Permissions before applying policy') : 'addition (requires explicit policy application)' }; }) };
        });
    }
    private options(o: ImportOptions) { onlyKeys(object(o), ['choices', 'mappings', 'policy', 'restoreDeleted']); if (o.choices)
        assert(Object.values(object(o.choices)).every(v => ['keep', 'replace'].includes(v as string)), 'invalid_conflict_choice'); if (o.mappings)
        assert(Object.values(object(o.mappings)).every(v => typeof v === 'string' && /^[0-9]{6,22}$/.test(v)), 'invalid_mapping'); for (const k of ['policy', 'restoreDeleted'] as const)
        assert(o[k] === undefined || typeof o[k] === 'boolean', 'invalid_option'); }
    async apply(guild: string, actor: string, input: unknown, options: ImportOptions, token: string, verifiedAuthority?: Authority) {
        await this.authority(guild, actor, verifiedAuthority);
        this.options(options);
        const { pack, images } = await validatePack(input);
        await this.mapping(guild, actor, pack, options);
        const prepared = structuredClone(pack);
        for (const c of prepared.components)
            if (c.kind === 'images')
                c.value.normalizedDigest = images.get(c.value.asset)!.sha256;
        const prePlan = await this.plan(this.services.store, guild, prepared, options);
        assert(verifyToken(this.services, token, expires => ({ guild, actor, digest: packHash(pack), options, snapshot: packHash(prePlan.snap), expires })), 'pack_preview_stale_retry', 409);
        const existingReferenced = new Set((prePlan.snap.records.images as ReferenceImage[]).map(i => i.objectKey));
        const objectKeys = new Map<string, string>();
        const createdKeys = new Set<string>();
        const objectExists = async (key: string) => {
            const root = this.services.objects.root;
            if (typeof root !== 'string' || !root || !/^[0-9]{6,22}\/[0-9a-f]{64}\.jpg$/.test(key))
                return false;
            try { await access(resolve(root, key)); return true; } catch { return false; }
        };
        try {
            // Persist normalized object files outside the guild DB transaction/lock.
            for (const r of prePlan.result) {
                if (r.c.kind !== 'images' || r.choice === 'keep')
                    continue;
                const assetId = r.c.value.asset as string;
                if (objectKeys.has(assetId))
                    continue;
                const image = images.get(assetId)!;
                const expectedKey = `${guild}/${image.sha256}.jpg`;
                const preExisting = existingReferenced.has(expectedKey) || (!createdKeys.has(expectedKey) && await objectExists(expectedKey));
                const objectKey = await this.services.objects.put(guild, image);
                if (!preExisting && !existingReferenced.has(objectKey))
                    createdKeys.add(objectKey);
                objectKeys.set(assetId, objectKey);
            }
            return await this.services.store.withGuild(guild, async (tx) => {
                const plan = await this.plan(tx, guild, prepared, options);
                assert(verifyToken(this.services, token, expires => ({ guild, actor, digest: packHash(pack), options, snapshot: packHash(plan.snap), expires })), 'pack_preview_stale_retry', 409);
                const ids = new Map(plan.result.map(r => [r.c.id, r.existing?.id ?? randomUUID()]));
                for (const r of plan.result)
                    if (r.choice !== 'keep')
                        for (const dep of r.c.dependencies) {
                            const d = plan.result.find(d => d.c.id === dependencyTarget(dep))!;
                            assert(d.existing || d.choice !== 'keep', 'dependency_was_deleted');
                        }
                let added = 0, replaced = 0, kept = 0;
                const receipt: Receipt = structuredClone(plan.receipt) ?? { ...baseRecord(guild, randomUUID()), pack: pack.id, versions: [], components: {} };
                receipt.baselines ??= {};
                const bindingsById = new Map((pack.policy?.bindings ?? []).map(b => [b.id, b]));
                for (const kind of kinds)
                    for (const r of plan.result.filter(r => r.c.kind === kind)) {
                        if (r.choice === 'keep') {
                            kept++;
                            if (r.existing) {
                                receipt.components[r.c.id] = r.existing.id;
                                receipt.baselines[r.existing.id] ??= packHash(policyValue(r.existing));
                            }
                            continue;
                        }
                        const c = r.c, old = r.existing;
                        let value: any = { ...c.value, name: c.name };
                        delete value.normalizedDigest;
                        if (kind === 'images') {
                            const image = images.get(c.value.asset)!;
                            const objectKey = objectKeys.get(c.value.asset);
                            assert(objectKey, 'pack_preview_stale_retry', 409);
                            value = { name: c.name, enabled: c.value.enabled, groupId: c.value.groupId ? ids.get(c.value.groupId) : null, objectKey, sha256: image.sha256, hashVersion: image.hashVersion, bytes: image.bytes.length, width: image.width, height: image.height, createdBy: actor };
                        }
                        if (kind === 'rules') {
                            let remappedChoice: unknown = undefined;
                            if (c.value.choice !== undefined) {
                                const clonedChoice = structuredClone(c.value.choice);
                                if (Array.isArray(clonedChoice?.categories)) {
                                    for (const cat of clonedChoice.categories) {
                                        if (typeof cat?.reviewChannelId === 'string') {
                                            const binding = bindingsById.get(cat.reviewChannelId);
                                            const mappedChannel = binding
                                                ? resolveChoiceReviewMapping(binding, options.mappings)
                                                : lookupMapping(options.mappings, cat.reviewChannelId);
                                            cat.reviewChannelId = mappedChannel ?? null;
                                        }
                                        else {
                                            cat.reviewChannelId = null;
                                        }
                                    }
                                }
                                remappedChoice = clonedChoice;
                            }
                            let remappedExemplars: RuleExemplar[] | undefined = undefined;
                            if (Array.isArray(c.value.exemplars)) {
                                remappedExemplars = (c.value.exemplars as RuleExemplar[]).map(ex => {
                                    const targetImageId = ids.get(ex.imageId);
                                    assert(targetImageId, 'missing_required_dependency');
                                    return {
                                        imageId: targetImageId,
                                        label: ex.label,
                                        ...(ex.note !== undefined ? { note: ex.note } : {}),
                                    };
                                });
                            }
                            value = {
                                ...parseRule({
                                    ...c.value,
                                    name: c.name,
                                    groupId: c.value.groupId ? ids.get(c.value.groupId) : null,
                                    referenceId: c.value.referenceId ? ids.get(c.value.referenceId) : null,
                                    ...(remappedChoice !== undefined ? { choice: remappedChoice } : {}),
                                    ...(remappedExemplars !== undefined ? { exemplars: remappedExemplars } : {}),
                                    automatic: false,
                                    enabled: false,
                                }),
                                approval: null,
                            };
                        }
                        const row = { ...baseRecord(guild, ids.get(c.id)!), createdAt: old?.createdAt ?? new Date().toISOString(), ...value, revision: (old?.revision ?? 0) + 1, updatedAt: new Date().toISOString() };
                        row.packOrigin = { pack: pack.id, component: c.id, digest: packHash(pack.components.find(p => p.id === c.id)), baseline: packHash(policyValue(row)) };
                        await tx.put(kind, row, old?.revision ?? 0);
                        receipt.components[c.id] = row.id;
                        receipt.baselines[row.id] = packHash(policyValue(row));
                        old ? replaced++ : added++;
                    }
                for (const kind of kinds)
                    assert((await tx.all(kind, guild)).length <= (kind === 'groups' ? 100 : 250), 'destination_component_limit');
                if (options.policy && pack.policy) {
                    const map = options.mappings ?? {};
                    const nextSettings = buildAppliedSettings(pack.policy, plan.snap.settings.value, map);
                    await tx.putSettings(guild, nextSettings, plan.snap.settings.revision);
                    const appliedGrantRoles = new Set<string>();
                    for (const g of pack.policy.grants) {
                        const roleId = lookupMapping(map, g.role);
                        assert(roleId && !appliedGrantRoles.has(roleId), 'duplicate_role_grant_mapping');
                        appliedGrantRoles.add(roleId);
                        const capabilities = normalizeCapabilities(g.capabilities);
                        const existing = (plan.snap.records.grants as RoleGrant[]).find(r => r.roleId === roleId);
                        assert(!existing || canonical(normalizeCapabilities(existing.capabilities)) === canonical(capabilities), 'grant_conflict_keep_destination');
                        if (!existing)
                            await tx.put('grants', { ...baseRecord(guild, randomUUID()), roleId, capabilities }, 0);
                    }
                }
                else { // Advance the seed tombstone, even for a prompt-only import.
                    await tx.putSettings(guild, plan.snap.settings.value, plan.snap.settings.revision);
                }
                receipt.versions = [...new Set([...receipt.versions, pack.version])].slice(-100);
                receipt.revision = (plan.receipt?.revision ?? 0) + 1;
                receipt.evidence = pack.evidence;
                receipt.importedDigest = packDigest(pack);
                receipt.provenance = pack.provenance;
                receipt.sourceChanged = pack.compatibility.normalization !== NORMALIZATION_HASH_VERSION || pack.compatibility.model !== (await tx.getSettings(guild)).value.model || plan.result.some(r => r.choice === 'keep' && r.status !== 'already imported' || r.c.kind === 'rules' && (r.c.value.enabled || r.c.value.automatic));
                if (options.policy)
                    receipt.policyBaseline = packHash((await tx.getSettings(guild)).value);
                await tx.put('packs', receipt, plan.receipt?.revision ?? 0);
                const result = { added, replaced, kept, digest: packDigest(pack), version: pack.version };
                await this.services.audit(guild, actor, 'pack.imported', pack.id, { ...result, format: pack.format, evidence: pack.evidence, provenance: pack.provenance, compatibility: pack.compatibility, approval: 'destination_required', policy: !!options.policy }, tx);
                return result;
            });
        }
        catch (e) {
            if (createdKeys.size) {
                try {
                    const referenced = new Set((await this.services.store.all<ReferenceImage>('images', guild)).map(i => i.objectKey));
                    for (const key of createdKeys)
                        if (!referenced.has(key))
                            await this.services.objects.remove(guild, key).catch(() => { });
                } catch {
                    // Never unlink blindly when live references cannot be confirmed (e.g. ambiguous COMMIT drop);
                    // 24h objects.collect() GC safely reclaims true orphans.
                }
            }
            throw e;
        }
    }
}
