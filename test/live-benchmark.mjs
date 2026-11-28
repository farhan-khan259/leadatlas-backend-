import { discoveryService } from '../src/providers.js';
const discovery = discoveryService({overpass:process.env.OVERPASS_URL,photon:process.env.PHOTON_URL});
const cases = [
 ['GB','Manchester',['food']], ['GB','Birmingham',['food']], ['US','New York City',['food','trades','auto']],
 ['CA','Toronto',['food','beauty','auto']], ['FR','Lyon',['trades','beauty']], ['FR','Paris',['food','property']], ['CH','Zürich',['food','beauty']], ['DE','Berlin',['beauty','food']], ['IE','Dublin',['trades','food']], ['GB','M1 1AE',['food'],5]
];
for (const [country,term,industries,radius=0] of cases) {
  const result = await discovery.search({locations:[{country,term,radius}],industries,mode:'free',limit:60},{geoKey:process.env.GEOAPIFY_KEY});
  console.log(JSON.stringify({location:term,industries,count:result.leads.length, reports:result.reports,
    examples:industries.flatMap(id=>result.leads.filter(r=>r.industry===id).slice(0,2).map(r=>({name:r.name,location:r.location,address:r.address,sources:r.sources.map(s=>s.url)})))}));
}
