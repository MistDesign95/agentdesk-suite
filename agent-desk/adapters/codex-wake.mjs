// 兼容旧版方式 E 的入口。传递固定参数，不执行自定义 shell 命令。
import path from 'node:path';
import { wakeCodexSeat, DispatchError, commandError } from './codex-seat.mjs';

const [seat, task, session, flag, binaryPath, ...rest] = process.argv.slice(2);
try {
  if (rest.length || (flag !== undefined && (flag !== '--codex-bin' || !path.isAbsolute(binaryPath || '')))) {
    throw new DispatchError('可选参数为 --codex-bin <CLI 绝对路径>', 2);
  }
  const receipt = await wakeCodexSeat(seat, task, session, { codexBin: binaryPath });
  console.log(receipt.message);
} catch (error) {
  console.error(error instanceof DispatchError ? error.message : commandError(error));
  process.exitCode = error.exitCode || 1;
}
