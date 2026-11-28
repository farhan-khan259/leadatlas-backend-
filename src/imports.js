import { parse } from 'csv-parse/sync';
import { listing, clean } from './data.js';
import { HttpError } from './security.js';

export const importFields=['name','category','country','location','address','website','email','phone','contactForm','social'];
const limit=1000;
const countryNames=new Intl.DisplayNames(['en'],{type:'region',fallback:'none'});
function country(value) {
  const v=clean(value,100).toUpperCase();
  if(v==='UK')return 'GB';
  if(/^[A-Z]{2}$/.test(v))return v;
  if(v==='UNITED KINGDOM')return 'GB';
  if(v==='UNITED STATES' || v==='UNITED STATES OF AMERICA' || v==='USA')return 'US';
  for(const a of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') for(const b of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'){
    const code=a+b;
    if(countryNames.of(code)?.toUpperCase()===v)return code;
  }
  return '';
}
export function readCsv(text) {
  let rows;
  try {
    rows=parse(text,{bom:true,skip_empty_lines:true,trim:true,max_record_size:28000,to:limit+2});
  } catch { throw new HttpError(400,'The CSV could not be read. Check the quoting and that each row has the same number of columns.'); }
  if(rows.length<2||rows[0].length>60||rows.length>limit+1) throw new HttpError(400,'Upload a CSV with a header, up to 60 columns and 1,000 business records.');
  const [header,...data]=rows;
  const headers=header.map((name,index)=>clean(name,100)||`Column ${index+1}`);
  const alias={name:['name','business name','company','company name','business'],category:['category','industry'],country:['country','country code'],location:['location','city','town'],address:['address','street address'],website:['website','url','domain'],email:['email','business email'],phone:['phone','telephone','business phone'],social:['social','social profile'],contactForm:['contactform','contact form']};
  const mapping=Object.fromEntries(importFields.map(key=>[key,headers.findIndex(label=>alias[key].includes(label.toLowerCase()))]));
  return {headers,data,preview:data.slice(0,5),mapping};
}
export function csvListings(csv, mapping) {
  const parsed=readCsv(csv);
  if(!Number.isSafeInteger(mapping.name)||mapping.name<0||mapping.name>=parsed.headers.length) throw new HttpError(400,'Map a spreadsheet column to Business name.');
  const rows=[], invalid=[];
  for (const [index,row] of parsed.data.entries()) {
    const input=Object.fromEntries(importFields.map(key=>[key,row[mapping[key]]||'']));
    input.country=country(input.country);
    if (!input.name || !input.name.trim()) {invalid.push(index+2);continue;}
    rows.push(listing(input,'CSV import','',''));
  }
  return {rows,invalid};
}
