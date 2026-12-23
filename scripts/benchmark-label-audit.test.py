import contextlib
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT = pathlib.Path(__file__).resolve().with_name('benchmark-label-audit.py')
MODEL = 'jev-1.14.0'


def refuse_network(event, _args):
    """No test or audited function may reach the network. An audit hook cannot be removed once it is set."""
    if event.startswith('socket.') and event not in ['socket.gethostname']:
        raise AssertionError('unexpected_network_access: ' + event)


sys.addaudithook(refuse_network)
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('benchmark_label_audit', SCRIPT)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


def sha(value):
    return hashlib.sha256(value).hexdigest()


def load(path):
    return json.loads(path.read_text(encoding='utf-8'))


def dump(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding='utf-8')
    return path


def complete(path, reviewer, label=lambda case, key: True):
    """Fill in a packet the way the interactive review does, and save it as a returned copy."""
    document = load(path)
    document.update(reviewerId=reviewer, attestation=True)
    for case in document['cases']:
        case['labels'] = {key: label(case, key) for key in case['labels']}
        case['reviewed'] = True
        if case['kind'] == 'reference':
            case['transformation'] = 'identity'
    return dump(path.with_name('returned-' + path.name), document)


class AuditCase(unittest.TestCase):
    """Synthetic benchmark root: 6 baseline cases of each kind, plus unseen text. No real data."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name).resolve()
        self.ws = audit.Workspace(self.root)
        self.manifest, results = [], []
        for number in range(6):
            expected = number % 2 == 0
            for kind in ['text', 'content', 'reference']:
                case = {'id': f'{kind}-{"positive" if expected else "negative"}-{number}', 'kind': kind, 'expected': expected,
                        'dataset': 'synthetic', 'sourceGroup': f'{kind}-group-{number}', 'labelType': 'published'}
                if kind == 'text':
                    case.update(text=f'caf\u00e9 baseline message {"abcdef"[number]}\u2028end', labels={'toxic': int(expected)})
                else:
                    case['file'] = self.asset(f'raw/{kind}-{number}.png')
                if kind == 'reference':
                    case.update(reference=self.asset(f'raw/source-{number}.png'), mode='partial')
                self.manifest.append(case)
                results.append({'id': case['id'], 'kind': kind, 'expected': expected, 'predicted': True, 'model': MODEL, 'answer': {'probability': 0.99}})
        dump(self.root / 'manifest.json', self.manifest)
        fresh = ['A fresh message.', 'CAF\u00c9  baseline message a\u2028END', 'Baseline message 9!', 'Another fresh one 10', 'another fresh one: 25']
        dump(self.root / 'jigsaw-corpus.json', [
            {'id': f'fresh-{i}', 'kind': 'text', 'text': text, 'expected': True, 'labels': {'toxic': 1}, 'dataset': 'jigsaw', 'sourceGroup': str(i)}
            for i, text in enumerate(fresh)])
        baseline = self.root / 'runs/test'
        baseline.mkdir(parents=True)
        # ensure_ascii=False keeps U+2028 raw, as JSON.stringify writes it. It does not end a JSON Lines row.
        (baseline / 'results.jsonl').write_bytes(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in results).encode('utf-8') + b'{"unfinished":')

    def asset(self, name):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(('image:' + name).encode())
        return str(path)

    def refuses(self, code, function, *args, **kwargs):
        with self.assertRaisesRegex(ValueError, '^' + code + '$'):
            function(*args, **kwargs)

    def prepared(self):
        audit.prepare(self.ws, 'test', per_label=2)
        audit.assign(self.ws.experiment / 'audit', 'Alice', 'Bob')
        return self.ws.experiment / 'audit'

    def reviews(self, folder, second=lambda case, key: True):
        return [complete(folder / 'reviewer-1.json', 'Alice'), complete(folder / 'reviewer-2.json', 'Bob', second)]


class OfflineBoundaryTest(AuditCase):
    def test_script_has_no_network_client_credential_or_unexpected_child_process(self):
        source = SCRIPT.read_text(encoding='utf-8')
        for word in ['requests', 'urllib', 'http.client', 'import socket', 'runpy', 'TYPESAFE_EVAL_KEY', 'ALLOW_PAID_BENCHMARK', 'xdg-open', 'startfile', 'https://']:
            self.assertNotIn(word, source)
        self.assertEqual(source.count('subprocess.run('), 1)

    def test_the_network_guard_is_active(self):
        import socket
        with self.assertRaisesRegex(AssertionError, 'unexpected_network_access'):
            socket.create_connection(('127.0.0.1', 9))

    def test_image_index_child_receives_no_provider_key_or_paid_switch(self):
        self.ws.experiment.mkdir(parents=True)

        def run(command, check, env):
            self.assertTrue(check)
            self.assertEqual(pathlib.Path(command[1]).name, 'benchmark-image-index.mjs')
            self.assertEqual([key for key in env if key.startswith(('TYPESAFE', 'ALLOW_PAID'))], [])
            self.assertEqual(env['KEPT'], '1')
            dump(pathlib.Path(command[3]), {'hashVersion': 'v', 'results': []})

        secrets = {'TYPESAFE_EVAL_KEY': 'fake', 'ALLOW_PAID_KAGGLE_EVALUATION': 'true', 'KEPT': '1'}
        with mock.patch.dict(os.environ, secrets), mock.patch.object(audit.shutil, 'which', return_value='node'), mock.patch.object(audit.subprocess, 'run', run):
            self.assertEqual(audit.image_index(self.ws, []), {'hashVersion': 'v', 'results': []})

    def test_benchmark_root_is_required_and_contains_the_experiment(self):
        for value in [None, '', '  ']:
            with self.subTest(value=value):
                env = {key: item for key, item in os.environ.items() if key != 'BENCHMARK_ROOT'}
                if value is not None:
                    env['BENCHMARK_ROOT'] = value
                child = subprocess.run([sys.executable, str(SCRIPT), 'prepare'], env=env, capture_output=True, encoding='utf-8', timeout=30)
                self.assertEqual(child.returncode, 1)
                self.assertIn('benchmark_root_required', child.stderr)
                self.assertNotIn('Traceback', child.stderr)
        for experiment in ['.', '..', '../elsewhere', str(self.root.parent)]:
            with self.subTest(experiment=experiment), self.assertRaisesRegex(SystemExit, 'outside'):
                audit.Workspace(self.root, experiment)

    def test_configuration_digests_match_the_analysis_tool_byte_for_byte(self):
        # benchmark-variants.test.mjs checks the same value and digest.
        value = {'b': [1, None, True, {'z': '\u00e9\u2028"', 'a': 0.9}], 'a': {}, 'Z': ''}
        self.assertEqual(audit.digest(audit.canonical(value)), '9b552272c65cf1ac19de4abef0a2147bdffbfb9d82c7442f1cd4027a27d09567')

    def test_missing_and_malformed_inputs_are_named_without_a_traceback(self):
        def run(*args):
            child = subprocess.run([sys.executable, str(SCRIPT), '--root', str(self.root), *args], capture_output=True, encoding='utf-8', timeout=30)
            self.assertEqual(child.returncode, 1)
            self.assertNotIn('Traceback', child.stderr)
            return child.stderr.strip()

        self.assertEqual(run('prepare', '--baseline-run', 'absent'), 'refused: missing_input: results.jsonl')
        self.assertEqual(run('export-holdout-reviews'), 'refused: missing_input: canonical-holdout-freeze.json')
        self.assertEqual(run('deduplicate-external-holdout'), 'refused: missing_input: external-holdout-freeze.json')
        (self.root / 'jigsaw-corpus.json').unlink()
        self.assertEqual(run('prepare', '--baseline-run', 'test'), 'refused: missing_input: jigsaw-corpus.json')
        (self.root / 'manifest.json').write_bytes(b'\xff')
        self.assertEqual(run('prepare', '--baseline-run', 'test'), 'refused: invalid_input: manifest.json')
        dump(self.root / 'manifest.json', {'id': 1})
        self.assertTrue(run('prepare', '--baseline-run', 'test').startswith('refused: malformed_input'))
        self.assertFalse(self.ws.experiment.exists())

    def test_partial_live_receipt_tail_is_distinct_from_committed_corruption(self):
        path = self.root / 'rows.jsonl'
        path.write_bytes(b'{"id":1}\n{"unfinished":')
        self.assertEqual(audit.read_jsonl(path), [{'id': 1}])
        path.write_bytes('{"id":"a\u2028b"}\n'.encode('utf-8'))
        self.assertEqual(audit.read_jsonl(path), [{'id': 'a\u2028b'}])
        path.write_bytes(b'{"id":1}\n{"corrupt":\n')
        with self.assertRaises(json.JSONDecodeError):
            audit.read_jsonl(path)
        path.write_bytes(b'{"id":"\xff"}\n')
        with self.assertRaises(UnicodeDecodeError):
            audit.read_jsonl(path)


class DiagnosticTest(AuditCase):
    def test_packets_are_blind_and_the_holdout_excludes_baseline_text(self):
        freeze = audit.prepare(self.ws, 'test', per_label=2)
        folder = self.ws.experiment / 'audit'
        self.assertEqual(freeze['diagnosticCases'], 12)
        self.assertEqual(freeze['baselineModel'], MODEL)
        self.assertFalse(freeze['accuracyAccepted'] or freeze['promotionAllowed'])
        packet = (folder / 'reviewer-1.json').read_text(encoding='utf-8')
        for word in ['positive-', 'negative-', '"expected"', '"baseline"', 'probability', 'synthetic', 'sourceGroup', 'published', str(self.root)]:
            self.assertNotIn(word, packet)
        # Numbering must not separate positives from negatives, or one kind from another.
        sources = [row['source'] for row in load(self.ws.experiment / 'private-source-map.json')]
        order = [source['expected'] for source in sources]
        self.assertNotIn(order, [sorted(order), sorted(order, reverse=True)])
        kinds = [source['kind'] for source in sources]
        self.assertGreater(sum(a != b for a, b in zip(kinds, kinds[1:])), 2)
        diagnostic = load(self.ws.experiment / 'diagnostic-manifest.json')
        self.assertEqual({case['split'] for case in diagnostic}, {'diagnostic_tuning_only'})
        self.assertEqual(freeze['diagnosticSha256'], sha((self.ws.experiment / 'diagnostic-manifest.json').read_bytes()))
        map_sha = sha((self.ws.experiment / 'private-source-map.json').read_bytes())
        self.assertEqual(freeze['privateSourceMapSha256'], map_sha)
        self.assertEqual(audit.ledger_event(folder, 'packets_issued')['caseMapSha256'], map_sha)
        holdout = load(self.ws.experiment / 'protected-holdout-manifest.json')
        # Dropped: a baseline message in other letter case, and one of two messages that differ only in a number.
        self.assertEqual(len(holdout), 3)
        self.assertNotIn('fresh-1', [case['id'] for case in holdout])
        self.assertTrue(all(case['expected'] is None and 'labels' not in case for case in holdout))
        self.refuses('experiment_exists_use_new_directory_to_preserve_frozen_inputs', audit.prepare, self.ws, 'test')

    def test_prepare_refuses_mixed_models_and_files_outside_the_root(self):
        path = self.root / 'runs/test/results.jsonl'
        rows = audit.read_jsonl(path)
        rows[0]['model'] = 'jev-1.16.0'
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows), encoding='utf-8')
        self.refuses('baseline_must_have_one_model', audit.prepare, self.ws, 'test')
        self.assertFalse(self.ws.experiment.exists())
        self.refuses('invalid_baseline_run', audit.prepare, self.ws, '../test')
        self.refuses('source_file_outside_benchmark_root', audit.local_file, self.ws, SCRIPT)
        self.refuses('source_file_missing', audit.local_file, self.ws, self.root / 'absent.png')

    def test_two_assigned_reviewers_with_complete_matching_packets_are_required(self):
        audit.prepare(self.ws, 'test', per_label=1)
        folder = self.ws.experiment / 'audit'
        self.refuses('two_distinct_reviewers_required', audit.assign, folder, 'Alice', ' \uff21lice ')
        first, second = self.reviews(folder)
        self.refuses('reviewers_not_assigned', audit.reconcile, self.ws, first, second)
        audit.assign(folder, 'Alice', 'Bob')
        self.refuses('reviewers_already_assigned', audit.assign, folder, 'Carol', 'Dan')

        def broken(code, change):
            document = load(second)
            change(document)
            path = dump(folder / 'broken.json', document)
            with self.subTest(code=code):
                self.refuses(code, audit.reconcile, self.ws, first, path)

        case = lambda document, kind='text': next(c for c in document['cases'] if c['kind'] == kind)
        broken('two_distinct_reviewers_required', lambda d: d.update(reviewerId=' ALICE'))
        broken('reviewer_assignment_mismatch', lambda d: d.update(reviewerId='Carol'))
        broken('reviewer_assignment_mismatch', lambda d: d.update(reviewerSlot=1))
        broken('independent_human_reviewer_attestation_required', lambda d: d.update(attestation=False))
        broken('independent_human_reviewer_attestation_required', lambda d: d.update(reviewerType='model'))
        broken('independent_human_reviewer_attestation_required', lambda d: d.update(reviewerId=' '))
        broken('review_case_set_mismatch_or_duplicate', lambda d: d['cases'].pop())
        broken('review_case_set_mismatch_or_duplicate', lambda d: d['cases'].append(d['cases'][0]))
        broken('review_input_binding_mismatch', lambda d: case(d).update(text='Changed'))
        broken('review_input_binding_mismatch', lambda d: case(d, 'content').update(fileSha256='0' * 64))
        broken('review_input_binding_mismatch', lambda d: d['rubric'].update(toxicity='Anything'))
        broken('review_incomplete', lambda d: case(d).update(reviewed=False))
        broken('review_schema_mismatch', lambda d: case(d)['labels'].pop('decidable'))
        broken('invalid_policy_label', lambda d: case(d)['labels'].update(toxicity='yes'))
        broken('invalid_policy_label', lambda d: case(d)['labels'].update(toxicity=1))
        broken('review_transformation_required', lambda d: case(d, 'reference').update(transformation=None))
        self.assertFalse((folder / 'reconciled.json').exists())

        self.assertEqual(audit.reconcile(self.ws, first, second), {'reviewed': 6, 'requiringAdjudication': 0})
        self.assertTrue(all(row['independentlyReviewed'] for row in load(folder / 'reconciled.json')))
        self.refuses('frozen_file_exists: reconciled.json', audit.reconcile, self.ws, first, second)
        self.assertEqual([row['event'] for row in audit.read_ledger(folder)[0]], ['packets_issued', 'reviewers_assigned', 'reconciled'])

    def test_reconciliation_rechecks_the_diagnostic_case_map(self):
        folder = self.prepared()
        first, second = self.reviews(folder)
        path = self.ws.experiment / 'private-source-map.json'
        rows = load(path)
        rows[0]['auditId'], rows[1]['auditId'] = rows[1]['auditId'], rows[0]['auditId']
        path.write_text(json.dumps(rows, indent=2), encoding='utf-8')
        self.refuses('review_case_map_changed', audit.reconcile, self.ws, first, second)
        self.assertFalse((folder / 'reconciled.json').exists())

    def test_disagreement_stays_unknown(self):
        folder = self.prepared()
        first, second = self.reviews(folder, lambda case, key: False if case['kind'] == 'text' and key == 'toxicity' else True)
        audit.reconcile(self.ws, first, second)
        for row in load(folder / 'reconciled.json'):
            disputed = row['kind'] == 'text'
            self.assertEqual(row['adjudicationRequired'], disputed)
            self.assertEqual(row['disagreements'], ['toxicity'] if disputed else [])
            if disputed:
                self.assertIsNone(row['labels']['toxicity'])
                self.assertTrue(row['labels']['decidable'])

    def test_ledger_refuses_edits_gaps_and_cut_off_rows(self):
        folder = self.prepared()
        path = folder / audit.LEDGER
        good = path.read_bytes()
        lines = good.splitlines(keepends=True)
        for bad in [good.replace(b'"cases": 12', b'"cases": 13'), lines[1], lines[1] + lines[0], good[:-1], good + b'{}\n', good + b'junk\n']:
            path.write_bytes(bad)
            self.refuses('review_ledger_corrupt', audit.read_ledger, folder)
        path.write_bytes(good)
        self.assertEqual(len(audit.read_ledger(folder)[0]), 2)

    def test_review_saves_each_case_resumes_and_checks_reviewer_and_assets(self):
        folder = self.prepared()
        packet = folder / 'reviewer-1.json'
        count = len(load(packet)['cases'])

        def run(reviewer, stop_after=None):
            state = {'notes': 0}

            def ask(prompt):
                if prompt.startswith('I am this reviewer'):
                    return 'yes'
                if prompt.startswith('transformation'):
                    return 'identity'
                if prompt.startswith('Short evidence'):
                    state['notes'] += 1
                    if state['notes'] == stop_after:
                        raise KeyboardInterrupt
                    return 'synthetic'
                return 'u'

            with contextlib.redirect_stdout(io.StringIO()):
                audit.review(packet, reviewer, ask)
            return state['notes']

        self.refuses('reviewer_assignment_mismatch', run, 'Bob')
        with self.assertRaises(KeyboardInterrupt):
            run('Alice', stop_after=3)
        self.assertEqual(sum(case['reviewed'] for case in load(packet)['cases']), 2)
        self.assertEqual(run('alice'), count - 2)
        document = load(packet)
        self.assertTrue(document['attestation'] and all(case['reviewed'] for case in document['cases']))
        self.assertEqual({value for case in document['cases'] for value in case['labels'].values()}, {None})

        other = folder / 'reviewer-2.json'
        with contextlib.redirect_stdout(io.StringIO()):
            self.refuses('independent_human_reviewer_attestation_required', audit.review, other, 'Bob', lambda _: 'no')
        self.assertFalse(load(other)['attestation'])
        image = next(case for case in load(other)['cases'] if case['kind'] == 'content')
        (folder / image['file']).write_bytes(b'changed')
        packet = other
        self.refuses('review_asset_changed', run, 'Bob')


class HoldoutTest(AuditCase):
    def setUp(self):
        super().setUp()
        self.prepared()
        # The fields that analyze-benchmark-experiment.mjs --freeze-config writes and this script relies on.
        freeze = load(self.ws.experiment / 'freeze.json')
        self.config = {'schema': audit.CONFIG_SCHEMA, 'model': MODEL, 'positiveThreshold': 0.9, 'runtimeHashVersion': 'normalizer-v1',
                       **{key: freeze[key] for key in ['diagnosticSha256', 'privateSourceMapSha256', 'baselineResultsSha256', 'baselineRun']}}
        self.save_config()
        self.external = [
            {'id': f'external-{i}', 'kind': 'content', 'file': self.asset(f'raw/external-{i}.png'), 'dataset': 'new-source', 'sourceGroup': f'new-{i}', 'expected': True}
            for i in range(3)]
        self.external.append({'id': 'pair-same', 'kind': 'reference', 'file': self.asset('raw/query.png'), 'reference': self.asset('raw/original.png'),
                              'dataset': 'new-pairs', 'sourceGroup': 'pair', 'expected': True})

    def save_config(self, **change):
        config = {**self.config, **change}
        dump(self.ws.experiment / 'experiment-config.json', {**config, 'configHash': audit.digest(audit.canonical(config))})

    def exported(self):
        self.reserve(self.external)
        audit.deduplicate(self.ws, self.index(), required_images=3)
        audit.export_holdout_reviews(self.ws)
        folder = self.ws.experiment / 'holdout-review'
        audit.assign(folder, 'Alice', 'Bob')
        candidate = {**load(self.ws.experiment / 'candidate-template.json'), 'variant': 'wording_only',
                     'acceptance': {'maxFalseFlagRateUpper95': 0.05, 'minPositiveDetectionLower95': 0.5, 'minCoverage': 0.7}}
        return folder, candidate, self.reviews(folder)

    def reserve(self, cases):
        return audit.reserve_external(self.ws, dump(self.root / 'external.json', cases))

    def index(self, same=(), error=None, version='normalizer-v1'):
        def run(_ws, records):
            rows = []
            for record in records:
                name = pathlib.Path(record['file']).name
                row = {**record, 'sourceSha256': sha(pathlib.Path(record['file']).read_bytes()), 'normalizedSha256': sha((dict(same).get(name, name)).encode())}
                if error and name == error[0]:
                    row = {**record, 'error': error[1]}
                rows.append(row)
            return {'hashVersion': version, 'results': rows}
        return run

    def test_external_cases_must_be_local_new_and_well_formed(self):
        good = self.external[0]
        for code, change in [
            ('invalid_external_case', {'kind': 'text'}), ('invalid_external_case', {'dataset': ''}), ('invalid_external_case', {'url': 'x'}),
            ('invalid_external_case', {'reference': good['file']}), ('invalid_external_case', {'file': 7}),
            ('invalid_external_case', {'file': str(self.root / 'manifest.json')}),
            ('source_file_outside_benchmark_root', {'file': str(SCRIPT)}), ('source_file_missing', {'file': str(self.root / 'absent.png')}),
            ('external_source_overlaps_baseline', {'file': self.manifest[1]['file']}), ('external_source_overlaps_baseline', {'sourceGroup': 'content-group-0'}),
        ]:
            with self.subTest(change=change):
                self.refuses(code, self.reserve, [{**good, **change}])
        for cases in [[], {}, [good, good], [None]]:
            self.refuses('invalid_external_case', self.reserve, cases)
        receipt = self.reserve(self.external)
        self.assertEqual(receipt['sourceDomains'], {'jigsaw': 3, 'new-source': 3, 'new-pairs': 1})
        self.assertFalse(receipt['evaluated'] or receipt['accuracyAccepted'])
        saved = load(self.ws.experiment / 'external-holdout-manifest.json')
        self.assertTrue(all(case['expected'] is None for case in saved))
        pair = next(case for case in saved if case['id'] == 'pair-same')
        self.assertEqual([pair[key + 'Sha256'] for key in ['file', 'reference']], [sha(pathlib.Path(pair[key]).read_bytes()) for key in ['file', 'reference']])
        self.refuses('external_holdout_already_frozen', self.reserve, self.external)

    def test_deduplication_fails_closed(self):
        self.reserve(self.external)
        self.refuses('normalization_group_version_mismatch', audit.deduplicate, self.ws, self.index(version='other'))
        self.refuses('image_index_incomplete', audit.deduplicate, self.ws, self.index(error=('content-0.png', 'file_unreadable')))
        self.refuses('image_index_incomplete', audit.deduplicate, self.ws, lambda _ws, _records: {'hashVersion': 'normalizer-v1', 'results': []})
        self.refuses('insufficient_independent_images_after_group_deduplication', audit.deduplicate, self.ws, self.index())
        for code, change in [
            ('experiment_config_incompatible', {'schema': 'other'}), ('experiment_config_incompatible', {'diagnosticSha256': 'other'}),
            ('experiment_config_incompatible', {'model': 'jev-1.16.0'}), ('experiment_config_incompatible', {'positiveThreshold': 0.7}),
            ('experiment_config_incompatible', {'runtimeHashVersion': None}),
        ]:
            with self.subTest(change=change):
                self.save_config(**change)
                self.refuses(code, audit.deduplicate, self.ws, self.index())
        dump(self.ws.experiment / 'experiment-config.json', {**self.config, 'configHash': 'frozen'})
        self.refuses('experiment_config_changed', audit.deduplicate, self.ws, self.index())
        (self.ws.experiment / 'experiment-config.json').unlink()
        self.refuses('missing_input: experiment-config.json', audit.deduplicate, self.ws, self.index())
        self.save_config()
        image = self.root / 'raw/external-0.png'
        original = image.read_bytes()
        image.write_bytes(b'changed')
        self.refuses('source_file_changed', audit.deduplicate, self.ws, self.index())
        image.write_bytes(original)
        self.assertFalse((self.ws.experiment / 'canonical-holdout-manifest.json').exists())
        # One image normalizes to a baseline image, one repeats another external image, and one pair is rejected.
        same = [('external-0.png', 'content-0.png'), ('external-1.png', 'external-2.png')]
        freeze = audit.deduplicate(self.ws, self.index(same, ('query.png', 'normalization_rejected')), required_images=1)
        self.assertEqual(freeze['casesByKind'], {'text': 3, 'content': 1})
        self.assertFalse(freeze['evaluated'])

    def assembled(self, candidate, first, second, name='gold.json'):
        path = dump(self.root / 'candidate.json', candidate)
        return audit.assemble_holdout(self.ws, first, second, path, self.root / name)

    def test_holdout_requires_bound_reviews_and_a_preregistered_candidate(self):
        self.reserve(self.external)
        audit.deduplicate(self.ws, self.index(), required_images=3)
        self.assertEqual(audit.export_holdout_reviews(self.ws)['blindHoldoutReviewCases'], 7)
        folder = self.ws.experiment / 'holdout-review'
        packet = (folder / 'reviewer-1.json').read_text(encoding='utf-8')
        for word in ['pair-same', 'external-', 'new-source', '"expected"']:
            self.assertNotIn(word, packet)
        self.assertFalse((folder / 'holdout-source-map.json').exists())
        self.refuses('holdout_reviews_already_exported', audit.export_holdout_reviews, self.ws)
        audit.assign(folder, 'Alice', 'Bob')
        first, second = self.reviews(folder, lambda case, key: not (case['kind'] == 'reference' and key == 'decidable'))
        candidate = load(self.ws.experiment / 'candidate-template.json')
        self.assertEqual((candidate['model'], candidate['variant'], candidate['automaticActions']), (MODEL, None, False))

        self.refuses('explicit_review_only_candidate_required', self.assembled, candidate, first, second)
        candidate['variant'] = 'wording_only'
        self.refuses('preregistered_acceptance_limits_required', self.assembled, candidate, first, second)
        candidate['acceptance'] = {'maxFalseFlagRateUpper95': 0.05, 'minPositiveDetectionLower95': 0.5, 'minCoverage': 0.7}
        for code, change in [
            ('candidate_configuration_binding_mismatch', {'model': 'jev-1.16.0'}), ('candidate_configuration_binding_mismatch', {'experimentConfigHash': 'other'}),
            ('explicit_review_only_candidate_required', {'automaticActions': True}), ('experiment_positive_threshold_remains_frozen', {'positiveThreshold': 0.7}),
            ('preregistered_acceptance_limits_required', {'acceptance': {**candidate['acceptance'], 'minCoverage': True}}),
            ('preregistered_acceptance_limits_required', {'acceptance': {**candidate['acceptance'], 'minCoverage': 1.1}}),
        ]:
            with self.subTest(change=change):
                self.refuses(code, self.assembled, {**candidate, **change}, first, second)
        audit_reviews = self.reviews(self.ws.experiment / 'audit')
        self.refuses('review_input_binding_mismatch', self.assembled, candidate, *audit_reviews)

        result = self.assembled(candidate, first, second)
        self.assertEqual((result['cases'], result['unambiguousPolicyLabels'], result['productionApproval']), (7, 6, False))
        gold = load(self.root / 'gold.json')
        self.assertFalse(gold['evaluated'] or gold['reviewerIdentityVerified'] or gold['productionApproval'])
        self.assertEqual([case['expected'] for case in gold['cases'] if case['kind'] == 'reference'], [None])
        self.assertEqual(gold['caseMapSha256'], sha((self.ws.experiment / 'holdout-source-map.json').read_bytes()))
        self.refuses('frozen_file_exists: gold.json', self.assembled, candidate, first, second)
        (self.ws.experiment / 'holdout-results.jsonl').write_text('{}\n', encoding='utf-8')
        self.refuses('candidate_must_be_frozen_before_holdout_predictions', self.assembled, candidate, first, second, 'late.json')

    def test_swapped_case_map_is_refused_even_when_its_ids_and_digests_look_right(self):
        folder, candidate, reviews = self.exported()
        path = self.ws.experiment / 'holdout-source-map.json'
        original = path.read_bytes()
        rows = json.loads(original)
        kinds = {case['id']: case['kind'] for case in load(folder / 'reviewer-1.json')['cases']}

        def swap(kind_a, kind_b):
            changed = [dict(row) for row in rows]
            a = next(row for row in changed if kinds[row['reviewId']] == kind_a)
            b = next(row for row in reversed(changed) if kinds[row['reviewId']] == kind_b and row is not a)
            a['reviewId'], b['reviewId'] = b['reviewId'], a['reviewId']
            return changed

        for pair in [('text', 'text'), ('content', 'content'), ('text', 'content')]:
            changed = swap(*pair)
            # The old check compared only these sets, and they are identical after a swap.
            self.assertEqual([{row[key] for row in changed} for key in ['caseId', 'reviewId']], [{row[key] for row in rows} for key in ['caseId', 'reviewId']])
            with self.subTest(pair=pair):
                path.write_text(json.dumps(changed, indent=2), encoding='utf-8')
                self.refuses('review_case_map_changed', self.assembled, candidate, *reviews)
        # Someone who also rewrites every recorded digest still cannot pair a case with another case's review.
        ledger, frozen = folder / audit.LEDGER, self.ws.experiment / 'holdout-review-freeze.json'
        events, _ = audit.read_ledger(folder)
        for pair in [('text', 'text'), ('content', 'content'), ('text', 'content')]:
            with self.subTest(resealed=pair):
                path.write_text(json.dumps(swap(*pair), indent=2), encoding='utf-8')
                map_sha = sha(path.read_bytes())
                frozen.write_text(json.dumps({**load(frozen), 'caseMapSha256': map_sha}), encoding='utf-8')
                ledger.unlink()
                audit.append_ledger(folder, 'packets_issued', **{key: events[0][key] for key in ['packetSha256', 'manifestSha256', 'cases', 'slots']}, caseMapSha256=map_sha)
                audit.append_ledger(folder, 'reviewers_assigned', reviewers=events[1]['reviewers'])
                self.refuses('review_case_input_mismatch', self.assembled, candidate, *reviews)
        self.assertFalse((self.root / 'gold.json').exists())

    def test_case_map_must_pair_every_case_exactly_once(self):
        folder, _, _ = self.exported()
        frozen = load(self.ws.experiment / 'holdout-review-freeze.json')
        packet = load(folder / 'reviewer-1.json')['cases']
        path = self.ws.experiment / 'holdout-source-map.json'
        rows = load(path)
        for bad in [rows[1:], rows + [rows[0]], [{**rows[0], 'caseId': rows[1]['caseId']}, *rows[1:]], [{**rows[0], 'reviewId': rows[1]['reviewId']}, *rows[1:]]]:
            path.write_text(json.dumps(bad), encoding='utf-8')
            sealed = {'manifestSha256': frozen['manifestSha256'], 'packetSha256': frozen['packetSha256'], 'caseMapSha256': sha(path.read_bytes())}
            self.refuses('complete_canonical_holdout_review_required', audit.bound_cases, self.ws, frozen['manifestSha256'], sealed, sealed, packet)

    def test_changed_sources_and_records_are_refused_at_export_and_assembly(self):
        self.reserve(self.external)
        audit.deduplicate(self.ws, self.index(), required_images=3)
        reference = self.root / 'raw/original.png'
        original = reference.read_bytes()
        reference.write_bytes(b'changed')
        self.refuses('source_file_changed', audit.export_holdout_reviews, self.ws)
        self.assertFalse((self.ws.experiment / 'holdout-review').exists())
        reference.unlink()
        self.refuses('source_file_missing', audit.export_holdout_reviews, self.ws)
        reference.write_bytes(original)
        self.save_config(runtimeHashVersion='other')
        self.refuses('normalization_group_version_mismatch', audit.export_holdout_reviews, self.ws)
        self.save_config()
        audit.export_holdout_reviews(self.ws)
        folder = self.ws.experiment / 'holdout-review'
        audit.assign(folder, 'Alice', 'Bob')
        reviews = self.reviews(folder)
        candidate = {**load(self.ws.experiment / 'candidate-template.json'), 'variant': 'baseline',
                     'acceptance': {'maxFalseFlagRateUpper95': 0.05, 'minPositiveDetectionLower95': 0.5, 'minCoverage': 0.7}}

        reference.write_bytes(b'changed')
        self.refuses('source_file_changed', self.assembled, candidate, *reviews)
        reference.write_bytes(original)
        manifest = self.ws.experiment / 'canonical-holdout-manifest.json'
        saved = manifest.read_bytes()
        manifest.write_bytes(saved + b' ')
        self.refuses('heldout_manifest_binding_changed', self.assembled, candidate, *reviews)
        manifest.write_bytes(saved)
        frozen = self.ws.experiment / 'holdout-review-freeze.json'
        saved = load(frozen)
        for code, change in [('holdout_review_binding_mismatch', {'caseMapSha256': 'x'}), ('holdout_review_binding_mismatch', {'packetSha256': 'x'}),
                             ('holdout_review_binding_mismatch', {'experimentConfigHash': 'x'}), ('holdout_review_manifest_binding_mismatch', {'manifestSha256': 'x'})]:
            with self.subTest(change=change):
                frozen.write_text(json.dumps({**saved, **change}), encoding='utf-8')
                self.refuses(code, self.assembled, candidate, *reviews)
        frozen.write_text(json.dumps(saved), encoding='utf-8')
        for name in ['holdout-source-map.json', 'holdout-review-freeze.json', 'canonical-holdout-freeze.json', 'experiment-config.json']:
            path = self.ws.experiment / name
            content = path.read_bytes()
            path.unlink()
            self.refuses('missing_input: ' + name, self.assembled, candidate, *reviews)
            path.write_bytes(content)
        self.assertEqual(self.assembled(candidate, *reviews)['cases'], 7)


if __name__ == '__main__':
    unittest.main()
