import { config as loadEnv } from "dotenv";
import { resolve } from "node:path";
import { defineConfig, env } from "prisma/config";

// Always load the repository-root `.env`, regardless of the directory the
// Prisma CLI is invoked from (root scripts or `backend` workspace scripts).
loadEnv({ path: resolve(__dirname, ".env") });

export default defineConfig({
  schema: "backend/prisma/schema.prisma",
  migrations: {
    path: "backend/prisma/migrations",
    seed: "tsx backend/prisma/seed.ts"
  },
  datasource: {
    url: env("DATABASE_URL")
  }
});
