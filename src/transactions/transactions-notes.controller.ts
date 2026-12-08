import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { ObjectId } from "mongodb";
import { getMongoDb } from "@/server/mongodb";
import { TransactionsNotesService } from "./transactions-notes.service";
import { NOTES_COLLECTION } from "./transactions-notes.model";
import type { CompanyMembershipRole } from "@/server/auth-tracking/types";
import { assertTransactionAccess, type TransactionAccess } from "./transaction-access";

/** Same labels as COMPANY_MEMBERSHIP_ROLE_LABELS_AR in auth-tracking/service.ts. */
const ROLE_LABELS_AR: Record<CompanyMembershipRole, string> = {
  company_admin: "مدير الشركة",
  department_head: "رئيس قسم",
  valuer: "مقيم أساسي",
  associate_valuer: "مقيم منتسب",
  accredited_valuer: "مقيم معتمد",
  data_entry: "مدخل بيانات",
  reviewer: "مراجع",
  inspector: "معاين",
};

/** Role shown next to a note author, worked out on the server. */
function noteAuthorRole(access: TransactionAccess): string {
  const { actor } = access;
  if (actor.isSuperAdmin) return "مدير النظام";
  if (access.actsAsInspector) return ROLE_LABELS_AR.inspector;
  const role = actor.context.companyMembership?.role;
  return role ? ROLE_LABELS_AR[role] ?? "" : "";
}

@Controller("transactions")
export class TransactionsNotesController {
  constructor(private readonly svc: TransactionsNotesService) {}

  // GET /transactions/:id/notes
  @Get(":id/notes")
  async listNotes(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.listNotes(id);
  }

  // POST /transactions/:id/notes
  // JSON: { authorColor, content, replyToId? }
  // authorId, authorName and authorRole are taken from the session, not from the body.
  @Post(":id/notes")
  async addNote(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body()
    body: {
      authorId?: string;
      authorName?: string;
      authorRole?: string;
      authorColor: string;
      content: string;
      replyToId?: string;
    },
  ) {
    const access = await assertTransactionAccess(req, res, id);
    const user = access.actor.context.user!;
    return this.svc.addNote(id, {
      authorColor: typeof body?.authorColor === "string" ? body.authorColor.slice(0, 40) : "",
      content: typeof body?.content === "string" ? body.content : "",
      replyToId: typeof body?.replyToId === "string" ? body.replyToId : undefined,
      authorId: access.actor.userId,
      authorName: user.valuationReportDisplayName || user.username,
      authorRole: noteAuthorRole(access),
    });
  }

  // PATCH /transactions/:id/notes/:noteId/pin
  @Patch(":id/notes/:noteId/pin")
  async togglePin(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("noteId") noteId: string,
  ) {
    await assertTransactionAccess(req, res, id);
    return this.svc.togglePin(id, noteId);
  }

  // PATCH /transactions/:id/notes/:noteId
  // JSON: { content: "..." }
  @Patch(":id/notes/:noteId")
  async editNote(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("noteId") noteId: string,
    @Body("content") content: string,
  ) {
    const access = await assertTransactionAccess(req, res, id);
    await this.assertNoteAuthor(access, id, noteId);
    return this.svc.editNote(id, noteId, content);
  }

  // DELETE /transactions/:id/notes/:noteId
  @Delete(":id/notes/:noteId")
  async deleteNote(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("noteId") noteId: string,
  ) {
    const access = await assertTransactionAccess(req, res, id);
    await this.assertNoteAuthor(access, id, noteId);
    return this.svc.deleteNote(id, noteId);
  }

  /** Only the note's author (or a company admin) may edit or delete it. */
  private async assertNoteAuthor(access: TransactionAccess, transactionId: string, noteId: string) {
    if (!ObjectId.isValid(noteId)) throw new NotFoundException({ message: "الملاحظة غير موجودة" });
    const db = await getMongoDb();
    const note = await db
      .collection<{ authorId?: string; transactionId?: string }>(NOTES_COLLECTION)
      .findOne(
        { _id: new ObjectId(noteId), transactionId },
        { projection: { authorId: 1 } },
      );
    if (!note) throw new NotFoundException({ message: "الملاحظة غير موجودة" });
    // Admin of *this* transaction's company, not of whichever company the caller is in.
    if (access.canAdmin) return;
    if (String(note.authorId ?? "") !== access.actor.userId) {
      throw new ForbiddenException("يمكن تعديل الملاحظة أو حذفها من كاتبها فقط.");
    }
  }
}
