import { parse } from 'csv-parse/sync';
import { distance, listing, normalize } from './data.js';

const origin = 'https://getalistof.com';
const types = {
  food:['restaurants','cafes','pubs','bakeries'], trades:['plumbers','electricians','builders','hvac-contractors','roofers','carpenters'],
  beauty:['beauty-salons','hair-salons','nail-salons','tattoo-studios'], healthcare:['dentists','doctors','physiotherapists','opticians'],
  retail:['clothing-stores','florists','bookshops','furniture-stores','hardware-stores'], property:['real-estate-agents','property-managers'],
  professional:['accountants','lawyers','architects','financial-advisors','insurance-agents'], hotels:['hotels','travel-agencies'],
  fitness:['gyms'],auto:['auto-repair-shops','car-dealers','car-washes'],education:['driving-schools','language-schools','childcare'],
  creative:['event-venues','photographers','advertising-agencies'],home:['dry-cleaners','it-services','coworking-spaces'],pets:['pet-groomers','pet-shops','veterinarians']
};
const suffixes = {
  GB:['uk'],IE:['ie'],DE:['de'],FR:['fr'],NL:['nl'],NZ:['nz'],SG:['sg'],ZA:['za'],
  CA:['on','ab','qc','bc','sk','mb'],AU:['sa','vic','qld','act','tas','nsw'],
  US:['nm','ga','tx','md','ma','nc','il','oh','co','mi','fl','mo','nv','ky','wi','mn','tn','la','ny','ok','pa','or','ri','ut','ca','wa','dc','az']
};
const slug = name => normalize(name).replaceAll(' ','-');
function cityMatch(place, index) {
  const suffix = suffixes[place.country];
  if(!suffix || place.type==='country' || (['state','county'].includes(place.type) && !(place.country==='DE'&&slug(place.name)==='berlin')))return null;
  const options=[place.city,place.name,place.term.split(',')[0],place.county].filter(Boolean).map(value=>{
    const name=slug(value);
    return ['new-york-city','nyc'].includes(name)?'new-york':name.replace(/^downtown-/,'');
  });
  for(const city of options){
    for(const code of suffix){
      const key=city+'-'+code;
      if(index.has(key))return key;
    }
  }
  return null;
}

async function getText(fetcher, path, limit) {
  const url=new URL(path,origin);
  const response=await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw new Error('Open extract provider returned HTTP '+response.status);
  if(Number(response.headers.get('content-length'))>limit)throw new Error('Open extract was too large');
  const reader=response.body.getReader();
  const decoder=new TextDecoder();
  let bytes=0,text='';
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      bytes+=value.length;
      if(bytes>limit){await reader.cancel();throw new Error('Open extract was too large');}
      text+=decoder.decode(value,{stream:true});
    }
    return text+decoder.decode();
  } finally {reader.releaseLock();}
}

const supported = place => Boolean(suffixes[place.country] && place.type!=='country' && (place.term||place.name));
export function openExtracts(fetcher, cached) {
  function index() {
    return cached('open-extract-index',async()=>{
      const html=await getText(fetcher,'/free-business-lists-csv/',1_100_000);
      const indexes=new Map();
      for(const [,type,city] of html.matchAll(/\/data\/lists\/([a-z0-9-]+)\/([a-z0-9-]+)\.csv/g)){
        if(!indexes.has(city))indexes.set(city,new Set());
        indexes.get(city).add(type);
      }
      if(!indexes.size)throw new Error('No public extract links were available');
      return indexes;
    },24*3600_000);
  }
  const datasets = async (place,id) => {
    if(!supported(place)||!types[id])return [];
    const scope=await index();
    const city=cityMatch(place,scope);
    if(!city)return [];
    return {city,categories:types[id].filter(type=>scope.get(city).has(type)).slice(0,3)};
  };
  const search = async (place,id,limit,scope) => {
    const loads=await Promise.allSettled(scope.categories.map(type=>{
      const path=`/data/lists/${type}/${scope.city}.csv`;
      return cached('open-extract:'+path,async()=>{
        const csv=await getText(fetcher,path,3_500_000);
        return {type,rows:parse(csv,{bom:true,columns:true,skip_empty_lines:true,max_record_size:14000})};
      },24*3600_000);
    }));
    const datasets=loads.flatMap(result=>result.status==='fulfilled'?[result.value]:[]);
    if(!datasets.length)throw new Error('The published CSV could not be loaded');
    const postal=place.type==='postcode'&&!place.radius ? normalize(place.postcode||place.name).replaceAll(' ','') : '';
    const leads=datasets.map(({type,rows})=>rows.map(row=>{
      const reference=row.osm_url?.match(/openstreetmap\.org\/(node|way|relation)\/(\d+)/i);
      const point={lat:row.latitude===''?null:+row.latitude,lon:row.longitude===''?null:+row.longitude};
      if(!row.name || (place.radius && distance(place,point)>place.radius) || (postal && !normalize(row.postcode).replaceAll(' ','').startsWith(postal)))return null;
      const record=listing({name:row.name,industry:id,category:type.replaceAll('-',' '),location:[row.nearest_area,place.city||place.name].filter(Boolean).join(', '),
        country:place.country,address:[row.street_address,row.postcode].filter(Boolean).join(', '),lat:point.lat,lon:point.lon,
        website:row.website,phone:row.phone},'OpenStreetMap published extract',reference?reference[1]+'/'+reference[2]:'',
        row.osm_url||`${origin}/lists/${type}/${scope.city}/`);
      if(row.record_last_edited)for(const source of record.sources)source.recordLastEdited=row.record_last_edited;
      return record;
    }).filter(Boolean));
    const result=[];
    for(let i=0;leads.some(list=>i<list.length)&&result.length<limit;i++){
      for(const group of leads)if(group[i]&&result.length<limit)result.push(group[i]);
    }
    const total=leads.reduce((count,list)=>count+list.length,0);
    return {rows:result,total,cap:total>limit,message:datasets.length<scope.categories.length?'Some published extracts were unavailable.':'Published snapshot'};
  };
  return {datasets,search};
}
