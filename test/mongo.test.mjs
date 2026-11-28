import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { connect,configuration } from '../src/db.js';
import { makeApp } from '../src/app.js';
import { listing,mergeListings } from '../src/data.js';

const adminPassword='administrator-temp-112';
const ownPassword='administrator-new-345';
const temp='temporary-member-289';
const secret='member-own-password-673';
const providerConfig={
  async locate(p){return [{...p,name:'Manchester',label:'Manchester, UK',lat:53.47,lon:-2.23}];},
  async search(){return {locations:[{label:'Manchester, UK'}],reports:[{source:'Test fixture',state:'ok',count:1}],
    leads:mergeListings([[listing({name:'Oak Coffee',address:'51 Park Lane',location:'Manchester',country:'GB',phone:'020 1111 2222',website:'https://oakcoffee.example.com',lat:53.47,lon:-2.23},'Directory A','contactA','https://example.com/a')],
      [listing({name:'Oak Coffee',location:'Manchester',country:'GB',address:'51 Park Lane',phone:'020 3333 4444'},'Directory B','contactB','https://example.com/b')]]),
    fetchedAt:new Date().toISOString(),capped:false};}
};
const term={locations:[{country:'GB',term:'Manchester',radius:0}],industries:['food'],mode:'free',limit:40};
test('Express and MongoDB workflow with real database indexes and sessions',{skip:!process.env.TEST_MONGODB_URI},async t=>{
  const config=configuration({MONGODB_URI:process.env.TEST_MONGODB_URI,MONGODB_DB:'leadatlas_test_'+randomBytes(5).toString('hex'),
    ADMIN_EMAIL:'admin@example.com',ADMIN_PASSWORD:adminPassword,APP_ORIGIN:'http://localhost',DATAFORSEO_LOGIN:'test@example.com',DATAFORSEO_PASSWORD:'fake-test-key',
    OPENAI_API_KEY:'fake-ai-key',INTEGRATION_SECRET:randomBytes(32).toString('base64')});
  const {data,client}=await connect(config);
  const app=await makeApp(data,config,{discovery:providerConfig,fetcher:async()=>Response.json({output:[{content:[{type:'output_text',text:'Your test draft'}]}]}),
    enrich:async record=>({lead:{...record,email:'office@oakcoffee.example.com',evidence:{...record.evidence,email:[{value:'office@oakcoffee.example.com',source:'Official website',url:'https://oakcoffee.example.com',observedAt:new Date().toISOString()}]}},count:1,pages:['https://oakcoffee.example.com']})});
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  config.origin='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{server.close();await once(server,'close');await client.db(config.dbName).dropDatabase();await client.close();});
  const send=async(path,method='GET',body,cookie,status=200,origin=config.origin)=>{
    const response=await fetch(config.origin+'/api'+path,{method,body:body===undefined?undefined:JSON.stringify(body),
      headers:{origin,...(cookie?{cookie}:{}),...(body!==undefined?{'content-type':'application/json'}:{})}});
    const json=await response.json();
    assert.equal(response.status,status,`${method} ${path}: ${JSON.stringify(json).slice(0,550)}`);
    return {...json,cookie:response.headers.get('set-cookie')?.split(';')[0]};
  };
  await send('/workspace','GET',undefined,undefined,401);
  await send('/login','POST',{email:'admin@example.com',password:adminPassword},undefined,403,'https://other.example.com');
  const admin=await send('/login','POST',{email:'admin@example.com',password:adminPassword});
  await send('/workspace','GET',undefined,admin.cookie,403);
  const owner=await send('/password','POST',{current:adminPassword,next:ownPassword},admin.cookie);
  assert.equal(owner.user.mustChange,false);
  await send('/session','GET',undefined,admin.cookie,401);
  const initial=await send('/admin/users','POST',{name:'Member',email:'member@example.com',phone:'+92 300 1234567',password:temp,
    validUntil:new Date(Date.now()+3600000).toISOString(),paidLimit:1,aiLimit:1},owner.cookie);
  assert.equal(initial.user.status,'Pending setup');
  assert.ok(!initial.user.hash);
  const member=await send('/login','POST',{email:initial.user.email,password:temp});
  await send('/search','POST',term,member.cookie,403);
  const signed=await send('/password','POST',{current:temp,next:secret},member.cookie);
  const cookie=signed.cookie;
  await send('/admin/users','GET',undefined,cookie,403);
  const result=await send('/search','POST',term,cookie);
  assert.equal(result.leads[0].evidence.phone.length,2);
  await send('/search/'+result.searchId,'GET',undefined,owner.cookie,404);
  const checked=await send('/search/'+result.searchId+'/enrich','POST',{key:result.leads[0].fingerprint},cookie);
  assert.equal(checked.lead.email,'office@oakcoffee.example.com');
  const input={searchId:result.searchId,keys:[result.leads[0].fingerprint],preferences:{phone:'020 3333 4444'}};
  const saved=await send('/leads/save','POST',input,cookie);
  const lead=saved.saved[0].lead;
  assert.equal(lead.phone,'020 3333 4444');
  assert.equal((await send('/leads/save','POST',input,cookie)).saved[0].kind,'skipped');
  const list=(await send('/lists','POST',{name:'Local clients'},cookie)).list;
  await send('/leads/'+lead.id,'PATCH',{notes:'Other account attempt'},owner.cookie,404);
  const qualification=await send('/leads/'+lead.id,'PATCH',{stage:'Qualified',priority:'High',services:['New website'],reason:'Needs a quote form',notes:'private',
    tags:['Manchester'],listIds:[list.id],followUp:new Date().toISOString(),subject:'Introduction',outreach:'Hello',proposal:'Scope'},cookie);
  assert.equal(qualification.lead.stage,'Qualified');
  assert.equal(qualification.lead.tags[0],'Manchester');
  assert.equal((await send('/leads/'+lead.id+'/ai','POST',{kind:'proposal'},cookie)).text,'Your test draft');
  await send('/leads/'+lead.id+'/ai','POST',{kind:'proposal'},cookie,429);
  assert.equal((await send('/search','POST',{...term,mode:'paid'},cookie)).quota.paid.remaining,0);
  await send('/search','POST',{...term,mode:'paid'},cookie,429);
  const csv='Company,City,Country,Phone,Street\nOak Coffee,Manchester,GB,5556667777,51 Park Lane\nNew Business,Manchester,GB,5555552222,77 Park Lane';
  const preview=await send('/import/preview','POST',{csv},cookie);
  const mapping={...preview.mapping,address:4};
  const imported=await send('/import/commit','POST',{csv,mapping,mode:'update'},cookie);
  assert.equal(imported.added,1);
  assert.equal(imported.updated,1);
  assert.equal(imported.leads.find(l=>l.id===lead.id).notes,'private');
  const board=await send('/leads/bulk','POST',{ids:[lead.id],stage:'Contacted',tag:'Prioritized'},cookie);
  assert.equal(board.leads[0].stage,'Contacted');
  await send('/saved-searches','POST',{name:'Coffee prospects',input:{...term,filters:{contact:'phone'}}},cookie);
  assert.equal((await send('/workspace','GET',undefined,cookie)).savedSearches[0].input.filters.contact,'phone');
  assert.equal((await send('/workspace','GET',undefined,owner.cookie)).leads.length,0);
  await send('/preferences','PATCH',{theme:'dark'},cookie);
  assert.equal((await send('/session','GET',undefined,cookie)).user.theme,'dark');
  const metrics=await send('/admin/users','GET',undefined,owner.cookie);
  assert.equal(metrics.users[0].leads,2);
  assert.equal(metrics.users[0].searches,2);
  assert.ok(!metrics.users[0].notes);
  const integration=await send('/admin/integrations','PUT',{provider:'geo',key:'mock-geokey'},owner.cookie);
  assert.equal(integration.providers.geo.connected,true);
  assert.equal(JSON.stringify(integration).includes('mock-geokey'),false);
  await send('/admin/integrations/geo','DELETE',undefined,owner.cookie);
  assert.equal((await send('/admin/integrations','GET',undefined,owner.cookie)).providers.geo.connected,false);
  const expiry=Date.now()+1100;
  await send('/admin/users/'+initial.user.id,'PATCH',{validUntil:new Date(expiry).toISOString()},owner.cookie);
  await send('/workspace','GET',undefined,cookie);
  await new Promise(resolve=>setTimeout(resolve,Math.max(30,expiry-Date.now()+35)));
  await send('/workspace','GET',undefined,cookie,403);
  await send('/admin/users/'+initial.user.id,'PATCH',{validUntil:new Date(Date.now()+3600000).toISOString()},owner.cookie);
  await send('/workspace','GET',undefined,cookie,401);
  const renewal=await send('/login','POST',{email:initial.user.email,password:secret});
  await send('/admin/users/'+initial.user.id+'/reset','POST',{password:temp},owner.cookie);
  await send('/workspace','GET',undefined,renewal.cookie,401);
  assert.equal((await send('/login','POST',{email:initial.user.email,password:temp})).user.mustChange,true);
});
