import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';

let mf, base, db;
const cal = '/c/demo/default/';
const admin = 'local-only-test';
const credentials = login => `Basic ${Buffer.from(`${login}:example-local-password`).toString('base64')}`;
const request = (method, path, body, headers = {}) => fetch(base + path, {
  method, body, headers: { Authorization: credentials('demo'), ...headers },
});
async function sql(path) {
  const schema = (await readFile(path, 'utf8')).replace(/^--.*$/gm,'');
  for (const stmt of schema.split(';').filter(x => x.trim())) await db.prepare(stmt).run();
}
before(async () => {
  const js = await build({entryPoints:['src/index.ts'],bundle:true,format:'esm',write:false,target:'es2022'});
  mf = new Miniflare({host:'127.0.0.1',port:0,modules:true,compatibilityDate:'2025-11-01',
    script:js.outputFiles[0].text,d1Databases:['DB'],bindings:{ADMIN_TOKEN:admin,
      DEFAULT_TIMEZONE:'Asia/Shanghai', ASSISTANT_BINDING:{loginId:2,ownerId:1,calendarIds:[1]}}});
  base = (await mf.ready).origin;
  db = await mf.getD1Database('DB');
  await sql('schema.sql');
  for (const username of ['demo','helper']) {
    const result = await request('POST','/admin/user',JSON.stringify({username,password:'example-local-password'}),
      {Authorization:`Bearer ${admin}`});
    assert.equal(result.status,201);
  }
});
after(async () => { await mf?.dispose(); });

test('upstream integration suite: 50 checks in an isolated workerd instance',async () => {
  const dir = await mkdtemp(join(tmpdir(),'calendar-e2e-'));
  try {
    const script = (await readFile('test/e2e.sh','utf8')).replaceAll('\r\n','\n');
    await writeFile(join(dir,'e2e.sh'),script);
    const gitBash = process.platform === 'win32' && [
      join(process.env.ProgramFiles || 'C:/Program Files','Git/bin/bash.exe'),
      join(process.env.USERPROFILE,'scoop/apps/git/current/bin/bash.exe'),
    ].find(path => existsSync(path));
    const {stdout} = await promisify(execFile)(process.env.BASH_EXE || gitBash || 'bash',['e2e.sh',base],{cwd:dir});
    assert.match(stdout,/passed: 50  failed: 0/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

function event(uid, ...fields) {
  return ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Interop//EN','BEGIN:VEVENT',`UID:${uid}`,
    'DTSTAMP:20261201T120000Z',...fields,'END:VEVENT','END:VCALENDAR',''].join('\r\n');
}
const create = (uid,body) => request('PUT',cal+uid+'.ics',body,{'If-None-Match':'*'});
async function hits(uid, from, to) {
  const r = await request('REPORT',cal,`<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
    <D:prop><D:getetag/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">
    <C:time-range start="${from}" end="${to}"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`);
  const xml = await r.text();
  assert.equal(r.status,207,xml);
  return xml.includes(`${cal}${uid}.ics`);
}

test('TZID, daylight saving, floating time, adjacent slots, midnight and all-day',async () => {
  await create('local', event('local','DTSTART;TZID=Asia/Shanghai:20270105T190000','DTEND;TZID=Asia/Shanghai:20270105T200000'));
  assert.ok(await hits('local','20270105T110000Z','20270105T120000Z'));
  assert.ok(!await hits('local','20270105T120000Z','20270105T123000Z'));
  assert.ok(!await hits('local','20270105T100000Z','20270105T110000Z'));
  await create('midnight',event('midnight','DTSTART:20270105T233000','DURATION:PT1H'));
  assert.ok(await hits('midnight','20270105T160000Z','20270105T161000Z'));
  await create('day',event('day','DTSTART;VALUE=DATE:20270108'));
  assert.ok(await hits('day','20270107T160000Z','20270107T161000Z'));
  assert.ok(!await hits('day','20270108T160000Z','20270108T161000Z'));
  await create('dst',event('dst','DTSTART;TZID=America/New_York:20270307T090000','DURATION:PT1H','RRULE:FREQ=WEEKLY;COUNT=2'));
  assert.ok(await hits('dst','20270307T140000Z','20270307T141000Z'));
  assert.ok(await hits('dst','20270314T130000Z','20270314T131000Z'));
  assert.ok(!await hits('dst','20270314T140000Z','20270314T141000Z'));
});

test('weekly COUNT, EXDATE and an earlier moved instance',async () => {
  await create('sport',event('sport','DTSTART;TZID=Asia/Shanghai:20270108T150000','DURATION:PT2H',
    'RRULE:FREQ=WEEKLY;COUNT=4','EXDATE;TZID=Asia/Shanghai:20270115T150000','END:VEVENT',
    'BEGIN:VEVENT','UID:sport','RECURRENCE-ID;TZID=Asia/Shanghai:20270122T150000',
    'DTSTART;TZID=Asia/Shanghai:20270121T150000','DURATION:PT2H'));
  for(const [day,expected] of [['0108',true],['0115',false],['0121',true],['0122',false],['0129',true],['0205',false]]) {
    assert.equal(await hits('sport',`2027${day}T070000Z`,`2027${day}T080000Z`),expected,day);
  }
});

test('RDATE-only series includes DTSTART and dates before it, with EXDATE',async () => {
  await create('extra',event('extra','DTSTART:20270302T100000Z','DURATION:PT30M',
    'RDATE:20270301T100000Z,20270303T100000Z','EXDATE:20270303T100000Z'));
  for(const [d,want] of [['01',true],['02',true],['03',false]]) {
    assert.equal(await hits('extra',`202703${d}T100000Z`,`202703${d}T110000Z`),want,d);
  }
});

async function sync(token='') {
  const r=await request('REPORT',cal,`<D:sync-collection xmlns:D="DAV:"><D:sync-token>${token}</D:sync-token>
    <D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`);
  const xml=await r.text();
  return {xml,status:r.status,token:xml.match(/<D:sync-token>(.*?)<\/D:sync-token>/)?.[1]};
}
test('an outdated DELETE cannot erase an edit or advance the sync token',async () => {
  const body=event('plan','DTSTART:20270201T100000Z');
  const path=cal+'plan.ics';
  const tag=(await create('plan',body)).headers.get('etag');
  const changed=await request('PUT',path,body.replace('100000Z','110000Z'),{'If-Match':tag});
  assert.equal(changed.status,204);
  const before=await sync();
  assert.equal((await request('DELETE',path,null,{'If-Match':tag})).status,412);
  assert.equal((await sync()).token,before.token);
  assert.match(await (await request('GET',path)).text(),/110000Z/);
  assert.equal((await request('DELETE',path,null,{'If-Match':changed.headers.get('etag')})).status,204);
  assert.match((await sync(before.token)).xml,/plan.ics.*404 Not Found/);
  assert.ok(!(await sync()).xml.includes('plan.ics'));
  for (const token of ['urn:other','urn:caldav-worker:sync/2/1','urn:caldav-worker:sync/1/99999']) {
    const failed=await sync(token);
    assert.equal(failed.status,403); assert.match(failed.xml,/valid-sync-token/);
  }
  assert.equal((await create('plan',body)).status,201);
});

test('concurrent writes: duplicate UID, create-only, then update vs delete',async () => {
  const body=event('race','DTSTART:20270202T100000Z');
  const dup=await Promise.all(['a','b'].map(x=>create(x,body)));
  assert.deepEqual(dup.map(r=>r.status).sort(),[201,409]);
  const same=await Promise.all([1,2].map(()=>create('same',body.replace('UID:race','UID:same'))));
  assert.deepEqual(same.map(r=>r.status).sort(),[201,412]);
  const headers={'If-Match':same.find(r=>r.status===201).headers.get('etag')};
  const both=await Promise.all([request('PUT',cal+'same.ics',event('same','DTSTART:20270202T130000Z'),headers),
    request('DELETE',cal+'same.ics',null,headers)]);
  assert.deepEqual(both.map(r=>r.status).sort(),[204,412]);
});

test('separate assistant login: selected calendar only, conditional object edits',async () => {
  const other='/c/demo/private/';
  assert.equal((await request('MKCOL',other)).status,201);
  const grant={Authorization:credentials('helper')};
  const home=await request('PROPFIND','/c/demo/',null,{...grant,Depth:'1'});
  const xml=await home.text();
  assert.ok(xml.includes(cal) && !xml.includes(other));
  assert.equal((await request('GET',other,null,grant)).status,404);
  assert.equal((await request('DELETE',cal,null,grant)).status,403);
  const body=event('assistant','DTSTART:20270211T130000Z');
  const path=cal+'assistant.ics';
  assert.equal((await request('PUT',path,body,grant)).status,428);
  const r=await request('PUT',path,body,{...grant,'If-None-Match':'*'});
  assert.equal(r.status,201);
  assert.equal((await request('GET',path)).status,200);
  assert.equal((await request('DELETE',path,null,{...grant,'If-Match':r.headers.get('etag')})).status,204);
});

test('batched multiget across 90 paths preserves order and duplicates',async () => {
  const names=['local',...Array.from({length:95},(_,i)=>`missing${i}`),'day','local'];
  const r=await request('REPORT',cal,`<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:">
    <D:prop><D:getetag/></D:prop>${names.map(n=>`<D:href>${cal}${n}.ics</D:href>`).join('')}</C:calendar-multiget>`);
  const text=await r.text();
  assert.equal(r.status,207);
  assert.deepEqual([...text.matchAll(/<D:href>(.*?)<\/D:href>/g)].map(x=>x[1]),names.map(n=>cal+n+'.ics'));
  assert.equal((text.match(/404 Not Found/g)||[]).length,95);
});

test('migration can be repeated without changing live data or tokens',async () => {
  const snapshot=await sync();
  for (let i=0;i<2;i++) await sql('migrations/0001_calendar_interop.sql');
  assert.deepEqual(await sync(),snapshot);
  assert.ok(await hits('sport','20270121T070000Z','20270121T080000Z'));
});
