"use strict";

const express = require("express");
const Database = require("better-sqlite3");
const crypto = require("crypto");
const path = require("path");

const app = express();
const db = new Database(process.env.DB_PATH || "./demo.db");

const AGENT_KEY = process.env.AGENT_API_KEY;
const BOT_KEY = process.env.BOT_API_KEY;

if (!AGENT_KEY || !BOT_KEY) {
  throw new Error("Set AGENT_API_KEY and BOT_API_KEY before starting.");
}

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_number TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    phone TEXT NOT NULL UNIQUE,
    language TEXT NOT NULL DEFAULT 'fr-CA',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS reservations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    category TEXT NOT NULL,
    date TEXT NOT NULL,
    location TEXT NOT NULL,
    region TEXT NOT NULL DEFAULT '',
    reference TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Complétée',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS permits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    permit_type TEXT NOT NULL,
    season TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '',
    valid_from TEXT NOT NULL DEFAULT '',
    valid_to TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Valide',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS passes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    pass_type TEXT NOT NULL,
    valid_from TEXT NOT NULL DEFAULT '',
    valid_to TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Valide',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS webhook_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

function seedDemoData() {
  const count = db.prepare("SELECT COUNT(*) AS count FROM customers").get().count;
  if (count > 0) return;

  const addCustomer = db.prepare(`
    INSERT INTO customers (customer_number, name, phone, language)
    VALUES (?, ?, ?, ?)
  `);
  const addReservation = db.prepare(`
    INSERT INTO reservations
      (event_id, customer_id, category, date, location, region, reference, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const addPermit = db.prepare(`
    INSERT INTO permits
      (event_id, customer_id, permit_type, season, region, valid_from, valid_to, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const addPass = db.prepare(`
    INSERT INTO passes
      (event_id, customer_id, pass_type, valid_from, valid_to, status)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  db.transaction(() => {
    const english = addCustomer.run(
      "DEMO-001", "Taylor Morgan", "15145550101", "en"
    ).lastInsertRowid;

    const hunter = addCustomer.run(
      "DEMO-002", "Marc Gagnon", "15145550102", "fr-CA"
    ).lastInsertRowid;

    const annualPass = addCustomer.run(
      "DEMO-003", "Sophie Nguyen", "15145550103", "fr-CA"
    ).lastInsertRowid;

    const mixed = addCustomer.run(
      "DEMO-004", "Olivier Pelletier", "15145550104", "fr-CA"
    ).lastInsertRowid;

    // Profil anglophone : même camping et même emplacement depuis plusieurs années.
    for (const year of ["2022", "2023", "2024", "2025"]) {
      addReservation.run(
        `seed-camp-taylor-${year}`, english, "Camping",
        `${year}-07-18`, "Camping du Lac Monroe — emplacement fictif 42",
        "Parc national du Mont-Tremblant", "DEMO-CAMP-42", "Complétée"
      );
    }

    // Profil de chasse : réservations répétées dans la même région.
    for (const year of ["2023", "2024", "2025"]) {
      addReservation.run(
        `seed-hunt-marc-${year}`, hunter, "Chasse",
        `${year}-10-05`, "Réservation de chasse — secteur fictif",
        "Réserve faunique de Matane", `DEMO-HUNT-${year}`, "Complétée"
      );
    }
    addPermit.run(
      "seed-permit-marc-2025", hunter, "Permis de chasse",
      "2025", "Réserve faunique de Matane", "2025-09-01", "2025-11-30",
      "Expiré"
    );

    // Profil avec passe annuel et historique de camping.
    addPass.run(
      "seed-pass-sophie-2025", annualPass, "Passe annuelle — accès aux parcs",
      "2025-01-01", "2025-12-31", "Expiré"
    );
    addPass.run(
      "seed-pass-sophie-2026", annualPass, "Passe annuelle — accès aux parcs",
      "2026-01-01", "2026-12-31", "Valide"
    );
    addReservation.run(
      "seed-camp-sophie-2024", annualPass, "Camping",
      "2024-08-10", "Camping — emplacement fictif 18",
      "Parc national de la Jacques-Cartier", "DEMO-CAMP-18", "Complétée"
    );
    addReservation.run(
      "seed-camp-sophie-2025", annualPass, "Camping",
      "2025-08-12", "Camping — emplacement fictif 18",
      "Parc national de la Jacques-Cartier", "DEMO-CAMP-18", "Complétée"
    );

    // Profil avec passe annuel et quelques réservations de camping et de chasse.
    addPass.run(
      "seed-pass-olivier-2026", mixed, "Passe annuelle — accès aux parcs",
      "2026-01-01", "2026-12-31", "Valide"
    );
    addReservation.run(
      "seed-camp-olivier-2023", mixed, "Camping",
      "2023-07-22", "Camping — emplacement fictif 07",
      "Parc national du Mont-Orford", "DEMO-CAMP-07", "Complétée"
    );
    addReservation.run(
      "seed-hunt-olivier-2024", mixed, "Chasse",
      "2024-10-12", "Réservation de chasse — secteur fictif",
      "Réserve faunique de Portneuf", "DEMO-HUNT-2024", "Complétée"
    );
    addPermit.run(
      "seed-permit-olivier-2024", mixed, "Permis de chasse",
      "2024", "Réserve faunique de Portneuf", "2024-09-01", "2024-11-30",
      "Expiré"
    );
  })();

  console.log("Created four fictional SÉPAQ demo profiles.");
}

seedDemoData();

app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

function keyMatches(provided, expected) {
  const a = Buffer.from(provided || "");
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function auth(keys) {
  return (req, res, next) => {
    const match = (req.get("Authorization") || "").match(/^Bearer (.+)$/);
    if (!match || !keys.some(key => keyMatches(match[1], key))) {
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
  if (typeof value !== "string") throw new Error(`${field} must be a string`);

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

function getProfile(customer) {
  return {
    customer: customerRow(customer),
    reservations: db.prepare(`
      SELECT id, category, date, location, region, reference, status
      FROM reservations WHERE customer_id = ? ORDER BY date DESC, id DESC
    `).all(customer.id),
    permits: db.prepare(`
      SELECT id, permit_type AS permitType, season, region,
             valid_from AS validFrom, valid_to AS validTo, status
      FROM permits WHERE customer_id = ? ORDER BY id DESC
    `).all(customer.id),
    passes: db.prepare(`
      SELECT id, pass_type AS passType,
             valid_from AS validFrom, valid_to AS validTo, status
      FROM passes WHERE customer_id = ? ORDER BY id DESC
    `).all(customer.id)
  };
}

function findCustomer(query) {
  if (query.customerNumber) {
    return db.prepare(
      "SELECT * FROM customers WHERE customer_number = ?"
    ).get(customerNumber(query.customerNumber));
  }
  if (query.phone) {
    return db.prepare(
      "SELECT * FROM customers WHERE phone = ?"
    ).get(normalizePhone(query.phone));
  }
  throw new Error("Provide customerNumber or phone");
}

function sendProfile(res, customer) {
  if (!customer) return res.status(404).json({ error: "Customer not found" });
  return res.json(getProfile(customer));
}

app.get("/health", (req, res) => res.json({ ok: true }));

// Consultation publique en lecture seule — données fictives uniquement.
app.get("/api/users/:phone", (req, res) => {
  try {
    const phone = normalizePhone(req.params.phone);
    const customer = db.prepare("SELECT * FROM customers WHERE phone = ?").get(phone);
    return sendProfile(res, customer);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.get("/api/customers", (req, res) => {
  try {
    if (Boolean(req.query.phone) === Boolean(req.query.customerNumber)) {
      return res.status(400).json({
        error: "Provide exactly one query parameter: customerNumber or phone"
      });
    }
    return sendProfile(res, findCustomer(req.query));
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.post("/api/customers", agentAuth, (req, res) => {
  try {
    const number = customerNumber(req.body.customerNumber);
    const name = text(req.body.name, "name", true, 120);
    const phone = normalizePhone(req.body.phone);
    const language = text(req.body.language || "fr-CA", "language", true, 20);

    const result = db.prepare(`
      INSERT INTO customers (customer_number, name, phone, language)
      VALUES (?, ?, ?, ?)
    `).run(number, name, phone, language);

    const customer = db.prepare("SELECT * FROM customers WHERE id = ?")
      .get(result.lastInsertRowid);
    return res.status(201).json({ customer: customerRow(customer) });
  } catch (error) {
    if (error.code && error.code.startsWith("SQLITE_CONSTRAINT")) {
      return res.status(409).json({
        error: "Customer number or phone already exists"
      });
    }
    return res.status(400).json({ error: error.message });
  }
});

app.put("/api/customers/:id", agentAuth, (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid ID" });

    const existing = db.prepare("SELECT * FROM customers WHERE id = ?").get(id);
    if (!existing) return res.status(404).json({ error: "Customer not found" });

    db.prepare(`
      UPDATE customers
      SET customer_number = ?, name = ?, phone = ?, language = ?
      WHERE id = ?
    `).run(
      customerNumber(req.body.customerNumber),
      text(req.body.name, "name", true, 120),
      normalizePhone(req.body.phone),
      text(req.body.language || "fr-CA", "language", true, 20),
      id
    );

    return res.json({
      customer: customerRow(db.prepare("SELECT * FROM customers WHERE id = ?").get(id))
    });
  } catch (error) {
    if (error.code && error.code.startsWith("SQLITE_CONSTRAINT")) {
      return res.status(409).json({
        error: "Customer number or phone already exists"
      });
    }
    return res.status(400).json({ error: error.message });
  }
});

// Webhook générique pour enregistrer une réservation, un permis ou une passe.
// Authorization: Bearer <BOT_API_KEY>
app.post("/api/webhooks/sepaq", botOrAgentAuth, (req, res) => {
  try {
    const eventId = text(req.body.eventId, "eventId", true, 120);
    const eventType = text(req.body.eventType, "eventType", true, 30);
    const data = req.body.data || {};
    const customer = db.prepare(
      "SELECT * FROM customers WHERE customer_number = ?"
    ).get(customerNumber(req.body.customerNumber));

    if (!customer) return res.status(404).json({ error: "Customer not found" });

    const alreadyReceived = db.prepare(
      "SELECT event_id FROM webhook_events WHERE event_id = ?"
    ).get(eventId);

    if (alreadyReceived) {
      return res.json({ duplicate: true, eventId });
    }

    const insertEvent = db.prepare(
      "INSERT INTO webhook_events (event_id, event_type) VALUES (?, ?)"
    );
    const created = db.transaction(() => {
      let recordId;

      if (eventType === "reservation") {
        const category = text(data.category, "data.category", true, 30);
        if (!["Camping", "Chasse"].includes(category)) {
          throw new Error("category must be Camping or Chasse");
        }
        const result = db.prepare(`
          INSERT INTO reservations
            (event_id, customer_id, category, date, location, region, reference, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          eventId, customer.id, category,
          text(data.date, "data.date", true, 10),
          text(data.location, "data.location", true, 200),
          text(data.region, "data.region", false, 200),
          text(data.reference, "data.reference", false, 100),
          text(data.status || "Confirmée", "data.status", true, 40)
        );
        recordId = result.lastInsertRowid;
      } else if (eventType === "permit") {
        const result = db.prepare(`
          INSERT INTO permits
            (event_id, customer_id, permit_type, season, region, valid_from, valid_to, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          eventId, customer.id,
          text(data.permitType, "data.permitType", true, 120),
          text(data.season, "data.season", false, 30),
          text(data.region, "data.region", false, 200),
          text(data.validFrom, "data.validFrom", false, 10),
          text(data.validTo, "data.validTo", false, 10),
          text(data.status || "Valide", "data.status", true, 40)
        );
        recordId = result.lastInsertRowid;
      } else if (eventType === "pass") {
        const result = db.prepare(`
          INSERT INTO passes
            (event_id, customer_id, pass_type, valid_from, valid_to, status)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          eventId, customer.id,
          text(data.passType, "data.passType", true, 120),
          text(data.validFrom, "data.validFrom", false, 10),
          text(data.validTo, "data.validTo", false, 10),
          text(data.status || "Valide", "data.status", true, 40)
        );
        recordId = result.lastInsertRowid;
      } else {
        throw new Error("eventType must be reservation, permit, or pass");
      }

      insertEvent.run(eventId, eventType);
      return recordId;
    })();

    return res.status(201).json({
      duplicate: false,
      eventId,
      eventType,
      recordId: created
    });
  } catch (error) {
    if (error.code && error.code.startsWith("SQLITE_CONSTRAINT")) {
      return res.status(409).json({ error: "Duplicate event or record" });
    }
    return res.status(400).json({ error: error.message });
  }
});

app.use(express.static(path.join(__dirname, "public")));

app.use((error, req, res, next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body is too large" });
  }
  console.error("Unexpected server error:", error.message);
  return res.status(500).json({ error: "Internal server error" });
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Listening on port ${port}`));
