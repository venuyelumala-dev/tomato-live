// Temporary deployment entry point for moving the private Render database.
// Neither database URL, query text, nor row contents belong in deployment logs.
import postgres from "postgres";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

const tables = ["Actor", "Order", "Payment", "DispatchJob", "Offer"];
const mode = process.env.STORE_TRANSFER;
const target = process.env.STORE_DESTINATION;
const source = process.env.DATABASE_URL;
const dryRun = new Error("Rehearsal finished");
let step = "configuration";

function connect(url) {
  const { hostname } = new URL(url);
  return postgres(url, {
    max: 1,
    connect_timeout: 15,
    ...(hostname.endsWith(".neon.tech") && {
      ssl: { rejectUnauthorized: true },
    }),
    connection: { timezone: "UTC", datestyle: "ISO, MDY" },
    onnotice: () => {},
  });
}
async function page(sql, name, after) {
  const pk =
    name === "DispatchJob" ? "order_id" : name === "Offer" ? "offer_id" : "id";
  return sql`SELECT ${sql(pk)} AS id, row_to_json(t)::text AS body FROM ${sql(name)} t
    WHERE ${sql(pk)} COLLATE "C" > ${after}
    ORDER BY ${sql(pk)} COLLATE "C" LIMIT 500`;
}
async function copy() {
  assert.ok(["check", "apply"].includes(mode));
  assert.ok(source && target && source !== target);
  const dest = new URL(target);
  assert.ok(
    dest.hostname.endsWith(".neon.tech") ||
      ["localhost", "127.0.0.1"].includes(dest.hostname),
  );
  step = "initializing empty destination";
  execFileSync("./node_modules/.bin/prisma", ["migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: target },
    stdio: "ignore",
    timeout: 90000,
  });
  const from = connect(source),
    to = connect(target);
  try {
    await from.begin(
      "isolation level repeatable read read only",
      async (src) => {
        const versions = async (sql) =>
          sql`SELECT migration_name,checksum FROM "_prisma_migrations"
        WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`.values();
        step = "schema check";
        assert.equal(
          JSON.stringify(await versions(src)),
          JSON.stringify(await versions(to)),
        );
        await to.begin(async (dst) => {
          // Never overwrite an existing destination. All five tables commit together.
          await dst`LOCK TABLE "Actor","Order","Payment","DispatchJob","Offer" IN ACCESS EXCLUSIVE MODE NOWAIT`;
          for (const name of tables) {
            step = "empty check for " + name;
            const rows = await dst`SELECT 1 FROM ${dst(name)} LIMIT 1`;
            assert.equal(rows.length, 0);
          }
          for (const name of tables) {
            step = "transfer " + name;
            let cursor = "",
              copied = 0;
            for (;;) {
              const rows = await page(src, name, cursor);
              if (!rows.length) break;
              // Preserve Postgres timestamp precision and numeric values in transit.
              const payload = "[" + rows.map((row) => row.body).join(",") + "]";
              await dst`INSERT INTO ${dst(name)}
                SELECT * FROM json_populate_recordset(NULL::${dst(name)}, ${payload}::text::json)`;
              const saved = await page(dst, name, cursor);
              assert.equal(saved.length, rows.length);
              for (let j = 0; j < rows.length; j++)
                assert.equal(saved[j].body, rows[j].body);
              copied += rows.length;
              cursor = rows.at(-1).id;
            }
            step = "verifying " + name;
            const counts = async (sql) =>
              (await sql`SELECT count(*)::int AS n FROM ${sql(name)}`)[0].n;
            assert.equal(await counts(src), copied);
            assert.equal(await counts(dst), copied);
            console.log("Store transfer verified", name, copied);
          }
          if (mode === "check") throw dryRun;
        });
      },
    );
  } catch (e) {
    if (e !== dryRun) throw e;
  } finally {
    await Promise.all([from.end({ timeout: 5 }), to.end({ timeout: 5 })]);
  }
  console.log("Store transfer complete", mode);
}

if (mode === "drain") {
  // Take no new writes while the old instance finishes serving requests.
  createServer((req, res) => {
    const health = req.url === "/health";
    res.writeHead(health ? 200 : 503, {
      "Content-Type": "application/json",
      "Retry-After": "90",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify(
        health
          ? { ok: false, maintenance: true }
          : {
              error: {
                code: "SERVICE_UNAVAILABLE",
                message: "Database maintenance",
              },
            },
      ),
    );
  }).listen(Number(process.env.PORT || 3000), "0.0.0.0");
} else {
  try {
    await copy();
  } catch (error) {
    const code = /^[A-Z0-9_]{4,32}$/.test(error?.code) ? error.code : "FAILED";
    console.error("Store transfer failed", step, code);
    process.exitCode = 1;
  }
}
