import { execSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  E2E_ADMIN_DB_URL,
  E2E_DB_NAME,
} from './config.mjs';

const requireFromApi = createRequire(path.resolve(process.cwd(), 'apps/api/package.json'));
const { Pool } = requireFromApi('pg');

function checkTcp(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
    socket.connect(port, host);
  });
}

async function ensureInfraUp() {
  const pgUp = await checkTcp('127.0.0.1', 5433);
  const redisUp = await checkTcp('127.0.0.1', 6380);
  if (pgUp && redisUp) return;

  console.log('🐳 Starting Docker Postgres & Redis for E2E...');
  execSync('docker compose -f infra/docker/docker-compose.dev.yml up -d postgres redis', {
    cwd: process.cwd(),
    stdio: 'inherit',
  });

  for (let i = 0; i < 30; i += 1) {
    if ((await checkTcp('127.0.0.1', 5433)) && (await checkTcp('127.0.0.1', 6380))) {
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('Postgres (5433) or Redis (6380) did not become reachable in time.');
}

async function ensureE2eDatabase() {
  const adminRootUrl = E2E_ADMIN_DB_URL.replace(new RegExp(`/${E2E_DB_NAME}$`), '/postgres');
  const pool = new Pool({ connectionString: adminRootUrl });
  try {
    const dbExists = await pool.query(
      `SELECT 1 FROM pg_database WHERE datname = $1`,
      [E2E_DB_NAME],
    );
    if (dbExists.rowCount === 0) {
      console.log(`🗄️ Creating isolated E2E database "${E2E_DB_NAME}"...`);
      await pool.query(`CREATE DATABASE "${E2E_DB_NAME}"`);
    }

    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dineflow_app') THEN
          CREATE ROLE dineflow_app LOGIN PASSWORD 'change_me_in_env' NOSUPERUSER NOBYPASSRLS;
        ELSE
          ALTER ROLE dineflow_app WITH LOGIN PASSWORD 'change_me_in_env' NOSUPERUSER NOBYPASSRLS;
        END IF;
      END $$;
    `);
    await pool.query(`GRANT CONNECT ON DATABASE "${E2E_DB_NAME}" TO dineflow_app`);
  } finally {
    await pool.end();
  }
}

export async function bootstrapE2e() {
  await ensureInfraUp();
  await ensureE2eDatabase();

  console.log('📦 Building @dineflow/contracts and @dineflow/api...');
  execSync('pnpm --filter @dineflow/contracts build', {
    cwd: process.cwd(),
    stdio: 'inherit',
  });
  execSync('pnpm --filter @dineflow/api build', {
    cwd: process.cwd(),
    stdio: 'inherit',
  });

  console.log(`🔄 Running @dineflow/api migrations against ${E2E_DB_NAME}...`);
  execSync('pnpm --filter @dineflow/api db:migrate', {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: E2E_ADMIN_DB_URL,
      DIRECT_DATABASE_URL: E2E_ADMIN_DB_URL,
    },
    stdio: 'inherit',
  });

  console.log(`🌱 Seeding ${E2E_DB_NAME} with non-'1234' E2E staff & catalog...`);
  execSync('pnpm --filter @dineflow/api exec tsx ../../e2e/seed-e2e.ts', {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: E2E_ADMIN_DB_URL,
      DIRECT_DATABASE_URL: E2E_ADMIN_DB_URL,
    },
    stdio: 'inherit',
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  bootstrapE2e().catch((err) => {
    console.error('❌ bootstrap-e2e failed:', err);
    process.exit(1);
  });
}
