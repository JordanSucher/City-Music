// Load .env if DATABASE_URL isn't already set (Docker containers usually have it set)
if (!process.env.DATABASE_URL) {
    require('dotenv').config();
}

if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required but not set');
}

const { PrismaClient } = require('@prisma/client');

// Postgres on this server, reached as host "postgres" on the gistified-server_default network.
const prisma = new PrismaClient();

module.exports = prisma;
