import asyncio
import json
import os
import sys
from pathlib import Path
from datetime import timedelta
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def run():
    if not Path(os.environ["C4D_LEGACY_SERVER"]).is_absolute():
        raise ValueError("Use the absolute path of the installed legacy server.")
    script_path = Path(sys.argv[1])
    env = dict(PYTHONUTF8="1", PYTHONIOENCODING="utf-8", C4D_HOST="127.0.0.1", C4D_PORT="5555")
    params = StdioServerParameters(command=sys.executable,
        args=[os.environ["C4D_LEGACY_SERVER"]], env=env)
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write, read_timeout_seconds=timedelta(seconds=170)) as session:
            await session.initialize()
            result = await session.call_tool("execute_python_script", {"script": script_path.read_text(encoding="utf-8")})
            data = result.model_dump(mode="json")
            script_path.with_suffix(".result.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            for item in result.content:
                if getattr(item, "type", None) == "text":
                    print(item.text[:24000])


asyncio.run(asyncio.wait_for(run(), timeout=180))
