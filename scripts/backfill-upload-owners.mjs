/**
 * Records which transaction owns each file that was attached to a template
 * field while the transaction was created (values like "/uploads/<file>" inside
 * `templateFieldValues`). The authenticated /uploads route needs this; files in
 * transaction_attachments / transaction_images are found without it.
 *
 * Users could type a "/uploads/..." value into a text field, so a reference is
 * only trusted when the file name's upload timestamp is within 15 minutes of the
 * transaction's creation time. Everything else is listed for manual review.
 *
 *   node scripts/backfill-upload-owners.mjs           # dry run, prints what it would do
 *   node scripts/backfill-upload-owners.mjs --apply   # writes to upload_owners
 */
import { MongoClient } from "mongodb";
import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { join } from "node:path";

dotenv.config();

const apply = process.argv.includes("--apply");
const mongoUrl = process.env.MONGO_URL_SCRAPPING;
const dbName = process.env.MONGO_DBNAME_SCRAPPING;
if (!mongoUrl || !dbName) {
  throw new Error("Missing MONGO_URL_SCRAPPING or MONGO_DBNAME_SCRAPPING in environment.");
}

const MAX_SKEW_MS = 15 * 60 * 1000;
const uploadsRoot = join(process.cwd(), "uploads");

const client = new MongoClient(mongoUrl);
await client.connect();
const db = client.db(dbName);
const owners = db.collection("upload_owners");

let trusted = 0;
let alreadyKnown = 0;
const review = [];

const cursor = db
  .collection("transactions")
  .find({}, { projection: { _id: 1, companyId: 1, createdAt: 1, templateFieldValues: 1 } });

for await (const tx of cursor) {
  const entries = Object.values(tx.templateFieldValues ?? {});
  for (const entry of entries) {
    const value = typeof entry === "string" ? entry : entry?.value;
    if (typeof value !== "string") continue;
    const match = /^\/?uploads\/([^/]+)$/.exec(value.trim());
    if (!match) continue;
    const fileName = match[1];

    if (await owners.findOne({ _id: fileName }, { projection: { _id: 1 } })) {
      alreadyKnown++;
      continue;
    }

    const stamp = /^(\d{13})-/.exec(fileName);
    const createdAt = tx.createdAt ? new Date(tx.createdAt).getTime() : NaN;
    const skew = stamp ? Math.abs(Number(stamp[1]) - createdAt) : NaN;
    const onDisk = existsSync(join(uploadsRoot, fileName));

    if (!Number.isFinite(skew) || skew > MAX_SKEW_MS) {
      review.push({ transactionId: String(tx._id), fileName, onDisk, reason: "timestamp does not match creation time" });
      continue;
    }

    trusted++;
    if (apply) {
      await owners.updateOne(
        { _id: fileName },
        {
          $setOnInsert: {
            kind: "transaction",
            transactionId: String(tx._id),
            companyId: tx.companyId ? String(tx.companyId) : null,
            createdAt: new Date(),
          },
        },
        { upsert: true },
      );
    }
  }
}

console.log(`${apply ? "Recorded" : "Would record"} ${trusted} file owner(s); ${alreadyKnown} already recorded.`);
if (review.length) {
  console.log(`\n${review.length} reference(s) need manual review (not recorded):`);
  for (const row of review) console.log(JSON.stringify(row));
}
if (!apply) console.log("\nDry run. Re-run with --apply to write.");

await client.close();
