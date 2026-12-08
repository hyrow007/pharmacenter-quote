"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { makeT, type Lang } from "@/lib/i18n/dict";

// The issue chat. Two jobs, one component.
//
// On the register (no issueId) it is the INTAKE: you describe what went wrong
// on a run and it opens the issue against the right part. The thread exists
// before the issue does -- the browser mints a thread id, the messages hang
// off it, and the moment the assistant opens an issue the server stamps the
// whole thread with the new issue id and we navigate to its page, carrying
// the conversation with us.
//
// On an issue's page (issueId set) it is the discussion: notes, edits, and
// the resolution.

type Msg = {
  id: string;
  role: "user" | "assistant";
  content: string;
  author_email: string;
  author_name: string | null;
  created_at: string;
  pending?: boolean;
};

type Action = {
  id: string;
  kind:
    | "opened"
    | "edited"
    | "note"
    | "resolved"
    | "reopened"
    | "part_added"
    | "part_removed"
    | "customer_added"
    | "customer_removed";
  status: "applied" | "failed";
  summary: string;
};

function fmtTime(iso: string, lang: Lang): string {
  return new Date(iso).toLocaleString(lang === "es" ? "es" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function IssueChat({
  issueId = null,
  lang,
  me,
  suggestions = [],
}: {
  issueId?: string | null;
  lang: Lang;
  me: string;
  suggestions?: string[];
}) {
  const t = makeT(lang);
  const router = useRouter();
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [actions, setActions] = useState<Action[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(!issueId);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Minted once per mount. On an issue page the server picks the issue's own
  // thread instead, so this is only load-bearing for a fresh intake.
  const threadRef = useRef<string>("");
  if (!threadRef.current) {
    threadRef.current =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-0000-4000-8000-000000000000`;
  }

  useEffect(() => {
    if (!issueId) return;
    let alive = true;
    void (async () => {
      try {
        const res = await fetch(`/api/issues/chat?issueId=${issueId}`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; messages?: Msg[] };
        if (alive && json.ok) setMsgs(json.messages ?? []);
      } catch {
        /* an empty thread is a fine fallback */
      } finally {
        if (alive) setLoaded(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [issueId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs, actions, status]);

  const send = useCallback(
    async (text: string) => {
      const body = text.trim();
      if (!body || busy) return;
      setBusy(true);
      setInput("");
      const localId = `local-${Date.now()}`;
      setMsgs((m) => [
        ...m,
        {
          id: localId,
          role: "user",
          content: body,
          author_email: me,
          author_name: null,
          created_at: new Date().toISOString(),
        },
      ]);
      const replyId = `${localId}-r`;
      let reply = "";
      let navigateTo: string | null = null;
      try {
        const res = await fetch("/api/issues/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            message: body,
            lang,
            issueId: issueId ?? undefined,
            threadId: threadRef.current,
          }),
        });
        if (!res.ok || !res.body) throw new Error(`http ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            let ev: Record<string, unknown>;
            try {
              ev = JSON.parse(line) as Record<string, unknown>;
            } catch {
              continue;
            }
            if (ev.t === "text") {
              reply += String(ev.d ?? "");
              setStatus(null);
              setMsgs((m) => {
                const next = [...m];
                const i = next.findIndex((x) => x.id === replyId);
                const row: Msg = {
                  id: replyId,
                  role: "assistant",
                  content: reply,
                  author_email: me,
                  author_name: null,
                  created_at: new Date().toISOString(),
                  pending: true,
                };
                if (i >= 0) next[i] = row;
                else next.push(row);
                return next;
              });
            } else if (ev.t === "status") {
              setStatus(String(ev.label ?? ""));
            } else if (ev.t === "action") {
              const a = ev.action as Action;
              setActions((prev) => [...prev, a]);
            } else if (ev.t === "issue") {
              navigateTo = `/issues/${String(ev.id)}`;
            } else if (ev.t === "error") {
              reply += String(ev.d ?? "");
            }
          }
        }
      } catch (err) {
        const note = `(${err instanceof Error ? err.message : String(err)})`;
        setMsgs((m) => [
          ...m,
          {
            id: `${replyId}-err`,
            role: "assistant",
            content: note,
            author_email: me,
            author_name: null,
            created_at: new Date().toISOString(),
          },
        ]);
      } finally {
        setStatus(null);
        setBusy(false);
        if (navigateTo) {
          // The issue now exists and owns this conversation. Its page loads
          // the same thread back from the server.
          router.push(navigateTo);
        } else if (actions.length || issueId) {
          router.refresh();
        }
      }
    },
    [busy, issueId, lang, me, router, actions.length],
  );

  const line = "1px solid var(--stone-2, #efe9da)";

  return (
    <div
      style={{
        border: line,
        borderRadius: 14,
        background: "#fff",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      <div
        ref={scrollRef}
        style={{
          maxHeight: 420,
          minHeight: msgs.length ? 160 : 0,
          overflowY: "auto",
          padding: msgs.length || !loaded ? "14px 16px" : 0,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {msgs.map((m) => {
          const isUser = m.role === "user";
          const mine = isUser && m.author_email === me;
          return (
            <div
              key={m.id}
              style={{ alignSelf: isUser ? "flex-end" : "stretch", maxWidth: isUser ? "86%" : "100%" }}
            >
              <div
                style={{
                  fontSize: 10.5,
                  color: "var(--ink-3, #8a9498)",
                  marginBottom: 2,
                  textAlign: isUser ? "right" : "left",
                }}
              >
                {isUser ? (mine ? t("soChatYou") : (m.author_name ?? m.author_email)) : "✦"} ·{" "}
                {fmtTime(m.created_at, lang)}
              </div>
              <div
                style={{
                  whiteSpace: "pre-wrap",
                  fontSize: 13.5,
                  lineHeight: 1.55,
                  color: "var(--ink-1, #1f2a2d)",
                  padding: isUser ? "8px 12px" : "2px 0",
                  borderRadius: 12,
                  background: isUser ? (mine ? "#e6f1f3" : "#f1efe8") : "transparent",
                }}
              >
                {m.content}
              </div>
            </div>
          );
        })}

        {actions.map((a) => (
          <div
            key={a.id}
            style={{
              fontSize: 11.5,
              fontWeight: 700,
              color: a.status === "failed" ? "#8b2f2f" : "#1d6c7b",
              border: line,
              borderRadius: 10,
              padding: "6px 10px",
              background: a.status === "failed" ? "#fbf2f2" : "#f2f8f9",
            }}
          >
            {a.status === "failed" ? "⚠ " : "✓ "}
            {a.summary}
          </div>
        ))}

        {status ? (
          <div style={{ fontSize: 11.5, color: "var(--ink-3, #8a9498)" }}>{status}</div>
        ) : null}
      </div>

      {!msgs.length && suggestions.length ? (
        <div
          style={{
            padding: "12px 16px 0",
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          {suggestions.map((s) => (
            <button
              key={s}
              type="button"
              disabled={busy}
              onClick={() => void send(s)}
              style={{
                border: line,
                background: "#fff",
                color: "var(--teal-700, #1d6c7b)",
                borderRadius: 999,
                padding: "6px 12px",
                fontSize: 12,
                fontWeight: 600,
                cursor: busy ? "default" : "pointer",
              }}
            >
              {s}
            </button>
          ))}
        </div>
      ) : null}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
        style={{ display: "flex", gap: 8, padding: 12, alignItems: "flex-end" }}
      >
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(input);
            }
          }}
          rows={2}
          placeholder={issueId ? t("issueChatPlaceholder") : t("issueIntakePlaceholder")}
          style={{
            flex: 1,
            resize: "vertical",
            border: line,
            borderRadius: 10,
            padding: "10px 12px",
            fontSize: 13.5,
            lineHeight: 1.5,
            fontFamily: "inherit",
            color: "var(--ink-1, #1f2a2d)",
          }}
        />
        <button
          type="submit"
          disabled={busy || !input.trim()}
          style={{
            border: "1px solid var(--teal-700, #1d6c7b)",
            background: busy || !input.trim() ? "#f1efe8" : "var(--teal-700, #1d6c7b)",
            color: busy || !input.trim() ? "var(--ink-3, #8a9498)" : "#fff",
            borderRadius: 10,
            padding: "10px 16px",
            fontSize: 13,
            fontWeight: 700,
            cursor: busy || !input.trim() ? "default" : "pointer",
          }}
        >
          {busy ? t("issueChatSending") : t("issueChatSend")}
        </button>
      </form>
    </div>
  );
}
