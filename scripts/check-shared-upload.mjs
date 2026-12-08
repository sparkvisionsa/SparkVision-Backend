// Shows which transactions reference one upload; with --apply, records the owner
// only if they all belong to the same company.
import { MongoClient, ObjectId } from "mongodb";
import dotenv from "dotenv";
dotenv.config();

const FILE = "1776159525081-319026414.pdf";
const TX_IDS = [
  "69eda0c3473436341aa8715c",
  "69edae05473436341aa871dc",
  "69ee1fb6381ca64397933d9e",
  "69f05beb24b636a32bc3e92d",
];

const client = await MongoClient.connect(process.env.MONGO_URL_SCRAPPING);
const db = client.db(process.env.MONGO_DBNAME_SCRAPPING);

const rows = await db.collection("transactions")
  .find({ _id: { $in: TX_IDS.map((id) => new ObjectId(id)) } },
        { projection: { companyId: 1, createdByUserId: 1, createdAt: 1, assignmentNumber: 1 } })
  .toArray();
console.table(rows.map((r) => ({
  id: String(r._id), companyId: String(r.companyId ?? ""), createdBy: r.createdByUserId,
  createdAt: r.createdAt, no: r.assignmentNumber,
})));

const companies = [...new Set(rows.map((r) => String(r.companyId ?? "")))];
if (rows.length === 0) {
  console.log("No matching transactions in this database.");
} else if (companies.length !== 1 || !companies[0]) {
  console.log(`Different or missing companies (${companies.join(", ")}): leave it unrecorded.`);
} else if (process.argv.includes("--apply")) {
  await db.collection("upload_owners").updateOne(
    { _id: FILE },
    { $setOnInsert: { kind: "transaction", transactionId: String(rows[0]._id), companyId: companies[0], createdAt: new Date() } },
    { upsert: true },
  );
  console.log(`Recorded ${FILE} for company ${companies[0]}.`);
} else {
  console.log(`All in company ${companies[0]}. Re-run with --apply to record the owner.`);
}
await client.close();
