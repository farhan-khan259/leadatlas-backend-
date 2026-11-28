import { createHash } from 'node:crypto';

export const contactFields = ['address','phone','email','website','contactForm','social'];
export const filtersDefault = { website: '', contact: '', saved: '', search: '' };
export const clean = (value, limit = 500) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
export const normalize = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export const nameKey = value => normalize(value).replace(/\s+(ltd|llc|limited|inc|sarl|sas|plc|gmbh|corp)$/,'');
export const sha = value => createHash('sha256').update(value).digest('hex');
export const publicUrl = value => {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(/^[\w+.-]+:/i.test(value) && !/^[^/]+:\d/.test(value) ? value : `https://${value}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname.includes('.')) return '';
    url.hash = '';
    return url.href.slice(0, 1600);
  } catch { return ''; }
};
const validEmail = value => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(value);
export function fieldValue(field, value) {
  const text = clean(value, ['website','contactForm','social'].includes(field) ? 1600 : 500);
  if (['website','contactForm','social'].includes(field)) return publicUrl(text);
  if (field === 'email') return validEmail(text) ? text.toLowerCase() : '';
  return text;
}
const coord = (v, max) => v !== '' && v != null && Number.isFinite(+v) && Math.abs(+v) <= max ? +v : null;
export function listing(input, source, id, url) {
  const values = Object.fromEntries(contactFields.map(key => [key, fieldValue(key, input[key])]));
  if (values.website && /(^|\.)(facebook\.com|instagram\.com|linkedin\.com|tiktok\.com|wa\.me|linktr\.ee)$/.test(new URL(values.website).hostname)) {
    values.social ||= values.website;
    values.website = '';
  }
  const evidence = { source, url: publicUrl(url), observedAt: new Date().toISOString() };
  return {
    name: clean(input.name, 220), category: clean(input.category, 100), industry: clean(input.industry, 40),
    location: clean(input.location, 240), country: clean(input.country, 2).toUpperCase(),
    lat: coord(input.lat, 90), lon: coord(input.lon, 180), ...values,
    sources: [{ ...evidence, id: clean(String(id ?? ''), 160) }],
    evidence: Object.fromEntries(contactFields.map(key => [key, values[key] ? [{ value: values[key], ...evidence }] : []]))
  };
}
const compared = (field, value) => {
  if (field === 'phone') return value.replace(/\D/g,'').replace(/^00/,'');
  if (['website','contactForm','social'].includes(field)) {
    const url = new URL(value);
    return url.hostname.replace(/^www\./,'') + url.pathname.replace(/\/$/,'') + url.search;
  }
  return normalize(value);
};
export function reconcile(lead, addition, updateFields = false) {
  const result = { ...lead, evidence: { ...lead.evidence }, sources: [...lead.sources] };
  for (const source of addition.sources || []) {
    if (!result.sources.some(old => old.source === source.source && old.id === source.id && old.url === source.url)) result.sources.push(source);
  }
  for (const field of contactFields) {
    const entries = [...(result.evidence[field] || [])];
    for (const item of addition.evidence?.[field] || []) {
      if (!entries.some(old => compared(field, old.value) === compared(field, item.value) && old.source === item.source && old.url === item.url)) entries.push(item);
    }
    result.evidence[field] = entries.slice(0, 24);
    if (addition[field] && (!result[field] || updateFields)) result[field] = addition[field];
  }
  if (result.lat == null && addition.lat != null) { result.lat = addition.lat; result.lon = addition.lon; }
  for (const key of ['location','category','industry','country']) if (!result[key] || (updateFields && addition[key])) result[key] = addition[key];
  result.sources = result.sources.slice(0, 18);
  return result;
}
export const distance = (a, b) => {
  if ([a.lat,a.lon,b.lat,b.lon].some(v => v == null)) return Infinity;
  const rad = x => x * Math.PI / 180;
  const h = Math.sin(rad(b.lat-a.lat)/2)**2 + Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(rad(b.lon-a.lon)/2)**2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1,h)));
};
export function sameBusiness(a,b) {
  const canonicalSource=source=>source.startsWith('OpenStreetMap')?'OpenStreetMap':source;
  if (a.sources.some(s => s.id && b.sources.some(t => canonicalSource(s.source)===canonicalSource(t.source) && s.id===t.id))) return true;
  if (a.country && b.country && a.country !== b.country) return false;
  const sameName = nameKey(a.name) === nameKey(b.name);
  const addrA = normalize(a.address), addrB = normalize(b.address);
  const sameAddress = addrA && addrB && (addrA === addrB || ((addrA.startsWith(addrB+' ') || addrB.startsWith(addrA+' ')) && /\d/.test(addrA) && /\d/.test(addrB)));
  const samePhone = a.phone && b.phone && compared('phone',a.phone).slice(-10) === compared('phone',b.phone).slice(-10) && compared('phone',a.phone).length >= 7;
  return Boolean((sameName && (sameAddress || distance(a,b) < .14 || (samePhone && (!addrA || !addrB)))) || (samePhone && sameAddress));
}
export const identity = lead => sha(JSON.stringify([lead.country, nameKey(lead.name), normalize(lead.address || lead.location), lead.address || lead.lat == null ? '' : [lead.lat.toFixed(4), lead.lon?.toFixed(4)]]) + (lead.address || lead.location || lead.lat != null ? '' : (lead.sources[0]?.id || '')));
export function mergeListings(lists) {
  const results = [];
  // Interleave providers and searches before applying the total result cap.
  for (let index = 0; lists.some(list => index < list.length); index++) {
    for (const list of lists) {
      const candidate = list[index];
      if (!candidate?.name) continue;
      const found = results.findIndex(record => sameBusiness(record,candidate));
      if (found < 0) results.push(candidate);
      else results[found] = reconcile(results[found],candidate);
    }
  }
  return results.map(lead => ({ ...lead, fingerprint: identity(lead) }));
}
