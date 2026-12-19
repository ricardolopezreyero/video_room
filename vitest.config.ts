import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrationsPath = path.join(__dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          // Sin llave real de Resend en pruebas: ningún correo de prueba debe salir
          // al mundo (y sendEmail además ignora dominios reservados como .local).
          bindings: { TEST_MIGRATIONS: migrations, RESEND_API_KEY: "sin-envios-en-pruebas", STRIPE_SECRET_KEY: "sk_test_pruebas", STRIPE_WEBHOOK_SECRET: "whsec_pruebas" },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
