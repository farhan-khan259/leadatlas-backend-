import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z, ZodError } from 'zod';
import { randomBytes } from 'node:crypto';
import * as S from './schemas.js';
import { industries, services, stages, priorities, countries } from './catalog.js';
import { crm, dto, oid } from './crm.js';
import { sha, listing, contactFields } from './data.js';
import { activeUser,HttpError,matchesPassword,newSession,passwordHash,setSessionCookie,tokenFrom,userStatus } from './security.js';
import { discoveryService } from './providers.js';
import { integrations, remaining, reserve } from './integrations.js';
import { enrichWebsite } from './enrichment.js';
import { csvListings, importFields, readCsv } from './imports.js';

const responseUser=user=>({id:String(user._id),name:user.name,email:user.email,phone:user.phone,theme:user.theme,role:user.role,
  validUntil:user.validUntil,mustChange:user.mustChange,disabled:user.disabled,status:userStatus(user),lastLogin:user.lastLogin||null,
  searches:user.searches||0,paidLimit:user.paidLimit,aiLimit:user.aiLimit,createdAt:user.createdAt});
const parse=(schema,input)=>schema.parse(input);
const short=z.string().trim().min(1).max(90);
const preferences=z.partialRecord(z.enum(contactFields),z.string().max(1600));
const keys=z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(180);
const kindSchema=z.enum(['outreach','proposal']);
const limiter=(max,windowMs)=>rateLimit({limit:max,windowMs,standardHeaders:'draft-8',legacyHeaders:false,
  handler:(_req,res)=>res.status(429).json({error:'Too many requests. Try again shortly.'})});

export async function makeApp(db,config,options={}) {
  const app=express();
  const contacts=crm(db);
  const discovery=options.discovery || discoveryService(config,options.fetcher);
  const provider=integrations(db,config,options.fetcher);
  const enrich=options.enrich || enrichWebsite;
  const fake=await passwordHash(randomBytes(24).toString('hex'));
  app.disable('x-powered-by');
  if(config.trustProxy)app.set('trust proxy','loopback');
  app.use(helmet({contentSecurityPolicy:false,crossOriginResourcePolicy:{policy:'same-origin'},strictTransportSecurity:config.secure?undefined:false}));
  app.use('/api',(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
  app.use('/api',(req,_res,next)=>{
    if(!['GET','HEAD','OPTIONS'].includes(req.method) && req.get('origin')!==config.origin) return next(new HttpError(403,'The request origin does not match the application URL.'));
    if(['POST','PUT','PATCH'].includes(req.method)&&!req.is('application/json')) return next(new HttpError(415,'Send a JSON request.'));
    next();
  });
  app.use('/api',express.json({limit:'3mb'}));
  app.get('/api/health',(_req,res)=>res.json({ok:true}));

  app.post('/api/login',limiter(22,10*60_000),async(req,res)=>{
    const {email,password}=parse(z.object({email:S.email,password:S.password}),req.body);
    const user=await db.users.findOne({email});
    if(!await matchesPassword(password,user?.hash||fake) || !user)throw new HttpError(401,'Email or password is incorrect.');
    const current=await db.users.findOne({_id:user._id,revision:user.revision});
    if(!current)throw new HttpError(401,'Email or password is incorrect.');
    const state=userStatus(current);
    if(['Expired','Disabled'].includes(state))throw new HttpError(403,`Your access is ${state.toLowerCase()}. Contact your administrator.`);
    const prior=tokenFrom(req);
    if(prior)await db.sessions.deleteOne({_id:sha(prior)});
    current.lastLogin=new Date();
    await db.users.updateOne({_id:current._id},{$set:{lastLogin:current.lastLogin}});
    await newSession(db,current,res,config);
    res.json({user:responseUser(current)});
  });
  app.delete('/api/session',async(req,res)=>{
    const token=tokenFrom(req);
    if(token)await db.sessions.deleteOne({_id:sha(token)});
    setSessionCookie(res,'',config);
    res.json({ok:true});
  });
  app.use('/api',async(req,_res,next)=>{req.user=await activeUser(db,req);next();});
  app.get('/api/session',(req,res)=>res.json({user:responseUser(req.user)}));
  app.post('/api/password',limiter(12,10*60_000),async(req,res)=>{
    const {current,next}=parse(z.object({current:S.password,next:S.password}),req.body);
    if(current===next)throw new HttpError(400,'Choose a different password.');
    if(!await matchesPassword(current,req.user.hash))throw new HttpError(400,'Current password is incorrect.');
    const hash=await passwordHash(next), user=await activeUser(db,req);
    if(user.revision!==req.user.revision)throw new HttpError(401,'Sign in again to continue.');
    const changed=await db.users.findOneAndUpdate({_id:user._id,revision:user.revision},
      {$set:{hash,mustChange:false},$inc:{revision:1}},{returnDocument:'after'});
    if(!changed)throw new HttpError(401,'Sign in again to continue.');
    await db.sessions.deleteMany({owner:user._id});
    await newSession(db,changed,res,config);
    res.json({user:responseUser(changed)});
  });
  app.use('/api',(req,_res,next)=>req.user.mustChange?next(new HttpError(403,'Change your temporary password to open the workspace.')):next());
  app.patch('/api/preferences',async(req,res)=>{
    const {theme}=parse(z.object({theme:z.enum(['light','dark','system'])}),req.body);
    await db.users.updateOne({_id:req.user._id},{$set:{theme}});
    res.json({theme});
  });

  const getQuota=async user=>({paid:await remaining(db,user,'paid'),ai:await remaining(db,user,'ai')});
  app.get('/api/workspace',async(req,res)=>{
    const owner=req.user._id;
    const [leads,lists,history,savedSearches,settings,quota]=await Promise.all([
      db.leads.find({owner}).sort({createdAt:-1}).toArray(),db.lists.find({owner}).sort({name:1}).toArray(),
      db.history.find({owner}).sort({createdAt:-1}).limit(30).toArray(),db.savedSearches.find({owner}).sort({updatedAt:-1}).toArray(),
      provider.status(),getQuota(req.user)
    ]);
    res.json({leads:leads.map(dto),lists:lists.map(dto),history:history.map(dto),savedSearches:savedSearches.map(dto),quota,
      enabled:Object.fromEntries(Object.entries(settings.providers).map(([key,val])=>[key,val.connected])),
      catalog:{industries:Object.entries(industries).map(([id,x])=>({id,name:x.name})),services,stages,priorities,countries}});
  });
  app.get('/api/usage',async(req,res)=>res.json(await getQuota(req.user)));
  app.post('/api/places',limiter(25,60_000),async(req,res)=>{
    const where=parse(S.location,req.body);
    if(where.term.length<2)throw new HttpError(400,'Enter a city, region, or postcode.');
    const geo=await provider.get('geo');
    res.json({places:(await discovery.locate(where,geo?.key)).map(p=>({...p,choice:`${p.lat},${p.lon}`}))});
  });
  app.post('/api/search',limiter(12,60_000),async(req,res)=>{
    const input=parse(S.query,req.body);
    const geo=await provider.get('geo');
    const paid=input.mode==='paid'?await provider.get('paid'):null;
    if(input.mode==='paid'){
      if(!paid)throw new HttpError(409,'The administrator has not connected a paid search provider.');
      const matches=await discovery.locate(input.locations[0],geo?.key);
      if(!matches.some(p=>p.lat!=null && (!input.locations[0].choice || input.locations[0].choice===`${p.lat},${p.lon}`))) throw new HttpError(400,'Resolve a city or postcode before running a paid search.');
      await reserve(db,req.user,'paid');
    }
    const data=await discovery.search(input,{geoKey:geo?.key,paid});
    const user=await activeUser(db,req);
    const owner=user._id, createdAt=new Date();
    const summary={owner,input,count:data.leads.length,createdAt,partial:data.reports.some(r=>['unavailable','limited'].includes(r.state))};
    const history=await db.history.insertOne(summary);
    const searchId=history.insertedId;
    const expiresAt=new Date(Date.now()+86400_000);
    await Promise.all([
      db.results.insertOne({_id:searchId,owner,expiresAt,data}),
      db.users.updateOne({_id:owner},{$inc:{searches:1}})
    ]);
    res.json({...data,leads:await contacts.savedFlags(owner,data.leads),searchId:String(searchId),history:dto({...summary,_id:searchId}),
      quota:await getQuota(user)});
  });
  const searchResult=async(owner,id)=>{
    const result=await db.results.findOne({_id:oid(id),owner,expiresAt:{$gt:new Date()}});
    if(!result)throw new HttpError(404,'The result snapshot expired. Rerun the search to refresh it.');
    return result;
  };
  app.get('/api/search/:id',async(req,res)=>{
    const id=parse(S.id,req.params.id);
    const record=await searchResult(req.user._id,id);
    res.json({...record.data,leads:await contacts.savedFlags(req.user._id,record.data.leads),searchId:id});
  });
  app.post('/api/saved-searches',async(req,res)=>{
    const {name,input}=parse(z.object({name:short,input:S.query}),req.body);
    const record={owner:req.user._id,name,normalized:name.toLowerCase(),input,updatedAt:new Date()};
    const r=await db.savedSearches.insertOne(record);
    res.json({search:dto({...record,_id:r.insertedId})});
  });
  app.delete('/api/saved-searches/:id',async(req,res)=>{
    const id=parse(S.id,req.params.id);
    const r=await db.savedSearches.deleteOne({_id:oid(id),owner:req.user._id});
    if(!r.deletedCount)throw new HttpError(404,'Saved search not found.');
    res.json({ok:true});
  });

  app.post('/api/lists',async(req,res)=>{
    const {name}=parse(z.object({name:short}),req.body);
    const list={name,normalized:name.toLowerCase(),owner:req.user._id,createdAt:new Date()};
    const result=await db.lists.insertOne(list);
    res.json({list:dto({...list,_id:result.insertedId})});
  });
  app.patch('/api/lists/:id',async(req,res)=>{
    const id=parse(S.id,req.params.id);
    const {name}=parse(z.object({name:short}),req.body);
    const list=await db.lists.findOneAndUpdate({_id:oid(id),owner:req.user._id},{$set:{name,normalized:name.toLowerCase()}},{returnDocument:'after'});
    if(!list)throw new HttpError(404,'List not found.');
    res.json({list:dto(list)});
  });
  app.delete('/api/lists/:id',async(req,res)=>{
    const id=parse(S.id,req.params.id), owner=req.user._id;
    if(!(await db.lists.deleteOne({_id:oid(id),owner})).deletedCount)throw new HttpError(404,'List not found.');
    await db.leads.updateMany({owner,listIds:id},{$pull:{listIds:id},$inc:{revision:1}});
    res.json({ok:true});
  });
  app.post('/api/leads/manual',async(req,res)=>{
    const input=parse(S.business,req.body);
    const lead=listing(input,'Manual','','');
    res.json(await contacts.importOne(req.user._id,lead));
  });
  app.post('/api/leads/save',async(req,res)=>{
    const input=parse(z.object({searchId:S.id,keys,preferences}),{...req.body,preferences:req.body?.preferences||{}});
    const result=await searchResult(req.user._id,input.searchId);
    const byId=new Map(result.data.leads.map(lead=>[lead.fingerprint,lead]));
    const records=[...new Set(input.keys)].map(key=>byId.get(key));
    if(records.some(row=>!row))throw new HttpError(400,'Select leads from this search.');
    if(records.length>1 && Object.keys(input.preferences).length)throw new HttpError(400,'Choose field values on one lead at a time.');
    const saved=[];
    for(const lead of records)saved.push(await contacts.importOne(req.user._id,lead,'skip',input.preferences));
    res.json({saved});
  });
  app.post('/api/leads/bulk',async(req,res)=>{
    const {ids,stage,tag}=parse(z.object({ids:z.array(S.id).min(1).max(180),stage:z.enum(stages).optional(),tag:z.string().trim().min(1).max(35).optional()}),req.body);
    if(!stage&&!tag)throw new HttpError(400,'Select a bulk change.');
    const changed=[];
    for(const id of new Set(ids)){
      const lead=await contacts.find(req.user._id,id);
      changed.push(await contacts.update(req.user._id,id,{...(stage?{stage}:{}),...(tag?{tags:[...new Set([...lead.tags,tag])].slice(-12)}:{})}));
    }
    res.json({leads:changed});
  });
  app.patch('/api/leads/:id',async(req,res)=>{
    const id=parse(S.id,req.params.id);
    res.json({lead:await contacts.update(req.user._id,id,parse(S.leadUpdate,req.body))});
  });
  app.delete('/api/leads/:id',async(req,res)=>{
    const id=parse(S.id,req.params.id);
    if(!(await db.leads.deleteOne({_id:oid(id),owner:req.user._id})).deletedCount)throw new HttpError(404,'Lead not found.');
    res.json({ok:true});
  });
  const enrichLimit=limiter(15,10*60_000);
  app.post('/api/leads/:id/enrich',enrichLimit,async(req,res)=>{
    const id=parse(S.id,req.params.id), owner=req.user._id, old=await contacts.find(owner,id);
    const result=await enrich(old);
    await activeUser(db,req);
    const lead=await contacts.updateEnrichment(owner,id,result.lead,old.website);
    res.json({...result,lead});
  });
  app.post('/api/search/:id/enrich',enrichLimit,async(req,res)=>{
    const id=parse(S.id,req.params.id), owner=req.user._id, fingerprint=parse(keys.element,req.body?.key);
    const record=await searchResult(owner,id);
    const index=record.data.leads.findIndex(lead=>lead.fingerprint===fingerprint);
    if(index<0)throw new HttpError(404,'Lead not found in this search.');
    const result=await enrich(record.data.leads[index]);
    await activeUser(db,req);
    await db.results.updateOne({_id:record._id,owner},{ $set:{[`data.leads.${index}`]:result.lead} });
    const [lead]=await contacts.savedFlags(owner,[result.lead]);
    res.json({...result,lead});
  });

  app.post('/api/import/preview',async(req,res)=>{
    const {csv}=parse(z.object({csv:z.string().max(1_800_000)}),req.body);
    const result=readCsv(csv);
    res.json({headers:result.headers,mapping:result.mapping,preview:result.preview,total:result.data.length,fields:importFields});
  });
  app.post('/api/import/commit',async(req,res)=>{
    const {csv,mapping,mode}=parse(z.object({csv:z.string().max(1_800_000),mapping:z.record(z.enum(importFields),z.number().int().min(-1).max(59)),
      mode:z.enum(['skip','update'])}),req.body);
    const {rows,invalid}=csvListings(csv,mapping);
    const summary={added:0,updated:0,skipped:0,invalid};
    const leads=[];
    let count=0;
    for(const lead of rows){
      if(count++%40===0)await activeUser(db,req);
      const result=await contacts.importOne(req.user._id,lead,mode);
      summary[result.kind]++;
      if(result.kind!=='skipped')leads.push(result.lead);
    }
    res.json({...summary,leads});
  });
  app.post('/api/leads/:id/ai',limiter(15,10*60_000),async(req,res)=>{
    const id=parse(S.id,req.params.id), kind=parse(kindSchema,req.body?.kind);
    const lead=await contacts.find(req.user._id,id);
    const credentials=await provider.get('ai');
    if(!credentials)throw new HttpError(409,'The administrator has not connected an AI provider.');
    await reserve(db,req.user,'ai');
    const text=await provider.aiDraft(kind,lead,credentials);
    const user=await activeUser(db,req);
    res.json({text,quota:await getQuota(user)});
  });

  app.use('/api/admin',(req,_res,next)=>req.user.role==='admin'?next():next(new HttpError(403,'Administrator access is required.')));
  app.get('/api/admin/users',async(_req,res)=>{
    const [users,counts]=await Promise.all([db.users.find({role:'member'}).sort({createdAt:-1}).toArray(),
      db.leads.aggregate([{$group:{_id:'$owner',count:{$sum:1}}}]).toArray()]);
    const byId=new Map(counts.map(row=>[String(row._id),row.count]));
    res.json({users:users.map(u=>({...responseUser(u),leads:byId.get(String(u._id))||0}))});
  });
  app.post('/api/admin/users',async(req,res)=>{
    const {password,...input}=parse(S.member,req.body);
    if(+input.validUntil<=Date.now())throw new HttpError(400,'Choose a future expiry date and time.');
    const hash=await passwordHash(password);
    await activeUser(db,req);
    const record={...input,hash,role:'member',theme:'system',revision:0,mustChange:true,disabled:false,searches:0,createdAt:new Date()};
    const result=await db.users.insertOne(record);
    res.json({user:{...responseUser({...record,_id:result.insertedId}),leads:0}});
  });
  app.patch('/api/admin/users/:id',async(req,res)=>{
    const _id=oid(parse(S.id,req.params.id)), filter={_id,role:'member'};
    const changes=parse(S.memberPatch,req.body);
    const found=await db.users.findOne(filter);
    if(!found)throw new HttpError(404,'Member not found.');
    const revoked=changes.disabled===true || (changes.validUntil && (+changes.validUntil<=Date.now()||+found.validUntil<=Date.now()));
    const data=await db.users.findOneAndUpdate({...filter,revision:found.revision},{$set:changes,...(revoked?{$inc:{revision:1}}:{})},{returnDocument:'after'});
    if(!data)throw new HttpError(409,'Account changed. Refresh and try again.');
    if(revoked)await db.sessions.deleteMany({owner:_id,revision:{$lt:data.revision}});
    res.json({user:{...responseUser(data),leads:await db.leads.countDocuments({owner:_id})}});
  });
  app.post('/api/admin/users/:id/reset',async(req,res)=>{
    const _id=oid(parse(S.id,req.params.id)), hash=await passwordHash(parse(S.password,req.body?.password));
    await activeUser(db,req);
    const user=await db.users.findOneAndUpdate({_id,role:'member'},{$set:{hash,mustChange:true},$inc:{revision:1}},{returnDocument:'after'});
    if(!user)throw new HttpError(404,'Member not found.');
    await db.sessions.deleteMany({owner:_id,revision:{$lt:user.revision}});
    res.json({user:{...responseUser(user),leads:await db.leads.countDocuments({owner:_id})}});
  });
  app.get('/api/admin/integrations',async(_req,res)=>res.json(await provider.status()));
  app.put('/api/admin/integrations',async(req,res)=>{
    await provider.save(parse(S.integration,req.body));
    res.json(await provider.status());
  });
  app.delete('/api/admin/integrations/:id',async(req,res)=>{
    const _id=parse(z.enum(['geo','paid','ai']),req.params.id);
    await db.integrations.deleteOne({_id});
    res.json(await provider.status());
  });
  app.use('/api',(_req,_res,next)=>next(new HttpError(404,'API endpoint not found.')));
  app.use((error,_req,res,_next)=>{
    if(error instanceof ZodError) return res.status(400).json({error:error.issues[0]?.message||'Check the entered values.',field:error.issues[0]?.path?.join('.')});
    if(error.code===11000)return res.status(409).json({error:'A record with this name or email already exists.'});
    const status=error instanceof HttpError ? error.status : error.type==='entity.too.large'?413:error.type==='entity.parse.failed'?400:500;
    if(status===500)console.error('API failure:',error.name,error.code||'');
    res.status(status).json({error:status===500?'The action could not be completed. Try again.':status===413?'The upload is too large.':status===400&&!(error instanceof HttpError)?'Invalid JSON.':error.message});
  });
  return app;
}
