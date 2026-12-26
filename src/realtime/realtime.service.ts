import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import type { Server as HttpServer } from "node:http";
import type { Request } from "express";
import { Server, Socket } from "socket.io";
import { SupportAuthService } from "../support/support-auth.service";
import { canAccessTicket, idSchema, type SupportActor, type SupportTicket } from "../support/support.types";
import { getMongoDb } from "../server/mongodb";
import { ObjectId } from "mongodb";
import { getAuthCollections } from "../server/auth-tracking/collections";
import { projectCompanyId } from "./project-company";
import { PRESENCE_SWEEP_MS, ProjectPresence, canEnterProjectPresence, parsePresenceEnter, presenceDisplayName } from "./project-presence";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function hostnameOf(hostHeader: string): string {
  try { return new URL(`http://${hostHeader}`).hostname; } catch { return ""; }
}

/**
 * Who may open a realtime connection:
 * - no Origin header (server-side clients), or the backend's own origin;
 * - an origin listed in CORS_ORIGINS;
 * - during local development only: any loopback origin (localhost / 127.0.0.1,
 *   any port), and only when the backend itself was reached on a loopback
 *   host. A deployed server is reached through its public name, so this never
 *   widens what production accepts.
 */
export function isAllowedRealtimeOrigin(origin: string | undefined, host: string | undefined, origins: readonly string[]): boolean {
  if (!origin) return true;
  if (origins.includes(origin)) return true;
  let parsed: URL;
  try { parsed = new URL(origin); } catch { return false; }
  if (host && parsed.host === host) return true;
  return Boolean(host) && LOOPBACK_HOSTS.has(hostnameOf(host!)) && LOOPBACK_HOSTS.has(parsed.hostname);
}

@Injectable()
export class RealtimeService implements OnModuleDestroy {
  private io?: Server;
  private readonly logger = new Logger(RealtimeService.name);
  /** «يعمل حاليًا» على المشاريع: في الذاكرة فقط، ويصل لغرفة شركة المشروع وحدها. */
  private readonly projectPresence = new ProjectPresence((companyId, update) => {
    this.io?.to(`company:${companyId}`).emit("mv:presence", update);
  });
  private presenceSweep?: ReturnType<typeof setInterval>;
  constructor(private readonly auth: SupportAuthService) {}

  attach(server: HttpServer) {
    const origins = (process.env.CORS_ORIGINS ?? process.env.FRONTEND_ORIGIN ?? "http://localhost:3000").split(",").map(x => x.trim()).filter(Boolean);
    this.io = new Server(server, {
      path: "/api/realtime/socket.io", addTrailingSlash: false, maxHttpBufferSize: 16_384,
      // The origin check runs in `allowRequest` for every transport; the CORS
      // headers then only need to echo an origin that already passed it.
      cors: { origin: true, credentials: true },
      // Also protect WebSocket handshakes, which do not enforce CORS themselves.
      allowRequest: (req, done) => {
        done(null, isAllowedRealtimeOrigin(req.headers.origin, req.headers.host, origins));
      },
      // A held long-poll must end before common proxy timeouts (Next dev rewrites,
      // load balancers ≈ 30 s), otherwise the proxy cuts it and the client logs
      // "xhr poll error" and reconnects.
      pingInterval: 20_000,
      pingTimeout: 20_000,
      // Lets a client that dropped briefly (backend restart excluded) resume its
      // rooms instead of rejoining and refetching everything.
      connectionStateRecovery: { maxDisconnectionDuration: 60_000, skipMiddlewares: false },
    });
    clearInterval(this.presenceSweep);
    this.presenceSweep = setInterval(() => this.projectPresence.sweep(), PRESENCE_SWEEP_MS);
    this.presenceSweep.unref();
    this.io.use(async (socket, next) => {
      try { socket.data.actor = await this.auth.resolve(socket.request as Request); next(); }
      catch { next(new Error("unauthorized")); }
    });
    this.io.on("connection", socket => {
      const actor = socket.data.actor as SupportActor;
      socket.join(`user:${actor.userId}:${actor.companyId ?? "personal"}`);
      if (actor.companyId) socket.join(`company:${actor.companyId}`);
      if (actor.superAdmin) socket.join("system:admins");
      if (actor.staff) socket.join("support:staff");
      this.publishPresence();
      // Recheck the actual session/role on every subscription and periodically while idle.
      let refreshing = false;
      const timer = setInterval(async () => {
        if (refreshing) return;
        refreshing = true;
        try { await this.refreshActor(socket); } catch { socket.disconnect(true); }
        finally { refreshing = false; }
      }, 30_000);
      timer.unref();
      socket.on("support:watch", async (id: unknown, ack?: (result: object) => void) => {
        if (typeof ack !== "function") return;
        try {
          if (!this.allowEvent(socket)) return ack({ ok: false });
          const ticketId = idSchema.parse(id);
          const current = await this.refreshActor(socket);
          const db = await getMongoDb();
          const ticket = await db.collection<SupportTicket>("support_tickets").findOne({ _id: new ObjectId(ticketId) });
          if (!ticket || !canAccessTicket(current, ticket)) return ack({ ok: false });
          for (const room of socket.rooms) if (room.startsWith("ticket:")) socket.leave(room);
          await socket.join(`ticket:${ticketId}`);
          ack({ ok: true });
        } catch { ack({ ok: false }); }
      });
      socket.on("support:unwatch", () => {
        for (const room of socket.rooms) if (room.startsWith("ticket:")) socket.leave(room);
      });
      socket.on("support:typing", async (payload: unknown) => {
        if (!payload || typeof payload !== "object" || !this.allowEvent(socket)) return;
        const { ticketId, typing } = payload as { ticketId: string; typing: boolean };
        if (!idSchema.safeParse(ticketId).success || !socket.rooms.has(`ticket:${ticketId}`)) return;
        try {
          const current = await this.refreshActor(socket);
          socket.to(`ticket:${ticketId}`).emit("support:typing", { ticketId, typing: Boolean(typing), userId: current.userId, name: current.name });
        } catch { socket.disconnect(true); }
      });
      // «يعمل حاليًا»: التبويب داخل مشروع. نفس حماية ‎support:watch‎ (ack، وallowEvent،
      // وrefreshActor)، والمشروع تابع لشركة المستخدم أو المستخدم ‎super admin‎.
      socket.data.presenceSeq = 0;
      socket.on("mv:presence:enter", async (payload: unknown, ack?: (result: object) => void) => {
        if (typeof ack !== "function") return;
        const seq = ++socket.data.presenceSeq;
        try {
          if (!this.allowEvent(socket)) return ack({ ok: false });
          const input = parsePresenceEnter(payload);
          if (!input) return ack({ ok: false });
          const current = await this.refreshActor(socket);
          const owner = await projectCompanyId(input.projectId);
          if (!owner || !canEnterProjectPresence(current, owner)) return ack({ ok: false });
          const name = await this.presenceName(current.userId).catch(() => current.phone || current.name);
          // خروج أو دخول أحدث وصل أثناء القراءة: هو الأصح.
          if (seq !== socket.data.presenceSeq || !socket.connected) return ack({ ok: false });
          this.projectPresence.enter(socket.id, { ...input, userId: current.userId, name, companyId: owner });
          ack({ ok: true });
        } catch { ack({ ok: false }); }
      });
      socket.on("mv:presence:leave", (payload: unknown) => {
        socket.data.presenceSeq += 1;
        const projectId = payload && typeof payload === "object" ? (payload as { projectId?: unknown }).projectId : undefined;
        this.projectPresence.leave(socket.id, typeof projectId === "string" ? projectId : undefined);
      });
      socket.on("mv:presence:snapshot", async (ack?: (result: object) => void) => {
        if (typeof ack !== "function") return;
        try {
          if (!this.allowEvent(socket)) return ack({ ok: false });
          const current = await this.refreshActor(socket);
          ack({ ok: true, projects: current.companyId ? this.projectPresence.snapshot(current.companyId) : [] });
        } catch { ack({ ok: false }); }
      });
      socket.on("disconnect", () => { clearInterval(timer); this.projectPresence.disconnect(socket.id); this.publishPresence(); });
    });
  }

  private allowEvent(socket: Socket) {
    const now = Date.now();
    if (!socket.data.rate || socket.data.rate.at < now - 10_000) socket.data.rate = { at: now, count: 0 };
    return ++socket.data.rate.count <= 30;
  }

  /** الاسم الظاهر في «يعمل حاليًا»: الاسم، ثم اسم التقرير، ثم الجوال (‎presenceDisplayName‎). */
  private async presenceName(userId: string): Promise<string> {
    const db = await getMongoDb();
    const { users, userProfiles } = getAuthCollections(db);
    const id = new ObjectId(userId);
    const [user, profile] = await Promise.all([
      users.findOne({ _id: id }, { projection: { name: 1, username: 1, phone: 1, valuationReportDisplayName: 1 } }),
      userProfiles.findOne({ userId: id }, { projection: { phone: 1, additionalInfo: 1 } }),
    ]);
    return presenceDisplayName({ user, profile });
  }

  /** كتابة ناجحة على مشروع من تبويب يحمل رأس ‎x-sv-client-id‎ (من ‎RealtimeInterceptor‎). */
  recordProjectWrite(userId: string, tabId: string, projectId: string) {
    this.projectPresence.recordWrite(userId, tabId, projectId);
  }

  private async refreshActor(socket: Socket) {
    const previous = socket.data.actor as SupportActor;
    const actor = await this.auth.resolve(socket.request as Request);
    if (actor.userId !== previous.userId || actor.companyId !== previous.companyId || actor.staff !== previous.staff || actor.superAdmin !== previous.superAdmin) {
      socket.disconnect(true);
      throw new Error("session_changed");
    }
    socket.data.actor = actor;
    return actor;
  }

  staffOnline() { return this.io?.sockets.adapter.rooms.get("support:staff")?.size ?? 0; }
  private publishPresence() { this.io?.emit("support:presence", { online: this.staffOnline() > 0 }); }
  ticketChanged(ticket: SupportTicket, reason: string, senderId?: string) {
    this.io?.to([`user:${ticket.ownerId}:${ticket.companyId ?? "personal"}`, "support:staff"])
      .emit("support:changed", { ticketId: String(ticket._id), reason, senderId, at: new Date().toISOString() });
  }
  notificationsChanged(userIds: Iterable<string>) {
    const recipients = new Set(userIds);
    if (!recipients.size) return;
    for (const socket of this.io?.sockets.sockets.values() ?? []) {
      const actor = socket.data.actor as SupportActor | undefined;
      if (actor && recipients.has(actor.userId)) socket.emit("support:notifications", { at: new Date().toISOString() });
    }
  }
  /**
   * `meta` describes the write without carrying any record: which part changed
   * (`scope`), how (`method`), and which browser tab sent it (`origin`), so that
   * tab can tell its own echo from somebody else's change.
   *
   * `companyIds` may name several companies: a super admin's write reaches both
   * the company they are working in and the company that owns the project.
   */
  resourceChanged(
    companyIds: string | null | readonly (string | null | undefined)[], userId: string, resource: string, projectId?: string,
    meta: { scope?: string; method?: string; origin?: string; actorId?: string } = {},
  ) {
    const companies = [...new Set((Array.isArray(companyIds) ? companyIds : [companyIds]).filter((id): id is string => Boolean(id)))];
    const rooms = companies.length
      ? [...companies.map(id => `company:${id}`), "system:admins"]
      : [`user:${userId}:personal`, "system:admins"];
    this.io?.to(rooms).emit("resource:changed", {
      resource, projectId, scope: meta.scope, method: meta.method, origin: meta.origin,
      actorId: meta.actorId, at: new Date().toISOString(),
    });
  }
  assetsInvalidated() {
    this.io?.emit("resource:changed", { resource: "assets", at: new Date().toISOString() });
  }
  disconnectUser(userId: string) {
    for (const socket of this.io?.sockets.sockets.values() ?? []) {
      if ((socket.data.actor as SupportActor)?.userId === userId) socket.disconnect(true);
    }
  }
  disconnectSession(sessionId: string) {
    for (const socket of this.io?.sockets.sockets.values() ?? []) {
      if ((socket.data.actor as SupportActor)?.sessionId === sessionId) socket.disconnect(true);
    }
  }
  onModuleDestroy() { clearInterval(this.presenceSweep); this.io?.close(); }
}
