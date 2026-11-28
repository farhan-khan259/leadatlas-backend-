import { configuration,connect } from './db.js';
import { makeApp } from './app.js';
const config=configuration();
const {data,client}=await connect(config);
const app=await makeApp(data,config);
const server=app.listen(config.port,config.host,()=>console.log(`LeadAtlas API listening on ${config.host}:${config.port}`));
function stop() {server.close(async()=>{await client.close();});}
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
