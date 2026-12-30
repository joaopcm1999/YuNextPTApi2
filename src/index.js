
import { createConnection } from "mysql2/promise";

const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "https://yunextpt.netlify.app",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

const SERVER_NAME = "YuNextPT";
const API_NAME = "yunextpt-api";
const WORKER_NAME = "yunextptapi2";
const PRODUCT = "VIP";
const PRICE = 6.00;
const VERSION = "YUNEXTPТ-2026-12-30-04";

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers
  });
}

function validNick(nick) {
  return typeof nick === "string" &&
    /^[a-zA-Z0-9_]{3,16}$/.test(nick);
}

function validCode(code) {
  return typeof code === "string" &&
    /^YU[A-Z0-9]{10,18}$/.test(code);
}

function isAdmin(request, env) {
  const token = request.headers.get("Authorization");

  return Boolean(env.ADMIN_TOKEN) &&
    token === `Bearer ${env.ADMIN_TOKEN}`;
}

function generateOrderCode() {
  return "YU" + crypto.randomUUID()
    .replace(/-/g, "")
    .slice(0, 12)
    .toUpperCase();
}

// VERIFICAÇÃO TURNSTILE COM DIAGNÓSTICO
async function verifyTurnstile(token, request, env) {
  if (
    typeof token !== "string" ||
    !token ||
    !env.TURNSTILE_SECRET
  ) {
    console.error("Turnstile: token ou configuração em falta.");
    return false;
  }

  try {
    const form = new FormData();

    form.append("secret", env.TURNSTILE_SECRET);
    form.append("response", token);

    const ip = request.headers.get("CF-Connecting-IP");

    if (ip) {
      form.append("remoteip", ip);
    }

    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body: form
      }
    );

    const responseText = await response.text();

    if (!response.ok) {
      console.error("Turnstile HTTP:", response.status);
      console.error("Turnstile resposta:", responseText);
      return false;
    }

    let result;

    try {
      result = JSON.parse(responseText);
    } catch {
      console.error("Turnstile: resposta JSON inválida.");
      return false;
    }

    console.log("Turnstile diagnóstico:", {
      success: result.success,
      hostname: result.hostname,
      errorCodes: result["error-codes"] || []
    });

    return result.success === true &&
      result.hostname === "yunextpt.netlify.app";

  } catch (error) {
    console.error("Erro Turnstile:", error.message);
    return false;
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

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function databaseError(error) {
  return {
    codigo: error.code || "UNKNOWN_ERROR",
    mensagem: error.sqlMessage || error.message || "Sem detalhes",
    estadoSQL: error.sqlState || null
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers
      });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // VERSÃO PUBLICADA
    if (path === "/version") {
      return reply({
        versao: VERSION,
        worker: WORKER_NAME,
        caminho: path,
        rotas: [
          "/",
          "/version",
          "/db-status",
          "/player",
          "/create-order",
          "/order",
          "/admin/orders",
          "/admin/order"
        ]
      });
    }

    // ESTADO DA API
    if (path === "/") {
      return reply({
        status: "online",
        servidor: SERVER_NAME,
        api: API_NAME,
        worker: WORKER_NAME,
        modo: "TESTES",
        pagamentosReais: false
      });
    }

    // DIAGNÓSTICO MYSQL
    if (path === "/db-status") {
      if (request.method !== "GET") {
        return reply({ erro: "Método não permitido" }, 405);
      }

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

      } catch (error) {
        console.error("Erro DB STATUS:", error);

        return reply({
          sucesso: false,
          database: "error",
          ...databaseError(error)
        }, 503);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // PESQUISAR JOGADOR
    if (path === "/player") {
      if (request.method !== "GET") {
        return reply({ erro: "Método não permitido" }, 405);
      }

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
          nick: rows.length ? rows[0].username : nick,
          servidor: SERVER_NAME,
          worker: WORKER_NAME
        });

      } catch (error) {
        console.error("Erro player:", error);

        return reply({
          erro: "Erro na consulta à base de dados.",
          ...databaseError(error)
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // CRIAR ENCOMENDA DE TESTE
    if (path === "/create-order") {
      if (request.method !== "POST") {
        return reply({ erro: "Método não permitido" }, 405);
      }

      const body = await readJson(request);

      if (!body) {
        return reply({ erro: "Pedido inválido." }, 400);
      }

      const nick = body.nick;

      if (!validNick(nick)) {
        return reply({ erro: "Nickname inválido." }, 400);
      }

      const verified = await verifyTurnstile(
        body.turnstileToken,
        request,
        env
      );

      if (!verified) {
        return reply({
          sucesso: false,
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
          [nick]
        );

        if (!players.length) {
          return reply({
            sucesso: false,
            mensagem: "Jogador não encontrado no YuNextPT."
          }, 404);
        }

        const player = players[0];
        const orderCode = generateOrderCode();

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
             paid_at
           )
           VALUES (?, ?, ?, ?, ?, 'PENDENTE', 'NAO_INICIADO', NULL)`,
          [
            orderCode,
            player.uuid,
            player.username,
            PRODUCT,
            PRICE
          ]
        );

        return reply({
          sucesso: true,
          mensagem: "Encomenda de teste criada.",
          modo: "TESTES",
          pedido: {
            codigo: orderCode,
            jogador: player.username,
            produto: PRODUCT,
            preco: PRICE,
            estado: "PENDENTE",
            pagamento: "NAO_INICIADO"
          }
        }, 201);

      } catch (error) {
        console.error("Erro create-order:", error);

        return reply({
          erro: "Não foi possível criar a encomenda.",
          ...databaseError(error)
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // CONSULTAR ENCOMENDA
    if (path === "/order") {
      if (request.method !== "GET") {
        return reply({ erro: "Método não permitido" }, 405);
      }

      const code = url.searchParams.get("code");

      if (!validCode(code)) {
        return reply({ erro: "Código inválido." }, 400);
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
             paid_at,
             created_at,
             updated_at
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
          pedido: rows[0],
          modo: "TESTES"
        });

      } catch (error) {
        console.error("Erro order:", error);

        return reply({
          erro: "Erro ao consultar encomenda.",
          ...databaseError(error)
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // LISTAR ENCOMENDAS
    if (path === "/admin/orders") {
      if (request.method !== "GET") {
        return reply({ erro: "Método não permitido" }, 405);
      }

      if (!isAdmin(request, env)) {
        return reply({ erro: "Acesso não autorizado." }, 401);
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
             paid_at,
             created_at,
             updated_at
           FROM vip_orders
           ORDER BY created_at DESC
           LIMIT 100`
        );

        return reply({
          sucesso: true,
          modo: "TESTES",
          pedidos: rows
        });

      } catch (error) {
        console.error("Erro admin/orders:", error);

        return reply({
          erro: "Não foi possível consultar as encomendas.",
          ...databaseError(error)
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // ATUALIZAR ESTADO ADMINISTRATIVO
    if (path === "/admin/order") {
      if (request.method !== "PATCH") {
        return reply({ erro: "Método não permitido" }, 405);
      }

      if (!isAdmin(request, env)) {
        return reply({ erro: "Acesso não autorizado." }, 401);
      }

      const body = await readJson(request);

      if (!body) {
        return reply({ erro: "Pedido inválido." }, 400);
      }

      const allowedStatuses = [
        "PENDENTE",
        "EM_ANALISE",
        "CANCELADO"
      ];

      if (
        !validCode(body.codigo) ||
        !allowedStatuses.includes(body.estado)
      ) {
        return reply({
          erro: "Código ou estado inválido.",
          nota: "A aprovação de pagamentos está desativada no modo de testes."
        }, 400);
      }

      let db;

      try {
        db = await connect(env);

        const [result] = await db.query(
          `UPDATE vip_orders
           SET status = ?
           WHERE order_code = ?`,
          [body.estado, body.codigo]
        );

        if (!result.affectedRows) {
          return reply({
            erro: "Encomenda não encontrada."
          }, 404);
        }

        return reply({
          sucesso: true,
          mensagem: "Estado atualizado.",
          codigo: body.codigo,
          estado: body.estado,
          modo: "TESTES"
        });

      } catch (error) {
        console.error("Erro admin/order:", error);

        return reply({
          erro: "Não foi possível atualizar a encomenda.",
          ...databaseError(error)
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // ROTA NÃO ENCONTRADA
    return reply({
      erro: "Rota não encontrada.",
      caminhoRecebido: url.pathname,
      caminhoNormalizado: path,
      metodo: request.method,
      worker: WORKER_NAME
    }, 404);
  }
};
