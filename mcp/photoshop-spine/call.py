"""Small SDK client for local stdio tools."""
import os
import sys, json, asyncio, argparse
from pathlib import Path
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

async def request(name,arguments):
    env={k:os.environ[k] for k in ("SPINE_CLI","SPINE_VERSION","SPINE_ENABLE_CLI") if k in os.environ}
    srv=StdioServerParameters(command=sys.executable,env=env,args=['-I','-B','-u',str(Path(__file__).resolve().with_name("server.py"))])
    async with stdio_client(srv) as pipes:
        async with ClientSession(*pipes) as session:
            init=await session.initialize()
            if name=='list':
                entries=await session.list_tools()
                return {"protocol":init.protocolVersion,"server":init.serverInfo.name,"tools":[entry.name for entry in entries.tools]}
            result=await session.call_tool(name,arguments=arguments)
            if result.isError:
                return {"error":" ".join(getattr(item,'text','') for item in result.content)}
            return result.structuredContent or json.loads(result.content[0].text)

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("tool",nargs="?",default="list")
    group=parser.add_mutually_exclusive_group()
    group.add_argument("--file",type=Path,help="JSON argument object")
    group.add_argument("--json",help="JSON argument object")
    opts=parser.parse_args()
    arguments=json.loads(opts.file.read_text(encoding='utf-8-sig') if opts.file else opts.json or "{}")
    result=asyncio.run(request(opts.tool,arguments))
    sys.stdout.reconfigure(encoding='utf-8')
    print(json.dumps(result,ensure_ascii=False,indent=2))
    return 1 if 'error' in result else 0
if __name__=="__main__":
    sys.exit(main())
