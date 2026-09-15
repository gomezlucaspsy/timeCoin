import { neon } from "@neondatabase/serverless";

export async function GET() {
  try {
    const sql = neon(process.env.DATABASE_URL!);
    await sql`SELECT 1`;
    return Response.json({ status: "ok", db: "connected" });
  } catch (error) {
    console.error("Health check DB error:", error);
    return Response.json({ status: "error", db: "unreachable" }, { status: 503 });
  }
}
