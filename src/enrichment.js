import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import { load } from 'cheerio';
import { contactFields, fieldValue, listing, publicUrl, reconcile } from './data.js';
import { HttpError } from './security.js';

const publicAddress = value => {
  try { return ipaddr.process(value).range() === 'unicast'; } catch { return false; }
};

async function download(value, deadline, hops=0) {
  const url = new URL(value);
  const port = url.protocol === 'https:' ? 443 : 80;
  const host=url.hostname.replace(/\.$/,'');
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || !host.includes('.') || ipaddr.isValid(host) ||
    /\.(local|internal|localhost|test|invalid|onion)$/.test(host) || (url.port && +url.port!==port) || hops>3) {
    throw new HttpError(400,'Enter a public business website.');
  }
  const remaining=deadline-Date.now();
  if (remaining<=0) throw new HttpError(502,'The website check timed out.');
  const entries=await Promise.race([
    lookup(host,{all:true}),
    new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new HttpError(502,'The website lookup timed out.')),Math.min(remaining,4500));timer.unref();})
  ]);
  if (!entries.length || entries.some(x=>!publicAddress(x.address))) throw new HttpError(400,'Enter a public business website.');
  const address=entries.find(entry=>entry.family===4)||entries[0];
  const response=await new Promise((resolve,reject)=>{
    const request=(url.protocol==='https:'?https:http).get(url,{
      agent:false, family:address.family,
      lookup:(_hostname,options,callback)=>options.all ? callback(null,[address]) : callback(null,address.address,address.family),
      headers:{'User-Agent':'LeadAtlas Business Contact Check/1.0','Accept':'text/html,application/xhtml+xml','Accept-Encoding':'identity'},
      signal:AbortSignal.timeout(Math.max(1,deadline-Date.now()))
    },res=>{
      if (res.statusCode>=300 && res.statusCode<400 && res.headers.location) {
        res.resume();resolve({redirect:new URL(res.headers.location,url).href});return;
      }
      if (res.statusCode!==200 || !/text\/html|application\/xhtml\+xml/i.test(res.headers['content-type']||'')) {
        res.resume();reject(new HttpError(502,'The website did not return a public HTML page.'));return;
      }
      const chunks=[];let bytes=0;
      res.on('error',reject);
      res.on('data',chunk=>{bytes+=chunk.length;if(bytes>950_000){res.destroy(new HttpError(502,'The website page is too large to check.'));return;}chunks.push(chunk);});
      res.on('end',()=>resolve({url:url.href,html:Buffer.concat(chunks).toString('utf8')}));
    });
    request.on('error',reject);
  });
  return response.redirect ? download(response.redirect,deadline,hops+1) : response;
}

function pageLinks($,page) {
  return $('a[href]').toArray().flatMap(element=>{
    const href=$(element).attr('href');
    try {return [{text:$(element).text().trim().slice(0,100),raw:href,url:new URL(href,page)}];}catch{return [];}
  });
}

export function extractContacts(html,url) {
  const $=load(html);
  const links=pageLinks($,url);
  const contacts=[];
  const put=(key,value)=>{
    const cleaned=fieldValue(key,value);
    if (cleaned && !contacts.some(item=>item.key===key&&item.value===cleaned)) contacts.push({key,value:cleaned});
  };
  let contactPage;
  for (const item of links) {
    if (['mailto:','tel:'].includes(item.url.protocol)) {
      let value=item.raw.slice(item.raw.indexOf(':')+1).split('?')[0];
      try{value=decodeURIComponent(value);}catch{}
      if (item.url.protocol==='mailto:' && !/example\.|sentry\.io|schema\.org/i.test(value)) put('email',value);
      if (item.url.protocol==='tel:' && value.replace(/\D/g,'').length>=7) put('phone',value);
    }
    if (item.url.protocol==='https:' && /(^|\.)(facebook\.com|instagram\.com|linkedin\.com|tiktok\.com|x\.com)$/.test(item.url.hostname) &&
      /^\/.+/.test(item.url.pathname) && !/\/(share|sharer|intent|login)(\/|\.|$)/i.test(item.url.pathname)) put('social',item.url.href);
    if (!contactPage && ['https:','http:'].includes(item.url.protocol) && item.url.origin===new URL(url).origin &&
      item.url.pathname!==new URL(url).pathname && /(?:^|[\s/_-])(contact|kontakt|contatti|contacto|contato)(?:[\s/_-]|$)/i.test(item.text+' '+item.url.pathname)) contactPage=item.url.href;
  }
  const contactForm=$('form').toArray().some(form=>{
    const el=$(form);
    return el.find('textarea').length && el.find('input[type="email"],input[name*="email"]').length;
  });
  if (contactForm) put('contactForm',url);
  if (!contacts.some(x=>x.key==='email')) {
    $('script,style,noscript').remove();
    const values=($('body').text().match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)||[]).slice(0,25);
    for (const value of values) if (/^(info|hello|contact|office|sales|enquiries|inquiries|bookings|support|team|service|admin)@/i.test(value)) put('email',value);
  }
  return {contacts:contacts.slice(0,24),contactPage};
}

export async function enrichWebsite(lead,read=download) {
  const url=publicUrl(lead.website);
  if (!url) throw new HttpError(400,'Add a public business website before checking contacts.');
  const deadline=Date.now()+14_000;
  let home;
  try {home=await read(url,deadline);}
  catch(error) {throw error instanceof HttpError ? error : new HttpError(502,'The official website could not be reached.');}
  const main=extractContacts(home.html,home.url);
  const pages=[{url:home.url,...main}];
  if (main.contactPage) {
    try {const contact=await read(main.contactPage,deadline);pages.push({url:contact.url,...extractContacts(contact.html,contact.url)});}catch{}
  }
  let result=lead,count=0;
  for (const page of pages) {
    for (const {key,value} of page.contacts) {
      const name='Official website';
      const entry=listing({name:lead.name,[key]:value},name,'',page.url);
      result=reconcile(result,entry);
      count++;
    }
  }
  return {lead:result,count,pages:pages.map(p=>p.url)};
}
