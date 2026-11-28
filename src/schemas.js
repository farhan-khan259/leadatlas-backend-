import { z } from 'zod';
import { stages, services, priorities, industries } from './catalog.js';
const text=(n)=>z.string().trim().max(n);
const option=(values)=>z.enum(values);
export const password=z.string().min(12).max(128);
export const email=z.email().transform(input=>input.toLowerCase());
export const id=z.string().regex(/^[0-9a-f]{24}$/);
export const date=z.iso.datetime({offset:true}).transform(value=>new Date(value));
export const location=z.object({country:z.string().regex(/^[A-Z]{2}$/),term:text(120),radius:z.number().min(0).max(100).default(0),
  choice:text(90).optional()}).refine(p=>!p.radius||p.term.length>=2,{message:'A radius needs a city or postcode.',path:['term']});
export const filters=z.object({website:option(['','listed','missing']).default(''),contact:option(['','any','none','phone','email','contactForm','social']).default(''),
  saved:option(['','yes','no']).default(''),search:text(160).default('')}).default({});
export const query=z.object({locations:z.array(location).min(1).max(4),industries:z.array(option(Object.keys(industries))).min(1).max(4).transform(v=>[...new Set(v)]),
  limit:z.number().int().min(20).max(180).default(80),mode:option(['free','paid']).default('free'),filters}).superRefine((input,ctx)=>{
  if(input.mode==='paid'&&(input.locations.length!==1||input.industries.length!==1||!input.locations[0].term))
    ctx.addIssue({code:'custom',message:'A paid search uses one city or postcode and one industry.',path:['mode']});
});
export const member=z.object({name:text(120).min(2),email,phone:text(60).min(3),password,validUntil:date,
  paidLimit:z.number().int().min(0).max(10000).default(0),aiLimit:z.number().int().min(0).max(10000).default(0)});
export const memberPatch=z.object({name:text(120).min(2),phone:text(60).min(3),validUntil:date,disabled:z.boolean(),
  paidLimit:z.number().int().min(0).max(10000),aiLimit:z.number().int().min(0).max(10000)}).partial();
export const business=z.object({name:text(220).min(1),category:text(100).optional(),industry:text(40).optional(),location:text(200).optional(),
  country:z.union([z.literal(''),z.string().regex(/^[a-zA-Z]{2}$/)]).optional(),address:text(500).optional(),
  website:text(1600).optional(),phone:text(100).optional(),email:text(254).optional(),social:text(1600).optional(),contactForm:text(1600).optional(),
  lat:z.number().min(-90).max(90).nullable().optional(),lon:z.number().min(-180).max(180).nullable().optional()});
export const leadUpdate=z.object({business:business.partial().optional(),stage:option(stages).optional(),priority:option(priorities).optional(),
  services:z.array(option(services)).max(8).optional(),reason:text(6000).optional(),notes:text(15000).optional(),followUp:date.nullable().optional(),
  tags:z.array(text(35).min(1)).max(12).optional(),listIds:z.array(id).max(24).optional(),doNotContact:z.boolean().optional(),
  subject:text(240).optional(),outreach:text(10000).optional(),proposal:text(18000).optional()});
export const integration=z.discriminatedUnion('provider',[
  z.object({provider:z.literal('geo'),key:text(250).min(5)}),
  z.object({provider:z.literal('paid'),login:text(200).min(2),password:text(250).min(2)}),
  z.object({provider:z.literal('ai'),key:text(250).min(5),model:z.string().regex(/^[a-zA-Z0-9._:-]{2,90}$/)})
]);
