import { money } from '../../../shared/analytics.js';
import {
    CONTENT_PRESETS,
    CONTENT_VERSION,
    parseContent,
    type ContentDefinition,
} from '../../../shared/content.js';
import {
    ACTIONS,
    DEFAULT_RULE_THRESHOLD,
    MATCH_THRESHOLDS,
    MODES,
    RULE_TYPES,
    effectiveThreshold,
    isSevere,
    matchThreshold,
    parseRule,
    timeoutPreset,
    type Action,
    type Calibration,
    type Capability,
    type Group,
    type Match,
    type ReferenceImage,
    type Rule,
    type Settings,
} from '../../../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    JEV_MODEL_LIST,
    jevModelSupportsPrimitive,
    type JevModelId,
} from '../../../shared/jev-models.js';
import {
    MULTIMODAL_LIMITS,
    parseRuleExemplars,
    sanitizeEmbed,
    type DiscordEmbed,
    type RuleExemplar,
    type RuleExemplarLabel,
} from '../../../shared/multimodal.js';
import {
    CHOICE_LIMITS,
    CHOICE_STARTERS,
    CHOICE_VERSION,
    CONFIDENCE_GATE_MAX,
    CONFIDENCE_GATE_MIN,
    SCORE_LIMITS,
    SCORE_STARTERS,
    SCORE_VERSION,
    parseChoice,
    parseConfidenceGate,
    parseScore,
    validateBoxResult,
    type BoxResult,
    type ChoiceCategory,
    type ChoiceDefinition,
    type ChoiceEvidence,
    type ScoreDefinition,
    type ScoreEvidence,
    type ScoreLevel,
} from '../../../shared/primitives.js';
import { TEXT_STARTERS } from '../../../shared/text-starters.js';
import { TEXT_LIMITS, parseText } from '../../../shared/text.js';
import { HttpError, api, fail, message } from '../api.js';
import { channelSelect } from '../channel-selectors.js';
import {
    badge,
    base64,
    button,
    check,
    empty,
    field,
    h,
    input,
    panel,
    pretty,
    select,
    table,
} from '../dom.js';
import { confirmAction, modal } from '../modal.js';
import { admin, can, state, type Metadata, type RuleView } from '../state.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function isTextModalityRule(rule: Pick<Rule, 'type' | 'score' | 'choice'>): boolean {
    return (
        rule.type === 'text' ||
        (rule.type === 'score' && rule.score?.modality === 'text') ||
        (rule.type === 'choice' && rule.choice?.modality === 'text')
    );
}

export function ruleSupportsExemplars(type: string): boolean {
    return (
        type === 'content' ||
        type === 'score' ||
        type === 'choice' ||
        type === 'individual' ||
        type === 'group' ||
        type === 'any_match'
    );
}

export function formatPercent(value: number): string {
    const clamped = Math.max(0, Math.min(1, value));
    return `${(clamped * 100).toFixed(1)}%`;
}

export function resolveChannelLabel(channelId: string | null | undefined): string {
    if (!channelId) {
        return 'Default server log channel';
    }
    const found = state.meta.channels.find(c => c.id === channelId);
    return found ? `#${found.name || 'Unnamed channel'}` : `#${channelId}`;
}

export function extractMatchBoxes(match: Partial<Match> | null | undefined): BoxResult[] {
    if (!match) {
        return [];
    }
    const raw = Array.isArray(match.boxes) && match.boxes.length
        ? match.boxes
        : Array.isArray(match.content?.boxes) && match.content.boxes.length
          ? match.content.boxes
          : [];
    const valid: BoxResult[] = [];
    for (const candidate of raw) {
        try {
            valid.push(validateBoxResult(candidate));
        } catch {
            // Skip malformed box entries defensively when rendering historical/diagnostic data.
        }
    }
    return valid;
}

export function renderConfidenceMeter(
    label: string,
    confidence: number | null | undefined,
    options: { lowConfidence?: boolean; gate?: number | null } = {},
): HTMLElement | null {
    if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
        return null;
    }
    const clamped = Math.max(0, Math.min(1, confidence));
    const pct = formatPercent(clamped);
    const gate =
        typeof options.gate === 'number' && Number.isFinite(options.gate) ? options.gate : null;
    const isLow = Boolean(options.lowConfidence || (gate !== null && clamped < gate));
    const meterEl = h('meter', {
        min: '0',
        max: '1',
        value: String(clamped),
        low: String(gate ?? 0.5),
        high: '0.8',
        optimum: '1',
        'aria-label': `${label}: ${pct}`,
    });
    return h(
        'div',
        { class: 'confidence-meter' },
        h(
            'div',
            { class: 'confidence-meter-head' },
            h('span', { class: 'confidence-meter-label' }, label),
            h('span', { class: 'confidence-meter-value' }, pct),
            isLow ? badge('LOW CONFIDENCE -> REVIEW', 'amber') : null,
        ),
        meterEl,
        gate !== null ? h('small', {}, `Confidence gate: ${formatPercent(gate)}`) : null,
    );
}

export function renderProbabilityBars(
    title: string,
    probabilities: Record<string, number> | null | undefined,
    options: {
        labels?: Record<string, string>;
        selectedKey?: string | null;
        maxRows?: number;
    } = {},
): HTMLElement | null {
    if (!probabilities || typeof probabilities !== 'object') {
        return null;
    }
    const entries = Object.entries(probabilities)
        .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
        .map(([k, v]): [string, number] => [k, Math.max(0, Math.min(1, v))])
        .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])));
    if (!entries.length) {
        return null;
    }
    const limit = options.maxRows ?? entries.length;
    const shown = entries.slice(0, limit);
    const hiddenCount = entries.length - shown.length;

    const list = h(
        'ul',
        { class: 'prob-bars-list' },
        ...shown.map(([key, prob]) => {
            const pct = formatPercent(prob);
            const widthPct = (prob * 100).toFixed(2);
            const displayLabel = options.labels?.[key] ?? pretty(key);
            const selected = options.selectedKey !== undefined && options.selectedKey === key;
            return h(
                'li',
                { class: selected ? 'prob-bar-row is-selected' : 'prob-bar-row' },
                h(
                    'div',
                    { class: 'prob-bar-meta' },
                    h('span', { class: 'prob-bar-label' }, displayLabel),
                    h('span', { class: 'prob-bar-pct' }, pct),
                ),
                h(
                    'div',
                    {
                        class: 'prob-bar-track',
                        role: 'progressbar',
                        'aria-label': displayLabel,
                        'aria-valuemin': '0',
                        'aria-valuemax': '100',
                        'aria-valuenow': (prob * 100).toFixed(1),
                    },
                    h('div', { class: 'prob-bar-fill', style: `width:${widthPct}%` }),
                ),
            );
        }),
    );

    return h(
        'div',
        { class: 'prob-bars' },
        h('div', { class: 'prob-bars-title' }, title),
        list,
        hiddenCount > 0 ? h('small', {}, `+${hiddenCount} additional lower-probability option(s)`) : null,
    );
}

export function renderBoxOverlay(
    previewUrl: string,
    boxes: readonly BoxResult[],
    alt = 'Submitted test image',
): HTMLElement {
    const validBoxes: BoxResult[] = [];
    for (const candidate of boxes) {
        try {
            validBoxes.push(validateBoxResult(candidate));
        } catch {
            // Skip invalid coordinates defensively.
        }
    }
    const img = h('img', {
        src: previewUrl,
        alt,
        class: 'content-sample',
    });
    if (!validBoxes.length) {
        return img;
    }
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 1000 1000');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('class', 'box-overlay-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute(
        'aria-label',
        `Diagnostic bounding-box overlays (${validBoxes.length} region${validBoxes.length === 1 ? '' : 's'})`,
    );

    for (let i = 0; i < validBoxes.length; i++) {
        const box = validBoxes[i]!;
        const x = Number((box.left * 1000).toFixed(2));
        const y = Number((box.top * 1000).toFixed(2));
        const width = Number(((box.right - box.left) * 1000).toFixed(2));
        const height = Number(((box.bottom - box.top) * 1000).toFixed(2));

        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('class', 'box-overlay-rect');
        rect.setAttribute('x', String(x));
        rect.setAttribute('y', String(y));
        rect.setAttribute('width', String(width));
        rect.setAttribute('height', String(height));
        rect.setAttribute('vector-effect', 'non-scaling-stroke');
        svg.append(rect);

        const labelText = document.createElementNS(SVG_NS, 'text');
        labelText.setAttribute('class', 'box-overlay-label');
        labelText.setAttribute('x', String(Math.min(x + 8, 940)));
        labelText.setAttribute('y', String(y >= 40 ? y - 10 : Math.min(y + 32, 985)));
        labelText.textContent = `${box.label ?? `Box ${i + 1}`} ${formatPercent(box.confidence)}`;
        svg.append(labelText);
    }

    return h('div', { class: 'box-overlay-stage' }, img, svg);
}

export function renderBoxCoordinates(
    boxes: readonly BoxResult[],
    transientPreview = false,
): HTMLElement | null {
    const validBoxes: BoxResult[] = [];
    for (const candidate of boxes) {
        try {
            validBoxes.push(validateBoxResult(candidate));
        } catch {
            // Skip invalid coordinates defensively.
        }
    }
    if (!validBoxes.length) {
        return null;
    }
    const items = validBoxes.map((box, index) =>
        h(
            'li',
            { class: 'box-coord-item' },
            h('strong', {}, box.label ?? `Region ${index + 1}`),
            h(
                'span',
                {},
                `top: ${box.top.toFixed(3)} · left: ${box.left.toFixed(3)} · bottom: ${box.bottom.toFixed(3)} · right: ${box.right.toFixed(3)}`,
            ),
            badge(`CONF ${formatPercent(box.confidence)}`, 'neutral'),
        ),
    );
    return h(
        'div',
        { class: 'box-coords' },
        h('div', { class: 'prob-bars-title' }, 'Diagnostic bounding-box coordinates (normalized 0.000-1.000)'),
        h('ul', {}, ...items),
        h(
            'small',
            {},
            transientPreview
                ? 'Diagnostic only (never authorizes punishment). Preview image bytes remain transient in-browser only; only sanitized numeric coordinates are retained.'
                : 'Diagnostic localization coordinates only — zero raw image bytes are persisted.',
        ),
    );
}

export function scoreProbabilityLabels(
    evidence: Pick<ScoreEvidence, 'legend' | 'selectedLevel'>,
    rule?: Pick<Rule, 'score'>,
): Record<string, string> {
    const labels: Record<string, string> = {};
    for (const level of rule?.score?.levels ?? []) {
        labels[String(level.score)] = `Level ${level.score}: ${level.label}`;
    }
    for (const [k, v] of Object.entries(evidence.legend ?? {})) {
        if (!labels[k]) {
            labels[k] = `Level ${k}: ${v}`;
        }
    }
    if (!labels[String(evidence.selectedLevel.score)]) {
        labels[String(evidence.selectedLevel.score)] =
            `Level ${evidence.selectedLevel.score}: ${evidence.selectedLevel.label}`;
    }
    return labels;
}

export function choiceProbabilityLabels(
    evidence: Pick<ChoiceEvidence, 'selectedCategory'>,
    rule?: Pick<Rule, 'choice'>,
): Record<string, string> {
    const labels: Record<string, string> = {};
    for (const cat of rule?.choice?.categories ?? []) {
        labels[cat.key] = `${cat.label} (${cat.key})`;
    }
    if (!labels[evidence.selectedCategory.key]) {
        labels[evidence.selectedCategory.key] =
            `${evidence.selectedCategory.label} (${evidence.selectedCategory.key})`;
    }
    return labels;
}

function renderScoreEvidenceSummary(
    evidence: ScoreEvidence,
    options: {
        rule?: Pick<Rule, 'score' | 'confidenceGate'>;
        policyOutcome?: { action: string; reason: string };
        maxRows?: number;
    } = {},
): HTMLElement {
    const lowConfidence =
        evidence.status === 'low_confidence' ||
        evidence.blockedReasons.includes('low_confidence') ||
        options.policyOutcome?.reason === 'low_confidence';
    const gate =
        evidence.decision?.confidenceGate ??
        options.rule?.confidenceGate ??
        state.settings?.value.confidenceGate ??
        null;
    const actionLabel = evidence.decision?.action ?? evidence.selectedLevel.action;
    return h(
        'div',
        { class: 'form-stack' },
        h(
            'div',
            { class: 'credential-status' },
            badge(`LEVEL ${evidence.selectedLevel.score}: ${evidence.selectedLevel.label}`, lowConfidence ? 'amber' : evidence.eligible ? 'amber' : 'green'),
            badge(`ACTION ${actionLabel.toUpperCase()}`, actionLabel === 'none' ? 'green' : 'neutral'),
            h('span', {}, `Weighted score: ${evidence.score.toFixed(2)} · Status: ${pretty(evidence.status)}`),
        ),
        renderConfidenceMeter('Rubric confidence', evidence.confidence, { lowConfidence, gate }),
        renderProbabilityBars('Level probability distribution', evidence.probabilities, {
            labels: scoreProbabilityLabels(evidence, options.rule),
            selectedKey: String(evidence.selectedLevel.score),
            maxRows: options.maxRows,
        }),
        h(
            'p',
            { class: 'muted' },
            `Blocked reasons: ${evidence.blockedReasons.join(', ') || 'none'}${options.policyOutcome ? ` · Policy outcome: ${options.policyOutcome.action} / ${pretty(options.policyOutcome.reason)}` : ''}`,
        ),
    );
}

function renderChoiceEvidenceSummary(
    evidence: ChoiceEvidence,
    options: {
        rule?: Pick<Rule, 'choice' | 'confidenceGate'>;
        policyOutcome?: { action: string; reason: string };
        maxRows?: number;
    } = {},
): HTMLElement {
    const lowConfidence =
        evidence.status === 'low_confidence' ||
        evidence.blockedReasons.includes('low_confidence') ||
        options.policyOutcome?.reason === 'low_confidence';
    const gate =
        evidence.decision?.confidenceGate ??
        options.rule?.confidenceGate ??
        state.settings?.value.confidenceGate ??
        null;
    const actionLabel = evidence.decision?.action ?? evidence.selectedCategory.action;
    const routedChannelId =
        evidence.decision?.reviewChannelId ?? evidence.selectedCategory.reviewChannelId;
    return h(
        'div',
        { class: 'form-stack' },
        h(
            'div',
            { class: 'credential-status' },
            badge(
                `${evidence.selectedCategory.label} (${evidence.choice})`,
                lowConfidence ? 'amber' : evidence.eligible ? 'amber' : 'green',
            ),
            badge(`ACTION ${actionLabel.toUpperCase()}`, actionLabel === 'none' ? 'green' : 'neutral'),
            h('span', {}, `Status: ${pretty(evidence.status)} · Review channel: ${resolveChannelLabel(routedChannelId)}`),
        ),
        renderConfidenceMeter('Classification confidence', evidence.confidence, { lowConfidence, gate }),
        renderProbabilityBars('Category probability distribution', evidence.probabilities, {
            labels: choiceProbabilityLabels(evidence, options.rule),
            selectedKey: evidence.choice,
            maxRows: options.maxRows ?? 12,
        }),
        h(
            'p',
            { class: 'muted' },
            `Blocked reasons: ${evidence.blockedReasons.join(', ') || 'none'}${options.policyOutcome ? ` · Policy outcome: ${options.policyOutcome.action} / ${pretty(options.policyOutcome.reason)}` : ''}`,
        ),
    );
}

let modalFormCounter = 0;

function bindModalForm(form: HTMLFormElement, submitButton: HTMLButtonElement): HTMLFormElement {
    submitButton.type = 'submit';
    if (!form.contains(submitButton)) {
        if (!form.id) {
            form.id = `rules-modal-form-${++modalFormCounter}`;
        }
        submitButton.setAttribute('form', form.id);
    }
    let submitting = false;
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (
            submitting ||
            submitButton.disabled ||
            submitButton.getAttribute('aria-busy') === 'true'
        ) {
            return;
        }
        submitting = true;
        try {
            submitButton.click();
        } finally {
            submitting = false;
        }
    });
    return form;
}

export function parseSupportingPredicates(raw: string): { id: string; question: string }[] {
    const predicates: { id: string; question: string }[] = [];
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!.trim();
        if (!line) {
            continue;
        }
        const split = line.indexOf('|');
        if (split === -1) {
            throw new Error(
                `Supporting predicate on line ${i + 1} must use "identifier | yes/no question" format.`,
            );
        }
        const id = line.slice(0, split).trim();
        const question = line.slice(split + 1).trim();
        if (!id || !question) {
            throw new Error(
                `Supporting predicate on line ${i + 1} requires both an identifier and a yes/no question.`,
            );
        }
        predicates.push({ id, question });
    }
    return predicates;
}

export function availableRuleActions(
    old?: Pick<Rule, 'action'>,
    hasCap: (cap: Capability) => boolean = can,
): Action[] {
    if (!hasCap('actions.change')) {
        return [old?.action ?? 'none'];
    }
    return ACTIONS.filter(
        v =>
            v === old?.action ||
            ((v !== 'timeout' || hasCap('timeouts.configure')) &&
                (v !== 'kick' || hasCap('kick.enable')) &&
                (v !== 'ban' || hasCap('ban.enable'))),
    );
}

interface TrialEligibilityView {
    current: boolean;
    counted: boolean;
    reason: string | null;
    model: string;
    activeModel: boolean;
}

type CalibrationView = Calibration & { eligibility?: TrialEligibilityView };

type ListedRule = RuleView & { configurationIssue?: string | null };

interface ApprovalEligibilityView {
    fingerprint: string;
    model: string;
    blocker: string | null;
    approvable: boolean;
    readiness: {
        positives: number;
        negatives: number;
        requiredPositives: number;
        requiredNegatives: number;
    };
}

/**
 * The server decides which samples count. A response without that verdict is current only for
 * a fingerprint the server itself returned; nothing is guessed from dates or the newest row.
 */
export function calibrationTrialStatus(
    trial: Pick<CalibrationView, 'fingerprint' | 'model' | 'createdAt' | 'eligibility'>,
    options: {
        currentFingerprint?: string | null;
        currentModel?: string | null;
    },
): 'current' | 'not_counted' | 'stale' {
    if (trial.eligibility) {
        if (!trial.eligibility.current) {
            return 'stale';
        }
        return trial.eligibility.counted ? 'current' : 'not_counted';
    }
    if (!options.currentFingerprint || trial.fingerprint !== options.currentFingerprint) {
        return 'stale';
    }
    if (options.currentModel && trial.model && trial.model !== options.currentModel) {
        return 'stale';
    }
    return 'current';
}

/** Runs a rule test or comparison, adding what to do next when the server's time limit is hit. */
async function runEvaluation<T = any>(path: string, body: unknown): Promise<T> {
    try {
        return await api<T>(path, 'POST', body);
    } catch (error) {
        if (
            error instanceof HttpError &&
            error.status === 503 &&
            error.message === 'evaluation_deadline_exceeded'
        ) {
            throw new Error(
                'The test time limit was reached (evaluation_deadline_exceeded). Retry with fewer samples. Samples that finished may already be saved; reopen this dialog to see them.',
            );
        }
        throw error;
    }
}

export function defaultComparisonTargetModel(currentModel?: string | null): JevModelId {
    if (currentModel && currentModel !== DEFAULT_JEV_MODEL) {
        return DEFAULT_JEV_MODEL;
    }
    const next = JEV_MODEL_LIST.find(spec => spec.id !== currentModel);
    return next?.id ?? DEFAULT_JEV_MODEL;
}

function renderCalibrationHistory(
    container: HTMLElement,
    trials: CalibrationView[],
    currentFingerprint: string | null,
    isText: boolean,
    expectedModel: string | null = state.settings?.value.model ?? null,
): void {
    const sorted = [...trials].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (!sorted.length) {
        container.replaceChildren(
            empty(
                isText ? 'No text calibration samples yet' : 'No calibration samples yet',
                'Run labeled positive and negative tests to build approval evidence for the current configuration.',
            ),
        );
        return;
    }
    const rows = sorted.slice(0, 15).map(t => {
        const status = calibrationTrialStatus(t, { currentFingerprint, currentModel: expectedModel });
        const candidate = t.eligibility && !t.eligibility.activeModel ? ` FOR ${t.eligibility.model}` : '';
        const statusBadge =
            status === 'current'
                ? badge(`CURRENT${candidate}`, 'green')
                : status === 'stale'
                  ? badge('STALE', 'amber')
                  : h(
                        'div',
                        {},
                        badge('NOT COUNTED', 'amber'),
                        h('small', {}, pretty(t.eligibility?.reason ?? 'not_counted')),
                    );
        if (isText) {
            return [
                t.sampleSha256.slice(0, 12),
                String(t.expected),
                String(t.predicted),
                t.model ?? 'none',
                statusBadge,
            ];
        }
        return [
            t.sampleSha256.slice(0, 10),
            String(t.expected),
            String(t.predicted),
            t.provenance === 'exact_hash' ? 'Exact normalized-image match' : String(t.probability),
            t.model ?? 'Not applicable',
            statusBadge,
        ];
    });
    container.replaceChildren(
        table(
            isText
                ? ['Digest', 'Expected', 'Detected', 'Model', 'Status']
                : ['Sample', 'Expected', 'Predicted', 'Probability', 'Model', 'Status'],
            rows,
        ),
    );
}

function textStarterPanel(render: () => Promise<void>): HTMLElement {
    const choice = select(
        TEXT_STARTERS.map(s => [s.id, s.name]),
        TEXT_STARTERS[0]!.id,
    );
    const preview = h('div', { class: 'text-starter-preview', 'aria-live': 'polite' });
    const show = () => {
        const s = TEXT_STARTERS.find(item => item.id === choice.value)!;
        preview.replaceChildren(
            h('p', { class: 'eyebrow' }, `TEXT / ${s.id} / v${s.version} / SYNTHETIC`),
            h('h3', {}, s.definition.question),
            h('p', {}, s.definition.positive),
            h('p', {}, `Exclusions: ${s.definition.negative}`),
            ...Object.entries(s.examples).map(([label, value]) =>
                h('p', {}, h('strong', {}, label + ': '), value),
            ),
            ...(s.requiresConfiguration
                ? [
                      h(
                          'p',
                          { class: 'notice' },
                          'Concrete community configuration is required before enabling or approval.',
                      ),
                  ]
                : []),
        );
    };
    choice.onchange = show;
    show();

    return panel(
        'Text starter policies',
        'Ten editable plain-text templates. Separate synthetic examples; no reviewed-image provenance or automatic enforcement.',
        field('Preview a text starter', choice),
        preview,
        h(
            'div',
            { class: 'actions wrap' },
            admin() && can('rules.create')
                ? button(
                      'Customize selected starter',
                      () => editTextRule(render, undefined, choice.value),
                      'quiet',
                  )
                : null,
            admin()
                ? button(
                      'Install all disabled text starters',
                      async () => {
                          if (
                              await confirmAction(
                                  'Install disabled text starters?',
                                  'Adds ten review-only rules once for this server. Existing rules remain unchanged. Deleted starters stay deleted. No approval is granted.',
                              )
                          ) {
                              const result = await api('text-starters/install', 'POST', {});
                              message(
                                  `${result.installed} disabled starters installed${result.alreadyInstalled ? ' (already installed; no changes)' : ''}.`,
                              );
                              await render();
                          }
                      },
                      'quiet',
                  )
                : null,
        ),
    );
}

interface EditorOptions {
    old?: Rule;
    initialContent?: ContentDefinition;
    initialTextStarterId?: string;
    initialScoreStarterId?: string;
    initialChoiceStarterId?: string;
}

/** Keeps the editor usable for repairing a malformed saved rule; the server still validates every save. */
function readableDefinitions(old?: Rule): { rule: Rule | undefined; unreadable: boolean } {
    if (!old) {
        return { rule: old, unreadable: false };
    }
    const record = (value: unknown): value is Record<string, unknown> =>
        value !== null && typeof value === 'object' && !Array.isArray(value);
    const strings = (value: unknown, keys: readonly string[]) =>
        record(value) && keys.every(key => typeof value[key] === 'string');
    const entries = (value: unknown) => Array.isArray(value) && value.every(record);
    const policy = ['question', 'positive', 'negative', 'exceptions', 'contextRequirements'];
    const prompt = ['question', 'instructions'];
    const readable = {
        text: strings(old.text, policy),
        content: strings(old.content, policy) && entries(old.content?.supporting),
        score: strings(old.score, prompt) && entries(old.score?.levels),
        choice: strings(old.choice, prompt) && entries(old.choice?.categories),
        exemplars: entries(old.exemplars),
    };
    const rule: Rule = { ...old };
    let unreadable = false;
    for (const key of Object.keys(readable) as (keyof typeof readable)[]) {
        if (!readable[key]) {
            unreadable ||= key === old.type || (key === 'exemplars' && (old.exemplars ?? null) !== null);
            delete rule[key];
        }
    }
    // A string such as "false" is truthy, so an unreadable switch opens in its safer position.
    for (const key of ['enabled', 'automatic', 'deleteMessage', 'secondVerification'] as const) {
        if (typeof old[key] !== 'boolean') {
            unreadable = true;
            rule[key] = key === 'secondVerification';
        }
    }
    return { rule, unreadable };
}

async function openRuleEditor(
    render: () => Promise<void>,
    {
        old,
        initialContent,
        initialTextStarterId,
        initialScoreStarterId,
        initialChoiceStarterId,
    }: EditorOptions = {},
): Promise<void> {
    const initialType =
        old?.type ??
        (initialTextStarterId
            ? 'text'
            : initialScoreStarterId
              ? 'score'
              : initialChoiceStarterId
                ? 'choice'
                : initialContent
                  ? 'content'
                  : 'individual');
    if (
        !admin() &&
        (initialType === 'text' ||
            (old && isTextModalityRule(old)))
    ) {
        throw new Error('server_management_required');
    }

    const [floors, images, groups, loadedMeta] = await Promise.all([
        api<Settings['thresholds']>('match-thresholds'),
        can('images.view') ? api<ReferenceImage[]>('images') : Promise.resolve<ReferenceImage[]>([]),
        can('images.view') ? api<Group[]>('groups') : Promise.resolve<Group[]>([]),
        state.meta.channels.length
            ? Promise.resolve<Metadata | null>(null)
            : api<Metadata>('meta').catch(() => null),
    ]);
    if (loadedMeta && Array.isArray(loadedMeta.channels)) {
        state.meta = loadedMeta;
    }
    const guildChannels = state.meta.channels;

    const { rule: savedRule, unreadable } = readableDefinitions(old);
    const initialStarter =
        TEXT_STARTERS.find(s => s.id === (initialTextStarterId ?? savedRule?.text?.preset)) ??
        TEXT_STARTERS[0]!;
    let textDefinition = structuredClone(savedRule?.text ?? initialStarter.definition);

    const allowedScoreStarters = admin()
        ? SCORE_STARTERS
        : SCORE_STARTERS.filter(s => s.definition.modality !== 'text');
    const defaultScoreStarter =
        allowedScoreStarters.find(s => s.id === initialScoreStarterId) ??
        allowedScoreStarters[0] ??
        SCORE_STARTERS[0]!;
    let scoreDefinition: ScoreDefinition = structuredClone(
        savedRule?.score ?? defaultScoreStarter.definition,
    );

    const allowedChoiceStarters = admin()
        ? CHOICE_STARTERS
        : CHOICE_STARTERS.filter(s => s.definition.modality !== 'text');
    const defaultChoiceStarter =
        allowedChoiceStarters.find(s => s.id === initialChoiceStarterId) ??
        allowedChoiceStarters[0] ??
        CHOICE_STARTERS[0]!;
    let choiceDefinition: ChoiceDefinition = structuredClone(
        savedRule?.choice ?? defaultChoiceStarter.definition,
    );

    const defaultName =
        old?.name ??
        (initialType === 'text'
            ? initialStarter.name
            : initialScoreStarterId
              ? defaultScoreStarter.name
              : initialChoiceStarterId
                ? defaultChoiceStarter.name
                : '');
    const name = input(defaultName);
    const allowedRuleTypes = RULE_TYPES.filter(t => t !== 'text' || admin());
    const type = select(
        allowedRuleTypes.map(t => [
            t,
            t === 'text'
                ? 'Native message text'
                : t === 'content'
                  ? 'Image content analysis'
                  : t === 'score'
                    ? 'Severity rubric (score)'
                    : t === 'choice'
                      ? 'Category taxonomy (choice)'
                      : pretty(t),
        ]),
        initialType,
    );
    type.name = 'ruleType';
    const mode = select(
        MODES.map(m => [m, m === 'semantic' ? 'semantic (review only)' : m]),
        old?.mode ?? 'exact',
    );
    mode.name = 'ruleMode';

    // Native message text fields
    const textStarterChoice = select(
        TEXT_STARTERS.map(s => [s.id, s.name]),
        textDefinition.preset,
    );
    const textQuestion = h('textarea', { rows: '3', maxlength: '1000' });
    const textPositive = h('textarea', { rows: '4', maxlength: '2000' });
    const textNegative = h('textarea', { rows: '3', maxlength: '2000' });
    const textExceptions = h('textarea', { rows: '3', maxlength: '1000' });
    const textContext = h('textarea', { rows: '3', maxlength: '1000' });
    const textConfigured = check(
        'I have supplied concrete observable criteria and all required community context',
        textDefinition.configured,
    );
    const textPromotion = check(
        'Require solicitation or endorsement by the posting author',
        textDefinition.requirePromotion,
    );
    const fillTextDefinition = () => {
        textQuestion.value = textDefinition.question;
        textPositive.value = textDefinition.positive;
        textNegative.value = textDefinition.negative;
        textExceptions.value = textDefinition.exceptions;
        textContext.value = textDefinition.contextRequirements;
        textConfigured.box.checked = textDefinition.configured;
        textPromotion.box.checked = textDefinition.requirePromotion;
    };
    fillTextDefinition();

    const textFields = h(
        'section',
        { class: 'form-stack content-policy' },
        h('h3', {}, 'Native message text predicate'),
        h(
            'p',
            { class: 'muted' },
            'Plain Discord message text only. No image, OCR, linked website or history is used. Templates and probabilities do not prove wrongdoing.',
        ),
        field('Text starter template', textStarterChoice),
        button(
            'Load selected text starter',
            () => {
                const chosen = TEXT_STARTERS.find(s => s.id === textStarterChoice.value);
                if (chosen) {
                    textDefinition = structuredClone(chosen.definition);
                    if (!old && !name.value.trim()) {
                        name.value = chosen.name;
                    }
                    fillTextDefinition();
                }
            },
            'quiet',
        ),
        field('Observable yes/no predicate', textQuestion),
        field('Positive inclusion criteria', textPositive),
        field('Exclusions and legitimate lookalikes', textNegative),
        field('Exceptions', textExceptions),
        field('Required context available within this message', textContext),
        textConfigured.node,
        textPromotion.node,
    );

    // Observable image content fields
    let definition = structuredClone(
        savedRule?.content ?? initialContent ?? CONTENT_PRESETS[0]!.definition,
    );
    const question = h('textarea', { rows: '3', maxlength: '1000' });
    const positive = h('textarea', { rows: '4', maxlength: '2000' });
    const negative = h('textarea', { rows: '4', maxlength: '2000' });
    const exceptions = h('textarea', { rows: '3', maxlength: '1000' });
    const contextRequirements = h('textarea', { rows: '3', maxlength: '1000' });
    const contextSource = select(
        [
            ['image_only', 'Image only'],
            ['posting_message', 'Image + posting message (server opt-in required)'],
        ],
        definition.contextSource,
    );
    const promotion = check(
        'Require visible promotion or solicitation by this post',
        definition.requirePromotion,
    );
    const readable = check(
        'Require readable policy-relevant text',
        definition.requireReadableText,
    );
    const support = h('textarea', {
        rows: '5',
        maxlength: '6000',
        placeholder: 'One diagnostic per line: identifier | yes/no question',
    });

    const fillDefinition = () => {
        question.value = definition.question;
        positive.value = definition.positive;
        negative.value = definition.negative;
        exceptions.value = definition.exceptions;
        contextRequirements.value = definition.contextRequirements;
        contextSource.value = definition.contextSource;
        promotion.box.checked = definition.requirePromotion;
        readable.box.checked = definition.requireReadableText;
        support.value = definition.supporting.map(s => `${s.id} | ${s.question}`).join('\n');
    };
    fillDefinition();

    const searchPresets = input('');
    searchPresets.placeholder = 'Search preset categories';
    const presetChoices = select(
        CONTENT_PRESETS.map(p => [p.id, p.family]),
        definition.preset,
    );
    searchPresets.oninput = () => {
        presetChoices.replaceChildren(
            ...CONTENT_PRESETS.filter(p =>
                `${p.family} ${p.definition.positive}`
                    .toLowerCase()
                    .includes(searchPresets.value.toLowerCase()),
            ).map(p => h('option', { value: p.id }, p.family)),
        );
    };

    const contentFields = h(
        'section',
        { class: 'form-stack content-policy' },
        h('h3', {}, 'Observable image content'),
        h(
            'p',
            { class: 'muted' },
            'Only this selected definition runs. Templates are editable starting points, not verified classifiers. Text and imagery are assessed together; no verbatim OCR is produced.',
        ),
        field('Find a preset', searchPresets),
        field('Preset category', presetChoices),
        button(
            'Load selected template',
            () => {
                const preset = CONTENT_PRESETS.find(p => p.id === presetChoices.value);
                if (preset) {
                    definition = structuredClone(preset.definition);
                    fillDefinition();
                }
            },
            'quiet',
        ),
        field('Yes/no question', question),
        field('Positive criteria', positive),
        field('Negative criteria and counterexamples', negative),
        field('Exceptions', exceptions),
        field('Context requirements', contextRequirements),
        field('Context source', contextSource),
        promotion.node,
        readable.node,
        field('Optional supporting predicates (diagnostic only; max 8)', support),
    );

    const ref = select(
        images.map(i => [i.id, i.name]),
        old?.referenceId ?? images[0]?.id ?? '',
    );
    const group = select(
        groups.map(g => [g.id, g.name]),
        old?.groupId ?? groups[0]?.id ?? '',
    );

    // Unified action/permission/threshold/timeout controls
    const available = availableRuleActions(old);
    const defaultAction = old?.action ?? (available.includes('review') ? 'review' : available[0] ?? 'none');
    const action = select(
        available.map(v => [v, v]),
        defaultAction,
    );
    const defaultThreshold =
        old?.threshold ?? (initialType === 'text' ? MATCH_THRESHOLDS.strict : DEFAULT_RULE_THRESHOLD);
    const threshold = input(String(defaultThreshold), 'number');
    threshold.min = '0.5';
    threshold.max = '1';
    threshold.step = 'any';

    const presetFor = (value: number) =>
        value === MATCH_THRESHOLDS.standard
            ? 'standard'
            : value === MATCH_THRESHOLDS.strict
              ? 'strict'
              : 'custom';
    const matchPreset = select(
        [
            ['standard', 'Standard (0.70)'],
            ['strict', 'Strict (0.90)'],
            ['custom', 'Custom'],
        ],
        presetFor(Number(threshold.value)),
    );
    const thresholdHelp = h('p', { class: 'muted', 'aria-live': 'polite' });

    const timeout = input(String(old?.timeoutSeconds ?? 600), 'number');
    timeout.min = '1';
    timeout.max = '2419200';
    timeout.step = '1';
    const presets = select(
        [
            ['custom', 'Custom'],
            ['60', '1 minute'],
            ['300', '5 minutes'],
            ['600', '10 minutes'],
            ['3600', '1 hour'],
            ['86400', '1 day'],
            ['604800', '7 days'],
            ['2419200', '28 days'],
        ],
        timeoutPreset(Number(timeout.value)),
    );
    const canConfigureTimeouts = can('timeouts.configure');
    const canChangeActions = can('actions.change');
    timeout.disabled = !canConfigureTimeouts;
    presets.disabled = !canConfigureTimeouts;
    presets.onchange = () => {
        if (presets.value !== 'custom') {
            timeout.value = presets.value;
        }
    };
    timeout.oninput = () => {
        presets.value = timeoutPreset(Number(timeout.value));
    };

    const priority = input(String(old?.priority ?? 0), 'number');
    priority.min = '-1000';
    priority.max = '1000';
    priority.step = '1';
    const reason = input(
        old?.reason ??
            (initialType === 'text'
                ? 'Configured community text policy'
                : 'Posted an image prohibited by this server’s image policy'),
    );
    const enabled = check(
        'Rule enabled',
        savedRule?.enabled ?? (initialType !== 'text' && initialType !== 'score' && initialType !== 'choice'),
    );
    const automatic = check('Allow automatic enforcement after approval', savedRule?.automatic ?? false);
    const deletion = check('Also delete the message', savedRule?.deleteMessage ?? false);
    const verification = check(
        'Require a second Jev check',
        savedRule?.secondVerification ?? initialType === 'text',
        'Always required for kick and ban (including severe rubric levels or taxonomy categories). The checks can share correlated errors.',
    );

    // Diagnostic box localization (opt-in on content and partial-mode reference rules)
    const activeModel = state.settings?.value.model ?? DEFAULT_JEV_MODEL;
    const modelSupportsBox = jevModelSupportsPrimitive(activeModel, 'box');
    const localize = check(
        'Diagnostic box localization',
        Boolean(old?.localize && modelSupportsBox),
        'Diagnostic visual evidence only (never authorizes punishment). Requires a box-capable pinned model (jev-1.14.0 or jev-1.16.0) and Settings opt-in. Only normalized numeric coordinates are stored; image bytes are never persisted.',
    );
    localize.box.name = 'localize';
    const localizeModelNotice = h(
        'div',
        { class: 'notice', hidden: modelSupportsBox },
        badge('MODEL GATE', 'amber'),
        ' ',
        `Current pinned model (${activeModel}) does not support box localization. Switch to jev-1.14.0 or jev-1.16.0 in Settings to enable diagnostic box localization.`,
    );
    const localizeWrap = h('div', { class: 'form-stack' }, localize.node, localizeModelNotice);

    // Optional per-rule confidence gate override
    const confidenceGate = input(
        old?.confidenceGate === null || old?.confidenceGate === undefined
            ? ''
            : String(old.confidenceGate),
        'number',
    );
    confidenceGate.name = 'confidenceGate';
    confidenceGate.min = String(CONFIDENCE_GATE_MIN);
    confidenceGate.max = String(CONFIDENCE_GATE_MAX);
    confidenceGate.step = 'any';
    confidenceGate.placeholder = 'Inherit guild setting (optional, 0.05-1.0)';
    const confidenceGateField = field(
        'Confidence gate (optional override)',
        confidenceGate,
        'Leave empty to inherit the guild default from Settings. Values 0.05-1.0 route low-confidence answers to human review (low_confidence) instead of automated punishment.',
    );

    // Curated guild exemplar images (opt-in, max 4; hidden for any_image & text)
    let ruleExemplars: RuleExemplar[] = structuredClone(savedRule?.exemplars ?? []);
    let liveExemplarInputs: {
        img: HTMLSelectElement;
        label: HTMLSelectElement;
        note: HTMLInputElement;
    }[] = [];
    const exemplarRowsContainer = h('div', { class: 'exemplar-rows' });
    const exemplarDuplicateWarning = h('div', {
        class: 'notice',
        'aria-live': 'polite',
        hidden: true,
    });
    const updateExemplarDuplicateWarning = () => {
        const counts = new Map<string, number>();
        for (const ex of ruleExemplars) {
            const id = ex.imageId.trim().toLowerCase();
            if (id) {
                counts.set(id, (counts.get(id) ?? 0) + 1);
            }
        }
        const hasDuplicate = [...counts.values()].some(c => c > 1);
        if (hasDuplicate) {
            exemplarDuplicateWarning.hidden = false;
            exemplarDuplicateWarning.replaceChildren(
                badge('DUPLICATE EXEMPLAR', 'amber'),
                ' ',
                'Each exemplar must reference a distinct guild image. Choose a different reference image or remove the duplicate row before saving.',
            );
        } else {
            exemplarDuplicateWarning.hidden = true;
            exemplarDuplicateWarning.replaceChildren();
        }
    };
    let renderExemplarRows: () => void = () => {};
    const addExemplarBtn = button(
        'Add exemplar image',
        () => {
            if (!images.length || ruleExemplars.length >= MULTIMODAL_LIMITS.maxExemplars) {
                return;
            }
            const used = new Set(ruleExemplars.map(ex => ex.imageId.toLowerCase()));
            const nextImg = images.find(img => !used.has(img.id.toLowerCase())) ?? images[0]!;
            ruleExemplars.push({
                imageId: nextImg.id,
                label: 'positive',
            });
            renderExemplarRows();
        },
        'quiet',
    );
    const exemplarSection = h(
        'section',
        { class: 'form-stack content-policy' },
        h('h3', {}, `Curated guild exemplars (optional, max ${MULTIMODAL_LIMITS.maxExemplars})`),
        h(
            'p',
            { class: 'muted' },
            images.length
                ? 'Attach up to 4 curated guild reference images as positive or negative visual exemplars in Jev criteria. Active when "Enable curated guild exemplar images in criteria" is enabled in Settings. Changing exemplars clears prior approval.'
                : 'No guild reference images available yet (or images.view permission required). Add reference images in Image Library before attaching exemplars.',
        ),
        exemplarRowsContainer,
        exemplarDuplicateWarning,
        h('div', { class: 'actions' }, addExemplarBtn),
    );
    renderExemplarRows = () => {
        const supported = ruleSupportsExemplars(type.value);
        exemplarSection.hidden = !supported;
        const canAdd =
            supported &&
            images.length > 0 &&
            ruleExemplars.length < MULTIMODAL_LIMITS.maxExemplars;
        addExemplarBtn.disabled = !canAdd;
        addExemplarBtn.dataset.locked = String(!canAdd);
        liveExemplarInputs = [];
        if (!supported) {
            exemplarRowsContainer.replaceChildren();
            exemplarDuplicateWarning.hidden = true;
            exemplarDuplicateWarning.replaceChildren();
            return;
        }
        const rows = ruleExemplars.map((ex, index) => {
            const imageOptions: [string, string][] = images.map(img => [img.id, img.name]);
            if (ex.imageId && !imageOptions.some(([id]) => id === ex.imageId)) {
                imageOptions.unshift([ex.imageId, `${ex.imageId} (saved)`]);
            }
            const imgSelect = select(imageOptions, ex.imageId || (images[0]?.id ?? ''));
            imgSelect.name = `exemplar-image-${index}`;
            ex.imageId = imgSelect.value;
            imgSelect.onchange = () => {
                ex.imageId = imgSelect.value;
                updateExemplarDuplicateWarning();
            };

            const labelBadge = badge(
                ex.label === 'positive' ? 'POSITIVE' : 'NEGATIVE',
                ex.label === 'positive' ? 'green' : 'amber',
            );
            const labelSelect = select(
                [
                    ['positive', 'Positive exemplar (should match)'],
                    ['negative', 'Negative exemplar (safe counterexample)'],
                ],
                ex.label,
            );
            labelSelect.name = `exemplar-label-${index}`;
            labelSelect.onchange = () => {
                ex.label = (
                    labelSelect.value === 'negative' ? 'negative' : 'positive'
                ) as RuleExemplarLabel;
                labelBadge.textContent = ex.label === 'positive' ? 'POSITIVE' : 'NEGATIVE';
                labelBadge.className = `badge ${ex.label === 'positive' ? 'green' : 'amber'}`;
            };

            const noteInput = input(ex.note ?? '');
            noteInput.name = `exemplar-note-${index}`;
            noteInput.maxLength = MULTIMODAL_LIMITS.maxExemplarNoteChars;
            noteInput.placeholder = `Optional note (<= ${MULTIMODAL_LIMITS.maxExemplarNoteChars} chars)`;
            const syncNote = () => {
                if (noteInput.value.trim()) {
                    ex.note = noteInput.value;
                } else {
                    delete ex.note;
                }
            };
            noteInput.oninput = syncNote;
            noteInput.onchange = syncNote;

            liveExemplarInputs.push({ img: imgSelect, label: labelSelect, note: noteInput });

            const removeBtn = button(
                'Remove',
                () => {
                    ruleExemplars.splice(index, 1);
                    renderExemplarRows();
                },
                'danger',
            );

            return h(
                'div',
                { class: 'exemplar-row' },
                h(
                    'div',
                    { class: 'primitive-row-head' },
                    h(
                        'div',
                        { class: 'actions wrap' },
                        badge(`EXEMPLAR ${index + 1}`, 'neutral'),
                        labelBadge,
                    ),
                    removeBtn,
                ),
                h(
                    'div',
                    { class: 'primitive-row-grid' },
                    field('Reference image', imgSelect),
                    field('Exemplar label', labelSelect),
                ),
                field(
                    `Optional short note (max ${MULTIMODAL_LIMITS.maxExemplarNoteChars} chars)`,
                    noteInput,
                ),
            );
        });
        exemplarRowsContainer.replaceChildren(...rows);
        updateExemplarDuplicateWarning();
    };

    let syncVerificationAndSummary: () => void = () => {};

    // Severity rubric (score) editor
    const scoreStarterChoice = select(
        allowedScoreStarters.map(s => [s.id, s.name]),
        defaultScoreStarter.id,
    );
    scoreStarterChoice.name = 'scoreStarter';
    const scoreModalityOptions: [string, string][] = admin()
        ? [
              ['image', 'Image'],
              ['text', 'Message text (admin only)'],
          ]
        : [['image', 'Image']];
    const scoreModality = select(
        scoreModalityOptions,
        admin() ? scoreDefinition.modality : 'image',
    );
    scoreModality.name = 'scoreModality';
    const scoreContextSource = select(
        [
            ['image_only', 'Image only'],
            ['posting_message', 'Image + posting message (server opt-in required)'],
        ],
        scoreDefinition.contextSource ?? 'image_only',
    );
    scoreContextSource.name = 'scoreContextSource';
    const scoreContextField = field('Context source', scoreContextSource);
    const scoreQuestion = h('textarea', { rows: '3', maxlength: String(SCORE_LIMITS.maxQuestionLength), name: 'scoreQuestion' });
    const scoreInstructions = h('textarea', { rows: '4', maxlength: String(SCORE_LIMITS.maxInstructionsLength), name: 'scoreInstructions' });
    let scoreLevels: ScoreLevel[] = structuredClone(scoreDefinition.levels);
    const scoreRowsContainer = h('div', { class: 'primitive-rows' });
    const addScoreLevelBtn = button(
        'Add severity level',
        () => {
            if (scoreLevels.length >= SCORE_LIMITS.maxLevels) {
                return;
            }
            const nextIdx = scoreLevels.length;
            scoreLevels.push({
                score: nextIdx,
                label: `Level ${nextIdx}`,
                description: '',
                action: availableRuleActions().includes('review') ? 'review' : 'none',
                deleteMessage: false,
                timeoutSeconds: 600,
            });
            renderScoreRows();
            syncVerificationAndSummary();
        },
        'quiet',
    );

    const renderScoreRows = () => {
        scoreLevels.forEach((level, index) => {
            level.score = index;
        });
        addScoreLevelBtn.disabled = scoreLevels.length >= SCORE_LIMITS.maxLevels;
        addScoreLevelBtn.dataset.locked = String(addScoreLevelBtn.disabled);
        if (type.value !== 'score') {
            scoreRowsContainer.replaceChildren();
            return;
        }
        const rows = scoreLevels.map((level, index) => {
            const labelInput = input(level.label);
            labelInput.maxLength = SCORE_LIMITS.maxLabelLength;
            labelInput.name = `score-level-label-${index}`;
            labelInput.oninput = () => {
                level.label = labelInput.value;
            };

            const descInput = h('textarea', {
                rows: '2',
                maxlength: String(SCORE_LIMITS.maxDescriptionLength),
                name: `score-level-desc-${index}`,
            });
            descInput.value = level.description;
            descInput.oninput = () => {
                level.description = descInput.value;
            };

            const levelActions = availableRuleActions({ action: level.action });
            const levelAction = select(
                levelActions.map(v => [v, v]),
                levelActions.includes(level.action) ? level.action : levelActions[0] ?? 'none',
            );
            levelAction.name = `score-level-action-${index}`;

            const levelDelete = check('Delete message', level.deleteMessage);
            levelDelete.box.name = `score-level-delete-${index}`;
            const levelTimeout = input(String(level.timeoutSeconds), 'number');
            levelTimeout.min = '1';
            levelTimeout.max = '2419200';
            levelTimeout.step = '1';
            levelTimeout.name = `score-level-timeout-${index}`;
            levelTimeout.disabled = !canConfigureTimeouts;
            const levelTimeoutField = field(
                'Timeout duration, seconds',
                levelTimeout,
                canConfigureTimeouts ? undefined : 'Requires timeouts.configure capability to change.',
            );

            const syncLevelControls = () => {
                const act = levelAction.value as Action;
                level.action = act;
                const nonPunitive = act === 'none' || act === 'review';
                if (nonPunitive) {
                    level.deleteMessage = false;
                    levelDelete.box.checked = false;
                    levelDelete.box.disabled = true;
                } else {
                    levelDelete.box.disabled = Boolean(old && !canChangeActions);
                }
                levelTimeoutField.hidden = act !== 'timeout';
            };
            levelAction.onchange = () => {
                syncLevelControls();
                syncVerificationAndSummary();
            };
            levelDelete.box.onchange = () => {
                level.deleteMessage = levelDelete.box.checked;
            };
            levelTimeout.oninput = () => {
                const parsed = Number(levelTimeout.value);
                if (Number.isFinite(parsed)) {
                    level.timeoutSeconds = parsed;
                }
            };
            syncLevelControls();

            const removeBtn = button(
                'Remove',
                () => {
                    if (scoreLevels.length <= SCORE_LIMITS.minLevels) {
                        return;
                    }
                    scoreLevels.splice(index, 1);
                    renderScoreRows();
                    syncVerificationAndSummary();
                },
                'danger',
            );
            removeBtn.disabled = scoreLevels.length <= SCORE_LIMITS.minLevels;
            removeBtn.dataset.locked = String(removeBtn.disabled);

            return h(
                'div',
                { class: 'primitive-row' },
                h(
                    'div',
                    { class: 'primitive-row-head' },
                    badge(`LEVEL ${index}`, index === 0 ? 'neutral' : 'amber'),
                    removeBtn,
                ),
                h(
                    'div',
                    { class: 'primitive-row-grid' },
                    field('Level label', labelInput),
                    field('Graduated action', levelAction),
                ),
                field('Level criteria description', descInput),
                levelTimeoutField,
                levelDelete.node,
            );
        });
        scoreRowsContainer.replaceChildren(...rows);
    };

    const fillScoreDefinition = () => {
        scoreModality.value = admin() ? scoreDefinition.modality : 'image';
        scoreContextSource.value = scoreDefinition.contextSource ?? 'image_only';
        scoreQuestion.value = scoreDefinition.question;
        scoreInstructions.value = scoreDefinition.instructions;
        scoreLevels = structuredClone(scoreDefinition.levels);
        scoreContextField.hidden = scoreModality.value !== 'image';
        renderScoreRows();
    };
    scoreModality.onchange = () => {
        scoreContextField.hidden = scoreModality.value !== 'image';
    };
    fillScoreDefinition();

    const scoreFields = h(
        'section',
        { class: 'form-stack content-policy' },
        h('h3', {}, 'Ordered severity rubric (score)'),
        h(
            'p',
            { class: 'muted' },
            'Evaluates content on 2-10 ordered levels (0..N-1) mapped to graduated moderation actions. Severe levels (kick/ban) always require second verification and guild highImpactEnabled. Requires Settings opt-in.',
        ),
        field('Rubric starter template', scoreStarterChoice),
        button(
            'Load selected rubric starter',
            () => {
                const chosen = allowedScoreStarters.find(s => s.id === scoreStarterChoice.value);
                if (chosen) {
                    scoreDefinition = structuredClone(chosen.definition);
                    if (!old && !name.value.trim()) {
                        name.value = chosen.name;
                    }
                    fillScoreDefinition();
                    syncVerificationAndSummary();
                }
            },
            'quiet',
        ),
        h('div', { class: 'form-row' }, field('Modality', scoreModality), scoreContextField),
        field('Rubric question', scoreQuestion),
        field('Policy instructions and exclusions', scoreInstructions),
        h('h4', {}, `Ordered severity levels (${SCORE_LIMITS.minLevels}-${SCORE_LIMITS.maxLevels})`),
        scoreRowsContainer,
        h('div', { class: 'actions' }, addScoreLevelBtn),
    );

    // Category taxonomy (choice) editor
    const choiceStarterChoice = select(
        allowedChoiceStarters.map(s => [s.id, s.name]),
        defaultChoiceStarter.id,
    );
    choiceStarterChoice.name = 'choiceStarter';
    const choiceModalityOptions: [string, string][] = admin()
        ? [
              ['image', 'Image'],
              ['text', 'Message text (admin only)'],
          ]
        : [['image', 'Image']];
    const choiceModality = select(
        choiceModalityOptions,
        admin() ? choiceDefinition.modality : 'image',
    );
    choiceModality.name = 'choiceModality';
    const choiceContextSource = select(
        [
            ['image_only', 'Image only'],
            ['posting_message', 'Image + posting message (server opt-in required)'],
        ],
        choiceDefinition.contextSource ?? 'image_only',
    );
    choiceContextSource.name = 'choiceContextSource';
    const choiceContextField = field('Context source', choiceContextSource);
    const choiceQuestion = h('textarea', { rows: '3', maxlength: String(CHOICE_LIMITS.maxQuestionLength), name: 'choiceQuestion' });
    const choiceInstructions = h('textarea', { rows: '4', maxlength: String(CHOICE_LIMITS.maxInstructionsLength), name: 'choiceInstructions' });
    let choiceCategories: ChoiceCategory[] = structuredClone(choiceDefinition.categories);
    const choiceRowsContainer = h('div', { class: 'primitive-rows' });
    const addChoiceCategoryBtn = button(
        'Add category',
        () => {
            if (choiceCategories.length >= CHOICE_LIMITS.maxCategories) {
                return;
            }
            const nextNum = choiceCategories.length + 1;
            choiceCategories.push({
                key: `category_${nextNum}`,
                label: `Category ${nextNum}`,
                description: '',
                action: availableRuleActions().includes('review') ? 'review' : 'none',
                threshold: 0.75,
                deleteMessage: false,
                timeoutSeconds: 600,
                reviewChannelId: null,
            });
            renderChoiceRows();
            syncVerificationAndSummary();
        },
        'quiet',
    );

    const renderChoiceRows = () => {
        addChoiceCategoryBtn.disabled = choiceCategories.length >= CHOICE_LIMITS.maxCategories;
        addChoiceCategoryBtn.dataset.locked = String(addChoiceCategoryBtn.disabled);
        if (type.value !== 'choice') {
            choiceRowsContainer.replaceChildren();
            return;
        }
        const rows = choiceCategories.map((cat, index) => {
            const keyInput = input(cat.key);
            keyInput.placeholder = 'lowercase_key';
            keyInput.name = `choice-cat-key-${index}`;
            keyInput.oninput = () => {
                cat.key = keyInput.value.trim();
            };

            const labelInput = input(cat.label);
            labelInput.maxLength = CHOICE_LIMITS.maxLabelLength;
            labelInput.name = `choice-cat-label-${index}`;
            labelInput.oninput = () => {
                cat.label = labelInput.value;
            };

            const descInput = h('textarea', {
                rows: '2',
                maxlength: String(CHOICE_LIMITS.maxDescriptionLength),
                name: `choice-cat-desc-${index}`,
            });
            descInput.value = cat.description;
            descInput.oninput = () => {
                cat.description = descInput.value;
            };

            const catActions = availableRuleActions({ action: cat.action });
            const catAction = select(
                catActions.map(v => [v, v]),
                catActions.includes(cat.action) ? cat.action : catActions[0] ?? 'none',
            );
            catAction.name = `choice-cat-action-${index}`;

            const catThreshold = input(String(cat.threshold), 'number');
            catThreshold.min = '0.5';
            catThreshold.max = '1';
            catThreshold.step = 'any';
            catThreshold.name = `choice-cat-threshold-${index}`;
            catThreshold.oninput = () => {
                const parsed = Number(catThreshold.value);
                if (Number.isFinite(parsed)) {
                    cat.threshold = parsed;
                }
            };

            const reviewChannel = channelSelect(
                guildChannels,
                cat.reviewChannelId ?? '',
                'Default server log channel',
            );
            reviewChannel.name = `choice-cat-channel-${index}`;
            reviewChannel.onchange = () => {
                cat.reviewChannelId = reviewChannel.value || null;
            };

            const catDelete = check('Delete message', cat.deleteMessage);
            catDelete.box.name = `choice-cat-delete-${index}`;
            const catTimeout = input(String(cat.timeoutSeconds), 'number');
            catTimeout.min = '1';
            catTimeout.max = '2419200';
            catTimeout.step = '1';
            catTimeout.name = `choice-cat-timeout-${index}`;
            catTimeout.disabled = !canConfigureTimeouts;
            const catTimeoutField = field(
                'Timeout duration, seconds',
                catTimeout,
                canConfigureTimeouts ? undefined : 'Requires timeouts.configure capability to change.',
            );

            const syncCategoryControls = () => {
                const act = catAction.value as Action;
                cat.action = act;
                const nonPunitive = act === 'none' || act === 'review';
                if (nonPunitive) {
                    cat.deleteMessage = false;
                    catDelete.box.checked = false;
                    catDelete.box.disabled = true;
                } else {
                    catDelete.box.disabled = Boolean(old && !canChangeActions);
                }
                catTimeoutField.hidden = act !== 'timeout';
            };
            catAction.onchange = () => {
                syncCategoryControls();
                syncVerificationAndSummary();
            };
            catDelete.box.onchange = () => {
                cat.deleteMessage = catDelete.box.checked;
            };
            catTimeout.oninput = () => {
                const parsed = Number(catTimeout.value);
                if (Number.isFinite(parsed)) {
                    cat.timeoutSeconds = parsed;
                }
            };
            syncCategoryControls();

            const removeBtn = button(
                'Remove',
                () => {
                    if (choiceCategories.length <= CHOICE_LIMITS.minCategories) {
                        return;
                    }
                    choiceCategories.splice(index, 1);
                    renderChoiceRows();
                    syncVerificationAndSummary();
                },
                'danger',
            );
            removeBtn.disabled = choiceCategories.length <= CHOICE_LIMITS.minCategories;
            removeBtn.dataset.locked = String(removeBtn.disabled);

            return h(
                'div',
                { class: 'primitive-row' },
                h(
                    'div',
                    { class: 'primitive-row-head' },
                    badge(`CATEGORY ${index + 1}`, cat.action === 'none' ? 'neutral' : 'amber'),
                    removeBtn,
                ),
                h(
                    'div',
                    { class: 'primitive-row-grid' },
                    field('Category key (a-z, 0-9, _)', keyInput),
                    field('Display label', labelInput),
                ),
                field('Category criteria description', descInput),
                h(
                    'div',
                    { class: 'primitive-row-grid' },
                    field('Category action', catAction),
                    field('Category threshold (0.5-1.0)', catThreshold),
                ),
                field('Optional review destination channel', reviewChannel),
                catTimeoutField,
                catDelete.node,
            );
        });
        choiceRowsContainer.replaceChildren(...rows);
    };

    const fillChoiceDefinition = () => {
        choiceModality.value = admin() ? choiceDefinition.modality : 'image';
        choiceContextSource.value = choiceDefinition.contextSource ?? 'image_only';
        choiceQuestion.value = choiceDefinition.question;
        choiceInstructions.value = choiceDefinition.instructions;
        choiceCategories = structuredClone(choiceDefinition.categories);
        choiceContextField.hidden = choiceModality.value !== 'image';
        renderChoiceRows();
    };
    choiceModality.onchange = () => {
        choiceContextField.hidden = choiceModality.value !== 'image';
    };
    fillChoiceDefinition();

    const choiceFields = h(
        'section',
        { class: 'form-stack content-policy' },
        h('h3', {}, 'Multi-class category taxonomy (choice)'),
        h(
            'p',
            { class: 'muted' },
            'Classifies content into 2-255 mutually exclusive categories in a single pass, with per-category actions, thresholds, and optional review destination channels. Requires Settings opt-in.',
        ),
        field('Taxonomy starter template', choiceStarterChoice),
        button(
            'Load selected taxonomy starter',
            () => {
                const chosen = allowedChoiceStarters.find(s => s.id === choiceStarterChoice.value);
                if (chosen) {
                    choiceDefinition = structuredClone(chosen.definition);
                    if (!old && !name.value.trim()) {
                        name.value = chosen.name;
                    }
                    fillChoiceDefinition();
                    syncVerificationAndSummary();
                }
            },
            'quiet',
        ),
        h('div', { class: 'form-row' }, field('Modality', choiceModality), choiceContextField),
        field('Classification question', choiceQuestion),
        field('Policy instructions and exclusions', choiceInstructions),
        h('h4', {}, `Taxonomy categories (${CHOICE_LIMITS.minCategories}-${CHOICE_LIMITS.maxCategories})`),
        choiceRowsContainer,
        h('div', { class: 'actions' }, addChoiceCategoryBtn),
    );

    const updateThreshold = () => {
        const anyImage = type.value === 'any_image';
        threshold.disabled = matchPreset.disabled = anyImage;
        if (anyImage) {
            thresholdHelp.textContent =
                'Match thresholds do not apply to any-image rules. No Jev comparison is made.';
            return;
        }
        try {
            const value = matchThreshold(Number(threshold.value));
            if (type.value === 'score') {
                thresholdHelp.textContent = `Rule threshold ${value} · Graduated actions are configured per severity level (0..${Math.max(0, scoreLevels.length - 1)}).`;
                return;
            }
            if (type.value === 'choice') {
                thresholdHelp.textContent = `Rule threshold ${value} · Each category defines its own probability threshold (effective threshold combines rule, category, and action floor) and optional review channel.`;
                return;
            }
            const floor = floors[action.value as Action];
            const effective = effectiveThreshold(
                { threshold: value, action: action.value as Action },
                { thresholds: floors } as Settings,
            );
            thresholdHelp.textContent = `Rule threshold ${value} · Action floor ${floor} · Effective threshold ${effective}. Score >= ${effective} meets the threshold. ${floor > value ? 'The action floor overrides the selected rule value.' : 'The rule value is at least the action floor.'}`;
        } catch {
            thresholdHelp.textContent = 'Enter a threshold from 0.5 to 1.0 (inclusive).';
        }
    };
    matchPreset.onchange = () => {
        if (matchPreset.value !== 'custom') {
            threshold.value = String(MATCH_THRESHOLDS[matchPreset.value as 'standard' | 'strict']);
        }
        updateThreshold();
    };
    threshold.oninput = () => {
        matchPreset.value = presetFor(Number(threshold.value));
        updateThreshold();
    };

    const refField = field('Reference image', ref);
    const groupField = field('Image group', group);
    const timeoutPresetField = field('Timeout preset', presets);
    const timeoutField = field(
        'Timeout duration, seconds',
        timeout,
        canConfigureTimeouts ? undefined : 'Requires timeouts.configure capability to change.',
    );

    const update = () => {
        textFields.hidden = type.value !== 'text';
        contentFields.hidden = type.value !== 'content';
        scoreFields.hidden = type.value !== 'score';
        choiceFields.hidden = type.value !== 'choice';
        refField.hidden = type.value !== 'individual';
        groupField.hidden = type.value !== 'group';
        const showTimeout = action.value === 'timeout';
        timeoutPresetField.hidden = !showTimeout;
        timeoutField.hidden = !showTimeout;
        if (
            type.value === 'any_image' ||
            type.value === 'content' ||
            type.value === 'text' ||
            type.value === 'score' ||
            type.value === 'choice'
        ) {
            mode.value = 'exact';
            mode.disabled = true;
        } else {
            mode.disabled = false;
        }
        const supportsLocalize =
            type.value === 'content' ||
            (['individual', 'group', 'any_match'].includes(type.value) && mode.value === 'partial');
        localizeWrap.hidden = !supportsLocalize;
        if (!supportsLocalize) {
            localize.box.checked = false;
        } else if (!modelSupportsBox) {
            localize.box.checked = false;
            localize.box.disabled = true;
        } else {
            localize.box.disabled = false;
        }
        confidenceGateField.hidden = type.value === 'any_image';
        if (['none', 'review'].includes(action.value)) {
            deletion.box.checked = false;
            deletion.box.disabled = true;
        } else {
            deletion.box.disabled = Boolean(old && !canChangeActions);
        }
        automatic.box.disabled = Boolean(old && !canChangeActions);
        const hasSevereAction =
            isSevere(action.value as Action) ||
            (type.value === 'score' && scoreLevels.some(l => isSevere(l.action))) ||
            (type.value === 'choice' && choiceCategories.some(c => isSevere(c.action)));
        if (hasSevereAction) {
            verification.box.checked = true;
            verification.box.disabled = true;
        } else {
            verification.box.disabled = false;
        }
        renderScoreRows();
        renderChoiceRows();
        renderExemplarRows();
        updateThreshold();
    };
    syncVerificationAndSummary = () => {
        const hasSevereAction =
            isSevere(action.value as Action) ||
            (type.value === 'score' && scoreLevels.some(l => isSevere(l.action))) ||
            (type.value === 'choice' && choiceCategories.some(c => isSevere(c.action)));
        if (hasSevereAction) {
            verification.box.checked = true;
            verification.box.disabled = true;
        } else {
            verification.box.disabled = false;
        }
        updateThreshold();
    };

    type.onchange = update;
    mode.onchange = update;
    action.onchange = update;
    update();

    let dialog: HTMLDialogElement;
    const saveButton = button('Save rule', async () => {
        if (
            !admin() &&
            (type.value === 'text' ||
                (type.value === 'score' && scoreModality.value === 'text') ||
                (type.value === 'choice' && choiceModality.value === 'text'))
        ) {
            throw new Error('server_management_required');
        }
        const supportsLocalize =
            type.value === 'content' ||
            (['individual', 'group', 'any_match'].includes(type.value) && mode.value === 'partial');
        const supportsExemplars = ruleSupportsExemplars(type.value);
        const rawExemplars = supportsExemplars
            ? ruleExemplars.map((ex, index) => {
                  const live = liveExemplarInputs[index];
                  const imageId = (live ? live.img.value : ex.imageId).trim();
                  const label = ((live ? live.label.value : ex.label) === 'negative'
                      ? 'negative'
                      : 'positive') as RuleExemplarLabel;
                  const note = (live ? live.note.value : (ex.note ?? '')).trim();
                  return {
                      imageId,
                      label,
                      ...(note ? { note } : {}),
                  };
              })
            : [];
        const parsedExemplars = rawExemplars.length > 0 ? parseRuleExemplars(rawExemplars) : [];
        const rawGate = confidenceGate.value.trim();
        const parsedGate =
            type.value === 'any_image' || rawGate === ''
                ? null
                : parseConfidenceGate(Number(rawGate));
        const rule = {
            ...(type.value === 'text'
                ? {
                      text: parseText({
                          ...textDefinition,
                          question: textQuestion.value,
                          positive: textPositive.value,
                          negative: textNegative.value,
                          exceptions: textExceptions.value,
                          contextRequirements: textContext.value,
                          configured: textConfigured.box.checked,
                          requirePromotion: textPromotion.box.checked,
                      }),
                  }
                : {}),
            ...(type.value === 'content'
                ? {
                      content: parseContent({
                          ...definition,
                          version: CONTENT_VERSION,
                          question: question.value,
                          positive: positive.value,
                          negative: negative.value,
                          exceptions: exceptions.value,
                          contextRequirements: contextRequirements.value,
                          contextSource: contextSource.value,
                          requirePromotion: promotion.box.checked,
                          requireReadableText: readable.box.checked,
                          supporting: parseSupportingPredicates(support.value),
                      }),
                  }
                : {}),
            ...(type.value === 'score'
                ? {
                      score: parseScore({
                          version: SCORE_VERSION,
                          modality: scoreModality.value,
                          ...(scoreModality.value === 'image'
                              ? { contextSource: scoreContextSource.value }
                              : {}),
                          question: scoreQuestion.value,
                          instructions: scoreInstructions.value,
                          levels: scoreLevels.map((l, idx) => ({
                              score: idx,
                              label: l.label,
                              description: l.description,
                              action: l.action,
                              deleteMessage: l.deleteMessage,
                              timeoutSeconds: l.timeoutSeconds,
                          })),
                      }),
                  }
                : {}),
            ...(type.value === 'choice'
                ? {
                      choice: parseChoice({
                          version: CHOICE_VERSION,
                          modality: choiceModality.value,
                          ...(choiceModality.value === 'image'
                              ? { contextSource: choiceContextSource.value }
                              : {}),
                          question: choiceQuestion.value,
                          instructions: choiceInstructions.value,
                          categories: choiceCategories.map(c => ({
                              key: c.key,
                              label: c.label,
                              description: c.description,
                              action: c.action,
                              threshold: c.threshold,
                              deleteMessage: c.deleteMessage,
                              timeoutSeconds: c.timeoutSeconds,
                              reviewChannelId: c.reviewChannelId,
                          })),
                      }),
                  }
                : {}),
            ...(supportsLocalize && localize.box.checked ? { localize: true } : {}),
            ...(parsedGate !== null ? { confidenceGate: parsedGate } : {}),
            ...(parsedExemplars.length > 0 ? { exemplars: parsedExemplars } : {}),
            name: name.value,
            type: type.value,
            referenceId: type.value === 'individual' ? ref.value : null,
            groupId: type.value === 'group' ? group.value : null,
            mode: mode.value,
            threshold: Number(threshold.value),
            action: action.value,
            timeoutSeconds: Number(timeout.value),
            deleteMessage: deletion.box.checked,
            priority: Number(priority.value),
            enabled: enabled.box.checked,
            automatic: automatic.box.checked,
            secondVerification: verification.box.checked,
            reason: reason.value,
        };
        await api(old ? `rules/${old.id}` : 'rules', old ? 'PUT' : 'POST', {
            rule: parseRule(rule),
            ...(old ? { revision: old.revision } : {}),
        });
        dialog.close();
        await render();
    });

    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            unreadable
                ? h(
                      'div',
                      { class: 'notice error', role: 'alert' },
                      'Part of the saved rule cannot be read, so starter values are shown in its place and unreadable switches are set to their safer position. Check every field before saving.',
                  )
                : null,
            field('Rule name', name),
            h('div', { class: 'form-row' }, field('When', type), field('Matching mode', mode)),
            refField,
            groupField,
            textFields,
            contentFields,
            scoreFields,
            choiceFields,
            h(
                'div',
                { class: 'form-row' },
                field('Action', action),
                field('Threshold preset', matchPreset),
                field('Match score threshold', threshold),
                field('Priority', priority),
            ),
            thresholdHelp,
            h(
                'p',
                { class: 'muted' },
                'Standard and Strict are practical starting points that depend on the domain, model and images. Strict is a stricter threshold, not an accuracy guarantee. Action floors are configurable by server managers in Settings.',
            ),
            confidenceGateField,
            localizeWrap,
            exemplarSection,
            timeoutPresetField,
            timeoutField,
            field('Moderation reason', reason),
            enabled.node,
            automatic.node,
            deletion.node,
            verification.node,
        ),
        saveButton,
    );

    dialog = modal(
        old
            ? 'Edit rule'
            : initialType === 'text'
              ? 'Create native text rule'
              : initialType === 'score'
                ? 'Create severity rubric rule'
                : initialType === 'choice'
                  ? 'Create category taxonomy rule'
                  : 'Create rule',
        'Saving any rule edit clears its prior approval. An any-image rule requires no positive Jev match.',
        form,
        [saveButton],
    );
}

async function editTextRule(
    render: () => Promise<void>,
    old?: Rule,
    starterId = TEXT_STARTERS[0]!.id,
): Promise<void> {
    return openRuleEditor(render, { old, initialTextStarterId: starterId });
}

export async function editRule(
    render: () => Promise<void>,
    old?: Rule,
    initialContent?: ContentDefinition,
): Promise<void> {
    return openRuleEditor(render, { old, initialContent });
}

function renderMatchVisualDetails(
    matches: readonly Match[] | undefined,
    options: {
        rule?: Pick<Rule, 'type' | 'score' | 'choice' | 'confidenceGate'>;
        policyOutcome?: { action: string; reason: string };
        previewUrl?: string;
        transientPreview?: boolean;
        maxRows?: number;
        skipContentBase?: boolean;
    } = {},
): HTMLElement[] {
    const nodes: HTMLElement[] = [];
    const list = Array.isArray(matches) ? matches : [];
    const effectiveGate =
        options.rule?.confidenceGate ?? state.settings?.value.confidenceGate ?? null;
    const isPolicyLowConfidence = options.policyOutcome?.reason === 'low_confidence';

    for (const m of list) {
        if (m.score) {
            nodes.push(
                renderScoreEvidenceSummary(m.score, {
                    rule: options.rule,
                    policyOutcome: options.policyOutcome,
                    maxRows: options.maxRows,
                }),
            );
        }
        if (m.choice) {
            nodes.push(
                renderChoiceEvidenceSummary(m.choice, {
                    rule: options.rule,
                    policyOutcome: options.policyOutcome,
                    maxRows: options.maxRows,
                }),
            );
        }
        if (m.content && !options.skipContentBase) {
            const c = m.content;
            const lowConf =
                isPolicyLowConfidence || Boolean(c.blockedReasons?.includes('low_confidence'));
            const readMeter = renderConfidenceMeter('Readability confidence', c.readabilityConfidence, {
                lowConfidence: lowConf,
                gate: effectiveGate,
            });
            const readBars = renderProbabilityBars(
                'Readability probability distribution',
                c.readabilityProbabilities,
                { selectedKey: c.readability, maxRows: options.maxRows },
            );
            const ctxMeter = renderConfidenceMeter('Context confidence', c.contextConfidence, {
                lowConfidence: lowConf,
                gate: effectiveGate,
            });
            const ctxBars = renderProbabilityBars(
                'Context probability distribution',
                c.contextProbabilities,
                { selectedKey: c.context, maxRows: options.maxRows },
            );
            if (readMeter) nodes.push(readMeter);
            if (readBars) nodes.push(readBars);
            if (ctxMeter) nodes.push(ctxMeter);
            if (ctxBars) nodes.push(ctxBars);
        }
        if (m.text) {
            const t = m.text;
            const lowConf =
                isPolicyLowConfidence || Boolean(t.blockedReasons?.includes('low_confidence'));
            const ctxMeter = renderConfidenceMeter('Context confidence', t.contextConfidence, {
                lowConfidence: lowConf,
                gate: effectiveGate,
            });
            const ctxBars = renderProbabilityBars(
                'Context probability distribution',
                t.contextProbabilities,
                { selectedKey: t.context, maxRows: options.maxRows },
            );
            if (ctxMeter) nodes.push(ctxMeter);
            if (ctxBars) nodes.push(ctxBars);
        }
    }

    const boxes = list.flatMap(m => extractMatchBoxes(m));
    if (boxes.length) {
        if (options.previewUrl) {
            nodes.unshift(renderBoxOverlay(options.previewUrl, boxes, 'Submitted test image'));
        }
        const coords = renderBoxCoordinates(boxes, Boolean(options.transientPreview));
        if (coords) {
            nodes.push(coords);
        }
    }
    return nodes;
}

export function buildSanitizedTestEmbed(raw: {
    title?: string;
    description?: string;
    url?: string;
    footerText?: string;
}): DiscordEmbed | null {
    return sanitizeEmbed({
        title: raw.title,
        description: raw.description,
        url: raw.url,
        footerText: raw.footerText,
    });
}

export function renderEmbedPreviewCard(
    embed: DiscordEmbed | null,
    droppedUrl = false,
): HTMLElement | null {
    if (!embed && !droppedUrl) {
        return null;
    }
    return h(
        'div',
        { class: 'embed-preview-card' },
        h(
            'div',
            { class: 'credential-status' },
            badge('TRANSIENT EMBED PREVIEW', 'neutral'),
            embed?.title ? h('strong', {}, embed.title) : null,
        ),
        embed?.url ? h('p', {}, h('code', {}, embed.url)) : null,
        embed?.description ? h('p', {}, embed.description) : null,
        embed?.footerText ? h('small', {}, `Footer: ${embed.footerText}`) : null,
        droppedUrl
            ? h(
                  'small',
                  { class: 'error-text' },
                  'Non-http(s) or malformed embed URL was removed by client-side sanitization.',
              )
            : null,
    );
}

interface TransientTestContextControls {
    node: HTMLElement;
    embedTitle: HTMLInputElement;
    embedDescription: HTMLTextAreaElement;
    embedUrl: HTMLInputElement;
    embedFooter: HTMLInputElement;
    repliedToContent: HTMLTextAreaElement;
    getEmbeds: () => DiscordEmbed[];
    getRepliedTo: () => { content: string } | undefined;
    refreshPreview: () => void;
    clear: () => void;
}

function createTransientContextControls(heading: string): TransientTestContextControls {
    const embedTitle = input('');
    embedTitle.name = 'embedTitle';
    embedTitle.maxLength = 256;
    embedTitle.placeholder = 'Optional embed title (max 256 chars)';

    const embedDescription = h('textarea', {
        name: 'embedDescription',
        rows: '2',
        maxlength: String(MULTIMODAL_LIMITS.maxEmbedTextChars),
        placeholder: 'Optional embed description text',
    });

    const embedUrl = input('', 'url');
    embedUrl.name = 'embedUrl';
    embedUrl.maxLength = 2048;
    embedUrl.placeholder = 'https://example.com (optional http/https embed URL)';

    const embedFooter = input('');
    embedFooter.name = 'embedFooter';
    embedFooter.maxLength = 2048;
    embedFooter.placeholder = 'Optional embed footer text';

    const repliedToContent = h('textarea', {
        name: 'repliedToContent',
        rows: '2',
        maxlength: String(MULTIMODAL_LIMITS.maxReplyChars),
        placeholder: 'Optional same-guild replied-to message snippet (separate speaker; never stored)',
    });

    const previewContainer = h('div', { 'aria-live': 'polite' });

    const currentEmbed = (): DiscordEmbed | null =>
        buildSanitizedTestEmbed({
            title: embedTitle.value,
            description: embedDescription.value,
            url: embedUrl.value,
            footerText: embedFooter.value,
        });

    const refreshPreview = () => {
        const sanitized = currentEmbed();
        const droppedUrl = embedUrl.value.trim().length > 0 && !sanitized?.url;
        const card = renderEmbedPreviewCard(sanitized, droppedUrl);
        if (card) {
            previewContainer.replaceChildren(card);
        } else {
            previewContainer.replaceChildren();
        }
    };

    for (const control of [embedTitle, embedDescription, embedUrl, embedFooter]) {
        control.addEventListener('input', refreshPreview);
        control.addEventListener('change', refreshPreview);
    }

    const node = h(
        'section',
        { class: 'multimodal-fields form-stack' },
        h('h4', {}, heading),
        h(
            'p',
            { class: 'muted' },
            'Test embeds and replied-to snippets are sanitized client-side, remain strictly transient for this test call, and are never stored in SQL, logs, or exports.',
        ),
        field(
            'Optional transient replied-to snippet (same-guild speaker isolated)',
            repliedToContent,
            'Treated strictly as separate-speaker context; never attributed to the posting author or stored.',
        ),
        h(
            'div',
            { class: 'primitive-row-grid' },
            field('Optional transient embed title', embedTitle),
            field('Optional transient embed URL', embedUrl),
        ),
        field('Optional transient embed description', embedDescription),
        field('Optional transient embed footer', embedFooter),
        previewContainer,
    );

    return {
        node,
        embedTitle,
        embedDescription,
        embedUrl,
        embedFooter,
        repliedToContent,
        getEmbeds: () => {
            const sanitized = currentEmbed();
            return sanitized ? [sanitized] : [];
        },
        getRepliedTo: () => {
            const trimmed = repliedToContent.value.trim().slice(0, MULTIMODAL_LIMITS.maxReplyChars);
            return trimmed ? { content: trimmed } : undefined;
        },
        refreshPreview,
        clear: () => {
            embedTitle.value = '';
            embedDescription.value = '';
            embedUrl.value = '';
            embedFooter.value = '';
            repliedToContent.value = '';
            previewContainer.replaceChildren();
        },
    };
}

export function renderMultimodalTestResult(
    r: Record<string, unknown>,
    options: {
        rule: Pick<Rule, 'id' | 'name' | 'type' | 'action' | 'score' | 'choice' | 'confidenceGate'>;
        previews?: { name: string; url: string }[];
        imageCount?: number;
        hasCaption?: boolean;
        hasEmbeds?: boolean;
        hasReply?: boolean;
    },
): HTMLElement {
    const evaluation =
        r.evaluation && typeof r.evaluation === 'object'
            ? (r.evaluation as Record<string, unknown>)
            : null;
    const matches: Match[] = Array.isArray(r.matches)
        ? (r.matches as Match[])
        : Array.isArray(evaluation?.matches)
          ? (evaluation.matches as Match[])
          : [];
    const policyOutcome =
        r.policyOutcome && typeof r.policyOutcome === 'object'
            ? (r.policyOutcome as { action?: string; reason?: string; wouldExecute?: boolean })
            : undefined;
    const decision =
        r.decision && typeof r.decision === 'object'
            ? (r.decision as { ruleId?: string | null; action?: string; reason?: string })
            : undefined;
    const effectiveOutcome =
        policyOutcome?.action && policyOutcome?.reason
            ? { action: policyOutcome.action, reason: policyOutcome.reason }
            : decision?.action && decision?.reason
              ? { action: decision.action, reason: decision.reason }
              : undefined;
    const inputTokens =
        typeof r.inputTokens === 'number'
            ? r.inputTokens
            : typeof evaluation?.inputTokens === 'number'
              ? evaluation.inputTokens
              : 0;
    const firstMatch = matches[0];
    const predicted =
        typeof r.predicted === 'boolean'
            ? r.predicted
            : Boolean(
                  firstMatch?.score?.eligible ||
                      firstMatch?.choice?.eligible ||
                      firstMatch?.content?.status === 'detected' ||
                      (firstMatch && firstMatch.probability !== null && firstMatch.probability !== undefined),
              );
    const isLowConf =
        effectiveOutcome?.reason === 'low_confidence' ||
        Boolean(firstMatch?.content?.blockedReasons?.includes('low_confidence')) ||
        firstMatch?.score?.status === 'low_confidence' ||
        firstMatch?.choice?.status === 'low_confidence';

    const statusBadgeLabel =
        options.rule.type === 'content' && firstMatch?.content?.status
            ? firstMatch.content.status.replaceAll('_', ' ').toUpperCase()
            : options.rule.type === 'score' && firstMatch?.score
              ? `LEVEL ${firstMatch.score.selectedLevel.score} · ${firstMatch.score.status.replaceAll('_', ' ').toUpperCase()}`
              : options.rule.type === 'choice' && firstMatch?.choice
                ? `${firstMatch.choice.choice.toUpperCase()} · ${firstMatch.choice.status.replaceAll('_', ' ').toUpperCase()}`
                : typeof r.status === 'string' && r.status
                  ? r.status.replaceAll('_', ' ').toUpperCase()
                  : predicted
                    ? 'MATCH'
                    : 'NO MATCH';

    const previews = options.previews ?? [];
    const previewNodes: HTMLElement[] = [];
    if (previews.length > 0) {
        const claimed = new Set<Match>();
        const cards = previews.map((preview, idx) => {
            const matchedForIdx = matches.filter(m => m.attachmentId === `submitted_${idx}`);
            for (const m of matchedForIdx) {
                claimed.add(m);
            }
            const fallbackMatches =
                idx === 0
                    ? matches.filter(m => !/^submitted_\d+$/.test(m.attachmentId) && !claimed.has(m))
                    : [];
            const previewBoxes = [...matchedForIdx, ...fallbackMatches].flatMap(m =>
                extractMatchBoxes(m),
            );
            return previewBoxes.length
                ? renderBoxOverlay(preview.url, previewBoxes, preview.name)
                : h('img', {
                      src: preview.url,
                      alt: preview.name,
                      class: 'content-sample',
                  });
        });
        previewNodes.push(
            h('div', { class: 'multimodal-preview-grid' }, ...cards),
            h(
                'small',
                {},
                'Submitted preview images, embeds, and replied-to snippets remain transient in-browser only and are never persisted.',
            ),
        );
    }

    const visualNodes = renderMatchVisualDetails(matches, {
        rule: options.rule,
        policyOutcome: effectiveOutcome,
        transientPreview: previews.length > 0,
    });

    const attachmentCount =
        typeof r.attachmentCount === 'number'
            ? r.attachmentCount
            : (options.imageCount ?? previews.length);
    const contextParts: string[] = [];
    if (attachmentCount > 0) {
        contextParts.push(`${attachmentCount} image${attachmentCount === 1 ? '' : 's'}`);
    }
    if (options.hasCaption) contextParts.push('caption');
    if (options.hasEmbeds) contextParts.push('transient embed');
    if (options.hasReply) contextParts.push('transient replied-to snippet');

    const matchedRuleId = decision?.ruleId ?? firstMatch?.ruleId ?? (predicted ? options.rule.id : null);
    const probabilitySummary =
        typeof r.probability === 'number'
            ? `Model probability ${r.probability}${typeof r.effectiveThreshold === 'number' ? ` · effective threshold ${r.effectiveThreshold}` : ''}${typeof r.meetsThreshold === 'boolean' ? ` · meets threshold: ${r.meetsThreshold}` : ''}`
            : null;
    const accounting =
        r.accounting && typeof r.accounting === 'object'
            ? (r.accounting as {
                  attempts?: number;
                  estimatedCostMicros?: string | number | null;
                  currency?: string;
                  partial?: boolean;
              })
            : null;

    return h(
        'article',
        { class: 'content-result form-stack' },
        h(
            'div',
            { class: 'credential-status' },
            badge('MULTIMODAL STATE', 'neutral'),
            badge(
                statusBadgeLabel,
                predicted ||
                    isLowConf ||
                    firstMatch?.content?.status === 'insufficient_evidence'
                    ? 'amber'
                    : 'green',
            ),
            h('span', {}, `Total input tokens: ${inputTokens}`),
        ),
        ...previewNodes,
        ...visualNodes,
        h(
            'p',
            {},
            `Whole-message state evaluated: ${contextParts.join(' + ') || 'unified multimodal input'}.`,
        ),
        probabilitySummary ? h('p', {}, probabilitySummary) : null,
        h(
            'p',
            {},
            `Matched rule: ${matchedRuleId ?? 'none'} · Policy outcome: ${effectiveOutcome?.action ?? 'none'} / ${pretty(String(effectiveOutcome?.reason ?? (predicted ? 'detected' : 'no_match')))} · Total input tokens: ${inputTokens} · No action executed.`,
        ),
        accounting
            ? h(
                  'p',
                  { class: 'muted' },
                  `Provider attempts: ${accounting.attempts ?? 'unknown'}. Estimated cost: ${accounting.estimatedCostMicros === null || accounting.estimatedCostMicros === undefined ? 'unavailable' : `${money(String(accounting.estimatedCostMicros))} ${accounting.currency ?? ''}`.trim()}${accounting.partial ? ' (partial)' : ''}.`,
              )
            : null,
        typeof r.calibrationNote === 'string' && r.calibrationNote
            ? h('p', { class: 'notice' }, r.calibrationNote)
            : null,
    );
}

async function testTextRule(rule: RuleView): Promise<void> {
    const submitted = h('textarea', {
        rows: '7',
        placeholder: 'Paste the complete message; preserve quotations, Markdown and code blocks.',
    });
    const url = input('');
    url.placeholder = 'https://discord.com/channels/guild/channel/message';
    const source = select(
        [
            ['paste', 'Pasted message text'],
            ['message', 'Authorized same-guild message link'],
        ],
        'paste',
    );
    const expected = select(
        [
            ['unlabeled', 'Unlabeled / ambiguous'],
            ['positive', 'Should detect'],
            ['negative', 'Should not detect'],
        ],
        'unlabeled',
    );
    const transientCtx = createTransientContextControls(
        'Optional transient embeds & replied-to context',
    );
    const results = h('div', { 'aria-live': 'polite' });
    const historyContainer = h('div', { 'aria-live': 'polite' });
    const pasteField = field(
        'Complete message text',
        submitted,
        `Up to ${TEXT_LIMITS.characters} UTF-16 code units and ${TEXT_LIMITS.bytes} UTF-8 bytes. No silent truncation. Empty or unavailable text requires review.`,
    );
    const linkField = field('Discord message link', url);
    const update = () => {
        pasteField.hidden = source.value !== 'paste';
        linkField.hidden = source.value !== 'message';
    };
    source.onchange = update;
    update();

    let currentFingerprint: string | null =
        rule.approvalCurrent && rule.approval?.fingerprint ? rule.approval.fingerprint : null;
    const refreshCalibration = async () => {
        const trials = await api<CalibrationView[]>(`rules/${rule.id}/calibration`);
        renderCalibrationHistory(historyContainer, trials, currentFingerprint, true);
    };
    await refreshCalibration();

    const analyzeButton = button('Analyze text', async () => {
        results.replaceChildren(h('p', { role: 'status' }, 'Analyzing text…'));
        try {
            const embeds = transientCtx.getEmbeds();
            const repliedTo = transientCtx.getRepliedTo();
            const r = await runEvaluation(`rules/${rule.id}/test`, {
                ...(source.value === 'paste'
                    ? { text: submitted.value }
                    : { messageUrl: url.value.trim() }),
                ...(expected.value === 'unlabeled'
                    ? {}
                    : { expected: expected.value === 'positive' }),
                ...(embeds.length > 0 ? { embeds } : {}),
                ...(repliedTo ? { repliedTo } : {}),
            });
            const transientIncludedNote =
                embeds.length > 0 || repliedTo
                    ? h(
                          'p',
                          { class: 'muted' },
                          `Transient context included: ${[embeds.length > 0 ? 'embed' : null, repliedTo ? 'replied-to snippet' : null].filter(Boolean).join(' + ')}. Never persisted.`,
                      )
                    : null;
            const firstMatch = r.matches?.[0] as Match | undefined;
            const e = firstMatch?.text;
            const scoreEv = firstMatch?.score;
            const choiceEv = firstMatch?.choice;
            if (r.fingerprint || firstMatch?.policyFingerprint) {
                currentFingerprint = r.fingerprint ?? firstMatch?.policyFingerprint ?? currentFingerprint;
            }
            if (scoreEv || choiceEv) {
                const detailNodes = renderMatchVisualDetails(r.matches, {
                    rule,
                    policyOutcome: r.policyOutcome,
                });
                results.replaceChildren(
                    h(
                        'article',
                        { class: 'content-result form-stack' },
                        h(
                            'h3',
                            {},
                            pretty(String(r.status ?? scoreEv?.status ?? choiceEv?.status ?? 'evaluated')),
                        ),
                        ...detailNodes,
                        transientIncludedNote,
                        h(
                            'p',
                            {},
                            `Policy outcome: ${r.policyOutcome?.action ?? 'none'} / ${pretty(String(r.policyOutcome?.reason ?? 'not_detected'))}. Expected: ${r.expected ?? 'unlabeled / ambiguous'}. No action executed.`,
                        ),
                        h(
                            'p',
                            {},
                            `Input tokens from successful responses: ${r.inputTokens ?? 0}. Submitted text remained transient and was cleared.`,
                        ),
                    ),
                );
            } else {
                const lowConf =
                    r.policyOutcome?.reason === 'low_confidence' ||
                    Boolean(e?.blockedReasons?.includes('low_confidence'));
                const gate = rule.confidenceGate ?? state.settings?.value.confidenceGate ?? null;
                const ctxMeter = renderConfidenceMeter('Context confidence', e?.contextConfidence, {
                    lowConfidence: lowConf,
                    gate,
                });
                const ctxBars = renderProbabilityBars(
                    'Context probability distribution',
                    e?.contextProbabilities,
                    { selectedKey: e?.context },
                );
                results.replaceChildren(
                    h(
                        'article',
                        { class: 'test-result form-stack' },
                        h('h3', {}, String(r.status).replaceAll('_', ' ')),
                        h(
                            'p',
                            {},
                            `Model probability ${r.probability ?? 'unavailable (no result)'} · rule threshold ${r.ruleThreshold} · action floor ${r.actionFloor} · effective ${r.effectiveThreshold}`,
                        ),
                        h(
                            'p',
                            {},
                            `Context: ${e?.context}. Verification: ${r.verification ? JSON.stringify(r.verification) : 'not performed'}. Expected: ${r.expected ?? 'unlabeled / ambiguous'}.`,
                        ),
                        transientIncludedNote,
                        ctxMeter,
                        ctxBars,
                        h(
                            'p',
                            {},
                            `Policy outcome: ${r.policyOutcome?.action} / ${r.policyOutcome?.reason}. No action executed.`,
                        ),
                        h(
                            'p',
                            {},
                            `Input tokens from successful responses: ${r.inputTokens}. All attempts and estimated costs appear in Cost & Usage under native text analysis.`,
                        ),
                        h(
                            'p',
                            {},
                            `Evidence digest: ${e?.sampleSha256}. Prompt: ${e?.promptVersion}. Blocked: ${e?.blockedReasons?.join(', ') || 'none'}.`,
                        ),
                    ),
                );
            }
            submitted.value = '';
            transientCtx.clear();
            await refreshCalibration();
        } catch (e) {
            results.replaceChildren(
                h(
                    'p',
                    { role: 'alert' },
                    'Text analysis failed; no safe classification or punishment is authorized.',
                ),
            );
            throw e;
        }
    });

    const promptQuestion =
        rule.text?.question ?? rule.score?.question ?? rule.choice?.question ?? '';
    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            h('p', {}, promptQuestion),
            field('Text sample source', source),
            pasteField,
            linkField,
            transientCtx.node,
            field('Expected label', expected),
            results,
            h('h3', {}, 'Previous text calibration'),
            h(
                'p',
                { class: 'muted' },
                'The server marks which samples count: CURRENT samples count toward approval, NOT COUNTED samples match this configuration but do not add to the total, and STALE samples belong to an earlier configuration or model.',
            ),
            historyContainer,
        ),
        analyzeButton,
    );

    modal(
        (rule.type === 'score'
            ? 'Test severity rubric: '
            : rule.type === 'choice'
              ? 'Test category taxonomy: '
              : 'Test native text: ') + rule.name,
        'Tests never moderate users or delete messages. Submitted text, embeds, and reply snippets remain transient and are never stored; only digests, labels and structured results are retained.',
        form,
        [analyzeButton],
    );
}

async function testRule(rule: RuleView): Promise<void> {
    if (isTextModalityRule(rule)) {
        return testTextRule(rule);
    }
    const files = h('input', {
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        multiple: true,
    });
    const expected = select(
        [
            ['unlabeled', 'Do not label'],
            ['match', 'Should match'],
            ['nonmatch', 'Should not match'],
        ],
        'unlabeled',
    );
    const usesPostingContext =
        (rule.type === 'content' && rule.content?.contextSource === 'posting_message') ||
        (rule.type === 'score' && rule.score?.contextSource === 'posting_message') ||
        (rule.type === 'choice' && rule.choice?.contextSource === 'posting_message');
    const postingContext = h('textarea', {
        name: 'postingContext',
        rows: '3',
        maxlength: '2000',
        placeholder: 'Author-supplied posting message, only when explicitly configured',
    });
    const supportsMultimodal = rule.type !== 'any_image';
    const multimodalToggle = check(
        'Whole-message multimodal test',
        false,
        `Evaluate up to ${MULTIMODAL_LIMITS.maxAttachments} images together with optional caption, structured transient embeds, and transient same-guild replied-to snippet in ONE unified multimodal Jev state. All test inputs remain transient and are never stored.`,
    );
    multimodalToggle.box.name = 'multimodal';
    const multimodalCtx = createTransientContextControls(
        'Whole-message transient embeds & replied-to context',
    );
    const multimodalCaptionField = field(
        'Optional whole-message caption / posting text',
        postingContext,
        'Evaluated transiently alongside submitted images and embeds in one multimodal state; never stored.',
    );
    const multimodalFieldsContainer = h('div', { class: 'form-stack', hidden: true });
    const syncMultimodalFields = () => {
        if (!supportsMultimodal || !multimodalToggle.box.checked) {
            multimodalFieldsContainer.hidden = true;
            multimodalFieldsContainer.replaceChildren();
            return;
        }
        multimodalFieldsContainer.hidden = false;
        multimodalFieldsContainer.replaceChildren(
            ...(usesPostingContext ? [] : [multimodalCaptionField]),
            multimodalCtx.node,
        );
    };
    multimodalToggle.box.addEventListener('change', syncMultimodalFields);
    syncMultimodalFields();

    const source = select(
        [
            ['upload', 'Local files'],
            ['message', 'Discord message link'],
            ...(can('images.view') ? ([['library', 'Image library']] as [string, string][]) : []),
        ],
        'upload',
    );
    const messageUrl = input('');
    messageUrl.placeholder = 'https://discord.com/channels/guild/channel/message';
    const library = h('select', { multiple: true, size: '6' });
    if (can('images.view')) {
        for (const image of await api<ReferenceImage[]>('images')) {
            library.append(h('option', { value: image.id }, image.name));
        }
    }
    const uploadField = field('Sample images', files);
    const messageField = field('Discord message link', messageUrl);
    const libraryField = field(
        'Library images (select one or more)',
        library,
        'Identical references produce exact_hash results and do not count toward approval. Use content rules or non-identical references.',
    );
    const updateSource = () => {
        uploadField.hidden = source.value !== 'upload';
        messageField.hidden = source.value !== 'message';
        libraryField.hidden = source.value !== 'library';
    };
    source.onchange = updateSource;
    updateSource();

    const results = h('div', { 'aria-live': 'polite' });
    const historyContainer = h('div', { 'aria-live': 'polite' });
    let currentFingerprint: string | null =
        rule.approvalCurrent && rule.approval?.fingerprint ? rule.approval.fingerprint : null;
    const refreshCalibration = async () => {
        const trials = await api<CalibrationView[]>(`rules/${rule.id}/calibration`);
        renderCalibrationHistory(historyContainer, trials, currentFingerprint, false);
    };
    await refreshCalibration();

    const runButton = button('Run tests', async () => {
        const labels = {
            ...(usesPostingContext ? { context: postingContext.value } : {}),
            ...(expected.value !== 'unlabeled'
                ? { expected: expected.value === 'match' }
                : {}),
        };
        results.replaceChildren();
        if (supportsMultimodal && multimodalToggle.box.checked) {
            const captionText = postingContext.value.trim();
            const embeds = multimodalCtx.getEmbeds();
            const repliedTo = multimodalCtx.getRepliedTo();
            const sharedMultimodal = {
                multimodal: true,
                ...(captionText ? { postingContext: captionText } : {}),
                ...(embeds.length > 0 ? { embeds } : {}),
                ...(repliedTo ? { repliedTo } : {}),
                ...(expected.value !== 'unlabeled'
                    ? { expected: expected.value === 'match' }
                    : {}),
            };
            let response: Record<string, unknown>;
            let previews: { name: string; url: string }[] = [];
            let imageCount: number | undefined;
            if (source.value === 'upload') {
                const selectedFiles = files.files ? Array.from(files.files) : [];
                if (!selectedFiles.length) {
                    throw new Error('Select sample images');
                }
                if (selectedFiles.length > MULTIMODAL_LIMITS.maxAttachments) {
                    throw new Error(
                        `Whole-message multimodal test supports up to ${MULTIMODAL_LIMITS.maxAttachments} images at once.`,
                    );
                }
                const encodedImages: string[] = [];
                previews = [];
                for (const file of selectedFiles) {
                    const encoded = await base64(file);
                    encodedImages.push(encoded);
                    previews.push({
                        name: file.name,
                        url: `data:${file.type || 'application/octet-stream'};base64,${encoded}`,
                    });
                }
                imageCount = encodedImages.length;
                response = await runEvaluation(`rules/${rule.id}/test`, {
                    images: encodedImages,
                    ...sharedMultimodal,
                });
            } else if (source.value === 'library') {
                const selectedIds = Array.from(library.selectedOptions).map(o => o.value);
                if (!selectedIds.length) {
                    throw new Error('Select library images');
                }
                if (selectedIds.length > MULTIMODAL_LIMITS.maxAttachments) {
                    throw new Error(
                        `Whole-message multimodal test supports up to ${MULTIMODAL_LIMITS.maxAttachments} images at once.`,
                    );
                }
                imageCount = selectedIds.length;
                response = await runEvaluation(`rules/${rule.id}/test`, {
                    imageIds: selectedIds,
                    ...sharedMultimodal,
                });
            } else {
                response = await runEvaluation(`rules/${rule.id}/test`, {
                    messageUrl: messageUrl.value.trim(),
                    ...sharedMultimodal,
                });
            }
            const firstMatch = Array.isArray(response.matches)
                ? (response.matches[0] as Match | undefined)
                : undefined;
            if (typeof response.fingerprint === 'string' && response.fingerprint) {
                currentFingerprint = response.fingerprint;
            } else if (firstMatch?.policyFingerprint) {
                currentFingerprint = firstMatch.policyFingerprint;
            }
            results.replaceChildren(
                renderMultimodalTestResult(response, {
                    rule,
                    previews,
                    imageCount,
                    hasCaption: Boolean(captionText),
                    hasEmbeds: embeds.length > 0,
                    hasReply: Boolean(repliedTo),
                }),
            );
            multimodalCtx.clear();
            if (!usesPostingContext) {
                postingContext.value = '';
            }
            await refreshCalibration();
            message(
                'Multimodal whole-message test finished. Submitted images, embeds, and reply snippets remained transient.',
            );
            return;
        }
        if (source.value !== 'upload') {
            const body =
                source.value === 'message'
                    ? { messageUrl: messageUrl.value.trim() }
                    : { imageIds: Array.from(library.selectedOptions).map(o => o.value) };
            const response = await runEvaluation(`rules/${rule.id}/test`, {
                ...body,
                ...labels,
            });
            for (const [index, r] of response.results.entries()) {
                if (r.fingerprint) {
                    currentFingerprint = r.fingerprint;
                }
                const visualNodes = renderMatchVisualDetails(r.matches, {
                    rule,
                    policyOutcome: r.policyOutcome,
                    transientPreview: false,
                });
                results.append(
                    h(
                        'article',
                        { class: 'test-result form-stack' },
                        h(
                            'strong',
                            {},
                            `Sample ${index + 1}: ${r.predicted ? 'MATCH' : 'NO MATCH'}`,
                        ),
                        h(
                            'p',
                            {},
                            r.calibrationNote ??
                                'Evaluated using the standard rule test path. No action executed.',
                        ),
                        ...visualNodes,
                        h('pre', { class: 'code-block' }, JSON.stringify(r, null, 2)),
                    ),
                );
            }
            await refreshCalibration();
            message(
                'Tests finished. Labeled samples use the same normalized SHA-256 deduplication and cost ledger.',
            );
            return;
        }
        if (!files.files?.length) {
            throw new Error('Select sample images');
        }
        let succeeded = 0;
        for (const file of Array.from(files.files)) {
            try {
                const encoded = await base64(file);
                const r = await runEvaluation(`rules/${rule.id}/test`, {
                    base64: encoded,
                    ...labels,
                });
                succeeded++;
                if (r.fingerprint) {
                    currentFingerprint = r.fingerprint;
                }
                if (r.calibrationNote) {
                    results.append(h('p', { class: 'notice' }, r.calibrationNote));
                }
                const matches: Match[] = Array.isArray(r.matches) ? r.matches : [];
                const previewUrl = `data:${file.type || 'application/octet-stream'};base64,${encoded}`;
                const boxes = matches.flatMap(m => extractMatchBoxes(m));
                const effectiveGate =
                    rule.confidenceGate ?? state.settings?.value.confidenceGate ?? null;
                const isLowConf =
                    r.policyOutcome?.reason === 'low_confidence' ||
                    Boolean(matches[0]?.content?.blockedReasons?.includes('low_confidence')) ||
                    matches[0]?.score?.status === 'low_confidence' ||
                    matches[0]?.choice?.status === 'low_confidence';

                if (rule.type === 'content') {
                    const evidence = matches[0]?.content;
                    const mediaPreview = boxes.length
                        ? renderBoxOverlay(previewUrl, boxes, 'Submitted test image')
                        : h('img', {
                              src: previewUrl,
                              alt: 'Submitted test image',
                              class: 'content-sample',
                          });
                    const readMeter = renderConfidenceMeter(
                        'Readability confidence',
                        evidence?.readabilityConfidence,
                        { lowConfidence: isLowConf, gate: effectiveGate },
                    );
                    const readBars = renderProbabilityBars(
                        'Readability probability distribution',
                        evidence?.readabilityProbabilities,
                        { selectedKey: evidence?.readability },
                    );
                    const ctxMeter = renderConfidenceMeter(
                        'Context confidence',
                        evidence?.contextConfidence,
                        { lowConfidence: isLowConf, gate: effectiveGate },
                    );
                    const ctxBars = renderProbabilityBars(
                        'Context probability distribution',
                        evidence?.contextProbabilities,
                        { selectedKey: evidence?.context },
                    );
                    const boxCoords = boxes.length ? renderBoxCoordinates(boxes, true) : null;
                    results.append(
                        h(
                            'article',
                            { class: 'content-result form-stack' },
                            mediaPreview,
                            boxCoords,
                            h(
                                'h3',
                                {},
                                evidence?.status?.replaceAll('_', ' ') ?? 'Not evaluated',
                            ),
                            h(
                                'p',
                                {},
                                `Context included: ${usesPostingContext ? postingContext.value : 'Image only'}`,
                            ),
                            h(
                                'p',
                                {},
                                `Depicted-content predicate: ${evidence?.depictedProbability} · Readability: ${evidence?.readability} · Post context: ${evidence?.context} · Promotion predicate: ${evidence?.promotionProbability}`,
                            ),
                            readMeter,
                            readBars,
                            ctxMeter,
                            ctxBars,
                            h(
                                'p',
                                {},
                                `Blocked reasons: ${evidence?.blockedReasons?.join(', ') || 'none'} · Verification: ${JSON.stringify(evidence?.verification ?? 'not requested')}`,
                            ),
                            h(
                                'p',
                                {},
                                `Model: ${matches[0]?.model} · Prompt: ${evidence?.promptVersion} · Preset: ${evidence?.definition?.preset} v${evidence?.definition?.presetVersion}`,
                            ),
                            h(
                                'p',
                                {},
                                `Provider attempts: ${r.accounting?.attempts ?? 'unknown'}. Estimated cost: ${r.accounting?.estimatedCostMicros === null || !r.accounting ? 'unavailable' : money(r.accounting.estimatedCostMicros) + ' ' + r.accounting.currency}${r.accounting?.partial ? ' (partial)' : ''}. Policy outcome: ${r.policyOutcome?.action}; ${r.policyOutcome?.reason}.`,
                            ),
                            h(
                                'p',
                                {},
                                `Policy eligible: ${r.predicted}. Test never executes enforcement. Intended action: ${rule.action}.`,
                            ),
                            h(
                                'pre',
                                { class: 'code-block' },
                                JSON.stringify(evidence?.signals ?? {}, null, 2),
                            ),
                        ),
                    );
                } else if (rule.type === 'score' || rule.type === 'choice') {
                    const mediaPreview = boxes.length
                        ? renderBoxOverlay(previewUrl, boxes, 'Submitted test image')
                        : h('img', {
                              src: previewUrl,
                              alt: 'Submitted test image',
                              class: 'content-sample',
                          });
                    const visualNodes = renderMatchVisualDetails(matches, {
                        rule,
                        policyOutcome: r.policyOutcome,
                        transientPreview: true,
                    });
                    results.append(
                        h(
                            'article',
                            { class: 'content-result form-stack' },
                            mediaPreview,
                            h(
                                'small',
                                {},
                                'Preview image bytes remain transient in-browser only and are never persisted.',
                            ),
                            ...visualNodes,
                            h(
                                'p',
                                {},
                                `Context included: ${usesPostingContext ? postingContext.value : 'Image only'}. Policy eligible: ${r.predicted}. Test never executes enforcement.`,
                            ),
                        ),
                    );
                } else if (boxes.length) {
                    results.append(
                        h(
                            'article',
                            { class: 'content-result form-stack' },
                            renderBoxOverlay(previewUrl, boxes, 'Submitted test image'),
                            renderBoxCoordinates(boxes, true),
                        ),
                    );
                }
                const thresholdSummary = r.hashComparisons
                    ? 'Exact normalized-image match; numerical thresholds do not apply'
                    : r.thresholdApplies === false
                      ? 'Any-image policy; numerical thresholds do not apply'
                      : `Model probability ${r.probability} / rule ${r.ruleThreshold} / action floor ${r.actionFloor} / effective ${r.effectiveThreshold} / meets threshold: ${r.meetsThreshold}`;
                const statusBadgeLabel =
                    rule.type === 'content'
                        ? (matches[0]?.content?.status?.replaceAll('_', ' ').toUpperCase() ?? 'NOT EVALUATED')
                        : rule.type === 'score' && matches[0]?.score
                          ? `LEVEL ${matches[0].score.selectedLevel.score} · ${matches[0].score.status.replaceAll('_', ' ').toUpperCase()}`
                          : rule.type === 'choice' && matches[0]?.choice
                            ? `${matches[0].choice.choice.toUpperCase()} · ${matches[0].choice.status.replaceAll('_', ' ').toUpperCase()}`
                            : r.predicted
                              ? 'MATCH'
                              : 'NO MATCH';
                results.append(
                    h(
                        'div',
                        { class: 'test-result' },
                        h('strong', {}, file.name),
                        badge(
                            statusBadgeLabel,
                            r.predicted ||
                                isLowConf ||
                                matches[0]?.content?.status === 'insufficient_evidence'
                                ? 'amber'
                                : 'green',
                        ),
                        h(
                            'span',
                            {},
                            `${thresholdSummary} / ${r.hashComparisons ?? 0} hash-handled comparisons / ${r.inputTokens} reported input tokens from successful responses (retry usage is in the request ledger) / No action executed`,
                        ),
                    ),
                );
            } catch (error) {
                results.append(
                    h(
                        'div',
                        { class: 'notice error' },
                        `${file.name}: Evaluation failed. No policy decision or punishment authorized. ${error instanceof Error ? error.message : 'Processing failure'}`,
                    ),
                );
            }
        }
        if (succeeded > 0) {
            await refreshCalibration();
        }
        message(
            'Tests finished. Labeled examples were stored without retaining their uploaded image bytes.',
        );
    });

    const ruleContextInfo: HTMLElement[] =
        rule.type === 'content'
            ? [
                  usesPostingContext
                      ? field('Posting context', postingContext)
                      : h(
                            'p',
                            { class: 'muted' },
                            'Context source: Image only (posting message text is not used for this rule).',
                        ),
                  h('p', {}, rule.content?.question ?? ''),
                  h(
                      'p',
                      { class: 'muted' },
                      `Positive: ${rule.content?.positive} · Negative: ${rule.content?.negative} · Exceptions: ${rule.content?.exceptions}`,
                  ),
              ]
            : rule.type === 'score' || rule.type === 'choice'
              ? [
                    usesPostingContext
                        ? field('Posting context', postingContext)
                        : h(
                              'p',
                              { class: 'muted' },
                              'Context source: Image only (posting message text is not used for this rule).',
                          ),
                    h('p', {}, rule.score?.question ?? rule.choice?.question ?? ''),
                    h(
                        'p',
                        { class: 'muted' },
                        rule.score?.instructions ?? rule.choice?.instructions ?? '',
                    ),
                ]
              : [];

    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('Sample source', source),
            uploadField,
            messageField,
            libraryField,
            ...ruleContextInfo,
            ...(supportsMultimodal ? [multimodalToggle.node, multimodalFieldsContainer] : []),
            field('Expected result for these images', expected),
            results,
            h('h3', {}, 'Recent calibration samples'),
            h(
                'p',
                { class: 'muted' },
                'The server marks which samples count: CURRENT samples count toward approval, NOT COUNTED samples match this configuration but do not add to the total, and STALE samples belong to an earlier configuration or model.',
            ),
            historyContainer,
        ),
        runButton,
    );

    modal(
        'Test: ' + rule.name,
        'Tests never moderate a Discord user. Use distinct representative positive and negative examples; synthetic examples alone do not establish real-world accuracy.',
        form,
        [runButton],
    );
}

interface ComparisonSideView {
    model: string;
    probability: number | null;
    predicted: boolean;
    status?: string;
    effectiveThreshold?: number | null;
    inputTokens: number;
    exactHash?: boolean;
    matches?: Match[];
    policyOutcome?: {
        action: string;
        reason: string;
        wouldExecute?: boolean;
    };
}

interface TargetCalibrationView {
    positives: number;
    negatives: number;
    requiredPositives: number;
    requiredNegatives: number;
    truePositives: number;
    falsePositives: number;
    conflictingLabels: boolean;
    exactHashFalsePositive: boolean;
    ready: boolean;
}

interface ComparisonResultView {
    ruleId: string;
    currentModel: string;
    targetModel: string;
    current: ComparisonSideView;
    target: ComparisonSideView;
    flipped: boolean;
    probabilityDelta: number | null;
    totalInputTokens: number;
    targetFingerprint: string;
    calibrationRecorded: boolean;
    calibrationNote?: string | null;
    targetCalibration?: TargetCalibrationView;
    sampleSha256?: string;
}

function formatComparisonProbability(side: ComparisonSideView): string {
    if (side.exactHash) {
        return 'Exact normalized-image match';
    }
    if (side.probability === null || side.probability === undefined) {
        return 'Unavailable';
    }
    return side.probability.toFixed(4);
}

function formatProbabilityDelta(delta: number | null | undefined): string {
    if (delta === null || delta === undefined || !Number.isFinite(delta)) {
        return 'n/a';
    }
    const sign = delta >= 0 ? '+' : '';
    return `${sign}${delta.toFixed(4)}`;
}

function renderComparisonCard(
    r: ComparisonResultView,
    isText: boolean,
    sampleLabel?: string,
    rule?: Pick<Rule, 'type' | 'score' | 'choice' | 'confidenceGate'>,
): HTMLElement {
    const decisionLabel = (side: ComparisonSideView) =>
        isText
            ? side.predicted
                ? 'DETECTED'
                : 'NOT DETECTED'
            : side.predicted
              ? 'MATCH'
              : 'NO MATCH';
    const outcomeLabel = (side: ComparisonSideView) =>
        side.policyOutcome
            ? `${side.policyOutcome.action} (${pretty(side.policyOutcome.reason)})`
            : side.status
              ? pretty(side.status)
              : 'n/a';

    const headerParts: HTMLElement[] = [
        badge(r.flipped ? 'DECISION CHANGED' : 'MATCHES CURRENT', r.flipped ? 'amber' : 'green'),
        badge(
            r.calibrationRecorded ? 'PRE-CALIBRATION RECORDED' : 'COMPARISON ONLY',
            r.calibrationRecorded ? 'green' : 'neutral',
        ),
    ];
    if (sampleLabel) {
        headerParts.unshift(h('strong', {}, sampleLabel));
    } else if (r.sampleSha256) {
        headerParts.unshift(h('strong', {}, `Sample ${r.sampleSha256.slice(0, 12)}`));
    }

    const tc = r.targetCalibration;
    const preCalibrationNode = tc
        ? h(
              'p',
              { class: 'muted' },
              `Target pre-calibration (${r.targetModel}): ${tc.positives}/${tc.requiredPositives} positive · ${tc.negatives}/${tc.requiredNegatives} negative · ${
                  tc.falsePositives > 0
                      ? `${tc.falsePositives} false positive(s) blocking approval`
                      : tc.conflictingLabels
                        ? 'conflicting labels blocking approval'
                        : tc.exactHashFalsePositive
                          ? 'exact-hash false positive blocking approval'
                          : tc.ready
                            ? 'Ready for approval after switching model in Settings'
                            : 'More labeled examples required before approval'
              }.`,
          )
        : h(
              'p',
              { class: 'muted' },
              r.calibrationRecorded
                  ? `Pre-calibration sample saved for ${r.targetModel} (fingerprint ${r.targetFingerprint.slice(0, 12)}).`
                  : `Comparison only; no pre-calibration trial was recorded for ${r.targetModel}.`,
          );

    const currentDetails = renderMatchVisualDetails(r.current.matches, {
        rule,
        policyOutcome: r.current.policyOutcome,
        maxRows: 6,
    });
    const targetDetails = renderMatchVisualDetails(r.target.matches, {
        rule,
        policyOutcome: r.target.policyOutcome,
        maxRows: 6,
    });
    const sideDetails =
        currentDetails.length || targetDetails.length
            ? h(
                  'div',
                  { class: 'columns' },
                  h(
                      'div',
                      { class: 'form-stack' },
                      h('strong', {}, `Current (${r.currentModel}) evidence`),
                      ...(currentDetails.length
                          ? currentDetails
                          : [h('small', {}, 'No distribution or box evidence.')]),
                  ),
                  h(
                      'div',
                      { class: 'form-stack' },
                      h('strong', {}, `Target (${r.targetModel}) evidence`),
                      ...(targetDetails.length
                          ? targetDetails
                          : [h('small', {}, 'No distribution or box evidence.')]),
                  ),
              )
            : null;

    return h(
        'article',
        { class: 'test-result form-stack' },
        h('div', { class: 'credential-status' }, ...headerParts),
        table(
            ['Metric', `Current (${r.currentModel})`, `Target (${r.targetModel})`],
            [
                ['Probability', formatComparisonProbability(r.current), formatComparisonProbability(r.target)],
                ['Predicted decision', decisionLabel(r.current), decisionLabel(r.target)],
                ['Policy outcome', outcomeLabel(r.current), outcomeLabel(r.target)],
                ['Input tokens', String(r.current.inputTokens), String(r.target.inputTokens)],
            ],
        ),
        sideDetails,
        h(
            'p',
            {},
            `Probability delta (${r.targetModel} − ${r.currentModel}): ${formatProbabilityDelta(r.probabilityDelta)} · Total input tokens: ${r.totalInputTokens} · No action executed.`,
        ),
        preCalibrationNode,
        r.calibrationNote ? h('p', { class: 'notice' }, r.calibrationNote) : null,
    );
}

async function compareRuleModel(rule: RuleView): Promise<void> {
    const isText = isTextModalityRule(rule);
    if (isText && !admin()) {
        throw new Error('server_management_required');
    }
    const currentModel = state.settings?.value.model ?? null;
    const targetModelSelect = select(
        JEV_MODEL_LIST.map(spec => {
            const ltsNote = spec.lts && spec.ltsUntil ? `LTS through ${spec.ltsUntil}` : 'Non-LTS';
            const ctx = spec.longContextTokens
                ? `${Math.round(spec.defaultContextTokens / 1024)}K / ${Math.round(spec.longContextTokens / 1024)}K ctx`
                : `${Math.round(spec.defaultContextTokens / 1024)}K ctx`;
            const currentSuffix = currentModel && spec.id === currentModel ? ' (current)' : '';
            return [spec.id, `${spec.id} · ${ltsNote} · ${ctx}${currentSuffix}`];
        }),
        defaultComparisonTargetModel(currentModel),
    );
    targetModelSelect.name = 'targetModel';

    const usesPostingContext =
        (rule.type === 'content' && rule.content?.contextSource === 'posting_message') ||
        (rule.type === 'score' && rule.score?.contextSource === 'posting_message') ||
        (rule.type === 'choice' && rule.choice?.contextSource === 'posting_message');
    const submittedText = h('textarea', {
        rows: '6',
        placeholder: 'Paste the complete message; preserve quotations, Markdown and code blocks.',
    });
    const files = h('input', {
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        multiple: true,
    });
    const postingContext = h('textarea', {
        rows: '3',
        maxlength: '2000',
        placeholder: 'Author-supplied posting message, only when explicitly configured',
    });
    const messageUrl = input('');
    messageUrl.placeholder = 'https://discord.com/channels/guild/channel/message';
    const library = h('select', { multiple: true, size: '6' });
    if (!isText && can('images.view')) {
        for (const image of await api<ReferenceImage[]>('images')) {
            library.append(h('option', { value: image.id }, image.name));
        }
    }

    const sourceOptions: [string, string][] = isText
        ? [
              ['paste', 'Pasted message text'],
              ['message', 'Authorized same-guild message link'],
          ]
        : [
              ['upload', 'Local files'],
              ['message', 'Discord message link'],
              ...(can('images.view') ? ([['library', 'Image library']] as [string, string][]) : []),
          ];
    const source = select(sourceOptions, isText ? 'paste' : 'upload');

    const pasteField = field(
        'Complete message text',
        submittedText,
        `Up to ${TEXT_LIMITS.characters} UTF-16 code units and ${TEXT_LIMITS.bytes} UTF-8 bytes. Submitted text stays transient.`,
    );
    const uploadField = field('Sample images', files);
    const messageField = field('Discord message link', messageUrl);
    const libraryField = field(
        'Library images (select one or more)',
        library,
        'Identical references produce exact_hash results and do not count toward approval.',
    );

    const updateSource = () => {
        pasteField.hidden = !isText || source.value !== 'paste';
        uploadField.hidden = isText || source.value !== 'upload';
        messageField.hidden = source.value !== 'message';
        libraryField.hidden = isText || source.value !== 'library';
    };
    source.onchange = updateSource;
    updateSource();

    const expected = select(
        [
            ['unlabeled', 'Unlabeled (compare only)'],
            ['positive', isText ? 'Should detect' : 'Should match'],
            ['negative', isText ? 'Should not detect' : 'Should not match'],
        ],
        'unlabeled',
    );
    expected.name = 'expected';
    const recordCalibration = check(
        'Record pre-calibration for target model',
        false,
        'Saves only the SHA-256 sample digest and target-model verdict under the candidate model fingerprint so you can pre-calibrate before switching Settings.',
    );
    recordCalibration.box.name = 'recordCalibration';
    const updateCalibrationToggle = () => {
        if (expected.value === 'unlabeled') {
            recordCalibration.box.checked = false;
            recordCalibration.box.disabled = true;
        } else {
            recordCalibration.box.disabled = false;
        }
    };
    expected.onchange = updateCalibrationToggle;
    updateCalibrationToggle();

    const results = h('div', { 'aria-live': 'polite' });
    const historyContainer = h('div', { 'aria-live': 'polite' });
    const localizeTargetWarning = h('div', { class: 'notice', 'aria-live': 'polite', hidden: true });
    const updateTargetModelWarning = () => {
        const selectedTarget = targetModelSelect.value;
        if (rule.localize && !jevModelSupportsPrimitive(selectedTarget, 'box')) {
            localizeTargetWarning.hidden = false;
            localizeTargetWarning.replaceChildren(
                badge('BOX UNSUPPORTED', 'amber'),
                ' ',
                `${selectedTarget} does not support diagnostic box localization enabled on this rule. Select jev-1.14.0 or jev-1.16.0.`,
            );
        } else {
            localizeTargetWarning.hidden = true;
            localizeTargetWarning.replaceChildren();
        }
    };
    updateTargetModelWarning();
    const targetFingerprints = new Map<string, string>();
    let calibrationSeq = 0;

    const refreshTargetCalibrations = async () => {
        const seq = ++calibrationSeq;
        const selectedTarget = targetModelSelect.value;
        const trials = await api<CalibrationView[]>(
            `rules/${rule.id}/calibrations?targetModel=${encodeURIComponent(selectedTarget)}`,
        );
        if (seq !== calibrationSeq) {
            return;
        }
        renderCalibrationHistory(
            historyContainer,
            trials,
            targetFingerprints.get(selectedTarget) ?? null,
            isText,
            selectedTarget,
        );
    };
    targetModelSelect.onchange = () => {
        updateTargetModelWarning();
        void refreshTargetCalibrations().catch(fail);
    };
    await refreshTargetCalibrations();

    const compareButton = button('Compare models', async () => {
        const selectedTarget = targetModelSelect.value;
        const wantsCalibration = recordCalibration.box.checked;
        if (wantsCalibration && expected.value === 'unlabeled') {
            throw new Error('Select an expected outcome before recording pre-calibration.');
        }
        const sharedPayload = {
            targetModel: selectedTarget,
            ...(usesPostingContext ? { postingContext: postingContext.value } : {}),
            ...(expected.value !== 'unlabeled'
                ? { expected: expected.value === 'positive' }
                : {}),
            ...(wantsCalibration ? { recordCalibration: true } : {}),
        };

        results.replaceChildren(h('p', { role: 'status' }, 'Comparing active and target models…'));

        if (isText) {
            const payload =
                source.value === 'paste'
                    ? { ...sharedPayload, text: submittedText.value }
                    : { ...sharedPayload, messageUrl: messageUrl.value.trim() };
            const r = await runEvaluation<ComparisonResultView>(
                `rules/${rule.id}/compare-model`,
                payload,
            );
            if (r.targetFingerprint) {
                targetFingerprints.set(selectedTarget, r.targetFingerprint);
            }
            results.replaceChildren(renderComparisonCard(r, true, undefined, rule));
            submittedText.value = '';
            await refreshTargetCalibrations();
            message(
                `Compared ${r.currentModel} vs ${r.targetModel}. ${r.calibrationRecorded ? 'Pre-calibration recorded for target model.' : 'No action executed.'}`,
            );
            return;
        }

        if (source.value !== 'upload') {
            const body =
                source.value === 'message'
                    ? { messageUrl: messageUrl.value.trim() }
                    : { imageIds: Array.from(library.selectedOptions).map(o => o.value) };
            const response = await runEvaluation<{
                results: ComparisonResultView[];
                currentModel: string;
                targetModel: string;
                targetFingerprint: string;
                calibrationRecorded: boolean;
            }>(`rules/${rule.id}/compare-model`, {
                ...sharedPayload,
                ...body,
            });
            if (response.targetFingerprint) {
                targetFingerprints.set(selectedTarget, response.targetFingerprint);
            }
            results.replaceChildren(
                ...response.results.map((r, index) =>
                    renderComparisonCard(r, false, `Sample ${index + 1}`, rule),
                ),
            );
            await refreshTargetCalibrations();
            message(
                `Compared ${response.results.length} sample(s) on ${response.currentModel} vs ${response.targetModel}.`,
            );
            return;
        }

        if (!files.files?.length) {
            throw new Error('Select sample images');
        }
        results.replaceChildren();
        let succeeded = 0;
        for (const file of Array.from(files.files)) {
            try {
                const encoded = await base64(file);
                const r = await runEvaluation<ComparisonResultView>(
                    `rules/${rule.id}/compare-model`,
                    {
                        ...sharedPayload,
                        base64: encoded,
                    },
                );
                succeeded++;
                if (r.targetFingerprint) {
                    targetFingerprints.set(selectedTarget, r.targetFingerprint);
                }
                results.append(renderComparisonCard(r, false, file.name, rule));
            } catch (error) {
                results.append(
                    h(
                        'div',
                        { class: 'notice error', role: 'alert' },
                        `${file.name}: Model comparison failed. ${error instanceof Error ? error.message : 'Processing failure'}`,
                    ),
                );
            }
        }
        if (succeeded > 0) {
            await refreshTargetCalibrations();
            message(
                'Model comparison finished. Submitted sample bytes remained transient; no action executed.',
            );
        }
    });

    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            h(
                'p',
                { class: 'muted' },
                `Active server model: ${currentModel ?? 'configured in Settings'}. Comparing models runs both the active and candidate models under model_migration_test accounting and never moderates users or changes Settings.`,
            ),
            field('Candidate target model', targetModelSelect),
            localizeTargetWarning,
            field('Sample source', source),
            pasteField,
            uploadField,
            messageField,
            libraryField,
            ...(usesPostingContext ? [field('Posting context', postingContext)] : []),
            field('Expected outcome (optional)', expected),
            recordCalibration.node,
            results,
            h('h3', {}, 'Target-model pre-calibration history'),
            h(
                'p',
                { class: 'muted' },
                'Pre-calibration trials stored for the selected candidate model count toward approval once you switch the server model in Settings.',
            ),
            historyContainer,
        ),
        compareButton,
    );

    modal(
        'Compare model: ' + rule.name,
        'Run a transient sample side-by-side against the active model and a candidate Jev release before migrating.',
        form,
        [compareButton],
    );
}

function approvalEligibility(value: unknown): ApprovalEligibilityView | null {
    const v = value as Partial<ApprovalEligibilityView> | null;
    return v && typeof v.fingerprint === 'string' && typeof v.approvable === 'boolean' && v.readiness
        ? (v as ApprovalEligibilityView)
        : null;
}

async function approveRule(rule: Rule, render: () => Promise<void>): Promise<void> {
    const eligibility = approvalEligibility(
        await api<unknown>(`rules/${rule.id}/calibration?view=eligibility`),
    );
    const note = h('textarea', {
        rows: '4',
        placeholder: 'Describe the representative samples and false-positive risks you reviewed.',
    });
    const ack = check(
        'I reviewed the evidence and accept the remaining false-positive risk.',
        false,
    );
    let dialog: HTMLDialogElement;
    const approveButton = button('Approve current configuration', async () => {
        if (!eligibility?.approvable) {
            throw new Error(eligibility?.blocker ?? 'Approval eligibility is unavailable');
        }
        if (!ack.box.checked) {
            throw new Error('Acknowledge the remaining risk');
        }
        // Binds the approval to the configuration shown here; the server refuses any other.
        await api(`rules/${rule.id}/approve`, 'POST', {
            note: note.value,
            fingerprint: eligibility.fingerprint,
        });
        dialog.close();
        await render();
    });
    approveButton.disabled = !eligibility?.approvable;
    approveButton.dataset.locked = String(approveButton.disabled);
    const r = eligibility?.readiness;
    const status = h(
        'p',
        { class: eligibility?.approvable ? 'notice' : 'notice error', role: 'status' },
        eligibility
            ? eligibility.approvable
                ? 'The server reports that this configuration can be approved. '
                : `This configuration cannot be approved now: ${pretty(eligibility.blocker ?? 'not_permitted')}. `
            : 'The server did not report whether this configuration can be approved. Close this dialog and try again.',
        r && r.requiredPositives + r.requiredNegatives > 0
            ? `Counted samples on ${eligibility!.model}: ${r.positives}/${r.requiredPositives} positive, ${r.negatives}/${r.requiredNegatives} negative.`
            : null,
    );
    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            status,
            field('Approval note (at least 20 characters)', note),
            ack.node,
        ),
        approveButton,
    );
    dialog = modal(
        'Approve: ' + rule.name,
        rule.type === 'any_image'
            ? 'This rule applies to every supported image in selected channels, without a Jev similarity result.'
            : 'Kick and ban require at least 5 distinct positive and 20 distinct negative samples; other actions require at least one of each. These counts are safeguards, not statistical accuracy guarantees.',
        form,
        [approveButton],
    );
}

export async function rulesPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    const rules = can('rules.view') ? await api<ListedRule[]>('rules') : [];
    if (!parent.isConnected) {
        return;
    }
    parent.append(
        h(
            'div',
            { class: 'notice' },
            'Default precedence: individual image → group → any matched reference → image content analysis → native text → severity rubric (score) → category taxonomy (choice) → any image. Higher numeric priority overrides this order. One user-level sanction per message.',
        ),
    );
    if (can('rules.create')) {
        parent.append(
            h(
                'div',
                { class: 'actions section-actions' },
                button('Create rule', () => editRule(render)),
                admin() ? button('Create text rule', () => editTextRule(render), 'quiet') : null,
            ),
        );
    }
    if (can('rules.view')) {
        parent.append(textStarterPanel(render));
    }
    parent.append(
        panel(
            'Moderation rules',
            'Rules do not run automatically until their current configuration is approved and enforcement is enabled.',
            rules.length
                ? table(
                      ['Rule', 'Trigger', 'Action', 'Threshold / priority', 'Approval', 'Manage'],
                      rules.map(r => {
                          const textModality = isTextModalityRule(r);
                          const issue = r.configurationIssue ?? null;
                          const triggerDetail =
                              r.type === 'any_image'
                                  ? 'No Jev comparison'
                                  : r.type === 'text'
                                    ? (r.text?.question ?? 'Text predicate')
                                    : r.type === 'content'
                                      ? (r.content?.question ?? 'Content predicate')
                                      : r.type === 'score'
                                        ? `${r.score?.modality ?? 'image'} rubric (${r.score?.levels?.length ?? 0} levels): ${r.score?.question ?? ''}`
                                        : r.type === 'choice'
                                          ? `${r.choice?.modality ?? 'image'} taxonomy (${r.choice?.categories?.length ?? 0} classes): ${r.choice?.question ?? ''}`
                                          : r.mode;
                          return [
                              h(
                                  'div',
                                  {},
                                  h('strong', {}, r.name),
                                  h('small', {}, r.enabled ? 'Enabled' : 'Disabled'),
                              ),
                              h(
                                  'div',
                                  {},
                                  pretty(r.type),
                                  h('small', {}, triggerDetail),
                                  r.localize ? h('small', {}, 'Diagnostic box localization enabled') : null,
                                  r.exemplars?.length
                                      ? h(
                                            'div',
                                            { class: 'exemplar-badge-row' },
                                            badge(
                                                `${r.exemplars.length} EXEMPLAR${r.exemplars.length === 1 ? '' : 'S'}`,
                                                'neutral',
                                            ),
                                        )
                                      : null,
                              ),
                              h(
                                  'div',
                                  {},
                                  badge(
                                      r.type === 'score'
                                          ? 'GRADUATED'
                                          : r.type === 'choice'
                                            ? 'PER CATEGORY'
                                            : r.action,
                                  ),
                                  r.deleteMessage ? h('small', {}, 'Also delete message') : null,
                              ),
                              h(
                                  'div',
                                  {},
                                  r.type === 'any_image' ? 'Not applicable' : `${r.threshold}`,
                                  h('small', {}, `Priority ${r.priority}`),
                                  r.confidenceGate !== undefined && r.confidenceGate !== null
                                      ? h('small', {}, `Confidence gate ${formatPercent(r.confidenceGate)}`)
                                      : null,
                              ),
                              issue
                                  ? h(
                                        'div',
                                        {},
                                        badge(
                                            issue === 'text_policy_configuration_required'
                                                ? 'CONFIGURATION REQUIRED'
                                                : 'INVALID',
                                            issue === 'text_policy_configuration_required' ? 'amber' : 'red',
                                        ),
                                        h(
                                            'small',
                                            {},
                                            `${pretty(issue)}. This rule is not evaluated or enforced until it is edited and saved.`,
                                        ),
                                    )
                                  : badge(
                                        r.approvalCurrent ? 'CURRENT' : 'REQUIRED',
                                        r.approvalCurrent ? 'green' : 'amber',
                                    ),
                              h(
                                  'div',
                                  { class: 'actions wrap' },
                                  can('rules.edit') && (!textModality || admin())
                                      ? button('Edit', () => editRule(render, r), 'quiet')
                                      : null,
                                  can('matching.test') && !issue
                                      ? button('Test', () => testRule(r), 'quiet')
                                      : null,
                                  can('matching.test') && !issue && (!textModality || admin()) && r.type !== 'any_image'
                                      ? button('Compare model', () => compareRuleModel(r), 'quiet')
                                      : null,
                                  admin() && !issue
                                      ? button('Approve', () => approveRule(r, render), 'quiet')
                                      : null,
                                  can('rules.delete') && (!textModality || admin())
                                      ? button(
                                            'Delete',
                                            async () => {
                                                if (await confirmAction('Delete rule?', r.name)) {
                                                    await api(`rules/${r.id}`, 'DELETE', {
                                                        revision: r.revision,
                                                    });
                                                    await render();
                                                }
                                            },
                                            'danger',
                                        )
                                      : null,
                              ),
                          ];
                      }),
                  )
                : empty(
                      'No rules configured',
                      'Create a native text policy, image-content rule, severity rubric, category taxonomy, or reference-image matching rule.',
                  ),
        ),
    );
}
