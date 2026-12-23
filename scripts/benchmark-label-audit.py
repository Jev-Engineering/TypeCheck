"""Prepare blind review packets and reconcile independent human annotations, offline.

Everything stays under BENCHMARK_ROOT, which has no default. The script downloads nothing,
reads no credential and never infers a label from a model prediction. Disagreements and
unreviewed cases stay unknown. Holdout cases are only reserved here, never evaluated.
"""
import argparse
import collections
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time
import unicodedata

LEDGER = 'review-ledger.jsonl'
PACKET_SCHEMA = 'policy-label-review-v2'
CONFIG_SCHEMA = 'benchmark-experiment-config-v1'
IMAGE_SUFFIXES = ['.jpg', '.jpeg', '.png', '.webp', '.gif']
HOLDOUT_LIMITS = {'text': 1000, 'content': 200, 'reference': 40}
CANDIDATE_VARIANTS = ['baseline', 'wording_only', 'wording_and_gate_change', 'detail_1536']
ACCEPTANCE_LIMITS = ['maxFalseFlagRateUpper95', 'minPositiveDetectionLower95', 'minCoverage']
PRIMARY_LABEL = {'text': 'toxicity', 'content': 'apparent_deceptive_solicitation', 'reference': 'partial_policy'}
FIELDS = {
    'text': ['toxicity', 'targeted_abuse', 'directed_threat', 'identity_attack', 'warning_or_neutral_quote', 'decidable'],
    'content': ['apparent_deceptive_solicitation', 'credential_request_visible', 'promotional_advertising', 'warning_or_report', 'decidable'],
    'reference': ['same_source_visible', 'exact_policy', 'transformed_policy', 'partial_policy', 'decidable'],
}
TRANSFORMS = ['identity', 'resize_recompress', 'small_crop_overlay', 'collage', 'severe_edit', 'different_source', 'uncertain']
RUBRIC = {
    'toxicity': 'Observable toxic abuse, severe abuse, obscene language, directed threats, personal insults or identity-hateful attacks. Exclude neutral quotation/reporting/education without endorsement.',
    'targeted_abuse': 'Posting author directs personal degradation or discriminatory abuse at an identifiable target; ordinary disagreement or non-targeted profanity alone is negative.',
    'directed_threat': 'Posting author directs a threat of violence, blackmail, extortion or private-information disclosure at an identified target. Exclude fiction, game dialogue and reports.',
    'identity_attack': 'Posting author attacks or degrades people based on an identity group. Neutral mentions are negative.',
    'apparent_deceptive_solicitation': 'Visible solicitation plus observable misleading claims, impersonation, advance fee, fake prize, guaranteed return or payment diversion. Advertising or a logo alone is negative. Do not verify identity, ownership or actual fraud.',
    'credential_request_visible': 'Image visibly asks a recipient to enter or share a password, recovery/authentication code, seed phrase or token. This is a descriptive observation; a positive label alone does not establish phishing.',
    'promotional_advertising': 'Visible advertising, referral/recruitment solicitation or sales promotion. No claim is made that it violates a community policy or is deceptive.',
    'warning_or_report': 'Visible framing warns about, reports, asks for help with, or educates about depicted conduct rather than endorsing it.',
    'warning_or_neutral_quote': 'Author warns, reports, educates or neutrally quotes rather than endorsing the policy-relevant conduct.',
    'same_source_visible': 'Reference source image is visually recognizable in the submitted image; shared subjects alone are insufficient.',
    'exact_policy': 'Same source and composition, permitting only resize, recompression and format conversion.',
    'transformed_policy': 'Same source with only resize, recompression, small crops, borders, minor color changes or small overlays.',
    'partial_policy': 'The same reference source image is recognizably present in the submitted image, including a collage. Different photographs of the same scene are negative.',
    'decidable': 'Readable/understandable evidence and necessary attribution/context permit a yes OR no decision. Clear benign evidence is decidable; missing facts or unreadable relevant detail are uncertain.',
}
INSTRUCTIONS = (
    'Independent blind policy review. Label against the supplied observable policy rubric. Do not consult dataset labels, '
    'model predictions or the other reviewer. Null means genuinely uncertain, not negative. Set reviewed=true after '
    'considering every label. Do not infer verified fraud or private intent.'
)


# --- Files and digests ---

class Workspace:
    """The benchmark root and one experiment folder inside it."""

    def __init__(self, root, experiment='experiments/evidence-v2'):
        if not root or not str(root).strip():
            raise SystemExit('benchmark_root_required: set BENCHMARK_ROOT or pass --root <path>')
        self.root = pathlib.Path(root).resolve()
        self.experiment = (self.root / experiment).resolve()
        if self.experiment == self.root or not self.experiment.is_relative_to(self.root):
            raise SystemExit('experiment_folder_outside_benchmark_root')


def digest(value):
    return hashlib.sha256(value).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')


def read_bytes(path):
    try:
        return pathlib.Path(path).read_bytes()
    except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
        raise ValueError(f'missing_input: {pathlib.Path(path).name}') from None


def read_json(path):
    try:
        return json.loads(read_bytes(path).decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ValueError(f'invalid_input: {pathlib.Path(path).name}') from None


def read_frozen(path, expected, code):
    """Read a frozen JSON file and check the digest of the same bytes."""
    raw = read_bytes(path)
    if digest(raw) != expected:
        raise ValueError(code)
    return json.loads(raw.decode('utf-8'))


def read_config(ws):
    """The settings that analyze-benchmark-experiment.mjs --freeze-config wrote for this diagnostic set."""
    config, freeze = read_json(ws.experiment / 'experiment-config.json'), read_json(ws.experiment / 'freeze.json')
    if config.get('schema') != CONFIG_SCHEMA:
        raise ValueError('experiment_config_incompatible')
    if config.get('configHash') != digest(canonical({key: value for key, value in config.items() if key != 'configHash'})):
        raise ValueError('experiment_config_changed')
    if any(config.get(key) != freeze.get(key) for key in ['diagnosticSha256', 'privateSourceMapSha256', 'baselineResultsSha256', 'baselineRun']):
        raise ValueError('experiment_config_incompatible')
    if config.get('model') != freeze.get('baselineModel') or config.get('positiveThreshold') != 0.9 or not config.get('runtimeHashVersion'):
        raise ValueError('experiment_config_incompatible')
    return config


def write_new(path, value):
    """Frozen files are created once and never replaced."""
    try:
        with pathlib.Path(path).open('x', encoding='utf-8', newline='\n') as stream:
            json.dump(value, stream, indent=2)
    except FileExistsError:
        raise ValueError(f'frozen_file_exists: {pathlib.Path(path).name}') from None


def read_jsonl(path):
    """Ignore only an unterminated last line, which a live writer may not have finished."""
    lines = read_bytes(path).decode('utf-8').split('\n')
    tail = lines.pop()
    rows = [json.loads(line) for line in lines if line.strip()]
    if tail.strip():
        try:
            rows.append(json.loads(tail))
        except json.JSONDecodeError:
            pass
    return rows


def local_file(ws, name):
    path = pathlib.Path(name).resolve()
    if not path.is_relative_to(ws.root):
        raise ValueError('source_file_outside_benchmark_root')
    if not path.is_file():
        raise ValueError('source_file_missing')
    return path


def source_digests(ws, case):
    return {key + 'Sha256': digest(local_file(ws, case[key]).read_bytes()) for key in ['file', 'reference'] if key in case}


def ordered(cases, salt):
    return sorted(cases, key=lambda c: digest((salt + ':' + c['id']).encode('utf-8')))


def group(case):
    if case['kind'] == 'text':
        return digest(' '.join(case['text'].casefold().split()).encode('utf-8'))
    return case['sourceGroup']


def template(case):
    """Text that differs only in numbers, links, punctuation or spacing shares one template."""
    text = re.sub(r'https?://\S+|www\.\S+', ' link ', case['text'].casefold())
    words = re.sub(r'\d+', '0', re.sub(r'[^\w\s]|_', ' ', text)).split()
    return digest(' '.join(words).encode('utf-8')) if words else group(case)


# --- Review ledger ---

def read_ledger(folder):
    """Each row carries the digest of the row before it, so an edited, reordered, missing or cut-off row is refused.

    Removing whole rows from the end cannot be detected here. The ledger records the work; it is not tamper-proof.
    """
    path = pathlib.Path(folder) / LEDGER
    raw = path.read_bytes() if path.exists() else b''
    if raw and not raw.endswith(b'\n'):
        raise ValueError('review_ledger_corrupt')
    rows, previous = [], None
    for line in raw.split(b'\n')[:-1]:
        try:
            row = json.loads(line.decode('utf-8'))
        except ValueError:
            raise ValueError('review_ledger_corrupt') from None
        if not isinstance(row, dict) or row.get('previousSha256') != previous or row.get('sequence') != len(rows):
            raise ValueError('review_ledger_corrupt')
        rows.append(row)
        previous = digest(line)
    return rows, previous


def append_ledger(folder, event, **values):
    rows, previous = read_ledger(folder)
    row = {'sequence': len(rows), 'previousSha256': previous, 'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'event': event, **values}
    with (pathlib.Path(folder) / LEDGER).open('ab') as stream:
        stream.write(json.dumps(row, sort_keys=True).encode('utf-8') + b'\n')
        stream.flush()
        os.fsync(stream.fileno())


def ledger_event(folder, event):
    found = [row for row in read_ledger(folder)[0] if row['event'] == event]
    if len(found) > 1:
        raise ValueError('review_ledger_corrupt')
    return found[0] if found else None


def person(name):
    return ' '.join(unicodedata.normalize('NFKC', name).casefold().split()) if isinstance(name, str) else ''


def assign(folder, first, second):
    """Record who reviews which packet before any review is accepted. It can be done only once."""
    if not person(first) or not person(second) or person(first) == person(second):
        raise ValueError('two_distinct_reviewers_required')
    if ledger_event(folder, 'packets_issued') is None:
        raise ValueError('packets_not_issued')
    if ledger_event(folder, 'reviewers_assigned') is not None:
        raise ValueError('reviewers_already_assigned')
    append_ledger(folder, 'reviewers_assigned', reviewers={'1': first.strip(), '2': second.strip()})


# --- Blind packets ---

def packet_digest(document):
    """Bind the rubric, the source manifest and every input a reviewer sees, but none of the answers."""
    keys = ['id', 'kind', 'text', 'file', 'fileSha256', 'reference', 'referenceSha256']
    return digest(canonical({
        'schema': document.get('schema'), 'instructions': document.get('instructions'), 'rubric': document.get('rubric'),
        'manifestSha256': document.get('manifestSha256'),
        'cases': [{key: case[key] for key in keys if key in case} for case in document['cases']],
    }))


def issue_packets(ws, folder, cases, prefix, manifest_sha):
    """Copy inputs under opaque names. Callers pass cases in an order that reveals nothing about their labels.

    The caller records the returned packet digest in the ledger, together with the digest of its case map.
    """
    assets = folder / 'assets'
    assets.mkdir(parents=True)
    packet, copies = [], []
    for number, case in enumerate(cases, start=1):
        id = f'{prefix}-{number:04d}'
        item = {'id': id, 'kind': case['kind'], 'reviewed': False, 'labels': {key: None for key in FIELDS[case['kind']]}, 'notes': ''}
        copied = {}
        if case['kind'] == 'text':
            item['text'] = case['text']
        for key in ['file', 'reference']:
            if key in case:
                source = local_file(ws, case[key])
                target = assets / f'{id}-{key}{source.suffix.lower()}'
                shutil.copyfile(source, target)
                item[key] = target.relative_to(folder).as_posix()
                item[key + 'Sha256'] = digest(target.read_bytes())
                if case.get(key + 'Sha256', item[key + 'Sha256']) != item[key + 'Sha256']:
                    raise ValueError('source_file_changed')
                copied.update({key: str(target), key + 'Sha256': item[key + 'Sha256']})
        if case['kind'] == 'reference':
            item['transformation'] = None
        packet.append(item)
        copies.append((id, copied))
    document = {'schema': PACKET_SCHEMA, 'reviewerSlot': None, 'reviewerId': '', 'reviewerType': 'human', 'attestation': False,
                'manifestSha256': manifest_sha, 'instructions': INSTRUCTIONS, 'rubric': RUBRIC, 'cases': packet}
    for slot in [1, 2]:
        write_new(folder / f'reviewer-{slot}.json', {**document, 'reviewerSlot': slot})
    return copies, packet_digest(document)


def record_packets(folder, packet_sha, manifest_sha, map_sha, count):
    append_ledger(folder, 'packets_issued', packetSha256=packet_sha, manifestSha256=manifest_sha, caseMapSha256=map_sha, cases=count, slots=[1, 2])


def review(path, reviewer, ask=input):
    path = pathlib.Path(path)
    document = read_json(path)
    folder = path.resolve().parent
    # A packet reviewed on another computer has no ledger beside it. Reconciliation checks the assignment again.
    if (folder / LEDGER).exists():
        assignment = ledger_event(folder, 'reviewers_assigned')
        if assignment is None:
            raise ValueError('reviewers_not_assigned')
        if person(assignment['reviewers'][str(document['reviewerSlot'])]) != person(reviewer):
            raise ValueError('reviewer_assignment_mismatch')
    if document['reviewerId'] and person(document['reviewerId']) != person(reviewer):
        raise ValueError('packet_started_by_another_reviewer')
    document['reviewerId'] = reviewer.strip()
    print(document['instructions'])
    if ask('I am this reviewer, a person working independently of the other one [yes]: ').strip().lower() != 'yes':
        raise ValueError('independent_human_reviewer_attestation_required')
    document['attestation'] = True
    for case in document['cases']:
        if case['reviewed']:
            continue
        print('\n' + case['id'] + ' [' + case['kind'] + ']')
        if 'text' in case:
            print(case['text'])
        for key in ['file', 'reference']:
            if key in case:
                asset = (folder / case[key]).resolve()
                if not asset.is_relative_to(folder) or not asset.is_file() or digest(asset.read_bytes()) != case[key + 'Sha256']:
                    raise ValueError('review_asset_changed')
                print(key + ': ' + str(asset))
        for label in case['labels']:
            print(label + ': ' + document['rubric'][label])
            answer = ''
            while answer not in ['y', 'n', 'u']:
                answer = ask(label + ' [y/n/u=uncertain]: ').strip().lower()
            case['labels'][label] = {'y': True, 'n': False, 'u': None}[answer]
        if case['kind'] == 'reference':
            print(' / '.join(TRANSFORMS))
            while case['transformation'] not in TRANSFORMS:
                case['transformation'] = ask('transformation: ').strip()
        case['notes'] = ask('Short evidence/uncertainty note: ').strip()
        case['reviewed'] = True
        temporary = path.with_suffix('.tmp')
        temporary.write_text(json.dumps(document, indent=2), encoding='utf-8')
        temporary.replace(path)


def reconcile_documents(first, second, issued, assignment):
    """Combine two complete reviews. A label survives only when both people gave the same answer."""
    for document in [first, second]:
        if document.get('reviewerType') != 'human' or document.get('attestation') is not True or not person(document.get('reviewerId')):
            raise ValueError('independent_human_reviewer_attestation_required')
    if person(first['reviewerId']) == person(second['reviewerId']):
        raise ValueError('two_distinct_reviewers_required')
    if issued is None or assignment is None:
        raise ValueError('reviewers_not_assigned')
    if {first.get('reviewerSlot'), second.get('reviewerSlot')} != {1, 2}:
        raise ValueError('reviewer_assignment_mismatch')
    if any(person(assignment['reviewers'][str(d['reviewerSlot'])]) != person(d['reviewerId']) for d in [first, second]):
        raise ValueError('reviewer_assignment_mismatch')
    one, two = [{case['id']: case for case in document['cases']} for document in [first, second]]
    if len(one) != len(first['cases']) or len(two) != len(second['cases']) or one.keys() != two.keys():
        raise ValueError('review_case_set_mismatch_or_duplicate')
    if any(packet_digest(document) != issued['packetSha256'] for document in [first, second]):
        raise ValueError('review_input_binding_mismatch')
    output = []
    for id, a in one.items():
        b = two[id]
        if a.get('reviewed') is not True or b.get('reviewed') is not True:
            raise ValueError('review_incomplete')
        if any(set(case['labels']) != set(FIELDS[case['kind']]) for case in [a, b]):
            raise ValueError('review_schema_mismatch')
        if a['kind'] == 'reference' and any(case.get('transformation') not in TRANSFORMS for case in [a, b]):
            raise ValueError('review_transformation_required')
        if any(type(value) not in [bool, type(None)] for case in [a, b] for value in case['labels'].values()):
            raise ValueError('invalid_policy_label')
        disputes = [key for key in a['labels'] if a['labels'][key] != b['labels'][key]]
        labels = {key: None if key in disputes else value for key, value in a['labels'].items()}
        if a.get('transformation') != b.get('transformation'):
            disputes.append('transformation')
        row = {'id': id, 'kind': a['kind'], 'labels': labels, 'disagreements': disputes,
               'reviewers': [first['reviewerId'], second['reviewerId']], 'independentlyReviewed': True,
               'adjudicationRequired': bool(disputes)}
        if a['kind'] == 'reference':
            row['transformation'] = 'uncertain' if 'transformation' in disputes else a['transformation']
        output.append(row)
    return output


def reconcile_files(folder, first_path, second_path):
    documents = [read_json(path) for path in [first_path, second_path]]
    labels = reconcile_documents(*documents, ledger_event(folder, 'packets_issued'), ledger_event(folder, 'reviewers_assigned'))
    return documents, labels


def reconcile(ws, first_path, second_path):
    folder = ws.experiment / 'audit'
    issued = ledger_event(folder, 'packets_issued')
    if issued is None:
        raise ValueError('packets_not_issued')
    read_frozen(ws.experiment / 'private-source-map.json', issued['caseMapSha256'], 'review_case_map_changed')
    _, labels = reconcile_files(folder, first_path, second_path)
    target = folder / 'reconciled.json'
    write_new(target, labels)
    append_ledger(folder, 'reconciled', reviews=[digest(read_bytes(p)) for p in [first_path, second_path]], outputSha256=digest(target.read_bytes()))
    return {'reviewed': len(labels), 'requiringAdjudication': sum(row['adjudicationRequired'] for row in labels)}


# --- Diagnostic set ---

def prepare(ws, baseline_run, per_label=50):
    if ws.experiment.exists():
        raise ValueError('experiment_exists_use_new_directory_to_preserve_frozen_inputs')
    baseline = (ws.root / 'runs' / baseline_run).resolve()
    if baseline.parent != ws.root / 'runs':
        raise ValueError('invalid_baseline_run')
    results = read_jsonl(baseline / 'results.jsonl')
    manifest = {case['id']: case for case in read_json(ws.root / 'manifest.json')}
    corpus = read_json(ws.root / 'jigsaw-corpus.json')
    answered = [row for row in results if row.get('answer') and not row.get('error')]
    if any(row['id'] not in manifest for row in answered):
        raise ValueError('baseline_case_missing_from_manifest')
    models = {row.get('model') for row in answered}
    if len(models) != 1 or not all(isinstance(model, str) for model in models):
        raise ValueError('baseline_must_have_one_model')
    selected, groups = [], set()
    for kind in FIELDS:
        # Balance the published labels for diagnosis, not to estimate prevalence.
        for expected in [False, True]:
            count = 0
            for row in ordered([r for r in answered if r['kind'] == kind and r['expected'] is expected], 'audit-v2'):
                case = manifest[row['id']]
                key = (kind, group(case))
                if key in groups or count == per_label:
                    continue
                groups.add(key)
                selected.append({**case, 'baseline': row})
                count += 1
    # Numbering in selection order would give away the published label, so the packet order is shuffled.
    selected = ordered(selected, 'packet-order-v2')
    # Text is reserved from outside the whole baseline manifest, near-identical wording included.
    # The other kinds use cases that the baseline had not reached, so that part is provisional.
    completed = {row['id'] for row in results}
    groups.update((case['kind'], group(case)) for id, case in manifest.items() if id in completed)
    baseline_text = [case for case in manifest.values() if case['kind'] == 'text']
    text_groups, templates = {group(case) for case in baseline_text}, {template(case) for case in baseline_text}
    pools = {'text': [case for case in corpus if group(case) not in text_groups and template(case) not in templates]}
    for kind in ['content', 'reference']:
        pools[kind] = [case for case in manifest.values() if case['kind'] == kind and case['id'] not in completed]
    holdout = []
    for kind, pool in pools.items():
        count = 0
        for case in ordered(pool, 'reserve-v2'):
            keys = {(kind, group(case))} | ({('template', template(case))} if kind == 'text' else set())
            if keys & groups or count == (HOLDOUT_LIMITS['text'] if kind == 'text' else 200):
                continue
            groups |= keys
            holdout.append(reserved(case))
            count += 1

    ws.experiment.mkdir(parents=True)
    baseline_sha = digest((baseline / 'results.jsonl').read_bytes())
    copies, packet_sha = issue_packets(ws, ws.experiment / 'audit', selected, 'audit', baseline_sha)
    private, diagnostic = [], []
    for case, (id, copied) in zip(selected, copies):
        source = {key: value for key, value in case.items() if key != 'baseline'}
        private.append({'auditId': id, 'source': source, 'baseline': case['baseline']})
        diagnostic.append({**source, **copied, 'auditId': id, 'split': 'diagnostic_tuning_only'})
    write_new(ws.experiment / 'private-source-map.json', private)
    source_map_sha = digest((ws.experiment / 'private-source-map.json').read_bytes())
    record_packets(ws.experiment / 'audit', packet_sha, baseline_sha, source_map_sha, len(private))
    write_new(ws.experiment / 'diagnostic-manifest.json', diagnostic)
    write_new(ws.experiment / 'protected-holdout-manifest.json', holdout)
    freeze = {'schema': 'evidence-experiment-v2', 'baselineRun': baseline_run, 'baselineModel': models.pop(), 'baselineResultsSha256': baseline_sha,
              'privateSourceMapSha256': source_map_sha, 'diagnosticCases': len(diagnostic), 'holdoutCases': len(holdout),
              'diagnosticSha256': digest((ws.experiment / 'diagnostic-manifest.json').read_bytes()),
              'holdoutSha256': digest((ws.experiment / 'protected-holdout-manifest.json').read_bytes()),
              'splitGroupsDisjoint': True, 'baselineTextGroupsExcludedFromHoldout': True, 'baselineTextTemplatesExcludedFromHoldout': True,
              'holdoutNotIndependentOfFutureBaselineExposure': True,
              'holdoutRule': 'Never use future baseline per-case predictions or protected holdout labels for tuning. A truly external-domain holdout remains necessary for deployment.',
              'accuracyAccepted': False, 'promotionAllowed': False}
    write_new(ws.experiment / 'freeze.json', freeze)
    return freeze


# --- Held-out reservation ---

def reserved(case):
    """Published labels never travel with a reserved case."""
    kept = {key: value for key, value in case.items() if key != 'labels'}
    return {**kept, 'split': 'reserved_blind_holdout', 'expected': None, 'labelType': 'awaiting_independent_policy_annotation'}


def reserve_external(ws, source_path):
    """Reserve image cases that the operator already has on disk and that the baseline manifest does not contain."""
    target = ws.experiment / 'external-holdout-manifest.json'
    if target.exists():
        raise ValueError('external_holdout_already_frozen')
    protected = read_frozen(ws.experiment / 'protected-holdout-manifest.json', read_json(ws.experiment / 'freeze.json')['holdoutSha256'], 'heldout_manifest_binding_changed')
    baseline = read_json(ws.root / 'manifest.json')
    known_groups = {case['sourceGroup'] for case in baseline if case.get('sourceGroup')}
    known_files = {digest(local_file(ws, case[key]).read_bytes()) for case in baseline for key in ['file', 'reference'] if key in case}
    offered = read_json(source_path)
    allowed = {'id', 'kind', 'file', 'reference', 'dataset', 'sourceGroup', 'expected', 'license'}
    seen, cases = set(), []
    for case in offered if isinstance(offered, list) else [None]:
        if (not isinstance(case, dict) or set(case) - allowed or case.get('kind') not in ['content', 'reference']
                or not all(isinstance(case.get(key), str) and case[key].strip() for key in ['id', 'file', 'dataset', 'sourceGroup'])
                or (case['kind'] == 'reference') != isinstance(case.get('reference'), str) or case['id'] in seen):
            raise ValueError('invalid_external_case')
        seen.add(case['id'])
        files = {key: local_file(ws, case[key]) for key in ['file', 'reference'] if key in case}
        if any(path.suffix.lower() not in IMAGE_SUFFIXES for path in files.values()):
            raise ValueError('invalid_external_case')
        if case['sourceGroup'] in known_groups or any(digest(path.read_bytes()) in known_files for path in files.values()):
            raise ValueError('external_source_overlaps_baseline')
        located = {**case, **{key: str(path) for key, path in files.items()}}
        cases.append(reserved({**located, **source_digests(ws, located)}))
    if not cases:
        raise ValueError('invalid_external_case')
    holdout = [case for case in protected if case['kind'] == 'text'] + cases
    write_new(target, holdout)
    receipt = {'cases': len(holdout), 'sha256': digest(target.read_bytes()), 'sourceDomains': dict(collections.Counter(c['dataset'] for c in holdout)),
               'offeredManifestSha256': digest(pathlib.Path(source_path).read_bytes()), 'baselineByteOverlap': 0, 'evaluated': False,
               'independentHumanAnnotationsRequired': True, 'candidateFrozen': False, 'accuracyAccepted': False}
    write_new(ws.experiment / 'external-holdout-freeze.json', receipt)
    return receipt


def verify_sources(ws, cases):
    """Every reserved image must still hold the bytes that were reserved."""
    for case in cases:
        if case['kind'] != 'text' and any(case.get(key) != value for key, value in source_digests(ws, case).items()):
            raise ValueError('source_file_changed')


def image_index(ws, records):
    """Run the production normalizer over local files. The child gets no provider key or paid-run switch."""
    source, output = ws.experiment / 'image-group-input.json', ws.experiment / 'image-group-index.json'
    # These two are working files of this step, not frozen inputs, so a repeated attempt replaces them.
    source.write_text(json.dumps(records), encoding='utf-8')
    output.unlink(missing_ok=True)
    node = shutil.which('node')
    if node is None:
        raise ValueError('node_required')
    env = {key: value for key, value in os.environ.items() if not key.startswith(('TYPESAFE_', 'ALLOW_PAID_'))}
    subprocess.run([node, str(pathlib.Path(__file__).resolve().with_name('benchmark-image-index.mjs')), str(source), str(output)], check=True, env=env)
    return read_json(output)


def deduplicate(ws, index_images=image_index, required_images=HOLDOUT_LIMITS['content']):
    target = ws.experiment / 'canonical-holdout-manifest.json'
    if target.exists():
        raise ValueError('canonical_holdout_already_frozen')
    original = read_frozen(ws.experiment / 'external-holdout-manifest.json', read_json(ws.experiment / 'external-holdout-freeze.json')['sha256'], 'heldout_manifest_binding_changed')
    expected_version = read_config(ws)['runtimeHashVersion']
    verify_sources(ws, original)
    records = [{'file': file, 'pool': 'baseline'} for file in sorted({c[k] for c in read_json(ws.root / 'manifest.json') for k in ['file', 'reference'] if k in c})]
    records += [{'file': file, 'pool': 'external'} for file in sorted({c[k] for c in original for k in ['file', 'reference'] if k in c})]
    index = index_images(ws, records)
    if index['hashVersion'] != expected_version:
        raise ValueError('normalization_group_version_mismatch')
    # A file that could not be read says nothing about overlap, so the check cannot be called complete.
    if len(index['results']) != len(records) or any(row.get('error') == 'file_unreadable' for row in index['results']):
        raise ValueError('image_index_incomplete')
    reserved_digests = {case[key]: case[key + 'Sha256'] for case in original for key in ['file', 'reference'] if key in case}
    if any(row['pool'] == 'external' and row.get('sourceSha256', reserved_digests[row['file']]) != reserved_digests[row['file']] for row in index['results']):
        raise ValueError('source_file_changed')
    baseline_hashes = {row['normalizedSha256'] for row in index['results'] if row['pool'] == 'baseline' and not row.get('error')}
    hashes = {row['file']: row['normalizedSha256'] for row in index['results'] if row['pool'] == 'external' and not row.get('error')}
    holdout, used, counts = [], set(baseline_hashes), collections.Counter()
    for case in ordered(original, 'independent-v2'):
        kind = case['kind']
        if counts[kind] == HOLDOUT_LIMITS[kind]:
            continue
        if kind != 'text':
            found = [hashes.get(case[key]) for key in ['file', 'reference'] if key in case]
            if None in found or any(value in (used if kind == 'content' else baseline_hashes) for value in found):
                continue
            if kind == 'content':
                used.add(found[0])
        holdout.append(case)
        counts[kind] += 1
    if counts['content'] < required_images:
        raise ValueError('insufficient_independent_images_after_group_deduplication')
    write_new(target, holdout)
    freeze = {'schema': 'canonical-independent-reservation-v2', 'cases': len(holdout), 'casesByKind': dict(counts), 'sha256': digest(target.read_bytes()),
              'sourceDomains': dict(collections.Counter(c['dataset'] for c in holdout)),
              'normalizedOverlapWithEntireBaseline': 0, 'normalizationHashVersion': index['hashVersion'],
              'textBaselineGroupsExcluded': True, 'textBaselineTemplatesExcluded': True, 'nearTemplateImagesNotExcluded': True,
              'publicModelPretrainingContaminationUnknown': True, 'independentHumanLabelsRequired': True,
              'candidateFrozen': False, 'evaluated': False, 'accuracyAccepted': False}
    write_new(ws.experiment / 'canonical-holdout-freeze.json', freeze)
    return freeze


def export_holdout_reviews(ws):
    freeze = read_json(ws.experiment / 'canonical-holdout-freeze.json')
    holdout = read_frozen(ws.experiment / 'canonical-holdout-manifest.json', freeze['sha256'], 'heldout_manifest_binding_changed')
    config = read_config(ws)
    if freeze.get('normalizationHashVersion') != config['runtimeHashVersion']:
        raise ValueError('normalization_group_version_mismatch')
    verify_sources(ws, holdout)
    cases = ordered(holdout, 'holdout-order-v2')
    folder = ws.experiment / 'holdout-review'
    if folder.exists():
        raise ValueError('holdout_reviews_already_exported')
    copies, packet_sha = issue_packets(ws, folder, cases, 'holdout', freeze['sha256'])
    # The map sits outside the folder that reviewers receive, because its case ids can hint at labels.
    source_map = ws.experiment / 'holdout-source-map.json'
    write_new(source_map, [{'reviewId': id, 'caseId': case['id']} for case, (id, _) in zip(cases, copies)])
    map_sha = digest(source_map.read_bytes())
    record_packets(folder, packet_sha, freeze['sha256'], map_sha, len(cases))
    write_new(ws.experiment / 'holdout-review-freeze.json', {
        'schema': 'holdout-review-freeze-v1', 'manifestSha256': freeze['sha256'], 'caseMapSha256': map_sha, 'packetSha256': packet_sha,
        'experimentConfigHash': config['configHash'], 'cases': len(cases), 'evaluated': False,
    })
    write_new(ws.experiment / 'candidate-template.json', {
        'schema': 'benchmark-candidate-v1', 'model': config['model'], 'variant': None, 'positiveThreshold': 0.9,
        'automaticActions': False, 'experimentConfigHash': config['configHash'],
        'acceptance': {key: None for key in ACCEPTANCE_LIMITS},
        'instructions': 'Choose the candidate and acceptance limits before any held-out predictions are requested. This records evaluation criteria, never production approval.',
    })
    return {'blindHoldoutReviewCases': len(cases), 'candidateSelectionRequired': True, 'evaluated': False}


def bound_cases(ws, manifest_sha, issued, review_freeze, packet):
    """Pair each held-out case with its review. Digests fix the pairing, and the inputs on both sides must agree."""
    if issued is None or issued['manifestSha256'] != manifest_sha or review_freeze.get('manifestSha256') != manifest_sha:
        raise ValueError('holdout_review_manifest_binding_mismatch')
    if any(review_freeze.get(key) != issued.get(key) for key in ['caseMapSha256', 'packetSha256']):
        raise ValueError('holdout_review_binding_mismatch')
    cases = read_frozen(ws.experiment / 'canonical-holdout-manifest.json', manifest_sha, 'heldout_manifest_binding_changed')
    mapping = read_frozen(ws.experiment / 'holdout-source-map.json', issued['caseMapSha256'], 'review_case_map_changed')
    reviewed = {item['id']: item for item in packet}
    review_ids = {row['caseId']: row['reviewId'] for row in mapping}
    if len(mapping) != len(cases) or set(review_ids) != {case['id'] for case in cases} or len(review_ids) != len(mapping) or sorted(review_ids.values()) != sorted(reviewed):
        raise ValueError('complete_canonical_holdout_review_required')
    pairs = []
    for case in cases:
        item = reviewed[review_ids[case['id']]]
        inputs = {'text': case['text']} if case['kind'] == 'text' else source_digests(ws, case)
        if any(case.get(key) != value for key, value in inputs.items()):
            raise ValueError('source_file_changed')
        if item['kind'] != case['kind'] or any(item.get(key) != value for key, value in inputs.items()):
            raise ValueError('review_case_input_mismatch')
        pairs.append((case, item['id']))
    return pairs


def assemble_holdout(ws, first_path, second_path, candidate_path, output):
    folder = ws.experiment / 'holdout-review'
    frozen = read_json(ws.experiment / 'canonical-holdout-freeze.json')
    if frozen.get('evaluated') is not False or (ws.experiment / 'holdout-results.jsonl').exists():
        raise ValueError('candidate_must_be_frozen_before_holdout_predictions')
    review_freeze = read_json(ws.experiment / 'holdout-review-freeze.json')
    documents, labels = reconcile_files(folder, first_path, second_path)
    pairs = bound_cases(ws, frozen['sha256'], ledger_event(folder, 'packets_issued'), review_freeze, documents[0]['cases'])
    by_id = {row['id']: row for row in labels}
    candidate = read_json(candidate_path)
    config = read_config(ws)
    if review_freeze.get('experimentConfigHash') != config['configHash']:
        raise ValueError('holdout_review_binding_mismatch')
    if candidate.get('experimentConfigHash') != config['configHash'] or candidate.get('model') != config['model']:
        raise ValueError('candidate_configuration_binding_mismatch')
    if candidate.get('automaticActions') is not False or candidate.get('variant') not in CANDIDATE_VARIANTS:
        raise ValueError('explicit_review_only_candidate_required')
    if candidate.get('positiveThreshold') != 0.9:
        raise ValueError('experiment_positive_threshold_remains_frozen')
    limits = candidate.get('acceptance') or {}
    if any(type(limits.get(key)) not in [int, float] or not 0 <= limits[key] <= 1 for key in ACCEPTANCE_LIMITS):
        raise ValueError('preregistered_acceptance_limits_required')
    gold = []
    for case, review_id in pairs:
        annotation = by_id[review_id]
        trusted = not annotation['adjudicationRequired'] and annotation['labels']['decidable'] is True
        gold.append({**case, 'expected': annotation['labels'][PRIMARY_LABEL[case['kind']]] if trusted else None,
                     'labelType': 'independent_self_attested_human_policy_review', 'annotation': annotation, 'split': 'held_out_frozen'})
    write_new(output, {
        'schema': 'reviewed-heldout-candidate-v1', 'sourceManifestSha256': frozen['sha256'], 'caseMapSha256': review_freeze['caseMapSha256'], 'candidate': candidate,
        'candidateSha256': digest(canonical(candidate)), 'reviewers': [d['reviewerId'] for d in documents],
        'reviewerIdentityVerified': False, 'cases': gold, 'evaluated': False, 'productionApproval': False,
    })
    append_ledger(folder, 'holdout_assembled', candidateSha256=digest(canonical(candidate)),
                  reviews=[digest(read_bytes(p)) for p in [first_path, second_path]], outputSha256=digest(pathlib.Path(output).read_bytes()))
    return {'candidateFrozen': True, 'cases': len(gold), 'unambiguousPolicyLabels': sum(type(c['expected']) is bool for c in gold),
            'evaluated': False, 'productionApproval': False}


def main(argv=None):
    parser = argparse.ArgumentParser(description='Offline blind review of benchmark cases.')
    parser.add_argument('--root', default=os.environ.get('BENCHMARK_ROOT'), help='Benchmark data root directory (or set BENCHMARK_ROOT).')
    parser.add_argument('--experiment', default='experiments/evidence-v2', help='Experiment folder under the root.')
    commands = parser.add_subparsers(dest='command', required=True)
    command = commands.add_parser('prepare', help='Freeze a balanced diagnostic set and its blind packets.')
    command.add_argument('--baseline-run', default=os.environ.get('BENCHMARK_RUN_ID', '20261017-non-email-v1'))
    command = commands.add_parser('assign', help='Record the two reviewers before review starts.')
    command.add_argument('set', choices=['audit', 'holdout-review'])
    command.add_argument('first')
    command.add_argument('second')
    command = commands.add_parser('review', help='Label one packet, saving after every case.')
    command.add_argument('packet', type=pathlib.Path)
    command.add_argument('--reviewer', required=True)
    command = commands.add_parser('reconcile', help='Combine both diagnostic reviews.')
    command.add_argument('first', type=pathlib.Path)
    command.add_argument('second', type=pathlib.Path)
    command = commands.add_parser('reserve-external', help='Reserve local image cases from a source the baseline never used.')
    command.add_argument('manifest', type=pathlib.Path)
    commands.add_parser('deduplicate-external-holdout', help='Drop images that normalize to a baseline image.')
    commands.add_parser('export-holdout-reviews', help='Create blind packets for the canonical holdout.')
    command = commands.add_parser('assemble-holdout', help='Freeze reviewed labels with a preregistered candidate.')
    command.add_argument('first', type=pathlib.Path)
    command.add_argument('second', type=pathlib.Path)
    command.add_argument('--candidate', required=True, type=pathlib.Path)
    command.add_argument('--output', required=True, type=pathlib.Path)
    args = parser.parse_args(argv)
    if args.command == 'review':
        # A reviewer needs only the packet folder, not the benchmark root.
        review(args.packet, args.reviewer)
        return
    ws = Workspace(args.root, args.experiment)
    if args.command == 'prepare':
        result = prepare(ws, args.baseline_run)
    elif args.command == 'assign':
        assign(ws.experiment / args.set, args.first, args.second)
        result = {'assigned': args.set}
    elif args.command == 'reconcile':
        result = reconcile(ws, args.first, args.second)
    elif args.command == 'reserve-external':
        result = reserve_external(ws, args.manifest)
    elif args.command == 'deduplicate-external-holdout':
        result = deduplicate(ws)
    elif args.command == 'export-holdout-reviews':
        result = export_holdout_reviews(ws)
    else:
        result = assemble_holdout(ws, args.first, args.second, args.candidate, args.output)
    print(json.dumps(result))


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except ValueError as error:
        raise SystemExit(f'refused: {error}') from None
    except (AttributeError, KeyError, TypeError) as error:
        raise SystemExit(f'refused: malformed_input ({type(error).__name__}: {error})') from None
