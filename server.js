"use strict";

const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { Pool } = require("pg");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));

app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const DATABASE_URL = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
const AGENT_KEY = process.env.AGENT_API_KEY;
const BOT_KEY = process.env.BOT_API_KEY;

if (!DATABASE_URL) {
  throw new Error("Set DATABASE_URL or NEON_DATABASE_URL.");
}

if (!AGENT_KEY || !BOT_KEY) {
  throw new Error("Set AGENT_API_KEY and BOT_API_KEY.");
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

function keyMatches(provided, expected) {
  const actual = Buffer.from(provided || "");
  const wanted = Buffer.from(expected);

  return actual.length === wanted.length &&
    crypto.timingSafeEqual(actual, wanted);
}

function auth(allowedKeys) {
  return (req, res, next) => {
    const match = (req.get("Authorization") || "").match(/^Bearer (.+)$/);

    if (!match || !allowedKeys.some(key => keyMatches(match[1], key))) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    next();
  };
}

const agentAuth = auth([AGENT_KEY]);
const botOrAgentAuth = auth([BOT_KEY, AGENT_KEY]);

function text(value, field, required = true, max = 300) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`${field} is required`);
    return "";
  }

  if (typeof value !== "string") {
    throw new Error(`${field} must be a string`);
  }

  const result = value.trim();

  if (required && !result) throw new Error(`${field} is required`);
  if (result.length > max) throw new Error(`${field} is too long`);

  return result;
}

function normalizePhone(value) {
  const raw = text(value, "phone", true, 40);

  if (!/^[+\d\s().-]+$/.test(raw)) {
    throw new Error("phone contains invalid characters");
  }

  const digits = raw.replace(/\D/g, "");

  if (digits.length < 7 || digits.length > 15) {
    throw new Error("phone must contain 7–15 digits");
  }

  return digits;
}

function customerNumber(value) {
  return text(value, "customerNumber", true, 60).toUpperCase();
}

function customerRow(row) {
  if (!row) return null;

  return {
    id: row.id,
    customerNumber: row.customer_number,
    name: row.name,
    phone: row.phone,
    language: row.language,
    createdAt: row.created_at
  };
}

async function getCustomerByNumber(number) {
  const result = await pool.query(
    "SELECT * FROM customers WHERE customer_number = $1",
    [number]
  );

  return result.rows[0] || null;
}

async function findCustomer(query) {
  if (query.customerNumber) {
    return getCustomerByNumber(customerNumber(query.customerNumber));
  }

  if (query.phone) {
    const result = await pool.query(
      "SELECT * FROM customers WHERE phone = $1",
      [normalizePhone(query.phone)]
    );

    return result.rows[0] || null;
  }

  throw new Error("Provide customerNumber or phone");
}

async function getProfile(customer) {
  const [reservations, permits, passes, summaries] = await Promise.all([
    pool.query(`
      SELECT id, category, date, location, region, reference, status
      FROM reservations
      WHERE customer_id = $1
      ORDER BY date DESC, id DESC
    `, [customer.id]),

    pool.query(`
      SELECT id, permit_type AS "permitType", season, region,
             valid_from AS "validFrom", valid_to AS "validTo", status
      FROM permits
      WHERE customer_id = $1
      ORDER BY id DESC
    `, [customer.id]),

    pool.query(`
      SELECT id, pass_type AS "passType",
             valid_from AS "validFrom", valid_to AS "validTo", status
      FROM passes
      WHERE customer_id = $1
      ORDER BY id DESC
    `, [customer.id]),

    pool.query(`
      SELECT conversation_id AS "conversationId", intent, subject,
             summary, outcome, language,
             created_at AS "createdAt", updated_at AS "updatedAt"
      FROM conversation_summaries
      WHERE customer_id = $1
      ORDER BY id DESC
      LIMIT 50
    `, [customer.id])
  ]);

  return {
    customer: customerRow(customer),
    reservations: reservations.rows,
    permits: permits.rows,
    passes: passes.rows,
    conversationSummaries: summaries.rows
  };
}

async function sendProfile(res, customer) {
  if (!customer) {
    return res.status(404).json({ error: "Customer not found" });
  }

  return res.json(await getProfile(customer));
}

async function seedCustomerData() {
  const countResult = await pool.query(
    "SELECT COUNT(*)::int AS count FROM customers"
  );

  if (countResult.rows[0].count > 0) return;

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const recheck = await client.query(
      "SELECT COUNT(*)::int AS count FROM customers"
    );

    if (recheck.rows[0].count > 0) {
      await client.query("COMMIT");
      return;
    }

    async function addCustomer(number, name, phone, language) {
      const result = await client.query(`
        INSERT INTO customers (customer_number, name, phone, language)
        VALUES ($1, $2, $3, $4)
        RETURNING id
      `, [number, name, phone, language]);

      return result.rows[0].id;
    }

    async function addReservation(
      eventId, customerId, category, date, location, region, reference, status
    ) {
      await client.query(`
        INSERT INTO reservations
          (event_id, customer_id, category, date, location, region, reference, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [
        eventId, customerId, category, date,
        location, region, reference, status
      ]);
    }

    async function addPermit(
      eventId, customerId, type, season, region, validFrom, validTo, status
    ) {
      await client.query(`
        INSERT INTO permits
          (event_id, customer_id, permit_type, season, region,
           valid_from, valid_to, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [
        eventId, customerId, type, season, region,
        validFrom, validTo, status
      ]);
    }

    async function addPass(
      eventId, customerId, type, validFrom, validTo, status
    ) {
      await client.query(`
        INSERT INTO passes
          (event_id, customer_id, pass_type, valid_from, valid_to, status)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [eventId, customerId, type, validFrom, validTo, status]);
    }

    const englishCustomer = await addCustomer(
      "CLIENT-001",
      "Taylor Morgan",
      "15142933641",
      "en"
    );

    const huntingCustomer = await addCustomer(
      "CLIENT-002",
      "Marc Gagnon",
      "15145550102",
      "fr-CA"
    );

    const annualPassCustomer = await addCustomer(
      "CLIENT-003",
      "Sophie Nguyen",
      "15145550103",
      "fr-CA"
    );

    const mixedCustomer = await addCustomer(
      "CLIENT-004",
      "Olivier Pelletier",
      "15145550104",
      "fr-CA"
    );

    for (const year of ["2022", "2023", "2024", "2025"]) {
      await addReservation(
        `seed-camping-taylor-${year}`,
        englishCustomer,
        "Camping",
        `${year}-07-18`,
        "Camping du Lac-Monroe",
        "Parc national du Mont-Tremblant",
        `REF-CAMP-42-${year}`,
        "Complétée"
      );
    }

    for (const year of ["2023", "2024", "2025"]) {
      await addReservation(
        `seed-hunting-marc-${year}`,
        huntingCustomer,
        "Chasse",
        `${year}-10-05`,
        "Séjour de chasse — secteur de la réserve",
        "Réserve faunique de Matane",
        `REF-HUNT-MATANE-${year}`,
        "Complétée"
      );
    }

    await addPermit(
      "seed-permit-marc-2025",
      huntingCustomer,
      "Permis de chasse",
      "2025",
      "Réserve faunique de Matane",
      "2025-09-01",
      "2025-11-30",
      "Expiré"
    );

    await addPass(
      "seed-pass-sophie-2025",
      annualPassCustomer,
      "Passe annuelle — accès aux parcs",
      "2025-01-01",
      "2025-12-31",
      "Expiré"
    );

    await addPass(
      "seed-pass-sophie-2026",
      annualPassCustomer,
      "Passe annuelle — accès aux parcs",
      "2026-01-01",
      "2026-12-31",
      "Valide"
    );

    await addReservation(
      "seed-camping-sophie-2024",
      annualPassCustomer,
      "Camping",
      "2024-08-10",
      "Camping Les Alluvions",
      "Parc national de la Jacques-Cartier",
      "REF-CAMP-JC-2024",
      "Complétée"
    );

    await addReservation(
      "seed-camping-sophie-2025",
      annualPassCustomer,
      "Camping",
      "2025-08-12",
      "Camping Les Alluvions",
      "Parc national de la Jacques-Cartier",
      "REF-CAMP-JC-2025",
      "Complétée"
    );

    await addPass(
      "seed-pass-olivier-2026",
      mixedCustomer,
      "Passe annuelle — accès aux parcs",
      "2026-01-01",
      "2026-12-31",
      "Valide"
    );

    await addReservation(
      "seed-camping-olivier-2023",
      mixedCustomer,
      "Camping",
      "2023-07-22",
      "Camping du Lac-Stukely",
      "Parc national du Mont-Orford",
      "REF-CAMP-ORFORD-2023",
      "Complétée"
    );

    await addReservation(
      "seed-hunting-olivier-2024",
      mixedCustomer,
      "Chasse",
      "2024-10-12",
      "Séjour de chasse — secteur de la réserve",
      "Réserve faunique de Portneuf",
      "REF-HUNT-PORTNEUF-2024",
      "Complétée"
    );

    await addPermit(
      "seed-permit-olivier-2024",
      mixedCustomer,
      "Permis de chasse",
      "2024",
      "Réserve faunique de Portneuf",
      "2024-09-01",
      "2024-11-30",
      "Expiré"
    );

    await client.query("COMMIT");
    console.log("Initial customer records created.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customers (
      id BIGSERIAL PRIMARY KEY,
      customer_number TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
      language TEXT NOT NULL DEFAULT 'fr-CA',
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id BIGSERIAL PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      customer_id BIGINT NOT NULL REFERENCES customers(id),
      category TEXT NOT NULL,
      date TEXT NOT NULL,
      location TEXT NOT NULL,
      region TEXT NOT NULL DEFAULT '',
      reference TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Complétée',
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS permits (
      id BIGSERIAL PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      customer_id BIGINT NOT NULL REFERENCES customers(id),
      permit_type TEXT NOT NULL,
      season TEXT NOT NULL DEFAULT '',
      region TEXT NOT NULL DEFAULT '',
      valid_from TEXT NOT NULL DEFAULT '',
      valid_to TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Valide',
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS passes (
      id BIGSERIAL PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      customer_id BIGINT NOT NULL REFERENCES customers(id),
      pass_type TEXT NOT NULL,
      valid_from TEXT NOT NULL DEFAULT '',
      valid_to TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Valide',
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS webhook_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS conversation_summaries (
      id BIGSERIAL PRIMARY KEY,
      conversation_id TEXT UNIQUE,
      customer_id BIGINT REFERENCES customers(id),
      phone TEXT NOT NULL,
      customer_number TEXT,
      intent TEXT NOT NULL,
      subject TEXT NOT NULL,
      summary TEXT NOT NULL,
      outcome TEXT NOT NULL,
      language TEXT NOT NULL DEFAULT 'fr-CA',
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await seedCustomerData();
}

app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    return res.json({ ok: true, database: "connected" });
  } catch (error) {
    return res.status(503).json({
      ok: false,
      database: "unavailable"
    });
  }
});

// Recherche publique par téléphone.
// Le paramètre date est facultatif et filtre les réservations.
// Exemple : /api/users/15142933641?date=2025-07-18
app.get("/api/users/:phone", async (req, res) => {
  try {
    const normalizedPhone = normalizePhone(req.params.phone);
    const result = await pool.query(
      "SELECT * FROM customers WHERE phone = $1",
      [normalizedPhone]
    );
    const customer = result.rows[0];

    if (!customer) {
      return res.status(404).json({ error: "Customer not found" });
    }

    const profile = await getProfile(customer);
    const date = req.query.date;

    if (date !== undefined) {
      if (
        typeof date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date)
      ) {
        return res.status(400).json({
          error: "date must use YYYY-MM-DD format"
        });
      }

      profile.reservations = profile.reservations.filter(
        reservation => reservation.date === date
      );
    }

    return res.json(profile);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

// Recherche publique par numéro de client ou téléphone.
app.get("/api/customers", async (req, res) => {
  try {
    const hasPhone = Boolean(req.query.phone);
    const hasNumber = Boolean(req.query.customerNumber);

    if (hasPhone === hasNumber) {
      return res.status(400).json({
        error: "Provide exactly one query parameter: customerNumber or phone"
      });
    }

    return await sendProfile(res, await findCustomer(req.query));
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

// Créer un client — clé d’agent requise.
app.post("/api/customers", agentAuth, async (req, res) => {
  try {
    const number = customerNumber(req.body.customerNumber);
    const name = text(req.body.name, "name", true, 120);
    const phone = normalizePhone(req.body.phone);
    const language = text(req.body.language || "fr-CA", "language", true, 20);

    const result = await pool.query(`
      INSERT INTO customers (customer_number, name, phone, language)
      VALUES ($1, $2, $3, $4)
      RETURNING *
    `, [number, name, phone, language]);

    return res.status(201).json({
      customer: customerRow(result.rows[0])
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        error: "Customer number or phone already exists"
      });
    }

    return res.status(400).json({ error: error.message });
  }
});

// Modifier un client — clé d’agent requise.
app.put("/api/customers/:id", agentAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: "Invalid ID" });
    }

    const result = await pool.query(`
      UPDATE customers
      SET customer_number = $1, name = $2, phone = $3, language = $4
      WHERE id = $5
      RETURNING *
    `, [
      customerNumber(req.body.customerNumber),
      text(req.body.name, "name", true, 120),
      normalizePhone(req.body.phone),
      text(req.body.language || "fr-CA", "language", true, 20),
      id
    ]);

    if (!result.rows[0]) {
      return res.status(404).json({ error: "Customer not found" });
    }

    return res.json({
      customer: customerRow(result.rows[0])
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        error: "Customer number or phone already exists"
      });
    }

    return res.status(400).json({ error: error.message });
  }
});

// Ajouter une réservation, un permis ou une passe par webhook.
app.post("/api/webhooks/sepaq", botOrAgentAuth, async (req, res) => {
  let client;

  try {
    const eventId = text(req.body.eventId, "eventId", true, 120);
    const eventType = text(req.body.eventType, "eventType", true, 30);
    const number = customerNumber(req.body.customerNumber);
    const data = req.body.data || {};
    const customer = await getCustomerByNumber(number);

    if (!customer) {
      return res.status(404).json({ error: "Customer not found" });
    }

    client = await pool.connect();
    await client.query("BEGIN");

    const insertedEvent = await client.query(`
      INSERT INTO webhook_events (event_id, event_type)
      VALUES ($1, $2)
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id
    `, [eventId, eventType]);

    if (!insertedEvent.rows.length) {
      await client.query("ROLLBACK");
      return res.json({ duplicate: true, eventId });
    }

    let recordId;

    if (eventType === "reservation") {
      const category = text(data.category, "data.category", true, 30);

      if (!["Camping", "Chasse"].includes(category)) {
        throw new Error("category must be Camping or Chasse");
      }

      const result = await client.query(`
        INSERT INTO reservations
          (event_id, customer_id, category, date, location,
           region, reference, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id
      `, [
        eventId,
        customer.id,
        category,
        text(data.date, "data.date", true, 10),
        text(data.location, "data.location", true, 200),
        text(data.region, "data.region", false, 200),
        text(data.reference, "data.reference", false, 100),
        text(data.status || "Confirmée", "data.status", true, 40)
      ]);

      recordId = result.rows[0].id;
    } else if (eventType === "permit") {
      const result = await client.query(`
        INSERT INTO permits
          (event_id, customer_id, permit_type, season, region,
           valid_from, valid_to, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id
      `, [
        eventId,
        customer.id,
        text(data.permitType, "data.permitType", true, 120),
        text(data.season, "data.season", false, 30),
        text(data.region, "data.region", false, 200),
        text(data.validFrom, "data.validFrom", false, 10),
        text(data.validTo, "data.validTo", false, 10),
        text(data.status || "Valide", "data.status", true, 40)
      ]);

      recordId = result.rows[0].id;
    } else if (eventType === "pass") {
      const result = await client.query(`
        INSERT INTO passes
          (event_id, customer_id, pass_type, valid_from, valid_to, status)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id
      `, [
        eventId,
        customer.id,
        text(data.passType, "data.passType", true, 120),
        text(data.validFrom, "data.validFrom", false, 10),
        text(data.validTo, "data.validTo", false, 10),
        text(data.status || "Valide", "data.status", true, 40)
      ]);

      recordId = result.rows[0].id;
    } else {
      throw new Error("eventType must be reservation, permit, or pass");
    }

    await client.query("COMMIT");

    return res.status(201).json({
      duplicate: false,
      eventId,
      eventType,
      recordId
    });
  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    if (error.code === "23505") {
      return res.status(409).json({
        error: "Duplicate event or record"
      });
    }

    return res.status(400).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

// Enregistrer ou actualiser un résumé de conversation.
app.post(
  "/api/webhooks/conversation-summary",
  botOrAgentAuth,
  async (req, res) => {
    try {
      const intent = text(req.body.intent, "intent", true, 40);
      const subject = text(req.body.subject, "subject", true, 200);
      const summary = text(req.body.summary, "summary", true, 4000);
      const outcome = text(req.body.outcome, "outcome", true, 40);
      const language = text(req.body.language || "fr-CA", "language", true, 20);
      const conversationId =
        text(req.body.conversationId, "conversationId", false, 160) || null;

      const validIntents = ["camping", "hunting", "permit", "pass", "other"];
      const validOutcomes = [
        "information_provided",
        "request_saved",
        "caller_needs_agent",
        "not_completed"
      ];

      if (!validIntents.includes(intent)) {
        throw new Error("Invalid intent");
      }

      if (!validOutcomes.includes(outcome)) {
        throw new Error("Invalid outcome");
      }

      const suppliedPhone = req.body.phone
        ? normalizePhone(req.body.phone)
        : null;

      const suppliedNumber = req.body.customerNumber
        ? customerNumber(req.body.customerNumber)
        : null;

      if (!suppliedPhone && !suppliedNumber) {
        throw new Error("Provide phone or customerNumber");
      }

      let customer = suppliedNumber
        ? await getCustomerByNumber(suppliedNumber)
        : null;

      if (suppliedPhone) {
        const found = await pool.query(
          "SELECT * FROM customers WHERE phone = $1",
          [suppliedPhone]
        );

        const phoneCustomer = found.rows[0] || null;

        if (customer && phoneCustomer && customer.id !== phoneCustomer.id) {
          throw new Error("Phone and customerNumber belong to different customers");
        }

        customer = customer || phoneCustomer;
      }

      const normalizedPhone = suppliedPhone || (customer && customer.phone);

      if (!normalizedPhone) {
        throw new Error("A phone number is required for an unknown customer");
      }

      const result = await pool.query(`
        INSERT INTO conversation_summaries
          (conversation_id, customer_id, phone, customer_number, intent,
           subject, summary, outcome, language)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (conversation_id) DO UPDATE SET
          customer_id = EXCLUDED.customer_id,
          phone = EXCLUDED.phone,
          customer_number = EXCLUDED.customer_number,
          intent = EXCLUDED.intent,
          subject = EXCLUDED.subject,
          summary = EXCLUDED.summary,
          outcome = EXCLUDED.outcome,
          language = EXCLUDED.language,
          updated_at = CURRENT_TIMESTAMP
        RETURNING id,
          conversation_id AS "conversationId",
          customer_id AS "customerId",
          phone,
          customer_number AS "customerNumber",
          intent,
          subject,
          summary,
          outcome,
          language,
          created_at AS "createdAt",
          updated_at AS "updatedAt"
      `, [
        conversationId,
        customer ? customer.id : null,
        normalizedPhone,
        suppliedNumber || (customer && customer.customer_number) || null,
        intent,
        subject,
        summary,
        outcome,
        language
      ]);

      return res.status(201).json({
        conversationSummary: result.rows[0]
      });
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  }
);

// Récupérer les résumés par téléphone ou numéro client.
app.get(
  "/api/conversation-summaries",
  botOrAgentAuth,
  async (req, res) => {
    try {
      const hasPhone = Boolean(req.query.phone);
      const hasNumber = Boolean(req.query.customerNumber);

      if (hasPhone === hasNumber) {
        return res.status(400).json({
          error: "Provide exactly one query parameter: customerNumber or phone"
        });
      }

      const result = hasNumber
        ? await pool.query(`
            SELECT conversation_id AS "conversationId", phone,
                   customer_number AS "customerNumber", intent, subject,
                   summary, outcome, language, created_at AS "createdAt"
            FROM conversation_summaries
            WHERE customer_number = $1
            ORDER BY id DESC
            LIMIT 50
          `, [customerNumber(req.query.customerNumber)])
        : await pool.query(`
            SELECT conversation_id AS "conversationId", phone,
                   customer_number AS "customerNumber", intent, subject,
                   summary, outcome, language, created_at AS "createdAt"
            FROM conversation_summaries
            WHERE phone = $1
            ORDER BY id DESC
            LIMIT 50
          `, [normalizePhone(req.query.phone)]);

      return res.json({
        conversationSummaries: result.rows
      });
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  }
);

app.use(express.static(path.join(__dirname, "public")));

app.use((error, req, res, next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON" });
  }

  if (error.type === "entity.too.large") {
    return res.status(413).json({
      error: "Request body is too large"
    });
  }

  console.error("Unexpected server error:", error.message);
  return res.status(500).json({
    error: "Internal server error"
  });
});

const port = process.env.PORT || 3000;

initializeDatabase()
  .then(() => {
    app.listen(port, () => {
      console.log(`Listening on port ${port}`);
    });
  })
  .catch(error => {
    console.error("Database initialization failed:", error.message);
    process.exit(1);
  });

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});
