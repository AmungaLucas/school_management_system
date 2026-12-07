import { PrismaClient } from "@prisma/client";

/**
 * Singleton PrismaClient (route-handlers.md §5 item 7: build the adapter
 * once, never per request). Connection happens lazily on the first query,
 * so importing this module is safe in build/test environments without a
 * database.
 */
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
