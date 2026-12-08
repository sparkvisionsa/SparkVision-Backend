import { Controller, Get, Param, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { TransactionsPdfHtmlService } from "./transactions-pdf.service";
import { assertTransactionAccess, enforceRateLimit } from "./transaction-access";

/** Puppeteer renders per user per minute (previews and downloads together). */
const PDF_RENDERS_PER_MINUTE = 10;

@Controller("transactions")
export class TransactionsPdfController {
  constructor(private readonly svc: TransactionsPdfHtmlService) {}

  @Get(":id/pdf")
  async downloadReport(
    @Req() req: Request,
    @Param("id") id: string,
    @Query("disposition") disposition: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    // Previously this route had no session or company check: anyone with a
    // transaction id could download the full valuation report.
    const { actor } = await assertTransactionAccess(req, res, id);
    await enforceRateLimit(`re-pdf:${actor.userId}`, PDF_RENDERS_PER_MINUTE);

    const mode = disposition === "inline" ? "inline" : "attachment";
    res.setHeader("Cache-Control", "private, no-store");
    await this.svc.generatePdf(id, res, mode);
  }
}
