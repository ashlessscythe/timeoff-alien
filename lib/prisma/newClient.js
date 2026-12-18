'use strict'

// Prisma 7 requires a driver adapter. Single place that builds PrismaClient
// instances so every caller (app, seed, tests, scripts) is configured the same.
const { PrismaPg } = require('@prisma/adapter-pg')
const { PrismaClient } = require('./generated/client.ts')

function newPrismaClient(options = {}) {
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL })
  return new PrismaClient({ adapter, ...options })
}

module.exports = { newPrismaClient, PrismaClient }
