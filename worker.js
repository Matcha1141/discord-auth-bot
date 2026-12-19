const INTERACTION_PING = 1;
const INTERACTION_MESSAGE_COMPONENT = 3;
const RESPONSE_PONG = 1;
const RESPONSE_CHANNEL_MESSAGE = 4;
const RESPONSE_UPDATE_MESSAGE = 7;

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
  const key = await crypto.subtle.importKey(
    "raw",
    hexToBytes(publicKeyHex),
    { name: "Ed25519" },
    false,
    ["verify"]
  );
  const encoder = new TextEncoder();
  const message = encoder.encode(timestamp + rawBody);
  return crypto.subtle.verify("Ed25519", key, hexToBytes(signatureHex), message);
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

async function postVerifyPanel(env, channelId) {
  const url = `https://discord.com/api/v10/channels/${channelId}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      embeds: [
        {
          title: "認証パネル",
          description: "下のボタンを押すと認証ロールが付与されます。",
          color: 0x2b2d31,
        },
      ],
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: "認証する",
              custom_id: "verify_role",
            },
          ],
        },
      ],
    }),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, body: text };
}

async function assignVerifiedRole(env, userId) {
  const guildId = env.GUILD_ID;
  const roleId = env.VERIFIED_ROLE_ID;
  const url = `https://discord.com/api/v10/guilds/${guildId}/members/${userId}/roles/${roleId}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
  });
  return { ok: res.ok, status: res.status };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/setup") {
      const channelId = url.searchParams.get("channel");
      if (!channelId) {
        return new Response("channel クエリが必要です（例: /setup?channel=1234567890）", {
          status: 400,
        });
      }
      const result = await postVerifyPanel(env, channelId);
      return new Response(
        result.ok ? "認証パネルを投稿しました。" : `投稿失敗 (${result.status}): ${result.body}`,
        { status: result.ok ? 200 : 500 }
      );
    }

    if (request.method !== "POST") {
      return new Response("Discord Verification Worker is running.", { status: 200 });
    }

    const rawBody = await request.text();
    const signature = request.headers.get("X-Signature-Ed25519");
    const timestamp = request.headers.get("X-Signature-Timestamp");

    let valid = false;
    try {
      valid = await verifyDiscordSignature(env.DISCORD_PUBLIC_KEY, signature, timestamp, rawBody);
    } catch {
      valid = false;
    }

    if (!valid) {
      return new Response("Invalid request signature", { status: 401 });
    }

    const interaction = JSON.parse(rawBody);

    if (interaction.type === INTERACTION_PING) {
      return jsonResponse({ type: RESPONSE_PONG });
    }

    if (
      interaction.type === INTERACTION_MESSAGE_COMPONENT &&
      interaction.data?.custom_id === "verify_role"
    ) {
      const userId = interaction.member?.user?.id || interaction.user?.id;
      if (!userId) {
        return jsonResponse({
          type: RESPONSE_CHANNEL_MESSAGE,
          data: { content: "ユーザー情報を取得できませんでした。", flags: 64 },
        });
      }

      const roleResult = await assignVerifiedRole(env, userId);
      const message = roleResult.ok
        ? "認証が完了し、ロールを付与しました。"
        : `ロール付与に失敗しました（HTTP ${roleResult.status}）。Botの権限とロール順位を確認してください。`;

      return jsonResponse({
        type: RESPONSE_CHANNEL_MESSAGE,
        data: { content: message, flags: 64 },
      });
    }

    return jsonResponse({ type: RESPONSE_UPDATE_MESSAGE });
  },
};

