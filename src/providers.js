import { openExtracts } from './open-extracts.js';
import { industries } from './catalog.js';
import { clean, distance, listing, mergeListings, normalize } from './data.js';

const countryNames = new Intl.DisplayNames(['en'], { type: 'region' });
const nameOf = code => countryNames.of(code);
const api = (url, params) => { const endpoint = new URL(url); for (const [key,value] of Object.entries(params)) if (value !== undefined && value !== '') endpoint.searchParams.set(key,value); return endpoint; };
const bounds = ([west,north,east,south]) => [Math.min(south,north),west,Math.max(south,north),east];
const SODA = 'https://data.cityofnewyork.us/resource';
const TORONTO = 'https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/datastore_search';
const DINESAFE = '75dbb3ff-8281-4f03-9de2-bd1214761302';
const TORONTO_LICENSE = '169e90ba-3ae0-43dd-8b2f-919e87002f50';
const torontoCategories = {
  food:['EATING OR DRINKING ESTABLISHMENT','EATING ESTABLISHMENT'],
  trades:['BUILDING RENOVATOR','PLUMBING CONTRACTOR','DRAIN CONTRACTOR'],
  beauty:['PERSONAL SERVICES SETTINGS','PERSONAL SERVICES SETTING'],
  auto:['PUBLIC GARAGE','MOTOR VEHICLE REPAIR SHOP'],
  retail:['SECOND HAND SHOP','RETAIL STORE']
};
const FR = 'https://recherche-entreprises.api.gouv.fr';
const fsaCountries = { england:1, scotland:2, wales:3, 'northern ireland':4 };
const ql = value => JSON.stringify(value);
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const simple = value => value?.replace(/_/g,' ') || '';
const obj = (rows, total, cap) => ({ rows, total: Number.isFinite(Number(total)) && total != null ? Number(total) : null, cap });
const requests = new Map();
let activeRequests = 0;
const waiters = [];
async function upstream(task) {
  if (activeRequests >= 7) await new Promise(resolve => waiters.push(resolve));
  else activeRequests++;
  try { return await task(); } finally {
    if (waiters.length) waiters.shift()(); else activeRequests--;
  }
}
function cache(key, loader, ttl = 10*60_000) {
  const old = requests.get(key);
  if (old?.until > Date.now()) return old.promise;
  if (requests.size >= 400) {
    const stale = [...requests].find(([,item]) => item.until <= Date.now());
    if (stale) requests.delete(stale[0]); else requests.delete(requests.keys().next().value);
  }
  const pending = Promise.resolve().then(loader).catch(error => { if (requests.get(key)?.promise === pending) requests.delete(key); throw error; });
  requests.set(key,{ promise:pending, until:Date.now()+ttl });
  return pending;
}
class ProviderError extends Error { constructor(message) { super(message); } }
async function json(fetcher, endpoint, options = {}, timeout = 13_000) {
  let response;
  try { response = await fetcher(endpoint, { ...options, redirect:'error', signal:AbortSignal.timeout(timeout) }); }
  catch (error) { throw new ProviderError(error.name === 'TimeoutError' ? 'Timed out' : 'Could not reach provider'); }
  if (!response.ok) throw new ProviderError(response.status === 429 ? 'Quota or rate limit reached' : `Provider returned HTTP ${response.status}`);
  try { return await response.json(); } catch { throw new ProviderError('Invalid provider response'); }
}
function inside(place, row, expansion = 0) {
  if (row.lat == null || row.lon == null) return false;
  if (!place.box) return true;
  const [south,west,north,east] = place.box;
  return row.lat >= south-expansion && row.lat <= north+expansion && row.lon >= west-expansion && row.lon <= east+expansion;
}
function within(place, row) { return place.radius ? distance(place,row) <= place.radius + .1 : true; }
function haversineBox(place) {
  const latOffset = place.radius/111.2;
  const lonOffset = latOffset / Math.max(.16, Math.cos(place.lat*Math.PI/180));
  return [place.lat-latOffset,place.lon-lonOffset,place.lat+latOffset,place.lon+lonOffset];
}
function stylePlace(input, output) {
  return { ...output, term: input.term, country:input.country, radius:input.radius, label: [output.name || input.term, output.state, nameOf(input.country)].filter(Boolean).filter((v,i,a)=>a.indexOf(v)===i).join(', ') };
}
function countryPlace(input) { return stylePlace(input, {name:nameOf(input.country), type:'country'}); }

export function discoveryService(config, fetcher = fetch) {
  const jsonFetch = (...args) => upstream(()=>json(fetcher,...args));
  const extracts=openExtracts((...args)=>upstream(()=>fetcher(...args)),cache);
  async function locate(input, geoKey) {
    if (!input.term && !input.radius) return [countryPlace(input)];
    const postal=input.term.toUpperCase().replaceAll(' ','');
    if(input.country==='GB' && /^(?:GIR0AA|[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2})$/.test(postal)){
      try{
        const endpoint=new URL('https://api.postcodes.io/postcodes/'+postal);
        const {result:p}=await cache(`postcode:${postal}`,()=>jsonFetch(endpoint),24*3600_000);
        if(p&&Number.isFinite(p.latitude)&&Number.isFinite(p.longitude))return [stylePlace(input,{name:p.postcode,postcode:p.postcode,
          city:p.admin_district,state:p.country,type:'postcode',lat:p.latitude,lon:p.longitude,geocoder:'Postcodes.io'})];
      }catch{}
    }
    if ((input.country==='US'&&/^\d{5}$/.test(postal))||(input.country==='CA'&&/^[A-Z]\d[A-Z](\d[A-Z]\d)?$/.test(postal))) {
      try {
        const token=input.country==='CA'?postal.slice(0,3):postal;
        const endpoint=new URL(`https://api.zippopotam.us/${input.country.toLowerCase()}/${token}`);
        const data=await cache(`zip:${input.country}:${token}`,()=>jsonFetch(endpoint),24*3600_000);
        if(data.places?.length)return data.places.filter(p=>Number.isFinite(+p.latitude)&&Number.isFinite(+p.longitude)).map(p=>stylePlace(input,{
          name:input.term,postcode:input.term,city:p['place name'].split(' (')[0],state:p.state,type:'postcode',lat:+p.latitude,lon:+p.longitude,geocoder:'GeoNames via Zippopotam.us'
        }));
      }catch{}
    }
    const endpoint = api(config.photon || 'https://photon.komoot.io/api/', {q:`${input.term}, ${nameOf(input.country)}`, countrycode:input.country.toLowerCase(), limit:8, lang:'en'});
    try {
      const data = await cache(`place:${endpoint}`,()=>jsonFetch(endpoint), 24*3600_000);
      if (!Array.isArray(data.features)) throw new ProviderError('Invalid geocoder response');
      const eligible = new Set(['city','town','village','district','locality','county','state','country','postcode','municipality','borough','suburb']);
      const choices = data.features.filter(row => {
        const p = row.properties;
        return p?.countrycode?.toUpperCase() === input.country && eligible.has(p.type) && row.geometry?.coordinates?.length === 2;
      }).map(({properties:p,geometry}) => stylePlace(input, {
        name:p.type === 'postcode' ? input.term : (p.name || input.term), city:p.city, state:p.state, county:p.county, postcode:p.postcode,
        lat:geometry.coordinates[1],lon:geometry.coordinates[0],type:p.type, osmid:p.osm_type === 'R' ? p.osm_id : null, box:p.extent?.length === 4 ? bounds(p.extent) : null
      }));
      if (choices.length) return choices;
    } catch {}
    if (geoKey) {
      try {
        const endpoint = api('https://api.geoapify.com/v1/geocode/search',{text:input.term,filter:`countrycode:${input.country.toLowerCase()}`,limit:5,format:'json',apiKey:geoKey});
        const data = await cache(`geo:${input.country}:${input.term}`,()=>jsonFetch(endpoint),24*3600_000);
        if (data.results?.length) return data.results.filter(p=>p.country_code?.toUpperCase()===input.country).map(p=>stylePlace(input,{
          name:p.city || p.state || input.term, city:p.city,state:p.state,county:p.county, postcode:p.postcode,lat:p.lat,lon:p.lon,type:p.result_type, geoId:p.place_id,
          box:p.bbox ? [p.bbox.lat1,p.bbox.lon1,p.bbox.lat2,p.bbox.lon2] : null
        }));
      } catch {}
    }
    return [];
  }

  function osmQuery(place, kind, limit) {
    const { country,type,term,name,osmid,lat,lon,radius,box } = place;
    const hasRelation = Number.isSafeInteger(osmid) && osmid > 0;
    const named = `^(${[...new Set([term,name])].filter(Boolean).map(escapeRegex).join('|')})$`;
    const countrySet = `area["ISO3166-1"=${ql(country)}]["admin_level"="2"]->.country;`;
    const regionSet = hasRelation ? `rel(${osmid});map_to_area->.region;` : `(area["boundary"="administrative"]["name"~${ql(named)},i];area["boundary"="administrative"]["name:en"~${ql(named)},i];)->.region;`;
    const useBoundary = !radius && type !== 'country' && (hasRelation || (!box && lat == null));
    const range = radius ? `(around:${Math.round(radius*1000)},${lat},${lon})` : useBoundary ? '(area.region)' :
      type === 'country' ? '' : box ? `(${box.join(',')})` : `(around:2500,${lat},${lon})`;
    const selectors = Object.entries(kind.osm).map(([key, expression]) => `nwr(area.country)${range}["${key}"~"^(${expression})$"]["name"];`).join('');
    return `[out:json][timeout:16][maxsize:67108864];${countrySet}${useBoundary ? regionSet : ''}(${selectors});out center qt ${limit+1};`;
  }

  async function osm(place, id, limit) {
    const data = osmQuery(place,industries[id],limit);
    const endpoint = api(place.country === 'CH' && !config.overpass ? 'https://overpass.osm.ch/api/interpreter' :
      config.overpass || 'https://overpass-api.de/api/interpreter', {data});
    const result = await jsonFetch(endpoint,{},20_000);
    if (!Array.isArray(result.elements) || result.remark) throw new ProviderError('Query timed out or was incomplete');
    const postal=place.type==='postcode'&&!place.radius ? normalize(place.postcode||place.name).replaceAll(' ','') : '';
    const rows = result.elements.slice(0,limit).filter(el=>!postal||normalize(el.tags?.['addr:postcode']).replaceAll(' ','').startsWith(postal)).map(el => {
      const t = el.tags || {}, point = el.center || el;
      return listing({
        name:t['name:en'] || t.name, industry:id, category:simple(Object.keys(industries[id].osm).map(k=>t[k]).find(Boolean)),
        country:place.country, location:t['addr:city'] || t['addr:town'] || place.name, lat:point.lat, lon:point.lon,
        address:t['addr:full'] || [t['addr:housenumber'],t['addr:street'],t['addr:postcode']].filter(Boolean).join(' '),
        phone:t['contact:phone'] || t.phone, email:t['contact:email'] || t.email, website:t['contact:website'] || t.website || t.url,
        social:t['contact:facebook'] || t['contact:instagram'] || t.facebook || t.instagram
      },'OpenStreetMap',`${el.type}/${el.id}`,`https://www.openstreetmap.org/${el.type}/${el.id}`);
    });
    return obj(rows,null,result.elements.length>limit);
  }

  async function geoapify(place, id, limit, key) {
    const filter = place.radius ? `circle:${place.lon},${place.lat},${Math.round(place.radius*1000)}` : place.geoId ? `place:${place.geoId}` :
      place.box ? `rect:${place.box[1]},${place.box[0]},${place.box[3]},${place.box[2]}` : place.lat != null ? `circle:${place.lon},${place.lat},2500` : '';
    const endpoint = api('https://api.geoapify.com/v2/places',{categories:industries[id].geo.join(','),filter,limit,apiKey:key});
    const result = await jsonFetch(endpoint);
    if (!Array.isArray(result.features)) throw new ProviderError('Missing places in response');
    return obj(result.features.filter(({properties:p})=>p.name && p.country_code?.toUpperCase()===place.country).map(({properties:p})=>{
      const d = p.datasource?.raw || {};
      return listing({name:p.name,industry:id,category:simple(Object.keys(industries[id].osm).map(k=>d[k]).find(Boolean)) || industries[id].name,
        location:p.city || p.town || place.name,country:place.country,lat:p.lat,lon:p.lon,address:p.formatted,
        phone:d['contact:phone'] || d.phone,email:d['contact:email'] || d.email,website:d['contact:website'] || d.website,
        social:d['contact:facebook'] || d['contact:instagram']},'Geoapify',p.place_id,
        d.osm_type && d.osm_id ? `https://www.openstreetmap.org/${d.osm_type}/${d.osm_id}` : 'https://www.geoapify.com/places-api/');
    }),null,result.features.length===limit);
  }

  async function foodUK(place, id, limit) {
    const area = normalize(place.term || place.name);
    const endpoint = api('https://api.ratings.food.gov.uk/Establishments',{
      address:!place.radius && place.type !== 'country' && !fsaCountries[area] ? place.term || place.name : '',
      latitude:place.radius ? place.lat : undefined,longitude:place.radius ? place.lon : undefined,
      maxDistanceLimit:place.radius ? Math.max(1,Math.ceil(place.radius/1.609344)) : undefined,
      countryId:fsaCountries[area], businessTypeId:1, pageNumber:1,pageSize:limit
    });
    const data = await jsonFetch(endpoint,{headers:{'x-api-version':'2',Accept:'application/json'}});
    if (!Array.isArray(data.establishments)) throw new ProviderError('Missing establishments in response');
    return obj(data.establishments.map(r=>listing({name:r.BusinessName,industry:id,category:r.BusinessType,
      country:'GB',location:r.AddressLine3 || place.name,address:[r.AddressLine1,r.AddressLine2,r.AddressLine3,r.AddressLine4,r.PostCode].filter(Boolean).join(', '),
      phone:r.Phone,lat:r.geocode?.latitude,lon:r.geocode?.longitude},'UK Food Standards Agency',r.FHRSID,`https://ratings.food.gov.uk/business/${r.FHRSID}`)),data.meta?.totalCount,false);
  }

  async function nyc(place, id, limit) {
    const boroughs = ['manhattan','brooklyn','queens','bronx','staten island'];
    const term = normalize(place.term || place.name);
    const postcode = /^\d{5}$/.test(term) ? term : '';
    const borough = [term, normalize(place.name)].find(name => boroughs.includes(name)) || '';
    const rect = place.radius ? haversineBox(place) : null;
    const conditions = (lat,lon) => rect ? [
      `${lat} between ${rect[0]} and ${rect[2]}`, `${lon} between ${rect[1]} and ${rect[3]}`
    ] : [];
    if (id === 'food') {
      const where = ["dba IS NOT NULL","boro != '0'",...(borough ? [`lower(boro)='${borough}'`] : []),...(postcode ? [`zipcode='${postcode}'`] : []),...conditions('latitude','longitude')];
      const args = {'$select':'camis,max(dba) as name,max(boro) as area,max(building) as building,max(street) as street,max(zipcode) as zip,max(phone) as phone,max(cuisine_description) as cuisine,max(latitude) as lat,max(longitude) as lon',
        '$where':where.join(' AND '),'$group':'camis','$order':'camis','$limit':limit};
      const r = await jsonFetch(api(`${SODA}/43nn-pn8j.json`,args));
      if (!Array.isArray(r)) throw new ProviderError('Invalid registry response');
      return obj(r.map(v=>listing({name:v.name,industry:id,category:v.cuisine,country:'US',location:v.area,address:[v.building,v.street,v.area,v.zip].filter(Boolean).join(' '),phone:v.phone,lat:v.lat,lon:v.lon},
        'NYC Restaurant Registry',v.camis,api(`${SODA}/43nn-pn8j.json`,{camis:v.camis,'$limit':1}).href)),null,r.length===limit);
    }
    const categories = industries[id].nyc.map(c=>`'${c.replaceAll("'","''")}'`).join(',');
    const allowedBoroughs = boroughs.map(name=>`'${name}'`).join(',');
    const where = [`business_category IN (${categories})`,"lower(license_status)='active'", "upper(address_state)='NY'", `lower(address_borough) IN (${allowedBoroughs})`,...(borough?[ `lower(address_borough)='${borough}'`]:[]),
      ...(postcode?[`address_zip='${postcode}'`]:[]),...conditions('latitude','longitude')];
    const r = await jsonFetch(api(`${SODA}/w7w3-xahh.json`,{'$where':where.join(' AND '),'$limit':limit,'$order':'license_nbr'}));
    if (!Array.isArray(r)) throw new ProviderError('Invalid registry response');
    return obj(r.map(v=>listing({name:v.dba_trade_name || v.business_name,industry:id,category:v.business_category,country:'US',
      location:v.address_city || v.address_borough,address:[v.address_building,v.address_street_name,v.address_city,v.address_zip].filter(Boolean).join(' '),
      phone:v.contact_phone,lat:v.latitude,lon:v.longitude},'NYC Business Licenses',v.license_nbr,api(`${SODA}/w7w3-xahh.json`,{license_nbr:v.license_nbr,'$limit':1}).href)),null,r.length===limit);
  }

  async function toronto(place, id, limit) {
    const postcode = (place.postcode || place.term).toUpperCase().replaceAll(' ','');
    const isPostal = !place.radius && /^[A-Z]\d[A-Z](\d[A-Z]\d)?$/.test(postcode);
    const data = await jsonFetch(api(TORONTO,{
      resource_id:DINESAFE,distinct:true,fields:'estId,estName,address,phone,latitude,longitude',sort:'estId asc',
      limit:place.radius ? 900 : limit*2+1,q:isPostal ? place.postcode || place.term : ''
    }));
    const rows = data.result?.records;
    if (!Array.isArray(rows)) throw new ProviderError('Missing establishment records');
    const mapped = rows.map(v=>listing({name:v.estName,industry:id,category:'Food establishment',country:'CA',location:'Toronto',
      address:v.address?.replace(/\s+None\s+/,' '),phone:v.phone,lat:v.latitude,lon:v.longitude},
      'Toronto DineSafe',v.estId,'https://open.toronto.ca/dataset/dinesafe/'));
    const selected = [...new Map(mapped.filter(row=>row.name && !/\b(pilates|gym|school|child care|daycare|retirement|church|community centre)\b/i.test(row.name) && within(place,row) && (!isPostal||row.address.toUpperCase().replaceAll(' ','').includes(postcode))).map(row=>[row.sources[0].id,row])).values()];
    return obj(selected.slice(0,limit),null,selected.length>limit || rows.length===(place.radius?900:limit*2+1));
  }

  async function torontoLicenses(place,id,limit) {
    const postcode=(place.postcode||place.term).toUpperCase().replaceAll(' ','');
    const postal=/^[A-Z]\d[A-Z](\d[A-Z]\d)?$/.test(postcode);
    const filters={Category:torontoCategories[id]};
    if(postal&&postcode.length===6)filters['Licence Address Line 3']=postcode.slice(0,3)+' '+postcode.slice(3);
    const result=await jsonFetch(api(TORONTO,{resource_id:TORONTO_LICENSE,filters:JSON.stringify(filters),sort:'Issued desc',limit:Math.min(500,limit*3)}));
    const rows=result.result?.records;
    if(!Array.isArray(rows))throw new ProviderError('Missing business licence records');
    const businesses=rows.filter(v=>!v['Cancel Date'] && /^(toronto|north york|east york|york|scarborough|etobicoke),\s*on$/i.test(v['Licence Address Line 2']||'') &&
      (!postal||v['Licence Address Line 3']?.replaceAll(' ','').startsWith(postcode)));
    return obj(businesses.slice(0,limit).map(v=>listing({
      name:v['Operating Name']||v['Client Name'],industry:id,category:industries[id].name,country:'CA',location:v['Licence Address Line 2']?.split(',')[0]||'Toronto',
      address:[v['Licence Address Line 1'],v['Licence Address Line 2'],v['Licence Address Line 3']].filter(Boolean).join(', '),
      phone:v['Business Phone']
    },'Toronto Business Licenses',v['Licence No.'],api(TORONTO,{resource_id:TORONTO_LICENSE,filters:JSON.stringify({'Licence No.':v['Licence No.']}),limit:1}).href)),null,rows.length>=Math.min(500,limit*3)||businesses.length>limit);
  }

  async function france(place,id,limit) {
    let postcode = /^\d{5}$/.test(place.term) ? place.term : '';
    let filters = {};
    if (!place.radius && !postcode && place.type !== 'country') {
      const name = place.name || place.term;
      const endpoint = api('https://geo.api.gouv.fr/communes',{nom:name,fields:'nom,codesPostaux',limit:10});
      const cities = await cache(`fr-city:${name}`,()=>jsonFetch(endpoint),24*3600_000);
      postcode = cities.find(c=>normalize(c.nom)===normalize(name))?.codesPostaux?.join(',') || '';
      if (!postcode) {
        const exact = matches => matches.find(item=>normalize(item.nom)===normalize(name))?.code;
        if (['state','county'].includes(place.type)) {
          const types = place.type === 'state' ? ['regions','departements'] : ['departements','regions'];
          for (const type of types) {
            const source = new URL(`https://geo.api.gouv.fr/${type}`);
            const code = exact(await cache(`fr-${type}`,()=>jsonFetch(source),24*3600_000));
            if (code) { filters = type === 'regions' ? {region:code} : {departement:code}; break; }
          }
        }
        if (!Object.keys(filters).length) throw new ProviderError('This place could not be matched to a French administrative area');
      }
    }
    const common = {activite_principale:industries[id].naf.join(','), etat_administratif:'A',per_page:Math.min(limit,25)};
    const getPage = page => jsonFetch(place.radius ? api(`${FR}/near_point`,{...common,page,lat:place.lat,long:place.lon,radius:Math.min(50,place.radius)}) :
      api(`${FR}/search`,{...common,page,...filters,code_postal:postcode}));
    const data=await getPage(1);
    if (!Array.isArray(data.results)) throw new ProviderError('Invalid registry response');
    const pages=Math.max(1,Math.min(3,Math.ceil(limit/common.per_page),data.total_pages||1));
    const extra=await Promise.allSettled(Array.from({length:pages-1},(_,i)=>getPage(i+2)));
    const all=[...data.results,...extra.flatMap(row=>row.status==='fulfilled'&&Array.isArray(row.value.results)?row.value.results:[])];
    const lookup = new Set(postcode.split(','));
    const rows = all.flatMap(entity => {
      const matches = entity.matching_etablissements?.length ? entity.matching_etablissements : [entity.siege].filter(Boolean);
      return matches.filter(a=>a.etat_administratif==='A' && (!postcode || lookup.has(a.code_postal))).map(a=>listing({
        name:a.liste_enseignes?.[0] || entity.nom_complet,industry:id,category:industries[id].name,country:'FR',location:a.libelle_commune || place.name,
        address:a.adresse,lat:a.latitude || a.coordonnees?.split(',')[0],lon:a.longitude || a.coordonnees?.split(',')[1]
      },'French Business Registry',a.siret || entity.siren,`https://annuaire-entreprises.data.gouv.fr/etablissement/${a.siret || entity.siren}`));
    });
    return obj(rows.slice(0,limit),data.total_results,rows.length>limit);
  }

  async function paidSearch(place,id,limit,credentials) {
    if (place.lat == null || place.type === 'country') throw new ProviderError('Choose a resolved city or postcode for paid search');
    const radius = place.radius || (place.box ? Math.max(2, Math.min(30,distance(place,{lat:place.box[2],lon:place.box[3]}))) : 5);
    const result = await jsonFetch('https://api.dataforseo.com/v3/business_data/business_listings/search/live',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:`Basic ${Buffer.from(credentials.login+':'+credentials.password).toString('base64')}`},
      body:JSON.stringify([{categories:industries[id].paid,location_coordinate:`${place.lat},${place.lon},${Math.round(radius)}`,limit}])
    },24_000);
    const task = result.tasks?.[0], items = task?.result?.[0];
    if (task?.status_code !== 20000) throw new ProviderError(task?.status_code === 40200 ? 'Provider balance or quota exhausted' : 'Paid provider rejected the search');
    if (!items) return obj([],0,false);
    return obj((items.items||[]).map(v=>listing({name:v.title,category:simple(v.category),industry:id,country:place.country,
      location:v.address_info?.city || place.name,address:v.address,lat:v.latitude,lon:v.longitude,
      phone:v.phone,website:v.url || v.domain},'DataForSEO',v.place_id || v.cid,v.cid ? `https://www.google.com/maps?cid=${encodeURIComponent(v.cid)}` : 'https://dataforseo.com/')),items.total_count,false);
  }

  function sources(place, id, integr) {
    const p = [['OpenStreetMap',osm]];
    if (integr.geoKey && ['food','beauty','healthcare','retail','hotels','fitness','auto','education','pets'].includes(id) && (place.geoId || place.box || place.lat != null)) p.unshift(['Geoapify', (a,b,c)=>geoapify(a,b,c,integr.geoKey)]);
    if (place.country === 'GB' && id === 'food') p.push(['UK Food Standards Agency',foodUK]);
    const terms = normalize([place.term,place.name,place.city,place.state,place.county].filter(Boolean).join(' '));
    const borough = /\b(manhattan|brooklyn|queens|bronx|staten island)\b/.test(terms);
    const newYork = /\b(new york city|nyc)\b/.test(terms) || (place.country==='US' && place.lat!=null && place.lat>40.46 && place.lat<40.94 && place.lon>-74.27 && place.lon<-73.69);
    if (place.country==='US' && (newYork||borough) && (id==='food'||industries[id].nyc.length)) p.push([id==='food'?'NYC Restaurant Registry':'NYC Business Licenses',nyc]);
    const inToronto=/\b(toronto|scarborough|etobicoke|north york|east york)\b/.test(terms) ||
      (place.lat!=null&&place.lat>43.58&&place.lat<43.86&&place.lon>-79.66&&place.lon<-79.1);
    if (place.country==='CA' && inToronto) {
      if (!place.radius && torontoCategories[id] && !['district','suburb','village'].includes(place.type)) p.push(['Toronto Business Licenses',torontoLicenses]);
      if (id==='food' && place.radius) p.push(['Toronto DineSafe',toronto]);
    }
    if (place.country==='FR') p.push(['French Business Registry',france]);
    return p;
  }

  async function search(input, integr = {}) {
    const places = await Promise.all(input.locations.map(async location => {
      if (!location.term) return countryPlace(location);
      const resolved = await locate(location,integr.geoKey);
      const selected = location.choice ? resolved.find(p => location.choice === `${p.lat},${p.lon}`) : resolved[0];
      if (location.choice && !selected) return {...location,name:location.term,label:`${location.term}, ${nameOf(location.country)}`,problem:'Selected location could not be resolved'};
      if (selected) return selected;
      const unverified = stylePlace(location,{ name:location.term,type:'unknown' });
      return location.radius || input.mode === 'paid' ? {...unverified, problem:'Location could not be resolved'} : {...unverified, unverified:true};
    }));
    const reports = [], jobs = [];
    const perSource = Math.min(input.mode==='paid'?90:180,Math.max(20,Math.ceil(input.limit/(places.length*input.industries.length))));
    for (const place of places) {
      for (const id of input.industries) {
        if (place.problem) { reports.push({area:place.label,industry:id,source:'Geocoder',state:'unavailable',message:place.problem,count:0}); continue; }
        if (place.unverified) reports.push({area:place.label,industry:id,source:'Geocoder',state:'limited',message:'Using the typed location name',count:0});
        const endpoints = input.mode==='paid' ? [['DataForSEO',(p,i,n)=>paidSearch(p,i,n,integr.paid)]] : sources(place,id,integr);
        if(input.mode==='free'){
          jobs.push((async()=>{
            const details={area:place.label,industry:id,source:'OpenStreetMap published extract'};
            try{
              const scope=await extracts.datasets(place,id);
              if(!scope.categories?.length)return {rows:[],report:null};
              const result=await extracts.search(place,id,perSource,scope);
              return {rows:result.rows,report:{...details,state:result.cap?'capped':'ok',count:result.rows.length,available:result.total,message:result.message}};
            }catch(error){
              return {rows:[],report:{...details,state:'unavailable',count:0,message:clean(error.message,160)}};
            }
          })());
        }
        for (const [name, provider] of endpoints) {
          const details = {area:place.label,industry:id,source:name};
          const process = async () => {
            try {
              const key = JSON.stringify([name,place.country,place.term,place.lat,place.lon,place.radius,id,perSource]);
              const result = await (input.mode==='paid' ? provider(place,id,perSource) : cache(key,()=>provider(place,id,perSource)));
              const rows = result.rows.filter(row => row.name && within(place,row) && (
                !['NYC Business Licenses','NYC Restaurant Registry','Toronto DineSafe'].includes(name) || place.radius || !['district','suburb','borough','village'].includes(place.type) ||
                ['manhattan','brooklyn','queens','bronx','staten island'].includes(normalize(place.term)) || !place.box || inside(place,row,.002)));
              const capped = result.cap || (result.total != null && result.total > result.rows.length);
              return { report:{...details,state:capped?'capped':'ok',count:rows.length,available:result.total},rows };
            } catch(error) {
              return {report:{...details,state:'unavailable',count:0,message:error instanceof ProviderError ? error.message : 'Provider response could not be processed'},rows:[]};
            }
          };
          jobs.push(process());
        }
      }
    }
    const result = await Promise.all(jobs);
    const leads = mergeListings(result.map(x=>x.rows));
    return { leads:leads.slice(0,input.limit), capped:leads.length>input.limit || result.some(r=>r.report?.state==='capped'),
      reports:[...reports,...result.map(x=>x.report).filter(Boolean)], locations:places, fetchedAt:new Date().toISOString() };
  }
  return {locate,search};
}
