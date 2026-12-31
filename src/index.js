
import { createConnection } from "mysql2/promise";

const ALLOWED_ORIGIN = "https://site-yunextpt.joaopcm1999.workers.dev";

const SERVER_NAME = "YuNextPT";
const API_NAME = "yunextpt-api";
const WORKER_NAME = "yunextptapi2";
const WORKER_URL = "https://yunextptapi2.joaopcm1999.workers.dev";

const PRODUCT = "VIP";
const PRICE = "6.00";
const CURRENCY = "EUR";

const VERSION = "YUNEXTPT-2026-12-31-09";

function getHeaders() {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: getHeaders()
  });
}

function validNick(nick) {
  return (
    typeof nick === "string" &&
    /^[a-zA-Z0-9_]{3,16}$/.test(nick)
  );
}

function validCode(code) {
  return (
    typeof code === "string" &&
    /^YU[A-Z0-9]{10,18}$/.test(code)
  );
}

function hasBearer(request, secret) {
  const auth = request.headers.get("Authorization");

  return Boolean(secret) &&
    auth === `Bearer ${secret}`;
}

function generateOrderCode() {
  return "YU" +
    crypto.randomUUID()
      .replace(/-/g, "")
      .slice(0, 12)
      .toUpperCase();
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

function validPaidAmount(amount) {
  return (
    amount &&
    amount.currency_code === CURRENCY &&
    Number(amount.value).toFixed(2) === PRICE
  );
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

  if (ip) {
    form.append("remoteip", ip);
  }

  const res = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    {
      method: "POST",
      body: form
    }
  );

  if (!res.ok) {
    return false;
  }

  const data = await res.json();

  return (
    data.success === true &&
    data.hostname === "site-yunextpt.joaopcm1999.workers.dev"
  );
}

async function getPayPalAccessToken(env) {
  if (
    !env.PAYPAL_CLIENT_ID ||
    !env.PAYPAL_CLIENT_SECRET
  ) {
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

  if (!data.access_token) {
    throw new Error("PAYPAL_ACCESS_TOKEN_MISSING");
  }

  return data.access_token;
}

async function verifyPayPalWebhook(request, rawBody, env) {
  if (!env.PAYPAL_WEBHOOK_ID) {
    return false;
  }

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

  if (!res.ok) {
    return false;
  }

  const data = await res.json();

  return data.verification_status === "SUCCESS";
}

async function markPaidAndQueue(db, orderCode, captureId) {
  if (!validCode(orderCode)) {
    throw new Error("INVALID_ORDER_CODE");
  }

  const [result] = await db.query(
    `UPDATE vip_orders
     SET status = 'PAGO',
         payment_status = 'CAPTURADO',
         paypal_capture_id = COALESCE(?, paypal_capture_id),
         paid_at = COALESCE(paid_at, NOW()),
         delivery_status = CASE
           WHEN delivery_status = 'ENTREGUE'
           THEN 'ENTREGUE'
           ELSE 'PENDENTE'
         END
     WHERE order_code = ?`,
    [captureId || null, orderCode]
  );

  if (!result.affectedRows) {
    const [rows] = await db.query(
      `SELECT order_code
       FROM vip_orders
       WHERE order_code = ?
       LIMIT 1`,
      [orderCode]
    );

    if (!rows.length) {
      throw new Error("ORDER_NOT_FOUND");
    }
  }
}

async function findOrderCodeByPayPalId(db, paypalOrderId) {
  if (!paypalOrderId) {
    return null;
  }

  const [rows] = await db.query(
    `SELECT order_code
     FROM vip_orders
     WHERE paypal_order_id = ?
     LIMIT 1`,
    [paypalOrderId]
  );

  return rows.length ? rows[0].order_code : null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: getHeaders()
      });
    }

    // ==========================================
    // ESTADO DO WORKER
    // ==========================================

    if (path === "/" && request.method === "GET") {
      return reply({
        status: "online",
        servidor: SERVER_NAME,
        api: API_NAME,
        worker: WORKER_NAME,
        workerUrl: WORKER_URL,
        versao: VERSION,
        paypalEnv: env.PAYPAL_ENV || "sandbox"
      });
    }

    if (path === "/version" && request.method === "GET") {
      return reply({
        versao: VERSION,
        worker: WORKER_NAME,
        paypalEnv: env.PAYPAL_ENV || "sandbox"
      });
    }

    // ==========================================
    // TESTE DA BASE DE DADOS
    // ==========================================

    if (path === "/db-status" && request.method === "GET") {
      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          "SELECT 1 AS connection_test"
        );

        return reply({
          sucesso: true,
          database: "connected",
          hyperdrive: "connected",
          testeSQL: rows[0].connection_test,
          servidor: SERVER_NAME,
          worker: WORKER_NAME
        });
      } catch (err) {
        return reply({
          sucesso: false,
          database: "error",
          ...databaseError(err)
        }, 503);
      } finally {
        if (db) {
          await db.end().catch(() => {});
        }
      }
    }

    // ==========================================
    // VALIDAR JOGADOR
    // ==========================================

    if (path === "/player" && request.method === "GET") {
      const nick = url.searchParams.get("nick");

      if (!validNick(nick)) {
        return reply({
          encontrado: false,
          mensagem: "Nickname inválido."
        }, 400);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT username
           FROM player_registry
           WHERE LOWER(username) = LOWER(?)
           LIMIT 1`,
          [nick]
        );

        return reply({
          encontrado: rows.length > 0,
          nick: rows.length ? rows[0].username : nick
        });
      } catch (err) {
        return reply({
          erro: "Erro ao consultar jogador.",
          ...databaseError(err)
        }, 500);
      } finally {
        if (db) {
          await db.end().catch(() => {});
        }
      }
    }

    // ==========================================
    // CRIAR ENCOMENDA PAYPAL
    // ==========================================

    if (
      path === "/paypal/create-order" &&
      request.method === "POST"
    ) {
      const body = await readJson(request);

      if (!body || !validNick(body.nick)) {
        return reply({
          erro: "Nickname inválido."
        }, 400);
      }

      let okTurnstile = false;

      try {
        okTurnstile = await verifyTurnstile(
          body.turnstileToken,
          request,
          env
        );
      } catch {
        okTurnstile = false;
      }

      if (!okTurnstile) {
        return reply({
          erro: "Verificação de segurança inválida."
        }, 403);
      }

      let db;

      try {
        db = await connect(env);

        const [players] = await db.query(
          `SELECT uuid, username
           FROM player_registry
           WHERE LOWER(username) = LOWER(?)
           LIMIT 1`,
          [body.nick]
        );

        if (!players.length) {
          return reply({
            erro: "Jogador não encontrado no YuNextPT."
          }, 404);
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
          }, 502);
        }

        await db.query(
          `INSERT INTO vip_orders
           (
             order_code,
             player_uuid,
             player_name,
             product,
             price,
             status,
             payment_status,
             paypal_order_id,
             paid_at
           )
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
        }, 201);
      } catch (err) {
        return reply({
          erro: "Erro ao criar encomenda PayPal.",
          ...databaseError(err)
        }, 500);
      } finally {
        if (db) {
          await db.end().catch(() => {});
        }
      }
    }

    // ==========================================
    // CAPTURAR PAGAMENTO PAYPAL
    // ==========================================

    if (
      path === "/paypal/capture-order" &&
      request.method === "POST"
    ) {
      const body = await readJson(request);

      if (
        !body?.paypalOrderId ||
        typeof body.paypalOrderId !== "string"
      ) {
        return reply({
          erro: "paypalOrderId obrigatório."
        }, 400);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT order_code, status
           FROM vip_orders
           WHERE paypal_order_id = ?
           LIMIT 1`,
          [body.paypalOrderId]
        );

        if (!rows.length) {
          return reply({
            erro: "Encomenda não encontrada."
          }, 404);
        }

        const order = rows[0];

        if (order.status === "PAGO") {
          return reply({
            sucesso: true,
            codigo: order.order_code,
            estado: "PAGO"
          });
        }

        const accessToken = await getPayPalAccessToken(env);

        const capRes = await fetch(
          `${paypalBaseUrl(env)}/v2/checkout/orders/${encodeURIComponent(body.paypalOrderId)}/capture`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
              "PayPal-Request-Id": `CAPTURE-${order.order_code}`
            }
          }
        );

        const capData = await capRes.json();

        const capture =
          capData?.purchase_units?.[0]?.payments?.captures?.[0];

        if (
          !capRes.ok ||
          capData.status !== "COMPLETED" ||
          capture?.status !== "COMPLETED"
        ) {
          return reply({
            erro: "Pagamento não concluído no PayPal."
          }, 409);
        }

        if (!validPaidAmount(capture.amount)) {
          return reply({
            erro: "O valor ou a moeda do pagamento não corresponde à encomenda."
          }, 409);
        }

        await markPaidAndQueue(
          db,
          order.order_code,
          capture.id
        );

        return reply({
          sucesso: true,
          codigo: order.order_code,
          estado: "PAGO",
          captureId: capture.id
        });
      } catch (err) {
        return reply({
          erro: "Erro ao capturar pagamento.",
          ...databaseError(err)
        }, 500);
      } finally {
        if (db) {
          await db.end().catch(() => {});
        }
      }
    }

    // ==========================================
    // WEBHOOK PAYPAL
    // ==========================================

    if (
      path === "/paypal/webhook" &&
      request.method === "POST"
    ) {
      const rawBody = await request.text();

      const validSig = await verifyPayPalWebhook(
        request,
        rawBody,
        env
      ).catch(() => false);

      if (!validSig) {
        return reply({
          erro: "Assinatura de webhook inválida."
        }, 401);
      }

      let event;

      try {
        event = JSON.parse(rawBody);
      } catch {
        return reply({
          erro: "Evento inválido."
        }, 400);
      }

      if (event.event_type === "PAYMENT.CAPTURE.COMPLETED") {
        const resource = event.resource || {};

        if (!validPaidAmount(resource.amount)) {
          return reply({
            erro: "Valor ou moeda do pagamento inválido."
          }, 400);
        }

        let db;

        try {
          db = await connect(env);

          const paypalOrderId =
            resource.supplementary_data
              ?.related_ids
              ?.order_id;

          let orderCode = null;

          if (paypalOrderId) {
            orderCode = await findOrderCodeByPayPalId(
              db,
              paypalOrderId
            );
          }

          // Compatibilidade com eventos que tragam custom_id.
          if (!orderCode && validCode(resource.custom_id)) {
            orderCode = resource.custom_id;
          }

          if (orderCode) {
            await markPaidAndQueue(
              db,
              orderCode,
              resource.id
            );
          }
        } catch (err) {
          return reply({
            erro: "Erro ao processar webhook.",
            ...databaseError(err)
          }, 500);
        } finally {
          if (db) {
            await db.end().catch(() => {});
          }
        }
      }

      return reply({
        ok: true
      });
    }

    // ==========================================
    // CONSULTAR ENCOMENDA
    // ==========================================

    if (path === "/order" && request.method === "GET") {
      const code = url.searchParams.get("code");

      if (!validCode(code)) {
        return reply({
          erro: "Código inválido."
        }, 400);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT
             order_code,
             player_name,
             product,
             price,
             status,
             payment_status,
             delivery_status,
             paid_at
           FROM vip_orders
           WHERE order_code = ?
           LIMIT 1`,
          [code]
        );

        if (!rows.length) {
          return reply({
            encontrado: false,
            mensagem: "Encomenda não encontrada."
          }, 404);
        }

        return reply({
          encontrado: true,
          pedido: rows[0]
        });
      } catch (err) {
        return reply({
          erro: "Erro ao consultar encomenda.",
          ...databaseError(err)
        }, 500);
      } finally {
        if (db) {
          await db.end().catch(() => {});
        }
      }
    }

    // ==========================================
    // MINECRAFT - LISTAR ENCOMENDAS PENDENTES
    // ==========================================

    if (
      path === "/minecraft/pending-orders" &&
      request.method === "GET"
    ) {
      if (!hasBearer(request, env.SERVER_TOKEN)) {
        return reply({
          erro: "Não autorizado."
        }, 401);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT
             order_code,
             player_name,
             product
           FROM vip_orders
           WHERE status = 'PAGO'
             AND delivery_status = 'PENDENTE'
           ORDER BY paid_at ASC
           LIMIT 50`
        );

        return reply({
          pedidos: rows
        });
      } catch (err) {
        return reply({
          erro: "Erro ao ler fila.",
          ...databaseError(err)
        }, 500);
      } finally {
        if (db) {
          await db.end().catch(() => {});
        }
      }
    }

    // ==========================================
    // MINECRAFT - CONFIRMAR ENTREGA
    // ==========================================

    if (
      path === "/minecraft/ack-order" &&
      request.method === "POST"
    ) {
      if (!hasBearer(request, env.SERVER_TOKEN)) {
        return reply({
          erro: "Não autorizado."
        }, 401);
      }

      const body = await readJson(request);

      if (
        !validCode(body?.codigo) ||
        typeof body?.sucesso !== "boolean"
      ) {
        return reply({
          erro: "Código ou resultado da entrega inválido."
        }, 400);
      }

      let db;

      try {
        db = await connect(env);

        if (body.sucesso === true) {
          const [result] = await db.query(
            `UPDATE vip_orders
             SET delivery_status = 'ENTREGUE',
                 delivered_at = NOW()
             WHERE order_code = ?
               AND status = 'PAGO'
               AND delivery_status <> 'ENTREGUE'`,
            [body.codigo]
          );

          if (!result.affectedRows) {
            const [rows] = await db.query(
              `SELECT status, delivery_status
               FROM vip_orders
               WHERE order_code = ?
               LIMIT 1`,
              [body.codigo]
            );

            if (!rows.length) {
              return reply({
                erro: "Encomenda não encontrada."
              }, 404);
            }

            if (
              rows[0].status !== "PAGO" ||
              rows[0].delivery_status !== "ENTREGUE"
            ) {
              return reply({
                erro: "A encomenda não está paga ou não pode ser entregue."
              }, 409);
            }
          }

          return reply({
            ok: true,
            entrega: "ENTREGUE"
          });
        }

        // Uma falha volta a colocar a encomenda na fila.
        const [result] = await db.query(
          `UPDATE vip_orders
           SET delivery_status = 'PENDENTE',
               delivered_at = NULL
           WHERE order_code = ?
             AND status = 'PAGO'
             AND delivery_status <> 'ENTREGUE'`,
          [body.codigo]
        );

        if (!result.affectedRows) {
          const [rows] = await db.query(
            `SELECT status, delivery_status
             FROM vip_orders
             WHERE order_code = ?
             LIMIT 1`,
            [body.codigo]
          );

          if (!rows.length) {
            return reply({
              erro: "Encomenda não encontrada."
            }, 404);
          }

          if (rows[0].status !== "PAGO") {
            return reply({
              erro: "A encomenda ainda não está paga."
            }, 409);
          }
        }

        return reply({
          ok: true,
          entrega: "PENDENTE",
          mensagem: "A encomenda poderá ser tentada novamente."
        });
      } catch (err) {
        return reply({
          erro: "Erro ao atualizar entrega.",
          ...databaseError(err)
        }, 500);
      } finally {
        if (db) {
          await db.end().catch(() => {});
        }
      }
    }

    // ==========================================
    // ADMIN - LISTAR ENCOMENDAS
    // ==========================================

    if (
      path === "/admin/orders" &&
      request.method === "GET"
    ) {
      if (!hasBearer(request, env.ADMIN_TOKEN)) {
        return reply({
          erro: "Acesso não autorizado."
        }, 401);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT
             order_code,
             player_name,
             product,
             price,
             status,
             payment_status,
             delivery_status,
             paid_at,
             created_at
           FROM vip_orders
           ORDER BY created_at DESC
           LIMIT 100`
        );

        return reply({
          sucesso: true,
          pedidos: rows
        });
      } catch (err) {
        return reply({
          erro: "Erro ao listar encomendas.",
          ...databaseError(err)
        }, 500);
      } finally {
        if (db) {
          await db.end().catch(() => {});
        }
      }
    }

    // ==========================================
    // ADMIN - ALTERAR ESTADO DA ENCOMENDA
    // ==========================================

    if (
      path === "/admin/order" &&
      request.method === "PATCH"
    ) {
      if (!hasBearer(request, env.ADMIN_TOKEN)) {
        return reply({
          erro: "Acesso não autorizado."
        }, 401);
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
        }, 400);
      }

      let db;

      try {
        db = await connect(env);

        const [result] = await db.query(
          `UPDATE vip_orders
           SET status = ?,
               delivery_status = CASE
                 WHEN ? = 'PAGO'
                   AND delivery_status = 'NAO_APLICAVEL'
                 THEN 'PENDENTE'
                 ELSE delivery_status
               END
           WHERE order_code = ?`,
          [
            body.estado,
            body.estado,
            body.codigo
          ]
        );

        if (!result.affectedRows) {
          const [rows] = await db.query(
            `SELECT order_code
             FROM vip_orders
             WHERE order_code = ?
             LIMIT 1`,
            [body.codigo]
          );

          if (!rows.length) {
            return reply({
              erro: "Encomenda não encontrada."
            }, 404);
          }
        }

        return reply({
          sucesso: true,
          codigo: body.codigo,
          estado: body.estado
        });
      } catch (err) {
        return reply({
          erro: "Erro ao atualizar encomenda.",
          ...databaseError(err)
        }, 500);
      } finally {
        if (db) {
          await db.end().catch(() => {});
        }
      }
    }

    // ==========================================
    // ROTA NÃO ENCONTRADA
    // ==========================================

    return reply({
      erro: "Rota não encontrada."
    }, 404);
  }
};
