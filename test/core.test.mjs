import test from 'node:test';
import assert from 'node:assert/strict';
import { listing,mergeListings } from '../src/data.js';
import { csvListings,readCsv } from '../src/imports.js';
import { enrichWebsite,extractContacts } from '../src/enrichment.js';
import { discoveryService } from '../src/providers.js';

test('merge preserves source conflicts and keeps separate branches',()=>{
  const first=listing({name:'Oak Bakery',address:'51 Park Lane',city:'London',lat:51.44,lon:-.2,phone:'020 5555 1234',country:'GB'},'Directory A','1','https://example.com/a');
  const duplicate=listing({name:'Oak Bakery Ltd',address:'51 Park Lane',lat:51.4401,lon:-.2,phone:'020 5555 1111',country:'GB'},'Directory B','2','https://example.com/b');
  const other=listing({name:'Oak Bakery',address:'81 Central Road',lat:51.51,lon:-.2,country:'GB'},'Directory B','3','https://example.com/c');
  const lead=mergeListings([[first],[duplicate,other]]);
  assert.equal(lead.length,2);
  assert.deepEqual(lead[0].evidence.phone.map(x=>x.value),['020 5555 1234','020 5555 1111']);
  assert.equal(lead[0].sources.length,2);
});
test('CSV mapping correctly handles multiline values and validates size',()=>{
  const csv='Company,Country,Address,Telephone\r\n"Oak Bakery, Ltd.",United Kingdom,"81 Central\nRoad",5551234\r\n,United States,Other,';
  const parsed=readCsv(csv);
  const result=csvListings(csv,parsed.mapping);
  assert.equal(result.rows[0].name,'Oak Bakery, Ltd.');
  assert.equal(result.rows[0].country,'GB');
  assert.equal(result.rows[0].address,'81 Central\nRoad');
  assert.deepEqual(result.invalid,[3]);
  assert.throws(()=>readCsv('Name\n'+('Business\n'.repeat(1001))),/1,000/);
});
test('the contact checker reads official link and form evidence',async()=>{
  const lead=listing({name:'Oak Bakery',website:'https://example.com/'},'Manual','','');
  const one='<a href="tel:+12025550125">Call</a><a href="/contact">Contact</a>';
  const two='<a href="mailto:office@oakbakery.com">Email</a><form><input type="email"><textarea></textarea></form>';
  const result=await enrichWebsite(lead,async url=>({url,html:url.includes('/contact')?two:one}));
  assert.equal(result.lead.phone,'+12025550125');
  assert.equal(result.lead.email,'office@oakbakery.com');
  assert.equal(result.lead.contactForm,'https://example.com/contact');
  assert.equal(result.lead.evidence.email[0].url,'https://example.com/contact');
  assert.equal(extractContacts('<a href="https://facebook.com/sharer.php">Share</a>',lead.website).contacts.length,0);
  await assert.rejects(()=>enrichWebsite({...lead,website:'http://127.0.0.1/'}),/public business website/);
});
test('discovery isolates a failed source and serves real-format registry responses',async()=>{
  const source=discoveryService({photon:'https://example.com/geocode',overpass:'https://example.com/osm'},async raw=>{
    const url=new URL(raw);
    if(url.pathname==='/geocode')return Response.json({features:[{properties:{name:'London',type:'city',countrycode:'GB',osm_type:'R',osm_id:65606},geometry:{coordinates:[-.12,51.5]}}]});
    if(url.pathname==='/osm')return new Response('',{status:429});
    return Response.json({establishments:[{FHRSID:30,BusinessName:'Oak Cafe',AddressLine3:'London',PostCode:'EC2A 3LT',geocode:{latitude:'51.50',longitude:'-.12'}}],meta:{totalCount:1200}});
  });
  const input={locations:[{term:'London',country:'GB',radius:5}],industries:['food'],limit:60,mode:'free'};
  const value=await source.search(input);
  assert.equal(value.leads.length,1);
  assert.equal(value.leads[0].name,'Oak Cafe');
  assert.equal(value.capped,true);
  assert.ok(value.reports.some(x=>x.state==='unavailable'&&/Quota/.test(x.message)));
});

test('a published extract is attributed and filtered to the requested postcode radius',async()=>{
  const discovery=discoveryService({},async raw=>{
    const url=new URL(raw);
    if(url.hostname==='api.postcodes.io')return Response.json({result:{postcode:'M1 1AE',latitude:53.4835,longitude:-2.2312,admin_district:'Manchester',country:'England'}});
    if(url.pathname==='/free-business-lists-csv/')return new Response('<a href="/data/lists/restaurants/manchester-uk.csv">download</a>');
    if(url.pathname.endsWith('.csv'))return new Response('name,street_address,postcode,nearest_area,latitude,longitude,website,phone,record_last_edited,osm_url\nClose Cafe,10 Park St,M1 1AE,Manchester,53.4836,-2.231,https://example.com,02033334444,2026-01,https://www.openstreetmap.org/node/32\nFar Cafe,Other Street,XY1 2ZB,Far Away,52,-2,https://example.com,,2026-02,https://www.openstreetmap.org/node/33');
    if(url.hostname==='api.ratings.food.gov.uk')return Response.json({establishments:[],meta:{totalCount:0}});
    return new Response('',{status:503});
  });
  const result=await discovery.search({locations:[{country:'GB',term:'M1 1AE',radius:3}],industries:['food'],mode:'free',limit:60});
  assert.equal(result.locations[0].geocoder,'Postcodes.io');
  assert.equal(result.leads.length,1);
  assert.equal(result.leads[0].name,'Close Cafe');
  assert.equal(result.leads[0].sources[0].recordLastEdited,'2026-01');
  assert.ok(result.reports.some(x=>x.source==='OpenStreetMap published extract'&&x.message==='Published snapshot'));
});
