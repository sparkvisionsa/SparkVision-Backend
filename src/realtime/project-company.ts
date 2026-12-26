import { ObjectId } from "mongodb";
import { getMongoDb } from "../server/mongodb";
import { MV_PROJECTS_COLLECTION } from "../machine-valuation/collections";

/** The company that owns a project, read before the write (a permanent delete removes the record). */
export async function projectCompanyId(projectId: string): Promise<string | null> {
  const db = await getMongoDb();
  const project = await db.collection(MV_PROJECTS_COLLECTION)
    .findOne({ _id: new ObjectId(projectId) }, { projection: { companyId: 1 } });
  return project?.companyId ? String(project.companyId) : null;
}
