/** PostgreSQL counterparts of the scripts/test-mysql.mjs assertions that scripts/test-postgres.mjs does not make.
 * Use a disposable, migrated database only. Records it creates belong to newly generated test guilds and are deleted at the
 * end, but some steps act on the whole database: it refuses to start while any job is queued or processing (claims are
 * global), store.maintenance() applies retention to every guild, and leader election resets every interrupted job and
 * attempting action. */
import nativeAssert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateDatabase } from '../dist/server/database.js';
import { PostgresStore,openPool } from '../dist/server/postgres.js';
import { baseRecord } from '../dist/shared/domain.js';
let assertions=0;
const assert=new Proxy(nativeAssert,{get(target,key){const value=target[key];return typeof value==='function'?(...args)=>{assertions++;return value(...args);}:value;}});
assert.equal(process.env.ALLOW_DATABASE_TESTS,'true','Set ALLOW_DATABASE_TESTS=true for an isolated, migrated test database.');
assert.ok(process.env.TEST_DATABASE_URL,'TEST_DATABASE_URL is required; DATABASE_URL is deliberately not used.');
const url=new URL(process.env.TEST_DATABASE_URL);
assert.ok(['postgres:','postgresql:'].includes(url.protocol));
assert.ok(['localhost','127.0.0.1','[::1]'].includes(url.hostname),'Only loopback TEST_DATABASE_URL is allowed.');
const pool=await openPool(process.env.TEST_DATABASE_URL),store=new PostgresStore(pool);
const g=String(Date.now())+'31',g2=String(Date.now())+'32';
const pgCode=code=>e=>e?.code===code;
try{
  console.log(`PostgreSQL version: ${(await pool.query('SHOW server_version')).rows[0].server_version}`);
  // Concurrent migrations serialize on the migration lock and leave one receipt per version.
  await Promise.all([migrateDatabase(pool,'postgres'),migrateDatabase(pool,'postgres')]);
  for(const version of ['001','002','003','004'])assert.equal((await pool.query('SELECT version FROM schema_migrations WHERE version=$1',[version])).rowCount,1);
  // claim() and leader election act on every guild's jobs, so refuse to run where another guild has work in flight.
  assert.equal((await pool.query("SELECT 1 FROM jobs WHERE status IN ('queued','processing') LIMIT 1")).rowCount,0,'TEST_DATABASE_URL must be a disposable database with no queued or processing jobs.');
  await store.getSettings(g);await store.getSettings(g2);
  // Full entity revisions, unique constraints and FK deletion restrictions.
  const group={...baseRecord(g,randomUUID()),name:'Parity test'};await store.put('groups',group,0);
  await assert.rejects(store.put('groups',group,0),/duplicate_record/);
  const changed={...group,name:'Updated',revision:2};await store.put('groups',changed,1);
  await assert.rejects(store.put('groups',changed,1),/revision_conflict/);
  assert.equal((await store.all('groups',g))[0].name,'Updated');
  await assert.rejects(store.remove('groups',g,group.id,1),/revision_conflict/);
  const image={...baseRecord(g,randomUUID()),groupId:group.id};await store.put('images',image,0);
  const rule={...baseRecord(g,randomUUID()),groupId:group.id,referenceId:image.id};await store.put('rules',rule,0);
  await assert.rejects(store.put('rules',{...baseRecord(g2,randomUUID()),referenceId:image.id},0),/reference_in_use_or_wrong_guild/);
  await assert.rejects(store.remove('groups',g,group.id,2),/record_in_use/);
  await assert.rejects(store.remove('images',g,image.id,1),/record_in_use/);
  await store.put('rules',{...rule,groupId:null,referenceId:null,revision:2},1);
  await store.put('images',{...image,groupId:null,revision:2},1);
  await store.remove('groups',g,group.id,2);
  assert.equal(await store.get('groups',g,group.id),null);
  const grant={...baseRecord(g,randomUUID()),roleId:'123456789'};await store.put('grants',grant,0);
  await assert.rejects(store.put('grants',{...grant,id:randomUUID()},0),/duplicate_record/);
  await store.put('grants',{...grant,guildId:g2,id:randomUUID()},0);
  await store.put('credentials',baseRecord(g,randomUUID()),0);
  await assert.rejects(store.put('credentials',baseRecord(g,randomUUID()),0),/duplicate_record/);
  // Direct malformed rows must fail CHECK; FK, CHECK and length errors are not swallowed.
  const malformed=baseRecord(g2,randomUUID());
  await assert.rejects(pool.query('INSERT INTO image_groups(guild_id,id,data,revision) VALUES($1,$2,$3,1)',[g,malformed.id,malformed]),pgCode('23514'));
  await assert.rejects(pool.query('INSERT INTO image_groups(guild_id,id,data,revision) VALUES($1,$2,$3,1)',[g,randomUUID(),'[]']),pgCode('23514'));
  await assert.rejects(pool.query('INSERT INTO guilds(id,settings) VALUES($1,$2)',['bad','{}']),pgCode('23514'));
  await assert.rejects(store.markSeen('9999999999999999999999','123456789','123456789'),pgCode('23503'));
  await assert.rejects(store.durable.change('rate:'+randomUUID(),{id:'',guild:'1'.repeat(23),kind:'rate',due:0,data:{}},()=>{}),pgCode('22001'));
  // Millisecond session timestamps survive; expiry and delete are independent.
  const hash=randomUUID(),session={guildId:g,userId:'123456789',expiresAt:Date.now()+60000};
  await store.createSession(hash,session);assert.deepEqual(await store.session(hash),session);
  await store.deleteSession(hash);assert.equal(await store.session(hash),null);
  await store.createSession(hash,{...session,expiresAt:Date.now()-60000});assert.equal(await store.session(hash),null);
  const expired=randomUUID();await store.createNonce(expired,'https://example.invalid');
  await pool.query("UPDATE auth_nonces SET expires_at=now()-interval '1 second' WHERE hash=$1",[expired]);
  assert.equal(await store.consumeNonce(expired,'https://example.invalid'),false);
  const once=randomUUID();await store.createNonce(once,'https://example.invalid');
  assert.equal((await Promise.all(Array.from({length:10},()=>store.consumeNonce(once,'https://example.invalid')))).filter(Boolean).length,1);
  await store.reserveCall(g,10);await store.addTokens(g,123);await store.addTokens(g,7);
  assert.equal((await store.usage(g)).inputTokens,130);assert.equal((await store.usage(g)).calls,1);
  assert.equal((await store.usage(g)).day,new Date().toISOString().slice(0,10));
  assert.equal((await store.usage(g2)).inputTokens,0);
  // Concurrent claimers cannot claim a job twice; nothing queued returns null.
  const message={guildId:g,channelId:'123456789',messageId:'234567891',userId:'345678912',bot:false,webhook:false,attachments:[{id:'456789123',url:'https://cdn.discordapp.com/attachments/123456789/456789123/test.png',size:100,contentType:'image/png',filename:'test.png'}]};
  for(let i=0;i<12;i++)await store.enqueue({...message,messageId:String(777777700+i)});
  const claims=(await Promise.all(Array.from({length:20},()=>store.claim()))).filter(Boolean);
  assert.equal(claims.length,12);assert.equal(new Set(claims.map(j=>j.id)).size,12);assert.equal(await store.claim(),null);
  for(const job of claims)await store.finish(job.id,null);
  // Guild locking serializes read/modify/write without lost revisions.
  const before=(await store.getSettings(g)).revision;
  await Promise.all(Array.from({length:8},()=>store.withGuild(g,async tx=>{const s=await tx.getSettings(g);await tx.putSettings(g,s.value,s.revision);})));
  assert.equal((await store.getSettings(g)).revision,before+8);
  // Durable rows: concurrent changes serialize, list orders by due then id, active scans ignore terminal states.
  const counter='rate:parity-'+randomUUID();
  await Promise.all(Array.from({length:20},()=>store.durable.change(counter,{id:counter,guild:g,kind:'rate',due:0,data:{n:0}},r=>{r.data.n++;})));
  assert.equal((await store.durable.get(counter)).data.n,20);
  const due=Date.now();
  for(const [suffix,offset] of [['b',2],['a',2],['c',1]])await store.durable.change(`job:parity-${g}-${suffix}`,{id:'',guild:g,kind:'job',due:due-offset,data:{}},()=>{});
  await store.durable.change(`job:parity-${g2}-x`,{id:'',guild:g2,kind:'job',due:due-3,data:{}},()=>{});
  await store.durable.change(`job:parity-${g}-later`,{id:'',guild:g,kind:'job',due:due+60000,data:{}},()=>{});
  assert.deepEqual((await store.durable.list('job',g,due,10)).map(r=>r.id),[`job:parity-${g}-a`,`job:parity-${g}-b`,`job:parity-${g}-c`]);
  assert.equal((await store.durable.list('job',g,due,2)).length,2);
  assert.ok((await store.durable.list('job',null,due,100)).some(r=>r.id===`job:parity-${g2}-x`));
  for(const status of ['running','paused','completed','completed_with_gaps','cancelled','failed'])
    await store.durable.change(`scan:parity-${g}-${status}`,{id:'',guild:g,kind:'scan',due:due+60000,data:{status}},()=>{});
  assert.equal(await store.durable.activeScans(g),2);assert.equal(await store.durable.activeScans(g2),0);
  // A second pool remains standby and cannot perform crash reset until elected.
  const action={guildId:g,messageId:message.messageId,slot:'user',action:'timeout',status:'attempting',detail:'',createdAt:new Date().toISOString()};
  assert.equal(await store.beginAction(action),true);
  const otherPool=await openPool(process.env.TEST_DATABASE_URL),other=new PostgresStore(otherPool);
  let releaseA,releaseB;
  try {
    releaseA=await store.acquireLeader();assert.ok(releaseA);
    await store.enqueue({...message,messageId:'888888881'});const pending=await store.claim();
    assert.equal(await other.acquireLeader(),null);
    assert.equal((await pool.query('SELECT status FROM jobs WHERE id=$1',[pending.id])).rows[0].status,'processing');
    await releaseA();releaseA=null;releaseB=await other.acquireLeader();assert.ok(releaseB);
    assert.equal((await other.claim()).id,pending.id);await other.finish(pending.id,null);
    assert.equal((await other.actions(g)).find(a=>a.messageId===message.messageId).status,'unknown');
  } finally {await releaseA?.();await releaseB?.();await otherPool.end();}
  // Retention is per guild, removes old records only, and keeps action tombstones.
  for(const [kind,table] of [['evaluations','image_evaluations'],['events','moderation_events'],['audit','audit_events'],['calibrations','calibration_trials']]){
    const old=baseRecord(g,randomUUID()),fresh=baseRecord(g,randomUUID()),another=baseRecord(g2,randomUUID());
    await store.put(kind,old,0);await store.put(kind,fresh,0);await store.put(kind,another,0);
    await pool.query(`UPDATE ${table} SET updated_at=now()-interval '366 days' WHERE guild_id=$1 AND id=$2`,[g,old.id]);
    await store.maintenance();assert.equal(await store.get(kind,g,old.id),null);assert.ok(await store.get(kind,g,fresh.id));assert.ok(await store.get(kind,g2,another.id));
  }
  await pool.query("UPDATE jobs SET updated_at=now()-interval '8 days' WHERE guild_id=$1 AND status='done'",[g]);
  await pool.query("UPDATE durable_work SET updated_at=now()-interval '366 days' WHERE id=$1",[`job:parity-${g}-a`]);
  await store.maintenance();assert.equal((await pool.query("SELECT id FROM jobs WHERE guild_id=$1 AND status='done'",[g])).rowCount,0);
  assert.equal(await store.durable.get(`job:parity-${g}-a`),null);assert.ok(await store.durable.get(`job:parity-${g}-b`));
  assert.equal((await pool.query('SELECT hash FROM sessions WHERE hash=$1',[hash])).rowCount,0);
  assert.equal((await pool.query('SELECT hash FROM auth_nonces WHERE hash=$1',[expired])).rowCount,0);
  assert.equal(await store.beginAction(action),false);
  // Whole-guild removal cascades through linked rules and images and leaves other guilds alone.
  const linkedGroup=baseRecord(g,randomUUID()),linkedImage={...baseRecord(g,randomUUID()),groupId:linkedGroup.id};
  await store.put('groups',linkedGroup,0);await store.put('images',linkedImage,0);
  await store.put('rules',{...baseRecord(g,randomUUID()),groupId:linkedGroup.id,referenceId:linkedImage.id},0);
  await pool.query('DELETE FROM guilds WHERE id=$1',[g]);
  for(const table of ['image_groups','reference_images','moderation_rules','jobs','action_ledger','durable_work'])
    assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE guild_id=$1`,[g])).rowCount,0,table);
  assert.equal((await store.all('grants',g2)).length,1);
  console.log(`PostgreSQL parity passed: ${assertions} assertions; migration concurrency, tenant constraints, revisions, CHECK/FK/length errors, expiry, quota/claim/nonce concurrency, guild serialization, durable rows, two-pool election, leader-only reset, retention and cascade deletion.`);
} finally {await pool.query('DELETE FROM guilds WHERE id = ANY($1::text[])',[[g,g2]]);await pool.end();}
