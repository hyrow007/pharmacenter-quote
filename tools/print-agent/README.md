# Zebra print agent (Raspberry Pi)

The Zebra ZP 505 has no network port, so a Raspberry Pi next to it (USB)
runs `agent.py`. Anyone presses **Zebra** on a label at ship.pharmacenter.app;
the app queues a job (`shipping_print_jobs`); the agent polls
`/api/shipping/print-agent/next` with its key, prints the 4x6 PDF through
CUPS (ZPL driver, `drv:///sample.drv/zebra.ppd`, PageSize `w288h432`) and
reports to `/done`. The agent only connects out.

Set up a Pi:

1. Raspberry Pi OS Lite, on the office network (Ethernet preferred), Zebra on USB and on.
2. On the shipping page (admin): Zebra line -> **New agent key**. Copy it.
3. On the Pi: `curl -fsSL https://ship.pharmacenter.app/api/shipping/print-agent/install | sudo bash -s -- pca_...`
4. The Zebra line turns **online**. **Test print** sends a label.

Editing `agent.py` or `install.sh`: regenerate `src/app/shipping/_lib/printAgentFiles.ts`
(it embeds both as strings), e.g.

    python3 -c "import json;a=open('tools/print-agent/agent.py').read();i=open('tools/print-agent/install.sh').read();open('src/app/shipping/_lib/printAgentFiles.ts','w').write('// GENERATED from tools/print-agent/{agent.py,install.sh}\nexport const AGENT_PY = %s;\nexport const INSTALL_SH = %s;\n'%(json.dumps(a),json.dumps(i)))"
