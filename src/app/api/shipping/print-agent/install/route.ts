// The Raspberry Pi setup script: curl ... | sudo bash -s -- <AGENT_KEY>. Public: no secrets.
import { INSTALL_SH } from "@/app/shipping/_lib/printAgentFiles";
export const dynamic = "force-static";
export function GET() {
  return new Response(INSTALL_SH, { headers: { "content-type": "text/x-shellscript; charset=utf-8" } });
}
