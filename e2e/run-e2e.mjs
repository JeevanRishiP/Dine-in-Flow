import { spawn } from 'node:child_process';
import { bootstrapE2e } from './bootstrap-e2e.mjs';

async function main() {
  await bootstrapE2e();

  const args = process.argv.slice(2);
  console.log('🎭 Running live Playwright E2E suite...');

  const pwEnv = { ...process.env };
  delete pwEnv.HTTP_PROXY;
  delete pwEnv.HTTPS_PROXY;
  delete pwEnv.http_proxy;
  delete pwEnv.https_proxy;
  pwEnv.NO_PROXY = 'localhost,127.0.0.1,::1';
  pwEnv.no_proxy = 'localhost,127.0.0.1,::1';

  const child = spawn('pnpm', ['exec', 'playwright', 'test', ...args], {
    cwd: process.cwd(),
    env: pwEnv,
    stdio: 'inherit',
  });

  const code = await new Promise((resolve) => {
    child.on('exit', (exitCode, signal) => {
      if (signal) {
        resolve(1);
      } else {
        resolve(exitCode ?? 1);
      }
    });
  });

  process.exit(code);
}

main().catch((err) => {
  console.error('❌ run-e2e failed:', err);
  process.exit(1);
});
