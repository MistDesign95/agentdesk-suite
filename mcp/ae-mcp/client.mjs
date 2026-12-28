import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
const client = new Client({name:'local-ae-client',version:'1.0.0'});
const env = {};
if (process.env.AE_MCP_EXE) env.AE_MCP_EXE=process.env.AE_MCP_EXE;
const server = fileURLToPath(new URL('./node_modules/@kumoproductions/mcp-aftereffects/dist/index.js',import.meta.url));
const transport = new StdioClientTransport({command:process.execPath,args:[server],env,stderr:'inherit'});
try {
  await client.connect(transport);
  const mode = process.argv[2] || 'schemas';
  let result;
  if (mode === 'schemas') result=await client.listTools();
  else if(mode === 'call') result=await client.callTool(JSON.parse(fs.readFileSync(process.argv[3],'utf8')));
  else if(mode === 'many') {const requests=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));result=[];for(const request of requests){const reply=await client.callTool(request,undefined,{timeout:240000});result.push(reply.structuredContent||reply);console.log(JSON.stringify(reply.structuredContent||reply));}}
  else if(mode==='info') result=await client.callTool({name:'ae_project_info',arguments:{}});
  else throw Error('Use schemas, info, call or many.');
  if(process.argv[4]) fs.writeFileSync(process.argv[4],JSON.stringify(result,null,2),'utf8');
  console.log(JSON.stringify(result.structuredContent || result,null,2));
} finally {await client.close();}
