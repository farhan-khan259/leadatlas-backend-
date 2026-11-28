import { ObjectId } from 'mongodb';
import { identity, listing, nameKey, reconcile, sameBusiness, contactFields, fieldValue } from './data.js';
import { HttpError } from './security.js';
export const oid=value=>new ObjectId(value);
export const dto=({_id,owner,searchName,sourceKeys,revision,...rest})=>({id:String(_id),...rest});
const sourceKeys=lead=>lead.sources.filter(s=>s.id).map(s=>(s.source.startsWith('OpenStreetMap')?'OpenStreetMap':s.source)+'|'+s.id);
const auditEntry=(action,detail)=>({action,detail,at:new Date()});
const unique=values=>[...new Set(values)];

export function crm(db) {
  async function find(owner,id) {
    const lead=await db.leads.findOne({owner,_id:oid(id)});
    if(!lead)throw new HttpError(404,'Lead not found.');
    return lead;
  }
  async function match(owner,candidate) {
    const keys=sourceKeys(candidate);
    const records=await db.leads.find({owner,$or:[{fingerprint:identity(candidate)},{searchName:nameKey(candidate.name)},...(keys.length?[{sourceKeys:{$in:keys}}]:[])]}).limit(200).toArray();
    return records.find(record=>record.fingerprint===identity(candidate)||sameBusiness(record,candidate));
  }
  async function importOne(owner,lead,mode='skip',preferences={}) {
    for (const [field,value] of Object.entries(preferences)) {
      if (!contactFields.includes(field)||!lead.evidence[field].some(item=>item.value===value)) throw new HttpError(400,'Choose a value from the source evidence.');
      lead={...lead,[field]:value};
    }
    const existing=await match(owner,lead);
    if(existing) {
      if(mode==='skip') return {kind:'skipped',lead:dto(existing)};
      const merged=reconcile(existing,lead,true);
      const result=await db.leads.findOneAndUpdate({owner,_id:existing._id,revision:existing.revision},
        {$set:{...Object.fromEntries(contactFields.map(k=>[k,merged[k]])),location:merged.location,country:merged.country,
          category:merged.category,industry:merged.industry,lat:merged.lat,lon:merged.lon,evidence:merged.evidence,sources:merged.sources,sourceKeys:sourceKeys(merged),updatedAt:new Date()},
        $inc:{revision:1},$push:{activity:{$each:[auditEntry('Record updated','New source details added')],$slice:-30}}},
        {returnDocument:'after'});
      if(!result) return importOne(owner,lead,mode,preferences);
      return {kind:'updated',lead:dto(result)};
    }
    const time=new Date();
    const record={...lead,owner,fingerprint:identity(lead),searchName:nameKey(lead.name),sourceKeys:sourceKeys(lead),revision:0,
      stage:'New',priority:'Normal',services:[],reason:'',notes:'',listIds:[],tags:[],followUp:null,subject:'',outreach:'',proposal:'',
      doNotContact:false,createdAt:time,updatedAt:time,activity:[auditEntry('Lead saved',lead.sources[0]?.source || 'Manual')]};
    try {
      const result=await db.leads.insertOne(record);
      return {kind:'added',lead:dto({...record,_id:result.insertedId})};
    } catch(error) {
      if(error.code===11000) return importOne(owner,lead,mode,preferences);
      throw error;
    }
  }

  async function update(owner,id,body) {
    const existing=await find(owner,id);
    const {business,...updates}=body;
    delete updates.activity;
    for(const key of ['services','tags','listIds'])if(updates[key]) updates[key]=unique(updates[key]);
    if(updates.listIds?.length && await db.lists.countDocuments({_id:{$in:updates.listIds.map(oid)},owner})!==updates.listIds.length) throw new HttpError(400,'Choose lists from your workspace.');
    if (business) {
      const extra=listing({...existing,...business},'Member edit','','');
      for (const key of contactFields) if(Object.hasOwn(business,key)) updates[key]=fieldValue(key,business[key]);
      const merged=reconcile(existing,{...extra,sources:[],evidence:Object.fromEntries(contactFields.map(k=>[k,Object.hasOwn(updates,k)?extra.evidence[k]:[]]))});
      for (const key of ['name','category','industry','location','country','lat','lon']) if(Object.hasOwn(business,key))updates[key]=extra[key];
      updates.evidence=merged.evidence;
      const updated={...existing,...updates};
      updates.fingerprint=identity(updated);
      updates.searchName=nameKey(updated.name);
      const other=await match(owner,updated);
      if(other && !other._id.equals(existing._id)) throw new HttpError(409,'A matching business is already saved.');
    }
    if(!Object.keys(updates).length)return dto(existing);
    const activity=updates.stage && updates.stage!==existing.stage ? auditEntry('Stage changed',existing.stage+' → '+updates.stage):
      updates.followUp!==undefined ? auditEntry('Follow-up updated', updates.followUp ? 'Reminder scheduled' : 'Reminder cleared'):
      updates.doNotContact!==undefined ? auditEntry('Contact preference',updates.doNotContact?'Do not contact':'Contact allowed'):
      auditEntry('Lead updated',business?'Business details edited':'Workspace details edited');
    try {
      const result=await db.leads.findOneAndUpdate({owner,_id:existing._id,revision:existing.revision},{$set:{...updates,updatedAt:new Date()},
        $inc:{revision:1},$push:{activity:{$each:[activity],$slice:-30}}},{returnDocument:'after'});
      if(!result)throw new HttpError(409,'This lead changed in another tab. Refresh and try again.');
      return dto(result);
    } catch(error){if(error.code===11000)throw new HttpError(409,'A matching business is already saved.');throw error;}
  }

  async function updateEnrichment(owner,id,lead,expected) {
    const old=await find(owner,id);
    if(old.website!==expected) throw new HttpError(409,'The website changed during enrichment. Run the check again.');
    const newLead=reconcile(old,lead);
    const result=await db.leads.findOneAndUpdate({owner,_id:old._id,revision:old.revision},
      {$set:{...Object.fromEntries(contactFields.map(k=>[k,newLead[k]])),sources:newLead.sources,evidence:newLead.evidence,updatedAt:new Date()},
      $inc:{revision:1},$push:{activity:{$each:[auditEntry('Website checked','Public business contact details reviewed')],$slice:-30}}},
      {returnDocument:'after'});
    if(!result)throw new HttpError(409,'This lead changed in another tab. Run the check again.');
    return dto(result);
  }

  async function savedFlags(owner,leads) {
    if(!leads.length)return leads;
    const records=await db.leads.find({owner,$or:[{fingerprint:{$in:leads.map(identity)}},{searchName:{$in:leads.map(l=>nameKey(l.name))}},
      {sourceKeys:{$in:leads.flatMap(sourceKeys)}}]}).project({name:1,location:1,country:1,lat:1,lon:1,phone:1,address:1,sources:1,fingerprint:1}).toArray();
    return leads.map(lead=>{
      const record=records.find(saved=>saved.fingerprint===lead.fingerprint||sameBusiness(saved,lead));
      return {...lead,savedId:record?String(record._id):null};
    });
  }

  return {find,update,importOne,savedFlags,updateEnrichment};
}
