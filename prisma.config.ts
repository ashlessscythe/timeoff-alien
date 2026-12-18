import 'dotenv/config'
import { defineConfig } from 'prisma/config'

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'node prisma/seed.mjs'
  },
  datasource: {
    // Read directly (not env()) so `prisma generate` works without a DB URL,
    // e.g. in CI install steps and Docker builds. migrate/seed still need it.
    url: process.env.DATABASE_URL ?? ''
  }
})
