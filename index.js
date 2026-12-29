import mysql from "mysql2/promise";

const corsHeaders = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "https://yunextpt.netlify.app",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    if (request.method !== "GET") {
      return response({ erro: "Método não permitido" }, 405);
    }

    const url = new URL(request.url);

    if (url.pathname === "/") {
      return response({
        status: "online",
        servidor: "YuNextPT",
        api: "yunextpt-api"
      });
    }

    if (url.pathname !== "/player") {
      return response({ erro: "Rota não encontrada" }, 404);
    }

    const nick = url.searchParams.get("nick");

    if (!nick || !/^[a-zA-Z0-9_]{3,16}$/.test(nick)) {
      return response({
        encontrado: false,
        mensagem: "Nick inválido"
      }, 400);
    }

    let connection;

    try {
      connection = await mysql.createConnection({
        host: env.HYPERDRIVE.host,
        user: env.HYPERDRIVE.user,
        password: env.HYPERDRIVE.password,
        database: env.HYPERDRIVE.database,
        port: env.HYPERDRIVE.port,
        disableEval: true
      });

      const [rows] = await connection.execute(
        "SELECT username FROM player_registry WHERE LOWER(username) = LOWER(?) LIMIT 1",
        [nick]
      );

      return response({
        encontrado: rows.length > 0,
        nick: rows.length > 0 ? rows[0].username : nick,
        servidor: "YuNextPT"
      });

    } catch (error) {
      console.error("Erro na API:", error.message);

      return response({
        erro: "Não foi possível consultar a base de dados."
      }, 500);

    } finally {
      if (connection) {
        await connection.end().catch(() => {});
      }
    }
  }
};