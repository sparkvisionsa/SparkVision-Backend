import {
  BadRequestException,
  Body,
  ForbiddenException,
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
} from "@nestjs/common";
import { AnyFilesInterceptor } from "@nestjs/platform-express";
import { diskStorage } from "multer";
import { extname, join } from "path";
import type { Request, Response } from "express";
import { TransactionsMediaService } from "./transactions-media.service";
import { TransactionsVisionService } from "./transactions-ocr.service";
import {
  assertClientInCompany,
  assertTransactionAccess,
  discardUploadedFiles,
  enforceRateLimit,
  requireTransactionActor,
  type TransactionActor,
} from "./transaction-access";

// ─── Shared multer storage (reuse the same uploads/ dir) ─────────────────────

const multerStorage = diskStorage({
  destination: join(process.cwd(), "uploads"),
  filename: (_req, file, cb) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `${unique}${extname(file.originalname)}`);
  },
});

const imageOnly = (
  _req: unknown,
  file: Express.Multer.File,
  cb: (error: Error | null, accept: boolean) => void,
) => cb(null, file.mimetype.startsWith("image/"));

// Upper bounds so one request cannot fill the disk. Raise if real files are larger.
const ATTACHMENT_LIMITS = { fileSize: 100 * 1024 * 1024, files: 30 };
const IMAGE_LIMITS = { fileSize: 30 * 1024 * 1024, files: 100 };
const OCR_LIMITS = { fileSize: 15 * 1024 * 1024, files: 1 };

/** Gemini vision calls per user per minute. */
const OCR_PER_MINUTE = 20;

/**
 * The new-transaction page scans the deed before the transaction exists and
 * posts to `/transactions/ocr-preview/ocr`. That id is not an ObjectId, so it
 * gets its own check: a signed-in company member who may create transactions.
 */
const OCR_PREVIEW_ID = "ocr-preview";

// ─── Controller ───────────────────────────────────────────────────────────────

@Controller("transactions")
export class TransactionsMediaController {
  constructor(
    private readonly svc: TransactionsMediaService,
    private readonly ocr: TransactionsVisionService,
  ) {}

  // ── Edit core fields ────────────────────────────────────────────────────────
  //
  // PATCH /transactions/:id/core
  //
  // Accepts JSON: any subset of the editable core fields.
  // Deliberately a separate route from PATCH /transactions/:id so the
  // evalData updater (used by the evaluation page) is never disturbed.
  //
  @Patch(":id/core")
  async editCore(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const { tx, actor } = await assertTransactionAccess(req, res, id, { noInspectors: true });
    const { status: _status, ...rest } = body ?? {};
    if (typeof rest.clientId === "string" && rest.clientId.trim()) {
      // Same rule as create: the client must belong to the transaction's company.
      await assertClientInCompany(rest.clientId, tx.companyId ? String(tx.companyId) : actor.companyId);
    }
    return this.svc.editCoreFields(id, rest);
  }

  // ── Attachments ─────────────────────────────────────────────────────────────

  // GET /transactions/:id/attachments
  @Get(":id/attachments")
  async listAttachments(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.listAttachments(id);
  }

  // POST /transactions/:id/attachments
  // multipart/form-data
  // Fields:
  //   files[]           — the binary files
  //   names[<original>] — optional display name keyed by original filename
  //                       e.g. names[deed.pdf] = "صك الملكية"
  @Post(":id/attachments")
  @UseInterceptors(AnyFilesInterceptor({ storage: multerStorage, limits: ATTACHMENT_LIMITS }))
  async addAttachments(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    await this.accessOrDiscard(req, res, id, files);
    const names = this.extractNames(req.body);
    return this.svc.addAttachments(id, files ?? [], names);
  }

  // PATCH /transactions/:id/attachments/:attId
  // JSON: { name: "..." }
  @Patch(":id/attachments/:attId")
  async renameAttachment(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("attId") attId: string,
    @Body("name") name: string,
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.renameAttachment(id, attId, name ?? "");
  }

  // DELETE /transactions/:id/attachments/:attId
  @Delete(":id/attachments/:attId")
  async deleteAttachment(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("attId") attId: string,
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.deleteAttachment(id, attId);
  }

  // DELETE /transactions/:id/attachments
  // JSON: { ids: ["id1", "id2"] }
  @Delete(":id/attachments")
  async bulkDeleteAttachments(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body("ids") ids: string[],
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.bulkDeleteAttachments(id, Array.isArray(ids) ? ids : []);
  }

  // ── Images ──────────────────────────────────────────────────────────────────

  // GET /transactions/:id/images
  @Get(":id/images")
  async listImages(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.listImages(id);
  }

  // POST /transactions/:id/images
  // multipart/form-data — same naming convention as attachments
  @Post(":id/images")
  @UseInterceptors(
    AnyFilesInterceptor({ storage: multerStorage, fileFilter: imageOnly, limits: IMAGE_LIMITS }),
  )
  async addImages(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    await this.accessOrDiscard(req, res, id, files);
    const names = this.extractNames(req.body);
    return this.svc.addImages(id, files ?? [], names);
  }

  // ✅ MUST be BEFORE :imgId
  @Patch(":id/images/reorder")
  async reorderImages(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body("order") order: { id: string; sortIndex: number }[],
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.reorderImages(id, Array.isArray(order) ? order : []);
  }

  // ✅ AFTER reorder
  @Patch(":id/images/:imgId")
  async renameImage(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("imgId") imgId: string,
    @Body("name") name: string,
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.renameImage(id, imgId, name ?? "");
  }

  // DELETE /transactions/:id/images/:imgId
  @Delete(":id/images/:imgId")
  async deleteImage(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("imgId") imgId: string,
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.deleteImage(id, imgId);
  }

  // DELETE /transactions/:id/images
  // JSON: { ids: ["id1", "id2"] }
  @Delete(":id/images")
  async bulkDeleteImages(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body("ids") ids: string[],
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.bulkDeleteImages(id, Array.isArray(ids) ? ids : []);
  }

  // ── OCR (Gemini vision) ─────────────────────────────────────────────────────

  @Post(":id/ocr")
  @UseInterceptors(
    AnyFilesInterceptor({ storage: multerStorage, fileFilter: imageOnly, limits: OCR_LIMITS }),
  )
  async extractOcr(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    try {
      const actor = id === OCR_PREVIEW_ID
        ? await this.ocrPreviewActor(req, res)
        : (await assertTransactionAccess(req, res, id)).actor;
      await enforceRateLimit(`re-ocr:${actor.userId}`, OCR_PER_MINUTE);
    } catch (error) {
      await discardUploadedFiles(files);
      throw error;
    }

    if (!files?.length) {
      throw new BadRequestException("لم يتم إرفاق أي صورة");
    }

    const file = files[0];
    const relativePath = `uploads/${file.filename}`;
    try {
      return await this.ocr.extractFromImage(relativePath);
    } finally {
      // The OCR source is a temporary upload; never leave it in the public uploads folder.
      await discardUploadedFiles(files);
    }
  }

  // ── Private helpers ─────────────────────────────────────────────────────────

  private async ocrPreviewActor(req: Request, res: Response): Promise<TransactionActor> {
    const actor = await requireTransactionActor(req, res, { requireCompany: true });
    if (actor.isInspector && !actor.isCompanyAdmin) {
      throw new ForbiddenException("ليس لديك صلاحية لإنشاء معاملة.");
    }
    return actor;
  }

  private async accessOrDiscard(
    req: Request,
    res: Response,
    id: string,
    files: Express.Multer.File[] | undefined,
  ) {
    try {
      return await assertTransactionAccess(req, res, id);
    } catch (error) {
      await discardUploadedFiles(files);
      throw error;
    }
  }

  /**
   * Extracts the optional display-name map from the multipart body.
   * The frontend sends: names[original.pdf] = "Display Name"
   */
  private extractNames(body: Record<string, unknown>): Record<string, string> {
    const names: Record<string, string> = {};
    const raw = body?.["names"];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === "string") names[k] = v;
      }
    }
    return names;
  }
}
