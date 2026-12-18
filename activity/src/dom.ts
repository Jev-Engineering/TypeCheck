export type Child = Node | string | number | false | null | undefined;

const DIRECT_PROPERTIES = new Set([
    'value',
    'checked',
    'disabled',
    'multiple',
    'selected',
    'type',
    'placeholder',
    'name',
    'min',
    'max',
    'step',
    'accept',
    'autocomplete',
    'required',
]);

let buttonErrorHandler: (error: unknown) => void = error => {
    console.error(error);
};

export function setButtonErrorHandler(handler: (error: unknown) => void): void {
    buttonErrorHandler = handler;
}

export function pretty(s: string): string {
    if (s === 'severe_threshold_must_not_be_lower') {
        return 'Action floors must satisfy timeout <= kick <= ban.';
    }
    if (s === 'match_threshold_must_be_a_finite_number_from_0.5_to_1.0') {
        return 'Match threshold must be a finite number from 0.5 to 1.0 (inclusive).';
    }
    return s.replaceAll('_', ' ');
}

export function h<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs: Record<string, unknown> = {},
    ...children: Child[]
): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) {
            continue;
        }
        if (key.startsWith('on') && typeof value === 'function') {
            el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
        } else if (key === 'class') {
            el.className = String(value);
        } else if (key in el && DIRECT_PROPERTIES.has(key)) {
            (el as Record<string, unknown>)[key] = value;
        } else {
            el.setAttribute(key, String(value));
        }
    }
    for (const child of children) {
        if (child !== null && child !== undefined && child !== false) {
            el.append(child instanceof Node ? child : document.createTextNode(String(child)));
        }
    }
    return el;
}

export function button(
    label: string,
    run: () => void | Promise<unknown>,
    kind = 'primary',
): HTMLButtonElement {
    const b = h('button', { type: 'button', class: `button ${kind}` }, label);
    b.addEventListener('click', () => {
        if (b.disabled || b.getAttribute('aria-busy') === 'true') {
            return;
        }
        b.disabled = true;
        b.setAttribute('aria-busy', 'true');
        Promise.resolve()
            .then(run)
            .catch(error => buttonErrorHandler(error))
            .finally(() => {
                b.removeAttribute('aria-busy');
                b.disabled = b.dataset.locked === 'true';
            });
    });
    return b;
}

export function field(label: string, control: HTMLElement, hint?: string): HTMLLabelElement {
    return h(
        'label',
        { class: 'field' },
        h('span', { class: 'field-label' }, label),
        control,
        hint ? h('small', {}, hint) : null,
    );
}

export function input(value: string, type = 'text'): HTMLInputElement {
    return h('input', { type, value });
}

export function check(
    label: string,
    checked: boolean,
    hint?: string,
): { box: HTMLInputElement; node: HTMLLabelElement } {
    const box = h('input', { type: 'checkbox', checked });
    const node = h(
        'label',
        { class: 'check' },
        box,
        h('span', {}, label, hint ? h('small', {}, hint) : null),
    );
    return { box, node };
}

export function select(options: [string, string][], value: string): HTMLSelectElement {
    const s = h('select');
    for (const [id, name] of options) {
        s.append(h('option', { value: id }, name));
    }
    s.value = value;
    return s;
}

export function badge(label: string, kind = 'neutral'): HTMLSpanElement {
    return h('span', { class: `badge ${kind}` }, label);
}

export function frame<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    cls: string,
    title: Child,
    ...children: Child[]
): HTMLElementTagNameMap[K] {
    return h(
        tag,
        { class: `${cls} window` },
        h('div', { class: 'window-bar' }, title),
        h('div', { class: 'window-body' }, ...children),
    );
}

export function panel(title: string, subtitle?: string, ...children: Child[]): HTMLElement {
    return frame(
        'section',
        'panel',
        h('h2', {}, title),
        subtitle ? h('p', { class: 'muted panel-sub' }, subtitle) : null,
        ...children,
    );
}

export function date(s: string): string {
    return new Date(s).toLocaleString();
}

export function table(headers: string[], rows: Child[][]): HTMLDivElement {
    return h(
        'div',
        { class: 'table-scroll' },
        h(
            'table',
            {},
            h(
                'thead',
                {},
                h('tr', {}, ...headers.map(t => h('th', { scope: 'col' }, t))),
            ),
            h(
                'tbody',
                {},
                ...rows.map(row =>
                    h(
                        'tr',
                        {},
                        ...row.map(c =>
                            h(
                                'td',
                                {
                                    class:
                                        typeof c === 'string' || typeof c === 'number'
                                            ? 'cell-data'
                                            : undefined,
                                },
                                c,
                            ),
                        ),
                    ),
                ),
            ),
        ),
    );
}

export function empty(title: string, detail: string): HTMLDivElement {
    return h('div', { class: 'empty' }, h('h3', {}, title), h('p', {}, detail));
}

export async function base64(file: File): Promise<string> {
    if (file.size > 8 * 1024 * 1024) {
        throw new Error('Maximum image size is 8 MiB');
    }
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]!);
        reader.onerror = reject;
        reader.readAsDataURL(file);
    });
}

export async function base64Preview(file: File): Promise<string> {
    return `data:${file.type};base64,${await base64(file)}`;
}

export function download(blob: Blob, name: string): void {
    const url = URL.createObjectURL(blob);
    const link = h('a', { href: url, download: name });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
