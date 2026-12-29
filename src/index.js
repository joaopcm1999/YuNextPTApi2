
import mysql from "mysql2/promise";

const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "https://yunextpt.netlify.app",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers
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

    if (request.method !== "GET") {
      return reply({ erro: "Método não permitido" }, 405);
    }

    const url = new URL(request.url);

    if (url.pathname === "/") {
      return reply({
        status: "online",
        servidor: "YuNextPT",
        api: "yunextpt-api"
      });
    }

    if (url.pathname !== "/player") {
      return reply({ erro: "Rota não encontrada" }, 404);
    }

    const nick = url.searchParams.get("nick");

    if (!nick || !/^[a-zA-Z0-9_]{3,16}$/.test(nick)) {
      return reply({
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
        disableEval: true,
        connectTimeout: 10000
      });

      // query() utiliza o protocolo normal, sem COM_STMT_PREPARE.
      // O nick já foi validado pela expressão regular acima.
      const [rows] = await connection.query(
        "SELECT username FROM player_registry WHERE LOWER(username) = LOWER(?) LIMIT 1",
        [nick]
      );

      return reply({
        encontrado: rows.length > 0,
        nick: rows.length > 0 ? rows[0].username : nick,
        servidor: "YuNextPT"
      });

    } catch (error) {
      console.error("Erro MySQL:", error);

      return reply({
        erro: "Erro na consulta à base de dados",
        codigo: error.code || null,
        mensagem: error.message || "Sem mensagem",
        errno: error.errno || null,
        sqlState: error.sqlState || null
      }, 500);

    } finally {
      if (connection) {
        await connection.end().catch(() => {});
      }
    }
  }
};
