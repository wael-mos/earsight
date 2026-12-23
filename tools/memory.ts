import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** Graphics memory in use by the whole PC. */
export async function vramMiB(): Promise<number> {
  const { stdout } = await promisify(execFile)('nvidia-smi', [
    '--query-gpu=memory.used',
    '--format=csv,noheader,nounits',
  ]);
  return Number(stdout.trim());
}

/** Private memory of every process of the browser that uses this profile. */
export async function browserMiB(profile: string): Promise<number> {
  const script = `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*$env:PROFILE_DIR*" -and $_.Name -ne 'powershell.exe' } | Measure-Object PrivatePageCount -Sum).Sum / 1MB`;
  const { stdout } = await promisify(execFile)('powershell', ['-NoProfile', '-Command', `[int](${script})`], {
    env: { ...process.env, PROFILE_DIR: profile },
  });
  return Number(stdout.trim());
}
