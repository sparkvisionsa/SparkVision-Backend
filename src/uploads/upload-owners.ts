import { getMongoDb } from "@/server/mongodb";

/**
 * Who owns a file stored directly in `uploads/` (not in a sub-folder).
 *
 * Transaction attachments and images are found through their own collections
 * (`transaction_attachments.filePath`, `transaction_images.filePath`). Files
 * attached to template fields while *creating* a transaction only exist as a
 * string inside `templateFieldValues`, which users can also type into, so those
 * are recorded here at upload time instead of being trusted from the document.
 */
export const UPLOAD_OWNERS_COLLECTION = "upload_owners";

export type UploadOwnerDoc = {
  /** File name relative to the uploads folder, e.g. "1789364356535-724953215.pdf". */
  _id: string;
  kind: "transaction";
  transactionId: string;
  companyId: string | null;
  createdAt: Date;
};

export async function recordTransactionUploads(
  fileNames: string[],
  transactionId: string,
  companyId: string | null,
): Promise<void> {
  const names = fileNames.filter(Boolean);
  if (names.length === 0) return;
  const db = await getMongoDb();
  const now = new Date();
  await db.collection<UploadOwnerDoc>(UPLOAD_OWNERS_COLLECTION).bulkWrite(
    names.map((name) => ({
      updateOne: {
        filter: { _id: name },
        update: {
          $setOnInsert: { _id: name, kind: "transaction" as const, transactionId, companyId, createdAt: now },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );
}
