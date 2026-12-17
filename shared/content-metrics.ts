export interface LabeledContentResult {
    category: string;
    language: string;
    split: 'tuning' | 'held_out';
    expected: boolean | null;
    predicted: boolean | null;
}

export function contentMetrics(rows: LabeledContentResult[]) {
    const groups = new Map<string, LabeledContentResult[]>();
    for (const r of rows) {
        for (const key of [`${r.split}/all`, `${r.split}/category/${r.category}`, `${r.split}/language/${r.language}`]) {
            let bucket = groups.get(key);
            if (!bucket) {
                bucket = [];
                groups.set(key, bucket);
            }
            bucket.push(r);
        }
    }
    return Object.fromEntries([...groups].map(([key, rs]) => {
        let tp = 0;
        let fp = 0;
        let fn = 0;
        let tn = 0;
        let abstentions = 0;
        let ambiguousLabels = 0;
        for (const r of rs) {
            if (r.predicted === null)
                abstentions++;
            if (r.expected === null)
                ambiguousLabels++;
            if (r.expected !== null && r.predicted !== null) {
                if (r.expected && r.predicted)
                    tp++;
                else if (!r.expected && r.predicted)
                    fp++;
                else if (r.expected && !r.predicted)
                    fn++;
                else
                    tn++;
            }
        }
        return [key, {
            total: rs.length,
            tp,
            fp,
            fn,
            tn,
            precision: tp + fp ? tp / (tp + fp) : null,
            recall: tp + fn ? tp / (tp + fn) : null,
            abstentions,
            coverage: rs.length ? (rs.length - abstentions) / rs.length : null,
            ambiguousLabels,
            note: 'Precision/recall exclude abstentions and ambiguous labels; inspect coverage alongside them.',
        }];
    }));
}
