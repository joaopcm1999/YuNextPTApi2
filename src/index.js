import mysql from "mysql2/promise";

const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "https://yunextpt.netlify.app",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers });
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

// Verificação de segurança Cloudflare Turnstile
async function verifyTurnstile(token, request, env) {
  if (
    typeof token !== "string" ||
    !token ||
    !env.TURNSTILE_SECRET
  ) {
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

    if (!response.ok) return false;

    const result = await response.json();

    return result.success === true &&
      result.hostname === "yunextpt.netlify.app";

  } catch (error) {
    console.error("Erro na verificação Turnstile:", error);
    return false;
  }
}

async function connect(env) {
  return mysql.createConnection({
    host: env.HYPERDRIVE.host,
    user: env.HYPERDRIVE.user,
    password: env.HYPERDRIVE.password,
    database: env.HYPERDRIVE.database,
    port: env.HYPERDRIVE.port,
    disableEval: true,
    connectTimeout: 10000
  });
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
    const path = url.pathname;

    if (path === "/") {
      return reply({
        status: "online",
        servidor: "YuNextPT",
        api: "yunextpt-api"
      });
    }

    // Pesquisar jogador
    if (path === "/player") {
      if (request.method !== "GET") {
        return reply({ erro: "Método não permitido" }, 405);
      }

      const nick = url.searchParams.get("nick");

      if (!validNick(nick)) {
        return reply({
          encontrado: false,
          mensagem: "Nick inválido"
        }, 400);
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
          nick: rows.length ? rows[0].username : nick,
          servidor: "YuNextPT"
        });

      } catch (error) {
        console.error("Erro na consulta de jogador:", error);

        return reply({
          erro: "Erro na consulta à base de dados"
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // Criar pedido VIP
    if (path === "/create-order") {
      if (request.method !== "POST") {
        return reply({ erro: "Método não permitido" }, 405);
      }

      let body;

      try {
        body = await request.json();
      } catch {
        return reply({ erro: "Pedido inválido" }, 400);
      }

      const nick = body.nick;
      const turnstileToken = body.turnstileToken;

      if (!validNick(nick)) {
        return reply({
          erro: "Nickname inválido"
        }, 400);
      }

      // Validar Turnstile antes de aceder à base de dados
      const verified = await verifyTurnstile(
        turnstileToken,
        request,
        env
      );

      if (!verified) {
        return reply({
          sucesso: false,
          erro: "Verificação de segurança inválida. Tenta novamente."
        }, 403);
      }

      let db;

      try {
        db = await connect(env);

        const [players] = await db.query(
          "SELECT uuid, username FROM player_registry WHERE LOWER(username) = LOWER(?) LIMIT 1",
          [nick]
        );

        if (!players.length) {
          return reply({
            sucesso: false,
            mensagem: "Jogador não encontrado no YuNextPT."
          }, 404);
        }

        const player = players[0];

        const orderCode =
          "YU" + Date.now().toString() +
          Math.floor(1000 + Math.random() * 9000).toString();

        const price = 6.00;
        const product = "VIP";

        await db.query(
          `INSERT INTO vip_orders
          (order_code, player_uuid, player_name, product, price, status)
          VALUES (?, ?, ?, ?, ?, 'PENDENTE')`,
          [
            orderCode,
            player.uuid,
            player.username,
            product,
            price
          ]
        );

        return reply({
          sucesso: true,
          mensagem: "Pedido criado com sucesso.",
          pedido: {
            codigo: orderCode,
            jogador: player.username,
            produto: product,
            preco: price,
            estado: "PENDENTE"
          }
        }, 201);

      } catch (error) {
        console.error("Erro ao criar pedido:", error);

        return reply({
          erro: "Não foi possível criar o pedido."
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // Consultar pedido
    if (path === "/order") {
      if (request.method !== "GET") {
        return reply({ erro: "Método não permitido" }, 405);
      }

      const code = url.searchParams.get("code");

      if (!validCode(code)) {
        return reply({
          erro: "Código de pedido inválido"
        }, 400);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT order_code, player_name, product, price, status,
          created_at, updated_at
          FROM vip_orders
          WHERE order_code = ?
          LIMIT 1`,
          [code]
        );

        if (!rows.length) {
          return reply({
            encontrado: false,
            mensagem: "Pedido não encontrado."
          }, 404);
        }

        return reply({
          encontrado: true,
          pedido: rows[0]
        });

      } catch (error) {
        console.error("Erro ao consultar pedido:", error);

        return reply({
          erro: "Erro ao consultar pedido."
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // Listar pedidos no painel administrativo
    if (path === "/admin/orders") {
      if (request.method !== "GET") {
        return reply({ erro: "Método não permitido" }, 405);
      }

      if (!isAdmin(request, env)) {
        return reply({
          erro: "Acesso não autorizado"
        }, 401);
      }

      let db;

      try {
        db = await connect(env);

        const [rows] = await db.query(
          `SELECT order_code, player_name, product, price, status,
          created_at, updated_at
          FROM vip_orders
          ORDER BY created_at DESC
          LIMIT 100`
        );

        return reply({
          sucesso: true,
          pedidos: rows
        });

      } catch (error) {
        console.error("Erro no painel administrativo:", error);

        return reply({
          erro: "Não foi possível consultar os pedidos."
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    // Atualizar estado de um pedido
    if (path === "/admin/order") {
      if (request.method !== "PATCH") {
        return reply({ erro: "Método não permitido" }, 405);
      }

      if (!isAdmin(request, env)) {
        return reply({
          erro: "Acesso não autorizado"
        }, 401);
      }

      let body;

      try {
        body = await request.json();
      } catch {
        return reply({ erro: "Pedido inválido" }, 400);
      }

      const allowedStatuses = [
        "PENDENTE",
        "EM_ANALISE",
        "APROVADO",
        "CONCLUIDO",
        "CANCELADO"
      ];

      if (
        !validCode(body.codigo) ||
        !allowedStatuses.includes(body.estado)
      ) {
        return reply({
          erro: "Código ou estado inválido"
        }, 400);
      }

      let db;

      try {
        db = await connect(env);

        const [result] = await db.query(
          "UPDATE vip_orders SET status = ? WHERE order_code = ?",
          [body.estado, body.codigo]
        );

        if (!result.affectedRows) {
          return reply({
            erro: "Pedido não encontrado."
          }, 404);
        }

        return reply({
          sucesso: true,
          mensagem: "Estado do pedido atualizado.",
          codigo: body.codigo,
          estado: body.estado
        });

      } catch (error) {
        console.error("Erro ao atualizar pedido:", error);

        return reply({
          erro: "Não foi possível atualizar o pedido."
        }, 500);

      } finally {
        if (db) await db.end().catch(() => {});
      }
    }

    return reply({
      erro: "Rota não encontrada"
    }, 404);
  }
};
