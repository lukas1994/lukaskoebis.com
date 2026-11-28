// An intentionally stateless-in-practice relay: each Durable Object holds at
// most one live WebSocket per seat (host, guest) for one table and never writes
// poker data to storage.
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/table\/([a-z0-9-]{4,64})$/i);
    if (!match) return new Response("Heads Up relay", { status: 404 });
    const id = env.TABLE.idFromName(match[1]);
    return env.TABLE.get(id).fetch(request);
  },
};

const ROLES = ["host", "guest"];

export class PokerTable {
  constructor(state) {
    this.state = state;
    // Heartbeats are answered by the runtime without waking the object.
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    const role = new URL(request.url).searchParams.get("role");
    if (!ROLES.includes(role)) return new Response("Unknown role", { status: 400 });

    // A player who reconnects (refresh, flaky mobile network) replaces their
    // old socket, which may be half-dead and not yet closed.
    for (const old of this.state.getWebSockets(role)) {
      try { old.close(4000, "Replaced by a newer connection"); } catch {}
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Hibernation keeps sockets alive without billing idle object duration.
    this.state.acceptWebSocket(server, [role]);
    this.broadcastPresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket, message) {
    // The relay has no game knowledge and never persists payloads.
    for (const other of this.live()) if (other !== socket) other.send(message);
  }

  webSocketClose(socket) {
    try { socket.close(1000, "Table connection closed"); } catch {}
    this.broadcastPresence(socket);
  }

  webSocketError(socket) {
    this.broadcastPresence(socket);
  }

  live(except) {
    return this.state.getWebSockets().filter(ws => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  broadcastPresence(except) {
    const clients = this.live(except);
    const has = (role) => clients.some(ws => this.state.getTags(ws).includes(role));
    const data = JSON.stringify({ type: "presence", count: clients.length, host: has("host"), guest: has("guest") });
    for (const client of clients) { try { client.send(data); } catch {} }
  }
}
