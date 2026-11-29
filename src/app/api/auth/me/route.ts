import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth";
import { getStorageMode } from "@/lib/db";

export async function GET() {
  const user = await getAuthenticatedUser();
  return NextResponse.json({
    user,
    storageMode: getStorageMode(),
    isRenderCloud: Boolean(process.env.RENDER),
  });
}
