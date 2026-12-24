import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Request, Response } from "express";
import { memoryStorage } from "multer";
import { pipeline } from "node:stream/promises";
import { timed } from "@/common/request-timing";
import { effectivePermissionGrants } from "@/permissions/permissions.service";
import { applyContextCookies, requestContextOnce, type RequestContext } from "@/server/auth-tracking/context";
import { getMongoDb } from "@/server/mongodb";
import { MvRealtimeService } from "../mv-realtime.service";
import { mvUserRole } from "../mv-trash";
import type { MvAccessContext } from "../types";
import { TaqeemReportPdfUploadsService } from "./taqeem-report-pdf-uploads.service";
import { TAQEEM_REPORT_PDF_MAX_BYTES, TaqeemService } from "./taqeem.service";

const attachment = (name: string, fallback: string): string =>
  `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;

/**
 * تكامل «قيمة» — العقد موثق في ‎docs/taqeem-integration.md‎.
 * الشركة والمستخدم من الجلسة فقط، والصلاحيات في ‎permissions.guard.ts‎.
 */
@Controller("mv")
export class TaqeemController {
  constructor(
    private readonly taqeem: TaqeemService,
    private readonly realtime: MvRealtimeService,
    private readonly reportPdfUploads: TaqeemReportPdfUploadsService,
  ) {}

  private async session(req: Request, res: Response): Promise<{ context: RequestContext; access: MvAccessContext }> {
    // نفس سياق ‎PermissionsGuard‎ لهذا الطلب: كل مسارات «قيمة» تمر به.
    const context = await timed("controller.context", () => requestContextOnce(req));
    applyContextCookies(res, context);
    res.setHeader("Cache-Control", "private, no-store");
    if (!context.user) throw new UnauthorizedException("يجب تسجيل الدخول.");
    const companyId = context.company?._id;
    return {
      context,
      access: {
        userId: context.user._id.toString(),
        companyId: companyId != null ? String(companyId).trim() || null : null,
        isSuperAdmin: context.user.role === "super_admin",
        userRole: mvUserRole(context),
      },
    };
  }

  /** صلاحية إضافية فوق صلاحية المسار، بنفس استثناءات ‎PermissionsGuard‎. */
  private async assertAssetEditGrant(context: RequestContext) {
    if (!context.companyMembership) return;
    const grants = await effectivePermissionGrants(await getMongoDb(), context, "machine-valuation");
    if (grants !== null && !grants.includes("asset_data.edit")) {
      throw new ForbiddenException("ليس لديك صلاحية لتعديل بيانات الأصول.");
    }
  }

  @Get("taqeem/projects")
  async listProjects(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query("scope") scope?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("q") q?: string,
  ) {
    const { access } = await this.session(req, res);
    return this.taqeem.listProjects(access, { scope, page, limit, q });
  }

  /** القيمة النهائية في بيانات التقرير مقابل مجموع الأصول (تبويب «تقييم الأصول»). */
  @Get("projects/:id/final-value")
  async getFinalValue(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Param("id") id: string) {
    const { access } = await this.session(req, res);
    return this.taqeem.getFinalValue(id, access);
  }

  @Patch("projects/:id/final-value")
  async saveFinalValue(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { access } = await this.session(req, res);
    return this.taqeem.saveFinalValue(id, access, body);
  }

  @Get("projects/:id/taqeem")
  async getPackage(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Query("view") view?: string,
  ) {
    const { access } = await this.session(req, res);
    return view === "screen"
      ? this.taqeem.getScreen(id, access, undefined, { shareInFlight: true })
      : this.taqeem.getPackage(id, access);
  }

  @Patch("projects/:id/taqeem")
  async patchSettings(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { access } = await this.session(req, res);
    return this.taqeem.patchSettings(id, access, body);
  }

  @Patch("projects/:id/taqeem/assets")
  async patchAssets(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { context, access } = await this.session(req, res);
    const core = TaqeemService.touchesCoreFields(body);
    if (core) await this.assertAssetEditGrant(context);
    const result = await this.taqeem.patchAssets(id, access, body);
    // حقول الأصل نفسها ظاهرة في تبويب الأصول وتقييم الأصول: تُبلَّغ الشاشات المفتوحة كما في تعديلها من هناك.
    if (core) {
      this.realtime.publish(id, "asset-images-changed", "subproject:patch");
      this.realtime.publish(id, "asset-folders-changed", "subproject:patch");
    }
    return result;
  }

  @Post("projects/:id/taqeem/ready")
  async markReady(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { access } = await this.session(req, res);
    return this.taqeem.markReady(id, access, body);
  }

  @Delete("projects/:id/taqeem/ready")
  async cancelReady(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Param("id") id: string) {
    const { access } = await this.session(req, res);
    return this.taqeem.cancelReady(id, access);
  }

  @Get("projects/:id/taqeem/excel")
  async excel(@Req() req: Request, @Res() res: Response, @Param("id") id: string, @Query("type") type?: string) {
    const { access } = await this.session(req, res);
    const file = await this.taqeem.excel(id, access, type);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", attachment(file.fileName, "qima.xlsx"));
    res.end(file.buffer);
  }

  @Post("projects/:id/taqeem/report-pdf")
  @UseInterceptors(
    FileInterceptor("file", { storage: memoryStorage(), limits: { fileSize: TAQEEM_REPORT_PDF_MAX_BYTES, files: 1 } }),
  )
  async approveReportPdf(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: unknown,
  ) {
    const { access } = await this.session(req, res);
    return this.taqeem.approveReportPdf(id, access, file, body);
  }

  /** نفس الاعتماد على أجزاء (‎taqeem-report-pdf-uploads.service.ts‎): الواجهة تستخدمه دائمًا، وصلاحيته صلاحية المسار أعلاه. */
  @Post("projects/:id/taqeem/report-pdf/uploads")
  async beginReportPdfUpload(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { access } = await this.session(req, res);
    return this.reportPdfUploads.begin(id, access, body);
  }

  @Patch("projects/:id/taqeem/report-pdf/uploads/:uploadId")
  async appendReportPdfUpload(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("uploadId") uploadId: string,
  ) {
    const { access } = await this.session(req, res);
    return this.reportPdfUploads.append(id, access, uploadId, req);
  }

  @Post("projects/:id/taqeem/report-pdf/uploads/:uploadId/complete")
  async completeReportPdfUpload(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("uploadId") uploadId: string,
    @Body() body: unknown,
  ) {
    const { access } = await this.session(req, res);
    return this.reportPdfUploads.complete(id, access, uploadId, body);
  }

  @Delete("projects/:id/taqeem/report-pdf/uploads/:uploadId")
  async cancelReportPdfUpload(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("uploadId") uploadId: string,
  ) {
    const { access } = await this.session(req, res);
    return this.reportPdfUploads.cancel(id, access, uploadId);
  }

  @Get("projects/:id/taqeem/report-pdf")
  async downloadReportPdf(@Req() req: Request, @Res() res: Response, @Param("id") id: string) {
    const { access } = await this.session(req, res);
    const file = await this.taqeem.downloadReportPdf(id, access);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", attachment(file.name, "report.pdf"));
    res.setHeader("ETag", `"${file.sha256}"`);
    await pipeline(file.stream, res);
  }

  @Patch("projects/:id/taqeem/submission")
  async patchSubmission(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { access } = await this.session(req, res);
    return this.taqeem.patchSubmission(id, access, body);
  }
}
