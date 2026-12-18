export function canonicalValue(value: unknown): unknown {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol')
        return null;
    if (value === null || typeof value !== 'object')
        return value;
    if (Array.isArray(value))
        return Array.from({ length: value.length }, (_, i) => canonicalValue(value[i]));
    const record = value as Record<string, unknown>;
    const entries: [string, unknown][] = [];
    for (const key of Object.keys(record).sort()) {
        const entry = record[key];
        if (entry !== undefined && typeof entry !== 'function' && typeof entry !== 'symbol')
            entries.push([key, canonicalValue(entry)]);
    }
    return Object.fromEntries(entries);
}

export function canonicalJson(value: unknown): string {
    return JSON.stringify(canonicalValue(value));
}
