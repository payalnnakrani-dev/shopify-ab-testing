import { PrismaClient, Prisma } from "@prisma/client";

declare global {
  // eslint-disable-next-line no-var
  var __prisma__: PrismaClient | undefined;
}

/**
 * Neon's serverless Postgres auto-suspends the compute after ~5 min of inactivity.
 * The first query after that races the ~2–4 s cold start and surfaces as P1001
 * ("Can't reach database server"). Retry transparently a few times so dev
 * sessions don't 500 on the first page view after an idle period.
 */
function withNeonWakeRetry(client: PrismaClient): PrismaClient {
  return client.$extends({
    query: {
      $allOperations: async ({ args, query }) => {
        const maxAttempts = 3;
        let lastErr: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            return await query(args);
          } catch (err) {
            lastErr = err;
            const isConnErr =
              err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P1001";
            const isInitErr = err instanceof Prisma.PrismaClientInitializationError;
            if (attempt < maxAttempts && (isConnErr || isInitErr)) {
              // Exponential-ish backoff tuned for Neon cold-starts (1s, 2s)
              const delayMs = attempt * 1000;
              console.warn(
                `[prisma] cold-start retry ${attempt}/${maxAttempts - 1} after ${delayMs}ms (${
                  (err as Error).message.split("\n")[0]
                })`,
              );
              await new Promise((r) => setTimeout(r, delayMs));
              continue;
            }
            throw err;
          }
        }
        throw lastErr;
      },
    },
  }) as unknown as PrismaClient;
}

const prisma = global.__prisma__ ?? withNeonWakeRetry(new PrismaClient());

if (process.env.NODE_ENV !== "production") {
  global.__prisma__ = prisma;
}

export default prisma;
