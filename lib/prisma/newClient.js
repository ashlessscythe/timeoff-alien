'use strict'

// Prisma 7 requires a driver adapter. Single place that builds PrismaClient
// instances so every caller (app, seed, tests, scripts) is configured the same.
//
// Pool defaults (node-postgres has NO connect timeout by default, and Prisma 5
// used a 10s pool timeout, so we set these explicitly):
//   DB_POOL_MAX            max connections per process        (default 10)
//   DB_POOL_IDLE_MS        close idle connections after       (default 300000)
//   DB_POOL_CONNECT_MS     fail if no connection within       (default 10000)
// Total DB load = DB_POOL_MAX x number of app instances; keep it well under the
// server's max_connections (or use the provider's pooled/pgbouncer URL).
const { PrismaPg } = require('@prisma/adapter-pg')
const { PrismaClient } = require('./generated/client.ts')

function intEnv(name, fallback) {
  const n = parseInt(process.env[name], 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function newPrismaClient(options = {}) {
  const adapter = new PrismaPg({
    connectionString: process.env.DATABASE_URL,
    max: intEnv('DB_POOL_MAX', 10),
    idleTimeoutMillis: intEnv('DB_POOL_IDLE_MS', 300000),
    connectionTimeoutMillis: intEnv('DB_POOL_CONNECT_MS', 10000)
  })
  return new PrismaClient({ adapter, ...options })
}

module.exports = { newPrismaClient, PrismaClient }
