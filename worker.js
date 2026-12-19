function hexToBytes(hex) {
  const clean = (hex || "").trim();
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function verifyDiscordRequest(request, publicKeyHex) {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  if (!signature || !timestamp) return { ok: false, rawBody: "" };

  const rawBody = await request.text();
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKeyHex),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const message = new TextEncoder().encode(timestamp + rawBody);
    const ok = await crypto.subtle.verify(
      "Ed25519",
      key,
      hexToBytes(signature),
      message
    );
    return { ok, rawBody };
  } catch {
    return { ok: false, rawBody };
  }
}

const memoryStore = {
  key: null,
  tier: "standard",
  ownerId: null,
  expiresAt: null,
  maxUses: null,
  uses: 0,
  verifiedUsers: [],
  userMeta: {},
  auditLogs: [],
};

async function getStoredConfig(env) {
  if (env.KEY_KV) {
    const raw = await env.KEY_KV.get("auth_config_v3");
    if (raw) {
      const p = JSON.parse(raw);
      return {
        key: p.key || null,
        tier: p.tier || "standard",
        ownerId: p.ownerId || null,
        expiresAt: p.expiresAt || null,
        maxUses: p.maxUses ?? null,
        uses: p.uses || 0,
        verifiedUsers: Array.isArray(p.verifiedUsers) ? p.verifiedUsers : [],
        userMeta: p.userMeta || {},
        auditLogs: Array.isArray(p.auditLogs) ? p.auditLogs : [],
      };
    }
  }
  return {
    ...memoryStore,
    verifiedUsers: [...memoryStore.verifiedUsers],
    userMeta: { ...memoryStore.userMeta },
    auditLogs: [...memoryStore.auditLogs],
  };
}

async function saveStoredConfig(env, cfg) {
  memoryStore.key = cfg.key;
  memoryStore.tier = cfg.tier;
  memoryStore.ownerId = cfg.ownerId;
  memoryStore.expiresAt = cfg.expiresAt;
  memoryStore.maxUses = cfg.maxUses;
  memoryStore.uses = cfg.uses;
  memoryStore.verifiedUsers = [...(cfg.verifiedUsers || [])];
  memoryStore.userMeta = { ...(cfg.userMeta || {}) };
  memoryStore.auditLogs = [...(cfg.auditLogs || [])].slice(-30);

  if (env.KEY_KV) {
    await env.KEY_KV.put("auth_config_v3", JSON.stringify({
      ...cfg,
      auditLogs: memoryStore.auditLogs,
    }));
  }
}

function pushAudit(cfg, event, detail) {
  cfg.auditLogs = [...(cfg.auditLogs || []), { at: new Date().toISOString(), event, detail }].slice(-30);
}

async function sendWebhookLog(env, title, description, color = 0x3b82f6) {
  const url = env.WEBHOOK_LOG_URL;
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{ title, description, color, timestamp: new Date().toISOString() }],
      }),
    });
  } catch {
    // ログ送信失敗時は本体処理を止めない
  }
}

function generateRandomKey(prefix = "KEY") {
  const arr = new Uint8Array(6);
  crypto.getRandomValues(arr);
  const code = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `${prefix}-${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
}

function getUserId(interaction) {
  return interaction.member?.user?.id || interaction.user?.id || "";
}

function isGuildOwnerOrAdmin(interaction, cfg) {
  const userId = getUserId(interaction);
  if (!userId) return false;
  if (cfg.ownerId && cfg.ownerId !== userId) return false;
  const perms = BigInt(interaction.member?.permissions || "0");
  const ADMINISTRATOR = 1n << 3n;
  const MANAGE_GUILD = 1n << 5n;
  return (perms & ADMINISTRATOR) !== 0n || (perms & MANAGE_GUILD) !== 0n || cfg.ownerId === userId;
}

function isKeyExpired(cfg) {
  return Boolean(cfg.expiresAt && Date.now() > cfg.expiresAt);
}

function isKeyExhausted(cfg) {
  return Boolean(cfg.maxUses !== null && cfg.maxUses !== undefined && cfg.uses >= cfg.maxUses);
}

function getOptionValue(interaction, name) {
  return interaction.data?.options?.find((o) => o.name === name)?.value;
}

function ephemeralText(content) {
  return Response.json({ type: 4, data: { content, flags: 64 } });
}

function buildPanelMessage(env, cfg) {
  const title = env.PANEL_TITLE || "Verification & Distribution Hub";
  const desc =
    env.PANEL_DESC ||
    "キー認証後にスクリプト配布・モバイル案内・ロール付与が利用できます。";
  const expText = cfg.expiresAt ? `<t:${Math.floor(cfg.expiresAt / 1000)}:R>` : "無期限";
  const useText = cfg.maxUses ? `${cfg.uses}/${cfg.maxUses}` : `${cfg.uses}/∞`;

  return {
    type: 4,
    data: {
      embeds: [
        {
          title,
          description: desc,
          color: 0x0f172a,
          fields: [
            { name: "Key Status", value: cfg.key ? `Active (${cfg.tier})` : "未設定", inline: true },
            { name: "Expires", value: expText, inline: true },
            { name: "Usage", value: useText, inline: true },
          ],
        },
      ],
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: "Get Script", custom_id: "btn_get_script" },
            { type: 2, style: 2, label: "Mobile", custom_id: "btn_mobile" },
            { type: 2, style: 3, label: "Get Role", custom_id: "btn_get_role" },
            { type: 2, style: 4, label: "My Status", custom_id: "btn_status" },
          ],
        },
        {
          type: 1,
          components: [
            { type: 2, style: 2, label: "Info / Guide", custom_id: "btn_info" },
            { type: 2, style: 2, label: "Re-Verify", custom_id: "btn_reverify" },
          ],
        },
      ],
    },
  };
}

function buildKeyModal(targetAction) {
  return {
    type: 9,
    data: {
      custom_id: `modal_key:${targetAction}`,
      title: "Access Key Verification",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "input_key",
              label: "Enter Key",
              style: 1,
              placeholder: "KEY-XXXX-XXXX-XXXX",
              required: true,
              max_length: 128,
            },
          ],
        },
      ],
    },
  };
}

async function assignVerifiedRole(env, interaction) {
  const guildId = interaction.guild_id || env.GUILD_ID;
  const roleId = env.VERIFIED_ROLE_ID;
  const token = env.DISCORD_BOT_TOKEN;
  const userId = getUserId(interaction);

  if (!guildId || !roleId || !token || !userId) {
    return { ok: false, reason: "GUILD_ID / VERIFIED_ROLE_ID / DISCORD_BOT_TOKEN が未設定です。" };
  }

  const res = await fetch(
    `https://discord.com/api/v10/guilds/${guildId}/members/${userId}/roles/${roleId}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
      },
    }
  );

  if (!res.ok) {
    const text = await res.text();
    return { ok: false, reason: `ロール付与失敗 (${res.status}): ${text}` };
  }
  return { ok: true };
}

function buildDistributionText(env, action, roleResult, workerOrigin) {
  const rawTokenParam = env.RAW_TOKEN ? `?token=${encodeURIComponent(env.RAW_TOKEN)}` : "";
  const defaultScriptRaw = `${workerOrigin}/raw/script${rawTokenParam}`;
  const defaultMobileRaw = `${workerOrigin}/raw/mobile${rawTokenParam}`;

  const scriptCode =
    env.SCRIPT_LOADSTRING || `loadstring(game:HttpGet("${defaultScriptRaw}"))()`;
  const mobileCode =
    env.MOBILE_LOADSTRING || `loadstring(game:HttpGet("${defaultMobileRaw}"))()`;
  const guideUrl = env.GUIDE_URL ? `\nガイド: ${env.GUIDE_URL}` : "";

  if (action === "btn_get_script") {
    return `認証完了: Script 配布\n\`\`\`lua\n${scriptCode}\n\`\`\`` + guideUrl;
  }
  if (action === "btn_mobile") {
    return `認証完了: Mobile 配布\n\`\`\`lua\n${mobileCode}\n\`\`\`` + guideUrl;
  }
  if (action === "btn_get_role") {
    return roleResult?.ok
      ? `認証完了: ロールを付与しました。${guideUrl}`
      : `認証は通りましたがロール付与に失敗しました: ${roleResult?.reason || "unknown"}`;
  }
  return "認証完了。";
}

function isBrowserRequest(request) {
  const ua = (request.headers.get("user-agent") || "").toLowerCase();
  const accept = (request.headers.get("accept") || "").toLowerCase();
  if (accept.includes("text/html")) return true;
  return ["mozilla/", "chrome/", "safari/", "firefox/", "edg/"].some((k) => ua.includes(k));
}

function handleRawRoute(request, env, path) {
  const url = new URL(request.url);
  if (env.RAW_TOKEN && url.searchParams.get("token") !== env.RAW_TOKEN) {
    return new Response("Forbidden", { status: 403 });
  }

  if (isBrowserRequest(request)) {
    const html = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Access Guard</title>
<style>body{background:#0b0f19;color:#e2e8f0;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}.card{max-width:420px;padding:24px;border:1px solid #334155;border-radius:14px;background:#111827}</style></head>
<body><div class="card"><h2>Browser Access Blocked</h2><p>このエンドポイントはスクリプト実行クライアント専用です。</p></div></body></html>`;
    return new Response(html, { status: 403, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  const body =
    path === "/raw/mobile"
      ? env.RAW_MOBILE_LUA || 'print("Mobile script ready")'
      : env.RAW_SCRIPT_LUA || 'print("Desktop script ready")';

  return new Response(body, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/raw/script" || url.pathname === "/raw/mobile") {
      return handleRawRoute(request, env, url.pathname);
    }

    if (request.method !== "POST") {
      return new Response("OK", { status: 200 });
    }

    const publicKey = env.DISCORD_PUBLIC_KEY;
    if (!publicKey) {
      return new Response("Missing DISCORD_PUBLIC_KEY", { status: 500 });
    }

    const { ok, rawBody } = await verifyDiscordRequest(request, publicKey);
    if (!ok) {
      return new Response("Invalid request signature", { status: 401 });
    }

    let interaction;
    try {
      interaction = JSON.parse(rawBody);
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    if (interaction.type === 1) {
      return Response.json({ type: 1 });
    }

    const cfg = await getStoredConfig(env);
    const userId = getUserId(interaction);

    if (interaction.type === 2) {
      const name = interaction.data?.name;

      if (name === "setkey" || name === "genkey") {
        if (!isGuildOwnerOrAdmin(interaction, cfg)) {
          return ephemeralText("このコマンドはオーナー/管理者のみ実行できます。");
        }
        const rawKey = name === "genkey"
          ? generateRandomKey(String(getOptionValue(interaction, "prefix") || "HUB").toUpperCase())
          : String(getOptionValue(interaction, "key") || "").trim();

        if (!rawKey) return ephemeralText("key を指定してください。");

        const hours = Number(getOptionValue(interaction, "hours") || 0);
        const maxUsesRaw = getOptionValue(interaction, "max_uses");
        const tier = String(getOptionValue(interaction, "tier") || "standard");

        cfg.key = rawKey;
        cfg.tier = tier;
        if (!cfg.ownerId) cfg.ownerId = userId;
        cfg.expiresAt = hours > 0 ? Date.now() + hours * 3600 * 1000 : null;
        cfg.maxUses = maxUsesRaw && Number(maxUsesRaw) > 0 ? Number(maxUsesRaw) : null;
        cfg.uses = 0;

        pushAudit(cfg, name, `by=${userId} tier=${tier}`);
        await saveStoredConfig(env, cfg);
        await sendWebhookLog(env, "Key Updated", `Command: /${name}\nBy: <@${userId}>\nTier: ${tier}`);

        const expText = cfg.expiresAt ? `<t:${Math.floor(cfg.expiresAt / 1000)}:R>` : "無期限";
        const useText = cfg.maxUses ? `${cfg.maxUses}回` : "無制限";
        return ephemeralText(
          `鍵を設定しました: \`${rawKey}\`\n種別: ${tier} / 有効期限: ${expText} / 上限: ${useText}`
        );
      }

      if (name === "panel" || name === "setup") {
        return Response.json(buildPanelMessage(env, cfg));
      }

      if (name === "status") {
        const expText = cfg.expiresAt ? `<t:${Math.floor(cfg.expiresAt / 1000)}:R>` : "無期限";
        const useText = cfg.maxUses ? `${cfg.uses}/${cfg.maxUses}` : `${cfg.uses}/∞`;
        const recentLogs = (cfg.auditLogs || [])
          .slice(-5)
          .map((l) => `• ${l.event} (${l.detail})`)
          .join("\n") || "なし";

        return ephemeralText(
          [
            `鍵状態: ${cfg.key ? `設定済み (${cfg.tier})` : "未設定"}`,
            `オーナー: ${cfg.ownerId ? `<@${cfg.ownerId}>` : "未ロック"}`,
            `有効期限: ${expText}`,
            `利用数: ${useText}`,
            `認証済み人数: ${cfg.verifiedUsers.length}`,
            `直近ログ:\n${recentLogs}`,
          ].join("\n")
        );
      }

      if (name === "revoke") {
        if (!isGuildOwnerOrAdmin(interaction, cfg)) {
          return ephemeralText("このコマンドはオーナー/管理者のみ実行できます。");
        }
        const targetId = String(getOptionValue(interaction, "user_id") || "").trim();
        if (!targetId) return ephemeralText("user_id を指定してください。");
        cfg.verifiedUsers = cfg.verifiedUsers.filter((id) => id !== targetId);
        pushAudit(cfg, "revoke", `target=${targetId} by=${userId}`);
        await saveStoredConfig(env, cfg);
        return ephemeralText(`<@${targetId}> の認証を解除しました。`);
      }

      if (name === "resetkey") {
        if (!isGuildOwnerOrAdmin(interaction, cfg)) {
          return ephemeralText("このコマンドはオーナー/管理者のみ実行できます。");
        }
        cfg.key = null;
        cfg.expiresAt = null;
        cfg.maxUses = null;
        cfg.uses = 0;
        pushAudit(cfg, "resetkey", `by=${userId}`);
        await saveStoredConfig(env, cfg);
        await sendWebhookLog(env, "Key Reset", `By: <@${userId}>`, 0xef4444);
        return ephemeralText("鍵をリセットしました。");
      }

      return ephemeralText("不明なコマンドです。");
    }

    if (interaction.type === 3) {
      const customId = interaction.data?.custom_id || "";

      if (customId === "btn_info") {
        return ephemeralText(
          [
            "1. 配布ボタン（Get Script / Mobile / Get Role）を押す",
            "2. オーナーから受け取ったキーをモーダルに入力",
            "3. 認証完了後、案内またはロールが付与されます",
            env.GUIDE_URL ? `ガイド: ${env.GUIDE_URL}` : "",
          ]
            .filter(Boolean)
            .join("\n")
        );
      }

      if (customId === "btn_status") {
        const verified = cfg.verifiedUsers.includes(userId);
        const info = cfg.userMeta?.[userId];
        return ephemeralText(
          verified
            ? `認証済みです（初回: ${info?.at || "不明"} / 最終操作: ${info?.lastAction || "-"}）。`
            : "未認証です。配布ボタンを押してキーを入力してください。"
        );
      }

      if (customId === "btn_reverify") {
        if (!cfg.key) return ephemeralText("まだ鍵が設定されていません。");
        return Response.json(buildKeyModal("btn_get_role"));
      }

      if (
        customId === "btn_get_script" ||
        customId === "btn_mobile" ||
        customId === "btn_get_role"
      ) {
        if (!cfg.key) {
          return ephemeralText("まだ鍵が設定されていません。オーナーが /setkey または /genkey を実行してください。");
        }
        if (isKeyExpired(cfg)) {
          return ephemeralText("この鍵は有効期限切れです。");
        }
        if (cfg.verifiedUsers.includes(userId)) {
          const roleResult = customId === "btn_get_role" ? await assignVerifiedRole(env, interaction) : null;
          return ephemeralText(buildDistributionText(env, customId, roleResult, url.origin));
        }
        if (isKeyExhausted(cfg)) {
          return ephemeralText("この鍵の利用上限に達しています。");
        }
        return Response.json(buildKeyModal(customId));
      }
    }

    if (interaction.type === 5) {
      const customId = interaction.data?.custom_id || "";
      if (customId.startsWith("modal_key:")) {
        const targetAction = customId.split(":")[1] || "btn_get_role";
        const submittedKey =
          interaction.data?.components?.[0]?.components?.[0]?.value?.trim() || "";

        if (!cfg.key || submittedKey !== cfg.key) {
          pushAudit(cfg, "auth_fail", `user=${userId} action=${targetAction}`);
          await saveStoredConfig(env, cfg);
          await sendWebhookLog(env, "Auth Failed", `User: <@${userId}>\nAction: ${targetAction}`, 0xf59e0b);
          return ephemeralText("鍵が正しくありません。");
        }
        if (isKeyExpired(cfg)) {
          return ephemeralText("この鍵は有効期限切れです。");
        }
        if (!cfg.verifiedUsers.includes(userId) && isKeyExhausted(cfg)) {
          return ephemeralText("この鍵の利用上限に達しています。");
        }

        if (!cfg.verifiedUsers.includes(userId)) {
          cfg.verifiedUsers.push(userId);
          cfg.uses += 1;
        }
        cfg.userMeta[userId] = {
          at: cfg.userMeta[userId]?.at || new Date().toISOString(),
          lastAction: targetAction,
        };
        pushAudit(cfg, "auth_ok", `user=${userId} action=${targetAction}`);
        await saveStoredConfig(env, cfg);
        await sendWebhookLog(env, "Auth Success", `User: <@${userId}>\nAction: ${targetAction}`, 0x10b981);

        const roleResult = targetAction === "btn_get_role" ? await assignVerifiedRole(env, interaction) : null;
        return ephemeralText(buildDistributionText(env, targetAction, roleResult, url.origin));
      }
    }

    return ephemeralText("処理できないインタラクションです。");
  },
};
