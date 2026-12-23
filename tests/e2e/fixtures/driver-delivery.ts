import { execFile } from "node:child_process";
import { promisify } from "node:util";
import sharp from "sharp";
import { expect, type Page } from "@playwright/test";
import { login } from "./auth";
import { prepareStoreOrder, storeAction, storeControl } from "./store-order";
import { completeSyntheticStoreHandoff } from "./store-handoff";
import { assertDisposablePaystackAcceptance } from "../../../lib/testing/disposable-paystack-policy";

const execute = promisify(execFile);
async function assertViewportWidth(page: Page) {
  const bounds = await page.evaluate(() => {
    const viewport = innerWidth, width = document.documentElement.scrollWidth;
    return { viewport, width, fonts: document.fonts.status, fits: width <= viewport + 1,
      overflow: width <= viewport + 1 ? [] : [...document.querySelectorAll("body *")].flatMap(element => {
        const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && rect.right > viewport + 1 && style.display !== "none" && style.visibility !== "hidden"
          ? [{ tag: element.tagName, class: element.className, right: rect.right, width: rect.width, text: element.textContent?.trim().slice(0, 80) }] : [];
      }).slice(0, 20) };
  });
  if (!bounds.fits) await page.screenshot({ path: "output/production-closure/canonical-driver-viewport-failure.png", fullPage: true });
  expect(bounds.fits, `Canonical viewport bounds: ${JSON.stringify(bounds)}`).toBe(true);
}
export type DeliverySnapshot = { evidenceClass: string; order: { id: string; status: string }; assignment: { id: string; version: number; status: string }; syntheticDestination: { latitude: string | null; longitude: string | null }; pod: { id: string; method: string; evidenceReference: string } | null; proof: Array<{ publicReference: string; usedAt: string | null; privateVisibility: boolean; status: string }>; commands: Array<{ operationId: string; type: string }>; attempts: Array<{ attemptNumber: number; retryable: boolean }>; locations: number; otps: Array<{ consumed: boolean; attempts: number }>; redeliveries: Array<{ status: string; publicReference: string }> };
export async function deliveryControl(reference: string, action = "snapshot") {
  assertDisposablePaystackAcceptance();
  const { stdout } = await execute(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/phase3-driver-delivery-control.ts", reference, action], { env: process.env, timeout: 45_000, maxBuffer: 1_000_000 });
  const prefix = action === "otp" ? "DISPOSABLE_DELIVERY_OTP " : "DRIVER_DELIVERY_SNAPSHOT ";
  const line = stdout.split(/\r?\n/).find(value => value.startsWith(prefix)); if (!line) throw new Error("Disposable delivery receipt unavailable.");
  return JSON.parse(line.slice(prefix.length));
}

/** DEVICE_GPS here is a browser fixture at a synthetic destination. This is
 * canonical offline engineering proof, never physical/device acceptance. */
export async function canonicalDriverDeliveryJourney(page: Page, suffix: string, width: number, captureChat?: (actor: "customer" | "driver") => Promise<void>, options: { loginStore?: (page: Page) => Promise<void>; checkout?: Parameters<typeof prepareStoreOrder>[3] } = {}) {
  const f = await prepareStoreOrder(page, suffix, width, options.checkout);
  const loginStore = options.loginStore ?? ((p: Page) => login(p, "e2e-store@ktcouriers.local"));
  await loginStore(page);
  const available = f.baseline.lines.map(line => ({ action: "confirm-availability", orderLineId: line.id, availableQuantity: line.quantity }));
  for (const body of [{ action: "begin-review" }, ...available, { action: "accept", preparationMinutes: 30, pickupInstructions: "Disposable synthetic pickup" }, { action: "start-preparation" }, { action: "mark-ready" }]) { const res = await storeAction(page, f.storeReference, body); expect(res.status(), await res.text()).toBe(200); }
  await completeSyntheticStoreHandoff(page, f.storeReference, suffix, loginStore);
  const baseline = await deliveryControl(f.storeReference) as DeliverySnapshot;
  expect(baseline.order.status).toBe("PICKED_UP"); expect(baseline.pod).toBeNull(); expect(baseline.locations).toBe(0);
  const path = `/api/driver/assignments/${baseline.assignment.id}`;
  const post = async (stage: string, data: Record<string, unknown>) => page.request.post(`${path}/delivery/${stage}`, { data, headers: { origin: new URL(page.url()).origin } });
  const command = async () => ({ operationId: crypto.randomUUID(), assignmentVersion: (await deliveryControl(f.storeReference) as DeliverySnapshot).assignment.version });
  await login(page, "e2e-handoff-driver-foreign@ktcouriers.local"); expect((await post("start", await command())).status()).toBe(409); expect(await deliveryControl(f.storeReference)).toEqual(baseline);
  await login(page, "e2e-onboarding-390@ktcouriers.local"); expect((await post("start", await command())).status()).toBe(409); expect(await deliveryControl(f.storeReference)).toEqual(baseline);
  await login(page, `e2e-handoff-driver-${suffix}@ktcouriers.local`); await page.goto(`/driver/assignments/${baseline.assignment.id}`);
  await page.getByRole("button", { name: "Start Delivery", exact: true }).click();
  await page.context().setOffline(true); await page.getByRole("button", { name: "Confirm Start Delivery", exact: true }).click();
  await expect(page.getByText("Network error. Please try again.", { exact: true })).toBeVisible();
  expect(await deliveryControl(f.storeReference)).toEqual(baseline); await page.context().setOffline(false);
  await page.getByRole("button", { name: "Confirm Start Delivery", exact: true }).click();
  await expect.poll(async () => (await deliveryControl(f.storeReference)).order.status, { timeout: 30_000 }).toBe("IN_TRANSIT");
  const started = await deliveryControl(f.storeReference) as DeliverySnapshot;
  // Customer and driver use the native, order-scoped chat on the paid courier
  // bridge. Message delivery is local durable storage, not external messaging.
  await login(page, `e2e-paystack-${suffix}@ktcouriers.local`);
  await page.goto(`/account/orders/${started.order.id}`);
  await expect(page.locator("section").filter({ has: page.getByRole("heading", { name: "Current progress", exact: true }) }).getByText("In transit", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Delivery map", exact: true })).toBeVisible();
  const tracking = await page.request.get(`/api/tracking/orders/${started.order.id}/location`);
  expect(tracking.status(), await tracking.text()).toBe(200);
  expect(await tracking.json()).toMatchObject({ data: { active: true, latestKnownLocation: null } });
  const openedPromise = page.waitForResponse(response => response.url().endsWith("/api/platform/conversations") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Open delivery chat", exact: true }).click();
  const opened = await openedPromise; expect(opened.status(), await opened.text()).toBe(201);
  const conversation = await opened.json() as { id: string };
  const messagesPath = `/api/platform/conversations/${conversation.id}/messages?scope=personal`;
  const customerMessage = `Synthetic customer delivery question ${suffix}`;
  await page.getByLabel("Message", { exact: true }).fill(customerMessage);
  const sentChatPromise = page.waitForResponse(response => response.url().includes(`/conversations/${conversation.id}/messages`) && response.request().method() === "POST");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const sentChat = await sentChatPromise; expect(sentChat.status(), await sentChat.text()).toBe(201);
  const messageCommand = sentChat.request().postDataJSON(); const sentMessage = await sentChat.json();
  const chatReplay = await page.request.post(messagesPath, { data: messageCommand, headers: { origin: new URL(page.url()).origin } });
  expect(chatReplay.status()).toBe(201); expect(await chatReplay.json()).toEqual({ id: sentMessage.id, replayed: true });
  const chatConflict = await page.request.post(messagesPath, { data: { ...messageCommand, body: "Changed operation meaning" }, headers: { origin: new URL(page.url()).origin } });
  expect(chatConflict.status()).toBe(409);
  await page.reload();
  await expect(page.getByText(customerMessage, { exact: true })).toBeVisible();
  await assertViewportWidth(page);
  await captureChat?.("customer");
  await login(page, `e2e-handoff-driver-${suffix}@ktcouriers.local`);
  await page.goto(`/driver/assignments/${baseline.assignment.id}`);
  await page.getByRole("button", { name: "Open delivery chat", exact: true }).click();
  await expect(page.getByText(customerMessage, { exact: true })).toBeVisible();
  const driverMessage = `Synthetic assigned driver response ${suffix}`;
  await page.getByLabel("Message", { exact: true }).fill(driverMessage);
  const sentDriverChatPromise = page.waitForResponse(response => response.url().includes(`/conversations/${conversation.id}/messages`) && response.request().method() === "POST");
  const driverHistoryPromise = page.waitForResponse(response => {
    if (response.request().method() !== "GET") return false;
    const url = new URL(response.url());
    return url.pathname.endsWith(`/conversations/${conversation.id}/messages`) && !url.searchParams.has("after") && !url.searchParams.has("before");
  });
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const sentDriverChat = await sentDriverChatPromise;
  expect(sentDriverChat.status(), await sentDriverChat.text()).toBe(201);
  const driverHistory = await driverHistoryPromise;
  const driverHistoryBody = await driverHistory.json();
  expect(driverHistory.status(), JSON.stringify(driverHistoryBody)).toBe(200);
  expect(driverHistoryBody.messages).toEqual(expect.arrayContaining([expect.objectContaining({ body: driverMessage, mine: true })]));
  await expect(page.getByText(driverMessage, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText(customerMessage, { exact: true })).toBeVisible();
  await expect(page.getByText(driverMessage, { exact: true })).toBeVisible();
  await assertViewportWidth(page);
  await captureChat?.("driver");
  const chatHistory = await page.request.get(messagesPath); expect(chatHistory.status()).toBe(200);
  expect((await chatHistory.json()).messages).toEqual([
    expect.objectContaining({ id: sentMessage.id, body: customerMessage, mine: false }),
    expect.objectContaining({ body: driverMessage, mine: true }),
  ]);
  const attempt = { ...await command(), reason: "RECIPIENT_UNAVAILABLE", driverNote: "Disposable synthetic recipient-unavailable scenario; no physical attempt claimed." };
  const attempted = await post("attempt", attempt); expect(attempted.status(), await attempted.text()).toBe(200);
  expect((await post("attempt", attempt)).status()).toBe(200);
  const afterAttempt = await deliveryControl(f.storeReference) as DeliverySnapshot;
  expect(afterAttempt.order.status).toBe("DELIVERY_ATTEMPTED"); expect(afterAttempt.attempts).toEqual([expect.objectContaining({ attemptNumber: 1, retryable: true })]);
  await login(page, `e2e-paystack-${suffix}@ktcouriers.local`);
  const redeliveryBody = { operationId: `REDOP-${crypto.randomUUID().toUpperCase()}`, safeNote: "Disposable synthetic reschedule" };
  const redelivery = await page.request.post(`/api/orders/${started.order.id}/redelivery`, { data: redeliveryBody, headers: { origin: new URL(page.url()).origin } }); expect(redelivery.status(), await redelivery.text()).toBe(201);
  const request = (await redelivery.json()).data;
  const redeliveryReplay = await page.request.post(`/api/orders/${started.order.id}/redelivery`, { data: redeliveryBody, headers: { origin: new URL(page.url()).origin } }); expect(redeliveryReplay.status()).toBe(201); expect((await redeliveryReplay.json()).data.publicReference).toBe(request.publicReference);
  const redeliveryConflict = await page.request.post(`/api/orders/${started.order.id}/redelivery`, { data: { ...redeliveryBody, safeNote: "Different operation meaning" }, headers: { origin: new URL(page.url()).origin } }); expect(redeliveryConflict.status()).toBe(409);
  await login(page, "e2e-checkout-other@ktcouriers.local"); const foreignRedelivery = await page.request.post(`/api/orders/${started.order.id}/redelivery`, { data: redeliveryBody, headers: { origin: new URL(page.url()).origin } }); expect(foreignRedelivery.status()).toBe(400);
  expect((await page.request.get(messagesPath)).status()).toBe(404);
  const foreignThreads = await page.request.get(`/api/platform/conversations?scope=personal&orderId=${started.order.id}`);
  expect(foreignThreads.status()).toBe(200); expect(await foreignThreads.json()).toEqual({ conversations: [] });
  expect((await page.request.get("/api/platform/conversations?scope=personal&orderId=invalid")).status()).toBe(422);
  expect((await page.request.post(messagesPath, { data: { body: "Foreign message denied", operationId: crypto.randomUUID() }, headers: { origin: new URL(page.url()).origin } })).status()).toBe(404);
  expect((await page.request.get(`/api/tracking/orders/${started.order.id}/location`)).status()).toBe(403);

  await login(page, "superadmin@ktcouriers.local");
  const scheduleBody = { operationId: `REDOP-${crypto.randomUUID().toUpperCase()}`, expectedUpdatedAt: request.updatedAt, scheduledFor: new Date(Date.now() + 3_600_000).toISOString(), responsibilityCode: "DISPOSABLE_CUSTOMER_REQUEST" };
  const schedule = await page.request.post(`/api/admin/redelivery/${request.publicReference}/schedule`, { data: scheduleBody, headers: { origin: new URL(page.url()).origin } }); expect(schedule.status(), await schedule.text()).toBe(200);
  const scheduleReplay = await page.request.post(`/api/admin/redelivery/${request.publicReference}/schedule`, { data: scheduleBody, headers: { origin: new URL(page.url()).origin } }); expect(scheduleReplay.status()).toBe(200);
  const scheduleConflict = await page.request.post(`/api/admin/redelivery/${request.publicReference}/schedule`, { data: { ...scheduleBody, responsibilityCode: "DIFFERENT_RESPONSIBILITY" }, headers: { origin: new URL(page.url()).origin } }); expect(scheduleConflict.status()).toBe(409);
  expect((await deliveryControl(f.storeReference) as DeliverySnapshot).redeliveries[0].status).toBe("SCHEDULED");
  await login(page, `e2e-handoff-driver-${suffix}@ktcouriers.local`); await page.goto(`/driver/assignments/${baseline.assignment.id}`);
  await page.getByRole("button", { name: "Resume Delivery", exact: true }).click(); await page.getByRole("button", { name: "Confirm Start Delivery", exact: true }).click();
  await expect.poll(async () => (await deliveryControl(f.storeReference)).order.status).toBe("IN_TRANSIT");
  await page.reload();
  await page.getByRole("button", { name: "Confirm safety check", exact: true }).click(); await expect(page.getByRole("status").filter({ hasText: "Safety check recorded" })).toBeVisible();
  await page.getByRole("button", { name: "Confirm lawful transport", exact: true }).click(); await expect(page.getByRole("status").filter({ hasText: "Lawful transport confirmation recorded" })).toBeVisible();
  const image = await sharp({ create: { width: 48, height: 32, channels: 3, background: "#227799" } }).png().toBuffer();
  await page.getByLabel("Private delivery proof image", { exact: true }).setInputFiles({ name: "disposable-synthetic-pod.png", mimeType: "image/png", buffer: image });
  const uploadedPromise = page.waitForResponse(response => response.url().endsWith("/delivery/proof") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Upload private delivery proof", exact: true }).click();
  const uploaded = await uploadedPromise; expect(uploaded.status(), await uploaded.text()).toBe(201); const proof = await uploaded.json(); expect(proof.evidenceReference).toMatch(/^dpod_/);
  await page.getByRole("button", { name: "Send OTP to Recipient", exact: true }).click();
  const sentPromise = page.waitForResponse(response => response.url().endsWith("/delivery/otp") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Send OTP Now", exact: true }).click();
  const sent = await sentPromise; expect(sent.status(), await sent.text()).toBe(200);
  expect(JSON.stringify(await sent.json())).not.toContain("plainCode"); const otpBody = sent.request().postDataJSON();
  const otp = (await deliveryControl(f.storeReference, "otp")).code as string;
  const completion = { ...await command(), otpCode: otp, recipientName: "Disposable synthetic recipient", driverNote: "Disposable synthetic offline POD; no physical delivery claim", evidenceReference: proof.evidenceReference, confirmDelivery: true };
  const beforeWrong = await deliveryControl(f.storeReference) as DeliverySnapshot;
  const wrong = await post("complete", { ...completion, operationId: crypto.randomUUID(), otpCode: otp === "000000" ? "111111" : "000000" });
  expect(wrong.status()).toBe(409);
  const rejectedOtp = await deliveryControl(f.storeReference) as DeliverySnapshot;
  expect(rejectedOtp.otps[0].attempts).toBe(beforeWrong.otps[0].attempts + 1);
  expect(rejectedOtp.otps[0].consumed).toBe(false); expect(rejectedOtp.order.status).toBe("IN_TRANSIT"); expect(rejectedOtp.pod).toBeNull();
  const beforeLocation = await deliveryControl(f.storeReference) as DeliverySnapshot;
  const missingLocation = await post("complete", completion); expect(missingLocation.status(), await missingLocation.text()).toBe(409); expect(await deliveryControl(f.storeReference)).toEqual(beforeLocation);
  await page.getByRole("button", { name: "Record Location", exact: true }).click();
  await expect(page.getByText("Location permission is required to record a location sample.", { exact: true })).toBeVisible(); expect((await deliveryControl(f.storeReference)).locations).toBe(0);
  await login(page, "e2e-handoff-driver-foreign@ktcouriers.local");
  expect((await post("otp", otpBody)).status()).toBe(409);
  expect((await page.request.get(`/api/private-media/${proof.mediaReference}`)).status()).toBe(403);
  const foreignUpload = await page.request.post(`${path}/delivery/proof`, { multipart: { assignmentVersion: String(beforeLocation.assignment.version), file: { name: "foreign.png", mimeType: "image/png", buffer: image } }, headers: { origin: new URL(page.url()).origin } }); expect(foreignUpload.status()).toBe(409);
  expect(await deliveryControl(f.storeReference)).toEqual(beforeLocation);
  expect((await page.request.get(messagesPath)).status()).toBe(404);
  await login(page, `e2e-handoff-driver-${suffix}@ktcouriers.local`); await page.goto(`/driver/assignments/${baseline.assignment.id}`);
  const destination = beforeLocation.syntheticDestination;
  if (!destination?.latitude || !destination.longitude) throw new Error("Reviewed disposable geocoded destination is required for synthetic DEVICE_GPS browser evidence.");
  await page.context().setGeolocation({ latitude: Number(destination.latitude), longitude: Number(destination.longitude), accuracy: 5 });
  await page.context().grantPermissions(["geolocation"]);
  await page.getByRole("button", { name: "Record Location", exact: true }).click(); await expect(page.getByRole("status").filter({ hasText: "Verified location recorded." })).toBeVisible();
  await login(page, `e2e-paystack-${suffix}@ktcouriers.local`);
  const liveTracking = await page.request.get(`/api/tracking/orders/${started.order.id}/location`);
  expect(liveTracking.status(), await liveTracking.text()).toBe(200);
  expect(await liveTracking.json()).toMatchObject({ data: { active: true, latestKnownLocation: { source: "DEVICE_GPS", validationStatus: "ACCEPTED", latitude: Math.round(Number(destination.latitude) * 100) / 100, longitude: Math.round(Number(destination.longitude) * 100) / 100 } } });
  await page.goto(`/account/orders/${started.order.id}`);
  await expect(page.getByText(/Courier: last report/)).toBeVisible({ timeout: 10_000 });
  const customerHistory = await page.request.get(messagesPath); expect(customerHistory.status()).toBe(200);
  expect((await customerHistory.json()).messages).toHaveLength(2);
  await login(page, `e2e-handoff-driver-${suffix}@ktcouriers.local`); await page.goto(`/driver/assignments/${baseline.assignment.id}`);
  const finalCommand = { ...completion, ...await command() };
  const results = await Promise.all([post("complete", finalCommand), post("complete", finalCommand)]); for (const completed of results) expect(completed.status(), await completed.text()).toBe(200);
  const final = await deliveryControl(f.storeReference) as DeliverySnapshot;
  expect(final.order.status).toBe("DELIVERED"); expect(final.assignment.status).toBe("COMPLETED"); expect(final.pod).toMatchObject({ method: "OTP", evidenceReference: proof.evidenceReference });
  expect(final.proof[0].usedAt).not.toBeNull(); expect(final.otps[0].consumed).toBe(true); expect(final.commands.filter(row => row.type === "DELIVERY_COMPLETE")).toHaveLength(1);
  expect((await post("complete", finalCommand)).status()).toBe(200); expect(await deliveryControl(f.storeReference)).toEqual(final);
  const store = await storeControl(f.storeReference); expect(store.deliveryBridgeStatus).toBe("DELIVERED"); expect(store.payment).toEqual(f.baseline.payment);
  await login(page, `e2e-paystack-${suffix}@ktcouriers.local`); await page.goto(`/account/orders/${started.order.id}`);
  await expect(page.locator("section").filter({ has: page.getByRole("heading", { name: "Current progress", exact: true }) }).getByText("Delivered", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Delivery confirmation", exact: true })).toBeVisible();
  const expiredTracking = await page.request.get(`/api/tracking/orders/${started.order.id}/location`);
  expect(expiredTracking.status()).toBe(403); expect(await expiredTracking.json()).toMatchObject({ error: "LOCATION_LIVE_SCOPE_EXPIRED" });
  await login(page, `e2e-handoff-driver-${suffix}@ktcouriers.local`); await page.goto(`/driver/assignments/${baseline.assignment.id}`);
  return { evidenceClass: "SYNTHETIC_BROWSER_DEVICE_GPS_AND_RASTER_NOT_T5", baseline, afterAttempt, beforeLocation, final, store, chat: { conversationId: conversation.id, persistedMessages: 2, exactReplay: true, changedPayloadRejected: true, foreignCustomerAndDriverDenied: true }, tracking: { activeProjection: "COARSENED_DEVICE_GPS", deliveredLiveScopeDenied: true } };
}
