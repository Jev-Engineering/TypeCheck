import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {PNG} from './helpers.js';
import {manifestFile} from '../server/manifest-path.js';
test('evaluation CLI applies action floors and second verification without granting approval', async t => {
    const dir=await mkdtemp(join(tmpdir(),'jev-evaluate-test-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    await writeFile(join(dir,'sample.png'),PNG);
    await writeFile(join(dir,'manifest.json'),JSON.stringify([
        {id:'second-disagrees',sample:'sample.png',reference:'sample.png',mode:'exact',expected:true,threshold:0.5,action:'ban'},
        {id:'below-action-floor',sample:'sample.png',reference:'sample.png',mode:'exact',expected:false,threshold:0.5,action:'timeout'}
    ]));
    await writeFile(join(dir,'mock.mjs'),`let calls=0; globalThis.fetch=async(url,init)=>{
        if(String(url)!=='https://api.typesafe.ai/v1/systemone') throw new Error('Unexpected network request');
        calls++; const q=JSON.parse(await init.body.get('request').text());
        const second=q.questions.match.instructions.startsWith('Recheck conservatively');
        return Response.json({model:q.model,answers:{match:{type:'noul',noul:second?0.01:calls===1?1:0.89}},usage:{input_tokens:1}});
    };`);
    await promisify(execFile)(process.execPath,['--import',pathToFileURL(join(dir,'mock.mjs')).href,fileURLToPath(new URL('../server/evaluate-cli.js',import.meta.url)),join(dir,'manifest.json')],{cwd:dir,env:{...process.env,TYPESAFE_EVAL_KEY:'offline-evaluation-fixture'}});
    const result=JSON.parse(await readFile(join(dir,'evaluation-results.json'),'utf8'));
    assert.equal(result.attempts,3);
    assert.equal(result.usageAttempts.length,3);
    assert.equal(result.usageAttempts.filter((a: any)=>a.verification).length,1);
    assert.ok(result.usageAttempts.every((a: any)=>a.inputTokens===1 && a.costMicros===null));
    assert.match(result.costLabel,/not a provider invoice/);
    assert.equal(result.results[0].secondProbability,0.01);
    assert.equal(result.results[0].predicted,false);
    assert.equal(result.results[1].predicted,false);
    assert.equal(result.results[1].threshold,0.9);
    assert.equal(result.results[1].secondProbability,null);
    assert.equal(result.approvalGranted,false);
    assert.equal(result.productionAccuracyAccepted,false);
    assert.match(result.manifestSha256,/^[a-f0-9]{64}$/);
});


test('evaluation CLI preserves earlier usage on failure and uses optional exact pricing offline', async t=>{
    const dir=await mkdtemp(join(tmpdir(),'jev-cost-cli-'));t.after(()=>rm(dir,{recursive:true,force:true}));
    await writeFile(join(dir,'sample.png'),PNG);
    await writeFile(join(dir,'manifest.json'),JSON.stringify([{id:'partial',sample:'sample.png',reference:'sample.png',mode:'exact',expected:true,threshold:0.5,secondVerification:true}]));
    await writeFile(join(dir,'mock.mjs'),`let n=0;globalThis.fetch=async()=>++n===1?Response.json({model:'jev-1.14.0',answers:{match:{type:'noul',noul:1}},usage:{input_tokens:1}}):Response.json({usage:{input_tokens:2}},{status:401});`);
    await assert.rejects(promisify(execFile)(process.execPath,['--import',pathToFileURL(join(dir,'mock.mjs')).href,fileURLToPath(new URL('../server/evaluate-cli.js',import.meta.url)),join(dir,'manifest.json')],{cwd:dir,env:{...process.env,TYPESAFE_EVAL_KEY:'offline-only-key',JEV_EVAL_PRICING:JSON.stringify({model:'jev-1.14.0',revision:0,currency:'USD',perMillion:'0.5',effectiveAt:'2020-01-01T00:00:00.000Z',note:'Synthetic test only'})}}));
    const r=JSON.parse(await readFile(join(dir,'evaluation-results.json'),'utf8'));
    assert.equal(r.failure,'jev_authentication_failed');assert.deepEqual(r.usageAttempts.map((a:any)=>a.costMicros),['1','1']);assert.deepEqual(r.usageAttempts.map((a:any)=>a.outcome),['success','failure']);
});

const cli = (name: string) => fileURLToPath(new URL(`../server/${name}.js`, import.meta.url));
const noNetwork = `globalThis.fetch=async()=>{throw new Error('Unexpected network request');};`;
async function cliDir(t: import('node:test').TestContext, manifest: unknown, mock = noNetwork) {
    const parent = await mkdtemp(join(tmpdir(), 'jev-eval-paths-')); t.after(() => rm(parent, { recursive: true, force: true }));
    const dir = join(parent, 'fixtures'); await mkdir(dir);
    await writeFile(join(parent, 'outside.png'), PNG);
    await writeFile(join(dir, 'sample.png'), PNG);
    await writeFile(join(dir, '..sample.png'), PNG);
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
    await writeFile(join(dir, 'mock.mjs'), mock);
    return dir;
}
const runCli = (name: string, dir: string, env: Record<string, string> = {}) => promisify(execFile)(process.execPath, ['--import', pathToFileURL(join(dir, 'mock.mjs')).href, cli(name), join(dir, 'manifest.json')], { cwd: dir, env: { ...process.env, TYPESAFE_EVAL_KEY: 'offline-evaluation-fixture', ...env } });
const evalCase = (extra: Record<string, unknown>) => ({ id: 'case', sample: 'sample.png', reference: 'sample.png', mode: 'exact', expected: false, threshold: 0.5, ...extra });
const contentCase = (extra: Record<string, unknown>) => ({ id: 'case', file: 'sample.png', language: 'en', category: 'test', preset: 'no-such-preset', expected: null, split: 'tuning', ...extra });

test('manifest fixture paths stay inside the manifest folder', () => {
    const root = resolve('/srv/manifests');
    assert.equal(manifestFile(root, '..sample.png'), join(root, '..sample.png'));
    assert.equal(manifestFile(root, 'sub/a.png'), join(root, 'sub', 'a.png'));
    assert.equal(manifestFile(root, 'sub/../a.png'), join(root, 'a.png'));
    for (const file of ['../a.png', 'sub/../../a.png', '..', '.', '/etc/passwd', resolve('/srv/other/a.png')])
        assert.throws(() => manifestFile(root, file), (e: any) => e.code === 'fixture_path_outside_manifest', file);
    for (const file of [5, null, undefined, '', 'a\0.png'])
        assert.throws(() => manifestFile(root, file), (e: any) => e.code === 'invalid_case', String(file));
});

test('evaluation CLI rejects traversal and malformed cases before any paid call', async t => {
    for (const [manifest, code] of [
        [[evalCase({ reference: '../outside.png' })], 'fixture_path_outside_manifest'],
        [[evalCase({ sample: join('..', '..', 'fixtures', '..', 'outside.png') })], 'fixture_path_outside_manifest'],
        [[null], 'object_required'],
        [['case'], 'object_required'],
        [[evalCase({ sample: 5 })], 'invalid_case'],
        [[evalCase({ id: 7 })], 'invalid_case']
    ] as const) {
        const dir = await cliDir(t, manifest);
        await assert.rejects(runCli('evaluate-cli', dir));
        const r = JSON.parse(await readFile(join(dir, 'evaluation-results.json'), 'utf8'));
        assert.equal(r.failure, code, JSON.stringify(manifest));
        assert.equal(r.attempts, 0);
        assert.deepEqual(r.usageAttempts, []);
    }
});

test('evaluation CLI accepts names starting with two dots and pins a versioned model', async t => {
    const dir = await cliDir(t, [evalCase({ sample: '..sample.png' })], `globalThis.fetch=async(url,init)=>{const q=JSON.parse(await init.body.get('request').text());return Response.json({model:q.model,answers:{match:{type:'noul',noul:0}},usage:{input_tokens:1}});};`);
    await runCli('evaluate-cli', dir);
    const r = JSON.parse(await readFile(join(dir, 'evaluation-results.json'), 'utf8'));
    assert.equal(r.failure, null);
    assert.equal(r.results.length, 1);
    await rm(join(dir, 'evaluation-results.json'));
    await assert.rejects(runCli('evaluate-cli', dir, { JEV_MODEL: 'jev-latest' }), /pin_versioned_jev_model/);
    await assert.rejects(readFile(join(dir, 'evaluation-results.json')));
});

test('evaluation CLI hashes the manifest bytes it evaluated, not a later copy', async t => {
    const manifest = [evalCase({})];
    const dir = await cliDir(t, manifest, `import {writeFileSync} from 'node:fs';globalThis.fetch=async(url,init)=>{writeFileSync(process.argv.at(-1),'[]');const q=JSON.parse(await init.body.get('request').text());return Response.json({model:q.model,answers:{match:{type:'noul',noul:0}},usage:{input_tokens:1}});};`);
    const original = await readFile(join(dir, 'manifest.json'));
    await runCli('evaluate-cli', dir);
    assert.equal((await readFile(join(dir, 'manifest.json'), 'utf8')), '[]');
    const r = JSON.parse(await readFile(join(dir, 'evaluation-results.json'), 'utf8'));
    assert.equal(r.manifestSha256, createHash('sha256').update(original).digest('hex'));
});

test('evaluation CLI stops at exactly 1000 provider attempts', async t => {
    // Two retryable failures then a success: three attempts per case, so case 334 needs attempts 1000 and 1001.
    const manifest = Array.from({ length: 334 }, (_, i) => evalCase({ id: `case-${i}` }));
    const dir = await cliDir(t, manifest, `let n=0;globalThis.fetch=async(url,init)=>{const q=JSON.parse(await init.body.get('request').text());return ++n%3?Response.json({usage:{input_tokens:1}},{status:503,headers:{'retry-after':'0'}}):Response.json({model:q.model,answers:{match:{type:'noul',noul:0}},usage:{input_tokens:1}});};`);
    await assert.rejects(runCli('evaluate-cli', dir));
    const r = JSON.parse(await readFile(join(dir, 'evaluation-results.json'), 'utf8'));
    assert.equal(r.failure, 'evaluation_call_limit');
    assert.equal(r.attempts, 1000);
    assert.equal(r.usageAttempts.length, 1000);
    assert.equal(r.results.length, 333);
});

test('content evaluation CLI reports malformed entries and keeps fixtures inside the manifest folder', async t => {
    const env = { ALLOW_PAID_CONTENT_EVALUATION: 'true' };
    for (const [manifest, code] of [
        [[null], 'object_required'],
        [[contentCase({}), 'case-2'], 'object_required'],
        [[contentCase({ file: '../outside.png' })], 'fixture_path_outside_manifest'],
        [[contentCase({ file: 'sub/../../outside.png' })], 'fixture_path_outside_manifest'],
        // Path checks pass for these, so the run stops at the next check: the unknown preset.
        [[contentCase({ file: '..sample.png' })], 'unknown_preset'],
        [[contentCase({})], 'unknown_preset']
    ] as const) {
        const dir = await cliDir(t, manifest);
        await assert.rejects(runCli('content-evaluate-cli', dir, env));
        const r = JSON.parse(await readFile(join(dir, 'content-evaluation-results.json'), 'utf8'));
        assert.equal(r.failure, code, JSON.stringify(manifest));
        assert.deepEqual(r.attempts, []);
    }
});
