import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UploadedFiles,
  UseInterceptors,
  ForbiddenException,
} from "@nestjs/common";
import { AnyFilesInterceptor } from "@nestjs/platform-express";
import { diskStorage } from "multer";
import { extname, join } from "path";
import type { Request, Response } from "express";
import { TransactionsMongoService } from "./transactions-mongo.service";
import { getMongoDb } from "@/server/mongodb";
import { getAuthCollections } from "@/server/auth-tracking/collections";
import {
  assertAssignableInspectors,
  assertTransactionAccess,
  discardUploadedFiles,
  requireTransactionActor,
  transactionListScope,
  type TransactionActor,
} from "./transaction-access";

const multerStorage = diskStorage({
  destination: join(process.cwd(), "uploads"),
  filename: (_req, file, cb) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `${unique}${extname(file.originalname)}`);
  },
});

/** Files attached while creating a transaction (deeds, licences…). */
const CREATE_UPLOAD_LIMITS = { fileSize: 50 * 1024 * 1024, files: 30 };

@Controller("transactions")
export class TransactionsController {
  constructor(private readonly svc: TransactionsMongoService) {}

  @Get()
  async list(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const actor = await requireTransactionActor(req, res);

    // Without an active company the old code ran `find({})` and returned every
    // company's transactions. Now: super admins may list across companies, users
    // without a company (external inspectors) only see what is assigned to them.
    const scope = transactionListScope(actor);
    return this.svc.listTransactions(scope.companyId, scope.inspectorId);
  }

  @Post()
  @UseInterceptors(AnyFilesInterceptor({ storage: multerStorage, limits: CREATE_UPLOAD_LIMITS }))
  async create(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    let actor: TransactionActor;
    let companyId: string;
    try {
      actor = await requireTransactionActor(req, res, { requireCompany: true });
      if (!actor.companyId) {
        throw new ForbiddenException("يجب اختيار الشركة النشطة أولاً.");
      }
      if (actor.isInspector && !actor.isCompanyAdmin) {
        throw new ForbiddenException("ليس لديك صلاحية لإنشاء معاملة.");
      }
      companyId = actor.companyId;
    } catch (error) {
      await discardUploadedFiles(files);
      throw error;
    }

    try {
      return await this.svc.createTransaction(req.body as Record<string, string>, files ?? [], {
        createdByUserId: actor.userId,
        companyId,
      });
    } catch (error) {
      // e.g. client from another company: do not leave the uploaded files behind.
      await discardUploadedFiles(files);
      throw error;
    }
  }

  @Patch(":id/completed")
  async setCompleted(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: { isCompleted: boolean },
  ) {
    await assertTransactionAccess(req, res, id, { noInspectors: true });
    return this.svc.setCompleted(id, body?.isCompleted === true);
  }

  @Get("freelance-inspectors")
  async listFreelanceInspectors(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    // Returns names and phone numbers: signed-in company users only.
    await requireTransactionActor(req, res, { requireCompany: true });
    return this.svc.listFreelanceInspectors();
  }

  @Patch(":id/status")
  async setStatus(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: { status?: string },
  ) {
    await assertTransactionAccess(req, res, id, { noInspectors: true });
    return this.svc.setStatus(id, body?.status ?? "");
  }

  @Get("company-inspectors")
  async companyInspectors(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const actor = await requireTransactionActor(req, res, { requireCompany: true });
    const company = actor.context.company;
    if (!company) throw new ForbiddenException();
    const db = await getMongoDb();
    const { users, userCompanyMemberships } = getAuthCollections(db);
    const links = await userCompanyMemberships
      .find({ companyId: company._id, role: "inspector" })
      .toArray();
    const rows = await users.find({ _id: { $in: links.map((l) => l.userId) } }).toArray();
    return rows.map((u) => ({
      id: u._id.toString(),
      username: u.valuationReportDisplayName || u.username,
      role: "inspector",
    }));
  }

  @Get(":id")
  async getOne(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
  ) {
    const { actsAsInspector } = await assertTransactionAccess(req, res, id);
    // Inspectors opening an assigned transaction mark it as opened (existing behaviour).
    return this.svc.getTransaction(id, actsAsInspector);
  }

  @Patch(":id")
  async update(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: Record<string, unknown>,
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.updateTransaction(id, body ?? {}, []);
  }

  @Patch(":id/inspectors")
  async assignInspectors(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: { inspectorIds?: string[] },
  ) {
    const { tx, actor } = await assertTransactionAccess(req, res, id, { noInspectors: true });
    const inspectorIds = Array.isArray(body?.inspectorIds)
      ? [...new Set(body.inspectorIds.map((value) => String(value ?? "").trim()).filter(Boolean))].slice(0, 50)
      : [];
    // Assigning someone grants them access to the transaction, so only company
    // members and freelance inspectors can be assigned.
    // Already-assigned ids are kept as they are so older assignments do not block a save.
    const alreadyAssigned = new Set((tx.assignedInspectorIds ?? []).map(String));
    await assertAssignableInspectors(
      inspectorIds.filter((inspectorId) => !alreadyAssigned.has(inspectorId)),
      tx.companyId ? String(tx.companyId) : actor.companyId,
    );
    return this.svc.assignInspectors(id, inspectorIds);
  }

  @Delete(":id")
  async remove(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
  ) {
    await assertTransactionAccess(req, res, id, { adminOnly: true });
    return this.svc.deleteTransaction(id);
  }
}
