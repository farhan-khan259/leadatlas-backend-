import { MongoClient } from 'mongodb';
import { passwordHash } from './security.js';
import { z } from 'zod';

export function configuration(env=process.env) {
  const origin=new URL(env.APP_ORIGIN || 'http://localhost:5173').origin;
  const key=env.INTEGRATION_SECRET ? Buffer.from(env.INTEGRATION_SECRET,'base64') : null;
  if (key && key.length!==32) throw new Error('INTEGRATION_SECRET must contain 32 random bytes encoded as base64.');
  return { origin, secure:origin.startsWith('https:'), port:Number(env.PORT || 3200), host:env.HOST || '127.0.0.1',
    uri:env.MONGODB_URI, dbName:env.MONGODB_DB || 'leadatlas', adminEmail:env.ADMIN_EMAIL, adminPassword:env.ADMIN_PASSWORD,
    adminName:env.ADMIN_NAME || 'Workspace Admin', key, geoKey:env.GEOAPIFY_KEY, overpass:env.OVERPASS_URL, photon:env.PHOTON_URL,
    openAIKey:env.OPENAI_API_KEY, aiModel:env.OPENAI_MODEL || 'gpt-4.1-mini',
    paidLogin:env.DATAFORSEO_LOGIN,paidPassword:env.DATAFORSEO_PASSWORD, trustProxy:env.TRUST_PROXY==='1' };
}

export async function connect(config) {
  if (!config.uri) throw new Error('Set MONGODB_URI in backend/.env.');
  const client=new MongoClient(config.uri,{serverSelectionTimeoutMS:10000,maxPoolSize:30,appName:'LeadAtlas'});
  try {
    await client.connect();
    const db=client.db(config.dbName);
    const data=Object.fromEntries(['users','sessions','leads','lists','history','results','savedSearches','integrations','usage'].map(name=>[name,db.collection(name)]));
    await Promise.all([
      data.users.createIndex({email:1},{unique:true}),
      data.sessions.createIndex({expiresAt:1},{expireAfterSeconds:0}), data.sessions.createIndex({owner:1}),
      data.leads.createIndex({owner:1,fingerprint:1},{unique:true}),data.leads.createIndex({owner:1,searchName:1}),
      data.leads.createIndex({owner:1,sourceKeys:1}),data.leads.createIndex({owner:1,createdAt:-1}),
      data.lists.createIndex({owner:1,normalized:1},{unique:true}),
      data.history.createIndex({owner:1,createdAt:-1}),data.results.createIndex({expiresAt:1},{expireAfterSeconds:0}),
      data.savedSearches.createIndex({owner:1,normalized:1},{unique:true}),
      data.usage.createIndex({expiresAt:1},{expireAfterSeconds:0})
    ]);
    if (!await data.users.findOne({role:'admin'})) {
      const email=z.email().parse(config.adminEmail?.trim().toLowerCase());
      const password=z.string().min(12).max(128).parse(config.adminPassword);
      const hash=await passwordHash(password);
      await data.users.updateOne({email},{$setOnInsert:{name:config.adminName,email,phone:'',hash,role:'admin',mustChange:true,
        disabled:false,revision:0,theme:'system',validUntil:null,createdAt:new Date(),searches:0,paidLimit:0,aiLimit:0}},{upsert:true});
    }
    return {data,client};
  } catch(error) { await client.close();throw error; }
}
