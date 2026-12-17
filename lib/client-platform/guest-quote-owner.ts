import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";

/** Keep anonymous quote identity independent of pricing and payment services. */
const COOKIE = "kt_public_quote";
export async function guestQuoteOwner(create = false) {
  const jar = await cookies();
  let token = jar.get(COOKIE)?.value;
  if (!token || !/^[a-f0-9]{64}$/.test(token)) {
    if (!create) return null;
    token = randomBytes(32).toString("hex");
    jar.set(COOKIE, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production" && process.env.USE_HOST_COOKIE !== "false",
      sameSite: "lax",
      maxAge: 86400,
      path: "/",
    });
  }
  return `guest:${createHash("sha256").update(token).digest("hex")}`;
}
