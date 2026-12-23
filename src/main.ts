const moduleAlias = require("module-alias") as typeof import("module-alias");
moduleAlias.addAlias("@", __dirname);

import compression from "compression";
import cookieParser from "cookie-parser";
import type { NextFunction, Request, Response } from "express";
import helmet from "helmet";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { RequestMethod } from "@nestjs/common";
import { NestExpressApplication } from "@nestjs/platform-express";
import { WinstonModule } from "nest-winston";
import { format, transports } from "winston";
import { AppModule } from "./app.module";
import { requestTimingEnabled, requestTimingMiddleware } from "./common/request-timing";
import { triggerSourceIndexWarmup } from "./server/source-indexes";
import { RealtimeService } from "./realtime/realtime.service";
import { uploadsAccessMiddleware } from "./uploads/uploads-access.middleware";

function parseCorsOrigins() {
  const raw =
    process.env.CORS_ORIGINS ??
    process.env.FRONTEND_ORIGIN ??

    "http://localhost:3000";
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function bootstrap() {
  const logger = WinstonModule.createLogger({
    level: process.env.LOG_LEVEL ?? "info",
    format: format.combine(
      format.timestamp(),
      format.errors({ stack: true }),
      format.json(),
    ),
    transports: [new transports.Console()],
  });

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger,
  });

  // How many reverse proxies sit in front of this process (load balancer, the
  // Next.js /api proxy…). Express then takes the client IP from the right-most
  // untrusted X-Forwarded-For entry, so clients cannot forge it. 0 = no proxy.
  const trustProxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS ?? "1", 10);
  app.set("trust proxy", Number.isFinite(trustProxyHops) && trustProxyHops >= 0 ? trustProxyHops : 1);

  // قياس مراحل الطلب (‎Server-Timing‎) فقط حين ‎SPARK_TIMING=1‎.
  if (requestTimingEnabled()) app.use(requestTimingMiddleware());

  app.useBodyParser("json", { limit: "100mb" });
  app.useBodyParser("urlencoded", { limit: "100mb", extended: true });

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: "cross-origin" },
      crossOriginOpenerPolicy: { policy: "unsafe-none" },
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const path = String(req.originalUrl || req.url || "")
      .split("?")[0]
      .toLowerCase();
    if (
      (path.includes("/inspectorfiles/") && path.includes("/download")) ||
      path.endsWith("/asset-image-files/download") ||
      (path.includes("/helper-tools/recordings/") && path.endsWith("/file")) ||
      (path.includes("/helper-tools/pdfs/") && path.endsWith("/file"))
    ) {
      req.headers["x-no-compression"] = "true";
    }
    next();
  });
  app.use(compression());
  app.use(cookieParser());

  // /uploads used to be served by express.static to anyone with the URL
  // (deeds, attachments, report templates). Each request is now checked against
  // the session and the file's owner; see src/uploads/uploads-access.middleware.ts.
  app.use("/uploads", uploadsAccessMiddleware());

  app.enableCors({
    origin: parseCorsOrigins(),
    credentials: true,
  });

  app.setGlobalPrefix("api", {
    exclude: [{ path: "health", method: RequestMethod.GET }],
  });

  const port = Number(process.env.PORT ?? 5000);
  app.get(RealtimeService).attach(app.getHttpServer());
  app.enableShutdownHooks();
  await app.listen(port);
  triggerSourceIndexWarmup();
  Logger.log(`Backend listening on http://localhost:${port}`, "Bootstrap");
}

bootstrap();
