
import { createConnection } from "mysql2/promise";

const ALLOWED_ORIGIN = "https://site-yunextpt.joaopcm1999.workers.dev";

const SERVER_NAME = "YuNextPT";
const API_NAME = "yunextpt-api";
const WORKER_NAME = "yunextptapi2";
const WORKER_URL = "https://yunextptapi2.joaopcm1999.workers.dev";
const PRODUCT = "VIP";
const PRICE = "6.00";
const CURRENCY = "EUR";
const VERSION = "YUNEXTPT-2026-12-31-08";

function getHeaders(request) {
  const origin = request.headers.get("Origin");

  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN ? ALLOWED_ORIGIN : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function reply(data, status = 200, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: getHeaders(request)
  });
}

function validNick(nick) {
  return typeof nick === "string" && /^[a-zA-Z0-9_]{3,16}$/.test(nick);
}

function validCode(code) {
  return typeof code === "string" && /^YU[A-Z0-9]{10,18}$/.test(code);
}

function hasBearer(request, secret) {
  const auth = request.headers.get("Authorization");
  return Boolean(secret) && auth === `Bearer ${secret}`;
}

function generateOrderCode() {
  return "YU" + crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
}

function paypalBaseUrl(env) {
  return env.PAYPAL_ENV === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
}

function databaseError(error) {
  return {
    codigo: error?.code || "UNKNOWN_ERROR",
    mensagem: error?.sqlMessage || error?.message || "Sem detalhes",
    estadoSQL: error?.sqlState || null
  };
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function connect(env) {
  if (!env.HYPERDRIVE) {
    throw new Error("HYPERDRIVE_NOT_CONFIGURED");
  }

  return createConnection({
    host: env.HYPERDRIVE.host,
    user: env.HYPERDRIVE.user,
    password: env.HYPERDRIVE.password,
    database: env.HYPERDRIVE.database,
    port: env.HYPERDRIVE.port,
    disableEval: true,
    connectTimeout: 10000
  });
}

async function verifyTurnstile(token, request, env) {
  if (
    typeof token !== "string" ||
    !token ||
    !env.TURNSTILE_SECRET
  ) {
    return false;
  }

  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);

  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.append("remoteip", ip);

  const res = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    {
      method: "POST",
      body: form
    }
  );

  if (!res.ok) return false;

  const data = await res.json();

  return (
    data.success === true &&
    data.hostname === "site-yunextpt.joaopcm1999.workers.dev"
  );
}

async function getPayPalAccessToken(env) {
  if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_CLIENT_SECRET) {
    throw new Error("PAYPAL_CREDENTIALS_MISSING");
  }

  const basic = btoa(
    `${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`
  );

  const res = await fetch(
    `${paypalBaseUrl(env)}/v1/oauth2/token`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: "grant_type=client_credentials"
    }
  );

  if (!res.ok) {
    throw new Error(`PAYPAL_OAUTH_${res.status}`);
  }

  const data = await res.json();
  return data.access_token;
}

async function verifyPayPalWebhook(request, rawBody, env) {
  if (!env.PAYPAL_WEBHOOK_ID) return false;

  let event;

  try {
    event = JSON.parse(rawBody);
  } catch {
    return false;
  }

  const token = await getPayPalAccessToken(env);

  const res = await fetch(
    `${paypalBaseUrl(env)}/v1/notifications/verify-webhook-signature`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        auth_algo: request.headers.get("paypal-auth-algo"),
        cert_url: request.headers.get("paypal-cert-url"),
        transmission_id: request.headers.get("paypal-transmission-id"),
        transmission_sig: request.headers.get("paypal-transmission-sig"),
        transmission_time: request.headers.get("paypal-transmission-time"),
        webhook_id: env.PAYPAL_WEBHOOK_ID,
        webhook_event: event
      })
    }
  );

  if (!res.ok) return false;

  const data = await res.json();
  return data.verification_status === "SUCCESS";
}

async function markPaidAndQueue(db, orderCode, captureId) {
  await db.query(
    `UPDATE vip_orders
     SET status = 'PAGO',
         payment_status = 'CAPTURADO',
         paypal_capture_id = COALESCE(?, paypal_capture_id),
         paid_at = COALESCE(paid_at, NOW()),
         delivery_status = CASE
           WHEN delivery_status = 'ENTREGUE' THEN 'ENTREGUE'
           ELSE 'PENDENTE'
         END
     WHERE order_code = ?`,
    [captureId || null, orderCode]
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const headers = getHeaders(request);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers
      });
    }

    if (path === "/") {
      return reply({
        status: "online",
        servidor: SERVER_NAME,
        api: API_NAME,
        worker: WORKER_NAME,
        workerUrl: WORKER_URL,
        versao: VERSION,
        paypalEnv: env.PAYPAL_ENV || "sandbox"
      }, 200, request);
    }

    if (path === "/version") {
      return reply({
        versao: VERSION,
        worker: WORKER_NAME,
        paypalEnv: env.PAYPAL_ENV || "sandbox"
      }, 200, request);
    }

    if (path === "/db-status" && request.method === "GET") {
      let db;

      try {
        db = await connect(env);
        const [rows] = await db.query("SELECT 1 AS connection_test");

        return reply({
          sucesso: true,
          database: "connected",
          hyperdrive: "connected",
          testeSQL: rows[0].connection_test,
          servidor: SERVER_NAME,
          worker: WORKER_NAME
        }, 200, request);
      } catch (err) {
        return reply({
          sucesso: false,
          database: "error",
          ...databaseError(err)
        }, 503, request);
      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    if (path === "/player" && request.method === "GET") {
      const nick = url.searchParams.get("nick");

      if (!validNick(nick)) {
        return reply({
          encontrado: false,
          mensagem: "Nickname inválido."
        }, 400, request);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          "SELECT username FROM player_registry WHERE LOWER(username) = LOWER(?) LIMIT 1",
          [nick]
        );

        return reply({
          encontrado: rows.length > 0,
          nick: rows.length ? rows[0].username : nick
        }, 200, request);
      } catch (err) {
        return reply({
          erro: "Erro ao consultar jogador.",
          ...databaseError(err)
        }, 500, request);
      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    if (path === "/paypal/create-order" && request.method === "POST") {
      const body = await readJson(request);

      if (!body || !validNick(body.nick)) {
        return reply({ erro: "Nickname inválido." }, 400, request);
      }

      const okTurnstile = await verifyTurnstile(
        body.turnstileToken,
        request,
        env
      );

      if (!okTurnstile) {
        return reply({
          erro: "Verificação de segurança inválida."
        }, 403, request);
      }

      let db;

      try {
        db = await connect(env);

        const [players] = await db.query(
          "SELECT uuid, username FROM player_registry WHERE LOWER(username) = LOWER(?) LIMIT 1",
          [body.nick]
        );

        if (!players.length) {
          return reply({
            erro: "Jogador não encontrado no YuNextPT."
          }, 404, request);
        }

        const player = players[0];
        const orderCode = generateOrderCode();
        const accessToken = await getPayPalAccessToken(env);

        const ppRes = await fetch(
          `${paypalBaseUrl(env)}/v2/checkout/orders`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
              "PayPal-Request-Id": orderCode
            },
            body: JSON.stringify({
              intent: "CAPTURE",
              purchase_units: [
                {
                  reference_id: orderCode,
                  custom_id: orderCode,
                  description: `${PRODUCT} - ${SERVER_NAME} (${player.username})`,
                  amount: {
                    currency_code: CURRENCY,
                    value: PRICE
                  }
                }
              ]
            })
          }
        );

        const ppOrder = await ppRes.json();

        if (!ppRes.ok || !ppOrder.id) {
          return reply({
            erro: "Falha ao criar ordem no PayPal."
          }, 502, request);
        }

        await db.query(
          `INSERT INTO vip_orders
           (order_code, player_uuid, player_name, product, price, status, payment_status, paypal_order_id, paid_at)
           VALUES (?, ?, ?, ?, ?, 'PENDENTE', 'AGUARDANDO_APROVACAO', ?, NULL)`,
          [
            orderCode,
            player.uuid,
            player.username,
            PRODUCT,
            Number(PRICE),
            ppOrder.id
          ]
        );

        return reply({
          sucesso: true,
          codigo: orderCode,
          paypalOrderId: ppOrder.id
        }, 201, request);
      } catch (err) {
        return reply({
          erro: "Erro ao criar encomenda PayPal.",
          ...databaseError(err)
        }, 500, request);
      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    if (path === "/paypal/capture-order" && request.method === "POST") {
      const body = await readJson(request);

      if (
        !body?.paypalOrderId ||
        typeof body.paypalOrderId !== "string"
      ) {
        return reply({
          erro: "paypalOrderId obrigatório."
        }, 400, request);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          "SELECT order_code, status FROM vip_orders WHERE paypal_order_id = ? LIMIT 1",
          [body.paypalOrderId]
        );

        if (!rows.length) {
          return reply({
            erro: "Encomenda não encontrada."
          }, 404, request);
        }

        const order = rows[0];

        if (order.status === "PAGO") {
          return reply({
            sucesso: true,
            codigo: order.order_code,
            estado: "PAGO"
          }, 200, request);
        }

        const accessToken = await getPayPalAccessToken(env);

        const capRes = await fetch(
          `${paypalBaseUrl(env)}/v2/checkout/orders/${encodeURIComponent(body.paypalOrderId)}/capture`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json"
            }
          }
        );

        const capData = await capRes.json();
        const capture = capData?.purchase_units?.[0]?.payments?.captures?.[0];

        if (!capRes.ok || capture?.status !== "COMPLETED") {
          return reply({
            erro: "Pagamento não concluído no PayPal."
          }, 409, request);
        }

        await markPaidAndQueue(db, order.order_code, capture.id);

        return reply({
          sucesso: true,
          codigo: order.order_code,
          estado: "PAGO",
          captureId: capture.id
        }, 200, request);
      } catch (err) {
        return reply({
          erro: "Erro ao capturar pagamento.",
          ...databaseError(err)
        }, 500, request);
      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    if (path === "/paypal/webhook" && request.method === "POST") {
      const rawBody = await request.text();

      const validSig = await verifyPayPalWebhook(
        request,
        rawBody,
        env
      ).catch(() => false);

      if (!validSig) {
        return reply({
          erro: "Assinatura de webhook inválida."
        }, 401, request);
      }

      let event;

      try {
        event = JSON.parse(rawBody);
      } catch {
        return reply({ erro: "Evento inválido." }, 400, request);
      }

      if (event.event_type === "PAYMENT.CAPTURE.COMPLETED") {
        const resource = event.resource || {};
        const orderCode = resource.custom_id;

        if (orderCode && validCode(orderCode)) {
          let db;

          try {
            db = await connect(env);
            await markPaidAndQueue(db, orderCode, resource.id);
          } finally {
            if (db) await db.end().catch(() => {});
          }
        }
      }

      return reply({ ok: true }, 200, request);
    }

    if (path === "/order" && request.method === "GET") {
      const code = url.searchParams.get("code");

      if (!validCode(code)) {
        return reply({ erro: "Código inválido." }, 400, request);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT order_code, player_name, product, price, status, payment_status, delivery_status, paid_at
           FROM vip_orders
           WHERE order_code = ?
           LIMIT 1`,
          [code]
        );

        if (!rows.length) {
          return reply({
            encontrado: false,
            mensagem: "Encomenda não encontrada."
          }, 404, request);
        }

        return reply({
          encontrado: true,
          pedido: rows[0]
        }, 200, request);
      } catch (err) {
        return reply({
          erro: "Erro ao consultar encomenda.",
          ...databaseError(err)
        }, 500, request);
      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    if (path === "/minecraft/pending-orders" && request.method === "GET") {
      if (!hasBearer(request, env.SERVER_TOKEN)) {
        return reply({ erro: "Não autorizado." }, 401, request);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT order_code, player_name, product
           FROM vip_orders
           WHERE status = 'PAGO' AND delivery_status = 'PENDENTE'
           ORDER BY paid_at ASC
           LIMIT 50`
        );

        return reply({ pedidos: rows }, 200, request);
      } catch (err) {
        return reply({
          erro: "Erro ao ler fila.",
          ...databaseError(err)
        }, 500, request);
      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    if (path === "/minecraft/ack-order" && request.method === "POST") {
      if (!hasBearer(request, env.SERVER_TOKEN)) {
        return reply({ erro: "Não autorizado." }, 401, request);
      }

      const body = await readJson(request);

      if (!validCode(body?.codigo)) {
        return reply({ erro: "Código inválido." }, 400, request);
      }

      let db;

      try {
        db = await connect(env);

        await db.query(
          `UPDATE vip_orders
           SET delivery_status = ?, delivered_at = NOW()
           WHERE order_code = ?`,
          [
            body.sucesso === false ? "FALHOU" : "ENTREGUE",
            body.codigo
          ]
        );

        return reply({ ok: true }, 200, request);
      } catch (err) {
        return reply({
          erro: "Erro ao atualizar entrega.",
          ...databaseError(err)
        }, 500, request);
      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    if (path === "/admin/orders" && request.method === "GET") {
      if (!hasBearer(request, env.ADMIN_TOKEN)) {
        return reply({
          erro: "Acesso não autorizado."
        }, 401, request);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT order_code, player_name, product, price, status, payment_status, delivery_status, paid_at, created_at
           FROM vip_orders
           ORDER BY created_at DESC
           LIMIT 100`
        );

        return reply({
          sucesso: true,
          pedidos: rows
        }, 200, request);
      } catch (err) {
        return reply({
          erro: "Erro ao listar encomendas.",
          ...databaseError(err)
        }, 500, request);
      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    if (path === "/admin/order" && request.method === "PATCH") {
      if (!hasBearer(request, env.ADMIN_TOKEN)) {
        return reply({
          erro: "Acesso não autorizado."
        }, 401, request);
      }

      const body = await readJson(request);
      const allowedStatuses = [
        "PENDENTE",
        "EM_ANALISE",
        "CANCELADO",
        "PAGO"
      ];

      if (
        !validCode(body?.codigo) ||
        !allowedStatuses.includes(body?.estado)
      ) {
        return reply({
          erro: "Código ou estado inválido."
        }, 400, request);
      }

      let db;

      try {
        db = await connect(env);

        const [result] = await db.query(
          `UPDATE vip_orders
           SET status = ?,
               delivery_status = CASE
                 WHEN ? = 'PAGO' AND delivery_status = 'NAO_APLICAVEL'
                 THEN 'PENDENTE'
                 ELSE delivery_status
               END
           WHERE order_code = ?`,
          [body.estado, body.estado, body.codigo]
        );

        if (!result.affectedRows) {
          return reply({
            erro: "Encomenda não encontrada."
          }, 404, request);
        }

        return reply({
          sucesso: true,
          codigo: body.codigo,
          estado: body.estado
        }, 200, request);
      } catch (err) {
        return reply({
          erro: "Erro ao atualizar encomenda.",
          ...databaseError(err)
        }, 500, request);
      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    return reply({
      erro: "Rota não encontrada."
    }, 404, request);
  }
};
