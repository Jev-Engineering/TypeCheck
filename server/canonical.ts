// Canonical JSON for hashes and MACs: object keys sorted, undefined properties
// omitted (as JSON.stringify omits them), built in one pass and serialized once.
// Canonical hashing also works with MySQL JSON key reordering.
export function canonical(value: unknown, compare?: (a: string, b: string) => number): string {
    const sorted = (v: unknown): unknown => {
        if (Array.isArray(v))
            return v.map(sorted);
        if (v === null || typeof v !== 'object')
            return v;
        const o = v as Record<string, unknown>;
        // fromEntries keeps keys such as __proto__ as own data properties.
        return Object.fromEntries(Object.keys(o).filter(k => o[k] !== undefined).sort(compare).map(k => [k, sorted(o[k])]));
    };
    return JSON.stringify(sorted(value)) ?? 'null';
}
