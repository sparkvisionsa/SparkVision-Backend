/**
 * Assigns a company to legacy rows that were saved without one.
 *
 * transactions        companyId null/missing → the creator's company, when the
 *                     creator belongs to exactly one company; otherwise the company
 *                     of the transaction's client, if the client has one. Others are
 *                     listed and left alone (super admin only).
 * clients,            companyId null/missing → the company given with --company.
 * client_types,       These rows are currently shown to every company and, after
 * form_templates      the security fix, can no longer be edited by anyone but a
 *                     super admin, so they need an owner.
 *
 *   node scripts/backfill-legacy-company.mjs                          # dry run
 *   node scripts/backfill-legacy-company.mjs --company <companyId>    # dry run incl. clients
 *   node scripts/backfill-legacy-company.mjs --company <companyId> --apply
 *
 * Without --company only transactions are handled.
 *
 * --orphans  (with --company) also gives that company the transactions whose creator
 *            is unknown. Only safe if that company was the only one using real-estate
 *            valuation when they were created: the script prints every company's
 *            creation date next to the newest orphan so you can check.
 */
import { MongoClient, ObjectId } from "mongodb";
import dotenv from "dotenv";

dotenv.config();

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const companyArg = args.includes("--company") ? args[args.indexOf("--company") + 1] : null;
if (companyArg && !ObjectId.isValid(companyArg)) throw new Error(`Invalid --company id: ${companyArg}`);
const orphans = args.includes("--orphans");
if (orphans && !companyArg) throw new Error("--orphans needs --company <id>");

const mongoUrl = process.env.MONGO_URL_SCRAPPING;
const dbName = process.env.MONGO_DBNAME_SCRAPPING;
if (!mongoUrl || !dbName) {
  throw new Error("Missing MONGO_URL_SCRAPPING or MONGO_DBNAME_SCRAPPING in environment.");
}

const NO_COMPANY = { $or: [{ companyId: null }, { companyId: { $exists: false } }, { companyId: "" }] };

const client = new MongoClient(mongoUrl);
await client.connect();
const db = client.db(dbName);

if (companyArg) {
  const company = await db.collection("companies").findOne({ _id: new ObjectId(companyArg) }, { projection: { name: 1 } });
  if (!company) throw new Error(`Company ${companyArg} not found`);
  console.log(`Target company for legacy clients: ${company.name ?? companyArg}\n`);
}

// ── transactions ──────────────────────────────────────────────────────────────
const memberships = db.collection("user_company_memberships");
let txAssigned = 0;
const txUnresolved = [];
const clients = db.collection("clients");
const txFrom = { creator: 0, client: 0 };
for await (const tx of db.collection("transactions").find(NO_COMPANY, { projection: { _id: 1, createdByUserId: 1, clientId: 1 } })) {
  const creator = tx.createdByUserId && ObjectId.isValid(String(tx.createdByUserId))
    ? new ObjectId(String(tx.createdByUserId))
    : null;
  const links = creator
    ? await memberships.find({ userId: creator }, { projection: { companyId: 1 } }).toArray()
    : [];
  let companyIds = [...new Set(links.map((link) => String(link.companyId)))];
  let source = "creator";
  if (companyIds.length !== 1 && tx.clientId && ObjectId.isValid(String(tx.clientId))) {
    // Fall back to the client the transaction was made for.
    const owner = await clients.findOne({ _id: new ObjectId(String(tx.clientId)) }, { projection: { companyId: 1 } });
    companyIds = owner?.companyId ? [String(owner.companyId)] : [];
    source = "client";
  }
  if (companyIds.length !== 1) {
    txUnresolved.push({ transactionId: String(tx._id), createdByUserId: tx.createdByUserId ?? null, clientId: tx.clientId ?? null });
    continue;
  }
  txAssigned++;
  txFrom[source]++;
  if (apply) {
    // transactions store companyId as a string (see TransactionDoc).
    await db.collection("transactions").updateOne({ _id: tx._id, ...NO_COMPANY }, { $set: { companyId: companyIds[0] } });
  }
}
console.log(`transactions: ${apply ? "assigned" : "would assign"} ${txAssigned} (${txFrom.creator} from creator, ${txFrom.client} from client); ${txUnresolved.length} left without a company.`);

if (txUnresolved.length) {
  const times = txUnresolved.map((row) => new ObjectId(row.transactionId).getTimestamp().getTime());
  const oldest = new Date(Math.min(...times));
  const newest = new Date(Math.max(...times));
  console.log(`  created between ${oldest.toISOString().slice(0, 10)} and ${newest.toISOString().slice(0, 10)}`);
  const companies = await db.collection("companies")
    .find({}, { projection: { name: 1, createdAt: 1 } }).sort({ createdAt: 1 }).toArray();
  console.log("  companies (creation date):");
  for (const company of companies) {
    const created = company.createdAt ?? company._id.getTimestamp();
    const flag = new Date(created) <= newest ? "  <- existed before the newest orphan" : "";
    console.log(`    ${company._id}  ${new Date(created).toISOString().slice(0, 10)}  ${company.name ?? ""}${flag}`);
  }

  if (orphans) {
    if (apply) {
      await db.collection("transactions").updateMany(
        { _id: { $in: txUnresolved.map((row) => new ObjectId(row.transactionId)) }, ...NO_COMPANY },
        { $set: { companyId: companyArg } },
      );
    }
    console.log(`  --orphans: ${apply ? "assigned" : "would assign"} ${txUnresolved.length} to ${companyArg}.`);
  } else {
    console.log("  Not assigned. Add --orphans (with --company) to give them to that company.");
    if (args.includes("--list")) for (const row of txUnresolved) console.log("  " + JSON.stringify(row));
  }
}

// ── clients, client_types, form_templates ────────────────────────────────────
for (const name of ["clients", "client_types", "form_templates"]) {
  const count = await db.collection(name).countDocuments(NO_COMPANY);
  if (!companyArg) {
    console.log(`${name}: ${count} row(s) without a company (pass --company <id> to assign them).`);
    continue;
  }
  if (apply && count > 0) {
    // Mongoose schemas store companyId as an ObjectId.
    await db.collection(name).updateMany(NO_COMPANY, { $set: { companyId: new ObjectId(companyArg) } });
  }
  console.log(`${name}: ${apply ? "assigned" : "would assign"} ${count} row(s).`);
}

if (!apply) console.log("\nDry run. Re-run with --apply to write.");
await client.close();
