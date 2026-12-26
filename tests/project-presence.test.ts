import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import {
  PRESENCE_SWEEP_MS,
  PRESENCE_WINDOW_MS,
  ProjectPresence,
  canEnterProjectPresence,
  parsePresenceEnter,
  presenceDisplayName,
  type PresenceUpdate,
} from "../src/realtime/project-presence";

const P1 = "6b2a40c545c313e5030199f8";
const P2 = "6b2a40c545c313e5030199f9";
const CO = "6aa13c9de59bd70f680ee65d";
const OTHER = "6aa13c9de59bd70f680ee65e";

type Sent = { companyId: string; update: PresenceUpdate };

let sent: Sent[];
let presence: ProjectPresence;
let sweep: ReturnType<typeof setInterval>;

beforeEach(() => {
  mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
  sent = [];
  presence = new ProjectPresence((companyId, update) => sent.push({ companyId, update }));
  // نفس مؤقّت ‎RealtimeService.attach‎.
  sweep = setInterval(() => presence.sweep(), PRESENCE_SWEEP_MS);
});

afterEach(() => {
  clearInterval(sweep);
  mock.timers.reset();
});

const tab = (userId: string, tabId: string, browserId: string, projectId = P1, companyId = CO) =>
  ({ userId, name: `name-${userId}`, tabId, browserId, projectId, companyId });
const visible = (projectId = P1) => presence.users(projectId).map(u => `${u.userId}@${u.browserId}`);
const lastFor = (projectId = P1) => [...sent].reverse().find(s => s.update.projectId === projectId);

test("enter + write from the same tab → visible, and the company room hears it", () => {
  presence.enter("s1", tab("userA", "tab_A1xxxxxx", "brw_A1xxxxxx"));
  assert.deepEqual(visible(), []);
  assert.equal(sent.length, 0, "entering without a write sends nothing");
  presence.recordWrite("userA", "tab_A1xxxxxx", P1);
  assert.deepEqual(visible(), ["userA@brw_A1xxxxxx"]);
  assert.deepEqual(lastFor(), {
    companyId: CO,
    update: { projectId: P1, users: [{ userId: "userA", name: "name-userA", browserId: "brw_A1xxxxxx" }] },
  });
  // لا تفاصيل للمشروع في الحدث غير معرّفه.
  assert.deepEqual(Object.keys(lastFor()!.update).sort(), ["projectId", "users"]);
});

test("enter without a write → not visible", () => {
  presence.enter("s1", tab("userB", "tab_B1xxxxxx", "brw_B1xxxxxx"));
  mock.timers.tick(5 * 60_000);
  assert.deepEqual(visible(), []);
  assert.deepEqual(presence.snapshot(CO), []);
});

test("write without enter → not visible", () => {
  presence.recordWrite("userA", "tab_A1xxxxxx", P1);
  assert.deepEqual(visible(), []);
  assert.equal(sent.length, 0);
  // كتابة تبويب آخر لنفس الحساب لا تُظهر تبويبًا داخلًا لم يكتب.
  presence.enter("s2", tab("userA", "tab_A2xxxxxx", "brw_A1xxxxxx"));
  assert.deepEqual(visible(), []);
});

test("same account, two tabs in two browsers: only the tab that wrote is visible", () => {
  presence.enter("s1", tab("userA", "tab_A1xxxxxx", "brw_A1xxxxxx"));
  presence.enter("s2", tab("userA", "tab_A2xxxxxx", "brw_A2xxxxxx"));
  presence.recordWrite("userA", "tab_A2xxxxxx", P1);
  assert.deepEqual(visible(), ["userA@brw_A2xxxxxx"]);
  // تبويبان في نفس المتصفح يكتبان → سطر واحد (userId، browserId).
  presence.enter("s3", tab("userA", "tab_A3xxxxxx", "brw_A2xxxxxx"));
  presence.recordWrite("userA", "tab_A3xxxxxx", P1);
  assert.deepEqual(visible(), ["userA@brw_A2xxxxxx"]);
  // كتابة بمعرّف تبويب شخص آخر لا تُنسب إليه (المفتاح يضم ‎userId‎ صاحب الطلب).
  presence.enter("s4", tab("userB", "tab_B1xxxxxx", "brw_B1xxxxxx"));
  presence.recordWrite("userA", "tab_B1xxxxxx", P1);
  assert.deepEqual(visible(), ["userA@brw_A2xxxxxx"]);
});

test("leave or disconnect → disappears at once", () => {
  presence.enter("s1", tab("userA", "tab_A1xxxxxx", "brw_A1xxxxxx"));
  presence.enter("s2", tab("userB", "tab_B1xxxxxx", "brw_B1xxxxxx"));
  presence.recordWrite("userA", "tab_A1xxxxxx", P1);
  presence.recordWrite("userB", "tab_B1xxxxxx", P1);
  assert.deepEqual(visible(), ["userA@brw_A1xxxxxx", "userB@brw_B1xxxxxx"]);

  presence.leave("s1", P2); // خروج متأخر من مشروع آخر لا يمسح الدخول الحالي
  assert.deepEqual(visible(), ["userA@brw_A1xxxxxx", "userB@brw_B1xxxxxx"]);
  presence.leave("s1", P1);
  assert.deepEqual(visible(), ["userB@brw_B1xxxxxx"]);
  assert.deepEqual(lastFor()!.update.users.map(u => u.userId), ["userB"]);

  presence.disconnect("s2");
  assert.deepEqual(visible(), []);
  assert.deepEqual(lastFor(), { companyId: CO, update: { projectId: P1, users: [] } });
});

test("moving the tab to another project leaves the first one", () => {
  presence.enter("s1", tab("userA", "tab_A1xxxxxx", "brw_A1xxxxxx"));
  presence.recordWrite("userA", "tab_A1xxxxxx", P1);
  presence.enter("s1", tab("userA", "tab_A1xxxxxx", "brw_A1xxxxxx", P2));
  assert.deepEqual(visible(P1), []);
  assert.deepEqual(lastFor(P1)!.update.users, []);
});

test("10 minutes after the last write → disappears (swept within a minute)", () => {
  presence.enter("s1", tab("userA", "tab_A1xxxxxx", "brw_A1xxxxxx"));
  presence.recordWrite("userA", "tab_A1xxxxxx", P1);
  mock.timers.tick(PRESENCE_WINDOW_MS - 60_000);
  assert.deepEqual(visible(), ["userA@brw_A1xxxxxx"]);
  const before = sent.length;
  mock.timers.tick(60_000 + 1);
  assert.deepEqual(visible(), []);
  mock.timers.tick(PRESENCE_SWEEP_MS);
  assert.ok(sent.length > before, "the sweep published the change");
  assert.deepEqual(lastFor(), { companyId: CO, update: { projectId: P1, users: [] } });
  // كتابة جديدة تُعيده.
  presence.recordWrite("userA", "tab_A1xxxxxx", P1);
  assert.deepEqual(visible(), ["userA@brw_A1xxxxxx"]);
});

test("another company hears nothing and sees nothing in its snapshot", () => {
  presence.enter("s1", tab("userA", "tab_A1xxxxxx", "brw_A1xxxxxx"));
  presence.recordWrite("userA", "tab_A1xxxxxx", P1);
  presence.leave("s1");
  mock.timers.tick(PRESENCE_WINDOW_MS + PRESENCE_SWEEP_MS);
  assert.ok(sent.length > 0);
  assert.ok(sent.every(s => s.companyId === CO), "every event goes to the project's company room only");
  presence.enter("s1", tab("userA", "tab_A1xxxxxx", "brw_A1xxxxxx"));
  presence.recordWrite("userA", "tab_A1xxxxxx", P1);
  assert.deepEqual(presence.snapshot(OTHER), []);
  assert.deepEqual(presence.snapshot(CO).map(p => p.projectId), [P1]);
});

test("a project of another company → enter rejected (super admin excepted)", () => {
  assert.equal(canEnterProjectPresence({ companyId: CO, superAdmin: false }, CO), true);
  assert.equal(canEnterProjectPresence({ companyId: CO, superAdmin: false }, OTHER), false);
  assert.equal(canEnterProjectPresence({ companyId: null, superAdmin: false }, OTHER), false);
  assert.equal(canEnterProjectPresence({ companyId: CO, superAdmin: false }, null), false);
  assert.equal(canEnterProjectPresence({ companyId: null, superAdmin: true }, OTHER), true);
  assert.equal(canEnterProjectPresence({ companyId: null, superAdmin: true }, null), false);
});

test("enter payload: only a project id, a tab id and a browser id", () => {
  assert.deepEqual(parsePresenceEnter({ projectId: P1, tabId: "tab_A1xxxxxx", browserId: "brw_A1xxxxxx" }),
    { projectId: P1, tabId: "tab_A1xxxxxx", browserId: "brw_A1xxxxxx" });
  assert.equal(parsePresenceEnter({ projectId: "x", tabId: "tab_A1xxxxxx", browserId: "brw_A1xxxxxx" }), null);
  assert.equal(parsePresenceEnter({ projectId: P1, tabId: "short", browserId: "brw_A1xxxxxx" }), null);
  assert.equal(parsePresenceEnter({ projectId: P1, tabId: "tab_A1xxxxxx", browserId: "bad id with spaces" }), null);
  assert.equal(parsePresenceEnter(null), null);
});

test("display name: own name, then the report name, then the phone", () => {
  assert.equal(presenceDisplayName({ user: { name: "سارة", valuationReportDisplayName: "م. سارة", phone: "+966500000000" } }), "سارة");
  assert.equal(presenceDisplayName({ user: { username: "+966500000000" }, profile: { additionalInfo: { fullName: "Omar Ali" } } }), "Omar Ali");
  assert.equal(presenceDisplayName({ user: { username: "+966500000000", valuationReportDisplayName: "خالد المقيم", phone: "+966500000000" } }), "خالد المقيم");
  assert.equal(presenceDisplayName({ user: { username: "legacy valuer" } }), "legacy valuer");
  assert.equal(presenceDisplayName({ user: { username: "+96655555", phone: "+96655555", valuationReportDisplayName: "123" } }), "+96655555");
  assert.equal(presenceDisplayName({ user: { username: "+96655555" }, profile: { phone: "+96655556" } }), "+96655556");
});
