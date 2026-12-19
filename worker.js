// worker.js - Cloudflare Workers (Discord Key System + Owner-Locked Key Setter)

const INTERACTION_PING = 1;
const INTERACTION_APPLICATION_COMMAND = 2;
const INTERACTION_MESSAGE_COMPONENT = 3;
const INTERACTION_MODAL_SUBMIT = 5;

const RESPONSE_PONG = 1;
const RESPONSE_CHANNEL_MESSAGE = 4;
const RESPONSE_MODAL = 9;

const COMPONENT_ACTION_ROW = 1;
const COMPONENT_BUTTON = 2;
const COMPONENT_TEXT_INPUT = 4;

const BUTTON_PRIMARY = 1;
const BUTTON_SECONDARY = 2;
const BUTTON_DANGER = 4;
const TEXT_INPUT_SHORT = 1;

const EPHEMERAL_FLAG = 64;

// KV未バインド時のフォールバック（再起動・別エッジで消える場合あり）
const memoryState = {
  ownerId: null,
  activeKey: null,
  verifiedUsers: new Set(),
  resetCounts: new Map(),
};

function hexToBytes(hex) {
  const clean = (hex || "").trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function verifyDiscordSignature(publicKeyHex, signatureHex, timestamp, rawBody) {
  if (!publicKeyHex || !signatureHex || !timestamp) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKeyHex),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const message = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify("Ed25519", key, hexToBytes(signatureHex), message);
  } catch {
    return false;
  }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function ephemeralText(content) {
  return jsonResponse({
    type: RESPONSE_CHANNEL_MESSAGE,
    data: { content, flags: EPHEMERAL_FLAG },
  });
}

function getScriptPayload(env) {
  return (
    env.SCRIPT_PAYLOAD ||
    `-- Protected Lua Loader\nloadstring(game:HttpGet("https://example.com/loader.lua"))()`
  );
}

async function getOwnerId(env) {
  if (env.AUTH_KV) {
    return await env.AUTH_KV.get("owner_id");
  }
  return memoryState.ownerId;
}

async function claimOwnerIfUnset(env, userId) {
  if (!userId) return null;
  const current = await getOwnerId(env);
  if (current) return current;
  if (env.AUTH_KV) {
    await env.AUTH_KV.put("owner_id", userId);
  } else {
    memoryState.ownerId = userId;
  }
  return userId;
}

async function getActiveKey(env) {
  if (env.AUTH_KV) {
    const k = await env.AUTH_KV.get("active_key");
    if (k) return k;
  } else if (memoryState.activeKey) {
    return memoryState.activeKey;
  }
  const fallback = (env.VALID_KEYS || "BANANA-KEY-2026")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)[0];
  return fallback || "BANANA-KEY-2026";
}

async function setActiveKey(env, newKey) {
  if (env.AUTH_KV) {
    await env.AUTH_KV.put("active_key", newKey);
  } else {
    memoryState.activeKey = newKey;
  }
}

async function isUserVerified(env, userId) {
  if (env.AUTH_KV) {
    return Boolean(await env.AUTH_KV.get(`verified:${userId}`));
  }
  return memoryState.verifiedUsers.has(userId);
}

async function setUserVerified(env, userId, keyUsed) {
  const record = JSON.stringify({ key: keyUsed, verifiedAt: new Date().toISOString() });
  if (env.AUTH_KV) {
    await env.AUTH_KV.put(`verified:${userId}`, record);
  } else {
    memoryState.verifiedUsers.add(userId);
  }
}

async function getResetCount(env, userId) {
  if (env.AUTH_KV) {
    return Number((await env.AUTH_KV.get(`resets:${userId}`)) || "0");
  }
  return memoryState.resetCounts.get(userId) || 0;
}

async function incrementResetCount(env, userId) {
  const next = (await getResetCount(env, userId)) + 1;
  if (env.AUTH_KV) {
    await env.AUTH_KV.put(`resets:${userId}`, String(next));
  } else {
    memoryState.resetCounts.set(userId, next);
  }
  return next;
}

function buildPanelEmbed() {
  return {
    title: "mvs2 premium",
    description: [
      "Get your key for **mvs2 premium** using the buttons below.",
      "",
      "**How to use**",
      "• **Redeem Key**: Redeem an existing key via modal",
      "• **Get Script**: Download / view the Lua script (key required)",
      "• **Mobile**: Get the script sent to your DMs (key required)",
      "• **Get Role**: Get your Discord role (if configured)",
      "• **Reset HWID**: Reset your hardware ID",
      "• **Get Stats**: View your key statistics",
      "",
      "**Provider**",
      "aa",
    ].join("\n"),
    color: 0xfacc15,
    footer: { text: "Key System | Owner-Locked" },
  };
}

function buildPanelComponents() {
  return [
    {
      type: COMPONENT_ACTION_ROW,
      components: [
        { type: COMPONENT_BUTTON, style: BUTTON_PRIMARY, label: "Redeem Key", custom_id: "btn_redeem_key" },
        { type: COMPONENT_BUTTON, style: BUTTON_SECONDARY, label: "Get Script", custom_id: "btn_get_script" },
        { type: COMPONENT_BUTTON, style: BUTTON_SECONDARY, label: "Mobile", custom_id: "btn_mobile_dm" },
      ],
    },
    {
      type: COMPONENT_ACTION_ROW,
      components: [
        { type: COMPONENT_BUTTON, style: BUTTON_SECONDARY, label: "Get Role", custom_id: "btn_get_role" },
        { type: COMPONENT_BUTTON, style: BUTTON_DANGER, label: "Reset HWID", custom_id: "btn_reset_hwid" },
        { type: COMPONENT_BUTTON, style: BUTTON_SECONDARY, label: "Get Stats", custom_id: "btn_get_stats" },
      ],
    },
  ];
}

function buildRedeemModal() {
  return {
    type: RESPONSE_MODAL,
    data: {
      custom_id: "modal_redeem_key",
      title: "Redeem Key",
      components: [
        {
          type: COMPONENT_ACTION_ROW,
          components: [
            {
              type: COMPONENT_TEXT_INPUT,
              custom_id: "input_key",
              label: "Enter your key",
              style: TEXT_INPUT_SHORT,
              placeholder: "キーを入力",
              required: true,
              min_length: 1,
              max_length: 128,
            },
          ],
        },
      ],
    },
  };
}

function buildSetKeyModal() {
  return {
    type: RESPONSE_MODAL,
    data: {
      custom_id: "modal_set_key",
      title: "Set Auth Key (Owner Only)",
      components: [
        {
          type: COMPONENT_ACTION_ROW,
          components: [
            {
              type: COMPONENT_TEXT_INPUT,
              custom_id: "input_new_key",
              label: "新しい認証キー",
              style: TEXT_INPUT_SHORT,
              placeholder: "例: MY-SECRET-KEY-01",
              required: true,
              min_length: 1,
              max_length: 128,
            },
          ],
        },
      ],
    },
  };
}

async function discordApi(env, path, method = "GET", body = null) {
  const res = await fetch(`https://discord.com/api/v10${path}`, {
    method,
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { ok: res.ok, status: res.status, data: json };
}

async function assignVerifiedRole(env, guildId, userId) {
  const targetGuild = guildId || env.GUILD_ID;
  const roleId = env.VERIFIED_ROLE_ID;
  if (!targetGuild || !roleId) {
    return { ok: false, message: "GUILD_ID または VERIFIED_ROLE_ID が未設定です。" };
  }
  const r = await discordApi(env, `/guilds/${targetGuild}/members/${userId}/roles/${roleId}`, "PUT");
  if (r.ok || r.status === 204) return { ok: true, message: "ロールを付与しました。" };
  return { ok: false, message: `ロール付与に失敗しました (${r.status})。` };
}

async function sendScriptDm(env, userId) {
  const dmChannel = await discordApi(env, "/users/@me/channels", "POST", { recipient_id: userId });
  if (!dmChannel.ok || !dmChannel.data?.id) {
    return { ok: false, message: "DMを開けませんでした。DM受信を許可してください。" };
  }
  const msg = await discordApi(env, `/channels/${dmChannel.data.id}/messages`, "POST", {
    content: `**Mobile Script Delivery**\n\`\`\`lua\n${getScriptPayload(env)}\n\`\`\``,
  });
  if (!msg.ok) return { ok: false, message: "DM送信に失敗しました。" };
  return { ok: true, message: "DMにスクリプトを送信しました。" };
}

async function handleSetupRequest(url, env) {
  const channelId = url.searchParams.get("channel");
  const starterId = url.searchParams.get("owner"); // 任意: 起動者IDを明示指定したい場合
  if (!channelId) {
    return jsonResponse({ error: "channel パラメータが必要です。例: /setup?channel=チャンネルID" }, 400);
  }
  if (!env.DISCORD_BOT_TOKEN) {
    return jsonResponse({ error: "DISCORD_BOT_TOKEN が未設定です。" }, 500);
  }
  if (starterId && !(await getOwnerId(env))) {
    await claimOwnerIfUnset(env, starterId);
  }
  const res = await discordApi(env, `/channels/${channelId}/messages`, "POST", {
    embeds: [buildPanelEmbed()],
    components: buildPanelComponents(),
  });
  return jsonResponse({ ok: res.ok, status: res.status, discord: res.data }, res.ok ? 200 : 500);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/setup") {
      return handleSetupRequest(url, env);
    }

    if (request.method !== "POST") {
      return new Response("Discord Key System Worker is running.", { status: 200 });
    }

    const rawBody = await request.text();
    const signature = request.headers.get("X-Signature-Ed25519") || "";
    const timestamp = request.headers.get("X-Signature-Timestamp") || "";

    if (!(await verifyDiscordSignature(env.DISCORD_PUBLIC_KEY, signature, timestamp, rawBody))) {
      return new Response("Invalid request signature", { status: 401 });
    }

    const interaction = JSON.parse(rawBody);
    const userId = interaction.member?.user?.id || interaction.user?.id || "";
    const guildId = interaction.guild_id || env.GUILD_ID || "";

    if (interaction.type === INTERACTION_PING) {
      return jsonResponse({ type: RESPONSE_PONG });
    }

    if (interaction.type === INTERACTION_APPLICATION_COMMAND) {
      const cmdName = interaction.data?.name || "";

      if (cmdName === "panel") {
        // まだ起動者（owner）が決まっていなければ、最初に /panel を起動した人をロック
        const ownerId = await claimOwnerIfUnset(env, userId);
        return jsonResponse({
          type: RESPONSE_CHANNEL_MESSAGE,
          data: {
            embeds: [buildPanelEmbed()],
            components: buildPanelComponents(),
          },
        });
      }

      if (cmdName === "setkey") {
        const ownerId = await getOwnerId(env);
        if (!ownerId) {
          await claimOwnerIfUnset(env, userId);
          return jsonResponse(buildSetKeyModal());
        }
        if (userId !== ownerId) {
          return ephemeralText("❌ このBotを起動した人以外はキーを変更できません。");
        }
        return jsonResponse(buildSetKeyModal());
      }

      return ephemeralText("不明なコマンドです。");
    }

    if (interaction.type === INTERACTION_MESSAGE_COMPONENT) {
      const customId = interaction.data?.custom_id || "";

      if (customId === "btn_redeem_key") {
        return jsonResponse(buildRedeemModal());
      }

      const verified = await isUserVerified(env, userId);

      if (customId === "btn_get_script") {
        if (!verified) {
          return ephemeralText("❌ キーが未認証です。先に **Redeem Key** から正しいキーを入力してください。");
        }
        return ephemeralText(`✅ 認証済みです。\n\`\`\`lua\n${getScriptPayload(env)}\n\`\`\``);
      }

      if (customId === "btn_mobile_dm") {
        if (!verified) {
          return ephemeralText("❌ キーが未認証です。先に **Redeem Key** から正しいキーを入力してください。");
        }
        const dmResult = await sendScriptDm(env, userId);
        return ephemeralText(dmResult.ok ? `✅ ${dmResult.message}` : `❌ ${dmResult.message}`);
      }

      if (customId === "btn_get_role") {
        if (!verified) {
          return ephemeralText("❌ キーが未認証です。先に **Redeem Key** から正しいキーを入力してください。");
        }
        const roleResult = await assignVerifiedRole(env, guildId, userId);
        return ephemeralText(roleResult.ok ? `✅ ${roleResult.message}` : `❌ ${roleResult.message}`);
      }

      if (customId === "btn_reset_hwid") {
        if (!verified) {
          return ephemeralText("❌ キーが未認証です。先に **Redeem Key** から正しいキーを入力してください。");
        }
        const count = await incrementResetCount(env, userId);
        return ephemeralText(`🔄 HWIDをリセットしました（累計: ${count}）。`);
      }

      if (customId === "btn_get_stats") {
        const resets = await getResetCount(env, userId);
        const ownerId = await getOwnerId(env);
        return ephemeralText(
          [
            "📊 **Key Statistics**",
            `• Status: ${verified ? "Verified ✅" : "Unverified ❌"}`,
            `• Owner Locked: ${ownerId === userId ? "Yes (You)" : "Yes"}`,
            `• HWID Resets: ${resets}`,
          ].join("\n")
        );
      }
    }

    if (interaction.type === INTERACTION_MODAL_SUBMIT) {
      const modalId = interaction.data?.custom_id || "";

      if (modalId === "modal_set_key") {
        const ownerId = await getOwnerId(env);
        if (ownerId && userId !== ownerId) {
          return ephemeralText("❌ このBotを起動した人以外はキーを変更できません。");
        }
        const newKey = interaction.data?.components?.[0]?.components?.[0]?.value?.trim() || "";
        if (!newKey) return ephemeralText("❌ 空のキーは設定できません。");
        await setActiveKey(env, newKey);
        return ephemeralText(`🔑 認証キーを更新しました（オーナー限定）。`);
      }

      if (modalId === "modal_redeem_key") {
        const inputVal = interaction.data?.components?.[0]?.components?.[0]?.value?.trim() || "";
        const activeKey = await getActiveKey(env);
        if (inputVal !== activeKey) {
          return ephemeralText("❌ キーが間違っています。正しいキーを入力してください。");
        }
        await setUserVerified(env, userId, inputVal);
        return ephemeralText("✅ キー認証成功！**Get Script** または **Mobile** から受け取れます。");
      }
    }

    return ephemeralText("処理できませんでした。");
  },
};
