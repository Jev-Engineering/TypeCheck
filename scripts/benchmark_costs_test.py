import os
import pathlib
import runpy
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = pathlib.Path(__file__).resolve().parent
cost_summary = runpy.run_path(str(SCRIPTS / 'summarize-kaggle-benchmark.py'))['cost_summary']
RATE = {'currency': 'USD', 'model': 'jev-1.14.0', 'perMillion': '0.042'}


def attempt(id, tokens, **completion):
    return [{'event': 'reserved', 'id': id, 'kind': 'text', 'model': RATE['model']},
            {'event': 'completed', 'id': id, 'inputTokens': tokens, **completion}]


class BenchmarkCostsTest(unittest.TestCase):
    def test_list_price_backfill_and_duplicate_receipts(self):
        events = attempt('a', 1000000) + attempt('b', 1000000)
        events += [events[1]]
        cost = cost_summary(events, RATE, RATE['model'])
        self.assertEqual(cost['estimatedAmount'], '0.084000')
        self.assertEqual(cost['pricedAttempts'], 2)
        self.assertEqual(cost['retrospectivelyPricedAttempts'], 2)
        self.assertFalse(cost['partial'])

    def test_round_each_attempt_before_sum(self):
        cost = cost_summary(attempt('a', 12) + attempt('retry', 12), RATE, RATE['model'])
        self.assertEqual(cost['costMicros'], '2')

    def test_missing_usage_and_pending_are_partial(self):
        events = attempt('known', 0) + attempt('unknown', None) + [{'event': 'reserved', 'id': 'pending'}]
        cost = cost_summary(events, RATE, RATE['model'])
        self.assertEqual(cost['pricedAttempts'], 1)
        self.assertEqual(cost['unknownUsageAttempts'], 1)
        self.assertEqual(cost['pendingAttempts'], 1)
        self.assertTrue(cost['partial'])

    def test_existing_estimates_are_preserved(self):
        events = attempt('priced', 1000000, costMicros='100000')
        events[0]['pricing'] = {**RATE, 'perMillion': '0.1'}
        cost = cost_summary(events, RATE, RATE['model'])
        self.assertEqual(cost['estimatedAmount'], '0.100000')
        self.assertEqual(cost['retrospectivelyPricedAttempts'], 0)

    def test_model_mismatch_fails(self):
        with self.assertRaises(ValueError):
            cost_summary(attempt('a', 100), RATE, 'other-model')

    def test_benchmark_root_is_required_before_any_file_or_network_access(self):
        # The stub replaces the downloader's only network library, so the check needs no installed package
        # and any attempt to use the network fails.
        launcher = (
            'import runpy, sys, types\n'
            "sys.modules['requests'] = types.ModuleType('requests')\n"
            'script = sys.argv[1]\n'
            'sys.argv = sys.argv[1:]\n'
            "runpy.run_path(script, run_name='__main__')\n"
        )
        for name in ['summarize-kaggle-benchmark.py', 'prepare-kaggle-benchmark.py']:
            for value in [None, '', '   ']:
                with self.subTest(script=name, BENCHMARK_ROOT=value), tempfile.TemporaryDirectory() as folder:
                    env = {k: v for k, v in os.environ.items() if k not in ['BENCHMARK_ROOT', 'BENCHMARK_RUN_ID']}
                    if value is not None:
                        env['BENCHMARK_ROOT'] = value
                    child = subprocess.run(
                        [sys.executable, '-c', launcher, str(SCRIPTS / name)],
                        cwd=folder, env=env, capture_output=True, encoding='utf-8', timeout=30,
                    )
                    self.assertEqual(child.returncode, 1, child.stderr)
                    self.assertIn('benchmark_root_required', child.stderr)
                    self.assertNotIn('Traceback', child.stderr)
                    self.assertEqual(child.stdout, '')
                    self.assertEqual(list(pathlib.Path(folder).iterdir()), [])


if __name__ == '__main__':
    unittest.main()
