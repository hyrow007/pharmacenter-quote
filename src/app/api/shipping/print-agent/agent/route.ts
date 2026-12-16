// The print agent's code, for install.sh on the Raspberry Pi. Public: no secrets.
import { AGENT_PY } from "@/app/shipping/_lib/printAgentFiles";
export const dynamic = "force-static";
export function GET() {
  return new Response(AGENT_PY, { headers: { "content-type": "text/x-python; charset=utf-8" } });
}
