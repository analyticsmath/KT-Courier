import { NextResponse } from "next/server";
import { effectiveParcelHandlingPolicy, publicParcelHandlingPolicy, allowSyntheticParcelPolicyFixture } from "@/lib/services/parcel-handling.service";
export async function GET() {
  try {
    const policy = await effectiveParcelHandlingPolicy();
    return NextResponse.json({ policy: policy ? publicParcelHandlingPolicy(policy) : null, ...(!policy && allowSyntheticParcelPolicyFixture() ? { syntheticFixture: true } : {}) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Package handling rules could not be loaded. Please retry." }, { status: 503 });
  }
}
