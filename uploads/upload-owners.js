"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.UPLOAD_OWNERS_COLLECTION = void 0;
exports.recordTransactionUploads = recordTransactionUploads;
const mongodb_1 = require("../src/server/mongodb");
exports.UPLOAD_OWNERS_COLLECTION = "upload_owners";
async function recordTransactionUploads(fileNames, transactionId, companyId) {
    const names = fileNames.filter(Boolean);
    if (names.length === 0)
        return;
    const db = await (0, mongodb_1.getMongoDb)();
    const now = new Date();
    await db.collection(exports.UPLOAD_OWNERS_COLLECTION).bulkWrite(names.map((name) => ({
        updateOne: {
            filter: { _id: name },
            update: {
                $setOnInsert: { _id: name, kind: "transaction", transactionId, companyId, createdAt: now },
            },
            upsert: true,
        },
    })), { ordered: false });
}
