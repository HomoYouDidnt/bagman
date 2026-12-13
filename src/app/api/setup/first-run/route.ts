import { NextResponse } from "next/server";

// What the login page needs before anyone signs in: whether "Skip login" works here (development, with DEV_LOGIN_EMAIL set).
export async function GET() {
  return NextResponse.json({ devLogin: process.env.NODE_ENV !== "production" && !!process.env.DEV_LOGIN_EMAIL });
}
